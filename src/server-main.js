// native node modules
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import dns from 'node:dns';
import process from 'node:process';
import http from 'node:http';
import https from 'node:https';

import cors from 'cors';
import { csrfSync } from 'csrf-sync';
import express from 'express';
import compression from 'compression';
import cookieSession from 'cookie-session';
import multer from 'multer';
import responseTime from 'response-time';
import helmet from 'helmet';
import bodyParser from 'body-parser';
import { ByteBudgetLedger } from './util/byte-budget.js';
import { redactDebugExportValue } from './util/redact.js';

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

// Node diagnostic reports — written on fatal V8 errors, uncaught exceptions,
// and OS signals. These are the only artefact left behind when a native
// module SEGVs and the process aborts without flushing stderr (the rename
// silent-crash class of bug). Reports land in <DATA_ROOT>/diagnostic-reports
// as JSON containing the native stack, JS stack, heap snapshot pointers,
// and open libuv handles. Always-on; cost is zero until something crashes.
try {
    const reportDir = path.join(globalThis.DATA_ROOT || '.', 'diagnostic-reports');
    fs.mkdirSync(reportDir, { recursive: true });
    process.report.directory = reportDir;
    process.report.reportOnFatalError = true;
    process.report.reportOnUncaughtException = true;
    process.report.reportOnSignal = true;
} catch (error) {
    console.warn('Failed to configure Node diagnostic reports:', error);
}

// local library imports
import './fetch-patch.js';
import { maybeLaunchBrowser } from './browser-launch.js';
import { HAS_WASM } from './runtime-capabilities.js';
import { serverDirectory } from './server-directory.js';

import { serverEvents, EVENT_NAMES } from './server-events.js';
import { loadPlugins } from './plugin-loader.js';
import {
    initUserStorage,
    getCookieSecret,
    getCookieSessionName,
    ensurePublicDirectoriesExist,
    getUserDirectories,
    getUserDirectoriesList,
    migrateSystemPrompts,
    migrateUserData,
    requireLoginMiddleware,
    enforceUserQuotaMiddleware,
    setUserDataMiddleware,
    shouldRedirectToLogin,
    cleanUploads,
    getSessionCookieAge,
    verifySecuritySettings,
    loginPageMiddleware,
    migratePublicOverrides,
    isRequestAdmin,
} from './users.js';
import { initStorage, getStorageEngine } from './storage/index.js';
import { maybeFailFast } from './storage/fail-fast.js';
import { recoverTransientSessions } from './transient-sessions.js';

import getWebpackServeMiddleware from './middleware/webpack-serve.js';
import basicAuthMiddleware from './middleware/basicAuth.js';
import getWhitelistMiddleware from './middleware/whitelist.js';
import accessLoggerMiddleware, { getAccessLogPath, migrateAccessLog } from './middleware/accessLogWriter.js';
import multerMonkeyPatch from './middleware/multerMonkeyPatch.js';
import initRequestProxy, { hasSystemProxyResolver } from './request-proxy.js';
import initPrivateRequestFilter from './private-request-filter.js';
import cacheBuster from './middleware/cacheBuster.js';
import corsProxyMiddleware from './middleware/corsProxy.js';
import hostWhitelistMiddleware from './middleware/hostWhitelist.js';
import userCssMiddleware from './middleware/userCss.js';
import { createIdempotencyMiddleware } from './middleware/idempotency.js';
import { storageErrorHandler } from './middleware/storage-errors.js';
import {
    getVersion,
    color,
    removeColorFormatting,
    getSeparator,
    safeReadFileSync,
    setupLogLevel,
    setWindowTitle,
    getConfigValue,
    ensureDirectory,
    resolveExtensionFile,
} from './util.js';
import { createSystemUpdateRouter, runStartupUpdateCheck } from './endpoints/system-update.js';
import { installLogCapture } from './log-capture.js';
import { getBufferForHandle as getInspectorBufferForHandle } from './request-inspector.js';
import {
    UPLOADS_DIRECTORY,
    SERVER_PLUGINS_DIRECTORY,
    setGlobalExtensionsDirectory,
    setServerPluginsDirectory,
    setBackupsDirectory,
} from './constants.js';

