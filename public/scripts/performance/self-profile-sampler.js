// SPDX-License-Identifier: AGPL-3.0-or-later

import { isSelfProfilerSupported } from '../self-profiler.js';
import { PERF_THRESHOLDS } from './thresholds.js';

const GLOBAL_MANUAL_STATE_KEY = '__lukerSelfProfilerState';
const SAMPLE_INTERVAL_MS = 10;

let activeRun = false;

function defaultNow() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

function defaultIsManualProfilerActive() {
    const state = globalThis[GLOBAL_MANUAL_STATE_KEY];
    return Boolean(state?.profiler && !state.profiler.stopped);
}

/**
 * Aggregates a W3C ProfilerTrace into compact per-function hotspot counts
 * ordered by selfSamples descending, then totalSamples descending.
 *
 * @param {object | null | undefined} trace
 * @returns {{ sampleCount: number, hotFunctions: Array<{ url: string, functionName: string, line: number | null, column: number | null, selfSamples: number, totalSamples: number }> }}
 */
export function aggregateProfilerTrace(trace) {
    if (!trace || typeof trace !== 'object') {
        return { sampleCount: 0, hotFunctions: [] };
    }

    const resources = Array.isArray(trace.resources) ? trace.resources : [];
    const frames = Array.isArray(trace.frames) ? trace.frames : [];
    const stacks = Array.isArray(trace.stacks) ? trace.stacks : [];
    const samples = Array.isArray(trace.samples) ? trace.samples : [];

    /** @type {Map<string, { url: string, functionName: string, line: number | null, column: number | null, selfSamples: number, totalSamples: number }>} */
    const aggregated = new Map();

    for (const sample of samples) {
        let stackId = sample?.stackId;
        if (!Number.isInteger(stackId) || stackId < 0 || stackId >= stacks.length) {
            continue;
        }

        const visitedStacks = new Set();
        const seenFunctions = new Set();
        let depth = 0;

        while (Number.isInteger(stackId) && stackId >= 0 && stackId < stacks.length && !visitedStacks.has(stackId)) {
            visitedStacks.add(stackId);
            const stackNode = stacks[stackId];
            const frameId = stackNode?.frameId;
            if (Number.isInteger(frameId) && frameId >= 0 && frameId < frames.length) {
                const frame = frames[frameId];
                const url = Number.isInteger(frame?.resourceId) && resources[frame.resourceId] != null
                    ? String(resources[frame.resourceId])
                    : '';
                const functionName = frame?.name ? String(frame.name) : '(anonymous)';
                const line = Number.isFinite(frame?.line) ? frame.line : null;
                const column = Number.isFinite(frame?.column) ? frame.column : null;
                const key = `${url}\0${functionName}\0${line ?? ''}\0${column ?? ''}`;

                let bucket = aggregated.get(key);
                if (!bucket) {
                    bucket = {
                        url,
                        functionName,
                        line,
                        column,
                        selfSamples: 0,
                        totalSamples: 0,
                    };
                    aggregated.set(key, bucket);
                }

                if (depth === 0) {
                    bucket.selfSamples += 1;
                }
                if (!seenFunctions.has(key)) {
                    seenFunctions.add(key);
                    bucket.totalSamples += 1;
                }
            }

            stackId = stackNode?.parentId;
            depth += 1;
        }
    }

    const hotFunctions = Array.from(aggregated.values()).sort(
        (a, b) => (b.selfSamples - a.selfSamples)
            || (b.totalSamples - a.totalSamples)
            || a.functionName.localeCompare(b.functionName),
    );

    return {
        sampleCount: samples.length,
        hotFunctions,
    };
}

/**
 * Runs a single short-window JS Self-Profiler capture, skips when a manual
 * global profiler is active, rejects overlapping runs, honors AbortSignal,
 * and always stops the native profiler instance in finally.
 *
 * @param {{
 *   durationMs?: number,
 *   signal?: AbortSignal,
 *   ProfilerCtor?: typeof Profiler | null,
 *   isManualProfilerActive?: () => boolean,
 * }} [options]
 */
