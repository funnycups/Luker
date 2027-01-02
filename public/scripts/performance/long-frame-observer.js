// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';
import { PERF_THRESHOLDS } from './thresholds.js';

function defaultNow() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

function pruneOlderThan(entries, cutoff) {
    let firstValid = 0;
    while (firstValid < entries.length && entries[firstValid].startTime < cutoff) {
        firstValid += 1;
    }
    if (firstValid > 0) {
        entries.splice(0, firstValid);
    }
}

function cloneRecord(record) {
    return {
        ...record,
        recentEvents: record.recentEvents.map((e) => ({ ...e })),
        ...(record.scripts ? { scripts: record.scripts.map((s) => ({ ...s })) } : {}),
        ...(record.attribution ? { attribution: record.attribution.map((a) => ({ ...a })) } : {}),
    };
}

function selectApiMode(PerformanceObserverCtor) {
    if (typeof PerformanceObserverCtor !== 'function') {
        return 'none';
    }
    const supported = Array.isArray(PerformanceObserverCtor.supportedEntryTypes)
        ? PerformanceObserverCtor.supportedEntryTypes
        : [];
    if (supported.includes('long-animation-frame')) {
        return 'long-animation-frame';
    }
    if (supported.includes('longtask')) {
        return 'longtask';
    }
    return 'none';
}

/**
 * Picks the primary script responsible for a Long Animation Frame by longest
 * durationMs, breaking ties by forcedStyleAndLayoutMs and then earliest index.
 *
 * @param {Array<object> | null | undefined} scripts
 * @returns {object | null}
 */
export function pickPrimaryLongFrameScript(scripts) {
    if (!Array.isArray(scripts) || scripts.length === 0) {
        return null;
    }
    let best = null;
    let bestDuration = -1;
    let bestForced = -1;
    for (const script of scripts) {
        if (!script || typeof script !== 'object') {
            continue;
        }
        const duration = Number.isFinite(script.durationMs) ? script.durationMs : 0;
        const forced = Number.isFinite(script.forcedStyleAndLayoutMs) ? script.forcedStyleAndLayoutMs : 0;
        if (
            !best
            || duration > bestDuration
            || (duration === bestDuration && forced > bestForced)
        ) {
            best = script;
            bestDuration = duration;
            bestForced = forced;
        }
    }
    return best;
}

function resolveSuspectSource(record) {
    const script = pickPrimaryLongFrameScript(record.scripts);
    if (script) {
        return script.sourceURL || script.invoker || 'unknown';
    }
    if (record.attribution && record.attribution.length > 0) {
        const attr = record.attribution[0];
        return attr.containerSrc || attr.containerId || attr.containerName || attr.containerType || 'unknown';
    }
    return 'unknown';
}

/**
 * Creates a PerformanceObserver wrapper preferring long-animation-frame and
 * falling back explicitly to longtask when LoAF is unsupported. Attaches
 * recent business events within RECENT_EVENT_CONTEXT_WINDOW_MS and alerts on
 * severe single frames or sustained blocking windows.
 *
 * @param {{
 *   PerformanceObserverCtor?: typeof PerformanceObserver | null,
 *   getRecentEvents?: (windowMs: number) => Array<object>,
 *   getAlertEligibleSince?: () => number,
 *   now?: () => number,
 *   onAlert?: (alert: object) => void,
 * }} [options]
 */
