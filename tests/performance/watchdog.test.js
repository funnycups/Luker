// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest } from '@jest/globals';
import { EventEmitter } from '../../public/lib/eventemitter.js';
import { createDomProbe } from '../../public/scripts/performance/dom-probe.js';
import { createLongFrameObserver } from '../../public/scripts/performance/long-frame-observer.js';
import { createNativeHealthBridge } from '../../public/scripts/performance/native-health-bridge.js';
import { createPerformanceWatchdog } from '../../public/scripts/performance/watchdog.js';

function createMockDomProbe(overrides = {}) {
    return {
        start: jest.fn(),
        stop: jest.fn(),
        readSnapshot: jest.fn(() => null),
        sampleNow: jest.fn(() => null),
        getTrendSnapshot: jest.fn(() => ({
            samples: [],
            mainNodes: 100,
            totalNodes: 100,
            netGrowthNodes: 0,
            windowSec: 0,
            iframes: [],
        })),
        getInjectedScripts: jest.fn(() => []),
        captureDiff: jest.fn(() => null),
        ...overrides,
    };
}

function createMockLongFrameObserver(overrides = {}) {
    return {
        start: jest.fn(),
        stop: jest.fn(),
        getApiMode: jest.fn(() => 'long-animation-frame'),
        getRecentLongFrames: jest.fn(() => []),
        reset: jest.fn(),
        ...overrides,
    };
}

function createMockNativeBridge(overrides = {}) {
    return {
        start: jest.fn(),
        stop: jest.fn(),
        detectPlatform: jest.fn(() => 'web'),
        getSnapshot: jest.fn(async () => ({
            platform: 'web',
            current: null,
            recentPressureEvents: [],
            pendingOrLastRendererExit: null,
            cdpMetricsSeries: [],
        })),
        consumePendingRendererExit: jest.fn(async () => null),
        ...overrides,
    };
}

function createFakeWindow(overrides = {}) {
    const listeners = new Map();
    return {
        addEventListener(type, fn) {
            if (!listeners.has(type)) {
                listeners.set(type, new Set());
            }
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
        },
        dispatchEvent(event) {
            for (const fn of listeners.get(event.type) ?? []) {
                fn(event);
            }
        },
        ...overrides,
    };
}

