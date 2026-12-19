import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import process from 'node:process';

import { ByteBudgetLedger } from '../util/byte-budget.js';
import { redactDebugExportValue } from '../util/redact.js';

// Timestamp all console output and capture to circular log buffer.
// JSON.stringify throws on circular references / BigInt — if the wrapper ever
// throws, callers see a TypeError from console.error and (worst case) the
// uncaughtException handler re-enters the same wrapper, re-throws, and Node
// aborts with an empty stderr. So: serialize defensively, and never let buffer
// bookkeeping interfere with the underlying console call.
const BACKEND_LOG_MAX = 500;
// Byte budget for the backend log buffer. Entries serialize whole objects
// with JSON.stringify, so full provider bodies produce ~0.5 MB entries and
// 500 of them would retain ~250 MB. 128 MB caps that at ~3% of Node's ~4 GB
// default old-space while keeping the post-mortem tail of backend logs
// useful. This buffer also ships inside /api/debug-export bundles, so the
// bound protects bundle sizes too.
const BACKEND_LOG_BYTE_BUDGET_BYTES = 128 * 1024 * 1024;
export const backendLogBuffer = [];
const backendLogLedger = new ByteBudgetLedger(BACKEND_LOG_BYTE_BUDGET_BYTES);
let backendLogCounter = 0;
let consoleCaptureInstalled = false;

function serializeLogArg(value) {
    if (typeof value === 'string') return value;
    try {
        const serialized = JSON.stringify(value);
        if (serialized !== undefined) return serialized;
    } catch { /* fall through */ }
    try {
        return util.inspect(value, { depth: 4, maxArrayLength: 100, breakLength: 140 });
    } catch {
        return String(value);
    }
}

/**
 * Installs timestamped console wrapping into `backendLogBuffer`.
 * Idempotent so repeated calls never double-wrap `console`.
 */
export function installConsoleCapture() {
    if (consoleCaptureInstalled) {
        return;
    }
    consoleCaptureInstalled = true;
    ['log', 'warn', 'error'].forEach((level) => {
        const original = console[level].bind(console);
        console[level] = (...args) => {
            const ts = new Date().toISOString();
            try {
                const entry = { id: ++backendLogCounter, ts, level, message: args.map(serializeLogArg).join(' ') };
                if (backendLogBuffer.length >= BACKEND_LOG_MAX) {
                    backendLogLedger.untrack(backendLogBuffer[0]);
                    backendLogBuffer.shift();
                }
                backendLogBuffer.push(entry);
                backendLogLedger.track(entry);
                // Byte budget: evict oldest first; the newest entry always
                // survives so a single oversized line is still captured.
                while (backendLogLedger.isOver() && backendLogBuffer.length > 1) {
                    backendLogLedger.untrack(backendLogBuffer[0]);
                    backendLogBuffer.shift();
                }
            } catch { /* never let log capture wreck the underlying console call */ }
            original(`[${ts}]`, ...args);
        };
    });
}

/**
 * Enables Node diagnostic reports under `<dataRoot>/diagnostic-reports`.
 * @param {string | undefined} dataRoot Data root directory
 */
export function configureDiagnosticReports(dataRoot) {
    // Reports are the only artifact left when a native module aborts without
    // flushing stderr. Always-on; cost is zero until a fatal error or signal.
    try {
        const reportDir = path.join(dataRoot || '.', 'diagnostic-reports');
        fs.mkdirSync(reportDir, { recursive: true });
        process.report.directory = reportDir;
        process.report.reportOnFatalError = true;
        process.report.reportOnUncaughtException = true;
        process.report.reportOnSignal = true;
    } catch (error) {
        console.warn('Failed to configure Node diagnostic reports:', error);
    }
}

/**
 * Creates an in-flight HTTP request tracker used by exit diagnostics.
 * @returns {{ middleware: import('express').RequestHandler, inFlightRequests: Map<number, { id: number, method: string, path: string, startedAt: number }>, formatInFlightSummary: () => string[] }}
 */
export function createInFlightTracker() {
    const inFlightRequests = new Map();
    let inFlightSeq = 0;

    function middleware(req, res, next) {
        const id = ++inFlightSeq;
        inFlightRequests.set(id, {
            id,
            method: req.method,
            path: req.path,
            startedAt: Date.now(),
        });
        const cleanup = () => inFlightRequests.delete(id);
        res.on('finish', cleanup);
        res.on('close', cleanup);
        next();
    }

    function formatInFlightSummary() {
        if (inFlightRequests.size === 0) {
            return [];
        }
        const lines = [`  in-flight requests (${inFlightRequests.size}):`];
        for (const r of inFlightRequests.values()) {
            lines.push(`    - ${r.method} ${r.path} (${Date.now() - r.startedAt}ms)`);
        }
        return lines;
    }

    return { middleware, inFlightRequests, formatInFlightSummary };
}

/**
 * Creates the `POST /api/debug/export` handler.
 * @param {object} options
 * @param {(request: import('express').Request) => boolean} options.isAdmin
 * @param {(handle: string) => unknown[]} options.getInspectorBufferForHandle
 * @param {string} options.serverDirectory
 * @param {unknown[]} [options.logBuffer]
 * @returns {import('express').RequestHandler}
 */
export function createDebugExportHandler({
    isAdmin,
    getInspectorBufferForHandle,
    serverDirectory,
    logBuffer = backendLogBuffer,
}) {
    return function debugExportHandler(request, response) {
        const handle = String(request?.user?.profile?.handle || '');
        const admin = isAdmin(request);
        const client = (request.body && typeof request.body === 'object') ? request.body : {};

        const bundle = {
            exportedAt: new Date().toISOString(),
            scope: admin ? 'admin' : 'user',
            client: {
                userAgent: typeof client.userAgent === 'string' ? client.userAgent : '',
                viewport: client.viewport && typeof client.viewport === 'object' ? client.viewport : null,
                devicePixelRatio: client.devicePixelRatio ?? null,
                platform: typeof client.platform === 'string' ? client.platform : '',
                language: typeof client.language === 'string' ? client.language : '',
                online: typeof client.online === 'boolean' ? client.online : null,
                connectionType: typeof client.connectionType === 'string' ? client.connectionType : '',
                memoryGB: client.memoryGB ?? null,
            },
            frontendLogs: Array.isArray(client.frontendLogs) ? client.frontendLogs : [],
            startupDiagnostics: client.startupDiagnostics && typeof client.startupDiagnostics === 'object' ? client.startupDiagnostics : null,
            performanceMarks: Array.isArray(client.performanceMarks) ? client.performanceMarks : [],
            performanceMeasures: Array.isArray(client.performanceMeasures) ? client.performanceMeasures : [],
            requestInspector: handle ? getInspectorBufferForHandle(handle) : [],
        };

        if (admin) {
            bundle.backendLogs = logBuffer;
            bundle.runtime = {
                node: process.version,
                platform: process.platform,
                arch: process.arch,
                uptime: process.uptime(),
                memory: process.memoryUsage(),
                cwd: serverDirectory,
            };
        }

        const redacted = redactDebugExportValue(bundle);
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Content-Disposition', `attachment; filename="luker-debug-${ts}.json"`);
        response.end(JSON.stringify(redacted, null, 2));
    };
}
