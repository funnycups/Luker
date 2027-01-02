// SPDX-License-Identifier: AGPL-3.0-or-later

import { event_types } from '../events.js';
import { t } from '../i18n.js';
import { PERF_THRESHOLDS } from './thresholds.js';

/**
 * Business events retained in the short causal context ring so subsequent
 * asynchronous long frames and DOM spikes can be correlated with user actions.
 */
export const TRACKED_BUSINESS_EVENTS = new Set([
    event_types.MESSAGE_SENT,
    event_types.MESSAGE_RECEIVED,
    event_types.CHARACTER_MESSAGE_RENDERED,
    event_types.USER_MESSAGE_RENDERED,
    event_types.GENERATION_STARTED,
    event_types.GENERATION_ENDED,
    event_types.MESSAGE_UPDATED,
    event_types.MESSAGE_EDITED,
    event_types.OAI_PRESET_CHANGED_BEFORE,
    event_types.OAI_PRESET_CHANGED_AFTER,
    event_types.OAI_PRESET_SAVED,
    event_types.PRESET_CHANGED,
    event_types.WORLDINFO_UPDATED,
    event_types.WORLDINFO_SETTINGS_UPDATED,
    event_types.CHARACTER_EDITED,
    event_types.CHARACTER_FIELDS_UPDATED,
    event_types.CHAT_CHANGED,
]);

function defaultNow() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

function pruneOlderThan(items, cutoff) {
    let firstValid = 0;
    while (firstValid < items.length && items[firstValid].at < cutoff) {
        firstValid += 1;
    }
    if (firstValid > 0) {
        items.splice(0, firstValid);
    }
}

/**
 * Creates a Layer-1 EventEmitter attribution tracker that records slow
 * synchronous listeners and keeps a sliding window of tracked business events.
 *
 * @param {{ now?: () => number, getAlertEligibleSince?: () => number, onAlert?: (alert: object) => void }} [options]
 */
