import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { diskCache, invalidateAllCharacterCaches } from '../src/characters/cache.js';
import { flushChatBackups } from '../src/chats/backups.js';
import { invalidateRecentChatIndex } from '../src/chats/recent-index.js';
import { USER_DIRECTORY_TEMPLATE } from '../src/constants.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { EVENT_NAMES, serverEvents } from '../src/server-events.js';
import { getStorageEngine, initStorage, isStorageInitialized, setReadOnly } from '../src/storage/index.js';
import { setDirtyListener } from '../src/sync/in-progress-gate.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'default/config.yaml');

/** @type {typeof import('../src/plugin-loader.js').loadPlugins} */
let loadPlugins;
/** @type {typeof import('../src/server/lifecycle.js').createServerLifecycle} */
let createServerLifecycle;
/** @type {typeof import('../src/server/private-endpoints.js').setupPrivateEndpoints} */
let setupPrivateEndpoints;
let prevEnableServerPlugins;
let prevAutoUpdate;

const tempRoots = [];
const activeCleanups = [];

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
}

function buildUserDirectories(userRoot) {
    const directories = {};
    for (const [key, relPath] of Object.entries(USER_DIRECTORY_TEMPLATE)) {
        directories[key] = path.join(userRoot, relPath);
    }
    return directories;
}

function writePluginPackage(pluginDir, { name, type, main = 'index.js' }) {
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name, version: '1.0.0', type, main }),
    );
}

async function trackedLoadPlugins(app, pluginsPath) {
    const cleanup = await loadPlugins(app, pluginsPath);
    activeCleanups.push(cleanup);
    return cleanup;
}

beforeAll(async () => {
    prevEnableServerPlugins = process.env.LUKER_ENABLE_SERVER_PLUGINS;
    prevAutoUpdate = process.env.LUKER_ENABLE_SERVER_PLUGINS_AUTO_UPDATE;
    process.env.LUKER_ENABLE_SERVER_PLUGINS = 'true';
    process.env.LUKER_ENABLE_SERVER_PLUGINS_AUTO_UPDATE = 'false';
    ({ loadPlugins } = await import('../src/plugin-loader.js'));
    ({ createServerLifecycle } = await import('../src/server/lifecycle.js'));
    ({ setupPrivateEndpoints } = await import('../src/server/private-endpoints.js'));
});

afterEach(async () => {
    while (activeCleanups.length > 0) {
        const cleanup = activeCleanups.pop();
        await cleanup();
    }
    jest.restoreAllMocks();
    setReadOnly(false);
    setDirtyListener(null);
    if (isStorageInitialized()) {
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
    }
    while (tempRoots.length > 0) {
        fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
    }
});

afterAll(() => {
    if (prevEnableServerPlugins === undefined) {
        delete process.env.LUKER_ENABLE_SERVER_PLUGINS;
    } else {
        process.env.LUKER_ENABLE_SERVER_PLUGINS = prevEnableServerPlugins;
    }
    if (prevAutoUpdate === undefined) {
        delete process.env.LUKER_ENABLE_SERVER_PLUGINS_AUTO_UPDATE;
    } else {
        process.env.LUKER_ENABLE_SERVER_PLUGINS_AUTO_UPDATE = prevAutoUpdate;
    }
    diskCache.dispose();
});

