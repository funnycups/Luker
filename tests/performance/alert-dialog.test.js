/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest } from '@jest/globals';
import {
    buildPerformanceSeedPrompt,
    hasConfiguredWorkbenchAi,
    routePerformanceAlertToWorkbench,
    showPerformanceAlertDialog,
} from '../../public/scripts/performance/alert-dialog.js';

const MOCK_POPUP_TYPE = { TEXT: 1 };
const MOCK_POPUP_RESULT = {
    AFFIRMATIVE: 1,
    NEGATIVE: 0,
    CANCELLED: null,
    CUSTOM1: 1001,
    CUSTOM2: 1002,
    CUSTOM3: 1003,
};

function createFakePopupHarness({ deferOnOpen = false, deferOnClose = false } = {}) {
    const openedPopups = [];

    const callGenericPopup = jest.fn((content, _type, _inputValue, options = {}) => {
        return new Promise((resolve) => {
            const dlg = document.createElement('dialog');
            dlg.className = `popup ${options.className || ''}`.trim();
            dlg.setAttribute('open', '');
            if (options.ariaLabel) {
                dlg.setAttribute('aria-label', options.ariaLabel);
            }
            const contentHost = document.createElement('div');
            contentHost.className = 'popup-content';
            if (content instanceof HTMLElement) {
                contentHost.appendChild(content);
            }
            dlg.appendChild(contentHost);

            const controls = document.createElement('div');
            controls.className = 'popup-controls';

            let closing = false;
            let closed = false;
            let popup;
            const finishClose = (result) => {
                if (closed) {
                    return;
                }
                closed = true;
                options.onClose?.(popup);
                dlg.remove();
                resolve(result);
            };
            const finish = async (result) => {
                if (closing || closed) {
                    return;
                }
                closing = true;
                if (typeof options.onClosing === 'function') {
                    const shouldClose = await options.onClosing(popup);
                    if (!shouldClose) {
                        closing = false;
                        return;
                    }
                }
                if (deferOnClose) {
                    popup.flushClose = () => finishClose(result);
                    return;
                }
                finishClose(result);
            };

            const buttons = new Map();
            const customButtons = options.customButtons || [];
            for (const spec of customButtons) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = ['menu_button', 'popup-button-custom', ...(spec.classes || [])].join(' ');
                btn.textContent = spec.text;
                if (spec.result !== undefined) {
                    btn.dataset.result = String(spec.result);
                }
                btn.addEventListener('click', () => {
                    if (typeof spec.action === 'function') {
                        spec.action();
                    }
                    if (spec.result !== undefined) {
                        void finish(spec.result);
                    }
                });
                controls.appendChild(btn);
                buttons.set(spec.text, btn);
            }

            let okButton = null;
            if (options.okButton !== false) {
                okButton = document.createElement('button');
                okButton.type = 'button';
                okButton.className = 'menu_button popup-button-ok';
                okButton.textContent = typeof options.okButton === 'string' ? options.okButton : 'OK';
                okButton.dataset.result = String(MOCK_POPUP_RESULT.AFFIRMATIVE);
                okButton.addEventListener('click', () => void finish(MOCK_POPUP_RESULT.AFFIRMATIVE));
                controls.appendChild(okButton);
                buttons.set(okButton.textContent, okButton);
            }

            dlg.appendChild(controls);
            document.body.appendChild(dlg);

            popup = {
                dlg,
                content: contentHost,
                buttonControls: controls,
                okButton,
                complete: finish,
                buttons,
                triggerOpen: () => options.onOpen?.(popup),
                flushClose: () => {},
            };
            openedPopups.push(popup);
            if (!deferOnOpen) {
                popup.triggerOpen();
            }
        });
    });

    return { callGenericPopup, openedPopups };
}

afterEach(() => {
    document.body.innerHTML = '';
});