describe('native health bridge', () => {
    test('detects platforms in priority order and falls back to web', () => {
        expect(createNativeHealthBridge({ windowRef: createFakeWindow() }).detectPlatform()).toBe('web');
        expect(createNativeHealthBridge({ windowRef: null }).detectPlatform()).toBe('web');
        expect(createNativeHealthBridge({ windowRef: createFakeWindow({ LukerAndroid: {} }) }).detectPlatform()).toBe('android');
        expect(createNativeHealthBridge({ windowRef: createFakeWindow({ LukerDesktop: {} }) }).detectPlatform()).toBe('desktop');
        expect(createNativeHealthBridge({ windowRef: createFakeWindow({ LukerHarmony: {} }) }).detectPlatform()).toBe('harmony');
        expect(createNativeHealthBridge({ windowRef: createFakeWindow({ LukerIOS: {} }) }).detectPlatform()).toBe('ios');
    });

    test('parses sync JSON string responses from Android and HarmonyOS bridges', async () => {
        const androidBridge = createNativeHealthBridge({
            windowRef: createFakeWindow({
                LukerAndroid: {
                    getNativeHealthSnapshot: () => JSON.stringify({
                        current: { pssKb: { total: 42000 } },
                        recentPressureEvents: [],
                        pendingOrLastRendererExit: null,
                        cdpMetricsSeries: [{ nodes: 1200 }],
                    }),
                    consumePendingRendererExit: () => JSON.stringify({
                        kind: 'renderer_recovered',
                        severity: 'critical',
                        reason: 'render_process_gone',
                        shouldPrompt: true,
                        timestamp: 1234,
                    }),
                },
            }),
        });

        expect(await androidBridge.getSnapshot()).toEqual({
            platform: 'android',
            current: { pssKb: { total: 42000 } },
            recentPressureEvents: [],
            pendingOrLastRendererExit: null,
            cdpMetricsSeries: [{ nodes: 1200 }],
        });
        expect(await androidBridge.consumePendingRendererExit()).toEqual({
            platform: 'android',
            kind: 'renderer_recovered',
            severity: 'critical',
            reason: 'render_process_gone',
            shouldPrompt: true,
            timestamp: 1234,
        });

        const harmonyBridge = createNativeHealthBridge({
            windowRef: createFakeWindow({
                LukerHarmony: {
                    getNativeHealthSnapshot: () => JSON.stringify({ current: { pssKb: 9000 } }),
                    consumePendingRendererExit: () => '',
                },
            }),
        });
        expect((await harmonyBridge.getSnapshot()).platform).toBe('harmony');
        expect(await harmonyBridge.consumePendingRendererExit()).toBeNull();
    });

    test('awaits Promise responses from Desktop and iOS bridges', async () => {
        const desktopBridge = createNativeHealthBridge({
            windowRef: createFakeWindow({
                LukerDesktop: {
                    getNativeHealthSnapshot: async () => ({
                        platform: 'desktop',
                        current: { workingSetKb: 80000 },
                        recentPressureEvents: [],
                        pendingOrLastRendererExit: null,
                        cdpMetricsSeries: [],
                    }),
                    consumePendingRendererExit: async () => null,
                },
            }),
        });

        expect(await desktopBridge.getSnapshot()).toMatchObject({
            platform: 'desktop',
            current: { workingSetKb: 80000 },
        });
        expect(await desktopBridge.consumePendingRendererExit()).toBeNull();

        const iosBridge = createNativeHealthBridge({
            windowRef: createFakeWindow({
                LukerIOS: {
                    getNativeHealthSnapshot: async () => ({ current: { physFootprintBytes: 2048 } }),
                    consumePendingRendererExit: async () => ({
                        kind: 'renderer_recovered',
                        reason: 'background_reclaim',
                        shouldPrompt: false,
                        timestamp: 555,
                    }),
                },
            }),
        });

        expect(await iosBridge.getSnapshot()).toMatchObject({
            platform: 'ios',
            current: { physFootprintBytes: 2048 },
        });
        expect(await iosBridge.consumePendingRendererExit()).toMatchObject({
            platform: 'ios',
            shouldPrompt: false,
        });
    });

    test('surfaces missing methods, invalid JSON, and bridge errors explicitly', async () => {
        const missingBridge = createNativeHealthBridge({
            windowRef: createFakeWindow({ LukerAndroid: {} }),
        });
        const missingSnap = await missingBridge.getSnapshot();
        expect(missingSnap.platform).toBe('android');
        expect(missingSnap.error).toContain('LukerAndroid.getNativeHealthSnapshot');
        const missingExit = await missingBridge.consumePendingRendererExit();
        expect(missingExit.error).toContain('LukerAndroid.consumePendingRendererExit');

        const badJsonBridge = createNativeHealthBridge({
            windowRef: createFakeWindow({
                LukerHarmony: {
                    getNativeHealthSnapshot: () => '{bad json',
                    consumePendingRendererExit: () => '[]',
                },
            }),
        });
        expect((await badJsonBridge.getSnapshot()).error).toContain('getNativeHealthSnapshot');
        expect((await badJsonBridge.consumePendingRendererExit()).error).toContain('consumePendingRendererExit');

        const throwingBridge = createNativeHealthBridge({
            windowRef: createFakeWindow({
                LukerIOS: {
                    getNativeHealthSnapshot: async () => { throw new Error('ipc closed'); },
                    consumePendingRendererExit: async () => { throw new Error('bridge timeout'); },
                },
            }),
        });
        expect((await throwingBridge.getSnapshot()).error).toContain('ipc closed');
        expect((await throwingBridge.consumePendingRendererExit()).error).toContain('bridge timeout');
    });

    test('subscribes to luker:native-health and LukerDesktop.onNativeHealth and unsubscribes on stop', () => {
        const received = [];
        let desktopCb = null;
        const unsubscribe = jest.fn();
        const win = createFakeWindow({
            LukerDesktop: {
                onNativeHealth: jest.fn((cb) => {
                    desktopCb = cb;
                    return unsubscribe;
                }),
            },
        });
        const bridge = createNativeHealthBridge({
            windowRef: win,
            onHealthEvent: (detail) => received.push(detail),
        });

        bridge.start();
        bridge.start();
        expect(win.LukerDesktop.onNativeHealth).toHaveBeenCalledTimes(1);

        win.dispatchEvent({
            type: 'luker:native-health',
            detail: { kind: 'memory_pressure', severity: 'critical', reason: 'low_mem' },
        });
        desktopCb({ kind: 'renderer_recovered', severity: 'critical', reason: 'oom', shouldPrompt: true });
        expect(received).toHaveLength(2);
        expect(received[0].platform).toBe('desktop');
        expect(received[1].reason).toBe('oom');

        bridge.stop();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        win.dispatchEvent({
            type: 'luker:native-health',
            detail: { kind: 'memory_pressure', severity: 'critical', reason: 'after_stop' },
        });
        desktopCb({ kind: 'memory_pressure', severity: 'critical', reason: 'after_stop_ipc' });
        expect(received).toHaveLength(2);
    });
});