export async function runOnDemandSelfProfile(options = {}) {
    const hasExplicitCtor = Object.prototype.hasOwnProperty.call(options, 'ProfilerCtor');
    const ProfilerCtor = hasExplicitCtor
        ? options.ProfilerCtor
        : (isSelfProfilerSupported() ? globalThis.Profiler : null);
    const checkManualActive = typeof options.isManualProfilerActive === 'function'
        ? options.isManualProfilerActive
        : defaultIsManualProfilerActive;
    const durationMs = Number.isFinite(options.durationMs) && options.durationMs > 0
        ? options.durationMs
        : PERF_THRESHOLDS.DEFAULT_PROFILE_DURATION_MS;
    const signal = options.signal;

    if (checkManualActive()) {
        return { ok: false, skipped: true, reason: 'manual_profiler_active' };
    }
    if (activeRun) {
        return { ok: false, reason: 'profile_in_progress' };
    }
    if (signal?.aborted) {
        return { ok: false, reason: 'aborted' };
    }
    if (typeof ProfilerCtor !== 'function') {
        return { ok: false, reason: 'unsupported' };
    }

    activeRun = true;
    let profiler = null;
    let bufferFull = false;
    let aborted = false;
    let timerId = null;
    let abortHandler = null;
    let trace = null;
    let startError = null;
    let stopError = null;
    const startedAt = defaultNow();
    let sampledDurationMs = 0;

    try {
        // Scale buffer size to requested capture duration (1000-sample floor covers sub-2 s windows with scheduling headroom).
        const maxBufferSize = Math.max(1000, Math.ceil(durationMs / 2));
        profiler = new ProfilerCtor({
            sampleInterval: SAMPLE_INTERVAL_MS,
            maxBufferSize,
        });
        if (typeof profiler.addEventListener === 'function') {
            profiler.addEventListener('samplebufferfull', () => {
                bufferFull = true;
            });
        }

        await new Promise((resolve) => {
            abortHandler = () => {
                aborted = true;
                resolve();
            };
            if (signal) {
                if (signal.aborted) {
                    abortHandler();
                    return;
                }
                signal.addEventListener('abort', abortHandler, { once: true });
            }
            timerId = setTimeout(resolve, durationMs);
        });

        sampledDurationMs = Math.max(0, defaultNow() - startedAt);
    } catch (error) {
        startError = error;
    } finally {
        if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
        }
        if (signal && abortHandler) {
            signal.removeEventListener('abort', abortHandler);
            abortHandler = null;
        }
        if (profiler && !profiler.stopped) {
            try {
                trace = await profiler.stop();
            } catch (error) {
                stopError = error;
            }
        }
        activeRun = false;
    }

    const stopErrorMessage = stopError ? String(stopError?.message || stopError) : null;

    if (startError) {
        return {
            ok: false,
            reason: 'profiler_start_failed',
            error: String(startError?.message || startError),
            ...(stopErrorMessage ? { stopError: stopErrorMessage } : {}),
        };
    }
    if (aborted) {
        if (stopErrorMessage) {
            console.warn('Failed to stop aborted JS Self-Profiling session', stopError);
        }
        return {
            ok: false,
            reason: 'aborted',
            ...(stopErrorMessage ? { stopError: stopErrorMessage } : {}),
        };
    }
    if (stopErrorMessage) {
        return {
            ok: false,
            reason: 'profiler_stop_failed',
            error: stopErrorMessage,
        };
    }
    if (!trace) {
        return { ok: false, reason: 'empty_trace' };
    }

    const summary = aggregateProfilerTrace(trace);
    return {
        ok: true,
        sampledDurationMs,
        sampleCount: summary.sampleCount,
        bufferFull,
        hotFunctions: summary.hotFunctions,
    };
}