export function createLongFrameObserver(options = {}) {
    const PerformanceObserverCtor = options.PerformanceObserverCtor !== undefined
        ? options.PerformanceObserverCtor
        : (typeof globalThis.PerformanceObserver === 'function' ? globalThis.PerformanceObserver : null);
    const getRecentEvents = typeof options.getRecentEvents === 'function' ? options.getRecentEvents : null;
    const getAlertEligibleSince = typeof options.getAlertEligibleSince === 'function'
        ? options.getAlertEligibleSince
        : null;
    const now = typeof options.now === 'function' ? options.now : defaultNow;
    const onAlert = typeof options.onAlert === 'function' ? options.onAlert : null;

    /** @type {Array<object>} */
    const recentLongFrames = [];
    /** @type {Set<(record: object) => void>} */
    const entryListeners = new Set();
    let observer = null;
    let apiMode = selectApiMode(PerformanceObserverCtor);

    function buildRecord(entry, currentApiMode) {
        const startTime = Number.isFinite(entry?.startTime) ? entry.startTime : 0;
        const durationMs = Number.isFinite(entry?.duration) ? entry.duration : 0;
        // LoAF supplies native blockingDuration; LongTask omits it so full task duration represents main-thread blocking.
        const blockingMs = Number.isFinite(entry?.blockingDuration) ? entry.blockingDuration : durationMs;
        const rawEvents = getRecentEvents
            ? getRecentEvents(PERF_THRESHOLDS.RECENT_EVENT_CONTEXT_WINDOW_MS)
            : [];
        const recentEvents = Array.isArray(rawEvents) ? rawEvents.map((e) => ({ ...e })) : [];

        if (currentApiMode === 'long-animation-frame') {
            const rawScripts = Array.isArray(entry?.scripts) ? entry.scripts : [];
            const scripts = rawScripts.map((s) => ({
                sourceURL: String(s?.sourceURL || ''),
                sourceFunctionName: String(s?.sourceFunctionName || ''),
                sourceCharPosition: Number.isFinite(s?.sourceCharPosition) ? s.sourceCharPosition : -1,
                invoker: String(s?.invoker || ''),
                invokerType: String(s?.invokerType || ''),
                durationMs: Number.isFinite(s?.duration) ? s.duration : 0,
                forcedStyleAndLayoutMs: Number.isFinite(s?.forcedStyleAndLayoutDuration) ? s.forcedStyleAndLayoutDuration : 0,
            }));
            let forcedStyleAndLayoutMs = 0;
            for (const script of scripts) {
                forcedStyleAndLayoutMs += script.forcedStyleAndLayoutMs;
            }
            return {
                startTime,
                durationMs,
                blockingMs,
                renderStart: Number.isFinite(entry?.renderStart) ? entry.renderStart : 0,
                styleAndLayoutStart: Number.isFinite(entry?.styleAndLayoutStart) ? entry.styleAndLayoutStart : 0,
                firstUIEventTimestamp: Number.isFinite(entry?.firstUIEventTimestamp) ? entry.firstUIEventTimestamp : 0,
                forcedStyleAndLayoutMs,
                recentEvents,
                scripts,
            };
        }

        const rawAttribution = Array.isArray(entry?.attribution) ? entry.attribution : [];
        const attribution = rawAttribution.map((a) => ({
            containerType: String(a?.containerType || ''),
            containerSrc: String(a?.containerSrc || ''),
            containerId: String(a?.containerId || ''),
            containerName: String(a?.containerName || ''),
        }));
        return {
            startTime,
            durationMs,
            blockingMs,
            forcedStyleAndLayoutMs: null,
            recentEvents,
            attribution,
        };
    }

    function handleEntryList(list) {
        const entries = typeof list?.getEntries === 'function' ? list.getEntries() : [];
        if (!Array.isArray(entries) || entries.length === 0) {
            return;
        }

        const currentNow = now();
        const cutoff = currentNow - PERF_THRESHOLDS.LOAF_WINDOW_MS;

        for (const entry of entries) {
            const entryStartTime = Number.isFinite(entry?.startTime) ? entry.startTime : 0;
            if (entryStartTime < cutoff) {
                continue;
            }
            const record = buildRecord(entry, apiMode);

            pruneOlderThan(recentLongFrames, cutoff);
            recentLongFrames.push(record);
            if (entryListeners.size > 0) {
                for (const listener of entryListeners) {
                    try {
                        listener(cloneRecord(record));
                    } catch (error) {
                        console.error('[PerformanceWatchdog] Long-frame listener failed:', error);
                    }
                }
            }

            if (!onAlert) {
                continue;
            }

            const eligibleSince = getAlertEligibleSince ? getAlertEligibleSince() : 0;
            const postGraceActive = Number.isFinite(eligibleSince) && currentNow >= eligibleSince;
            if (postGraceActive && record.startTime < eligibleSince) {
                continue;
            }

            let windowBlockingMs = 0;
            let eligibleFrameCount = 0;
            for (let i = 0; i < recentLongFrames.length; i += 1) {
                const candidate = recentLongFrames[i];
                if (postGraceActive && candidate.startTime < eligibleSince) {
                    continue;
                }
                windowBlockingMs += candidate.blockingMs;
                eligibleFrameCount += 1;
            }

            const singleFrameTriggered = record.blockingMs >= PERF_THRESHOLDS.LOAF_SINGLE_FRAME_ALERT_MS
                || record.durationMs >= PERF_THRESHOLDS.LOAF_SINGLE_FRAME_ALERT_MS;
            const windowTriggered = eligibleFrameCount >= PERF_THRESHOLDS.LOAF_MIN_COUNT
                && windowBlockingMs >= PERF_THRESHOLDS.LOAF_BLOCKING_ALERT_MS;

            if (!singleFrameTriggered && !windowTriggered) {
                continue;
            }

            const suspectSource = resolveSuspectSource(record);
            const triggerRule = singleFrameTriggered ? 'single_frame' : 'sliding_window';
            const singleMsRounded = Math.round(record.durationMs);
            const windowMsRounded = Math.round(windowBlockingMs);
            const frameCount = eligibleFrameCount;
            const windowSec = Math.round(PERF_THRESHOLDS.LOAF_WINDOW_MS / 1000);
            const summary = singleFrameTriggered
                ? t`Main thread blocked for ${singleMsRounded} ms in a single frame (${suspectSource})`
                : t`Main thread blocked for ${windowMsRounded} ms across ${frameCount} frames within ${windowSec} s`;

            onAlert({
                kind: 'sustained_long_frames',
                triggerRule,
                suspectKey: `long_frame|${suspectSource}`,
                apiMode,
                frameCount,
                windowBlockingMs,
                singleFrameMs: record.durationMs,
                singleBlockingMs: record.blockingMs,
                entry: cloneRecord(record),
                summary,
                at: currentNow,
            });
        }
    }

    function start() {
        if (observer) {
            return apiMode;
        }
        apiMode = selectApiMode(PerformanceObserverCtor);
        if (apiMode === 'none') {
            return apiMode;
        }
        try {
            observer = new PerformanceObserverCtor(handleEntryList);
            observer.observe({ type: apiMode, buffered: true });
        } catch (error) {
            console.warn(`PerformanceObserver failed to observe ${apiMode}`, error);
            observer = null;
            apiMode = 'none';
        }
        return apiMode;
    }

    function stop() {
        if (!observer) {
            return;
        }
        try {
            observer.disconnect();
        } finally {
            observer = null;
        }
    }

    function getApiMode() {
        return apiMode;
    }

    function getRecentLongFrames() {
        const cutoff = now() - PERF_THRESHOLDS.LOAF_WINDOW_MS;
        pruneOlderThan(recentLongFrames, cutoff);
        return recentLongFrames.map(cloneRecord);
    }

    function addEntryListener(listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('addEntryListener: listener must be a function');
        }
        entryListeners.add(listener);
        return () => {
            entryListeners.delete(listener);
        };
    }

    function reset() {
        recentLongFrames.length = 0;
    }

    return {
        start,
        stop,
        getApiMode,
        getRecentLongFrames,
        addEntryListener,
        reset,
    };
}