describe('PerformanceWatchdog coordinator', () => {
    test('suppresses frontend alerts during 15s startup grace period but still prompts on renderer_recovered with shouldPrompt=true', async () => {
        let clock = 1000;
        const shownAlerts = [];
        const emitter = new EventEmitter();
        const domProbe = createMockDomProbe();
        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: emitter,
            onShowAlert: (alert) => shownAlerts.push(alert),
            nativeBridge: createMockNativeBridge({
                detectPlatform: () => 'android',
                getSnapshot: async () => ({
                    platform: 'android',
                    current: null,
                    recentPressureEvents: [],
                    pendingOrLastRendererExit: null,
                    cdpMetricsSeries: [],
                }),
                consumePendingRendererExit: async () => ({
                    platform: 'android',
                    kind: 'renderer_recovered',
                    severity: 'critical',
                    reason: 'render_process_gone',
                    shouldPrompt: true,
                    timestamp: 900,
                    previousCrash: { didCrash: false, foreground: true },
                }),
            }),
            domProbe,
            longFrameObserver: createMockLongFrameObserver(),
            fetchNodeMemory: async () => ({ available: false, rss: 0, heapUsed: 0, error: 'forbidden' }),
        });

        watchdog.start();
        await watchdog.onAppReady();
        expect(shownAlerts).toHaveLength(1);
        expect(shownAlerts[0].kind).toBe('renderer_recovered');
        expect(watchdog.getLatestAlert().kind).toBe('renderer_recovered');

        // Frontend slow event during 15s grace period is recorded in report and triggers post-event DOM probe, but does NOT trigger popup
        emitter.on('message_sent', () => { clock += 600; }, { pluginId: 'ext-x' });
        emitter.emitAndWait('message_sent');
        expect(shownAlerts).toHaveLength(1);
        expect(domProbe.sampleNow).toHaveBeenCalledTimes(1);

        // After grace period ends, slow event triggers popup, then 10m cooldown suppresses duplicate
        clock += 20_000;
        emitter.emitAndWait('message_sent');
        expect(shownAlerts).toHaveLength(2);
        expect(shownAlerts[1].kind).toBe('event_blocking');
        emitter.emitAndWait('message_sent');
        expect(shownAlerts).toHaveLength(2);
        expect(domProbe.sampleNow).toHaveBeenCalledTimes(3);
    });

    test('retains startup-grace frames and listener hits in reports without contaminating post-grace sliding-window alerts', async () => {
        let clock = 7_000;
        const shownAlerts = [];
        const emitter = new EventEmitter();
        let emitEntries = null;

        class FakeLongTaskObserver {
            static supportedEntryTypes = ['longtask'];
            constructor(cb) { emitEntries = cb; }
            observe() {}
            disconnect() {}
        }

        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: emitter,
            onShowAlert: (a) => shownAlerts.push(a),
            PerformanceObserverCtor: FakeLongTaskObserver,
            domProbe: createMockDomProbe(),
            nativeBridge: createMockNativeBridge(),
            fetchNodeMemory: async () => ({ available: true, rss: 100, heapUsed: 50, error: null }),
        });

        watchdog.start();
        await watchdog.onAppReady(); // appReadyAt = 7_000, grace ends at 22_000

        // Accumulate 4,000 ms of long frames and 1,600 ms of listener hits inside the 15 s startup grace window.
        clock = 18_000;
        emitEntries({
            getEntries: () => [
                { startTime: 8_000, duration: 1_000, attribution: [{ containerType: 'window' }] },
                { startTime: 11_000, duration: 1_000, attribution: [{ containerType: 'window' }] },
                { startTime: 14_000, duration: 1_000, attribution: [{ containerType: 'window' }] },
                { startTime: 17_000, duration: 1_000, attribution: [{ containerType: 'window' }] },
            ],
        });
        let stepMs = 400;
        emitter.on('chat_changed', () => { clock += stepMs; }, { pluginId: 'ext-init' });
        for (let i = 0; i < 4; i += 1) {
            emitter.emitAndWait('chat_changed');
        }
        expect(shownAlerts).toHaveLength(0);

        // Cross the grace boundary (22_000): a minor 90 ms frame or 80 ms listener hit must NOT retroactively sum grace-window samples.
        clock = 22_100;
        emitEntries({
            getEntries: () => [
                { startTime: 21_980, duration: 150, attribution: [{ containerType: 'window' }] },
                { startTime: 22_010, duration: 90, attribution: [{ containerType: 'window' }] },
            ],
        });
        stepMs = 80;
        emitter.emitAndWait('chat_changed');
        expect(shownAlerts).toHaveLength(0);

        // Diagnostic report still retains the grace-period history still inside the 15 s / 60 s retention windows.
        const report = await watchdog.buildReport();
        expect(report.longFrames.length).toBeGreaterThanOrEqual(5);
        expect(report.eventHotspots.find((h) => h.pluginId === 'ext-init')?.hits).toBe(5);

        watchdog.stop();
    });

    test('deduplicates same suspectKey across cooldown window while allowing distinct suspects after cooldown', async () => {
        let clock = 50_000;
        const shownAlerts = [];
        const emitter = new EventEmitter();
        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: emitter,
            onShowAlert: (a) => shownAlerts.push(a),
            nativeBridge: createMockNativeBridge(),
            domProbe: createMockDomProbe(),
            longFrameObserver: createMockLongFrameObserver(),
            fetchNodeMemory: async () => ({ available: true, rss: 10, heapUsed: 5, error: null }),
        });

        watchdog.start();
        await watchdog.onAppReady();
        clock += 20_000;

        emitter.on('message_sent', () => { clock += 600; }, { pluginId: 'ext-a' });
        emitter.emitAndWait('message_sent');
        expect(shownAlerts).toHaveLength(1);

        // Advance past 10m cooldown; same suspect stays suppressed
        clock += 610_000;
        emitter.emitAndWait('message_sent');
        expect(shownAlerts).toHaveLength(1);

        // Distinct suspect after cooldown triggers a new alert
        emitter.on('worldinfo_updated', () => { clock += 600; }, { pluginId: 'ext-b' });
        emitter.emitAndWait('worldinfo_updated');
        expect(shownAlerts).toHaveLength(2);
        expect(shownAlerts[1].pluginId).toBe('ext-b');
    });

    test('does not prompt for background reclamation (shouldPrompt=false) and includes registered slowRegexStats + explicit nodeMemory error in report', async () => {
        const shownAlerts = [];
        const watchdog = createPerformanceWatchdog({
            now: () => 50_000,
            eventSource: new EventEmitter(),
            onShowAlert: (a) => shownAlerts.push(a),
            nativeBridge: createMockNativeBridge({
                detectPlatform: () => 'ios',
                getSnapshot: async () => ({
                    platform: 'ios',
                    current: { physFootprintBytes: 1234 },
                    recentPressureEvents: [],
                    pendingOrLastRendererExit: { shouldPrompt: false, reason: 'background_reclaim' },
                    cdpMetricsSeries: [],
                }),
                consumePendingRendererExit: async () => ({
                    platform: 'ios',
                    kind: 'renderer_recovered',
                    severity: 'warning',
                    reason: 'background_reclaim',
                    shouldPrompt: false,
                    timestamp: 49_000,
                }),
            }),
            domProbe: createMockDomProbe({
                getTrendSnapshot: () => ({ samples: [], mainNodes: 50, totalNodes: 50, netGrowthNodes: 0, windowSec: 0, iframes: [] }),
            }),
            longFrameObserver: createMockLongFrameObserver({
                getApiMode: () => 'longtask',
            }),
            fetchNodeMemory: async () => ({ available: false, rss: 0, heapUsed: 0, error: 'HTTP 403' }),
        });

        watchdog.registerSignalProvider('slowRegexStats', () => [{ id: 'r1', peakMs: 612, hits: 2 }]);
        watchdog.start();
        await watchdog.onAppReady();

        expect(shownAlerts).toHaveLength(0);
        const report = await watchdog.buildReport({ trigger: { kind: 'manual', summary: 'manual check' } });
        expect(report.schemaVersion).toBe(1);
        expect(report.environment.longFrameApi).toBe('longtask');
        expect(report.slowRegexStats).toEqual([{ id: 'r1', peakMs: 612, hits: 2 }]);
        expect(report.nodeMemory).toEqual({ available: false, rss: 0, heapUsed: 0, error: 'HTTP 403' });
        expect(report.nativeHealth.platform).toBe('ios');
        expect(report.nativeHealth.pendingOrLastRendererExit).toMatchObject({
            reason: 'background_reclaim',
            shouldPrompt: false,
        });
        expect(watchdog.getLastReport()).toBe(report);

        watchdog.unregisterSignalProvider('slowRegexStats');
        const reportAfterUnregister = await watchdog.buildReport();
        expect(reportAfterUnregister.slowRegexStats).toEqual([]);
    });

    test('surfaces signal provider errors and native consume errors in report without swallowing', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const watchdog = createPerformanceWatchdog({
                now: () => 50_000,
                eventSource: new EventEmitter(),
                nativeBridge: createMockNativeBridge({
                    detectPlatform: () => 'android',
                    consumePendingRendererExit: async () => ({ platform: 'android', error: 'bridge read failed' }),
                    getSnapshot: async () => ({
                        platform: 'android',
                        current: null,
                        recentPressureEvents: [],
                        pendingOrLastRendererExit: null,
                        cdpMetricsSeries: [],
                    }),
                }),
                domProbe: createMockDomProbe(),
                longFrameObserver: createMockLongFrameObserver(),
                fetchNodeMemory: async () => { throw new Error('network offline'); },
            });
            watchdog.registerSignalProvider('slowRegexStats', () => { throw new Error('regex stats boom'); });
            watchdog.start();
            await watchdog.onAppReady();

            const report = await watchdog.buildReport();
            expect(report.slowRegexStats).toEqual([]);
            expect(report.signalErrors).toEqual({ slowRegexStats: 'regex stats boom' });
            expect(report.nodeMemory).toEqual({ available: false, rss: 0, heapUsed: 0, error: 'network offline' });
            expect(report.nativeHealth.consumeError).toBe('bridge read failed');
            expect(report.nativeHealth.error).toBe('bridge read failed');
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('muteForSession suppresses all subsequent automatic alerts without disabling manual buildReport', async () => {
        let clock = 50_000;
        const shownAlerts = [];
        const emitter = new EventEmitter();
        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: emitter,
            onShowAlert: (a) => shownAlerts.push(a),
            nativeBridge: createMockNativeBridge({
                getSnapshot: async () => null,
            }),
            domProbe: createMockDomProbe({
                getTrendSnapshot: () => ({ samples: [], mainNodes: 10, totalNodes: 10, netGrowthNodes: 0, windowSec: 0, iframes: [] }),
            }),
            longFrameObserver: createMockLongFrameObserver({
                getApiMode: () => 'none',
            }),
            fetchNodeMemory: async () => ({ available: true, rss: 100, heapUsed: 50, error: null }),
        });

        watchdog.start();
        await watchdog.onAppReady();
        expect(watchdog.isMutedForSession()).toBe(false);
        clock += 20_000;
        watchdog.muteForSession();
        expect(watchdog.isMutedForSession()).toBe(true);
        emitter.on('message_sent', () => { clock += 600; }, { pluginId: 'ext-muted' });
        emitter.emitAndWait('message_sent');
        expect(shownAlerts).toHaveLength(0);
        const report = await watchdog.buildReport();
        expect(report.eventHotspots).toHaveLength(1);
        expect(report.environment.longFrameApi).toBe('none');
    });

    test('prompts on critical native memory_pressure events and records warning events silently', async () => {
        let clock = 1000;
        const listeners = new Map();
        const win = {
            LukerIOS: {
                getNativeHealthSnapshot: async () => ({
                    platform: 'ios',
                    current: { physFootprintBytes: 900_000 },
                    recentPressureEvents: [],
                    pendingOrLastRendererExit: null,
                    cdpMetricsSeries: [],
                }),
                consumePendingRendererExit: async () => null,
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type).add(fn);
            },
            removeEventListener(type, fn) {
                listeners.get(type)?.delete(fn);
            },
            dispatchEvent(event) {
                for (const fn of listeners.get(event.type) ?? []) fn(event);
            },
        };
        const shownAlerts = [];
        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            windowRef: win,
            eventSource: new EventEmitter(),
            onShowAlert: (a) => shownAlerts.push(a),
            domProbe: createMockDomProbe(),
            longFrameObserver: createMockLongFrameObserver(),
            fetchNodeMemory: async () => ({ available: true, rss: 1, heapUsed: 1, error: null }),
        });

        watchdog.start();
        await watchdog.onAppReady();

        win.dispatchEvent({
            type: 'luker:native-health',
            detail: { platform: 'ios', kind: 'memory_pressure', severity: 'warning', reason: 'pressure_warning', timestamp: 1100, shouldPrompt: false },
        });
        expect(shownAlerts).toHaveLength(0);

        win.dispatchEvent({
            type: 'luker:native-health',
            detail: { platform: 'ios', kind: 'memory_pressure', severity: 'critical', reason: 'didReceiveMemoryWarning', timestamp: 1200, shouldPrompt: true },
        });
        expect(shownAlerts).toHaveLength(1);
        expect(shownAlerts[0].kind).toBe('memory_pressure');

        const report = await watchdog.buildReport();
        expect(report.nativeHealth.recentPressureEvents).toHaveLength(2);
    });

    test('runProfile captures before/after DOM diff, window events/LoAF, and updates lastReport', async () => {
        let clock = 50_000;
        const emitter = new EventEmitter();
        const baseline = { at: 50_000, mainNodes: 100, iframeTotalNodes: 20, totalNodes: 120, iframes: [] };
        const diff = { elapsedMs: 3000, mainDelta: 15, iframeTotalDelta: 500, totalDelta: 515, iframeDeltas: [] };
        const domProbe = createMockDomProbe({
            readSnapshot: jest.fn(() => baseline),
            captureDiff: jest.fn(() => diff),
        });
        const longFrameObserver = createMockLongFrameObserver({
            getRecentLongFrames: jest.fn(() => [
                { startTime: 49_000, durationMs: 200, blockingMs: 150, recentEvents: [] },
                { startTime: 51_000, durationMs: 300, blockingMs: 250, recentEvents: [] },
            ]),
        });
        const runSelfProfile = jest.fn(async ({ durationMs, signal }) => {
            expect(durationMs).toBe(2500);
            expect(signal).toBeDefined();
            clock += 2500;
            emitter.emitAndWait('worldinfo_updated');
            clock += 500;
            return {
                ok: true,
                sampledDurationMs: 3000,
                sampleCount: 120,
                bufferFull: false,
                hotFunctions: [{ url: 'app.js', functionName: 'render', line: 10, column: 2, selfSamples: 30, totalSamples: 50 }],
            };
        });
        const controller = new AbortController();
        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: emitter,
            domProbe,
            longFrameObserver,
            nativeBridge: createMockNativeBridge(),
            runSelfProfile,
            fetchNodeMemory: async () => ({ available: true, rss: 200, heapUsed: 100, error: null }),
        });

        watchdog.start();
        const result = await watchdog.runProfile({ durationMs: 2500, signal: controller.signal });
        expect(domProbe.readSnapshot).toHaveBeenCalledTimes(1);
        expect(domProbe.sampleNow).not.toHaveBeenCalled();
        expect(domProbe.captureDiff).toHaveBeenCalledWith(baseline);
        expect(result.domDiff).toEqual(diff);
        expect(result.windowEvents.map((e) => e.event)).toEqual(['worldinfo_updated']);
        expect(result.windowLongFrames).toHaveLength(1);
        expect(result.windowLongFrames[0].startTime).toBe(51_000);
        expect(result.report.selfProfile).toEqual({
            sampledDurationMs: 3000,
            sampleCount: 120,
            bufferFull: false,
            hotFunctions: [{ url: 'app.js', functionName: 'render', line: 10, column: 2, selfSamples: 30, totalSamples: 50 }],
        });
        expect(watchdog.getLastReport()).toBe(result.report);
    });

    test('runProfile retains business events emitted within the first 500ms of a 3000ms window and excludes pre-window events', async () => {
        let clock = 50_000;
        const emitter = new EventEmitter();
        const runSelfProfile = jest.fn(async () => {
            clock += 200;
            emitter.emitAndWait('message_sent');
            clock += 2300;
            emitter.emitAndWait('worldinfo_updated');
            clock += 500;
            return {
                ok: true,
                sampledDurationMs: 3000,
                sampleCount: 100,
                bufferFull: false,
                hotFunctions: [],
            };
        });
        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: emitter,
            domProbe: createMockDomProbe(),
            longFrameObserver: createMockLongFrameObserver(),
            nativeBridge: createMockNativeBridge(),
            runSelfProfile,
            fetchNodeMemory: async () => ({ available: true, rss: 200, heapUsed: 100, error: null }),
        });

        watchdog.start();
        // Pre-window event must not leak into the profile window.
        emitter.emitAndWait('chat_changed');
        clock += 500;

        const result = await watchdog.runProfile({ durationMs: 3000 });
        expect(result.windowEvents).toEqual([
            { event: 'message_sent', at: 50_700, deltaMs: 2800 },
            { event: 'worldinfo_updated', at: 53_000, deltaMs: 500 },
        ]);
    });

    test('default fetchNodeMemory handles 200 OK, non-2xx error body, and malformed payload explicitly', async () => {
        const originalFetch = globalThis.fetch;
        try {
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({ memoryUsage: { rss: 4096, heapUsed: 2048 } }),
            }));
            const watchdogOk = createPerformanceWatchdog({
                getRequestHeaders: () => ({ 'X-CSRF-Token': 'abc' }),
                domProbe: createMockDomProbe(),
                longFrameObserver: createMockLongFrameObserver(),
                nativeBridge: createMockNativeBridge(),
            });
            const okReport = await watchdogOk.buildReport();
            expect(globalThis.fetch).toHaveBeenCalledWith('/api/debug/capture/memory', {
                headers: { 'X-CSRF-Token': 'abc' },
            });
            expect(okReport.nodeMemory).toEqual({ available: true, rss: 4096, heapUsed: 2048, error: null });

            globalThis.fetch = jest.fn(async () => ({
                ok: false,
                status: 403,
                json: async () => ({ error: 'admin only' }),
            }));
            const errReport = await watchdogOk.buildReport();
            expect(errReport.nodeMemory).toEqual({ available: false, rss: 0, heapUsed: 0, error: 'HTTP 403: admin only' });

            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({}),
            }));
            const badPayloadReport = await watchdogOk.buildReport();
            expect(badPayloadReport.nodeMemory.available).toBe(false);
            expect(badPayloadReport.nodeMemory.error).toContain('memoryUsage');
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    test('forwards Desktop memorySeries and recentChildExits through native-health-bridge into watchdog.buildReport().nativeHealth', async () => {
        const memorySeries = [
            {
                sampledAt: 10_000,
                processes: [{ type: 'Tab', pid: 2, workingSetKb: 500_000, privateBytesKb: null }],
                systemMemory: { total: 16_000_000, free: 4_000_000 },
            },
        ];
        const recentChildExits = [
            {
                type: 'GPU',
                reason: 'crashed',
                exitCode: 1,
                name: 'GPU Process',
                serviceName: null,
                timestamp: 12_000,
            },
        ];
        const win = createFakeWindow({
            LukerDesktop: {
                getNativeHealthSnapshot: async () => ({
                    platform: 'desktop',
                    current: memorySeries[0],
                    memorySeries,
                    recentPressureEvents: [],
                    recentChildExits,
                    pendingOrLastRendererExit: null,
                }),
                consumePendingRendererExit: async () => null,
            },
        });

        const bridge = createNativeHealthBridge({ windowRef: win });
        const bridgeSnapshot = await bridge.getSnapshot();
        expect(bridgeSnapshot.memorySeries).toEqual(memorySeries);
        expect(bridgeSnapshot.recentChildExits).toEqual(recentChildExits);
        expect(bridgeSnapshot.memorySeries).not.toBe(memorySeries);
        expect(bridgeSnapshot.recentChildExits).not.toBe(recentChildExits);

        const watchdog = createPerformanceWatchdog({
            now: () => 20_000,
            windowRef: win,
            eventSource: new EventEmitter(),
            domProbe: createMockDomProbe(),
            longFrameObserver: createMockLongFrameObserver(),
            fetchNodeMemory: async () => ({ available: true, rss: 1024, heapUsed: 512, error: null }),
        });

        const report = await watchdog.buildReport({ trigger: { kind: 'manual', summary: 'desktop snapshot' } });
        expect(report.nativeHealth.platform).toBe('desktop');
        expect(report.nativeHealth.memorySeries).toEqual(memorySeries);
        expect(report.nativeHealth.recentChildExits).toEqual(recentChildExits);
        expect(report.nativeHealth.memorySeries).not.toBe(memorySeries);
        expect(report.nativeHealth.recentChildExits).not.toBe(recentChildExits);
    });

    test('runProfile captures long frames across >15s windows and keeps previous valid lastSelfProfile when aborted', async () => {
        let clock = 50_000;
        let emitEntries = null;
        class FakeLoafObserver {
            static supportedEntryTypes = ['long-animation-frame'];
            constructor(cb) { emitEntries = cb; }
            observe() {}
            disconnect() {}
        }
        const longFrameObserver = createLongFrameObserver({
            PerformanceObserverCtor: FakeLoafObserver,
            now: () => clock,
        });
        let nextProfileResult = {
            ok: true,
            sampledDurationMs: 20_000,
            sampleCount: 42,
            bufferFull: false,
            hotFunctions: [{ url: 'app.js', functionName: 'heavy', line: 1, column: 1, selfSamples: 20, totalSamples: 25 }],
        };
        const runSelfProfile = jest.fn(async () => {
            if (nextProfileResult.ok) {
                clock = 51_000;
                emitEntries({
                    getEntries: () => [{ startTime: 50_500, duration: 250, blockingDuration: 200, scripts: [] }],
                });
                clock = 70_000;
                emitEntries({
                    getEntries: () => [{ startTime: 69_000, duration: 300, blockingDuration: 250, scripts: [] }],
                });
            }
            return nextProfileResult;
        });

        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: new EventEmitter(),
            domProbe: createMockDomProbe(),
            longFrameObserver,
            nativeBridge: createMockNativeBridge(),
            runSelfProfile,
            fetchNodeMemory: async () => ({ available: true, rss: 200, heapUsed: 100, error: null }),
        });

        watchdog.start();
        const firstRun = await watchdog.runProfile({ durationMs: 20_000 });
        expect(firstRun.windowLongFrames.map((f) => f.startTime)).toEqual([50_500, 69_000]);
        expect(firstRun.report.selfProfile.sampleCount).toBe(42);

        nextProfileResult = { ok: false, reason: 'aborted' };
        const abortedRun = await watchdog.runProfile({ durationMs: 3_000 });
        expect(abortedRun.report.selfProfile).toEqual({ ok: false, reason: 'aborted' });

        const subsequentReport = await watchdog.buildReport();
        expect(subsequentReport.selfProfile).toEqual(firstRun.report.selfProfile);
    });

    test('captures latest domTrend and freezes it into lastAlertSnapshot when event_blocking fires', async () => {
        let clock = 50_000;
        let mainNodes = 1_000;
        const fakeDoc = {
            visibilityState: 'visible',
            addEventListener: () => {},
            removeEventListener: () => {},
            getElementsByTagName: (tag) => (tag === '*' ? { length: mainNodes } : []),
        };
        const domProbe = createDomProbe({ documentRef: fakeDoc, now: () => clock });
        const shownAlerts = [];
        const emitter = new EventEmitter();
        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: emitter,
            documentRef: fakeDoc,
            domProbe,
            onShowAlert: (alert) => {
                shownAlerts.push({ kind: alert.kind, latestAtCall: watchdog.getLatestAlert()?.kind });
            },
            nativeBridge: createMockNativeBridge(),
            longFrameObserver: createMockLongFrameObserver(),
            fetchNodeMemory: async () => ({ available: true, rss: 100, heapUsed: 50, error: null }),
        });

        watchdog.start();
        try {
            await watchdog.onAppReady();
            domProbe.sampleNow();

            clock += 20_000;
            mainNodes = 2_500;
            emitter.on('worldinfo_updated', () => { clock += 600; }, { pluginId: 'ext-culprit' });
            emitter.emitAndWait('worldinfo_updated');

            expect(shownAlerts).toEqual([
                { kind: 'event_blocking', latestAtCall: 'event_blocking' },
            ]);
            expect(watchdog.getLatestAlert()?.kind).toBe('event_blocking');
            expect(watchdog.getLastAlertSnapshot()?.domTrend).toMatchObject({
                mainNodes: 2_500,
                totalNodes: 2_500,
                netGrowthNodes: 1_500,
            });

            // Subsequent DOM sampling must not mutate the frozen alert snapshot.
            mainNodes = 4_000;
            domProbe.sampleNow();
            expect(watchdog.getLastAlertSnapshot()?.domTrend).toMatchObject({
                mainNodes: 2_500,
                totalNodes: 2_500,
                netGrowthNodes: 1_500,
            });
        } finally {
            watchdog.stop();
        }
    });

    test('rejects non-finite node memory values and records error for non-array slowRegexStats', async () => {
        const originalFetch = globalThis.fetch;
        try {
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({ memoryUsage: { rss: 'bad', heapUsed: 2048 } }),
            }));
            const watchdog = createPerformanceWatchdog({
                domProbe: createMockDomProbe(),
                longFrameObserver: createMockLongFrameObserver(),
                nativeBridge: createMockNativeBridge(),
            });
            watchdog.registerSignalProvider('slowRegexStats', () => ({ invalid: true }));

            const report = await watchdog.buildReport();
            expect(report.nodeMemory).toEqual({
                available: false,
                rss: 0,
                heapUsed: 0,
                error: 'Invalid node memory metrics payload',
            });
            expect(report.slowRegexStats).toEqual([]);
            expect(report.signalErrors).toEqual({
                slowRegexStats: 'slowRegexStats provider returned a non-array value',
            });
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    test('freezes lastAlertSnapshot on sustained_long_frames so later sliding windows and manual snapshots preserve original trigger evidence', async () => {
        let clock = 10_000;
        let emitEntries = null;
        class FakeLongTaskObserver {
            static supportedEntryTypes = ['longtask'];
            constructor(cb) { emitEntries = cb; }
            observe() {}
            disconnect() {}
        }

        const shownAlerts = [];
        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            eventSource: new EventEmitter(),
            onShowAlert: (a) => shownAlerts.push(a),
            PerformanceObserverCtor: FakeLongTaskObserver,
            domProbe: createMockDomProbe({
                getTrendSnapshot: () => ({
                    samples: [{ at: clock, atIso: 't', mainNodes: 23_000, iframeTotalNodes: 0, totalNodes: 23_000 }],
                    mainNodes: 23_000,
                    iframeTotalNodes: 0,
                    totalNodes: 23_000,
                    netGrowthNodes: 0,
                    windowSec: 0,
                    iframes: [],
                    topContainers: { topSettingsHolder: 18_000, chat: 1200, drawers: { WorldInfo: { nodes: 9000, open: false } } },
                }),
            }),
            nativeBridge: createMockNativeBridge(),
            fetchNodeMemory: async () => ({ available: true, rss: 100, heapUsed: 50, error: null }),
        });

        watchdog.start();
        await watchdog.onAppReady();
        clock = 30_000;

        emitEntries({
            getEntries: () => [
                { startTime: 29_100, duration: 900, attribution: [{ containerType: 'window' }] },
                { startTime: 29_400, duration: 900, attribution: [{ containerType: 'window' }] },
                { startTime: 29_700, duration: 900, attribution: [{ containerType: 'window' }] },
                { startTime: 29_900, duration: 600, attribution: [{ containerType: 'window' }] },
            ],
        });
        expect(shownAlerts).toHaveLength(1);

        // Advance past the 15 s sliding window and take a manual snapshot.
        clock = 50_000;
        const manualReport = await watchdog.buildReport({
            trigger: { kind: 'manual', summary: 'wb_perf_report snapshot' },
        });
        expect(manualReport.trigger.kind).toBe('manual');
        expect(manualReport.longFrames).toEqual([]);
        expect(manualReport.lastAlertSnapshot).not.toBeNull();
        expect(manualReport.lastAlertSnapshot.trigger).toMatchObject({
            kind: 'sustained_long_frames',
            triggerRule: 'sliding_window',
            frameCount: 4,
            windowBlockingMs: 3300,
        });
        expect(manualReport.lastAlertSnapshot.longFrames).toHaveLength(4);
        expect(manualReport.lastAlertSnapshot.longFrames[0].forcedStyleAndLayoutMs).toBeNull();
        expect(manualReport.lastAlertSnapshot.domTrend.topContainers.drawers.WorldInfo).toEqual({ nodes: 9000, open: false });

        watchdog.stop();
    });

    test('records coalesced resize, visibility, and top-bar drawer toggle UI context events into recentEvents and cleans up on stop', async () => {
        let clock = 40_000;
        const winListeners = new Map();
        const docListeners = new Map();
        let drawerObserverCb = null;
        let drawerObserverDisconnected = false;

        class FakeMutationObserver {
            constructor(cb) { drawerObserverCb = cb; }
            observe() {}
            disconnect() { drawerObserverDisconnected = true; }
        }

        const wiClasses = new Set(['drawer-content', 'closedDrawer']);
        const wiDrawer = {
            id: 'WorldInfo',
            classList: { contains: (cls) => wiClasses.has(cls) },
        };
        const fakeDoc = {
            visibilityState: 'visible',
            addEventListener: (type, fn) => docListeners.set(type, fn),
            removeEventListener: (type, fn) => {
                if (docListeners.get(type) === fn) docListeners.delete(type);
            },
            getElementById: (id) => (id === 'top-settings-holder' ? { children: [{ children: [wiDrawer] }] } : null),
            getElementsByTagName: () => [],
        };
        const fakeWin = {
            MutationObserver: FakeMutationObserver,
            addEventListener: (type, fn) => {
                if (!winListeners.has(type)) winListeners.set(type, new Set());
                winListeners.get(type).add(fn);
            },
            removeEventListener: (type, fn) => {
                winListeners.get(type)?.delete(fn);
            },
        };

        let emitEntries = null;
        class FakeLongTaskObserver {
            static supportedEntryTypes = ['longtask'];
            constructor(cb) { emitEntries = cb; }
            observe() {}
            disconnect() {}
        }

        const watchdog = createPerformanceWatchdog({
            now: () => clock,
            windowRef: fakeWin,
            documentRef: fakeDoc,
            eventSource: new EventEmitter(),
            PerformanceObserverCtor: FakeLongTaskObserver,
            domProbe: createMockDomProbe(),
            nativeBridge: createMockNativeBridge(),
            fetchNodeMemory: async () => ({ available: true, rss: 100, heapUsed: 50, error: null }),
        });

        watchdog.start();
        for (const fn of winListeners.get('resize') ?? []) fn();
        clock += 50;
        // Within 100 ms coalesce window -> ignored
        for (const fn of winListeners.get('resize') ?? []) fn();
        clock += 120;
        // Drawer opens
        wiClasses.delete('closedDrawer');
        wiClasses.add('openDrawer');
        drawerObserverCb([{ target: wiDrawer }]);
        clock += 100;
        fakeDoc.visibilityState = 'hidden';
        docListeners.get('visibilitychange')?.();
        clock += 100;

        emitEntries({
            getEntries: () => [{ startTime: clock - 80, duration: 120, attribution: [{ containerType: 'window' }] }],
        });

        const report = await watchdog.buildReport();
        expect(report.longFrames[0].recentEvents.map((e) => e.event)).toEqual([
            'ui:resize',
            'ui:drawer_open:WorldInfo',
            'ui:visibility_hidden',
        ]);

        watchdog.stop();
        expect(drawerObserverDisconnected).toBe(true);
        expect(winListeners.get('resize')?.size ?? 0).toBe(0);
        expect(docListeners.size).toBe(0);
    });
});