export function createEventAttributionTracker(options = {}) {
    const now = typeof options.now === 'function' ? options.now : defaultNow;
    const getAlertEligibleSince = typeof options.getAlertEligibleSince === 'function'
        ? options.getAlertEligibleSince
        : null;
    const onAlert = typeof options.onAlert === 'function' ? options.onAlert : null;

    /** @type {Map<string, { event: string, pluginId: string, listenerName: string, source: string, hits: number, peakSyncMs: number, totalSyncMs: number, peakTotalMs: number, lastAt: string }>} */
    const hotspots = new Map();
    /** @type {Map<string, Array<{ at: number, syncMs: number }>>} */
    const aggregateHits = new Map();
    /** @type {Array<{ event: string, at: number }>} */
    const recentBusinessEvents = [];

    function recordBusinessEvent(eventName, eventAt) {
        const currentNow = Number.isFinite(eventAt) ? eventAt : now();
        pruneOlderThan(recentBusinessEvents, currentNow - PERF_THRESHOLDS.RECENT_EVENT_CONTEXT_WINDOW_MS);
        recentBusinessEvents.push({ event: eventName, at: currentNow });
    }

    function observer(sample) {
        if (!sample || typeof sample !== 'object') {
            return;
        }

        if (sample.kind === 'event') {
            if (TRACKED_BUSINESS_EVENTS.has(sample.event)) {
                recordBusinessEvent(sample.event, sample.at);
            }
            return;
        }

        if (sample.kind !== 'listener') {
            return;
        }

        const selfSyncMs = sample.selfSyncMs;
        // Zero-allocation fast path when exclusive sync duration does not exceed the recording threshold.
        if (!Number.isFinite(selfSyncMs) || selfSyncMs <= PERF_THRESHOLDS.EVENT_SYNC_RECORD_MS) {
            return;
        }

        const currentNow = now();
        const eventName = String(sample.event || '');
        const pluginId = String(sample.pluginId || '');
        const listenerName = String(sample.listenerName || '');
        const source = String(sample.source || '');
        const totalMs = Number.isFinite(sample.totalMs) ? sample.totalMs : selfSyncMs;

        const hotspotKey = `${eventName}|${pluginId}|${listenerName}|${source}`;
        const existing = hotspots.get(hotspotKey);
        if (existing) {
            existing.hits += 1;
            if (selfSyncMs > existing.peakSyncMs) {
                existing.peakSyncMs = selfSyncMs;
            }
            existing.totalSyncMs += selfSyncMs;
            if (totalMs > existing.peakTotalMs) {
                existing.peakTotalMs = totalMs;
            }
            existing.lastAt = new Date().toISOString();
        } else {
            hotspots.set(hotspotKey, {
                event: eventName,
                pluginId,
                listenerName,
                source,
                hits: 1,
                peakSyncMs: selfSyncMs,
                totalSyncMs: selfSyncMs,
                peakTotalMs: totalMs,
                lastAt: new Date().toISOString(),
            });
        }

        const aggregateKey = pluginId
            ? `${eventName}|${pluginId}`
            : `${eventName}||${listenerName}|${source}`;
        let hits = aggregateHits.get(aggregateKey);
        if (!hits) {
            hits = [];
            aggregateHits.set(aggregateKey, hits);
        }
        pruneOlderThan(hits, currentNow - PERF_THRESHOLDS.EVENT_AGGREGATE_WINDOW_MS);
        const hitStart = currentNow - selfSyncMs;
        hits.push({ at: currentNow, startAt: hitStart, syncMs: selfSyncMs });

        if (!onAlert) {
            return;
        }

        const eligibleSince = getAlertEligibleSince ? getAlertEligibleSince() : 0;
        const postGraceActive = Number.isFinite(eligibleSince) && currentNow >= eligibleSince;
        if (postGraceActive && hitStart < eligibleSince) {
            return;
        }

        let aggregateSyncMs = 0;
        let eligibleHitCount = 0;
        for (let i = 0; i < hits.length; i += 1) {
            const candidate = hits[i];
            if (postGraceActive && (candidate.startAt ?? candidate.at) < eligibleSince) {
                continue;
            }
            aggregateSyncMs += candidate.syncMs;
            eligibleHitCount += 1;
        }

        const singleHitTriggered = selfSyncMs >= PERF_THRESHOLDS.EVENT_SYNC_ALERT_MS;
        const aggregateTriggered = eligibleHitCount >= PERF_THRESHOLDS.EVENT_AGGREGATE_MIN_HITS
            && aggregateSyncMs >= PERF_THRESHOLDS.EVENT_AGGREGATE_ALERT_MS;

        if (singleHitTriggered || aggregateTriggered) {
            const label = pluginId || listenerName || source || 'unknown';
            const suspectKey = `${eventName}|${label}`;
            const triggerRule = singleHitTriggered ? 'single_hit' : 'sliding_window';
            const listenerLabel = listenerName || 'anonymous';
            const syncMsRounded = Math.round(selfSyncMs);
            const aggMsRounded = Math.round(aggregateSyncMs);
            const hitCount = eligibleHitCount;
            const windowSec = Math.round(PERF_THRESHOLDS.EVENT_AGGREGATE_WINDOW_MS / 1000);
            const summary = singleHitTriggered
                ? t`Listener ${listenerLabel} (${label}) blocked event ${eventName} synchronously for ${syncMsRounded} ms`
                : t`Listeners for ${label} blocked event ${eventName} for ${aggMsRounded} ms across ${hitCount} hits within ${windowSec} s`;

            onAlert({
                kind: 'event_blocking',
                triggerRule,
                suspectKey,
                event: eventName,
                pluginId,
                listenerName,
                source,
                syncMs: selfSyncMs,
                totalMs,
                hits: hitCount,
                aggregateSyncMs,
                summary,
                startAt: hitStart,
                at: currentNow,
            });
        }
    }

    function getHotspots() {
        return Array.from(hotspots.values())
            .sort((a, b) => (b.peakSyncMs - a.peakSyncMs) || (b.totalSyncMs - a.totalSyncMs))
            .map((entry) => ({ ...entry }));
    }

    function getRecentBusinessEvents(windowMs = PERF_THRESHOLDS.RECENT_EVENT_CONTEXT_WINDOW_MS) {
        const currentNow = now();
        pruneOlderThan(recentBusinessEvents, currentNow - PERF_THRESHOLDS.RECENT_EVENT_CONTEXT_WINDOW_MS);
        const effectiveWindowMs = Number.isFinite(windowMs) && windowMs >= 0
            ? windowMs
            : PERF_THRESHOLDS.RECENT_EVENT_CONTEXT_WINDOW_MS;
        const cutoff = currentNow - effectiveWindowMs;
        const result = [];
        for (let i = 0; i < recentBusinessEvents.length; i += 1) {
            const item = recentBusinessEvents[i];
            if (item.at >= cutoff && item.at <= currentNow) {
                result.push({
                    event: item.event,
                    at: item.at,
                    deltaMs: currentNow - item.at,
                });
            }
        }
        return result;
    }

    function recordContextEvent(eventName, eventAt) {
        if (typeof eventName !== 'string' || !eventName) {
            return;
        }
        recordBusinessEvent(eventName, eventAt);
    }

    function reset() {
        hotspots.clear();
        aggregateHits.clear();
        recentBusinessEvents.length = 0;
    }

    return {
        observer,
        recordContextEvent,
        getHotspots,
        getRecentBusinessEvents,
        reset,
    };
}
