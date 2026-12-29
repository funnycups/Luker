// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';

import { createAiService } from '../../src/ai/service.js';
import { createRuntimeMount } from '../../src/ai/vfs/mounts/skills-runtime-mount.js';
import { handlePerfReport, handleReadPerfReport } from '../../public/scripts/ai-bridge/app-use/perf.js';

describe('/runtime/perf/report.json & Page Bridge perf actions', () => {
    test('exposes /runtime/perf/report.json read-only via pageRpc and fails explicitly when bridge is unavailable', async () => {
        const sampleReport = { schemaVersion: 1, trigger: { kind: 'sustained_long_frames', summary: 'long frames' } };
        const mount = createRuntimeMount({
            owner: { handle: 'default-user' },
            pageRpc: async (action) => {
                if (action === 'read_perf_report') return sampleReport;
                return null;
            },
        });

        const topEntries = await mount.readdir([]);
        expect(topEntries.map((d) => d.name)).toContain('perf');
        const perfDirStat = await mount.lstat(['perf']);
        expect(perfDirStat.isDirectory).toBe(true);
        const perfEntries = await mount.readdir(['perf']);
        expect(perfEntries.map((d) => d.name)).toEqual(['report.json', 'server.json']);
        const text = await mount.readFile(['perf', 'report.json']);
        expect(JSON.parse(text)).toEqual(sampleReport);
        const fileStat = await mount.lstat(['perf', 'report.json']);
        expect(fileStat.size).toBe(Buffer.byteLength(text, 'utf8'));

        await expect(mount.writeFile(['perf', 'report.json'], '{}')).rejects.toMatchObject({ code: 'EROFS' });
        await expect(mount.rm(['perf', 'report.json'])).rejects.toMatchObject({ code: 'EROFS' });
        await expect(mount.mkdir(['perf', 'sub'])).rejects.toMatchObject({ code: 'EROFS' });
        await expect(mount.lstat(['perf', 'missing.json'])).rejects.toMatchObject({ code: 'ENOENT' });

        // Bridge unavailable -> explicit EIO error, never silent {}
        const disconnectedMount = createRuntimeMount({ owner: { handle: 'default-user' }, pageRpc: null });
        await expect(disconnectedMount.readFile(['perf', 'report.json'])).rejects.toThrow(/page bridge|unavailable/i);
        await expect(disconnectedMount.lstat(['perf', 'report.json'])).rejects.toThrow(/page bridge|unavailable/i);

        // Invalid report payload (null or array) -> explicit EIO error, never silent {}
        const invalidMount = createRuntimeMount({
            owner: { handle: 'default-user' },
            pageRpc: async () => null,
        });
        await expect(invalidMount.readFile(['perf', 'report.json'])).rejects.toMatchObject({ code: 'EIO' });
        const arrayMount = createRuntimeMount({
            owner: { handle: 'default-user' },
            pageRpc: async () => [],
        });
        await expect(arrayMount.readFile(['perf', 'report.json'])).rejects.toMatchObject({ code: 'EIO' });
    });

    test('createAiService normalizes read_perf_report and throws explicit errors on failure payloads', async () => {
        const sampleReport = { schemaVersion: 1, trigger: { kind: 'manual', summary: 'ok' } };
        let nextResponse = { ok: true, report: sampleReport };
        const fakeHub = {
            getTabContext: () => ({ tabId: 'tab-perf', focusedAt: 1 }),
            requestPageAction: async (_handle, req) => {
                expect(req.action).toBe('read_perf_report');
                return nextResponse;
            },
        };
        const service = createAiService({ pageBridgeHub: fakeHub });
        const owner = { handle: 'default-user', directories: {} };

        const result = await service.readFile(owner, {
            sessionId: 'sess-perf',
            tabId: 'tab-perf',
            path: '/runtime/perf/report.json',
        });
        const rawJson = result.content.split('\n').map((line) => line.replace(/^\d+ \| /, '')).join('\n');
        expect(JSON.parse(rawJson)).toEqual(sampleReport);

        nextResponse = { ok: false, code: 'NO_TAB', error: 'Performance watchdog is unavailable.' };
        await expect(
            service.readFile(owner, {
                sessionId: 'sess-perf',
                tabId: 'tab-perf',
                path: '/runtime/perf/report.json',
            }),
        ).rejects.toMatchObject({
            code: 'NO_TAB',
            message: expect.stringMatching(/read_perf_report failed.*Performance watchdog is unavailable/i),
        });

        nextResponse = { ok: true, report: [] };
        await expect(
            service.readFile(owner, {
                sessionId: 'sess-perf',
                tabId: 'tab-perf',
                path: '/runtime/perf/report.json',
            }),
        ).rejects.toThrow(/read_perf_report failed/i);
    });

    test('handleReadPerfReport uses cached report or builds fresh snapshot and fails when watchdog is missing', async () => {
        await expect(handleReadPerfReport({}, { getContext: () => ({}) })).rejects.toThrow(/watchdog|unavailable/i);

        const cachedReport = { schemaVersion: 1, cached: true };
        const cachedRes = await handleReadPerfReport({}, {
            getContext: () => ({
                getPerformanceWatchdog: () => ({
                    getLastReport: () => cachedReport,
                    buildReport: async () => { throw new Error('should not rebuild'); },
                }),
            }),
        });
        expect(cachedRes).toEqual({ ok: true, report: cachedReport });

        const builtCalls = [];
        const freshReport = { schemaVersion: 1, cached: false };
        const freshRes = await handleReadPerfReport({}, {
            getContext: () => ({
                getPerformanceWatchdog: () => ({
                    getLastReport: () => null,
                    buildReport: async (opts) => {
                        builtCalls.push(opts);
                        return freshReport;
                    },
                }),
            }),
        });
        expect(freshRes).toEqual({ ok: true, report: freshReport });
        expect(builtCalls).toHaveLength(1);
        expect(builtCalls[0]).toMatchObject({ trigger: { kind: 'manual' } });
    });

    test('handlePerfReport runs snapshot or profile using watchdog result shape and validates arguments', async () => {
        const ac = new AbortController();
        const calls = [];
        const snapshotReport = { schemaVersion: 1, mode: 'snapshot' };
        const profileReport = { schemaVersion: 1, mode: 'profile' };
        const profileRunResult = {
            report: profileReport,
            profile: { ok: true, sampleCount: 42, hotFunctions: [] },
            domDiff: { mainNodeDelta: 10 },
            windowEvents: [{ event: 'message_sent', deltaMs: 5 }],
            windowLongFrames: [],
        };
        const ctx = {
            getPerformanceWatchdog: () => ({
                buildReport: async (opts) => {
                    calls.push(['snapshot', opts]);
                    return snapshotReport;
                },
                runProfile: async (opts) => {
                    calls.push(['profile', opts]);
                    return profileRunResult;
                },
            }),
        };

        const defaultSnap = await handlePerfReport({}, { getContext: () => ctx });
        expect(defaultSnap).toEqual({ ok: true, mode: 'snapshot', report: snapshotReport });

        const prof = await handlePerfReport(
            { mode: 'profile', duration_ms: 2500 },
            { signal: ac.signal, getContext: () => ctx },
        );
        expect(prof).toEqual({
            ok: true,
            mode: 'profile',
            report: profileReport,
            profile: profileRunResult.profile,
            domDiff: profileRunResult.domDiff,
            windowEvents: profileRunResult.windowEvents,
            windowLongFrames: profileRunResult.windowLongFrames,
        });
        expect(calls[1][1].durationMs).toBe(2500);
        expect(calls[1][1].signal).toBe(ac.signal);

        // Failed/skipped profile surfaces ok: false honestly instead of masking failure
        const skippedCtx = {
            getPerformanceWatchdog: () => ({
                runProfile: async () => ({
                    report: profileReport,
                    profile: { ok: false, skipped: true, reason: 'manual_profiler_active' },
                    domDiff: null,
                    windowEvents: [],
                    windowLongFrames: [],
                }),
            }),
        };
        const skippedRes = await handlePerfReport({ mode: 'profile' }, { getContext: () => skippedCtx });
        expect(skippedRes.ok).toBe(false);
        expect(skippedRes.profile).toMatchObject({ ok: false, skipped: true, reason: 'manual_profiler_active' });

        await expect(handlePerfReport({ mode: 'invalid' }, { getContext: () => ctx })).rejects.toThrow(/invalid.*mode/i);
        await expect(handlePerfReport({ mode: 'profile', duration_ms: -10 }, { getContext: () => ctx })).rejects.toThrow(/duration_ms/i);
        await expect(handlePerfReport({ mode: 'profile', duration_ms: '3000' }, { getContext: () => ctx })).rejects.toThrow(/duration_ms/i);
        await expect(handlePerfReport({ mode: 'snapshot' }, { getContext: () => ({}) })).rejects.toThrow(/watchdog|unavailable/i);
        await expect(handlePerfReport({ mode: 'profile' }, {
            getContext: () => ({ getPerformanceWatchdog: () => ({ runProfile: async () => ({}) }) }),
        })).rejects.toThrow(/no report/i);
        await expect(handleReadPerfReport({}, {
            getContext: () => ({ getPerformanceWatchdog: () => ({ getLastReport: () => [], buildReport: async () => [] }) }),
        })).rejects.toThrow(/no report/i);
        await expect(handlePerfReport({ mode: 'snapshot' }, {
            getContext: () => ({ getPerformanceWatchdog: () => ({ buildReport: async () => [] }) }),
        })).rejects.toThrow(/no report/i);
        const missingProfileRes = await handlePerfReport({ mode: 'profile' }, {
            getContext: () => ({ getPerformanceWatchdog: () => ({ runProfile: async () => ({ report: profileReport }) }) }),
        });
        expect(missingProfileRes.ok).toBe(false);
    });
});
