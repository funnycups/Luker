import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, jest, test } from '@jest/globals';
import {
    CHILD_EXIT_RING_CAPACITY,
    CRASH_LOOP_THRESHOLD,
    CRASH_LOOP_WINDOW_MS,
    DESKTOP_SAMPLE_INTERVAL_MS,
    MEMORY_SERIES_CAPACITY,
    createDesktopNativeHealthController,
} from '../desktop-app/native-health.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function loadPreloadWithFakeElectron() {
    const ipcListeners = new EventEmitter();
    const invokeCalls = [];
    const sendSyncCalls = [];
    let exposedName = null;
    let exposedApi = null;

    const fakeElectron = {
        contextBridge: {
            exposeInMainWorld: (name, api) => {
                exposedName = name;
                exposedApi = api;
            },
        },
        ipcRenderer: {
            on: (channel, listener) => {
                ipcListeners.on(channel, listener);
            },
            removeListener: (channel, listener) => {
                ipcListeners.removeListener(channel, listener);
            },
            invoke: (channel, payload) => {
                invokeCalls.push({ channel, payload });
                return Promise.resolve({ ok: true, channel });
            },
            sendSync: (channel) => {
                sendSyncCalls.push(channel);
                return 'unknown';
            },
        },
    };

    const preloadPath = path.join(REPO_ROOT, 'desktop-app', 'preload.js');
    const source = fs.readFileSync(preloadPath, 'utf8');
    const sandbox = {
        module: { exports: {} },
        exports: {},
        process: { platform: 'darwin', arch: 'arm64' },
        require: (id) => {
            if (id === 'electron') {
                return fakeElectron;
            }
            return require(id);
        },
    };
    vm.runInNewContext(source, sandbox, { filename: preloadPath });
    return { exposedName, exposedApi, ipcListeners, invokeCalls, sendSyncCalls };
}

