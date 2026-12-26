// SPDX-License-Identifier: AGPL-3.0-or-later

import { isSelfProfilerSupported } from '../self-profiler.js';
import { createDomProbe } from './dom-probe.js';
import { createEventAttributionTracker, TRACKED_BUSINESS_EVENTS } from './event-attribution.js';
import { createLongFrameObserver } from './long-frame-observer.js';
import { createNativeHealthBridge } from './native-health-bridge.js';
import { runOnDemandSelfProfile } from './self-profile-sampler.js';
import { PERF_THRESHOLDS } from './thresholds.js';

const NODE_MEMORY_URL = '/api/debug/capture/memory';
const FRONTEND_ALERT_KINDS = new Set(['event_blocking', 'sustained_long_frames', 'dom_growth']);

function defaultNow() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

function formatError(error) {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    return String(error);
}

function mergePressureEvents(bridgeEvents, sessionEvents) {
    const merged = [];
    const seen = new Set();
    for (const list of [bridgeEvents, sessionEvents]) {
        if (!Array.isArray(list)) {
            continue;
        }
        for (const item of list) {
            if (!item || typeof item !== 'object') {
                continue;
            }
            const key = `${item.platform || ''}|${item.timestamp ?? ''}|${item.reason || ''}|${item.severity || ''}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            merged.push({ ...item });
        }
    }
    return merged;
}

async function fetchBackendNodeMemory(getRequestHeaders) {
    if (typeof globalThis.fetch !== 'function') {
        return { available: false, rss: 0, heapUsed: 0, error: 'fetch is unavailable' };
    }
    let response;
    try {
        const headers = typeof getRequestHeaders === 'function'
            ? getRequestHeaders({ omitContentType: true })
            : {};
        response = await globalThis.fetch(NODE_MEMORY_URL, { headers });
    } catch (error) {
        return { available: false, rss: 0, heapUsed: 0, error: formatError(error) };
    }

    let body = null;
    try {
        body = await response.json();
    } catch (error) {
        if (!response.ok) {
            return { available: false, rss: 0, heapUsed: 0, error: `HTTP ${response.status}` };
        }
        return { available: false, rss: 0, heapUsed: 0, error: `Invalid JSON from ${NODE_MEMORY_URL}: ${formatError(error)}` };
    }

    if (!response.ok) {
        const detail = body && typeof body === 'object' && body.error ? `: ${body.error}` : '';
        return { available: false, rss: 0, heapUsed: 0, error: `HTTP ${response.status}${detail}` };
    }

    if (!body || typeof body !== 'object' || !body.memoryUsage || typeof body.memoryUsage !== 'object') {
        return { available: false, rss: 0, heapUsed: 0, error: `Missing memoryUsage in ${NODE_MEMORY_URL} response` };
    }

    if (!Number.isFinite(body.memoryUsage.rss) || !Number.isFinite(body.memoryUsage.heapUsed)) {
        return { available: false, rss: 0, heapUsed: 0, error: 'Invalid node memory metrics payload' };
    }
    return {
        available: true,
        rss: body.memoryUsage.rss,
        heapUsed: body.memoryUsage.heapUsed,
        error: null,
    };
}

function normalizeSelfProfileResult(result) {
    if (!result || typeof result !== 'object') {
        return null;
    }
    if (result.ok === true) {
        return {
            sampledDurationMs: result.sampledDurationMs,
            sampleCount: result.sampleCount,
            bufferFull: Boolean(result.bufferFull),
            hotFunctions: Array.isArray(result.hotFunctions) ? result.hotFunctions.map((fn) => ({ ...fn })) : [],
        };
    }
    return { ...result };
}

function createDefaultAlertHandler() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return null;
    }
    return (alert, watchdog) => {
        void import('./alert-dialog.js')
            .then(({ showPerformanceAlertDialog }) => showPerformanceAlertDialog(alert, { watchdog }))
            .catch((error) => {
                console.error('[PerformanceWatchdog] Failed to show performance alert dialog:', error);
            });
    };
}

/**
 * Coordinates EventEmitter attribution, DOM/iframe probing, LoAF/LongTask
 * observation, native health bridges, on-demand profiling, alert gating, and
 * structured report assembly.
 *
 * @param {{
 *   now?: () => number,
 *   eventSource?: { setEmitObserver?: (observer: Function | null, options?: object) => void } | null,
 *   onShowAlert?: ((alert: object, watchdog: object) => void) | null,
 *   nativeBridge?: object,
 *   domProbe?: object,
 *   longFrameObserver?: object,
 *   eventTracker?: object,
 *   runSelfProfile?: (options?: object) => Promise<object>,
 *   isSelfProfilerSupported?: () => boolean,
 *   fetchNodeMemory?: () => Promise<{ available: boolean, rss: number, heapUsed: number, error: string | null }>,
 *   getRequestHeaders?: (options?: object) => Record<string, string>,
 *   getEnvironmentContext?: () => { activeCharacter?: string, chatFloors?: number, enabledExtensions?: string[] },
 *   windowRef?: Window | null,
 *   documentRef?: Document | null,
 *   navigatorRef?: Navigator | null,
 *   PerformanceObserverCtor?: typeof PerformanceObserver | null,
 * }} [deps]
 */
export function createPerformanceWatchdog(deps = {}) {
    const now = typeof deps.now === 'function' ? deps.now : defaultNow;
    const eventSource = deps.eventSource ?? null;
    const onShowAlert = deps.onShowAlert === undefined
        ? createDefaultAlertHandler()
        : (typeof deps.onShowAlert === 'function' ? deps.onShowAlert : null);
    const documentRef = deps.documentRef !== undefined
        ? deps.documentRef
        : (typeof document !== 'undefined' ? document : null);
    const navigatorRef = deps.navigatorRef !== undefined
        ? deps.navigatorRef
        : (typeof navigator !== 'undefined' ? navigator : null);
    const runSelfProfile = typeof deps.runSelfProfile === 'function'
        ? deps.runSelfProfile
        : runOnDemandSelfProfile;
    const checkSelfProfilerSupported = typeof deps.isSelfProfilerSupported === 'function'
        ? deps.isSelfProfilerSupported
        : isSelfProfilerSupported;
    const fetchNodeMemory = typeof deps.fetchNodeMemory === 'function'
        ? deps.fetchNodeMemory
        : () => fetchBackendNodeMemory(deps.getRequestHeaders);
    const getEnvironmentContext = typeof deps.getEnvironmentContext === 'function'
        ? deps.getEnvironmentContext
        : () => ({});

    /** @type {Map<string, () => unknown>} */
    const signalProviders = new Map();
    /** @type {Map<string, number>} */
    const lastAlertTimeByKind = new Map();
    /** @type {Set<string>} */
    const alertedSuspectKeys = new Set();
    /** @type {Array<object>} */
    const recentPressureEvents = [];
    /** @type {Set<Array<{ event: string, at: number }>>} */
    const activeProfileEventCollectors = new Set();

    let started = false;
    let appReadyAt = null;
    let mutedForSession = false;
    let latestAlert = null;
    let lastReport = null;
    let lastSelfProfile = null;
    let lastRendererExit = null;
    let lastConsumeError = null;

    let api;

    function triggerPostEventDomSample() {
        try {
            domProbe.sampleNow();
        } catch (error) {
            console.error('[PerformanceWatchdog] Post-event DOM probe failed:', error);
        }
    }

    function handleAlert(rawAlert) {
        if (!rawAlert || typeof rawAlert !== 'object') {
            return;
        }
        const kind = String(rawAlert.kind || '');
        if (!kind) {
            return;
        }

        const shouldSampleDom = kind === 'event_blocking' || kind === 'sustained_long_frames';
        try {
            if (mutedForSession) {
                return;
            }

            const currentNow = now();
            const isFrontendAlert = FRONTEND_ALERT_KINDS.has(kind);
            if (isFrontendAlert) {
                if (appReadyAt === null || (currentNow - appReadyAt) < PERF_THRESHOLDS.STARTUP_GRACE_MS) {
                    return;
                }
                if (rawAlert.suspectKey && alertedSuspectKeys.has(rawAlert.suspectKey)) {
                    return;
                }
            }

            const previousAlertAt = lastAlertTimeByKind.get(kind);
            if (previousAlertAt !== undefined && (currentNow - previousAlertAt) < PERF_THRESHOLDS.ALERT_COOLDOWN_MS) {
                return;
            }

            lastAlertTimeByKind.set(kind, currentNow);
            if (isFrontendAlert && rawAlert.suspectKey) {
                alertedSuspectKeys.add(rawAlert.suspectKey);
            }

            const alert = {
                ...rawAlert,
                triggeredAt: rawAlert.triggeredAt || new Date().toISOString(),
            };
            latestAlert = alert;
            if (onShowAlert) {
                onShowAlert(alert, api);
            }
        } finally {
            if (shouldSampleDom) {
                triggerPostEventDomSample();
            }
        }
    }

    function handleNativeHealthEvent(detail) {
        if (!detail || typeof detail !== 'object') {
            return;
        }
        if (detail.kind === 'memory_pressure') {
            recentPressureEvents.push({ ...detail });
            if (detail.severity === 'critical' && detail.shouldPrompt !== false) {
                handleAlert(detail);
            }
            return;
        }
        if (detail.kind === 'renderer_recovered') {
            lastRendererExit = { ...detail };
            if (detail.shouldPrompt === true) {
                handleAlert(detail);
            }
        }
    }

    const eventTracker = deps.eventTracker ?? createEventAttributionTracker({
        now,
        onAlert: handleAlert,
    });
    const domProbe = deps.domProbe ?? createDomProbe({
        documentRef,
        now,
        onAlert: handleAlert,
    });
    const longFrameObserver = deps.longFrameObserver ?? createLongFrameObserver({
        PerformanceObserverCtor: deps.PerformanceObserverCtor,
        getRecentEvents: (windowMs) => eventTracker.getRecentBusinessEvents(windowMs),
        now,
        onAlert: handleAlert,
    });
    const nativeBridge = deps.nativeBridge ?? createNativeHealthBridge({
        windowRef: deps.windowRef,
        onHealthEvent: handleNativeHealthEvent,
    });

    function emitObserver(sample) {
        if (
            activeProfileEventCollectors.size > 0
            && sample
            && sample.kind === 'event'
            && TRACKED_BUSINESS_EVENTS.has(sample.event)
        ) {
            const eventAt = Number.isFinite(sample.at) ? sample.at : now();
            for (const collector of activeProfileEventCollectors) {
                collector.push({ event: sample.event, at: eventAt });
            }
        }
        eventTracker.observer(sample);
    }

    function start() {
        if (started) {
            return;
        }
        started = true;
        if (eventSource && typeof eventSource.setEmitObserver === 'function') {
            eventSource.setEmitObserver(emitObserver, { now });
        }
        domProbe.start();
        longFrameObserver.start();
        nativeBridge.start();
    }

    function stop() {
        if (!started) {
            return;
        }
        started = false;
        if (eventSource && typeof eventSource.setEmitObserver === 'function') {
            eventSource.setEmitObserver(null);
        }
        domProbe.stop();
        longFrameObserver.stop();
        nativeBridge.stop();
    }

    async function onAppReady() {
        if (appReadyAt === null) {
            appReadyAt = now();
        }
        let pendingExit = null;
        try {
            pendingExit = await nativeBridge.consumePendingRendererExit();
        } catch (error) {
            lastConsumeError = formatError(error);
            console.error('[PerformanceWatchdog] Failed to consume pending renderer exit:', error);
            return null;
        }
        if (!pendingExit || typeof pendingExit !== 'object') {
            return null;
        }
        if (pendingExit.error) {
            lastConsumeError = String(pendingExit.error);
            return pendingExit;
        }
        lastConsumeError = null;
        lastRendererExit = { ...pendingExit };
        if (pendingExit.kind === 'renderer_recovered' && pendingExit.shouldPrompt === true) {
            handleAlert(pendingExit);
        }
        return pendingExit;
    }

    function registerSignalProvider(key, fn) {
        if (typeof key !== 'string' || !key.trim()) {
            throw new TypeError('registerSignalProvider: key must be a non-empty string');
        }
        if (typeof fn !== 'function') {
            throw new TypeError(`registerSignalProvider("${key}"): provider must be a function`);
        }
        signalProviders.set(key, fn);
    }

    function unregisterSignalProvider(key) {
        return signalProviders.delete(key);
    }

    function getLatestAlert() {
        return latestAlert ? { ...latestAlert } : null;
    }

    function getLastReport() {
        return lastReport;
    }

    function muteForSession() {
        mutedForSession = true;
    }

    function isMutedForSession() {
        return mutedForSession;
    }

    async function readNodeMemorySafe() {
        try {
            const result = await fetchNodeMemory();
            if (!result || typeof result !== 'object') {
                return { available: false, rss: 0, heapUsed: 0, error: 'Node memory provider returned an invalid payload' };
            }
            return {
                available: Boolean(result.available),
                rss: Number.isFinite(result.rss) ? result.rss : 0,
                heapUsed: Number.isFinite(result.heapUsed) ? result.heapUsed : 0,
                error: result.error ?? null,
            };
        } catch (error) {
            return { available: false, rss: 0, heapUsed: 0, error: formatError(error) };
        }
    }

    async function readNativeHealthSafe() {
        const fallbackPlatform = nativeBridge.detectPlatform();
        let bridgeSnapshot = null;
        let snapshotError = null;
        try {
            bridgeSnapshot = await nativeBridge.getSnapshot();
        } catch (error) {
            snapshotError = formatError(error);
        }

        const nativeHealth = {
            platform: bridgeSnapshot?.platform || fallbackPlatform,
            current: bridgeSnapshot?.current ?? null,
            recentPressureEvents: mergePressureEvents(bridgeSnapshot?.recentPressureEvents, recentPressureEvents),
            pendingOrLastRendererExit: lastRendererExit ?? bridgeSnapshot?.pendingOrLastRendererExit ?? null,
            cdpMetricsSeries: Array.isArray(bridgeSnapshot?.cdpMetricsSeries) ? [...bridgeSnapshot.cdpMetricsSeries] : [],
            ...(Array.isArray(bridgeSnapshot?.memorySeries) ? { memorySeries: [...bridgeSnapshot.memorySeries] } : {}),
            ...(Array.isArray(bridgeSnapshot?.recentChildExits) ? { recentChildExits: [...bridgeSnapshot.recentChildExits] } : {}),
        };

        const combinedError = snapshotError || bridgeSnapshot?.error || lastConsumeError || null;
        if (combinedError) {
            nativeHealth.error = String(combinedError);
        }
        if (lastConsumeError) {
            nativeHealth.consumeError = lastConsumeError;
        }
        return nativeHealth;
    }

    async function readRegisteredSignals() {
        let slowRegexStats = [];
        const signals = {};
        const signalErrors = {};

        for (const [key, provider] of signalProviders.entries()) {
            try {
                const value = await provider();
                if (key === 'slowRegexStats') {
                    if (Array.isArray(value)) {
                        slowRegexStats = value;
                    } else {
                        slowRegexStats = [];
                        signalErrors.slowRegexStats = 'slowRegexStats provider returned a non-array value';
                    }
                } else {
                    signals[key] = value;
                }
            } catch (error) {
                const message = formatError(error);
                signalErrors[key] = message;
                console.error(`[PerformanceWatchdog] Signal provider "${key}" failed:`, error);
            }
        }

        return { slowRegexStats, signals, signalErrors };
    }

    function resolveTrigger(explicitTrigger) {
        if (explicitTrigger && typeof explicitTrigger === 'object') {
            return {
                kind: String(explicitTrigger.kind || 'manual'),
                summary: String(explicitTrigger.summary || ''),
                triggeredAt: explicitTrigger.triggeredAt || new Date().toISOString(),
            };
        }
        if (latestAlert) {
            return {
                kind: latestAlert.kind,
                summary: String(latestAlert.summary || ''),
                triggeredAt: latestAlert.triggeredAt || new Date().toISOString(),
            };
        }
        return {
            kind: 'manual',
            summary: 'Manual performance snapshot',
            triggeredAt: new Date().toISOString(),
        };
    }

    async function buildReport(opts = {}) {
        const [nodeMemory, nativeHealth, registeredSignals] = await Promise.all([
            readNodeMemorySafe(),
            readNativeHealthSafe(),
            readRegisteredSignals(),
        ]);

        const envContext = getEnvironmentContext() || {};
        const selfProfile = opts.selfProfile !== undefined ? opts.selfProfile : lastSelfProfile;

        const report = {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            trigger: resolveTrigger(opts.trigger),
            environment: {
                platform: nativeHealth.platform,
                userAgent: navigatorRef?.userAgent ?? '',
                visibilityState: documentRef?.visibilityState ?? 'visible',
                longFrameApi: longFrameObserver.getApiMode(),
                selfProfilerSupported: Boolean(checkSelfProfilerSupported()),
                activeCharacter: envContext.activeCharacter ?? '',
                chatFloors: Number.isFinite(envContext.chatFloors) ? envContext.chatFloors : 0,
                enabledExtensions: Array.isArray(envContext.enabledExtensions) ? [...envContext.enabledExtensions] : [],
            },
            eventHotspots: eventTracker.getHotspots(),
            longFrames: longFrameObserver.getRecentLongFrames(),
            domTrend: domProbe.getTrendSnapshot(),
            injectedScripts: domProbe.getInjectedScripts(),
            slowRegexStats: registeredSignals.slowRegexStats,
            selfProfile,
            nodeMemory,
            nativeHealth,
        };

        if (Object.keys(registeredSignals.signals).length > 0) {
            report.signals = registeredSignals.signals;
        }
        if (Object.keys(registeredSignals.signalErrors).length > 0) {
            report.signalErrors = registeredSignals.signalErrors;
        }

        lastReport = report;
        return report;
    }

    async function runProfile(opts = {}) {
        const durationMs = Number.isFinite(opts.durationMs) && opts.durationMs > 0
            ? opts.durationMs
            : PERF_THRESHOLDS.DEFAULT_PROFILE_DURATION_MS;
        const signal = opts.signal;

        const baselineDom = domProbe.readSnapshot();
        const windowStartAt = now();
        const collectedEvents = [];
        const collectedLongFrames = [];
        const hasLongFrameListener = typeof longFrameObserver.addEntryListener === 'function';
        const unsubscribeLongFrames = hasLongFrameListener
            ? longFrameObserver.addEntryListener((record) => {
                collectedLongFrames.push(record);
            })
            : null;
        activeProfileEventCollectors.add(collectedEvents);
        let profileResult;
        try {
            profileResult = await runSelfProfile({ durationMs, signal });
        } finally {
            activeProfileEventCollectors.delete(collectedEvents);
            unsubscribeLongFrames?.();
        }
        const domDiff = domProbe.captureDiff(baselineDom);
        const profileEndAt = now();
        const windowEvents = collectedEvents.map((entry) => ({
            event: entry.event,
            at: entry.at,
            deltaMs: Math.max(0, profileEndAt - entry.at),
        }));
        const rawWindowLongFrames = hasLongFrameListener
            ? collectedLongFrames
            : longFrameObserver.getRecentLongFrames();
        const windowLongFrames = rawWindowLongFrames.filter((frame) => frame.startTime >= windowStartAt);

        const normalizedProfile = normalizeSelfProfileResult(profileResult);
        if (profileResult?.reason !== 'aborted') {
            lastSelfProfile = normalizedProfile;
        }
        const report = await buildReport({
            trigger: opts.trigger,
            selfProfile: normalizedProfile,
        });

        return {
            report,
            profile: profileResult,
            domDiff,
            windowEvents,
            windowLongFrames,
        };
    }

    api = {
        start,
        stop,
        onAppReady,
        registerSignalProvider,
        unregisterSignalProvider,
        getLatestAlert,
        getLastReport,
        muteForSession,
        isMutedForSession,
        buildReport,
        runProfile,
    };

    return api;
}
