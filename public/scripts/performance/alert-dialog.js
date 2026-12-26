// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';
import { isSelfProfilerSupported } from '../self-profiler.js';
import { pickPrimaryLongFrameScript } from './long-frame-observer.js';
import { PERF_THRESHOLDS } from './thresholds.js';

const MANUAL_PROFILER_STATE_KEY = '__lukerSelfProfilerState';
const KNOWN_ALERT_KINDS = new Set([
    'event_blocking',
    'sustained_long_frames',
    'dom_growth',
    'memory_pressure',
    'renderer_recovered',
]);
const PROFILE_ELIGIBLE_ALERT_KINDS = new Set([
    'event_blocking',
    'sustained_long_frames',
    'dom_growth',
]);

let activeDialogOpen = false;

function isManualProfilerActiveDefault() {
    const state = globalThis[MANUAL_PROFILER_STATE_KEY];
    return Boolean(state?.profiler && !state.profiler.stopped);
}

function formatError(error) {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    return String(error);
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function getAlertTitle(kind) {
    switch (kind) {
        case 'event_blocking':
            return t`Performance alert: event blocking`;
        case 'sustained_long_frames':
            return t`Performance alert: sustained long frames`;
        case 'dom_growth':
            return t`Performance alert: abnormal DOM growth`;
        case 'memory_pressure':
            return t`Performance alert: memory pressure`;
        case 'renderer_recovered':
            return t`Page renderer recovered`;
        default:
            return t`Performance alert`;
    }
}

function getAlertBadge(kind) {
    switch (kind) {
        case 'event_blocking':
            return t`Event blocking`;
        case 'sustained_long_frames':
            return t`Long frames`;
        case 'dom_growth':
            return t`DOM growth`;
        case 'memory_pressure':
            return t`Memory pressure`;
        case 'renderer_recovered':
            return t`Renderer exit`;
        default:
            return t`Performance`;
    }
}

function getAlertSummary(alert) {
    if (nonEmptyString(alert?.summary)) {
        return alert.summary.trim();
    }
    return t`Detected a performance issue that may affect page responsiveness.`;
}

function pickWorstLongFrame(frames) {
    let worst = null;
    for (const frame of frames) {
        if (!frame || typeof frame !== 'object') {
            continue;
        }
        const score = Number.isFinite(frame.blockingMs) ? frame.blockingMs : (Number.isFinite(frame.durationMs) ? frame.durationMs : 0);
        const worstScore = worst
            ? (Number.isFinite(worst.blockingMs) ? worst.blockingMs : (Number.isFinite(worst.durationMs) ? worst.durationMs : 0))
            : -1;
        if (!worst || score > worstScore) {
            worst = frame;
        }
    }
    return worst;
}

function describeLongFrameSource(frame) {
    const script = pickPrimaryLongFrameScript(frame?.scripts);
    if (script) {
        if (nonEmptyString(script.sourceURL)) {
            return script.sourceURL;
        }
        if (nonEmptyString(script.invoker)) {
            return script.invoker;
        }
    }
    if (Array.isArray(frame?.attribution) && frame.attribution.length > 0) {
        const attr = frame.attribution[0];
        return attr?.containerSrc || attr?.containerId || attr?.containerName || attr?.containerType || 'unknown';
    }
    return 'unknown';
}

function buildPreliminaryClues(alert, report) {
    const clues = [];

    const hotspots = Array.isArray(report?.eventHotspots) ? report.eventHotspots : [];
    if (hotspots.length > 0) {
        const top = hotspots[0];
        const source = top.pluginId || top.listenerName || top.source || top.event || 'unknown';
        const peak = Math.round(Number.isFinite(top.peakSyncMs) ? top.peakSyncMs : 0);
        const total = Math.round(Number.isFinite(top.totalSyncMs) ? top.totalSyncMs : peak);
        const hits = Number.isFinite(top.hits) ? top.hits : 1;
        clues.push({
            label: t`Event hotspot`,
            value: t`${source} (peak ${peak} ms, total ${total} ms, ${hits} hits)`,
        });
    } else if (alert?.kind === 'event_blocking') {
        const source = alert.pluginId || alert.listenerName || alert.source || alert.event || 'unknown';
        const peak = Math.round(Number.isFinite(alert.syncMs) ? alert.syncMs : 0);
        const total = Math.round(Number.isFinite(alert.aggregateSyncMs) ? alert.aggregateSyncMs : peak);
        const hits = Number.isFinite(alert.hits) ? alert.hits : 1;
        clues.push({
            label: t`Event hotspot`,
            value: t`${source} (peak ${peak} ms, total ${total} ms, ${hits} hits)`,
        });
    }

    const longFrames = Array.isArray(report?.longFrames) ? report.longFrames : [];
    const worstFrame = pickWorstLongFrame(longFrames) || (alert?.entry && typeof alert.entry === 'object' ? alert.entry : null);
    if (worstFrame) {
        const blockingMs = Math.round(
            Number.isFinite(worstFrame.blockingMs)
                ? worstFrame.blockingMs
                : (Number.isFinite(worstFrame.durationMs) ? worstFrame.durationMs : 0),
        );
        const source = describeLongFrameSource(worstFrame);
        clues.push({
            label: t`Long frame`,
            value: t`${blockingMs} ms blocking (${source})`,
        });
    }

    const domTrend = report?.domTrend;
    const hasDomSamples = Array.isArray(domTrend?.samples) && domTrend.samples.length > 0;
    if (domTrend && typeof domTrend === 'object' && Number.isFinite(domTrend.totalNodes) && (hasDomSamples || domTrend.totalNodes > 0)) {
        if (Number.isFinite(domTrend.netGrowthNodes) && domTrend.netGrowthNodes > 0) {
            const totalNodes = Math.round(domTrend.totalNodes);
            const netGrowth = Math.round(domTrend.netGrowthNodes);
            const windowSec = Math.round(Number.isFinite(domTrend.windowSec) ? domTrend.windowSec : 0);
            clues.push({
                label: t`DOM trend`,
                value: t`Total ${totalNodes} nodes, net growth +${netGrowth} over ${windowSec} s`,
            });
        } else if (Number.isFinite(domTrend.mainNodes)) {
            const mainNodes = Math.round(domTrend.mainNodes);
            const totalNodes = Math.round(domTrend.totalNodes);
            clues.push({
                label: t`DOM trend`,
                value: t`Main page ${mainNodes} nodes, total ${totalNodes} nodes`,
            });
        }
    } else if (alert?.kind === 'dom_growth' && Number.isFinite(alert.totalNodes)) {
        const totalNodes = Math.round(alert.totalNodes);
        const netGrowth = Math.round(Number.isFinite(alert.netGrowthNodes) ? alert.netGrowthNodes : 0);
        const windowSec = Math.round(Number.isFinite(alert.windowSec) ? alert.windowSec : 0);
        clues.push({
            label: t`DOM trend`,
            value: t`Total ${totalNodes} nodes, net growth +${netGrowth} over ${windowSec} s`,
        });
    }

    const previousExit = alert?.kind === 'renderer_recovered'
        ? alert
        : report?.nativeHealth?.pendingOrLastRendererExit;
    if (previousExit && typeof previousExit === 'object') {
        const reason = previousExit.reason || 'unknown';
        const exitStatus = previousExit.exitStatus ?? 'unknown';
        const crashNote = previousExit.crashLoopDetected
            ? ` ${t`Crash loop detected — automatic reloads were paused.`}`
            : '';
        clues.push({
            label: t`Previous renderer exit`,
            value: `${t`${reason} (exit status ${exitStatus})`}${crashNote}`,
        });
    }

    if (alert?.kind === 'memory_pressure') {
        const severity = alert.severity || 'unknown';
        clues.push({
            label: t`Native memory pressure`,
            value: t`Severity: ${severity}`,
        });
    }

    return clues;
}

/**
 * Builds the initial investigation prompt sent or drafted into Workbench Ask.
 * Enforces read-only inspection first, explicit user approval before any
 * mutation, and a post-fix wb_perf_report re-check.
 *
 * @param {object} report
 * @returns {string}
 */
export function buildPerformanceSeedPrompt(report) {
    const triggerKind = nonEmptyString(report?.trigger?.kind) ? report.trigger.kind.trim() : 'manual';
    const triggerSummary = nonEmptyString(report?.trigger?.summary) ? report.trigger.summary.trim() : 'Performance issue detected';
    const platform = nonEmptyString(report?.environment?.platform) ? report.environment.platform.trim() : 'web';

    return [
        `Investigate a runtime performance alert on platform "${platform}" (trigger: ${triggerKind}).`,
        `Alert summary: ${triggerSummary}`,
        '',
        'Required workflow:',
        '1. Start with a read-only investigation: inspect /runtime/perf/report.json and call wb_perf_report to examine event hotspots, long frames, DOM trends, regex stats, self-profile data, and native health signals.',
        '2. Do not modify any settings, scripts, presets, extensions, or chat data until you present the root cause and proposed fix and receive explicit user confirmation/approval.',
        '3. After any approved fix is applied, call wb_perf_report({ mode: \'profile\', duration_ms: 3000 }) to verify that the issue is resolved.',
    ].join('\n');
}

/**
 * Checks whether Workbench Ask has a usable AI connection via its role
 * assignment, shared default assignment, or the main chat connection config.
 *
 * @param {object | null | undefined} ctx
 * @param {{ getAiAssignment?: (role: string) => { connection?: string, defaultConnection?: string } } | null | undefined} workbenchApi
 * @returns {boolean}
 */
export function hasConfiguredWorkbenchAi(ctx, workbenchApi) {
    if (typeof workbenchApi?.getAiAssignment === 'function') {
        const assignment = workbenchApi.getAiAssignment('ask');
        if (nonEmptyString(assignment?.connection) || nonEmptyString(assignment?.defaultConnection)) {
            return true;
        }
    }

    const cm = ctx?.extensionSettings?.connectionManager;
    if (nonEmptyString(cm?.auxiliaryProfile)) {
        return true;
    }
    if (nonEmptyString(cm?.selectedProfile)) {
        return true;
    }
    if (nonEmptyString(ctx?.chatCompletionSettings?.chat_completion_source)) {
        return true;
    }
    return false;
}

function shouldSampleProfileForAlert(alert, { skipProfile, checkSupported, checkManualActive }) {
    if (skipProfile) {
        return false;
    }
    if (!PROFILE_ELIGIBLE_ALERT_KINDS.has(alert?.kind)) {
        return false;
    }
    if (!checkSupported()) {
        return false;
    }
    return !checkManualActive();
}

/**
 * Collects or reuses the performance report (optionally capturing a short
 * Self-Profiler snapshot for live frontend lag alerts), checks AI connection
 * availability, and opens Workbench Ask either in auto-send mode or draft mode.
 *
 * @param {{
 *   alert?: object | null,
 *   watchdog?: { buildReport?: (opts?: object) => Promise<object>, runProfile?: (opts?: object) => Promise<object> } | null,
 *   workbenchApi?: { open: (opts: object) => unknown, getAiAssignment?: (role: string) => object } | null,
 *   ctx?: object | null,
 *   report?: object | null,
 *   skipProfile?: boolean,
 *   signal?: AbortSignal,
 *   profileDurationMs?: number,
 *   isSelfProfilerSupported?: () => boolean,
 *   isManualProfilerActive?: () => boolean,
 *   onNotifyAiSetupRequired?: (message: string) => void,
 * }} options
 * @returns {Promise<{ action: 'workbench' | 'workbench_setup_required', report: object, seedPrompt: string }>}
 */
export async function routePerformanceAlertToWorkbench(options = {}) {
    const {
        alert = null,
        watchdog = null,
        workbenchApi = null,
        ctx = null,
        skipProfile = false,
        signal,
        profileDurationMs = PERF_THRESHOLDS.DEFAULT_PROFILE_DURATION_MS,
        onNotifyAiSetupRequired,
    } = options;

    if (!workbenchApi || typeof workbenchApi.open !== 'function') {
        throw new Error('routePerformanceAlertToWorkbench: workbench API open() is unavailable');
    }

    const checkSupported = typeof options.isSelfProfilerSupported === 'function'
        ? options.isSelfProfilerSupported
        : isSelfProfilerSupported;
    const checkManualActive = typeof options.isManualProfilerActive === 'function'
        ? options.isManualProfilerActive
        : isManualProfilerActiveDefault;

    let report = options.report ?? null;
    if (!report) {
        const runProfile = shouldSampleProfileForAlert(alert, {
            skipProfile,
            checkSupported,
            checkManualActive,
        }) && typeof watchdog?.runProfile === 'function';

        if (runProfile) {
            const profileResult = await watchdog.runProfile({
                durationMs: profileDurationMs,
                signal,
                trigger: alert,
            });
            report = profileResult?.report ?? null;
        }
    }

    if (!report) {
        if (typeof watchdog?.buildReport !== 'function') {
            throw new Error('routePerformanceAlertToWorkbench: watchdog.buildReport() is unavailable');
        }
        report = await watchdog.buildReport({ trigger: alert });
    }

    const seedPrompt = buildPerformanceSeedPrompt(report);
    const openWorkbenchAsk = async (openOptions) => {
        const openResult = await workbenchApi.open(openOptions);
        if (!openResult || (typeof openResult === 'object' && openResult.opened === false)) {
            throw new Error('Failed to open Workbench Ask panel.');
        }
        return openResult;
    };

    if (!hasConfiguredWorkbenchAi(ctx, workbenchApi)) {
        await openWorkbenchAsk({
            page: 'ask',
            newSession: true,
            draft: seedPrompt,
            autoSend: false,
        });
        const message = t`No AI connection is configured yet. Open Workbench API & Presets, choose a connection, and send the prefilled investigation prompt.`;
        if (typeof onNotifyAiSetupRequired === 'function') {
            onNotifyAiSetupRequired(message);
        } else if (typeof globalThis.toastr?.warning === 'function') {
            globalThis.toastr.warning(message);
        }
        return {
            action: 'workbench_setup_required',
            report,
            seedPrompt,
        };
    }

    await openWorkbenchAsk({
        page: 'ask',
        newSession: true,
        seedPrompt,
        autoSend: true,
    });
    return {
        action: 'workbench',
        report,
        seedPrompt,
    };
}

function setControlsDisabled(popup, disabled) {
    if (!popup?.buttonControls) {
        return;
    }
    const buttons = popup.buttonControls.querySelectorAll('.menu_button');
    for (const button of buttons) {
        if (button instanceof HTMLElement) {
            button.classList.toggle('disabled', disabled);
            button.setAttribute('aria-disabled', disabled ? 'true' : 'false');
        }
        if ('disabled' in button) {
            button.disabled = disabled;
        }
    }
}

function buildAlertDialogContent(alert, report, { workbenchAvailable, watchdog }) {
    const container = document.createElement('div');
    container.className = 'perf-watchdog-dialog';

    const header = document.createElement('div');
    header.className = 'perf-watchdog-dialog__header';

    const title = document.createElement('h3');
    title.className = 'perf-watchdog-dialog__title';
    title.textContent = getAlertTitle(alert?.kind);
    header.appendChild(title);

    const badge = document.createElement('span');
    const badgeModifier = KNOWN_ALERT_KINDS.has(alert?.kind) ? alert.kind : 'generic';
    badge.className = `perf-watchdog-dialog__badge perf-watchdog-dialog__badge--${badgeModifier}`;
    badge.textContent = getAlertBadge(alert?.kind);
    header.appendChild(badge);
    container.appendChild(header);

    const summary = document.createElement('p');
    summary.className = 'perf-watchdog-dialog__summary';
    summary.textContent = getAlertSummary(alert);
    container.appendChild(summary);

    const clues = buildPreliminaryClues(alert, report);
    if (clues.length > 0) {
        const clueCard = document.createElement('section');
        clueCard.className = 'perf-watchdog-dialog__clues';

        const clueHeading = document.createElement('div');
        clueHeading.className = 'perf-watchdog-dialog__section-title';
        clueHeading.textContent = t`Preliminary clues`;
        clueCard.appendChild(clueHeading);

        const list = document.createElement('ul');
        list.className = 'perf-watchdog-dialog__clue-list';
        for (const clue of clues) {
            const item = document.createElement('li');
            item.className = 'perf-watchdog-dialog__clue-item';

            const label = document.createElement('span');
            label.className = 'perf-watchdog-dialog__clue-label';
            label.textContent = clue.label;

            const value = document.createElement('span');
            value.className = 'perf-watchdog-dialog__clue-value';
            value.textContent = clue.value;

            item.appendChild(label);
            item.appendChild(value);
            list.appendChild(item);
        }
        clueCard.appendChild(list);
        container.appendChild(clueCard);
    }

    if (!workbenchAvailable) {
        const details = document.createElement('details');
        details.className = 'perf-watchdog-dialog__details';

        const detailsSummary = document.createElement('summary');
        detailsSummary.className = 'perf-watchdog-dialog__details-summary';
        detailsSummary.textContent = t`View full performance summary`;
        details.appendChild(detailsSummary);

        const pre = document.createElement('pre');
        pre.className = 'perf-watchdog-dialog__summary-pre';
        details.appendChild(pre);

        let summaryLoaded = false;
        let summaryLoading = false;
        details.addEventListener('toggle', () => {
            if (!details.open || summaryLoaded || summaryLoading) {
                return;
            }
            if (typeof watchdog?.buildReport !== 'function') {
                pre.textContent = t`Performance watchdog summary is unavailable.`;
                summaryLoaded = true;
                return;
            }
            summaryLoading = true;
            pre.textContent = t`Loading performance summary…`;
            void watchdog.buildReport({ trigger: alert })
                .then((built) => {
                    pre.textContent = JSON.stringify(built, null, 2);
                    summaryLoaded = true;
                })
                .catch((error) => {
                    console.error('[PerformanceWatchdog] Failed to build summary report:', error);
                    pre.textContent = t`Failed to build performance summary: ${formatError(error)}`;
                })
                .finally(() => {
                    summaryLoading = false;
                });
        });

        container.appendChild(details);
    }

    const samplingBar = document.createElement('div');
    samplingBar.className = 'perf-watchdog-dialog__sampling';
    samplingBar.hidden = true;

    const samplingText = document.createElement('span');
    samplingText.className = 'perf-watchdog-dialog__sampling-text';
    samplingText.textContent = t`Collecting a 3-second performance snapshot…`;

    const skipButton = document.createElement('button');
    skipButton.type = 'button';
    skipButton.className = 'menu_button perf-watchdog-dialog__skip-btn';
    skipButton.textContent = t`Skip sampling and continue`;

    samplingBar.appendChild(samplingText);
    samplingBar.appendChild(skipButton);
    container.appendChild(samplingBar);

    const errorBanner = document.createElement('div');
    errorBanner.className = 'perf-watchdog-dialog__error';
    errorBanner.setAttribute('role', 'alert');
    errorBanner.hidden = true;
    container.appendChild(errorBanner);

    return { container, samplingBar, skipButton, errorBanner };
}

/**
 * Displays the single-instance centered performance alert modal via
 * callGenericPopup. Avoids top-level imports of popup, debug-export, and
 * st-context so script.js and headless tests stay free of circular imports.
 *
 * @param {object} alert
 * @param {{
 *   watchdog?: object | null,
 *   ctx?: object | null,
 *   getContext?: () => object,
 *   workbenchApi?: { open: (opts: object) => unknown, getAiAssignment?: (role: string) => object } | null,
 *   callGenericPopup?: Function,
 *   POPUP_TYPE?: { TEXT: number },
 *   POPUP_RESULT?: { AFFIRMATIVE: number, CUSTOM1: number, CUSTOM2: number, CUSTOM3: number },
 *   downloadDebugBundle?: () => Promise<void>,
 *   isSelfProfilerSupported?: () => boolean,
 *   isManualProfilerActive?: () => boolean,
 *   onNotifyAiSetupRequired?: (message: string) => void,
 * }} [deps]
 * @returns {Promise<{ action: 'workbench' | 'workbench_setup_required' | 'export' | 'mute' | 'close' }>}
 */
export async function showPerformanceAlertDialog(alert, deps = {}) {
    if (activeDialogOpen) {
        return { action: 'close' };
    }
    activeDialogOpen = true;

    try {
        const popupModule = (deps.callGenericPopup && deps.POPUP_TYPE && deps.POPUP_RESULT)
            ? null
            : await import('../popup.js');
        const callGenericPopup = deps.callGenericPopup ?? popupModule.callGenericPopup;
        const POPUP_TYPE = deps.POPUP_TYPE ?? popupModule.POPUP_TYPE;
        const POPUP_RESULT = deps.POPUP_RESULT ?? popupModule.POPUP_RESULT;

        let ctx = deps.ctx;
        if (ctx === undefined) {
            if (typeof deps.getContext === 'function') {
                ctx = deps.getContext();
            } else {
                const stContextModule = await import('../st-context.js');
                ctx = stContextModule.getContext();
            }
        }

        const watchdog = deps.watchdog ?? ctx?.getPerformanceWatchdog?.() ?? null;
        const workbenchApi = deps.workbenchApi !== undefined
            ? deps.workbenchApi
            : (ctx?.getExtensionApi?.('workbench') ?? null);
        const workbenchAvailable = Boolean(workbenchApi && typeof workbenchApi.open === 'function');

        const checkSupported = typeof deps.isSelfProfilerSupported === 'function'
            ? deps.isSelfProfilerSupported
            : isSelfProfilerSupported;
        const checkManualActive = typeof deps.isManualProfilerActive === 'function'
            ? deps.isManualProfilerActive
            : isManualProfilerActiveDefault;

        const downloadDebugBundle = typeof deps.downloadDebugBundle === 'function'
            ? deps.downloadDebugBundle
            : async () => {
                const debugExportModule = await import('../debug-export.js');
                await debugExportModule.downloadDebugBundle();
            };

        const cachedReport = typeof watchdog?.getLastReport === 'function' ? watchdog.getLastReport() : null;
        const { container, samplingBar, skipButton, errorBanner } = buildAlertDialogContent(
            alert,
            cachedReport,
            { workbenchAvailable, watchdog },
        );

        let activePopup = null;
        let dialogClosed = false;
        let busy = false;
        let samplingActive = false;
        let hasPendingComplete = false;
        let pendingCompleteResult;
        /** @type {AbortController | null} */
        let profileAbortController = null;
        /** @type {'workbench' | 'workbench_setup_required' | 'export' | 'mute' | 'close'} */
        let resolvedAction = 'close';

        const showError = (message) => {
            errorBanner.textContent = message;
            errorBanner.hidden = false;
        };

        const clearError = () => {
            errorBanner.textContent = '';
            errorBanner.hidden = true;
        };

        const syncSamplingChrome = () => {
            samplingBar.hidden = !samplingActive;
            if (activePopup?.dlg) {
                activePopup.dlg.classList.toggle('is-sampling', samplingActive);
            }
        };

        const completePopup = (result) => {
            if (dialogClosed) {
                return;
            }
            if (activePopup) {
                void activePopup.complete(result);
                return;
            }
            hasPendingComplete = true;
            pendingCompleteResult = result;
        };

        const beginClose = () => {
            dialogClosed = true;
            hasPendingComplete = false;
            pendingCompleteResult = undefined;
            profileAbortController?.abort();
            profileAbortController = null;
        };

        skipButton.addEventListener('click', () => {
            profileAbortController?.abort();
        });

        const handleWorkbenchClick = async () => {
            if (busy || dialogClosed) {
                return;
            }
            busy = true;
            clearError();
            setControlsDisabled(activePopup, true);

            try {
                let sampledReport = null;
                const shouldSample = shouldSampleProfileForAlert(alert, {
                    skipProfile: false,
                    checkSupported,
                    checkManualActive,
                }) && typeof watchdog?.runProfile === 'function';

                if (shouldSample) {
                    profileAbortController = new AbortController();
                    samplingActive = true;
                    syncSamplingChrome();
                    try {
                        const profileResult = await watchdog.runProfile({
                            durationMs: PERF_THRESHOLDS.DEFAULT_PROFILE_DURATION_MS,
                            signal: profileAbortController.signal,
                            trigger: alert,
                        });
                        sampledReport = profileResult?.report ?? null;
                    } finally {
                        samplingActive = false;
                        profileAbortController = null;
                        syncSamplingChrome();
                    }
                }

                if (dialogClosed) {
                    return;
                }

                const routeResult = await routePerformanceAlertToWorkbench({
                    alert,
                    watchdog,
                    workbenchApi,
                    ctx,
                    report: sampledReport,
                    skipProfile: true,
                    isSelfProfilerSupported: checkSupported,
                    isManualProfilerActive: checkManualActive,
                    onNotifyAiSetupRequired: deps.onNotifyAiSetupRequired,
                });
                if (dialogClosed) {
                    return;
                }
                resolvedAction = routeResult.action;
                completePopup(POPUP_RESULT.CUSTOM1);
            } catch (error) {
                console.error('[PerformanceWatchdog] Failed to route alert to Workbench:', error);
                if (!dialogClosed) {
                    showError(t`Failed to open Workbench investigation: ${formatError(error)}`);
                    setControlsDisabled(activePopup, false);
                }
            } finally {
                busy = false;
            }
        };

        const handleExportClick = async () => {
            if (busy || dialogClosed) {
                return;
            }
            busy = true;
            clearError();
            setControlsDisabled(activePopup, true);
            try {
                await downloadDebugBundle();
                if (!dialogClosed) {
                    resolvedAction = 'export';
                    completePopup(POPUP_RESULT.CUSTOM2);
                }
            } catch (error) {
                console.error('[PerformanceWatchdog] Failed to export diagnostics bundle:', error);
                if (!dialogClosed) {
                    showError(t`Failed to export diagnostics bundle: ${formatError(error)}`);
                    setControlsDisabled(activePopup, false);
                }
            } finally {
                busy = false;
            }
        };

        const customButtons = [];
        if (workbenchAvailable) {
            customButtons.push({
                text: t`Investigate in Workbench`,
                icon: 'fa-stethoscope',
                classes: ['menu_button_default', 'perf-watchdog-dialog__primary-btn'],
                action: () => {
                    void handleWorkbenchClick();
                },
            });
            if (alert?.kind === 'renderer_recovered') {
                customButtons.push({
                    text: t`Export diagnostics bundle`,
                    icon: 'fa-download',
                    action: () => {
                        void handleExportClick();
                    },
                });
            }
        } else {
            customButtons.push({
                text: t`Export diagnostics bundle`,
                icon: 'fa-download',
                classes: ['menu_button_default', 'perf-watchdog-dialog__primary-btn'],
                action: () => {
                    void handleExportClick();
                },
            });
        }

        customButtons.push({
            text: t`Mute for this session`,
            result: POPUP_RESULT.CUSTOM3,
        });

        const popupResult = await callGenericPopup(container, POPUP_TYPE.TEXT, '', {
            okButton: t`Close`,
            cancelButton: false,
            customButtons,
            defaultResult: null,
            allowVerticalScrolling: true,
            allowEscapeClose: true,
            closeOnBackdropClick: false,
            className: 'perf-watchdog-popup',
            ariaLabel: getAlertTitle(alert?.kind),
            onOpen: (popup) => {
                activePopup = popup;
                syncSamplingChrome();
                if (hasPendingComplete && !dialogClosed) {
                    const resultToComplete = pendingCompleteResult;
                    hasPendingComplete = false;
                    pendingCompleteResult = undefined;
                    setControlsDisabled(popup, true);
                    void popup.complete(resultToComplete);
                    return;
                }
                setControlsDisabled(popup, busy);
            },
            onClosing: () => {
                beginClose();
                return true;
            },
            onClose: () => {
                beginClose();
                activePopup = null;
            },
        });

        if (popupResult === POPUP_RESULT.CUSTOM3) {
            watchdog?.muteForSession?.();
            return { action: 'mute' };
        }
        if (popupResult === POPUP_RESULT.CUSTOM1 && (resolvedAction === 'workbench' || resolvedAction === 'workbench_setup_required')) {
            return { action: resolvedAction };
        }
        if (popupResult === POPUP_RESULT.CUSTOM2 && resolvedAction === 'export') {
            return { action: 'export' };
        }
        return { action: 'close' };
    } finally {
        activeDialogOpen = false;
    }
}