// Routers
import { createLanMigrationTransferRouter, router as usersPublicRouter } from './endpoints/users-public.js';
import { createSyncProtocolRouter, router as syncRouter } from './endpoints/sync.js';
import { configureManagedLanListener, createManagedProtocolApp, managedLanListener } from './lan-listener.js';
import { syncWriteGateMiddleware } from './sync/in-progress-gate.js';
import { listOwners, startSyncService } from './sync/sync-service.js';
import { readRegistry } from './sync/state.js';
import { isPrivateSyncPermitted } from './sync/net-guard.js';
import { router as storageHealthRouter } from './endpoints/storage-health.js';
import { createRendererCaptureRouter } from './endpoints/renderer-capture.js';
import { init as statsInit, onExit as statsOnExit } from './stats/service.js';
import { checkForNewContent } from './content-seeding/index.js';
import { flushSettingsBackups, initSettingsBackups as settingsInit } from './settings/service.js';
import { ServerStartup, setupPrivateEndpoints } from './server-startup.js';
import { installHostWakeupListener } from './listener-recovery.js';
import { verifyWsTicket } from './ws-ticket-router.js';
import { createDeliveryServer } from './ws-delivery.js';
import { diskCache } from './characters/cache.js';
import { migrateFlatSecrets } from './secrets/manager.js';
import { migrateGroupChatsMetadataFormat } from './groups/migration.js';
import { migrateLegacyThemesForAllUsers } from './themes/theme-migration.js';
import { initializeAllUserMetadata } from './endpoints/image-metadata.js';
import { applyPendingSafeMode } from './safe-mode.js';
import { startTrashCleanupScheduler, sweepExpiredTrashEntries } from './trash/service.js';

let stopTrashCleanupScheduler = null;

// Unrestrict console logs display limit
util.inspect.defaultOptions.maxArrayLength = null;
util.inspect.defaultOptions.maxStringLength = null;
util.inspect.defaultOptions.depth = 4;
installLogCapture();

/** @type {import('./command-line.js').CommandLineArguments} */
const cliArgs = globalThis.COMMAND_LINE_ARGS;

setGlobalExtensionsDirectory(cliArgs.globalExtensionsPath);
setServerPluginsDirectory(cliArgs.serverPluginsPath);
setBackupsDirectory(cliArgs.backupsPath);

if (!cliArgs.enableIPv6 && !cliArgs.enableIPv4) {
    console.error('error: You can\'t disable all internet protocols: at least IPv6 or IPv4 must be enabled.');
    process.exit(1);
}

// Set keep-alive preference for all HTTP/HTTPS requests.
http.globalAgent = new http.Agent({ keepAlive: cliArgs.enableKeepAlive });
https.globalAgent = new https.Agent({ keepAlive: cliArgs.enableKeepAlive });

const app = express();
// Root for Luker-shipped scaffolding (e.g. bundled skills under
// default/skills/global/). Endpoints that consume bundled content read it
// via req.app.get('lukerDefaultRoot') so tests can override per-request.
app.set('lukerDefaultRoot', path.join(serverDirectory, 'default'));
app.use(helmet({
    contentSecurityPolicy: false,
}));
// Allow JS Self-Profiling API in supported browsers.
// We send both legacy and mode-based directives for broader Chromium compatibility.
app.use((_, res, next) => {
    res.setHeader('Document-Policy', 'js-profiling, js-profiling-mode=lazy');
    next();
});
app.use(compression({
    filter: (req, res) => {
        const contentType = String(res.getHeader('Content-Type') || '');
        if (contentType.includes('text/event-stream') || contentType.includes('application/x-ndjson')) {
            return false;
        }
        return compression.filter(req, res);
    },
}));
app.use(responseTime());

// In-flight request tracker — when the process exits unexpectedly (signal,
// uncaught exception escaping a handler, native abort, stray process.exit),
// the exit hook below dumps whatever requests were still running so we know
// which endpoint took the server down.
const inFlightRequests = new Map();
let inFlightSeq = 0;
app.use((req, res, next) => {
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
});

const corsEnabled = getConfigValue('cors.enabled', true, 'boolean');
if (corsEnabled) {
    const corsOrigin = getConfigValue('cors.origin', 'null');
    const corsMethods = getConfigValue('cors.methods', ['OPTIONS']);
    const corsAllowedHeaders = getConfigValue('cors.allowedHeaders', []);
    const corsExposedHeaders = getConfigValue('cors.exposedHeaders', []);
    const corsCredentials = getConfigValue('cors.credentials', false, 'boolean');
    const corsMaxAge = getConfigValue('cors.maxAge', null, 'number');

    /** @type {cors.CorsOptions} */
    const corsOptions = {
        origin: corsOrigin,
        methods: corsMethods,
        credentials: corsCredentials,
    };
    if (Array.isArray(corsAllowedHeaders) && corsAllowedHeaders.length > 0) {
        corsOptions.allowedHeaders = corsAllowedHeaders;
    }
    if (Array.isArray(corsExposedHeaders) && corsExposedHeaders.length > 0) {
        corsOptions.exposedHeaders = corsExposedHeaders;
    }
    if (corsMaxAge !== null && Number.isInteger(corsMaxAge)) {
        corsOptions.maxAge = corsMaxAge;
    }
    app.use(cors(corsOptions));
}

if (cliArgs.listen && cliArgs.basicAuthMode) {
    app.use(basicAuthMiddleware);
}

