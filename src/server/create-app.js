import path from 'node:path';

import cors from 'cors';
import { csrfSync } from 'csrf-sync';
import express from 'express';
import compression from 'compression';
import cookieSession from 'cookie-session';
import responseTime from 'response-time';
import helmet from 'helmet';
import bodyParser from 'body-parser';

import { serverDirectory } from '../server-directory.js';
import { getRequestBaseUrl } from '../express-common.js';
import {
    QuotaExceededError,
    buildOAuthServerMetadata,
    getCookieSecret,
    getCookieSessionName,
    requireLoginMiddleware,
    enforceUserQuotaMiddleware,
    enforcePostParseUserQuotaMiddleware,
    quotaErrorHandler,
    setUserDataMiddleware,
    shouldRedirectToLogin,
    getSessionCookieAge,
    loginPageMiddleware,
    isRequestAdmin,
} from '../users.js';
import getWebpackServeMiddleware from '../middleware/webpack-serve.js';
import basicAuthMiddleware from '../middleware/basicAuth.js';
import getWhitelistMiddleware from '../middleware/whitelist.js';
import accessLoggerMiddleware from '../middleware/accessLogWriter.js';
import { removeUploadWhenDone } from '../middleware/multerMonkeyPatch.js';
import { forwardRouteRejections, routeErrorMiddleware } from '../middleware/routeErrors.js';
import cacheBuster from '../middleware/cacheBuster.js';
import corsProxyMiddleware from '../middleware/corsProxy.js';
import hostWhitelistMiddleware from '../middleware/hostWhitelist.js';
import userCssMiddleware from '../middleware/userCss.js';
import { createIdempotencyMiddleware } from '../middleware/idempotency.js';
import { storageErrorHandler } from '../middleware/storage-errors.js';
import { color, safeReadFileSync, getConfigValue } from '../util.js';
import { createSystemUpdateRouter } from '../endpoints/system-update.js';
import { getBufferForHandle as getInspectorBufferForHandle } from '../request-inspector.js';
import { UPLOADS_DIRECTORY } from '../constants.js';
import { createLanMigrationTransferRouter, router as usersPublicRouter } from '../endpoints/users-public.js';
import { createSyncProtocolRouter, router as syncRouter } from '../endpoints/sync.js';
import { configureManagedLanListener, createManagedProtocolApp, createOfferFailureRateLimiter, managedLanListener } from '../lan-listener.js';
import { syncWriteGateMiddleware } from '../sync/in-progress-gate.js';
import { listOwners } from '../sync/sync-service.js';
import { readRegistry } from '../sync/state.js';
import { isPrivateSyncPermitted } from '../sync/net-guard.js';
import { router as storageHealthRouter } from '../endpoints/storage-health.js';
import { createRendererCaptureRouter } from '../endpoints/renderer-capture.js';
import { registerServerDiagnosticsProvider } from '../ai/default-service-registry.js';
import { createDebugExportHandler, createInFlightTracker } from './diagnostics.js';
import { shouldCompressResponse } from './compression-filter.js';
import { mountTokenizerAssets } from './tokenizer-assets.js';
import { mountKatexAssets } from './katex-assets.js';
import {
    createPreAuthPublicAssetsMiddleware,
    createProtectedPublicStaticMiddleware,
} from './public-assets.js';
import { setupPrivateEndpoints } from './private-endpoints.js';

/**
 * Builds the Express application with the full middleware pipeline without
 * binding sockets or mutating global process/console state.
 *
 * @param {object} [options]
 * @param {import('../command-line.js').CommandLineArguments} options.cliArgs
 * @param {string} [options.dataRoot]
 * @param {string} [options.publicRoot]
 * @param {boolean} [options.configureLanListener=true]
 * @param {boolean} [options.mountPrivateEndpoints=true]
 * @param {(app: import('express').Express) => void} [options.setupPrivateEndpointsImpl]
 * @param {ReturnType<typeof getWebpackServeMiddleware>} [options.webpackMiddleware]
 * @param {ReturnType<typeof createIdempotencyMiddleware>} [options.idempotencyMiddleware]
 * @param {ReturnType<typeof createInFlightTracker>} [options.inFlightTracker]
 * @returns {Promise<{ app: import('express').Express, webpackMiddleware: ReturnType<typeof getWebpackServeMiddleware>, idempotencyMiddleware: ReturnType<typeof createIdempotencyMiddleware>, inFlightRequests: Map<number, { id: number, method: string, path: string, startedAt: number }>, apply404Middleware: () => void, dispose: () => void }>}
 */
