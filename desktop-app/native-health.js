// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

// Algorithmic sliding-window polling cadence for Desktop process-memory trend sampling.
export const DESKTOP_SAMPLE_INTERVAL_MS = 10_000;

// downstream-limit(hardware): bounds the in-memory trend ring to 5 minutes at 10 s cadence so continuous polling never retains unbounded process snapshots in the host process.
export const MEMORY_SERIES_CAPACITY = 30;

// downstream-limit(hardware): bounds the silent child-process exit ring so repeated GPU or utility restarts never retain unbounded exit records in the host process.
export const CHILD_EXIT_RING_CAPACITY = 32;

// Algorithmic sliding window defining when repeated abnormal renderer exits trip the crash-loop circuit breaker.
export const CRASH_LOOP_WINDOW_MS = 60_000;

// Algorithmic threshold: second abnormal renderer exit within CRASH_LOOP_WINDOW_MS pauses automatic reloads.
export const CRASH_LOOP_THRESHOLD = 2;

const SYSTEM_MEMORY_KEYS = ['total', 'free', 'swapTotal', 'swapFree', 'fileBacked', 'purgeable'];

function toFiniteOrNull(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeProcessMetric(metric) {
    return {
        type: typeof metric?.type === 'string' && metric.type.length > 0 ? metric.type : 'unknown',
        pid: toFiniteOrNull(metric?.pid),
        workingSetKb: toFiniteOrNull(metric?.memory?.workingSetSize),
        // Electron exposes `privateBytes` only on Windows; keep null on other OSes.
        privateBytesKb: toFiniteOrNull(metric?.memory?.privateBytes),
    };
}

function normalizeSystemMemory(sysMem) {
    if (!sysMem || typeof sysMem !== 'object') {
        return null;
    }
    const normalized = {};
    for (const key of SYSTEM_MEMORY_KEYS) {
        if (typeof sysMem[key] === 'number' && Number.isFinite(sysMem[key])) {
            normalized[key] = sysMem[key];
        }
    }
    return Object.keys(normalized).length > 0 ? normalized : null;
}

function cloneProcesses(processes) {
    return Array.isArray(processes) ? processes.map((entry) => ({ ...entry })) : null;
}

function cloneSystemMemory(sysMem) {
    return sysMem ? { ...sysMem } : null;
}

function cloneSample(sample) {
    return {
        sampledAt: sample.sampledAt,
        processes: cloneProcesses(sample.processes) ?? [],
        systemMemory: cloneSystemMemory(sample.systemMemory),
    };
}

function cloneMemorySeries(series) {
    return series.map(cloneSample);
}

function cloneRendererExit(exitRecord) {
    return {
        ...exitRecord,
        processMemory: cloneProcesses(exitRecord.processMemory),
        systemMemory: cloneSystemMemory(exitRecord.systemMemory),
        previousCrash: {
            ...exitRecord.previousCrash,
            memorySeries: cloneMemorySeries(exitRecord.previousCrash.memorySeries),
        },
    };
}

/**
 * Pure controller for Desktop Electron native memory trend sampling,
 * `render-process-gone` automatic reload with a 60 s crash-loop circuit breaker,
 * and silent `child-process-gone` recording.
 *
 * Desktop intentionally never synthesizes `memory_pressure` alerts because
 * Electron exposes no OS memory-pressure callback and platform memory fields
 * are not directly comparable across OSes.
 *
 * @param {{
 *   getAppMetrics: () => Array<{ type?: string, pid?: number, memory?: { workingSetSize?: number, privateBytes?: number } }>,
 *   getSystemMemoryInfo: () => Record<string, number> | null | undefined,
 *   now?: () => number,
 *   setIntervalFn?: typeof setInterval,
 *   clearIntervalFn?: typeof clearInterval,
 * }} options
 */
export function createDesktopNativeHealthController({
    getAppMetrics,
    getSystemMemoryInfo,
    now = () => Date.now(),
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
}) {
    if (typeof getAppMetrics !== 'function') {
        throw new TypeError('createDesktopNativeHealthController: getAppMetrics must be a function');
    }
    if (typeof getSystemMemoryInfo !== 'function') {
        throw new TypeError('createDesktopNativeHealthController: getSystemMemoryInfo must be a function');
    }

    const memorySeries = [];
    const recentChildExits = [];
    const recentExitTimestamps = [];

    let pendingRendererExit = null;
    let lastRendererExit = null;
    let intervalHandle = null;
    let disposed = false;

    function pruneExpiredExits(timestamp) {
        while (recentExitTimestamps.length > 0 && timestamp - recentExitTimestamps[0] > CRASH_LOOP_WINDOW_MS) {
            recentExitTimestamps.shift();
        }
    }

    function stopPolling() {
        if (intervalHandle !== null) {
            clearIntervalFn(intervalHandle);
            intervalHandle = null;
        }
    }

    function runScheduledSample() {
        try {
            sampleNow();
        } catch (error) {
            console.error('[DesktopNativeHealth] Failed to sample process metrics:', error);
        }
    }

    function sampleNow() {
        const rawMetrics = getAppMetrics();
        if (!Array.isArray(rawMetrics)) {
            throw new TypeError('createDesktopNativeHealthController: getAppMetrics must return an array');
        }
        const rawSystemMemory = getSystemMemoryInfo();
        const sampledAt = now();
        const sample = {
            sampledAt,
            processes: rawMetrics.map(normalizeProcessMetric),
            systemMemory: normalizeSystemMemory(rawSystemMemory),
        };
        if (memorySeries.length >= MEMORY_SERIES_CAPACITY) {
            memorySeries.shift();
        }
        memorySeries.push(sample);
        return cloneSample(sample);
    }

    function setVisible(visible) {
        if (disposed) {
            return;
        }
        if (visible) {
            if (intervalHandle === null) {
                intervalHandle = setIntervalFn(runScheduledSample, DESKTOP_SAMPLE_INTERVAL_MS);
            }
            return;
        }
        stopPolling();
    }

    function recordRenderProcessGone(details) {
        const reason = typeof details?.reason === 'string' && details.reason.length > 0 ? details.reason : 'unknown';
        if (reason === 'clean-exit') {
            return { action: 'ignore' };
        }
        const exitCode = toFiniteOrNull(details?.exitCode);
        const timestamp = now();
        pruneExpiredExits(timestamp);
        recentExitTimestamps.push(timestamp);

        const crashLoopDetected = recentExitTimestamps.length >= CRASH_LOOP_THRESHOLD;
        const action = crashLoopDetected ? 'fallback-dialog' : 'auto-reload';
        const latestSample = memorySeries.length > 0 ? memorySeries[memorySeries.length - 1] : null;

        const payload = {
            platform: 'desktop',
            kind: 'renderer_recovered',
            severity: 'critical',
            reason,
            exitStatus: exitCode,
            timestamp,
            shouldPrompt: true,
            crashLoopDetected,
            processMemory: latestSample ? cloneProcesses(latestSample.processes) : null,
            systemMemory: latestSample ? cloneSystemMemory(latestSample.systemMemory) : null,
            previousCrash: {
                reason,
                exitCode,
                memorySeries: cloneMemorySeries(memorySeries),
                crashLoopDetected,
            },
        };
        pendingRendererExit = payload;
        lastRendererExit = payload;
        return { action };
    }

    function recordChildProcessGone(details) {
        const entry = {
            type: typeof details?.type === 'string' && details.type.length > 0 ? details.type : 'unknown',
            reason: typeof details?.reason === 'string' && details.reason.length > 0 ? details.reason : 'unknown',
            exitCode: toFiniteOrNull(details?.exitCode),
            name: typeof details?.name === 'string' && details.name.length > 0 ? details.name : null,
            serviceName: typeof details?.serviceName === 'string' && details.serviceName.length > 0 ? details.serviceName : null,
            timestamp: now(),
        };
        if (recentChildExits.length >= CHILD_EXIT_RING_CAPACITY) {
            recentChildExits.shift();
        }
        recentChildExits.push(entry);
        return { ...entry };
    }

    function consumePendingRendererExit() {
        if (!pendingRendererExit) {
            return null;
        }
        const pending = pendingRendererExit;
        pendingRendererExit = null;
        return cloneRendererExit(pending);
    }

    function getSnapshot() {
        const latestSample = memorySeries.length > 0 ? memorySeries[memorySeries.length - 1] : null;
        const exitRecord = pendingRendererExit ?? lastRendererExit;
        return {
            platform: 'desktop',
            current: latestSample ? cloneSample(latestSample) : null,
            memorySeries: cloneMemorySeries(memorySeries),
            recentPressureEvents: [],
            recentChildExits: recentChildExits.map((entry) => ({ ...entry })),
            pendingOrLastRendererExit: exitRecord ? cloneRendererExit(exitRecord) : null,
        };
    }

    function dispose() {
        if (disposed) {
            return;
        }
        disposed = true;
        stopPolling();
    }

    return {
        sampleNow,
        setVisible,
        recordRenderProcessGone,
        recordChildProcessGone,
        consumePendingRendererExit,
        getSnapshot,
        dispose,
    };
}
