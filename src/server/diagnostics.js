import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { getCapturedLogsForExport, installLogCapture } from '../log-capture.js';
import { getNativeBindingStatus } from '../native/binding.js';
import { redactDebugExportValue } from '../util/redact.js';

const CONSOLE_TIMESTAMP_WRAPPED = Symbol.for('luker.console.timestamp.wrapped');
const LOG_CAPTURE_ORIGINAL = Symbol.for('luker.log.capture.original');
const LOG_LEVEL_GUARD = Symbol.for('luker.logLevel.guard');
const LOG_LEVEL_INNER = Symbol.for('luker.logLevel.inner');

function hasTimestampWrapper(fn) {
    const seen = new Set();
    let current = fn;
    while (typeof current === 'function' && !seen.has(current)) {
        seen.add(current);
        if (current[CONSOLE_TIMESTAMP_WRAPPED] === true) {
            return true;
        }
        current = current[LOG_LEVEL_INNER] || current[LOG_CAPTURE_ORIGINAL];
    }
    return false;
}

function wrapWithTimestamp(target) {
    const base = typeof target === 'function' ? target : () => { };
    const wrapped = (...args) => {
        Reflect.apply(base, globalThis.console, [`[${new Date().toISOString()}]`, ...args]);
    };
    wrapped[CONSOLE_TIMESTAMP_WRAPPED] = true;
    return wrapped;
}

/**
 * Installs timestamped console output formatting for `log`, `warn`, and `error`
 * and ensures the unified `log-capture` ring buffer is installed around it.
 * Idempotent across repeated calls and compatible with `setupLogLevel()`.
 */
export function installConsoleCapture() {
    for (const level of ['log', 'warn', 'error']) {
        const current = globalThis.console[level];
        if (hasTimestampWrapper(current)) {
            continue;
        }
        if (current && current[LOG_LEVEL_GUARD] === true) {
            const inner = current[LOG_LEVEL_INNER];
            const base = (inner && Object.prototype.hasOwnProperty.call(inner, LOG_CAPTURE_ORIGINAL))
                ? inner[LOG_CAPTURE_ORIGINAL]
                : inner;
            current[LOG_LEVEL_INNER] = wrapWithTimestamp(base);
            continue;
        }
        const base = (current && Object.prototype.hasOwnProperty.call(current, LOG_CAPTURE_ORIGINAL))
            ? current[LOG_CAPTURE_ORIGINAL]
            : current;
        globalThis.console[level] = wrapWithTimestamp(base);
    }
    installLogCapture();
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
 * @param {() => unknown[]} [options.getBackendLogs]
 * @returns {import('express').RequestHandler}
 */
export function createDebugExportHandler({
    isAdmin,
    getInspectorBufferForHandle,
    serverDirectory,
    getBackendLogs = getCapturedLogsForExport,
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
            const nativeStatus = getNativeBindingStatus();
            bundle.backendLogs = getBackendLogs();
            bundle.runtime = {
                node: process.version,
                platform: process.platform,
                arch: process.arch,
                uptime: process.uptime(),
                memory: process.memoryUsage(),
                cwd: serverDirectory,
                nativeCore: {
                    status: nativeStatus.status,
                    sourceKind: nativeStatus.sourceKind,
                    packageName: nativeStatus.packageName,
                    target: nativeStatus.target,
                    version: nativeStatus.binding?.version ?? null,
                    capabilities: nativeStatus.binding?.capabilities ?? null,
                },
            };
        }

        const redacted = redactDebugExportValue(bundle);
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Content-Disposition', `attachment; filename="luker-debug-${ts}.json"`);
        response.end(JSON.stringify(redacted, null, 2));
    };
}