describe('Desktop Electron native health controller', () => {
    test('samples cross-platform workingSetSize (and optional privateBytes), returns null for empty systemMemory, and never emits synthetic memory_pressure', () => {
        const ctrl = createDesktopNativeHealthController({
            now: () => 10_000,
            getAppMetrics: () => [
                { type: 'Browser', pid: 1, memory: { workingSetSize: 120_000 } },
                { type: 'Tab', pid: 2, memory: { workingSetSize: 900_000 } },
            ],
            getSystemMemoryInfo: () => ({ total: 16_000_000, free: 50_000, fileBacked: 4_000_000, purgeable: 1_000_000 }),
        });

        ctrl.sampleNow();
        const snap = ctrl.getSnapshot();
        expect(snap.platform).toBe('desktop');
        expect(snap.recentPressureEvents).toEqual([]);
        expect(snap.current.sampledAt).toBe(10_000);
        expect(snap.current.processes).toEqual([
            { type: 'Browser', pid: 1, workingSetKb: 120_000, privateBytesKb: null },
            { type: 'Tab', pid: 2, workingSetKb: 900_000, privateBytesKb: null },
        ]);
        expect(snap.current.systemMemory).toEqual({
            total: 16_000_000,
            free: 50_000,
            fileBacked: 4_000_000,
            purgeable: 1_000_000,
        });
        expect(snap.memorySeries).toHaveLength(1);

        const emptySysCtrl = createDesktopNativeHealthController({
            now: () => 11_000,
            getAppMetrics: () => [{ type: 'Tab', pid: 3, memory: { workingSetSize: 50_000 } }],
            getSystemMemoryInfo: () => ({ total: Number.NaN, unrelated: 'value' }),
        });
        emptySysCtrl.sampleNow();
        expect(emptySysCtrl.getSnapshot().current.systemMemory).toBeNull();
    });

    test('enforces exact 60_000 vs 60_001 crash-loop window boundary', () => {
        let clock = 10_000;
        const ctrl = createDesktopNativeHealthController({
            now: () => clock,
            getAppMetrics: () => [],
            getSystemMemoryInfo: () => null,
        });

        expect(ctrl.recordRenderProcessGone({ reason: 'crashed', exitCode: 1 })).toEqual({ action: 'auto-reload' });
        clock = 10_000 + CRASH_LOOP_WINDOW_MS;
        expect(ctrl.recordRenderProcessGone({ reason: 'crashed', exitCode: 1 })).toEqual({ action: 'fallback-dialog' });

        clock = 10_000 + CRASH_LOOP_WINDOW_MS + CRASH_LOOP_WINDOW_MS + 1;
        expect(ctrl.recordRenderProcessGone({ reason: 'crashed', exitCode: 1 })).toEqual({ action: 'auto-reload' });
    });

    test('ignores clean-exit, auto-reloads first crash, trips 60s circuit breaker on second, and records child-process-gone silently', () => {
        let clock = 50_000;
        const ctrl = createDesktopNativeHealthController({
            now: () => clock,
            getAppMetrics: () => [{ type: 'Tab', pid: 2, memory: { workingSetSize: 500_000, privateBytes: 420_000 } }],
            getSystemMemoryInfo: () => ({ total: 16_000_000, free: 4_000_000 }),
        });

        expect(CRASH_LOOP_WINDOW_MS).toBe(60_000);
        expect(CRASH_LOOP_THRESHOLD).toBe(2);

        expect(ctrl.recordRenderProcessGone({ reason: 'clean-exit', exitCode: 0 })).toEqual({ action: 'ignore' });
        expect(ctrl.consumePendingRendererExit()).toBeNull();
        expect(ctrl.getSnapshot().pendingOrLastRendererExit).toBeNull();

        ctrl.sampleNow();
        expect(ctrl.recordRenderProcessGone({ reason: 'oom', exitCode: 137 })).toEqual({ action: 'auto-reload' });
        const pending = ctrl.consumePendingRendererExit();
        expect(pending).toMatchObject({
            platform: 'desktop',
            kind: 'renderer_recovered',
            severity: 'critical',
            reason: 'oom',
            exitStatus: 137,
            timestamp: 50_000,
            shouldPrompt: true,
            crashLoopDetected: false,
            previousCrash: {
                reason: 'oom',
                exitCode: 137,
                crashLoopDetected: false,
            },
        });
        expect(pending.processMemory).toEqual([
            { type: 'Tab', pid: 2, workingSetKb: 500_000, privateBytesKb: 420_000 },
        ]);
        expect(pending.systemMemory).toEqual({ total: 16_000_000, free: 4_000_000 });
        expect(pending.previousCrash.memorySeries).toHaveLength(1);
        expect(ctrl.consumePendingRendererExit()).toBeNull();
        expect(ctrl.getSnapshot().pendingOrLastRendererExit).toMatchObject({
            reason: 'oom',
            exitStatus: 137,
            crashLoopDetected: false,
        });

        clock += 20_000;
        expect(ctrl.recordRenderProcessGone({ reason: 'crashed', exitCode: 1 })).toEqual({ action: 'fallback-dialog' });
        const loopExit = ctrl.consumePendingRendererExit();
        expect(loopExit).toMatchObject({
            reason: 'crashed',
            exitStatus: 1,
            crashLoopDetected: true,
            previousCrash: {
                reason: 'crashed',
                exitCode: 1,
                crashLoopDetected: true,
            },
        });

        clock += 70_000;
        expect(ctrl.recordRenderProcessGone({ reason: 'killed', exitCode: 9 })).toEqual({ action: 'auto-reload' });
        expect(ctrl.consumePendingRendererExit()).toMatchObject({
            reason: 'killed',
            exitStatus: 9,
            crashLoopDetected: false,
        });

        ctrl.recordChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 1, name: 'GPU Process' });
        expect(ctrl.getSnapshot().recentChildExits).toEqual([
            {
                type: 'GPU',
                reason: 'crashed',
                exitCode: 1,
                name: 'GPU Process',
                serviceName: null,
                timestamp: clock,
            },
        ]);
        expect(ctrl.consumePendingRendererExit()).toBeNull();
    });

    test('pauses 10s polling when hidden, resumes idempotently when visible, and clears timer on dispose', () => {
        let clock = 0;
        let sampleCount = 0;
        let nextTimerId = 1;
        const activeTimers = new Map();
        const setIntervalFn = jest.fn((fn, ms) => {
            const id = nextTimerId++;
            activeTimers.set(id, { fn, ms });
            return id;
        });
        const clearIntervalFn = jest.fn((id) => {
            activeTimers.delete(id);
        });

        const ctrl = createDesktopNativeHealthController({
            now: () => clock,
            getAppMetrics: () => {
                sampleCount += 1;
                return [{ type: 'Tab', pid: 10, memory: { workingSetSize: 100_000 + sampleCount } }];
            },
            getSystemMemoryInfo: () => ({ total: 8_000_000, free: 2_000_000 }),
            setIntervalFn,
            clearIntervalFn,
        });

        expect(DESKTOP_SAMPLE_INTERVAL_MS).toBe(10_000);
        ctrl.setVisible(false);
        expect(setIntervalFn).not.toHaveBeenCalled();

        ctrl.setVisible(true);
        ctrl.setVisible(true);
        expect(setIntervalFn).toHaveBeenCalledTimes(1);
        expect(activeTimers.size).toBe(1);
        const [{ fn, ms }] = activeTimers.values();
        expect(ms).toBe(DESKTOP_SAMPLE_INTERVAL_MS);

        clock = 10_000;
        fn();
        expect(ctrl.getSnapshot().memorySeries).toHaveLength(1);

        ctrl.setVisible(false);
        expect(clearIntervalFn).toHaveBeenCalledTimes(1);
        expect(activeTimers.size).toBe(0);

        ctrl.setVisible(true);
        expect(setIntervalFn).toHaveBeenCalledTimes(2);
        expect(activeTimers.size).toBe(1);

        ctrl.dispose();
        ctrl.dispose();
        expect(clearIntervalFn).toHaveBeenCalledTimes(2);
        expect(activeTimers.size).toBe(0);

        ctrl.setVisible(true);
        expect(setIntervalFn).toHaveBeenCalledTimes(2);
    });

    test('bounds memorySeries and recentChildExits rings to configured capacities', () => {
        let clock = 0;
        const ctrl = createDesktopNativeHealthController({
            now: () => {
                clock += 1000;
                return clock;
            },
            getAppMetrics: () => [{ type: 'Tab', pid: 2, memory: { workingSetSize: clock } }],
            getSystemMemoryInfo: () => ({ total: 16_000_000, free: 8_000_000 }),
        });

        for (let i = 0; i < MEMORY_SERIES_CAPACITY + 5; i += 1) {
            ctrl.sampleNow();
        }
        const series = ctrl.getSnapshot().memorySeries;
        expect(series).toHaveLength(MEMORY_SERIES_CAPACITY);
        expect(series[0].sampledAt).toBe(6000);
        expect(series[series.length - 1].sampledAt).toBe((MEMORY_SERIES_CAPACITY + 5) * 1000);

        for (let i = 0; i < CHILD_EXIT_RING_CAPACITY + 4; i += 1) {
            ctrl.recordChildProcessGone({ type: 'Utility', reason: 'crashed', exitCode: i });
        }
        const exits = ctrl.getSnapshot().recentChildExits;
        expect(exits).toHaveLength(CHILD_EXIT_RING_CAPACITY);
        expect(exits[0].exitCode).toBe(4);
        expect(exits[exits.length - 1].exitCode).toBe(CHILD_EXIT_RING_CAPACITY + 3);
    });

    test('returns detached snapshots so caller mutations do not corrupt controller state', () => {
        const ctrl = createDesktopNativeHealthController({
            now: () => 1_000,
            getAppMetrics: () => [{ type: 'Tab', pid: 7, memory: { workingSetSize: 300_000, privateBytes: 250_000 } }],
            getSystemMemoryInfo: () => ({ total: 16_000_000, free: 4_000_000 }),
        });

        ctrl.sampleNow();
        ctrl.recordRenderProcessGone({ reason: 'oom', exitCode: 137 });
        ctrl.recordChildProcessGone({ type: 'GPU', reason: 'killed', exitCode: 9 });

        const snap = ctrl.getSnapshot();
        snap.current.processes[0].workingSetKb = 0;
        snap.memorySeries.push({ sampledAt: 999 });
        snap.recentChildExits[0].reason = 'tampered';
        snap.pendingOrLastRendererExit.previousCrash.memorySeries.length = 0;

        const fresh = ctrl.getSnapshot();
        expect(fresh.current.processes[0].workingSetKb).toBe(300_000);
        expect(fresh.memorySeries).toHaveLength(1);
        expect(fresh.recentChildExits[0].reason).toBe('killed');
        expect(fresh.pendingOrLastRendererExit.previousCrash.memorySeries).toHaveLength(1);
    });

    test('surfaces collector failures and non-array metrics without silently replacing the memory ring', () => {
        let mode = 'ok';
        const ctrl = createDesktopNativeHealthController({
            now: () => 5_000,
            getAppMetrics: () => {
                if (mode === 'throw') {
                    throw new Error('metrics unavailable');
                }
                if (mode === 'non-array') {
                    return { invalid: true };
                }
                return [{ type: 'Browser', pid: 1, memory: { workingSetSize: 80_000 } }];
            },
            getSystemMemoryInfo: () => ({ total: 16_000_000, free: 4_000_000 }),
        });

        ctrl.sampleNow();
        mode = 'throw';
        expect(() => ctrl.sampleNow()).toThrow('metrics unavailable');
        mode = 'non-array';
        expect(() => ctrl.sampleNow()).toThrow(TypeError);
        expect(ctrl.getSnapshot().memorySeries).toHaveLength(1);
    });
});