export async function createServerApp({
    cliArgs,
    dataRoot = cliArgs?.dataRoot ?? globalThis.DATA_ROOT,
    publicRoot = path.resolve(serverDirectory, 'public'),
    configureLanListener = true,
    mountPrivateEndpoints = true,
    setupPrivateEndpointsImpl = setupPrivateEndpoints,
    webpackMiddleware,
    idempotencyMiddleware,
    inFlightTracker,
} = {}) {
    const resolvedDataRoot = dataRoot;
    const resolvedPublicRoot = path.resolve(publicRoot);
    forwardRouteRejections();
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
        filter: shouldCompressResponse,
    }));
    app.use(responseTime());

    const resolvedInFlightTracker = inFlightTracker ?? createInFlightTracker();
    app.use(resolvedInFlightTracker.middleware);
    registerServerDiagnosticsProvider(() => {
        const now = Date.now();
        const requests = [];
        for (const r of resolvedInFlightTracker.inFlightRequests.values()) {
            requests.push({
                id: r.id,
                method: r.method,
                path: r.path,
                elapsedMs: Math.max(0, now - r.startedAt),
            });
        }
        return {
            inFlightCount: requests.length,
            inFlightRequests: requests,
        };
    });

    const corsEnabled = getConfigValue('cors.enabled', true, 'boolean');
    if (corsEnabled) {
        const corsOrigin = getConfigValue('cors.origin', []);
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

    if (cliArgs.basicAuthMode) {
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

    const cookieSecret = getCookieSecret(resolvedDataRoot);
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
                // Authenticated Luker Personal Access Tokens (`Authorization: Bearer lkr_...`)
                // are never auto-attached by browsers on cross-site requests and are validated
                // in `setUserDataMiddleware` before CSRF runs.
                if (req.authMethod === 'bearer') return true;
                // RFC 8628 public Device Authorization Grant endpoints (`/authorize` and `/token`)
                // are stateless with respect to browser cookies and never read `req.session` or
                // `req.user`; approval routes (`/pending`, `/approve`, `/deny`) stay CSRF-gated.
                if (/^\/api\/users\/device-auth\/(?:authorize|token)$/.test(req.path)) return true;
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
    const resolvedWebpackMiddleware = webpackMiddleware ?? getWebpackServeMiddleware();
    app.get('/', cacheBuster.middleware, (request, response) => {
        if (shouldRedirectToLogin(request)) {
            const query = request.url.split('?')[1];
            const redirectUrl = query ? `/login?${query}` : '/login';
            return response.redirect(redirectUrl);
        }

        return resolvedWebpackMiddleware.renderIndexHtml(request, response);
    });

    // Callback endpoint for OAuth PKCE flows
    app.get('/callback/:source?', (request, response) => {
        const source = request.params.source;
        const query = request.url.split('?')[1];
        const searchParams = new URLSearchParams();
        source && searchParams.set('source', source);
        query && searchParams.set('query', query);
        const targetPath = `/?${searchParams.toString()}`;
        return response.redirect(307, targetPath);
    });

    // RFC 8414 OAuth 2.0 Authorization Server Metadata for Device Authorization discovery
    app.get('/.well-known/oauth-authorization-server', (request, response) => {
        response.setHeader('Cache-Control', 'no-store');
        return response.json(buildOAuthServerMetadata(getRequestBaseUrl(request)));
    });

    // Standalone RFC 8628 Device Authorization approval page. Unauthenticated browsers
    // redirect to /login with a safe same-origin return path; authenticated users (and
    // single-user mode) receive the standalone confirmation UI directly.
    app.get('/device-auth', (request, response) => {
        if (shouldRedirectToLogin(request)) {
            const target = encodeURIComponent(request.originalUrl || '/device-auth');
            return response.redirect(`/login?redirect=${target}`);
        }
        response.setHeader('Cache-Control', 'no-store');
        return response.sendFile('device-auth.html', { root: resolvedPublicRoot });
    });

    // Host login page and only the minimal static assets it needs before auth.
    // Application bundles, built-in extensions, tokenizer assets, and the rest of
    // `public/` are mounted below `requireLoginMiddleware`.
    app.get('/login', loginPageMiddleware);
    app.use(userCssMiddleware);
    app.use(createPreAuthPublicAssetsMiddleware(resolvedPublicRoot));

    // Public API
    app.use('/api/users', usersPublicRouter);
    // Public storage probe: mounted BEFORE requireLoginMiddleware so external
    // monitors (k8s, load balancers, uptime checks) can poll without
    // credentials. Returns engine kind + latency on success, 503 on ping failure.
    app.use('/api/storage', storageHealthRouter);

    if (configureLanListener) {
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
    }

    // LAN-sync protocol. Mounted alongside the public router so peer-to-peer
    // session traffic (`/session/*`, bearer-token auth) is reachable without a
    // logged-in browser cookie. `isBasicAuthExemptRequest` lets `/health` and
    // the `/session/*` paths through basic auth; session routes check their
    // own token and offers their pairing credential.
    app.post('/api/sync/v1/session/offer', createOfferFailureRateLimiter());
    app.use('/api/sync/v1', syncRouter);

    // Everything below this line requires authentication
    app.use(requireLoginMiddleware);

    // Lightweight keep-alive endpoint mounted before static middleware, quota,
    // and the 500MB body parsers so compressed or oversized bodies posted to
    // /api/ping are never buffered or decompressed.
    app.post('/api/ping', (request, response) => {
        if (request.query.extend && request.session) {
            request.session.touch = Date.now();
        }

        response.sendStatus(204);
    });

    // Host authenticated frontend bundles, static assets (excluding third-party
    // extensions which are served exclusively through userDataRouter), and
    // browser tokenizer assets ahead of write-side middleware.
    app.use(resolvedWebpackMiddleware);
    app.use(createProtectedPublicStaticMiddleware(resolvedPublicRoot));
    mountTokenizerAssets(app);
    mountKatexAssets(app);

    // Replay/coalesce idempotent retries right after auth so completed writes still
    // return cached responses even if the user subsequently hits quota limits,
    // without buffering bodies or taking sync write-gate slots / firing dirty hooks.
    const resolvedIdempotencyMiddleware = idempotencyMiddleware ?? createIdempotencyMiddleware();
    app.use(resolvedIdempotencyMiddleware);
    app.use(enforceUserQuotaMiddleware);

    // Body parsing runs AFTER every access control above (Basic Auth, IP
    // whitelist, host validation, cookie session, CSRF, account login,
    // storage quota) so an unauthorized request is
    // rejected before a single body byte is buffered. Authenticated users
    // legitimately post large payloads (character imports, chat exports,
    // settings saves), so the generous limit applies only inside the trust
    // boundary. When a non-admin user has a finite remaining storage quota
    // smaller than the 500MB parser ceiling, cap the parser at their remaining
    // quota so chunked or gzip-inflated payloads abort immediately instead of
    // decompressing past quota.
    const bodyParserCeilingBytes = 500 * 1024 * 1024;
    const captureQuotaRawBodyBytes = (req, _res, buf) => {
        req._lukerRawBodyBytes = buf.length;
        const quota = req._lukerQuotaContext;
        if (quota && buf.length > quota.transportLimitBytes) {
            throw new QuotaExceededError(quota.usedBytes, quota.quotaBytes);
        }
    };
    const jsonBodyParser = bodyParser.json({ limit: '500mb', verify: captureQuotaRawBodyBytes });
    const urlencodedBodyParser = bodyParser.urlencoded({ extended: true, limit: '500mb', verify: captureQuotaRawBodyBytes });
    app.use((req, res, next) => {
        // `/api/ai/vfs/raw` handles arbitrary binary payloads (including raw JSON files) via `express.raw`.
        if (req.path === '/api/ai/vfs/raw') return next();
        const quota = req._lukerQuotaContext;
        if (quota && Number.isFinite(quota.transportLimitBytes) && quota.transportLimitBytes < bodyParserCeilingBytes) {
            req._lukerQuotaCappedBodyLimit = true;
            return bodyParser.json({ limit: quota.transportLimitBytes, verify: captureQuotaRawBodyBytes })(req, res, next);
        }
        return jsonBodyParser(req, res, next);
    });
    app.use((req, res, next) => {
        if (req.path === '/api/ai/vfs/raw') return next();
        const quota = req._lukerQuotaContext;
        if (quota && Number.isFinite(quota.transportLimitBytes) && quota.transportLimitBytes < bodyParserCeilingBytes) {
            req._lukerQuotaCappedBodyLimit = true;
            return bodyParser.urlencoded({ extended: true, limit: quota.transportLimitBytes, verify: captureQuotaRawBodyBytes })(req, res, next);
        }
        return urlencodedBodyParser(req, res, next);
    });
    app.use(quotaErrorHandler);
    app.use(enforcePostParseUserQuotaMiddleware);

    // On-demand capture of the renderer behind the embedded webview. Mounted
    // after requireLoginMiddleware so the admin predicate can read request.user.
    app.use('/api/debug/capture', createRendererCaptureRouter({ isAdmin: isRequestAdmin }));

    app.post('/api/debug/export', createDebugExportHandler({
        isAdmin: isRequestAdmin,
        getInspectorBufferForHandle,
        serverDirectory,
    }));

    if (cliArgs.enableCorsProxy) {
        app.use('/proxy/:url(*)', corsProxyMiddleware);
    } else {
        app.use('/proxy/:url(*)', async (_, res) => {
            const message = 'CORS proxy is disabled. Enable it in config.yaml or use the --corsProxy flag.';
            console.log(message);
            res.status(404).send(message);
        });
    }

    // Route-level upload middleware resolves the destination from `uploadsPath`;
    // keep `removeUploadWhenDone` mounted globally so any temporary upload file
    // attached by an upload route is always cleaned up when the response closes.
    const uploadsPath = path.join(resolvedDataRoot, UPLOADS_DIRECTORY);
    app.set('uploadsPath', uploadsPath);
    app.use(removeUploadWhenDone);

    // Sync write gate. Gated write requests hold a per-user reader slot; a sync
    // snapshot or reconcile takes the writer side and new writes wait until it
    // releases. Mounted after the sync router so /api/sync/v1/* is unaffected,
    // and after requireLoginMiddleware so request.user is populated. Every
    // router that writes synced data is mounted below this line by
    // setupPrivateEndpoints.
    app.use(syncWriteGateMiddleware());

    app.use('/', createSystemUpdateRouter());

    if (mountPrivateEndpoints) {
        setupPrivateEndpointsImpl(app);
    }

    // Mount storage error mapping inside createServerApp so direct factory
    // consumers and production lifecycle share the exact same error pipeline.
    app.use(storageErrorHandler);

    /**
     * Registers a not-found error response if a not-found error page exists, and the response for failed requests.
     * Should only be called after all other middlewares have been registered.
     */
    function apply404Middleware() {
        const stack = app?._router?.stack;
        if (Array.isArray(stack)) {
            const existingIndex = stack.findIndex(layer => layer?.handle === storageErrorHandler);
            if (existingIndex !== -1 && existingIndex !== stack.length - 1) {
                const [layer] = stack.splice(existingIndex, 1);
                stack.push(layer);
            }
        }
        const notFoundWebpage = safeReadFileSync(path.join(resolvedDataRoot, '_errors', 'url-not-found.html')) ?? '';
        app.use((req, res) => {
            res.status(404).send(notFoundWebpage);
        });
        app.use(routeErrorMiddleware);
    }

    /**
     * Tears down middleware timers and watchers so callers leave no open handles.
     */
    function dispose() {
        if (typeof resolvedIdempotencyMiddleware?.dispose === 'function') {
            resolvedIdempotencyMiddleware.dispose();
        }
        if (typeof resolvedWebpackMiddleware?.dispose === 'function') {
            resolvedWebpackMiddleware.dispose();
        }
    }

    return {
        app,
        webpackMiddleware: resolvedWebpackMiddleware,
        idempotencyMiddleware: resolvedIdempotencyMiddleware,
        inFlightRequests: resolvedInFlightTracker.inFlightRequests,
        apply404Middleware,
        dispose,
    };
}
