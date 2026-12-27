// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import {
    hasConfiguredWorkbenchAi,
    routePerformanceAlertToWorkbench,
} from '../../public/scripts/performance/alert-dialog.js';

describe('Performance alert dialog routing & preflight', () => {
    test('hasConfiguredWorkbenchAi checks ask assignment, default assignment, connection manager profiles, and chat completion source', () => {
        expect(hasConfiguredWorkbenchAi({}, null)).toBe(false);
        expect(hasConfiguredWorkbenchAi(
            { chatCompletionSettings: { chat_completion_source: '' }, extensionSettings: { connectionManager: { auxiliaryProfile: '', selectedProfile: '', profiles: [] } } },
            { getAiAssignment: () => ({ connection: '', preset: '', defaultConnection: '', defaultPreset: '' }) },
        )).toBe(false);
        expect(hasConfiguredWorkbenchAi(
            { extensionSettings: { connectionManager: { auxiliaryProfile: '', selectedProfile: '', profiles: [{ id: 'p1' }] } } },
            null,
        )).toBe(false);
        expect(hasConfiguredWorkbenchAi(
            {},
            { getAiAssignment: () => ({ connection: 'ask-conn', preset: '', defaultConnection: '', defaultPreset: '' }) },
        )).toBe(true);
        expect(hasConfiguredWorkbenchAi(
            {},
            { getAiAssignment: () => ({ connection: '', preset: '', defaultConnection: 'shared-conn', defaultPreset: '' }) },
        )).toBe(true);
        expect(hasConfiguredWorkbenchAi(
            { extensionSettings: { connectionManager: { auxiliaryProfile: 'aux-1', selectedProfile: '', profiles: [] } } },
            null,
        )).toBe(true);
        expect(hasConfiguredWorkbenchAi(
            { extensionSettings: { connectionManager: { selectedProfile: 'profile-1', profiles: [] } } },
            null,
        )).toBe(true);
        expect(hasConfiguredWorkbenchAi(
            { chatCompletionSettings: { chat_completion_source: 'openai' } },
            null,
        )).toBe(true);
    });

    test('intercepts autoSend and opens draft when Workbench AI connection is unconfigured', async () => {
        const opened = [];
        const notices = [];
        const workbenchApi = {
            getAiAssignment: () => ({ connection: '', preset: '', defaultConnection: '', defaultPreset: '' }),
            open: (opts) => { opened.push(opts); return { opened: true }; },
        };
        const ctx = {
            chatCompletionSettings: { chat_completion_source: '' },
            extensionSettings: { connectionManager: { selectedProfile: '', profiles: [] } },
        };
        expect(hasConfiguredWorkbenchAi(ctx, workbenchApi)).toBe(false);

        const res = await routePerformanceAlertToWorkbench({
            alert: { kind: 'sustained_long_frames', summary: 'Long frames' },
            watchdog: {
                buildReport: async () => ({ trigger: { kind: 'sustained_long_frames', summary: 'Long frames' }, environment: { platform: 'web' } }),
                runProfile: async () => ({ ok: true }),
            },
            workbenchApi,
            ctx,
            skipProfile: true,
            onNotifyAiSetupRequired: (msg) => notices.push(msg),
        });

        expect(res.action).toBe('workbench_setup_required');
        expect(opened).toHaveLength(1);
        expect(opened[0]).toMatchObject({ page: 'ask', newSession: true, autoSend: false });
        expect(opened[0].draft).toContain('/runtime/perf/report.json');
        expect(notices).toHaveLength(1);
    });

    test('skips 3s Self-Profiler for renderer_recovered and memory_pressure, runs 3s profile for sustained_long_frames and respects cancel', async () => {
        const profileCalls = [];
        const opened = [];
        const workbenchApi = {
            getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
            open: (opts) => { opened.push(opts); return { opened: true }; },
        };
        const ctx = { chatCompletionSettings: { chat_completion_source: 'openai' } };

        await routePerformanceAlertToWorkbench({
            alert: { kind: 'renderer_recovered', summary: 'Renderer exited' },
            watchdog: {
                buildReport: async () => ({ trigger: { kind: 'renderer_recovered', summary: 'Renderer exited' }, environment: { platform: 'android' } }),
                runProfile: async (opts) => { profileCalls.push(opts); return { ok: true }; },
            },
            workbenchApi,
            ctx,
            isSelfProfilerSupported: () => true,
        });
        await routePerformanceAlertToWorkbench({
            alert: { kind: 'memory_pressure', summary: 'Low memory' },
            watchdog: {
                buildReport: async () => ({ trigger: { kind: 'memory_pressure', summary: 'Low memory' }, environment: { platform: 'ios' } }),
                runProfile: async (opts) => { profileCalls.push(opts); return { ok: true }; },
            },
            workbenchApi,
            ctx,
            isSelfProfilerSupported: () => true,
        });
        expect(profileCalls).toHaveLength(0);
        expect(opened[0]).toMatchObject({ page: 'ask', newSession: true, autoSend: true });
        expect(opened[1]).toMatchObject({ page: 'ask', newSession: true, autoSend: true });

        const controller = new AbortController();
        await routePerformanceAlertToWorkbench({
            alert: { kind: 'sustained_long_frames', summary: 'Long frames' },
            watchdog: {
                buildReport: async () => ({ trigger: { kind: 'sustained_long_frames', summary: 'Long frames' }, environment: { platform: 'web' } }),
                runProfile: async (opts) => {
                    profileCalls.push(opts);
                    return { report: { trigger: { kind: 'sustained_long_frames', summary: 'Long frames' }, environment: { platform: 'web' } }, profile: { ok: true } };
                },
            },
            workbenchApi,
            ctx,
            signal: controller.signal,
            isSelfProfilerSupported: () => true,
            isManualProfilerActive: () => false,
        });
        expect(profileCalls).toHaveLength(1);
        expect(profileCalls[0].durationMs).toBe(3000);
        expect(profileCalls[0].signal).toBe(controller.signal);

        await routePerformanceAlertToWorkbench({
            alert: { kind: 'event_blocking', summary: 'Blocked event' },
            watchdog: {
                buildReport: async () => ({ trigger: { kind: 'event_blocking', summary: 'Blocked event' }, environment: { platform: 'web' } }),
                runProfile: async (opts) => { profileCalls.push(opts); return { ok: true }; },
            },
            workbenchApi,
            ctx,
            isSelfProfilerSupported: () => true,
            isManualProfilerActive: () => true,
        });
        expect(profileCalls).toHaveLength(1);
    });

    test('awaits workbenchApi.open and throws on rejected, null, or opened=false responses', async () => {
        const notices = [];
        const watchdog = {
            buildReport: async () => ({ trigger: { kind: 'sustained_long_frames', summary: 'Long frames' }, environment: { platform: 'web' } }),
        };
        const ctx = { chatCompletionSettings: { chat_completion_source: '' } };

        await expect(routePerformanceAlertToWorkbench({
            alert: { kind: 'sustained_long_frames', summary: 'Long frames' },
            watchdog,
            workbenchApi: {
                getAiAssignment: () => ({ connection: '', preset: '', defaultConnection: '', defaultPreset: '' }),
                open: async () => null,
            },
            ctx,
            skipProfile: true,
            onNotifyAiSetupRequired: (msg) => notices.push(msg),
        })).rejects.toThrow('Failed to open Workbench Ask panel.');
        expect(notices).toHaveLength(0);

        await expect(routePerformanceAlertToWorkbench({
            alert: { kind: 'sustained_long_frames', summary: 'Long frames' },
            watchdog,
            workbenchApi: {
                getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
                open: async () => ({ opened: false }),
            },
            ctx,
            skipProfile: true,
        })).rejects.toThrow('Failed to open Workbench Ask panel.');

        await expect(routePerformanceAlertToWorkbench({
            alert: { kind: 'sustained_long_frames', summary: 'Long frames' },
            watchdog,
            workbenchApi: {
                getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
                open: async () => { throw new Error('mount exploded'); },
            },
            ctx,
            skipProfile: true,
        })).rejects.toThrow('mount exploded');
    });
});
