import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import archiver from 'archiver';
import express from 'express';
import request from 'supertest';

import { UPLOADS_DIRECTORY } from '../../src/constants.js';
import { diskCache } from '../../src/characters/cache.js';
import { flushChatBackups } from '../../src/chats/backups.js';
import { managedLanListener } from '../../src/lan-listener.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';
import { StorageReadOnlyError } from '../../src/storage/errors.js';
import { initStorage } from '../../src/storage/index.js';
import { ensurePublicDirectoriesExist, getUserDirectories, initUserStorage } from '../../src/users.js';
import { getConfigFilePath, setConfigFilePath } from '../../src/util/config.js';
import { createServerApp } from '../../src/server/create-app.js';
import { createLazyRouter } from '../../src/server/lazy-router.js';
import {
    isDirectLoopbackRequest,
    isLoopbackAddress,
    shouldCompressResponse,
} from '../../src/server/compression-filter.js';
import { clearCapturedLogs, getCapturedLogsForExport } from '../../src/log-capture.js';
import {
    configureDiagnosticReports,
    installConsoleCapture,
} from '../../src/server/diagnostics.js';
import { createServerLifecycle } from '../../src/server/lifecycle.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'default/config.yaml');

function makeMinimalCliArgs(dataRoot) {
    return {
        dataRoot,
        listen: false,
        basicAuthMode: false,
        whitelistMode: false,
        disableCsrf: true,
        enableCorsProxy: false,
        dnsPreferIPv6: false,
        enableKeepAlive: false,
        requestProxyEnabled: false,
        requestProxyUrl: '',
        requestProxyBypass: [],
        systemProxyUrl: '',
        systemProxyBypass: [],
        browserLaunchEnabled: false,
        heartbeatInterval: 0,
        getBrowserLaunchHostname: async () => '127.0.0.1',
        getBrowserLaunchUrl: (host) => new URL(`http://${host}:8000/`),
        getIPv4ListenUrl: () => new URL('http://127.0.0.1:8000/'),
        getIPv6ListenUrl: () => new URL('http://[::1]:8000/'),
    };
}