if (cliArgs.whitelistMode) {
    const whitelistMiddleware = await getWhitelistMiddleware();
    app.use(whitelistMiddleware);
}

app.use(hostWhitelistMiddleware);

if (cliArgs.listen) {
    app.use(accessLoggerMiddleware());
}

const cookieSecret = getCookieSecret(globalThis.DATA_ROOT);
app.use(cookieSession({
    name: getCookieSessionName(cookieSecret),
    sameSite: 'lax',
    httpOnly: true,
    maxAge: getSessionCookieAge(),
    secret: cookieSecret,
}));

app.use(setUserDataMiddleware);

// CSRF Protection //
if (!cliArgs.disableCsrf) {
    const csrfSyncProtection = csrfSync({
        getTokenFromState: (req) => {
            if (!req.session) {
                console.error('(CSRF error) getTokenFromState: Session object not initialized');
                return;
            }
            return req.session.csrfToken;
        },
        getTokenFromRequest: (req) => {
            return req.headers['x-csrf-token']?.toString();
        },
        storeTokenInState: (req, token) => {
            if (!req.session) {
                console.error('(CSRF error) storeTokenInState: Session object not initialized');
                return;
            }
            req.session.csrfToken = token;
        },
        skipCsrfProtection: (req) => {
            // CORS proxy passthroughs were the original carve-out.
            if (cliArgs.enableCorsProxy && /^\/proxy\//.test(req.path)) return true;
            // LAN sync `/session/*` is the cross-peer protocol: those
            // routes either authenticate via bearer token (`requireSyncToken`)
            // or via the user's basic-auth credentials forwarded by the
            // initiating peer (`/session/offer`). CSRF protection assumes
            // browser-driven cross-site attacks, which doesn't apply when
            // every legitimate caller is another Luker server's fetch()
            // (with no shared cookie jar). Without this carve-out, a server-
            // side `/pair/accept` call to the peer's `/session/offer` is
            // rejected with "Invalid CSRF token" — the peer has no way to
            // know the initiator's session-bound token.
            //
            // Limited to `/api/sync/v1/session/*` deliberately: the admin
            // routes (`/backends`, `/pair/start`, `/pair/accept`, etc.) are
            // browser-driven from the user's own page and remain CSRF-
            // gated.
            if (/^\/api\/sync\/v1\/session\//.test(req.path)) return true;
            return false;
        },
        size: 32,
    });

    app.get('/csrf-token', (req, res) => {
        res.json({
            'token': csrfSyncProtection.generateToken(req),
        });
    });

    // Customize the error message
    csrfSyncProtection.invalidCsrfTokenError.message = color.red('Invalid CSRF token. Please refresh the page and try again.');
    csrfSyncProtection.invalidCsrfTokenError.stack = undefined;

    app.use(csrfSyncProtection.csrfSynchronisedProtection);
} else {
    console.warn('\nCSRF protection is disabled. This will make your server vulnerable to CSRF attacks.\n');
    app.get('/csrf-token', (req, res) => {
        res.json({
            'token': 'disabled',
        });
    });
}

// Static files
// Host index page
const webpackMiddleware = getWebpackServeMiddleware();
app.get('/', cacheBuster.middleware, (request, response) => {
    if (shouldRedirectToLogin(request)) {
        const query = request.url.split('?')[1];
        const redirectUrl = query ? `/login?${query}` : '/login';
        return response.redirect(redirectUrl);
    }

    return webpackMiddleware.renderIndexHtml(request, response);
});

// Callback endpoint for OAuth PKCE flows (e.g. OpenRouter)
app.get('/callback/:source?', (request, response) => {
    const source = request.params.source;
    const query = request.url.split('?')[1];
    const searchParams = new URLSearchParams();
    source && searchParams.set('source', source);
    query && searchParams.set('query', query);
    const path = `/?${searchParams.toString()}`;
    return response.redirect(307, path);
});

// Host login page
app.get('/login', loginPageMiddleware);

// Host frontend assets
app.use(webpackMiddleware);
app.use(userCssMiddleware);
const publicRoot = path.resolve(serverDirectory, 'public');
const publicGlobalExtensionsRoot = path.resolve(publicRoot, 'scripts/extensions/third-party');
const publicGlobalExtensionsPrefix = publicGlobalExtensionsRoot + path.sep;
app.use((request, response, next) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return next();
    }
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(request.path);
    } catch {
        return response.sendStatus(400);
    }
    if (decodedPath.includes('\0')) {
        return response.sendStatus(400);
    }
    const candidate = path.resolve(publicRoot, '.' + path.posix.normalize('/' + decodedPath.replace(/\\/g, '/')));
    const matchesGlobalExtensions = process.platform === 'linux'
        ? (candidate === publicGlobalExtensionsRoot || candidate.startsWith(publicGlobalExtensionsPrefix))
        : (candidate.toLowerCase() === publicGlobalExtensionsRoot.toLowerCase()
            || candidate.toLowerCase().startsWith(publicGlobalExtensionsPrefix.toLowerCase()));
    if (!matchesGlobalExtensions) {
        return next();
    }
    const subPath = candidate.slice(publicGlobalExtensionsPrefix.length);
    if (!subPath) {
        return next();
    }
    const result = resolveExtensionFile(publicGlobalExtensionsRoot, subPath);
    if (result.status === 'ok') {
        return response.sendFile(result.path);
    }
    if (result.status === 'forbidden') {
        return response.sendStatus(403);
    }
    return next();
});
app.use(express.static(publicRoot, {}));