describe('loadPlugins host context integration', () => {
    test('loads legacy single-arg init(router) CJS and ESM plugins with full backwards compatibility', async () => {
        const root = makeTempDir('luker-plugin-legacy-');
        const pluginsDir = path.join(root, 'plugins');
        const eventsLogPath = path.join(root, 'legacy-events.json');
        fs.writeFileSync(eventsLogPath, '[]');

        const cjsDir = path.join(pluginsDir, 'legacy-cjs');
        writePluginPackage(cjsDir, { name: 'legacy-cjs', type: 'commonjs', main: 'index.cjs' });
        fs.writeFileSync(path.join(cjsDir, 'index.cjs'), `
            const fs = require('node:fs');
            const eventsLogPath = ${JSON.stringify(eventsLogPath)};
            function appendEvent(entry) {
                const entries = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
                entries.push(entry);
                fs.writeFileSync(eventsLogPath, JSON.stringify(entries));
            }
            module.exports = {
                info: { id: 'legacy-cjs', name: 'Legacy CJS', description: 'Single-arg CJS plugin' },
                init(router) {
                    appendEvent({ event: 'init', id: 'legacy-cjs', argCount: arguments.length });
                    router.get('/ping', (_req, res) => res.json({ format: 'cjs', ok: true }));
                },
                exit() {
                    appendEvent({ event: 'exit', id: 'legacy-cjs' });
                },
            };
        `);

        const esmDir = path.join(pluginsDir, 'legacy-esm');
        writePluginPackage(esmDir, { name: 'legacy-esm', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(esmDir, 'index.mjs'), `
            import fs from 'node:fs';
            const eventsLogPath = ${JSON.stringify(eventsLogPath)};
            function appendEvent(entry) {
                const entries = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
                entries.push(entry);
                fs.writeFileSync(eventsLogPath, JSON.stringify(entries));
            }
            export const info = { id: 'legacy-esm', name: 'Legacy ESM', description: 'Single-arg ESM plugin' };
            export async function init(router) {
                appendEvent({ event: 'init', id: 'legacy-esm', argCount: arguments.length });
                router.get('/ping', (_req, res) => res.json({ format: 'esm', ok: true }));
            }
            export function exit() {
                appendEvent({ event: 'exit', id: 'legacy-esm' });
            }
        `);

        jest.spyOn(console, 'log').mockImplementation(() => {});

        const app = express();
        const cleanup = await trackedLoadPlugins(app, pluginsDir);

        await request(app).get('/api/plugins/legacy-cjs/ping').expect(200, { format: 'cjs', ok: true });
        await request(app).get('/api/plugins/legacy-esm/ping').expect(200, { format: 'esm', ok: true });

        await cleanup();

        const events = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
        expect(events).toEqual(expect.arrayContaining([
            { event: 'init', id: 'legacy-cjs', argCount: 2 },
            { event: 'init', id: 'legacy-esm', argCount: 2 },
            { event: 'exit', id: 'legacy-cjs' },
            { event: 'exit', id: 'legacy-esm' },
        ]));
    });

    test('passes shared host context to init(router, context), mounts routes registered after await, and supports end-to-end reads and writes', async () => {
        const root = makeTempDir('luker-plugin-e2e-');
        const handle = 'default-user';
        const userRoot = path.join(root, 'data', handle);
        const directories = buildUserDirectories(userRoot);
        for (const dirPath of Object.values(directories)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }

        const prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = path.join(root, 'data');

        const dirtyEvents = [];
        setDirtyListener(info => dirtyEvents.push(info));

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (requestedHandle) => {
                if (requestedHandle === handle) return directories;
                throw new Error(`Unknown handle: ${requestedHandle}`);
            },
        });

        const pluginsDir = path.join(root, 'plugins');
        const hostCheckPath = path.join(root, 'host-check.mjs');
        fs.mkdirSync(pluginsDir, { recursive: true });
        fs.writeFileSync(hostCheckPath, `
            const seenHosts = [];
            export function recordHost(pluginId, host) {
                seenHosts.push({ pluginId, host });
            }
            export function getSeenHosts() {
                return seenHosts;
            }
        `);
        const hostCheckUrl = pathToFileURL(hostCheckPath).href;

        const asyncPluginDir = path.join(pluginsDir, 'context-async-plugin');
        writePluginPackage(asyncPluginDir, { name: 'context-async-plugin', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(asyncPluginDir, 'index.mjs'), `
            import { recordHost } from ${JSON.stringify(hostCheckUrl)};
            export const info = {
                id: 'context-async-plugin',
                name: 'Context Async Plugin',
                description: 'Registers routes after await and exercises host context',
            };
            export async function init(router, context) {
                recordHost(info.id, context.host);
                await Promise.resolve();
                await new Promise(resolve => setImmediate(resolve));

                router.post('/roundtrip', async (req, res, next) => {
                    try {
                        const owner = context.users.fromRequest(req);
                        if (!owner) {
                            return res.status(401).json({ error: 'missing_user' });
                        }
                        const created = await context.characters.createCharacter(owner, {
                            body: { ch_name: 'Aria', description: 'Async route character' },
                        });
                        const charRead = await context.characters.getCharacter(owner, created.avatarName);

                        const target = { charDir: 'Aria', name: 'scene-1' };
                        await context.chats.saveChat(owner, target, {
                            chatData: [
                                { user_name: 'User', character_name: 'Aria', chat_metadata: {} },
                                { name: 'Aria', is_user: false, is_system: false, send_date: '2026-11-29T00:00:00.000Z', mes: 'Hello from plugin' },
                            ],
                        });
                        const chatRead = await context.chats.getChat(owner, target);

                        await context.storage.pluginState.save(owner, { visits: 1, char: created.avatarName }, 'session');
                        const stateRead = await context.storage.pluginState.get(owner, 'session');

                        return res.json({
                            host: {
                                apiVersion: context.host.apiVersion,
                                name: context.host.name,
                                storageMode: context.host.storageMode,
                                dataRoot: context.host.dataRoot,
                                isFrozen: Object.isFrozen(context.host),
                            },
                            plugin: context.plugin,
                            ownerHasPassword: 'password' in owner.profile,
                            ownerHasSalt: 'salt' in owner.profile,
                            ownerHandle: owner.handle,
                            characterName: charRead.name,
                            chatMessage: chatRead.body[0].mes,
                            state: stateRead,
                        });
                    } catch (error) {
                        return next(error);
                    }
                });
            }
        `);

        const peerPluginDir = path.join(pluginsDir, 'context-peer-plugin');
        writePluginPackage(peerPluginDir, { name: 'context-peer-plugin', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(peerPluginDir, 'index.mjs'), `
            import { recordHost } from ${JSON.stringify(hostCheckUrl)};
            export const info = {
                id: 'context-peer-plugin',
                name: 'Context Peer Plugin',
                description: 'Shares host descriptor within batch',
            };
            export async function init(_router, context) {
                recordHost(info.id, context.host);
            }
        `);

        jest.spyOn(console, 'log').mockImplementation(() => {});

        try {
            const app = express();
            app.use(express.json());
            app.use((req, _res, next) => {
                req.user = {
                    profile: {
                        handle,
                        name: 'User',
                        created: 0,
                        enabled: true,
                        admin: true,
                        password: 'hashed-password',
                        salt: 'secret-salt',
                    },
                    directories,
                };
                next();
            });

            await trackedLoadPlugins(app, pluginsDir);

            const { getSeenHosts } = await import(hostCheckUrl);
            const seenHosts = getSeenHosts();
            expect(seenHosts).toHaveLength(2);
            expect(seenHosts[0].host).toBe(seenHosts[1].host);

            const response = await request(app)
                .post('/api/plugins/context-async-plugin/roundtrip')
                .send({})
                .expect(200);

            expect(response.body).toEqual({
                host: {
                    apiVersion: 1,
                    name: 'luker',
                    storageMode: 'fs',
                    dataRoot: path.join(root, 'data'),
                    isFrozen: true,
                },
                plugin: {
                    id: 'context-async-plugin',
                    name: 'Context Async Plugin',
                    description: 'Registers routes after await and exercises host context',
                    mountPath: '/api/plugins/context-async-plugin',
                    dir: path.resolve(pluginsDir, 'context-async-plugin'),
                },
                ownerHasPassword: false,
                ownerHasSalt: false,
                ownerHandle: handle,
                characterName: 'Aria',
                chatMessage: 'Hello from plugin',
                state: { visits: 1, char: 'Aria.png' },
            });
            expect(dirtyEvents.length).toBeGreaterThanOrEqual(3);
        } finally {
            flushChatBackups(directories.backups);
            await invalidateRecentChatIndex({ handle, directories });
            invalidateAllCharacterCaches(handle, {
                filePaths: fs.existsSync(directories.characters)
                    ? fs.readdirSync(directories.characters).map(name => path.join(directories.characters, name))
                    : [],
                avatars: fs.existsSync(directories.characters)
                    ? fs.readdirSync(directories.characters)
                    : [],
            });
            if (prevDataRoot === undefined) {
                delete globalThis.DATA_ROOT;
            } else {
                globalThis.DATA_ROOT = prevDataRoot;
            }
        }
    });

    test('sets context.plugin.dir to the persistent directory even when loaded via LUKER_SERVER_PLUGINS_LOAD_PATH alias', async () => {
        const root = makeTempDir('luker-plugin-dir-alias-');
        const runtime = path.join(root, 'runtime');
        const pluginsDir = path.join(root, 'data/plugins');
        const resultPath = path.join(root, 'alias-result.json');
        fs.mkdirSync(path.join(pluginsDir, 'dir-plugin/src'), { recursive: true });
        fs.mkdirSync(runtime, { recursive: true });
        fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(runtime, 'node_modules'), 'dir');

        const alias = path.join(runtime, '_server-plugins');
        fs.symlinkSync(pluginsDir, alias, 'dir');

        fs.writeFileSync(
            path.join(pluginsDir, 'dir-plugin/package.json'),
            JSON.stringify({ name: 'dir-plugin', type: 'module', main: 'src/index.js' }),
        );
        fs.writeFileSync(path.join(pluginsDir, 'dir-plugin/src/index.js'), `
            export const info = { id: 'dir-plugin', name: 'Dir Plugin', description: 'Directory plugin under alias' };
            export function init(router, context) {
                router.get('/info', (_req, res) => {
                    res.json({
                        dir: context.plugin.dir,
                        mountPath: context.plugin.mountPath,
                        importUrl: import.meta.url,
                    });
                });
            }
        `);

        fs.writeFileSync(path.join(pluginsDir, 'single-plugin.mjs'), `
            export const info = { id: 'single-plugin', name: 'Single Plugin', description: 'Top-level single file under alias' };
            export function init(router, context) {
                router.get('/info', (_req, res) => {
                    res.json({
                        dir: context.plugin.dir,
                        mountPath: context.plugin.mountPath,
                        importUrl: import.meta.url,
                    });
                });
            }
        `);

        const script = `
            import fs from 'node:fs';
            import express from 'express';
            import { setConfigFilePath } from './src/util.js';
            setConfigFilePath(${JSON.stringify(DEFAULT_CONFIG_PATH)});
            const { loadPlugins } = await import('./src/plugin-loader.js');
            const app = express();
            const cleanup = await loadPlugins(app, ${JSON.stringify(pluginsDir)});
            const server = app.listen(0, '127.0.0.1');
            await new Promise(resolve => server.once('listening', resolve));
            try {
                const port = server.address().port;
                const dirRes = await fetch('http://127.0.0.1:' + port + '/api/plugins/dir-plugin/info');
                const singleRes = await fetch('http://127.0.0.1:' + port + '/api/plugins/single-plugin/info');
                fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
                    dirStatus: dirRes.status,
                    dirBody: await dirRes.json(),
                    singleStatus: singleRes.status,
                    singleBody: await singleRes.json(),
                }));
            } finally {
                await cleanup();
                server.close();
            }
        `;

        await execFileAsync(process.execPath, ['--preserve-symlinks', '--input-type=module', '-e', script], {
            cwd: REPO_ROOT,
            env: {
                ...process.env,
                LUKER_ENABLE_SERVER_PLUGINS: 'true',
                LUKER_ENABLE_SERVER_PLUGINS_AUTO_UPDATE: 'false',
                LUKER_SERVER_PLUGINS_LOAD_PATH: alias,
            },
            timeout: 20000,
        });

        const payload = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
        expect(payload.dirStatus).toBe(200);
        expect(payload.singleStatus).toBe(200);
        expect(payload.dirBody.dir).toBe(path.resolve(pluginsDir, 'dir-plugin'));
        expect(payload.dirBody.mountPath).toBe('/api/plugins/dir-plugin');
        expect(payload.dirBody.importUrl).toContain('_server-plugins/dir-plugin');
        expect(payload.singleBody.dir).toBe(path.resolve(pluginsDir));
        expect(payload.singleBody.mountPath).toBe('/api/plugins/single-plugin');
        expect(payload.singleBody.importUrl).toContain('_server-plugins/single-plugin.mjs');
    });

    test('maps storage errors forwarded by plugin routes when storageErrorHandler is mounted after loadPlugins, and server-main.js mounts it in order', async () => {
        const root = makeTempDir('luker-plugin-storage-err-');
        const pluginsDir = path.join(root, 'plugins');
        const errPluginDir = path.join(pluginsDir, 'storage-error-plugin');
        writePluginPackage(errPluginDir, { name: 'storage-error-plugin', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(errPluginDir, 'index.mjs'), `
            export const info = {
                id: 'storage-error-plugin',
                name: 'Storage Error Plugin',
                description: 'Forwards storage errors via next(err)',
            };
            export function init(router, context) {
                const { StorageReadOnlyError, ConflictError, NotFoundError } = context.storage.errors;
                router.get('/readonly', (_req, _res, next) => next(new StorageReadOnlyError()));
                router.get('/conflict', (_req, _res, next) => next(new ConflictError('integrity_mismatch', { rev: 2 })));
                router.get('/notfound', (_req, _res, next) => next(new NotFoundError('chat', { handle: 'u', name: 'missing' })));
            }
        `);

        jest.spyOn(console, 'log').mockImplementation(() => {});

        const app = express();
        const firstCleanup = await trackedLoadPlugins(app, pluginsDir);
        app.use(storageErrorHandler);
        app.use((_req, res) => res.sendStatus(404));

        const roRes = await request(app).get('/api/plugins/storage-error-plugin/readonly').expect(503);
        expect(roRes.body.error).toBe('storage_read_only');
        expect(roRes.body.message).toMatch(/migration/);

        const conflictRes = await request(app).get('/api/plugins/storage-error-plugin/conflict').expect(409);
        expect(conflictRes.body).toEqual({
            error: 'integrity_mismatch',
            details: { rev: 2 },
        });

        await request(app).get('/api/plugins/storage-error-plugin/notfound').expect(404);
        await firstCleanup();

        const lifecycleApp = express();
        const lifecycleEvents = [];
        const origUse = lifecycleApp.use.bind(lifecycleApp);
        let storageHandlerMountCount = 0;
        lifecycleApp.use = (...args) => {
            if (args[0] === storageErrorHandler) {
                storageHandlerMountCount += 1;
                lifecycleEvents.push('storageErrorHandler');
            }
            return origUse(...args);
        };
        lifecycleEvents.push('setupPrivateEndpoints');
        setupPrivateEndpoints(lifecycleApp);

        const errorLogs = [];
        const errorSpy = jest.spyOn(console, 'error').mockImplementation((...args) => errorLogs.push(args));
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const fakeProcess = {
            title: 'plugin-lifecycle-test',
            exitCode: 0,
            on: jest.fn(),
            stderr: { write: jest.fn() },
        };
        const lanDispose = jest.fn(async () => lifecycleEvents.push('managedLanListener.dispose'));
        const webpackDispose = jest.fn(() => lifecycleEvents.push('webpackMiddleware.dispose'));
        const diskCacheDispose = jest.fn(() => lifecycleEvents.push('diskCache.dispose'));
        const exitSpy = jest.fn(() => lifecycleEvents.push('exit'));
        const stopScheduler = jest.fn(() => lifecycleEvents.push('stopTrashCleanupScheduler'));

        const lifecycle = createServerLifecycle({
            app: lifecycleApp,
            cliArgs: {
                dataRoot: root,
                listen: false,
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
            },
            dataRoot: root,
            webpackMiddleware: {
                runWebpackCompiler: async () => {},
                dispose: webpackDispose,
            },
            inFlightRequests: new Map(),
            apply404Middleware: () => {
                lifecycleEvents.push('apply404Middleware');
                lifecycleApp.use((_req, res) => res.sendStatus(404));
            },
            deps: {
                initUserStorage: async () => {},
                setDnsResolutionOrder: () => {},
                ensurePublicDirectoriesExist: async () => {},
                migrateUserData: async () => {},
                migrateSystemPrompts: async () => {},
                migratePublicOverrides: async () => {},
                verifySecuritySettings: async () => {},
                initStorage: async () => {},
                getStorageEngine: () => ({}),
                getUserDirectories: () => ({ root }),
                getUserDirectoriesList: async () => [{ root }],
                maybeFailFast: async () => {},
                recoverTransientSessions: async () => {},
                sweepExpiredTrashEntries: async () => ({ scanned: 0, removed: 0 }),
                startTrashCleanupScheduler: () => stopScheduler,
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
                flushSettingsBackups: async () => {},
                statsInit: async () => {},
                statsOnExit: async () => {},
                initializeAllUserMetadata: async () => {},
                applyPendingSafeMode: async () => {},
                loadPlugins: async (targetApp, targetPluginsDir) => {
                    lifecycleEvents.push('loadPlugins');
                    const cleanup = await trackedLoadPlugins(targetApp, targetPluginsDir);
                    return async () => {
                        lifecycleEvents.push('cleanupPlugins');
                        await cleanup();
                        throw new Error('cleanup failure');
                    };
                },
                serverPluginsDirectory: pluginsDir,
                managedLanListener: { dispose: lanDispose, ensureListening: async () => {} },
                initPrivateRequestFilter: () => {},
                initRequestProxy: () => {},
                hasSystemProxyResolver: () => false,
                getConfigValue: (_key, fallback) => fallback,
                setWindowTitle: () => {},
                ServerStartup: class FakeServerStartup {
                    async start() {
                        return { useIPv4: true, useIPv6: false, v4Failed: false, v6Failed: false, servers: [] };
                    }
                    async ensureListening() {}
                },
                startSyncService: async () => {},
                installHostWakeupListener: () => {},
                createDeliveryServer: () => {},
                verifyWsTicket: () => false,
                maybeLaunchBrowser: async () => {},
                getAccessLogPath: () => path.join(root, 'access.log'),
                setupLogLevel: () => {},
                installLogCapture: () => {},
                serverEvents: { emit: jest.fn() },
                processRef: fakeProcess,
                exit: exitSpy,
            },
        });

        try {
            await lifecycle.startServer();

            expect(storageHandlerMountCount).toBe(1);
            expect(lifecycleEvents.slice(0, 4)).toEqual([
                'setupPrivateEndpoints',
                'loadPlugins',
                'storageErrorHandler',
                'apply404Middleware',
            ]);

            const roLifecycleRes = await request(lifecycleApp).get('/api/plugins/storage-error-plugin/readonly').expect(503);
            expect(roLifecycleRes.body.error).toBe('storage_read_only');
            await request(lifecycleApp).get('/api/plugins/storage-error-plugin/missing-route').expect(404);

            await lifecycle.exitProcess();
            expect(errorLogs.some(args => String(args[0]).includes('Failed to clean up server plugins before shutdown:'))).toBe(true);
            expect(lifecycleEvents.slice(lifecycleEvents.indexOf('cleanupPlugins'))).toEqual([
                'cleanupPlugins',
                'managedLanListener.dispose',
                'stopTrashCleanupScheduler',
                'webpackMiddleware.dispose',
                'diskCache.dispose',
                'exit',
            ]);
            expect(lanDispose).toHaveBeenCalledTimes(1);
            expect(stopScheduler).toHaveBeenCalledTimes(1);
            expect(webpackDispose).toHaveBeenCalledTimes(1);
            expect(diskCacheDispose).toHaveBeenCalledTimes(1);
            expect(exitSpy).toHaveBeenCalledTimes(1);
        } finally {
            errorSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    test('isolates exit() and onExit() failures, keeps cleanup() idempotent, and releases only its batch from loadedPlugins', async () => {
        const root = makeTempDir('luker-plugin-exit-isolation-');
        const pluginsDir = path.join(root, 'plugins');
        const otherPluginsDir = path.join(root, 'other-plugins');
        const eventsLogPath = path.join(root, 'exit-events.json');
        fs.writeFileSync(eventsLogPath, '[]');

        const makeRecorderHeader = () => `
            import fs from 'node:fs';
            const eventsLogPath = ${JSON.stringify(eventsLogPath)};
            function record(entry) {
                const entries = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
                entries.push(entry);
                fs.writeFileSync(eventsLogPath, JSON.stringify(entries));
            }
        `;

        const dirA = path.join(pluginsDir, 'plugin-a');
        writePluginPackage(dirA, { name: 'plugin-a', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(dirA, 'index.mjs'), `
            ${makeRecorderHeader()}
            export const info = { id: 'plugin-a', name: 'Plugin A', description: 'Sync exit throw' };
            export function init(router) {
                router.get('/ping', (_req, res) => res.json({ id: 'plugin-a' }));
            }
            export function exit() {
                record('A:exit');
                throw new Error('sync exit boom');
            }
        `);

        const dirB = path.join(pluginsDir, 'plugin-b');
        writePluginPackage(dirB, { name: 'plugin-b', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(dirB, 'index.mjs'), `
            ${makeRecorderHeader()}
            export const info = { id: 'plugin-b', name: 'Plugin B', description: 'Async onExit reject' };
            export function init(router, context) {
                router.get('/ping', (_req, res) => res.json({ id: 'plugin-b' }));
                context.onExit(async () => {
                    record('B:onExit');
                    throw new Error('async onExit boom');
                });
            }
            export function exit() {
                record('B:exit');
            }
        `);

        const dirC = path.join(pluginsDir, 'plugin-c');
        writePluginPackage(dirC, { name: 'plugin-c', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(dirC, 'index.mjs'), `
            ${makeRecorderHeader()}
            export const info = { id: 'plugin-c', name: 'Plugin C', description: 'Healthy exit and onExit hooks' };
            export function init(router, context) {
                router.get('/ping', (_req, res) => res.json({ id: 'plugin-c' }));
                context.onExit(() => record('C:onExit-1'));
                context.onExit(async () => record('C:onExit-2'));
            }
            export function exit() {
                record('C:exit');
            }
        `);

        const dirOther = path.join(otherPluginsDir, 'batch-other');
        writePluginPackage(dirOther, { name: 'batch-other', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(dirOther, 'index.mjs'), `
            ${makeRecorderHeader()}
            export const info = { id: 'batch-other', name: 'Batch Other', description: 'Separate batch plugin' };
            export function init(router) {
                router.get('/ping', (_req, res) => res.json({ id: 'batch-other' }));
            }
            export function exit() {
                record('other:exit');
            }
        `);

        const dirOtherDup = path.join(root, 'other-plugins-dup', 'batch-other');
        writePluginPackage(dirOtherDup, { name: 'batch-other-dup', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(dirOtherDup, 'index.mjs'), `
            export const info = { id: 'batch-other', name: 'Batch Other Dup', description: 'Duplicate ID check' };
            export function init(router) {
                router.get('/ping', (_req, res) => res.json({ id: 'batch-other-dup' }));
            }
        `);

        jest.spyOn(console, 'log').mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        const app1 = express();
        const cleanup1 = await trackedLoadPlugins(app1, pluginsDir);

        const appOther = express();
        const cleanupOther = await trackedLoadPlugins(appOther, otherPluginsDir);

        await expect(cleanup1()).resolves.toBeUndefined();

        const eventsAfterFirstCleanup = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
        expect(eventsAfterFirstCleanup).toHaveLength(6);
        expect(eventsAfterFirstCleanup).toEqual(expect.arrayContaining([
            'A:exit',
            'B:exit',
            'B:onExit',
            'C:exit',
            'C:onExit-1',
            'C:onExit-2',
        ]));
        expect(eventsAfterFirstCleanup).not.toContain('other:exit');

        const errorMessages = errorSpy.mock.calls.map(args => args.join(' '));
        expect(errorMessages.some(msg => msg.includes('Failed to clean up server plugin \'plugin-a\''))).toBe(true);
        expect(errorMessages.some(msg => msg.includes('Failed to clean up server plugin \'plugin-b\''))).toBe(true);

        // Idempotent second invocation runs no hooks again.
        await cleanup1();
        expect(JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'))).toHaveLength(6);

        // batch-other from the second batch is still registered until cleanupOther runs.
        const appDup = express();
        await trackedLoadPlugins(appDup, path.join(root, 'other-plugins-dup'));
        await request(appDup).get('/api/plugins/batch-other/ping').expect(404);
        expect(errorSpy.mock.calls.map(args => args.join(' ')).some(msg => msg.includes('already in use'))).toBe(true);

        // Batch 1 IDs were released by cleanup1(), so reloading pluginsDir succeeds.
        const app2 = express();
        await trackedLoadPlugins(app2, pluginsDir);
        await request(app2).get('/api/plugins/plugin-c/ping').expect(200, { id: 'plugin-c' });

        await cleanupOther();
        const appOtherReload = express();
        await trackedLoadPlugins(appOtherReload, path.join(root, 'other-plugins-dup'));
        await request(appOtherReload).get('/api/plugins/batch-other/ping').expect(200, { id: 'batch-other-dup' });
    });

    test('rolls back onExit hooks in reverse order when init throws, does not mount routes, and leaves plugin ID free', async () => {
        const root = makeTempDir('luker-plugin-rollback-');
        const badPluginsDir = path.join(root, 'bad-plugins');
        const goodPluginsDir = path.join(root, 'good-plugins');
        const rollbackLogPath = path.join(root, 'rollback-events.json');
        fs.writeFileSync(rollbackLogPath, '[]');

        const badDir = path.join(badPluginsDir, 'rollback-test');
        writePluginPackage(badDir, { name: 'rollback-test', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(badDir, 'index.mjs'), `
            import fs from 'node:fs';
            const rollbackLogPath = ${JSON.stringify(rollbackLogPath)};
            function record(entry) {
                const entries = JSON.parse(fs.readFileSync(rollbackLogPath, 'utf8'));
                entries.push(entry);
                fs.writeFileSync(rollbackLogPath, JSON.stringify(entries));
            }
            export const info = { id: 'rollback-test', name: 'Rollback Test', description: 'Throws during init' };
            export async function init(router, context) {
                router.get('/should-not-mount', (_req, res) => res.json({ ok: true }));
                context.onExit(() => record('rollback-1'));
                context.onExit(async () => {
                    record('rollback-2');
                    throw new Error('rollback-2 failure');
                });
                context.onExit(() => record('rollback-3'));
                throw new Error('init failed intentionally');
            }
            export function exit() {
                record('exported-exit-should-not-run');
            }
        `);

        const goodDir = path.join(goodPluginsDir, 'rollback-test');
        writePluginPackage(goodDir, { name: 'rollback-test-good', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(goodDir, 'index.mjs'), `
            export const info = { id: 'rollback-test', name: 'Rollback Replacement', description: 'Valid replacement' };
            export function init(router) {
                router.get('/ok', (_req, res) => res.json({ recovered: true }));
            }
        `);

        jest.spyOn(console, 'log').mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        const app1 = express();
        const cleanup1 = await trackedLoadPlugins(app1, badPluginsDir);

        expect(JSON.parse(fs.readFileSync(rollbackLogPath, 'utf8'))).toEqual([
            'rollback-3',
            'rollback-2',
            'rollback-1',
        ]);

        const errorMessages = errorSpy.mock.calls.map(args => args.join(' '));
        expect(errorMessages.some(msg => msg.includes('Failed to roll back server plugin \'rollback-test\''))).toBe(true);
        expect(errorMessages.some(msg => msg.includes('Failed to load plugin from') && msg.includes('init failed intentionally'))).toBe(true);

        await request(app1).get('/api/plugins/rollback-test/should-not-mount').expect(404);

        // Cleanup must not re-run rollback hooks or exported exit for a plugin whose init failed.
        await cleanup1();
        expect(JSON.parse(fs.readFileSync(rollbackLogPath, 'utf8'))).toEqual([
            'rollback-3',
            'rollback-2',
            'rollback-1',
        ]);

        // Same plugin ID was not reserved and loads cleanly afterwards.
        const app2 = express();
        await trackedLoadPlugins(app2, goodPluginsDir);
        await request(app2).get('/api/plugins/rollback-test/ok').expect(200, { recovered: true });
    });

    test('enforces multi-user getUserByHandle, users.byHandle, listHandles, sanitized fromRequest, and requireAdmin in enableUserAccounts mode', async () => {
        const root = makeTempDir('luker-plugin-multiuser-');
        const dataRoot = path.join(root, 'data');
        const pluginsDir = path.join(root, 'plugins');
        const configPath = path.join(root, 'config.yaml');
        const resultPath = path.join(root, 'multiuser-result.json');
        fs.mkdirSync(dataRoot, { recursive: true });
        fs.writeFileSync(
            configPath,
            'enableUserAccounts: true\nenableServerPlugins: true\nenableServerPluginsAutoUpdate: false\n',
        );

        const pluginDir = path.join(pluginsDir, 'multiuser-probe');
        writePluginPackage(pluginDir, { name: 'multiuser-probe', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(pluginDir, 'index.mjs'), `
            export const info = {
                id: 'multiuser-probe',
                name: 'Multi-user Probe',
                description: 'Exercises context.users in multi-user mode',
            };
            export function init(router, context) {
                router.get('/who', (req, res) => {
                    res.json({ fromRequest: context.users.fromRequest(req) });
                });
                router.get('/handles', async (_req, res, next) => {
                    try {
                        res.json({
                            accountsEnabled: context.users.accountsEnabled,
                            handles: await context.users.listHandles(),
                            adminLookup: await context.users.byHandle('alice-admin'),
                            disabledLookup: await context.users.byHandle('charlie-disabled'),
                            missingLookup: await context.users.byHandle('nobody'),
                        });
                    } catch (error) {
                        next(error);
                    }
                });
                router.get('/admin-only', context.users.requireAdmin, (req, res) => {
                    res.json({ admin: true, user: context.users.fromRequest(req) });
                });
            }
        `);

        async function exerciseMultiUser({ repoRoot, dataRoot, configPath, pluginsDir, resultPath }) {
            const { default: assert } = await import('node:assert/strict');
            const { default: fsMod } = await import('node:fs');
            const { default: http } = await import('node:http');
            const { createRequire } = await import('node:module');
            const { default: pathMod } = await import('node:path');
            const { pathToFileURL: toUrl } = await import('node:url');

            const load = relative => import(toUrl(pathMod.join(repoRoot, relative)).href);
            const { setConfigFilePath } = await load('src/util.js');
            setConfigFilePath(configPath);
            globalThis.DATA_ROOT = dataRoot;

            const { default: expressMod } = await import('express');
            const { default: cookieSession } = await import('cookie-session');
            const supertest = createRequire(pathMod.join(repoRoot, 'tests/package.json'))('supertest');
            const { default: accounts } = await import('node-persist');
            const {
                ENABLE_ACCOUNTS,
                initUserStorage,
                toKey,
                getUserByHandle,
                getUserDirectories,
                getCookieSecret,
                getCookieSessionName,
                getSessionCookieAge,
                getPasswordSalt,
                getPasswordHash,
                setUserDataMiddleware,
                requireLoginMiddleware,
            } = await load('src/users.js');
            const { router: usersPublicRouter } = await load('src/endpoints/users-public.js');
            const { loadPlugins: loadServerPlugins } = await load('src/plugin-loader.js');

            assert.equal(ENABLE_ACCOUNTS, true);
            await initUserStorage(dataRoot);

            const password = 'multiuser-secret';
            const users = [
                { handle: 'alice-admin', name: 'Alice Admin', enabled: true, admin: true },
                { handle: 'bob-member', name: 'Bob Member', enabled: true, admin: false },
                { handle: 'charlie-disabled', name: 'Charlie Disabled', enabled: false, admin: false },
            ];
            for (const entry of users) {
                fsMod.mkdirSync(getUserDirectories(entry.handle).root, { recursive: true });
                const salt = getPasswordSalt();
                await accounts.setItem(toKey(entry.handle), {
                    handle: entry.handle,
                    name: entry.name,
                    created: 1700000000000,
                    enabled: entry.enabled,
                    admin: entry.admin,
                    salt,
                    password: getPasswordHash(password, salt),
                });
            }

            const directAdmin = await getUserByHandle('alice-admin');
            const directDisabled = await getUserByHandle('charlie-disabled');
            const directMissing = await getUserByHandle('nobody');

            const app = expressMod();
            const cookieSecret = getCookieSecret(dataRoot);
            app.use(cookieSession({
                name: getCookieSessionName(cookieSecret),
                sameSite: 'lax',
                httpOnly: true,
                maxAge: getSessionCookieAge(),
                secret: cookieSecret,
            }));
            app.use(setUserDataMiddleware);
            app.use('/api/users', usersPublicRouter);
            app.use(requireLoginMiddleware);

            const cleanup = await loadServerPlugins(app, pluginsDir);
            const server = http.createServer(app);
            try {
                await new Promise((resolve, reject) => {
                    server.once('error', reject);
                    server.listen(0, '127.0.0.1', resolve);
                });

                const bobAgent = supertest.agent(server);
                await bobAgent.post('/api/users/login').send({ handle: 'bob-member', password }).expect(200);
                const bobWho = await bobAgent.get('/api/plugins/multiuser-probe/who').expect(200);
                const bobAdmin = await bobAgent.get('/api/plugins/multiuser-probe/admin-only').expect(403);

                const aliceAgent = supertest.agent(server);
                await aliceAgent.post('/api/users/login').send({ handle: 'alice-admin', password }).expect(200);
                const aliceAdmin = await aliceAgent.get('/api/plugins/multiuser-probe/admin-only').expect(200);
                const handlesRes = await aliceAgent.get('/api/plugins/multiuser-probe/handles').expect(200);

                fsMod.writeFileSync(resultPath, JSON.stringify({
                    directAdmin,
                    directDisabled,
                    directMissing,
                    bobWho: bobWho.body,
                    bobAdminStatus: bobAdmin.status,
                    aliceAdmin: aliceAdmin.body,
                    handlesBody: handlesRes.body,
                }));
            } finally {
                await cleanup();
                await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
            }
        }

        await execFileAsync(
            process.execPath,
            [
                '--input-type=module',
                '--eval',
                `await (${exerciseMultiUser.toString()})(${JSON.stringify({ repoRoot: REPO_ROOT, dataRoot, configPath, pluginsDir, resultPath })});`,
            ],
            { cwd: REPO_ROOT, timeout: 20000 },
        ).catch((error) => {
            throw new Error(`Multi-user plugin loader subprocess failed (${error.code}).\n${error.stdout}${error.stderr}`);
        });

        const payload = JSON.parse(fs.readFileSync(resultPath, 'utf8'));

        expect(payload.directAdmin).toEqual({
            handle: 'alice-admin',
            name: 'Alice Admin',
            created: 1700000000000,
            enabled: true,
            admin: true,
        });
        expect('password' in payload.directAdmin).toBe(false);
        expect('salt' in payload.directAdmin).toBe(false);

        expect(payload.directDisabled).toEqual({
            handle: 'charlie-disabled',
            name: 'Charlie Disabled',
            created: 1700000000000,
            enabled: false,
            admin: false,
        });
        expect('password' in payload.directDisabled).toBe(false);
        expect('salt' in payload.directDisabled).toBe(false);
        expect(payload.directMissing).toBeNull();

        expect(payload.bobWho.fromRequest).toEqual({
            handle: 'bob-member',
            directories: expect.objectContaining({
                root: expect.stringContaining('bob-member'),
            }),
            profile: {
                handle: 'bob-member',
                name: 'Bob Member',
                created: 1700000000000,
                enabled: true,
                admin: false,
            },
        });
        expect('password' in payload.bobWho.fromRequest.profile).toBe(false);
        expect('salt' in payload.bobWho.fromRequest.profile).toBe(false);

        expect(payload.bobAdminStatus).toBe(403);
        expect(payload.aliceAdmin).toEqual({
            admin: true,
            user: {
                handle: 'alice-admin',
                directories: expect.objectContaining({
                    root: expect.stringContaining('alice-admin'),
                }),
                profile: {
                    handle: 'alice-admin',
                    name: 'Alice Admin',
                    created: 1700000000000,
                    enabled: true,
                    admin: true,
                },
            },
        });
        expect('password' in payload.aliceAdmin.user.profile).toBe(false);
        expect('salt' in payload.aliceAdmin.user.profile).toBe(false);

        expect(payload.handlesBody.accountsEnabled).toBe(true);
        expect(payload.handlesBody.handles).toEqual(expect.arrayContaining(['alice-admin', 'bob-member']));
        expect(payload.handlesBody.handles).not.toContain('charlie-disabled');

        expect(payload.handlesBody.adminLookup).toEqual({
            handle: 'alice-admin',
            directories: expect.objectContaining({
                root: expect.stringContaining('alice-admin'),
            }),
            profile: {
                handle: 'alice-admin',
                name: 'Alice Admin',
                created: 1700000000000,
                enabled: true,
                admin: true,
            },
        });
        expect('password' in payload.handlesBody.adminLookup.profile).toBe(false);
        expect('salt' in payload.handlesBody.adminLookup.profile).toBe(false);

        expect(payload.handlesBody.disabledLookup).toBeNull();
        expect(payload.handlesBody.missingLookup).toBeNull();
    });

    test('registers and runs post-init context.onExit hooks from SERVER_STARTED and route handlers, and throws once cleanup starts', async () => {
        const root = makeTempDir('luker-plugin-post-init-onexit-');
        const pluginsDir = path.join(root, 'plugins');
        const eventsLogPath = path.join(root, 'post-init-events.json');
        const gatePath = path.join(root, 'post-init-gate.mjs');
        fs.writeFileSync(eventsLogPath, '[]');
        fs.writeFileSync(gatePath, `
            let resolveGate;
            const gate = new Promise((resolve) => {
                resolveGate = resolve;
            });
            export function waitForGate() {
                return gate;
            }
            export function releaseGate() {
                resolveGate();
            }
        `);
        const gateUrl = pathToFileURL(gatePath).href;

        const pluginDir = path.join(pluginsDir, 'post-init-onexit');
        writePluginPackage(pluginDir, { name: 'post-init-onexit', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(pluginDir, 'index.mjs'), `
            import fs from 'node:fs';
            import { waitForGate } from ${JSON.stringify(gateUrl)};
            const eventsLogPath = ${JSON.stringify(eventsLogPath)};
            function record(entry) {
                const entries = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
                entries.push(entry);
                fs.writeFileSync(eventsLogPath, JSON.stringify(entries));
            }
            export const info = {
                id: 'post-init-onexit',
                name: 'Post-Init OnExit Plugin',
                description: 'Registers onExit hooks after init returns',
            };
            export function init(router, context) {
                context.onExit(() => record('init-hook'));
                context.onExit(async () => {
                    await waitForGate();
                    record('gated-hook');
                });
                context.events.once(context.events.EVENT_NAMES.SERVER_STARTED, () => {
                    context.onExit(() => record('server-started-hook'));
                });
                router.post('/register-exit', (req, res) => {
                    try {
                        context.onExit(() => record('route-hook:' + req.body.label));
                        return res.json({ registered: true });
                    } catch (error) {
                        return res.status(409).json({ error: error.message });
                    }
                });
            }
        `);

        jest.spyOn(console, 'log').mockImplementation(() => {});

        const { releaseGate } = await import(gateUrl);
        try {
            const app = express();
            app.use(express.json());
            const cleanup = await trackedLoadPlugins(app, pluginsDir);

            serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { url: new URL('http://127.0.0.1:8000') });

            await request(app)
                .post('/api/plugins/post-init-onexit/register-exit')
                .send({ label: 'lazy' })
                .expect(200, { registered: true });

            const cleanupPromise = cleanup();

            const duringCleanupRes = await request(app)
                .post('/api/plugins/post-init-onexit/register-exit')
                .send({ label: 'during-cleanup' })
                .expect(409);
            expect(duringCleanupRes.body.error).toBe(
                'Cannot register onExit hook for server plugin \'post-init-onexit\' after cleanup has started',
            );

            releaseGate();
            await cleanupPromise;

            const afterCleanupRes = await request(app)
                .post('/api/plugins/post-init-onexit/register-exit')
                .send({ label: 'after-cleanup' })
                .expect(409);
            expect(afterCleanupRes.body.error).toBe(
                'Cannot register onExit hook for server plugin \'post-init-onexit\' after cleanup has started',
            );

            const recorded = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
            expect(recorded).toHaveLength(4);
            expect(recorded).toEqual(expect.arrayContaining([
                'init-hook',
                'gated-hook',
                'server-started-hook',
                'route-hook:lazy',
            ]));
        } finally {
            releaseGate();
        }
    });

    test('executes async onExit rollback hooks strictly sequentially in LIFO order when init throws', async () => {
        const root = makeTempDir('luker-plugin-async-lifo-');
        const pluginsDir = path.join(root, 'plugins');
        const rollbackLogPath = path.join(root, 'async-lifo-events.json');
        fs.writeFileSync(rollbackLogPath, '[]');

        const pluginDir = path.join(pluginsDir, 'async-lifo-rollback');
        writePluginPackage(pluginDir, { name: 'async-lifo-rollback', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(pluginDir, 'index.mjs'), `
            import fs from 'node:fs';
            const rollbackLogPath = ${JSON.stringify(rollbackLogPath)};
            function record(entry) {
                const entries = JSON.parse(fs.readFileSync(rollbackLogPath, 'utf8'));
                entries.push(entry);
                fs.writeFileSync(rollbackLogPath, JSON.stringify(entries));
            }
            const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            export const info = {
                id: 'async-lifo-rollback',
                name: 'Async LIFO Rollback',
                description: 'Async rollback hooks with staggered delays',
            };
            export async function init(_router, context) {
                context.onExit(async () => {
                    record('start-1');
                    await delay(5);
                    record('end-1');
                });
                context.onExit(async () => {
                    record('start-2');
                    await delay(10);
                    record('end-2');
                    throw new Error('rollback-2 async failure');
                });
                context.onExit(async () => {
                    record('start-3');
                    await delay(40);
                    record('end-3');
                });
                throw new Error('async init failure');
            }
        `);

        jest.spyOn(console, 'log').mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        const app = express();
        await trackedLoadPlugins(app, pluginsDir);

        expect(JSON.parse(fs.readFileSync(rollbackLogPath, 'utf8'))).toEqual([
            'start-3',
            'end-3',
            'start-2',
            'end-2',
            'start-1',
            'end-1',
        ]);

        const errorMessages = errorSpy.mock.calls.map(args => args.join(' '));
        expect(errorMessages.some(msg => msg.includes('Failed to roll back server plugin \'async-lifo-rollback\''))).toBe(true);
        expect(errorMessages.some(msg => msg.includes('async init failure'))).toBe(true);
    });

    test('isolates broken symlinks and unreadable directories during plugin scan so remaining plugins load, clean up, and reload', async () => {
        const root = makeTempDir('luker-plugin-scan-isolation-');
        const pluginsDir = path.join(root, 'plugins');
        const eventsLogPath = path.join(root, 'scan-isolation-events.json');
        fs.writeFileSync(eventsLogPath, '[]');

        const makePluginSource = (id) => `
            import fs from 'node:fs';
            const eventsLogPath = ${JSON.stringify(eventsLogPath)};
            function record(entry) {
                const entries = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
                entries.push(entry);
                fs.writeFileSync(eventsLogPath, JSON.stringify(entries));
            }
            export const info = { id: ${JSON.stringify(id)}, name: ${JSON.stringify(id)}, description: 'Valid plugin' };
            export function init(router, context) {
                router.get('/ping', (_req, res) => res.json({ id: ${JSON.stringify(id)} }));
                context.onExit(() => record('${id}:onExit'));
            }
            export function exit() {
                record('${id}:exit');
            }
        `;

        const dirA = path.join(pluginsDir, 'a-valid-plugin');
        writePluginPackage(dirA, { name: 'a-valid-plugin', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(dirA, 'index.mjs'), makePluginSource('broken-scan-a'));

        fs.symlinkSync(path.join(root, 'nonexistent-plugin-target'), path.join(pluginsDir, 'b-broken'));

        const dirC = path.join(pluginsDir, 'c-valid-plugin');
        writePluginPackage(dirC, { name: 'c-valid-plugin', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(dirC, 'index.mjs'), makePluginSource('broken-scan-c'));

        const dirD = path.join(pluginsDir, 'd-unreadable');
        fs.mkdirSync(dirD, { recursive: true });

        const origReaddirSync = fs.readdirSync.bind(fs);
        jest.spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
            if (String(target).endsWith('d-unreadable')) {
                throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
            }
            return origReaddirSync(target, ...rest);
        });

        jest.spyOn(console, 'log').mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        const app1 = express();
        const cleanup1 = await trackedLoadPlugins(app1, pluginsDir);

        await request(app1).get('/api/plugins/broken-scan-a/ping').expect(200, { id: 'broken-scan-a' });
        await request(app1).get('/api/plugins/broken-scan-c/ping').expect(200, { id: 'broken-scan-c' });

        const errorMessages = errorSpy.mock.calls.map(args => args.join(' '));
        expect(errorMessages.some(msg => msg.includes('Failed to inspect plugin entry') && msg.includes('b-broken'))).toBe(true);
        expect(errorMessages.some(msg => msg.includes('Failed to inspect plugin entry') && msg.includes('d-unreadable'))).toBe(true);

        await cleanup1();

        const events = JSON.parse(fs.readFileSync(eventsLogPath, 'utf8'));
        expect(events).toHaveLength(4);
        expect(events).toEqual(expect.arrayContaining([
            'broken-scan-a:exit',
            'broken-scan-a:onExit',
            'broken-scan-c:exit',
            'broken-scan-c:onExit',
        ]));

        const app2 = express();
        await trackedLoadPlugins(app2, pluginsDir);
        await request(app2).get('/api/plugins/broken-scan-a/ping').expect(200, { id: 'broken-scan-a' });
        await request(app2).get('/api/plugins/broken-scan-c/ping').expect(200, { id: 'broken-scan-c' });
    });

    test('shares in-flight cleanup promise across concurrent cleanup() calls before releasing loadedPlugins', async () => {
        const root = makeTempDir('luker-plugin-concurrent-cleanup-');
        const pluginsDir = path.join(root, 'plugins');
        const gatePath = path.join(root, 'concurrent-gate.mjs');
        fs.writeFileSync(gatePath, `
            let resolveGate;
            const gate = new Promise((resolve) => {
                resolveGate = resolve;
            });
            let exitCalls = 0;
            export function incrementExitCalls() {
                exitCalls++;
            }
            export function getExitCalls() {
                return exitCalls;
            }
            export function waitForGate() {
                return gate;
            }
            export function releaseGate() {
                resolveGate();
            }
        `);
        const gateUrl = pathToFileURL(gatePath).href;

        const pluginDir = path.join(pluginsDir, 'concurrent-cleanup');
        writePluginPackage(pluginDir, { name: 'concurrent-cleanup', type: 'module', main: 'index.mjs' });
        fs.writeFileSync(path.join(pluginDir, 'index.mjs'), `
            import { incrementExitCalls, waitForGate } from ${JSON.stringify(gateUrl)};
            export const info = {
                id: 'concurrent-cleanup',
                name: 'Concurrent Cleanup Plugin',
                description: 'Awaits deferred gate during onExit',
            };
            export function init(router, context) {
                router.get('/ping', (_req, res) => res.json({ id: 'concurrent-cleanup' }));
                context.onExit(async () => {
                    incrementExitCalls();
                    await waitForGate();
                });
            }
        `);

        jest.spyOn(console, 'log').mockImplementation(() => {});

        const { getExitCalls, releaseGate } = await import(gateUrl);
        try {
            const app1 = express();
            const cleanup = await trackedLoadPlugins(app1, pluginsDir);

            let p1Settled = false;
            let p2Settled = false;
            const rawP1 = cleanup();
            const rawP2 = cleanup();
            expect(rawP2).toBe(rawP1);

            const p1 = rawP1.then(() => {
                p1Settled = true;
            });
            const p2 = rawP2.then(() => {
                p2Settled = true;
            });

            await Promise.resolve();
            await new Promise(resolve => setImmediate(resolve));

            expect(getExitCalls()).toBe(1);
            expect(p1Settled).toBe(false);
            expect(p2Settled).toBe(false);

            releaseGate();
            await p2;
            expect(p2Settled).toBe(true);

            const app2 = express();
            await trackedLoadPlugins(app2, pluginsDir);
            await request(app2).get('/api/plugins/concurrent-cleanup/ping').expect(200, { id: 'concurrent-cleanup' });

            await p1;
            expect(p1Settled).toBe(true);
            expect(getExitCalls()).toBe(1);
        } finally {
            releaseGate();
        }
    });
});
