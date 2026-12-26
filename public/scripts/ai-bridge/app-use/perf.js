// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Lazy-loaded performance watchdog RPC handlers for `/api/ai/ws-bridge`:
 * - `read_perf_report` (`handleReadPerfReport`)
 * - `perf_report` (`handlePerfReport`)
 */

import { PERF_THRESHOLDS } from '../../performance/thresholds.js';

function resolveCtx(deps = {}) {
    if (typeof deps.getContext === 'function') {
        return deps.getContext();
    }
    return globalThis.Luker?.getContext?.() || null;
}

function resolveWatchdog(deps = {}) {
    const ctx = resolveCtx(deps);
    const watchdog = typeof ctx?.getPerformanceWatchdog === 'function'
        ? ctx.getPerformanceWatchdog()
        : null;
    if (!watchdog || typeof watchdog !== 'object') {
        throw new Error('Performance watchdog is unavailable.');
    }
    return watchdog;
}

/**
 * Reads the latest cached performance watchdog report, or builds a fresh
 * snapshot when none has been cached yet.
 *
 * @param {object} [_params]
 * @param {{ getContext?: () => any }} [deps]
 * @returns {Promise<{ ok: true, report: object }>}
 */
export async function handleReadPerfReport(_params = {}, deps = {}) {
    const watchdog = resolveWatchdog(deps);
    const cached = typeof watchdog.getLastReport === 'function' ? watchdog.getLastReport() : null;
    if (cached && typeof cached === 'object' && !Array.isArray(cached)) {
        return { ok: true, report: cached };
    }
    if (typeof watchdog.buildReport !== 'function') {
        throw new Error('Performance watchdog cannot read or build a report.');
    }
    const report = await watchdog.buildReport({
        trigger: { kind: 'manual', summary: 'VFS read' },
    });
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
        throw new Error('Performance watchdog buildReport returned no report.');
    }
    return { ok: true, report };
}

/**
 * Runs a live performance watchdog snapshot or an on-demand short-window
 * Self-Profiler pass with DOM and long-frame diffs.
 *
 * @param {{ mode?: 'snapshot' | 'profile', duration_ms?: number }} [params]
 * @param {{ signal?: AbortSignal | null, getContext?: () => any }} [deps]
 * @returns {Promise<object>}
 */
export async function handlePerfReport(params = {}, deps = {}) {
    const mode = params?.mode === undefined ? 'snapshot' : params.mode;
    if (mode !== 'snapshot' && mode !== 'profile') {
        throw new Error(`Invalid perf_report mode: "${String(mode)}" (expected "snapshot" or "profile").`);
    }

    const watchdog = resolveWatchdog(deps);

    if (mode === 'snapshot') {
        if (typeof watchdog.buildReport !== 'function') {
            throw new Error('Performance watchdog buildReport is unavailable.');
        }
        const report = await watchdog.buildReport({
            trigger: { kind: 'manual', summary: 'wb_perf_report snapshot' },
        });
        if (!report || typeof report !== 'object' || Array.isArray(report)) {
            throw new Error('Performance watchdog buildReport returned no report.');
        }
        return { ok: true, mode: 'snapshot', report };
    }

    const rawDuration = params?.duration_ms;
    let durationMs = PERF_THRESHOLDS.DEFAULT_PROFILE_DURATION_MS;
    if (rawDuration !== undefined && rawDuration !== null) {
        if (typeof rawDuration !== 'number' || !Number.isFinite(rawDuration) || rawDuration <= 0) {
            throw new Error('Invalid duration_ms: expected a positive finite number.');
        }
        durationMs = rawDuration;
    }

    if (typeof watchdog.runProfile !== 'function') {
        throw new Error('Performance watchdog runProfile is unavailable.');
    }
    const result = await watchdog.runProfile({
        durationMs,
        signal: deps.signal ?? null,
        trigger: { kind: 'manual', summary: 'wb_perf_report profile' },
    });
    if (!result || typeof result !== 'object' || !result.report || typeof result.report !== 'object' || Array.isArray(result.report)) {
        throw new Error('Performance watchdog runProfile returned no report.');
    }

    return {
        ok: result.profile?.ok === true,
        mode: 'profile',
        report: result.report,
        ...(result.profile !== undefined ? { profile: result.profile } : {}),
        ...(result.domDiff !== undefined ? { domDiff: result.domDiff } : {}),
        ...(result.windowEvents !== undefined ? { windowEvents: result.windowEvents } : {}),
        ...(result.windowLongFrames !== undefined ? { windowLongFrames: result.windowLongFrames } : {}),
    };
}