// Tokenizer libs and data — let the browser run tokenization directly instead
// of going through /api/tokenizers/* for every count. Read-only static assets.
app.use('/lib/tokenizers/web-tokenizers', express.static(
    path.join(serverDirectory, 'node_modules/@agnai/web-tokenizers/lib'),
    { maxAge: '7d', immutable: true },
));
app.use('/lib/tokenizers/tiktoken/lite', express.static(
    path.join(serverDirectory, 'node_modules/tiktoken/lite'),
    { maxAge: '7d', immutable: true },
));
app.use('/lib/tokenizers/tiktoken/encoders', express.static(
    path.join(serverDirectory, 'node_modules/tiktoken/encoders'),
    { maxAge: '7d', immutable: true },
));
app.use('/tokenizers', express.static(
    path.join(serverDirectory, 'src/tokenizers'),
    { maxAge: '7d', immutable: true },
));

// @agnai/sentencepiece-js ships pure CommonJS (`var fs = require('fs')` and
// `exports.SentencePieceProcessor = ...`), which browsers can't load natively.
// Wrap the raw dist in an ESM module with local `require`/`exports`/`module`/
// `__filename`/`__dirname` shims. The NODE-only branches inside Emscripten's
// init never execute in browser, so the fs stub never gets called.
let __sentencepieceBundle = null;
function getSentencepieceBundle() {
    if (__sentencepieceBundle) return __sentencepieceBundle;
    const src = fs.readFileSync(
        path.join(serverDirectory, 'node_modules/@agnai/sentencepiece-js/dist/index.js'),
        'utf8',
    );
    const wrapped = [
        '// Auto-synthesized ESM wrapper around @agnai/sentencepiece-js CommonJS dist.',
        '// __spFileCache lets the adapter pre-stash model bytes by URL, so the inner',
        '// `.load(url)` -> `fs__namespace.readFileSync(url)` sync call resolves to a',
        '// real buffer instead of throwing.',
        'const __spFileCache = new Map();',
        'const __fsShim = {',
        '    readFileSync(url) {',
        '        const buf = __spFileCache.get(url);',
        '        if (!buf) throw new Error("sentencepiece-js fs shim: no cached buffer for " + url + " — adapter must prefetch via __spFileCache.set() before sp.load()");',
        '        return buf;',
        '    },',
        '};',
        'const exports = {};',
        'const module = { exports };',
        'const __filename = "";',
        'const __dirname = "";',
        'const require = (id) => {',
        '    if (id === "fs") return __fsShim;',
        // Emscripten boilerplate at index.js:93 dereferences require("url").URL
        // when `typeof document === "undefined"` (module-worker scope). Without
        // this, sentencepiece init throws "require(...).URL is not a constructor"
        // inside the worker and every encode call silently rejects.
        '    if (id === "url") return { URL };',
        '    if (id === "path" || id === "module") return {};',
        '    throw new Error("sentencepiece-js bundle: unshimmed require(" + JSON.stringify(id) + ")");',
        '};',
        src,
        'const __SP_Processor = exports.SentencePieceProcessor;',
        'const __SP_cleanText = exports.cleanText;',
        'export { __SP_Processor as SentencePieceProcessor, __SP_cleanText as cleanText, __spFileCache };',
        'export default exports.default ?? exports;',
    ].join('\n');
    __sentencepieceBundle = wrapped;
    return __sentencepieceBundle;
}
app.get('/lib/tokenizers/sentencepiece-js-bundle.js', (_req, res) => {
    try {
        res.type('application/javascript')
            .set('Cache-Control', 'public, max-age=3600, must-revalidate')
            .send(getSentencepieceBundle());
    } catch (err) {
        console.error('Failed to synthesize sentencepiece-js bundle:', err);
        res.status(500).type('text/plain').send('// sentencepiece-js bundle synthesis failed: ' + err.message);
    }
});

// Public API
app.use('/api/users', usersPublicRouter);
// Public storage probe: mounted BEFORE requireLoginMiddleware so external
// monitors (k8s, load balancers, uptime checks) can poll without
// credentials. Returns engine kind + latency on success, 503 on ping failure.
app.use('/api/storage', storageHealthRouter);

