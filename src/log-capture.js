import util from 'node:util';
import { ByteBudgetLedger } from './util/byte-budget.js';
import { computeServerMemoryBudgets } from './util/memory-budget.js';

const WRAPPED_ORIGINAL = Symbol.for('luker.log.capture.original');
const LOG_LEVEL_GUARD = Symbol.for('luker.logLevel.guard');
const LOG_LEVEL_INNER = Symbol.for('luker.logLevel.inner');
const LOG_LEVELS = ['log', 'info', 'warn', 'error', 'debug'];
// Aligned with users-admin.js /logs/get per-request clamp and public/scripts/user.js MAX_LOG_VIEW_LIMIT; in-memory ring buffer.
const DEFAULT_CAPACITY = 5000;
// Byte budget for the unified captured-log ring, derived from the process's
// effective memory ceiling. Entry count alone cannot bound memory because
// DEBUG-level provider logs carry full request/response bodies.
const DEFAULT_BYTE_BUDGET_BYTES = computeServerMemoryBudgets().logCaptureBytes;

/** @type {{ id: number; timestamp: number; level: string; message: string }[]} */
const entries = [];

let nextId = 1;
const capacity = DEFAULT_CAPACITY;
const ledger = new ByteBudgetLedger(DEFAULT_BYTE_BUDGET_BYTES);

/**
 * Returns the active byte budget for the captured console log ring buffer.
 * @returns {number}
 */
export function getLogCaptureByteBudgetBytes() {
    return ledger.budgetBytes;
}

function stripAnsiArtifacts(input) {
    return String(input)
        .replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/(?:^|[\s])\[(?:\d{1,3}(?:;\d{1,3})*)m/g, (match) => match.startsWith(' ') ? ' ' : '')
        .replace(/\[(?:\d{1,3}(?:;\d{1,3})*)m(?=[^\s])/g, '');
}

function toSafeString(value) {
    if (typeof value === 'string') {
        return stripAnsiArtifacts(value);
    }

    try {
        const inspected = util.inspect(value, {
            depth: 8,
            maxArrayLength: null,
            maxStringLength: null,
            breakLength: 140,
            compact: 2,
        });
        return stripAnsiArtifacts(inspected);
    } catch {
        try {
            return stripAnsiArtifacts(String(value));
        } catch {
            return '[Unserializable]';
        }
    }
}

function appendEntry(level, args) {
    const message = args.map(toSafeString).join(' ');
    const entry = {
        id: nextId++,
        timestamp: Date.now(),
        level,
        message,
    };
    entries.push(entry);
    ledger.track(entry);

    if (entries.length > capacity) {
        for (let i = 0; i < entries.length - capacity; i++) {
            ledger.untrack(entries[i]);
        }
        entries.splice(0, entries.length - capacity);
    }

    // Byte budget: evict oldest first. The newest entry always survives — a
    // single oversized log line must still be captured, never silently
    // dropped by its own bookkeeping.
    while (ledger.isOver() && entries.length > 1) {
        ledger.untrack(entries[0]);
        entries.shift();
    }
}

function getBaseMethod(method) {
    if (typeof method !== 'function') {
        return () => { };
    }

    if (Object.prototype.hasOwnProperty.call(method, WRAPPED_ORIGINAL)) {
        return method[WRAPPED_ORIGINAL];
    }

    // Keep the original function reference intact so upstream wrapper markers
    // (such as console timestamp wrappers) survive across re-installs.
    return method;
}

/**
 * Installs console method wrappers so logs can be queried from the frontend and
 * included in admin diagnostics exports without maintaining duplicate buffers.
 * Calling this more than once is safe and will not double-capture logs.
 * Preserves an outer log-level guard installed by `setupLogLevel()`.
 */
export function installLogCapture() {
    for (const level of LOG_LEVELS) {
        const current = globalThis.console[level];
        if (current && current[LOG_LEVEL_GUARD] === true) {
            const base = getBaseMethod(current[LOG_LEVEL_INNER]);

            /** @type {(...args: any[]) => void} */
            const wrapped = (...args) => {
                try {
                    appendEntry(level, args);
                } catch {
                    // Never let log capture bookkeeping disrupt the underlying console call.
                }
                Reflect.apply(base, globalThis.console, args);
            };

            wrapped[WRAPPED_ORIGINAL] = base;
            current[LOG_LEVEL_INNER] = wrapped;
            continue;
        }

        const base = getBaseMethod(current);

        /** @type {(...args: any[]) => void} */
        const wrapped = (...args) => {
            try {
                appendEntry(level, args);
            } catch {
                // Never let log capture bookkeeping disrupt the underlying console call.
            }
            Reflect.apply(base, globalThis.console, args);
        };

        wrapped[WRAPPED_ORIGINAL] = base;
        globalThis.console[level] = wrapped;
    }
}

/**
 * Clears all captured entries.
 */
export function clearCapturedLogs() {
    entries.length = 0;
    ledger.reset();
}

/**
 * Projects captured log entries on demand into the diagnostics export schema
 * (`{ id, ts, level, message }`) without storing a second in-memory buffer.
 * @returns {{ id: number; ts: string; level: string; message: string }[]}
 */
export function getCapturedLogsForExport() {
    return entries.map(entry => ({
        id: entry.id,
        ts: new Date(entry.timestamp).toISOString(),
        level: entry.level,
        message: entry.message,
    }));
}

function normalizeOptionalTimestamp(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }

    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? Math.max(0, Math.floor(numericValue)) : null;
}

/**
 * Gets captured logs.
 * @param {{ sinceId?: number; limit?: number; levels?: string[]; startTime?: number; endTime?: number; searchTerm?: string }} [options]
 * @returns {{ entries: { id: number; timestamp: number; level: string; message: string }[]; latestId: number }}
 */
export function getCapturedLogs(options = {}) {
    const sinceId = Number.isFinite(Number(options.sinceId)) ? Math.max(0, Math.floor(Number(options.sinceId))) : 0;
    const limit = Number.isFinite(Number(options.limit)) ? Math.max(1, Math.floor(Number(options.limit))) : 500;
    const startTime = normalizeOptionalTimestamp(options.startTime);
    const endTime = normalizeOptionalTimestamp(options.endTime);
    const normalizedSearchTerm = String(options.searchTerm || '').trim().toLowerCase();
    const normalizedLevels = Array.isArray(options.levels)
        ? new Set(options.levels.map(level => String(level || '').toLowerCase()).filter(level => LOG_LEVELS.includes(level)))
        : null;

    let filtered = entries;
    if (sinceId > 0) {
        filtered = filtered.filter(entry => entry.id > sinceId);
    }

    if (normalizedLevels && normalizedLevels.size > 0) {
        filtered = filtered.filter(entry => normalizedLevels.has(entry.level));
    }

    if (startTime !== null) {
        filtered = filtered.filter(entry => entry.timestamp >= startTime);
    }

    if (endTime !== null) {
        filtered = filtered.filter(entry => entry.timestamp <= endTime);
    }

    if (normalizedSearchTerm) {
        filtered = filtered.filter(entry => entry.level.toLowerCase().includes(normalizedSearchTerm) || entry.message.toLowerCase().includes(normalizedSearchTerm));
    }

    if (filtered.length > limit) {
        filtered = filtered.slice(filtered.length - limit);
    }

    return {
        entries: filtered.map(entry => ({ ...entry })),
        latestId: entries.length > 0 ? entries[entries.length - 1].id : 0,
    };
}