describe('Performance alert dialog routing & preflight', () => {
    test('seedPrompt enforces read-only investigation, user confirmation before mutation, and post-fix wb_perf_report re-check', () => {
        const prompt = buildPerformanceSeedPrompt({
            trigger: { kind: 'dom_growth', summary: 'DOM nodes grew by +30714 across 30s' },
            environment: { platform: 'android' },
        });
        expect(prompt).toContain('/runtime/perf/report.json');
        expect(prompt).toContain('wb_perf_report');
        expect(prompt).toContain('wb_perf_report({ mode: \'profile\', duration_ms: 3000 })');
        expect(prompt).toMatch(/confirm|approval/i);
        expect(prompt).toMatch(/read-only/i);
        expect(prompt).toContain('DOM nodes grew by +30714 across 30s');
        expect(prompt).toContain('android');
    });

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
            alert: { kind: 'dom_growth', summary: 'DOM growth' },
            watchdog: {
                buildReport: async () => ({ trigger: { kind: 'dom_growth', summary: 'DOM growth' }, environment: { platform: 'web' } }),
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

    test('skips 3s Self-Profiler for renderer_recovered and memory_pressure, runs 3s profile for dom_growth and respects cancel', async () => {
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
            alert: { kind: 'dom_growth', summary: 'DOM growth' },
            watchdog: {
                buildReport: async () => ({ trigger: { kind: 'dom_growth', summary: 'DOM growth' }, environment: { platform: 'web' } }),
                runProfile: async (opts) => {
                    profileCalls.push(opts);
                    return { report: { trigger: { kind: 'dom_growth', summary: 'DOM growth' }, environment: { platform: 'web' } }, profile: { ok: true } };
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
            buildReport: async () => ({ trigger: { kind: 'dom_growth', summary: 'DOM growth' }, environment: { platform: 'web' } }),
        };
        const ctx = { chatCompletionSettings: { chat_completion_source: '' } };

        await expect(routePerformanceAlertToWorkbench({
            alert: { kind: 'dom_growth', summary: 'DOM growth' },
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
            alert: { kind: 'dom_growth', summary: 'DOM growth' },
            watchdog,
            workbenchApi: {
                getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
                open: async () => ({ opened: false }),
            },
            ctx,
            skipProfile: true,
        })).rejects.toThrow('Failed to open Workbench Ask panel.');

        await expect(routePerformanceAlertToWorkbench({
            alert: { kind: 'dom_growth', summary: 'DOM growth' },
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

describe('showPerformanceAlertDialog UI behavior', () => {
    test('prevents overlapping alert dialogs while one is already open', async () => {
        const harness = createFakePopupHarness();
        const firstPromise = showPerformanceAlertDialog(
            { kind: 'dom_growth', summary: 'First alert' },
            {
                callGenericPopup: harness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi: null,
                watchdog: { buildReport: async () => ({}), getLastReport: () => null, muteForSession: jest.fn() },
            },
        );
        const secondResult = await showPerformanceAlertDialog(
            { kind: 'event_blocking', summary: 'Second alert' },
            {
                callGenericPopup: harness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi: null,
                watchdog: { buildReport: async () => ({}), getLastReport: () => null, muteForSession: jest.fn() },
            },
        );

        expect(harness.openedPopups).toHaveLength(1);
        expect(secondResult).toEqual({ action: 'close' });

        harness.openedPopups[0].buttons.get('Close').click();
        expect(await firstPromise).toEqual({ action: 'close' });
    });

    test('renders Workbench controls, preliminary clues, and Export only for renderer_recovered when Workbench is available', async () => {
        const harness = createFakePopupHarness();
        const muteForSession = jest.fn();
        const downloadDebugBundle = jest.fn(async () => {});
        const workbenchApi = {
            getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
            open: jest.fn(() => ({ opened: true })),
        };
        const lastReport = {
            eventHotspots: [{ event: 'message_received', pluginId: 'ext-a', peakSyncMs: 612, totalSyncMs: 1224, hits: 2 }],
            longFrames: [{ blockingMs: 420, scripts: [{ sourceURL: 'ext-a.js' }] }],
            domTrend: { totalNodes: 92000, netGrowthNodes: 15000, windowSec: 30 },
            nativeHealth: { pendingOrLastRendererExit: { reason: 'oom', exitStatus: 9, crashLoopDetected: true } },
        };

        const nonCrashPromise = showPerformanceAlertDialog(
            { kind: 'dom_growth', summary: 'DOM nodes grew rapidly' },
            {
                callGenericPopup: harness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi,
                downloadDebugBundle,
                watchdog: { buildReport: async () => lastReport, getLastReport: () => lastReport, muteForSession },
            },
        );
        const nonCrashPopup = harness.openedPopups[0];
        expect(nonCrashPopup.buttons.has('Investigate in Workbench')).toBe(true);
        expect(nonCrashPopup.buttons.has('Mute for this session')).toBe(true);
        expect(nonCrashPopup.buttons.has('Close')).toBe(true);
        expect(nonCrashPopup.buttons.has('Export diagnostics bundle')).toBe(false);
        expect(nonCrashPopup.dlg.textContent).toContain('ext-a');
        expect(nonCrashPopup.dlg.textContent).toContain('ext-a.js');
        expect(nonCrashPopup.dlg.textContent).toContain('92000');
        expect(nonCrashPopup.dlg.textContent).toContain('oom');
        nonCrashPopup.buttons.get('Mute for this session').click();
        expect(await nonCrashPromise).toEqual({ action: 'mute' });
        expect(muteForSession).toHaveBeenCalledTimes(1);

        const crashPromise = showPerformanceAlertDialog(
            { kind: 'renderer_recovered', summary: 'Renderer exited', reason: 'oom', exitStatus: 9 },
            {
                callGenericPopup: harness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi,
                downloadDebugBundle,
                watchdog: { buildReport: async () => lastReport, getLastReport: () => lastReport, muteForSession },
            },
        );
        const crashPopup = harness.openedPopups[1];
        expect(crashPopup.buttons.has('Export diagnostics bundle')).toBe(true);
        crashPopup.buttons.get('Export diagnostics bundle').click();
        expect(await crashPromise).toEqual({ action: 'export' });
        expect(downloadDebugBundle).toHaveBeenCalledTimes(1);
    });

    test('renders expandable summary and Export button when Workbench is unavailable', async () => {
        const harness = createFakePopupHarness();
        const report = { trigger: { kind: 'sustained_long_frames', summary: 'Slow frames' }, longFrames: [{ blockingMs: 1200 }] };
        const buildReport = jest.fn(async () => report);

        const promise = showPerformanceAlertDialog(
            { kind: 'sustained_long_frames', summary: 'Slow frames' },
            {
                callGenericPopup: harness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi: null,
                downloadDebugBundle: jest.fn(async () => {}),
                watchdog: { buildReport, getLastReport: () => null, muteForSession: jest.fn() },
            },
        );

        const popup = harness.openedPopups[0];
        expect(popup.buttons.has('Investigate in Workbench')).toBe(false);
        expect(popup.buttons.has('Export diagnostics bundle')).toBe(true);
        expect(popup.buttons.has('Mute for this session')).toBe(true);
        expect(popup.buttons.has('Close')).toBe(true);

        const details = popup.dlg.querySelector('details.perf-watchdog-dialog__details');
        expect(details).not.toBeNull();
        details.open = true;
        details.dispatchEvent(new Event('toggle'));
        await Promise.resolve();
        await Promise.resolve();
        expect(buildReport).toHaveBeenCalledTimes(1);
        expect(popup.dlg.querySelector('pre.perf-watchdog-dialog__summary-pre').textContent).toContain('"sustained_long_frames"');

        popup.buttons.get('Close').click();
        expect(await promise).toEqual({ action: 'close' });
    });

    test('attributes long-frame clue to longest script, skips empty 0-node domTrend clue, and allowlists badge modifier class', async () => {
        const harness = createFakePopupHarness();
        const lastReport = {
            longFrames: [{
                blockingMs: 1201,
                scripts: [
                    { sourceURL: 'tiny.js', durationMs: 1, forcedStyleAndLayoutMs: 0 },
                    { sourceURL: 'culprit.js', durationMs: 1200, forcedStyleAndLayoutMs: 40 },
                ],
            }],
            domTrend: { samples: [], mainNodes: 0, totalNodes: 0, netGrowthNodes: 0, windowSec: 0, iframes: [] },
        };

        const promise = showPerformanceAlertDialog(
            { kind: 'unexpected_kind', summary: 'Unknown alert' },
            {
                callGenericPopup: harness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi: null,
                watchdog: { buildReport: async () => lastReport, getLastReport: () => lastReport, muteForSession: jest.fn() },
            },
        );

        const popup = harness.openedPopups[0];
        const badge = popup.dlg.querySelector('.perf-watchdog-dialog__badge');
        expect(badge.className).toBe('perf-watchdog-dialog__badge perf-watchdog-dialog__badge--generic');
        expect(popup.dlg.textContent).toContain('culprit.js');
        expect(popup.dlg.textContent).not.toContain('tiny.js');
        expect(popup.dlg.textContent).not.toContain('DOM trend');

        popup.buttons.get('Close').click();
        expect(await promise).toEqual({ action: 'close' });
    });

    test('shows inline 3s sampling bar on Workbench click and aborts profile cleanly when Skip is clicked', async () => {
        const harness = createFakePopupHarness();
        const opened = [];
        let capturedSignal = null;
        let resolveProfile;
        const runProfile = jest.fn(({ durationMs, signal }) => {
            expect(durationMs).toBe(3000);
            capturedSignal = signal;
            return new Promise((resolve) => {
                resolveProfile = resolve;
                signal.addEventListener('abort', () => {
                    resolve({
                        report: { trigger: { kind: 'dom_growth', summary: 'DOM growth' }, environment: { platform: 'web' } },
                        profile: { ok: false, reason: 'aborted' },
                    });
                }, { once: true });
            });
        });
        const buildReport = jest.fn(async () => ({ trigger: { kind: 'dom_growth', summary: 'DOM growth' }, environment: { platform: 'web' } }));
        const workbenchApi = {
            getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
            open: (opts) => { opened.push(opts); return { opened: true }; },
        };

        const promise = showPerformanceAlertDialog(
            { kind: 'dom_growth', summary: 'DOM growth' },
            {
                callGenericPopup: harness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi,
                isSelfProfilerSupported: () => true,
                isManualProfilerActive: () => false,
                watchdog: { buildReport, runProfile, getLastReport: () => null, muteForSession: jest.fn() },
            },
        );

        const popup = harness.openedPopups[0];
        popup.buttons.get('Investigate in Workbench').click();
        await Promise.resolve();

        expect(runProfile).toHaveBeenCalledTimes(1);
        expect(popup.dlg.classList.contains('is-sampling')).toBe(true);
        const samplingBar = popup.dlg.querySelector('.perf-watchdog-dialog__sampling');
        expect(samplingBar.hidden).toBe(false);
        const skipBtn = popup.dlg.querySelector('.perf-watchdog-dialog__skip-btn');
        skipBtn.click();

        expect(capturedSignal.aborted).toBe(true);
        expect(await promise).toEqual({ action: 'workbench' });
        expect(runProfile).toHaveBeenCalledTimes(1);
        expect(buildReport).toHaveBeenCalledTimes(0);
        expect(opened).toHaveLength(1);
        expect(opened[0]).toMatchObject({ page: 'ask', newSession: true, autoSend: true });
        expect(resolveProfile).toBeDefined();
    });

    test('flushes early Workbench and Export completions when Popup onOpen fires asynchronously', async () => {
        const flushMicrotasks = async () => {
            for (let i = 0; i < 6; i += 1) {
                await Promise.resolve();
            }
        };

        const wbHarness = createFakePopupHarness({ deferOnOpen: true });
        const workbenchApi = {
            getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
            open: jest.fn(async () => ({ opened: true })),
        };
        const wbPromise = showPerformanceAlertDialog(
            { kind: 'renderer_recovered', summary: 'Renderer exited' },
            {
                callGenericPopup: wbHarness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi,
                watchdog: {
                    buildReport: async () => ({ trigger: { kind: 'renderer_recovered', summary: 'Renderer exited' }, environment: { platform: 'android' } }),
                    getLastReport: () => null,
                    muteForSession: jest.fn(),
                },
            },
        );
        wbHarness.openedPopups[0].buttons.get('Investigate in Workbench').click();
        await flushMicrotasks();
        expect(workbenchApi.open).toHaveBeenCalledTimes(1);
        wbHarness.openedPopups[0].triggerOpen();
        expect(await wbPromise).toEqual({ action: 'workbench' });

        const exportHarness = createFakePopupHarness({ deferOnOpen: true });
        const downloadDebugBundle = jest.fn(async () => {});
        const exportPromise = showPerformanceAlertDialog(
            { kind: 'dom_growth', summary: 'DOM growth' },
            {
                callGenericPopup: exportHarness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi: null,
                downloadDebugBundle,
                watchdog: { buildReport: async () => ({}), getLastReport: () => null, muteForSession: jest.fn() },
            },
        );
        exportHarness.openedPopups[0].buttons.get('Export diagnostics bundle').click();
        await flushMicrotasks();
        expect(downloadDebugBundle).toHaveBeenCalledTimes(1);
        exportHarness.openedPopups[0].triggerOpen();
        expect(await exportPromise).toEqual({ action: 'export' });

        const busyHarness = createFakePopupHarness({ deferOnOpen: true });
        let resolveSlowOpen;
        const slowWorkbenchApi = {
            getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
            open: jest.fn(() => new Promise((resolve) => { resolveSlowOpen = resolve; })),
        };
        const busyPromise = showPerformanceAlertDialog(
            { kind: 'renderer_recovered', summary: 'Renderer exited' },
            {
                callGenericPopup: busyHarness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi: slowWorkbenchApi,
                watchdog: {
                    buildReport: async () => ({ trigger: { kind: 'renderer_recovered', summary: 'Renderer exited' }, environment: { platform: 'android' } }),
                    getLastReport: () => null,
                    muteForSession: jest.fn(),
                },
            },
        );
        const busyPopup = busyHarness.openedPopups[0];
        busyPopup.buttons.get('Investigate in Workbench').click();
        await flushMicrotasks();
        busyPopup.triggerOpen();
        expect(busyPopup.buttons.get('Investigate in Workbench').disabled).toBe(true);
        resolveSlowOpen({ opened: true });
        expect(await busyPromise).toEqual({ action: 'workbench' });
    });

    test('aborts 3s sampling and skips opening Workbench immediately in onClosing before onClose runs', async () => {
        const harness = createFakePopupHarness({ deferOnClose: true });
        const opened = [];
        let capturedSignal = null;
        let resolveProfile;
        const runProfile = jest.fn(({ signal }) => {
            capturedSignal = signal;
            return new Promise((resolve) => {
                resolveProfile = resolve;
            });
        });
        const workbenchApi = {
            getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
            open: jest.fn(async (opts) => { opened.push(opts); return { opened: true }; }),
        };

        const promise = showPerformanceAlertDialog(
            { kind: 'dom_growth', summary: 'DOM growth' },
            {
                callGenericPopup: harness.callGenericPopup,
                POPUP_TYPE: MOCK_POPUP_TYPE,
                POPUP_RESULT: MOCK_POPUP_RESULT,
                ctx: {},
                workbenchApi,
                isSelfProfilerSupported: () => true,
                isManualProfilerActive: () => false,
                watchdog: {
                    buildReport: async () => ({ trigger: { kind: 'dom_growth', summary: 'DOM growth' }, environment: { platform: 'web' } }),
                    runProfile,
                    getLastReport: () => null,
                    muteForSession: jest.fn(),
                },
            },
        );

        const popup = harness.openedPopups[0];
        try {
            popup.buttons.get('Investigate in Workbench').click();
            await Promise.resolve();
            expect(capturedSignal.aborted).toBe(false);

            void popup.complete(MOCK_POPUP_RESULT.CANCELLED);
            await Promise.resolve();
            expect(capturedSignal.aborted).toBe(true);

            resolveProfile({
                report: { trigger: { kind: 'dom_growth', summary: 'DOM growth' }, environment: { platform: 'web' } },
                profile: { ok: false, reason: 'aborted' },
            });
            await Promise.resolve();
            await Promise.resolve();
            expect(opened).toHaveLength(0);
        } finally {
            popup.flushClose();
        }
        expect(await promise).toEqual({ action: 'close' });
    });

    test('shows inline error banner and keeps dialog open when workbenchApi.open returns null or rejects', async () => {
        const flushMicrotasks = async () => {
            for (let i = 0; i < 6; i += 1) {
                await Promise.resolve();
            }
        };
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            for (const { openImpl, expectedText } of [
                { openImpl: async () => null, expectedText: 'Failed to open Workbench Ask panel.' },
                { openImpl: async () => { throw new Error('async open boom'); }, expectedText: 'async open boom' },
            ]) {
                const harness = createFakePopupHarness();
                const workbenchApi = {
                    getAiAssignment: () => ({ connection: 'my-conn', preset: '', defaultConnection: '', defaultPreset: '' }),
                    open: jest.fn(openImpl),
                };
                const promise = showPerformanceAlertDialog(
                    { kind: 'renderer_recovered', summary: 'Renderer exited' },
                    {
                        callGenericPopup: harness.callGenericPopup,
                        POPUP_TYPE: MOCK_POPUP_TYPE,
                        POPUP_RESULT: MOCK_POPUP_RESULT,
                        ctx: {},
                        workbenchApi,
                        watchdog: {
                            buildReport: async () => ({ trigger: { kind: 'renderer_recovered', summary: 'Renderer exited' }, environment: { platform: 'android' } }),
                            getLastReport: () => null,
                            muteForSession: jest.fn(),
                        },
                    },
                );

                const popup = harness.openedPopups[0];
                popup.buttons.get('Investigate in Workbench').click();
                await flushMicrotasks();

                const errorBanner = popup.dlg.querySelector('.perf-watchdog-dialog__error');
                expect(errorBanner.hidden).toBe(false);
                expect(errorBanner.textContent).toContain(expectedText);
                expect(popup.buttons.get('Investigate in Workbench').disabled).toBe(false);

                popup.buttons.get('Close').click();
                expect(await promise).toEqual({ action: 'close' });
            }
            expect(errorSpy).toHaveBeenCalledTimes(2);
        } finally {
            errorSpy.mockRestore();
        }
    });
});