configureManagedLanListener({
    getCliArgs: () => cliArgs,
    createProtocolApp: () => createManagedProtocolApp({
        syncProtocolRouter: createSyncProtocolRouter({ lanListener: managedLanListener }),
        migrationTransferRouter: createLanMigrationTransferRouter({
            onTransferStart: token => managedLanListener.markMigrationInFlight(token),
            onTransferEnd: token => { void managedLanListener.releaseMigrationHold(token); },
        }),
    }),
    listOwners,
    readRegistry,
    isPermitted: isPrivateSyncPermitted,
});

// LAN-sync protocol. Mounted alongside the public router so peer-to-peer
// session traffic (`/session/*`, bearer-token auth) is reachable without a
// logged-in browser cookie. `isBasicAuthExemptRequest` lets `/health` and
// the `/session/*` paths through basic auth; session routes check their
// own token and offers their pairing credential.
app.use('/api/sync/v1', syncRouter);

// Everything below this line requires authentication
app.use(requireLoginMiddleware);
// Replay/coalesce idempotent retries right after auth so completed writes still
// return cached responses even if the user subsequently hits quota limits,
// without buffering bodies or taking sync write-gate slots / firing dirty hooks.
app.use(createIdempotencyMiddleware());
app.use(enforceUserQuotaMiddleware);