describe('server app factory and lifecycle', () => {
    let tempDataRoot;
    let prevDataRoot;
    let prevGlobalCliArgs;

    beforeAll(async () => {
        if (!getConfigFilePath()) {
            setConfigFilePath(DEFAULT_CONFIG_PATH);
        }
        prevDataRoot = globalThis.DATA_ROOT;
        prevGlobalCliArgs = globalThis.COMMAND_LINE_ARGS;
        tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-server-factory-'));
        globalThis.DATA_ROOT = tempDataRoot;
        globalThis.COMMAND_LINE_ARGS = makeMinimalCliArgs(tempDataRoot);
        await initUserStorage(tempDataRoot);
    });

    afterAll(() => {
        diskCache.dispose();
        globalThis.DATA_ROOT = prevDataRoot;
        globalThis.COMMAND_LINE_ARGS = prevGlobalCliArgs;
        fs.rmSync(tempDataRoot, { recursive: true, force: true });
    });

    test('createServerApp builds Express pipeline without mutating console or managedLanListener and enforces middleware order', async () => {
        const origLog = console.log;
        const origWarn = console.warn;
        const origError = console.error;

        const factory = await createServerApp({
            cliArgs: makeMinimalCliArgs(tempDataRoot),
            dataRoot: tempDataRoot,
            configureLanListener: false,
            mountPrivateEndpoints: false,
        });

        try {
            expect(console.log).toBe(origLog);
            expect(console.warn).toBe(origWarn);
            expect(console.error).toBe(origError);

            const holdCheck = await managedLanListener.selectPairingHoldAddress({ peerId: 'unused' });
            expect(holdCheck).toMatchObject({
                ok: false,
                code: 'HOLD_NOT_FOUND',
                error: 'Managed LAN listener is not configured',
            });

            const bundleRes = await request(factory.app)
                .get('/lib/tokenizers/sentencepiece-js-bundle.js')
                .expect(200);
            expect(bundleRes.headers['content-type']).toMatch(/javascript/);
            expect(bundleRes.text).toContain('SentencePieceProcessor');

            await request(factory.app)
                .post('/api/ping?extend=1')
                .expect(204);

            const debugRes = await request(factory.app)
                .post('/api/debug/export')
                .send({ frontendLogs: [{ level: 'info', message: 'hello' }] })
                .expect(200);
            expect(debugRes.headers['content-type']).toMatch(/application\/json/);
            expect(debugRes.headers['content-disposition']).toMatch(/luker-debug-/);
            const bundle = JSON.parse(debugRes.text);
            expect(bundle.scope).toBe('admin');
            expect(bundle.backendLogs).toBeDefined();
            expect(bundle.runtime).toBeDefined();
            expect(bundle.runtime.nativeCore).toEqual(expect.objectContaining({
                status: expect.any(String),
                target: expect.any(String),
            }));
            expect(factory.inFlightRequests.size).toBe(0);
        } finally {
            factory.dispose();
        }
    });

    test('configureDiagnosticReports creates diagnostic-reports directory under dataRoot', () => {
        const prevDir = process.report.directory;
        const prevFatal = process.report.reportOnFatalError;
        const prevUncaught = process.report.reportOnUncaughtException;
        const prevSignal = process.report.reportOnSignal;
        const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-diag-'));
        try {
            configureDiagnosticReports(reportRoot);
            const expectedDir = path.join(reportRoot, 'diagnostic-reports');
            expect(fs.existsSync(expectedDir)).toBe(true);
            expect(process.report.directory).toBe(expectedDir);
            expect(process.report.reportOnFatalError).toBe(true);
            expect(process.report.reportOnUncaughtException).toBe(true);
            expect(process.report.reportOnSignal).toBe(true);
        } finally {
            process.report.directory = prevDir;
            process.report.reportOnFatalError = prevFatal;
            process.report.reportOnUncaughtException = prevUncaught;
            process.report.reportOnSignal = prevSignal;
            fs.rmSync(reportRoot, { recursive: true, force: true });
        }
    });

    test('installConsoleCapture is idempotent, does not double-prefix output, and captures once into unified log buffer', () => {
        const origLog = console.log;
        const origWarn = console.warn;
        const origError = console.error;
        const rawCalls = [];
        console.log = (...args) => { rawCalls.push(args); };
        console.warn = () => {};
        console.error = () => {};
        const sentinel = `capture-idempotency-${Date.now()}`;
        const burstPrefix = `burst-retention-${Date.now()}-`;

        try {
            clearCapturedLogs();
            installConsoleCapture();
            installConsoleCapture();
            console.log(sentinel);

            expect(rawCalls).toHaveLength(1);
            expect(rawCalls[0]).toHaveLength(2);
            expect(rawCalls[0][0]).toMatch(/^\[\d{4}-\d{2}-\d{2}T.*Z\]$/);
            expect(rawCalls[0][1]).toBe(sentinel);

            const afterSentinel = getCapturedLogsForExport();
            const matching = afterSentinel.filter(entry => entry.message.includes(sentinel));
            expect(matching).toHaveLength(1);
            expect(matching[0]).toMatchObject({
                level: 'log',
                message: sentinel,
            });
            expect(matching[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

            for (let i = 0; i < 600; i++) {
                console.log(`${burstPrefix}${i}`);
            }
            const burstEntries = getCapturedLogsForExport().filter(entry => entry.message.startsWith(burstPrefix));
            expect(burstEntries).toHaveLength(600);
            expect(burstEntries[0].message).toBe(`${burstPrefix}0`);
            expect(burstEntries[599].message).toBe(`${burstPrefix}599`);
        } finally {
            clearCapturedLogs();
            console.log = origLog;
            console.warn = origWarn;
            console.error = origError;
        }
    });

    test('createServerLifecycle orders loadPlugins, storageErrorHandler, and apply404Middleware and isolates cleanupPlugins errors', async () => {
        const order = [];
        const errors = [];
        const infos = [];
        const warnings = [];
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation((...args) => errors.push(args));
        const consoleInfoSpy = jest.spyOn(console, 'info').mockImplementation((...args) => infos.push(args));
        const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation((...args) => warnings.push(args));

        const cliArgs = makeMinimalCliArgs(tempDataRoot);
        const factory = await createServerApp({
            cliArgs,
            dataRoot: tempDataRoot,
            configureLanListener: false,
            mountPrivateEndpoints: false,
        });

        const fakeProcess = {
            title: 'luker-test-title',
            exitCode: 0,
            on: jest.fn(),
            stderr: { write: jest.fn() },
        };
        const stopScheduler = jest.fn(() => order.push('stopTrashCleanupScheduler'));
        const stopRestoreSweeper = jest.fn();
        const startRestoreSweeper = jest.fn(() => stopRestoreSweeper);
        const lanDispose = jest.fn(async () => order.push('managedLanListener.dispose'));
        const webpackDispose = jest.fn(() => order.push('webpackMiddleware.dispose'));
        const diskCacheDispose = jest.fn(() => order.push('diskCache.dispose'));
        const exitSpy = jest.fn(() => order.push('exit'));
        const setTitleSpy = jest.fn(() => order.push('setWindowTitle'));

        const globalExtensionsDir = path.join(tempDataRoot, 'global-extensions');
        const parkedName = '.luker-staging-replaced-0123456789abcdef';
        const staleName = '.luker-staging-extension-old';
        fs.mkdirSync(path.join(globalExtensionsDir, parkedName), { recursive: true });
        fs.writeFileSync(path.join(globalExtensionsDir, parkedName, 'manifest.json'), '{"version":"1.0.0"}');
        fs.writeFileSync(
            path.join(globalExtensionsDir, '.luker-staging-swap-0123456789abcdef.json'),
            JSON.stringify({ target: 'recovered-ext', parked: parkedName }),
        );
        fs.mkdirSync(path.join(globalExtensionsDir, staleName), { recursive: true });
        const pastSeconds = (performance.timeOrigin - 60_000) / 1000;
        fs.utimesSync(path.join(globalExtensionsDir, staleName), pastSeconds, pastSeconds);
        let globalEntriesBeforeMigrations = null;

        const deps = {
            initUserStorage: async () => { order.push('initUserStorage'); },
            setDnsResolutionOrder: () => { order.push('setDnsResolutionOrder'); },
            ensurePublicDirectoriesExist: async () => { order.push('ensurePublicDirectoriesExist'); },
            globalExtensionsDirectory: globalExtensionsDir,
            migrateUserData: async () => {
                order.push('migrateUserData');
                globalEntriesBeforeMigrations = fs.readdirSync(globalExtensionsDir).sort();
            },
            migrateSystemPrompts: async () => { order.push('migrateSystemPrompts'); },
            migratePublicOverrides: async () => { order.push('migratePublicOverrides'); },
            verifySecuritySettings: async () => { order.push('verifySecuritySettings'); },
            initStorage: async () => { order.push('initStorage'); },
            getStorageEngine: () => ({}),
            getUserDirectories: () => ({ root: tempDataRoot }),
            getUserDirectoriesList: async () => [{ root: tempDataRoot }],
            maybeFailFast: async () => { order.push('maybeFailFast'); },
            recoverTransientSessions: async () => { order.push('recoverTransientSessions'); },
            sweepExpiredTrashEntries: async () => {
                order.push('sweepExpiredTrashEntries');
                return { scanned: 0, removed: 0 };
            },
            startTrashCleanupScheduler: () => {
                order.push('startTrashCleanupScheduler');
                return stopScheduler;
            },
            startRestoreUploadSessionSweeper: startRestoreSweeper,
            gcScratch: async () => ({ scanned: 0, removed: 0, kept: 0, errors: 0 }),
            getVersion: async () => ({ lukerVersion: '0.0.0-test', gitManageable: false }),
            runStartupUpdateCheck: async () => {},
            migrateGroupChatsMetadataFormat: async () => {},
            checkForNewContent: async () => {},
            migrateLegacyThemesForAllUsers: async () => {},
            migrateFlatSecrets: () => {},
            cleanUploads: () => {},
            migrateAccessLog: () => {},
            diskCache: { verify: async () => {}, dispose: diskCacheDispose },
            settingsInit: async () => {},
            flushSettingsBackups: async () => { order.push('flushSettingsBackups'); },
            statsInit: async () => {},
            statsOnExit: async () => { order.push('statsOnExit'); },
            initializeAllUserMetadata: async () => {},
            applyPendingSafeMode: async () => {},
            loadPlugins: async (app) => {
                order.push('loadPlugins');
                app.get('/api/plugins/test/readonly', (_req, _res, next) => next(new StorageReadOnlyError()));
                return async () => {
                    order.push('cleanupPlugins');
                    throw new Error('plugin cleanup boom');
                };
            },
            managedLanListener: { dispose: lanDispose, ensureListening: async () => {} },
            initPrivateRequestFilter: () => {},
            initRequestProxy: () => {},
            hasSystemProxyResolver: () => false,
            getConfigValue: (_key, fallback) => fallback,
            setWindowTitle: setTitleSpy,
            ServerStartup: class FakeServerStartup {
                async start() {
                    order.push('ServerStartup.start');
                    return { useIPv4: true, useIPv6: false, v4Failed: false, v6Failed: false, servers: [] };
                }
                async ensureListening() {}
            },
            startSyncService: async () => {},
            installHostWakeupListener: () => {},
            createDeliveryServer: () => {},
            verifyWsTicket: () => false,
            maybeLaunchBrowser: async () => {},
            getAccessLogPath: () => path.join(tempDataRoot, 'access.log'),
            setupLogLevel: () => {},
            installLogCapture: () => {},
            serverEvents: { emit: jest.fn() },
            processRef: fakeProcess,
            exit: exitSpy,
        };

        try {
            const wrappedApply404 = () => {
                order.push('apply404Middleware');
                factory.apply404Middleware();
            };

            const lifecycle = createServerLifecycle({
                app: factory.app,
                cliArgs,
                dataRoot: tempDataRoot,
                webpackMiddleware: {
                    runWebpackCompiler: async () => { order.push('runWebpackCompiler'); },
                    dispose: webpackDispose,
                },
                inFlightRequests: factory.inFlightRequests,
                apply404Middleware: wrappedApply404,
                deps,
            });

            await lifecycle.startServer();

            const loadIdx = order.indexOf('loadPlugins');
            const apply404Idx = order.indexOf('apply404Middleware');
            const startIdx = order.indexOf('ServerStartup.start');
            expect(loadIdx).toBeGreaterThan(-1);
            expect(apply404Idx).toBeGreaterThan(loadIdx);
            expect(startIdx).toBeGreaterThan(apply404Idx);
            expect(globalEntriesBeforeMigrations).toEqual(['recovered-ext']);
            expect(fs.readFileSync(path.join(globalExtensionsDir, 'recovered-ext', 'manifest.json'), 'utf8')).toBe('{"version":"1.0.0"}');

            const readOnlyGlobalDir = path.join(tempDataRoot, 'global-extensions-ro');
            fs.mkdirSync(path.join(readOnlyGlobalDir, staleName), { recursive: true });
            fs.utimesSync(path.join(readOnlyGlobalDir, staleName), pastSeconds, pastSeconds);
            const readOnlyLifecycle = createServerLifecycle({
                app: express(),
                cliArgs,
                dataRoot: tempDataRoot,
                webpackMiddleware: {
                    runWebpackCompiler: async () => {},
                    dispose: () => {},
                },
                inFlightRequests: new Map(),
                apply404Middleware: () => {},
                deps: {
                    ...deps,
                    globalExtensionsDirectory: readOnlyGlobalDir,
                    isReadOnly: () => true,
                    migrateUserData: async () => {},
                    startTrashCleanupScheduler: () => () => {},
                    startRestoreUploadSessionSweeper: () => () => {},
                    loadPlugins: async () => async () => {},
                },
            });
            await readOnlyLifecycle.startServer();
            expect(fs.readdirSync(readOnlyGlobalDir)).toEqual([staleName]);

            const roRes = await request(factory.app)
                .get('/api/plugins/test/readonly')
                .expect(503);
            expect(roRes.body.error).toBe('storage_read_only');

            await request(factory.app)
                .get('/api/does-not-exist')
                .expect(404);

            await lifecycle.exitProcess();

            expect(errors.some(args => String(args[0]).includes('Failed to clean up server plugins before shutdown:'))).toBe(true);
            expect(order.indexOf('cleanupPlugins')).toBeGreaterThan(-1);
            expect(
                [...infos, ...warnings].some(args => args.some(arg => String(arg).includes('[Native Core]'))),
            ).toBe(true);
            expect(lanDispose).toHaveBeenCalledTimes(1);
            expect(stopScheduler).toHaveBeenCalledTimes(1);
            expect(startRestoreSweeper).toHaveBeenCalledWith(path.join(tempDataRoot, UPLOADS_DIRECTORY));
            expect(stopRestoreSweeper).toHaveBeenCalledTimes(1);
            expect(webpackDispose).toHaveBeenCalledTimes(1);
            expect(diskCacheDispose).toHaveBeenCalledTimes(1);
            expect(setTitleSpy).toHaveBeenCalledWith('luker-test-title');
            expect(exitSpy).toHaveBeenCalledTimes(1);
        } finally {
            factory.dispose();
            consoleErrorSpy.mockRestore();
            consoleInfoSpy.mockRestore();
            consoleLogSpy.mockRestore();
            consoleWarnSpy.mockRestore();
        }
    });

    test('createServerApp translates StorageReadOnlyError to 503 directly without requiring createServerLifecycle', async () => {
        const factory = await createServerApp({
            cliArgs: makeMinimalCliArgs(tempDataRoot),
            dataRoot: tempDataRoot,
            configureLanListener: false,
            mountPrivateEndpoints: true,
            setupPrivateEndpointsImpl: (app) => {
                app.get('/api/test/storage-ro', (_req, _res, next) => next(new StorageReadOnlyError()));
            },
        });

        try {
            const res = await request(factory.app)
                .get('/api/test/storage-ro')
                .expect(503);
            expect(res.body.error).toBe('storage_read_only');
        } finally {
            factory.dispose();
        }
    });

    test('createLazyRouter defers loading, coalesces concurrent requests, and clears cache on failure', async () => {
        let attempts = 0;
        let markSecondLoadStarted;
        const secondLoadStarted = new Promise((resolve) => { markSecondLoadStarted = resolve; });
        let releaseSecondLoad;
        const app = express();
        const lazy = createLazyRouter(async () => {
            attempts += 1;
            if (attempts === 1) {
                throw new Error('simulated module load failure');
            }
            if (attempts === 2) {
                markSecondLoadStarted();
                await new Promise((resolve) => { releaseSecondLoad = resolve; });
            }
            const inner = express.Router();
            inner.get('/ping', (_req, res) => res.json({ ok: true, attempts }));
            inner.post('/readonly', (_req, _res, next) => next(new StorageReadOnlyError()));
            return { router: inner };
        });

        app.use('/api/lazy', lazy);
        app.use(storageErrorHandler);
        app.use((err, _req, res, _next) => {
            res.status(500).json({ error: err.message });
        });

        // Unmatched prefix never triggers loader.
        expect(attempts).toBe(0);

        // First load fails: error propagates through Express error handler and cache clears.
        const failed = await request(app).get('/api/lazy/ping').expect(500);
        expect(failed.body.error).toBe('simulated module load failure');
        expect(attempts).toBe(1);

        // Concurrent requests share one loader invocation.
        const both = Promise.all([
            request(app).get('/api/lazy/ping').expect(200),
            request(app).get('/api/lazy/ping').expect(200),
        ]);
        await secondLoadStarted;
        expect(attempts).toBe(2);
        releaseSecondLoad();

        const [resA, resB] = await both;
        expect(resA.body).toEqual({ ok: true, attempts: 2 });
        expect(resB.body).toEqual({ ok: true, attempts: 2 });

        // Subsequent requests hit cached router directly and forward typed storage errors.
        const roRes = await request(app).post('/api/lazy/readonly').expect(503);
        expect(roRes.body.error).toBe('storage_read_only');
        expect(attempts).toBe(2);
    });

    test('shouldCompressResponse skips direct loopback and streaming responses while compressing proxied and remote traffic', () => {
        expect(isLoopbackAddress('127.0.0.1')).toBe(true);
        expect(isLoopbackAddress('::1')).toBe(true);
        expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
        expect(isLoopbackAddress('::FFFF:127.0.0.1')).toBe(true);
        expect(isLoopbackAddress('192.168.1.25')).toBe(false);
        expect(isLoopbackAddress(undefined)).toBe(false);

        const makeRes = (contentType = 'application/json', cacheControl = undefined) => ({
            getHeader: (name) => {
                const lower = String(name).toLowerCase();
                if (lower === 'content-type') return contentType;
                if (lower === 'cache-control') return cacheControl;
                return undefined;
            },
        });
        const allowBase = () => true;

        for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
            const directReq = { socket: { remoteAddress }, headers: {} };
            expect(isDirectLoopbackRequest(directReq)).toBe(true);
            expect(shouldCompressResponse(directReq, makeRes(), allowBase)).toBe(false);
            expect(
                shouldCompressResponse(
                    directReq,
                    makeRes('application/javascript', 'public, max-age=31536000, immutable'),
                    allowBase,
                ),
            ).toBe(true);

            const proxiedReq = { socket: { remoteAddress }, headers: { 'x-forwarded-for': '203.0.113.10' } };
            expect(isDirectLoopbackRequest(proxiedReq)).toBe(false);
            expect(shouldCompressResponse(proxiedReq, makeRes(), allowBase)).toBe(true);

            const proxiedArrayReq = { socket: { remoteAddress }, headers: { 'x-forwarded-for': ['203.0.113.10'] } };
            expect(isDirectLoopbackRequest(proxiedArrayReq)).toBe(false);
            expect(shouldCompressResponse(proxiedArrayReq, makeRes(), allowBase)).toBe(true);
        }

        const remoteReq = { socket: { remoteAddress: '192.168.1.25' }, headers: {} };
        expect(isDirectLoopbackRequest(remoteReq)).toBe(false);
        expect(shouldCompressResponse(remoteReq, makeRes('application/json'), allowBase)).toBe(true);
        expect(shouldCompressResponse(remoteReq, makeRes('text/event-stream; charset=utf-8'), allowBase)).toBe(false);
        expect(shouldCompressResponse(remoteReq, makeRes('application/x-ndjson'), allowBase)).toBe(false);
    });

    test('createServerApp skips gzip on direct loopback requests and compresses when X-Forwarded-For is present', async () => {
        const payload = { ok: true, text: 'compressible-payload-'.repeat(256) };
        const factory = await createServerApp({
            cliArgs: makeMinimalCliArgs(tempDataRoot),
            dataRoot: tempDataRoot,
            configureLanListener: false,
            mountPrivateEndpoints: true,
            setupPrivateEndpointsImpl: (app) => {
                app.get('/api/test/compressible', (_req, res) => {
                    res.json(payload);
                });
                app.get('/api/test/sse', (_req, res) => {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.send(`data: ${'stream-'.repeat(256)}\n\n`);
                });
            },
        });

        try {
            const directRes = await request(factory.app)
                .get('/api/test/compressible')
                .set('Accept-Encoding', 'gzip')
                .expect(200);
            expect(directRes.headers['content-encoding']).toBeUndefined();
            expect(directRes.body).toEqual(payload);

            const proxiedRes = await request(factory.app)
                .get('/api/test/compressible')
                .set('Accept-Encoding', 'gzip')
                .set('X-Forwarded-For', '203.0.113.10')
                .expect(200);
            expect(proxiedRes.headers['content-encoding']).toBe('gzip');
            expect(proxiedRes.body).toEqual(payload);

            const sseRes = await request(factory.app)
                .get('/api/test/sse')
                .set('Accept-Encoding', 'gzip')
                .set('X-Forwarded-For', '203.0.113.10')
                .expect(200);
            expect(sseRes.headers['content-encoding']).toBeUndefined();
        } finally {
            factory.dispose();
        }
    });

    test('createServerApp enforces basicAuthMiddleware when basicAuthMode is true even with listen disabled', async () => {
        const factory = await createServerApp({
            cliArgs: {
                ...makeMinimalCliArgs(tempDataRoot),
                listen: false,
                basicAuthMode: true,
            },
            dataRoot: tempDataRoot,
            configureLanListener: false,
            mountPrivateEndpoints: false,
        });

        try {
            const unauthRes = await request(factory.app)
                .post('/api/ping')
                .expect(401);
            expect(unauthRes.headers['www-authenticate']).toBe('Basic realm="Luker", charset="UTF-8"');

            const validCreds = Buffer.from('user:password', 'utf8').toString('base64');
            await request(factory.app)
                .post('/api/ping')
                .set('Authorization', `Basic ${validCreds}`)
                .expect(204);
        } finally {
            factory.dispose();
        }
    });

    test('POST /api/ping bypasses the 500MB body parser on gzip-bomb payloads and non-upload routes never write multipart files to _uploads', async () => {
        await ensurePublicDirectoriesExist();
        await initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });
        const uploadsDir = path.join(tempDataRoot, UPLOADS_DIRECTORY);
        fs.rmSync(uploadsDir, { recursive: true, force: true });

        const factory = await createServerApp({
            cliArgs: makeMinimalCliArgs(tempDataRoot),
            dataRoot: tempDataRoot,
            configureLanListener: false,
            mountPrivateEndpoints: true,
        });

        try {
            // 20MB repeating JSON compresses to ~20KB gzip wire bytes; /api/ping must
            // reply 204 without decompressing or invoking body-parser.
            const compressedBomb = zlib.gzipSync(Buffer.from('{"pad":"' + 'A'.repeat(20 * 1024 * 1024) + '"}'));
            expect(compressedBomb.length).toBeLessThan(128 * 1024);

            await request(factory.app)
                .post('/api/ping')
                .set('Content-Type', 'application/json')
                .set('Content-Encoding', 'gzip')
                .send(compressedBomb)
                .expect(204);

            // Multipart file sent to pure JSON / non-upload routes must never hit disk in _uploads.
            await request(factory.app)
                .post('/api/ping')
                .attach('avatar', Buffer.from('should-never-touch-disk'), 'junk.bin')
                .expect(204);

            await request(factory.app)
                .post('/api/settings/save')
                .attach('avatar', Buffer.from('should-never-touch-disk'), 'junk2.bin');

            const uploadsAfterNonUpload = fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : [];
            expect(uploadsAfterNonUpload).toEqual([]);

            // Real upload routes still parse multipart via route-level
            // uploadAvatarMiddleware and clean up temporary upload files.
            const seedPngPath = path.join(REPO_ROOT, 'default/content/default_Seraphina.png');
            const seedPng = fs.readFileSync(seedPngPath);

            const bgRes = await request(factory.app)
                .post('/api/backgrounds/upload')
                .attach('avatar', seedPng, 'scene.png')
                .expect(200);
            expect(bgRes.text).toBe('scene.png');

            const avatarRes = await request(factory.app)
                .post('/api/avatars/upload')
                .attach('avatar', seedPng, 'persona.png')
                .expect(200);
            expect(typeof avatarRes.body.path).toBe('string');

            const wiRes = await request(factory.app)
                .post('/api/worldinfo/import')
                .attach('avatar', Buffer.from(JSON.stringify({ entries: {} }), 'utf8'), 'RouteUploadBook.json')
                .expect(200);
            expect(wiRes.body.name).toBe('RouteUploadBook');

            const charRes = await request(factory.app)
                .post('/api/characters/import')
                .field('file_type', 'png')
                .attach('avatar', seedPng, 'Seraphina.png')
                .expect(200);
            expect(typeof charRes.body.file_name).toBe('string');

            const chatJsonl = [
                JSON.stringify({ user_name: 'User', character_name: 'Seraphina', create_date: '2026-01-01 00:00:00' }),
                JSON.stringify({ name: 'User', is_user: true, mes: 'hello' }),
            ].join('\n');
            const chatRes = await request(factory.app)
                .post('/api/chats/import')
                .field('avatar_url', `${charRes.body.file_name}.png`)
                .field('character_name', 'Seraphina')
                .field('user_name', 'User')
                .field('file_type', 'jsonl')
                .attach('avatar', Buffer.from(chatJsonl, 'utf8'), 'imported.jsonl')
                .expect(200);
            expect(chatRes.body.res).toBe(true);

            const spriteZip = await new Promise((resolve, reject) => {
                const chunks = [];
                const arc = archiver('zip');
                arc.on('data', c => chunks.push(c));
                arc.on('end', () => resolve(Buffer.concat(chunks)));
                arc.on('error', reject);
                arc.append(seedPng, { name: 'joy.png' });
                arc.finalize();
            });
            const spriteRes = await request(factory.app)
                .post('/api/sprites/upload-zip')
                .field('name', 'Seraphina')
                .attach('avatar', spriteZip, 'sprites.zip')
                .expect(200);
            expect(spriteRes.body).toEqual({ ok: true, count: 1 });

            const uploadsAfterRealUpload = fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : [];
            expect(uploadsAfterRealUpload).toEqual([]);
        } finally {
            flushChatBackups(getUserDirectories('default-user').backups);
            factory.dispose();
        }
    });
});