describe('Desktop preload and main native health wiring', () => {
    test('preload exposes snapshot, pending-exit consume, and unsubscribe-returning onNativeHealth listener', async () => {
        const { exposedName, exposedApi, ipcListeners, invokeCalls } = loadPreloadWithFakeElectron();

        expect(exposedName).toBe('LukerDesktop');
        await exposedApi.getNativeHealthSnapshot();
        await exposedApi.consumePendingRendererExit();
        expect(invokeCalls).toEqual([
            { channel: 'luker:get-native-health-snapshot', payload: undefined },
            { channel: 'luker:consume-pending-renderer-exit', payload: undefined },
        ]);

        const received = [];
        const unsubscribe = exposedApi.onNativeHealth((detail) => received.push(detail));
        expect(typeof unsubscribe).toBe('function');

        ipcListeners.emit('luker:native-health', {}, { kind: 'renderer_recovered', reason: 'oom' });
        expect(received).toEqual([{ kind: 'renderer_recovered', reason: 'oom' }]);

        unsubscribe();
        unsubscribe();
        ipcListeners.emit('luker:native-health', {}, { kind: 'renderer_recovered', reason: 'after_unsub' });
        expect(received).toHaveLength(1);
        expect(ipcListeners.listenerCount('luker:native-health')).toBe(0);

        expect(() => exposedApi.onNativeHealth('invalid')).toThrow(
            expect.objectContaining({
                name: 'TypeError',
                message: 'onNativeHealth callback must be a function',
            }),
        );
    });

    test('desktop package build configuration includes native-health.js', () => {
        const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'desktop-app', 'package.json'), 'utf8'));
        expect(pkgJson.build.files).toContain('native-health.js');
    });
});