// Body parsing runs AFTER every access control above (Basic Auth, IP
// whitelist, host validation, cookie session, CSRF, account login,
// storage quota) so an unauthorized request is
// rejected before a single body byte is buffered. Authenticated users
// legitimately post large payloads (character imports, chat exports,
// settings saves), so the generous limit applies only inside the trust
// boundary.
app.use(bodyParser.json({ limit: '500mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '500mb' }));

app.post('/api/ping', (request, response) => {
    if (request.query.extend && request.session) {
        request.session.touch = Date.now();
    }

    response.sendStatus(204);
});

// On-demand capture of the renderer behind the embedded webview. Mounted
// after requireLoginMiddleware so the admin predicate can read request.user.
app.use('/api/debug/capture', createRendererCaptureRouter({ isAdmin: isRequestAdmin }));

app.post('/api/debug/export', (request, response) => {
    const handle = String(request?.user?.profile?.handle || '');
    const isAdmin = isRequestAdmin(request);
    const client = (request.body && typeof request.body === 'object') ? request.body : {};

    const bundle = {
        exportedAt: new Date().toISOString(),
        scope: isAdmin ? 'admin' : 'user',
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

    if (isAdmin) {
        bundle.backendLogs = backendLogBuffer;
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
});

if (cliArgs.enableCorsProxy) {
    app.use('/proxy/:url(*)', corsProxyMiddleware);
} else {
    app.use('/proxy/:url(*)', async (_, res) => {
        const message = 'CORS proxy is disabled. Enable it in config.yaml or use the --corsProxy flag.';
        console.log(message);
        res.status(404).send(message);
    });
}

// File uploads — re-ensure destination per request so the upload doesn't
// ENOENT if the directory is removed after process start.
const uploadsPath = path.join(cliArgs.dataRoot, UPLOADS_DIRECTORY);
app.use(multer({
    storage: multer.diskStorage({
        destination: (_req, _file, cb) => {
            ensureDirectory(uploadsPath);
            cb(null, uploadsPath);
        },
    }),
    limits: { fieldSize: 500 * 1024 * 1024 },
}).single('avatar'));
app.use(multerMonkeyPatch);

// Sync write gate. Gated write requests hold a per-user reader slot; a sync
// snapshot or reconcile takes the writer side and new writes wait until it
// releases. Mounted after the sync router so /api/sync/v1/* is unaffected,
// after requireLoginMiddleware so request.user is populated, and after the
// multipart parser so an upload streams into the uploads directory before
// its request takes a slot. Every router that writes synced data is mounted
// below this line by setupPrivateEndpoints.
app.use(syncWriteGateMiddleware());

app.use('/', createSystemUpdateRouter());

setupPrivateEndpoints(app);

/**
 * Tasks that need to be run before the server starts listening.
 * @returns {Promise<void>}
 */
async function preSetupTasks() {
    const version = await getVersion();

    // Print formatted header
    console.log();
    console.log(`Luker ${version.lukerVersion}`);
    if (version.gitBranch && version.commitDate) {
        const date = new Date(version.commitDate);
        const localDate = date.toLocaleString('en-US', { timeZoneName: 'short' });
        console.log(`Running '${version.gitBranch}' (${version.gitRevision}) - ${localDate}`);
    }
    if (version.gitManageable) {
        runStartupUpdateCheck(version).catch((err) => {
            console.warn('Startup update check failed:', err?.message || err);
        });
    }
    console.log();
    if (!HAS_WASM) {
        console.log(color.yellow('Runtime: WebAssembly unavailable (JITless). HTTP uses node-fetch; local inference, AVIF/WebP images, and non-OpenAI exact tokenization are degraded.'));
    }

    const directories = await getUserDirectoriesList();

    // Schema migrations must complete before downstream readers run, because
    // diskCache.verify / initializeAllUserMetadata / settingsInit / statsInit
    // all consume whatever shape these migrations leave behind.
    await migrateGroupChatsMetadataFormat(directories);

    // Content seeding can add new characters/worlds; finish before the
    // metadata/cache stages scan those directories.
    await checkForNewContent(directories);
    await migrateLegacyThemesForAllUsers(directories);

    migrateFlatSecrets(directories);
    cleanUploads();
    migrateAccessLog();

    // IO-bound, mutually-independent: each touches disjoint state
    // (diskCache → character PNGs, settingsInit → settings backups,
    // statsInit → stats DB, initializeAllUserMetadata → avatar metadata).
    // Running serially on Android wastes hundreds of ms per user; the JS
    // event loop happily interleaves these fs reads.
    await Promise.all([
        diskCache.verify(directories),
        settingsInit(),
        statsInit(),
        initializeAllUserMetadata(directories),
    ]);

    // If the native launcher's boot watchdog left a sentinel (i.e. the
    // previous launch never produced a successful /api/ping), expand each
    // user's `disabledExtensions` to cover every third-party extension on
    // disk before any client connects. Re-enabling happens one-by-one from
    // the regular extensions UI.
    try {
        await applyPendingSafeMode(globalThis.DATA_ROOT);
    } catch (err) {
        console.warn('safe-mode: failed to apply pending sentinel', err?.message || err);
    }

    const cleanupPlugins = await loadPlugins(app, SERVER_PLUGINS_DIRECTORY);

    // Storage-layer typed errors (StorageReadOnlyError / ConflictError /
    // NotFoundError) thrown or forwarded by any of the routers above (both
    // built-in endpoints and server plugins) are mapped to clean HTTP
    // responses here. Must come AFTER both `setupPrivateEndpoints(app)` and
    // `loadPlugins(...)` and BEFORE `apply404Middleware` (which is registered
    // by `.then(apply404Middleware)` after `preSetupTasks`) so unhandled
    // errors don't fall through to a generic 500. Anything not recognized is
    // passed through to Express's default error handler.
    app.use(storageErrorHandler);

    const consoleTitle = process.title;

    let isExiting = false;
    const exitProcess = async () => {
        if (isExiting) return;
        isExiting = true;
        try {
            const outcomes = await Promise.allSettled((await getUserDirectoriesList()).map(directories => flushSettingsBackups(directories.root)));
            const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
            if (failures.length) throw new globalThis.AggregateError(failures, 'Settings backup shutdown failed');
        } catch (error) {
            console.error('Could not drain settings backups before shutdown:', error);
            process.exitCode = 1;
        }
        await statsOnExit();
        if (typeof cleanupPlugins === 'function') {
            try {
                await cleanupPlugins();
            } catch (error) {
                console.error('Failed to clean up server plugins before shutdown:', error);
            }
        }
        try {
            await managedLanListener.dispose();
        } catch (error) {
            console.error('Failed to stop managed LAN protocol listener before shutdown:', error);
        }
        if (typeof stopTrashCleanupScheduler === 'function') {
            stopTrashCleanupScheduler();
            stopTrashCleanupScheduler = null;
        }
        webpackMiddleware.dispose();
        diskCache.dispose();
        setWindowTitle(consoleTitle);
        process.exit();
    };

    // Set up event listeners for a graceful shutdown
    process.on('SIGINT', exitProcess);
    process.on('SIGTERM', exitProcess);
    process.on('uncaughtException', (err) => {
        console.error('Uncaught exception:', err);
        exitProcess();
    });
    // Express 4 does not forward async route handler rejections to
    // `next(err)`, so any unhandled rejection inside an `async` route would,
    // by Node defaults, transition to `uncaughtException` and tear the
    // process down. Log them and keep the server alive instead — a single
    // failing request should never take the whole server with it.
    process.on('unhandledRejection', (reason) => {
        console.error('Unhandled promise rejection:', reason);
    });
    // Make every process exit auditable: a silent crash with no stderr
    // output is otherwise indistinguishable from a clean shutdown. The
    // exit-hook writes straight to stderr.fd because the console wrapper
    // may already be torn down at that point, and it dumps any in-flight
    // requests so the offending endpoint is identifiable.
    process.on('beforeExit', (code) => {
        console.warn('Process beforeExit', { code, intentionalShutdown: isExiting });
    });
    process.on('exit', (code) => {
        try {
            const lines = [`Process exit code=${code} intentionalShutdown=${isExiting}`];
            if (inFlightRequests.size > 0) {
                lines.push(`  in-flight requests (${inFlightRequests.size}):`);
                for (const r of inFlightRequests.values()) {
                    lines.push(`    - ${r.method} ${r.path} (${Date.now() - r.startedAt}ms)`);
                }
            }
            process.stderr.write(lines.join('\n') + '\n');
        } catch { /* ignore */ }
    });

    // Add private request filter.
    const requestFilterOptions = {
        listen: cliArgs.listen,
        enabled: !!getConfigValue('privateAddressWhitelist.enabled', false, 'boolean'),
        privateAddressWhitelist: getConfigValue('privateAddressWhitelist.allowedRanges', ['127.0.0.0/8', '::1/128']),
        logBlocked: !!getConfigValue('privateAddressWhitelist.log.blockedRequests', true, 'boolean'),
        logAllowed: !!getConfigValue('privateAddressWhitelist.log.allowedRequests', false, 'boolean'),
        allowUnresolvedHosts: !!getConfigValue('privateAddressWhitelist.allowUnresolvedHosts', false, 'boolean'),
        enableKeepAlive: cliArgs.enableKeepAlive,
        requestProxyEnabled: Boolean(cliArgs.requestProxyEnabled || cliArgs.systemProxyUrl || hasSystemProxyResolver()),
    };
    initPrivateRequestFilter(requestFilterOptions);

    // Add request proxy.
    initRequestProxy({
        enabled: cliArgs.requestProxyEnabled,
        url: cliArgs.requestProxyUrl,
        bypass: cliArgs.requestProxyBypass,
        systemProxyUrl: cliArgs.systemProxyUrl,
        systemProxyBypass: cliArgs.systemProxyBypass,
        enableKeepAlive: cliArgs.enableKeepAlive,
        privateRequestFilterEnabled: requestFilterOptions.enabled,
    });

    // Wait for frontend libs to compile
    await webpackMiddleware.runWebpackCompiler({ pruneCache: true });
}

/**
 * Tasks that need to be run after the server starts listening.
 * @param {import('./server-startup.js').ServerStartupResult} result The result of the server startup
 * @param {ServerStartup} serverStartup The ServerStartup instance managing bound HTTP/HTTPS servers
 * @returns {Promise<void>}
 */
async function postSetupTasks(result, serverStartup) {
    startSyncService().catch(error => console.error('[sync] scheduler start failed', error));

    const recoverServerListeners = async () => {
        await serverStartup.ensureListening();
        await managedLanListener.ensureListening();
    };

    installHostWakeupListener({
        onResume: recoverServerListeners,
    });

    // Mount the WS delivery layer. Every /api/ws-delivery upgrade must
    // carry a single-use ticket via `Sec-WebSocket-Protocol:
    // luker-ws-ticket.<ticket>`. Tickets are minted on
    // `POST /api/ws-ticket` (see wsTicketRouter mount in server-startup.js)
    // which is gated by the full HTTP middleware stack — Basic Auth,
    // cookieSession, setUserData, requireLogin, CSRF — so the WS channel
    // is trusted the moment the upgrade completes.
    if (result.servers && result.servers.length > 0) {
        for (const server of result.servers) {
            createDeliveryServer({
                httpServer: server,
                verifyTicket: verifyWsTicket,
                onKernelSocketShutdown: recoverServerListeners,
            });
        }
    }

    const browserLaunchHostname = await cliArgs.getBrowserLaunchHostname(result);
    const browserLaunchUrl = cliArgs.getBrowserLaunchUrl(browserLaunchHostname);
    const browserLaunchApp = String(getConfigValue('browserLaunch.browser', 'default') ?? '');

    await maybeLaunchBrowser({
        enabled: cliArgs.browserLaunchEnabled,
        url: browserLaunchUrl,
        browser: browserLaunchApp,
    });

    if (cliArgs.heartbeatInterval > 0) {
        // Convert seconds to milliseconds for the timer
        const intervalMs = cliArgs.heartbeatInterval * 1000;
        const heartbeatPath = path.join(globalThis.DATA_ROOT, 'heartbeat.json');

        console.log(`Heartbeat enabled. Updating ${color.green(heartbeatPath)} every ${cliArgs.heartbeatInterval} seconds`);

        const writeHeartbeat = () => {
            try {
                fs.writeFileSync(heartbeatPath, JSON.stringify({ timestamp: Date.now() }));
            } catch (err) {
                console.error(`Failed to write heartbeat file at ${color.green(heartbeatPath)}:`, err.message);
            }
        };

        // Write immediately
        writeHeartbeat();

        // Loop using the converted milliseconds
        setInterval(writeHeartbeat, intervalMs).unref();
    }

    setWindowTitle('Luker WebServer');

    let logListen = 'Luker is listening on';

    if (result.useIPv6 && !result.v6Failed) {
        logListen += color.green(
            ' IPv6: ' + cliArgs.getIPv6ListenUrl().host,
        );
    }

    if (result.useIPv4 && !result.v4Failed) {
        logListen += color.green(
            ' IPv4: ' + cliArgs.getIPv4ListenUrl().host,
        );
    }

    const goToLog = `Go to: ${color.blue(browserLaunchUrl)} to open Luker`;
    const plainGoToLog = removeColorFormatting(goToLog);

    console.log(logListen);
    if (cliArgs.listen) {
        console.log();
        console.log('To limit connections to internal localhost only ([::1] or 127.0.0.1), change the setting in config.yaml to "listen: false".');
        console.log('Check the "access.log" file in the data directory to inspect incoming connections:', color.green(getAccessLogPath()));
    }
    console.log('\n' + getSeparator(plainGoToLog.length) + '\n');
    console.log(goToLog);
    console.log('\n' + getSeparator(plainGoToLog.length) + '\n');

    setupLogLevel();
    installLogCapture();
    serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { url: browserLaunchUrl });
}

/**
 * Registers a not-found error response if a not-found error page exists. Should only be called after all other middlewares have been registered.
 */
function apply404Middleware() {
    const notFoundWebpage = safeReadFileSync(path.join(globalThis.DATA_ROOT, '_errors', 'url-not-found.html')) ?? '';
    app.use((req, res) => {
        res.status(404).send(notFoundWebpage);
    });
}

/**
 * Sets the DNS resolution order based on the command line arguments.
 */
function setDnsResolutionOrder() {
    try {
        if (cliArgs.dnsPreferIPv6) {
            dns.setDefaultResultOrder('ipv6first');
            console.log('Preferring IPv6 for DNS resolution');
        } else {
            dns.setDefaultResultOrder('ipv4first');
            console.log('Preferring IPv4 for DNS resolution');
        }
    } catch (error) {
        console.warn('Failed to set DNS resolution order. Possibly unsupported in this Node version.');
    }
}

// User storage module needs to be initialized before starting the server
initUserStorage(globalThis.DATA_ROOT)
    .then(setDnsResolutionOrder)
    .then(ensurePublicDirectoriesExist)
    .then(migrateUserData)
    .then(migrateSystemPrompts)
    .then(migratePublicOverrides)
    .then(verifySecuritySettings)
    .then(() => initStorage({
        mode: getConfigValue('storage.mode', 'fs'),
        directoriesByHandle: getUserDirectories,
        mysql: getConfigValue('storage.mysql', null),
        postgres: getConfigValue('storage.postgres', null),
        acquireTimeoutMs: getConfigValue('storage.acquireTimeoutMs', 30000),
        retries: { transient: getConfigValue('storage.retries.transient', 3) },
    }))
    // Optional crash-on-boot: when storage.failFast=true, ping the engine
    // once and exit(1) on failure so the server doesn't accept traffic on a
    // broken storage stack. Default is false (lazy connect).
    .then(() => maybeFailFast(getStorageEngine(), getConfigValue('storage.failFast', false)))
    .then(async () => recoverTransientSessions(await getUserDirectoriesList()))
    .then(async () => {
        try {
            const counts = await sweepExpiredTrashEntries(globalThis.DATA_ROOT);
            if (counts.removed > 0) {
                console.info(`[trash] swept ${counts.removed}/${counts.scanned} expired trash entries`);
            }
        } catch (err) {
            console.warn('[trash] startup sweep failed (non-fatal):', err?.message || err);
        }
        stopTrashCleanupScheduler = startTrashCleanupScheduler(globalThis.DATA_ROOT);
    })
    // Cross-mode restore scratch sweep — best-effort, runs in the background
    // so a slow disk doesn't block server start. Removes _xrestore_<id>
    // dirs under <dataRoot>/_storage-migrations/ older than 24h (left over
    // when a previous cross-mode restore was SIGKILL'd mid-run).
    .then(() => {
        import('./storage/migration/gc-scratch.js')
            .then(({ gcScratch }) => gcScratch({
                dataRoot: globalThis.DATA_ROOT,
                maxAgeMs: 24 * 3600 * 1000,
            }))
            .then((counts) => {
                if (counts.scanned > 0) {
                    console.info(`[gc-scratch] swept ${counts.removed}/${counts.scanned} stale scratch dirs (kept ${counts.kept}, errors ${counts.errors})`);
                }
            })
            .catch((err) => {
                console.warn('[gc-scratch] sweep failed (non-fatal):', err?.message || err);
            });
    })
    .then(preSetupTasks)
    .then(apply404Middleware)
    .then(async () => {
        const serverStartup = new ServerStartup(app, cliArgs);
        const result = await serverStartup.start();
        return postSetupTasks(result, serverStartup);
    });
