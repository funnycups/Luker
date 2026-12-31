import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import fetch from '../src/net/fetch.js';
import storage from 'node-persist';
import request from 'supertest';

import { UPLOADS_DIRECTORY } from '../src/constants.js';
import { configureManagedLanListener, createManagedProtocolApp, managedLanListener } from '../src/lan-listener.js';
import { createLanMigrationOffer } from '../src/lan-migration.js';
import { isPrivateSyncPermitted } from '../src/sync/net-guard.js';
import { initStorage } from '../src/storage/index.js';
import { getUserDirectories, toKey } from '../src/users.js';
import { createLanMigrationTransferRouter } from '../src/endpoints/users-public.js';
import { router as usersPrivateRouter } from '../src/endpoints/users-private.js';

function makeFakeServerFactory() {
    const servers = [];
    const createHttpServer = jest.fn((_app) => {
        const server = new EventEmitter();
        server.listeningHost = null;
        server.listeningPort = null;
        server.closed = false;
        server.closedIdle = false;
        server.closedAll = false;
        server.close = jest.fn(() => {
            server.closed = true;
        });
        server.closeIdleConnections = jest.fn(() => {
            server.closedIdle = true;
        });
        server.closeAllConnections = jest.fn(() => {
            server.closedAll = true;
        });
        server.address = () => (server.listeningHost ? {
            address: server.listeningHost,
            family: 'IPv4',
            port: server.listeningPort,
        } : null);
        server.listen = jest.fn(({ host, port }) => {
            Promise.resolve().then(() => {
                server.listeningHost = host;
                server.listeningPort = port;
                server.emit('listening');
            });
        });
        servers.push(server);
        return server;
    });
    return { createHttpServer, servers };
}

function listenRealHttpServer(app, host = '127.0.0.1', port = 0) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.once('error', reject);
        server.listen({ host, port }, () => resolve(server));
    });
}

function closeRealHttpServer(server) {
    return new Promise((resolve) => {
        if (!server) {
            resolve();
            return;
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
    });
}

function buildUserRouterApp(getProfile) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const profile = typeof getProfile === 'function' ? getProfile(req) : getProfile;
        req.user = {
            profile,
            directories: getUserDirectories(profile.handle),
        };
        next();
    });
    app.use('/api/users', usersPrivateRouter);
    return app;
}

describe('managed LAN migration parity and pinned-IP download', () => {
    let tmpRoot;
    let dataRoot;
    let prevDataRoot;
    let prevCliArgs;
    let prevEnableAccounts;
    let prevAllowPrivate;
    let prevGlobalHttpAgent;
    let handleCounter = 0;
    const openServers = [];

    function nextHandle(prefix) {
        handleCounter += 1;
        return `${prefix}-${Date.now()}-${handleCounter}`;
    }

    function seedUserFiles(handle, { settings = { theme: 'test' }, binarySize = 0 } = {}) {
        const dirs = getUserDirectories(handle);
        fs.mkdirSync(dirs.root, { recursive: true });
        fs.mkdirSync(dirs.backgrounds, { recursive: true });
        fs.writeFileSync(path.join(dirs.root, 'settings.json'), JSON.stringify(settings));
        if (binarySize > 0) {
            fs.writeFileSync(path.join(dirs.backgrounds, 'payload.bin'), crypto.randomBytes(binarySize));
        }
        return dirs;
    }

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-lan-mig-'));
        dataRoot = path.join(tmpRoot, 'data');
        fs.mkdirSync(dataRoot, { recursive: true });

        prevDataRoot = globalThis.DATA_ROOT;
        prevCliArgs = globalThis.COMMAND_LINE_ARGS;
        prevEnableAccounts = process.env.LUKER_ENABLE_USER_ACCOUNTS;
        prevAllowPrivate = process.env.LUKER_SYNC_ALLOW_PRIVATE_ADDRESSES_FOR_USERS;
        prevGlobalHttpAgent = http.globalAgent;

        globalThis.DATA_ROOT = dataRoot;
        await initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });
        await storage.init({
            dir: path.join(dataRoot, '_storage'),
            ttl: false,
            expiredInterval: 0,
        });
    });

    afterEach(async () => {
        while (openServers.length) {
            await closeRealHttpServer(openServers.pop());
        }
        await managedLanListener.dispose();
        jest.restoreAllMocks();
        http.globalAgent = prevGlobalHttpAgent;
        globalThis.DATA_ROOT = prevDataRoot;
        globalThis.COMMAND_LINE_ARGS = prevCliArgs;
        if (prevEnableAccounts === undefined) delete process.env.LUKER_ENABLE_USER_ACCOUNTS;
        else process.env.LUKER_ENABLE_USER_ACCOUNTS = prevEnableAccounts;
        if (prevAllowPrivate === undefined) delete process.env.LUKER_SYNC_ALLOW_PRIVATE_ADDRESSES_FOR_USERS;
        else process.env.LUKER_SYNC_ALLOW_PRIVATE_ADDRESSES_FOR_USERS = prevAllowPrivate;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('createLanMigrationTransferRouter invokes hooks once on normal completion, once on socket abort, and 410s without hooks on unknown token', async () => {
        const starts = [];
        const ends = [];
        const endWaiters = [];
        const waitForEndCount = (count) => {
            if (ends.length >= count) {
                return Promise.resolve();
            }
            return new Promise((resolve) => {
                endWaiters.push({ count, resolve });
            });
        };
        const app = createManagedProtocolApp({
            migrationTransferRouter: createLanMigrationTransferRouter({
                onTransferStart: token => starts.push(token),
                onTransferEnd: (token) => {
                    ends.push(token);
                    for (let i = endWaiters.length - 1; i >= 0; i -= 1) {
                        if (ends.length >= endWaiters[i].count) {
                            const waiter = endWaiters.splice(i, 1)[0];
                            waiter.resolve();
                        }
                    }
                },
            }),
        });
        const server = await listenRealHttpServer(app);
        openServers.push(server);
        const { port } = server.address();

        // Unknown token returns 410 without firing hooks.
        const missingRes = await fetch(`http://127.0.0.1:${port}/api/users/transfer/backup/${'0'.repeat(64)}`);
        expect(missingRes.status).toBe(410);
        expect(starts).toEqual([]);
        expect(ends).toEqual([]);

        // Valid token streams ZIP and triggers start/end once with normalized lowercase token.
        const normalHandle = nextHandle('src-normal');
        seedUserFiles(normalHandle, { settings: { marker: 'normal-ok' } });
        const normalOffer = createLanMigrationOffer({
            handle: normalHandle,
            selection: { settings: true },
            includeGlobalExtensions: false,
        });
        const okRes = await fetch(`http://127.0.0.1:${port}/api/users/transfer/backup/${normalOffer.token.toUpperCase()}`);
        expect(okRes.status).toBe(200);
        const zipBuf = Buffer.from(await okRes.arrayBuffer());
        expect(zipBuf.subarray(0, 2).toString('ascii')).toBe('PK');
        await waitForEndCount(1);
        expect(starts).toEqual([normalOffer.token]);
        expect(ends).toEqual([normalOffer.token]);

        // Second fetch of consumed token returns 410 without firing hooks again.
        const replayRes = await fetch(`http://127.0.0.1:${port}/api/users/transfer/backup/${normalOffer.token}`);
        expect(replayRes.status).toBe(410);
        expect(starts).toEqual([normalOffer.token]);
        expect(ends).toEqual([normalOffer.token]);

        // Aborted mid-stream transfer still invokes onTransferEnd exactly once.
        const bigHandle = nextHandle('src-abort');
        seedUserFiles(bigHandle, { binarySize: 8 * 1024 * 1024 });
        const abortOffer = createLanMigrationOffer({
            handle: bigHandle,
            selection: { characters: true },
            includeGlobalExtensions: false,
        });

        await new Promise((resolve, reject) => {
            const req = http.get(`http://127.0.0.1:${port}/api/users/transfer/backup/${abortOffer.token}`, (res) => {
                expect(res.statusCode).toBe(200);
                res.once('data', () => {
                    req.destroy();
                    resolve();
                });
                res.on('error', () => resolve());
            });
            req.on('error', (err) => {
                if (err?.code === 'ECONNRESET') {
                    resolve();
                } else {
                    reject(err);
                }
            });
        });

        await waitForEndCount(2);
        expect(starts).toEqual([normalOffer.token, abortOffer.token]);
        expect(ends).toEqual([normalOffer.token, abortOffer.token]);

        // Error before headers are sent (no backup category selected throws in createBackupArchive) still triggers onTransferEnd once.
        const emptyOffer = createLanMigrationOffer({
            handle: normalHandle,
            selection: {
                settings: false,
                secrets: false,
                characters: false,
                chats: false,
                lorebooks: false,
                presets: false,
                assets: false,
                extensions: false,
                globalExtensions: false,
                vectors: false,
            },
            includeGlobalExtensions: false,
        });
        const failRes = await fetch(`http://127.0.0.1:${port}/api/users/transfer/backup/${emptyOffer.token}`);
        expect(failRes.status).toBe(500);
        await waitForEndCount(3);
        expect(starts).toEqual([normalOffer.token, abortOffer.token, emptyOffer.token]);
        expect(ends).toEqual([normalOffer.token, abortOffer.token, emptyOffer.token]);
    });

    test('POST /lan-migration/offer ranks Tier 0/1 first, holds top autoSelect or null for Tier-3-only, and skips listener for disallowed non-admin', async () => {
        let interfaces = {
            rmnet0: [{ address: '10.5.6.7', family: 'IPv4', internal: false, cidr: '10.5.6.7/30' }],
            utun4: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
            wlan0: [{ address: '192.168.1.20', family: 'IPv4', internal: false, cidr: '192.168.1.20/24' }],
            tun0: [{ address: '198.18.0.1', family: 'IPv4', internal: false, cidr: '198.18.0.1/30' }],
        };
        jest.spyOn(os, 'networkInterfaces').mockImplementation(() => interfaces);

        const { createHttpServer } = makeFakeServerFactory();
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8000 };
        configureManagedLanListener({
            getCliArgs: () => globalThis.COMMAND_LINE_ARGS,
            createHttpServer,
            getInterfaces: () => interfaces,
            isPermitted: isPrivateSyncPermitted,
        });

        process.env.LUKER_ENABLE_USER_ACCOUNTS = 'true';
        process.env.LUKER_SYNC_ALLOW_PRIVATE_ADDRESSES_FOR_USERS = 'false';

        const adminHandle = nextHandle('admin');
        const targetHandle = nextHandle('target');
        const userHandle = nextHandle('user');
        await storage.setItem(toKey(adminHandle), { handle: adminHandle, name: 'Admin', admin: true, enabled: true });
        await storage.setItem(toKey(targetHandle), { handle: targetHandle, name: 'Target', admin: false, enabled: true });
        await storage.setItem(toKey(userHandle), { handle: userHandle, name: 'User', admin: false, enabled: true });

        let currentHandle = adminHandle;
        const app = buildUserRouterApp(() => ({
            handle: currentHandle,
            admin: currentHandle === adminHandle,
            enabled: true,
        }));

        // Admin targeting another user gets Tier 0/1 ranked first and hold bound to 192.168.1.20.
        const adminRes = await request(app)
            .post('/api/users/lan-migration/offer')
            .set('Host', '127.0.0.1:8000')
            .send({ handle: targetHandle, selection: { settings: true } });
        expect(adminRes.status).toBe(200);
        expect(adminRes.body.token).toMatch(/^[a-f0-9]{64}$/);
        expect(adminRes.body.url).toBe(`http://127.0.0.1:8000/api/users/transfer/backup/${adminRes.body.token}`);
        expect(adminRes.body.candidateDetails).toEqual([
            { url: 'http://192.168.1.20:8000', address: '192.168.1.20', iface: 'wlan0', tier: 'lan', autoSelect: true },
            { url: 'http://100.64.1.2:8000', address: '100.64.1.2', iface: 'utun4', tier: 'deprioritized', autoSelect: false },
        ]);
        expect(adminRes.body.candidateBaseUrls).toEqual(['http://192.168.1.20:8000', 'http://100.64.1.2:8000']);
        expect(adminRes.body.lanListener).toMatchObject({
            mode: 'managed',
            active: true,
            endpoints: [expect.objectContaining({ address: '192.168.1.20', port: 8000, iface: 'wlan0' })],
        });

        await managedLanListener.releaseMigrationHold(adminRes.body.token);

        // Tier-3-only host registers hold with null (no auto-bind, only manual dropdown candidate).
        interfaces = {
            rmnet0: [{ address: '10.5.6.7', family: 'IPv4', internal: false, cidr: '10.5.6.7/30' }],
            utun4: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
        };
        const tier3Res = await request(app)
            .post('/api/users/lan-migration/offer')
            .set('Host', '127.0.0.1:8000')
            .send({ handle: adminHandle, selection: { settings: true } });
        expect(tier3Res.status).toBe(200);
        expect(tier3Res.body.candidateDetails).toEqual([
            { url: 'http://100.64.1.2:8000', address: '100.64.1.2', iface: 'utun4', tier: 'deprioritized', autoSelect: false },
        ]);
        expect(tier3Res.body.lanListener).toEqual({
            mode: 'managed',
            active: false,
            endpoints: [],
            errors: [],
        });

        // Non-admin user when allowPrivateAddressesForUsers is false gets disabled status & empty candidates.
        currentHandle = userHandle;
        interfaces = {
            wlan0: [{ address: '192.168.1.20', family: 'IPv4', internal: false, cidr: '192.168.1.20/24' }],
        };
        const userRes = await request(app)
            .post('/api/users/lan-migration/offer')
            .set('Host', '127.0.0.1:8000')
            .send({ handle: userHandle, selection: { settings: true } });
        expect(userRes.status).toBe(200);
        expect(userRes.body.candidateDetails).toEqual([]);
        expect(userRes.body.candidateBaseUrls).toEqual([]);
        expect(userRes.body.lanListener).toEqual({
            mode: 'disabled',
            active: false,
            endpoints: [],
            errors: [],
        });

        // Single-user mode (enableUserAccounts: false) permits offer and opens managed listener.
        process.env.LUKER_ENABLE_USER_ACCOUNTS = 'false';
        const singleRes = await request(app)
            .post('/api/users/lan-migration/offer')
            .set('Host', '127.0.0.1:8000')
            .send({ handle: userHandle, selection: { settings: true } });
        expect(singleRes.status).toBe(200);
        expect(singleRes.body.lanListener).toMatchObject({
            mode: 'managed',
            active: true,
            endpoints: [expect.objectContaining({ address: '192.168.1.20', port: 8000 })],
        });
        await managedLanListener.releaseMigrationHold(singleRes.body.token);

        // When cliArgs.listen is true, main listener owns LAN serving and managed mode reports 'main'.
        globalThis.COMMAND_LINE_ARGS = { listen: true, port: 8000 };
        const mainRes = await request(app)
            .post('/api/users/lan-migration/offer')
            .set('Host', '127.0.0.1:8000')
            .send({ handle: userHandle, selection: { settings: true } });
        expect(mainRes.status).toBe(200);
        expect(mainRes.body.lanListener).toEqual({
            mode: 'main',
            active: false,
            endpoints: [],
            errors: [],
        });
    });

    test('POST /lan-migration/address enforces validation, ownership/admin/permission authz, and switches to Tier 3 or null', async () => {
        const interfaces = {
            wlan0: [{ address: '192.168.1.20', family: 'IPv4', internal: false, cidr: '192.168.1.20/24' }],
            utun4: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
            rmnet0: [{ address: '10.5.6.7', family: 'IPv4', internal: false, cidr: '10.5.6.7/30' }],
            tun0: [{ address: '198.18.0.1', family: 'IPv4', internal: false, cidr: '198.18.0.1/30' }],
        };
        jest.spyOn(os, 'networkInterfaces').mockImplementation(() => interfaces);

        const { createHttpServer } = makeFakeServerFactory();
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8000 };
        configureManagedLanListener({
            getCliArgs: () => globalThis.COMMAND_LINE_ARGS,
            createHttpServer,
            getInterfaces: () => interfaces,
            isPermitted: isPrivateSyncPermitted,
        });

        process.env.LUKER_ENABLE_USER_ACCOUNTS = 'true';
        process.env.LUKER_SYNC_ALLOW_PRIVATE_ADDRESSES_FOR_USERS = 'true';

        const aliceHandle = nextHandle('alice');
        const bobHandle = nextHandle('bob');
        const adminHandle = nextHandle('admin');
        await storage.setItem(toKey(aliceHandle), { handle: aliceHandle, name: 'Alice', admin: false, enabled: true });
        await storage.setItem(toKey(bobHandle), { handle: bobHandle, name: 'Bob', admin: false, enabled: true });
        await storage.setItem(toKey(adminHandle), { handle: adminHandle, name: 'Admin', admin: true, enabled: true });

        let activeProfile = { handle: aliceHandle, admin: false, enabled: true };
        const app = buildUserRouterApp(() => activeProfile);

        const offerRes = await request(app)
            .post('/api/users/lan-migration/offer')
            .set('Host', '127.0.0.1:8000')
            .send({ handle: aliceHandle, selection: { settings: true } });
        expect(offerRes.status).toBe(200);
        const { token } = offerRes.body;

        // Missing/non-string token or invalid address type -> 400.
        expect((await request(app).post('/api/users/lan-migration/address').send({ address: null })).status).toBe(400);
        expect((await request(app).post('/api/users/lan-migration/address').send({ token: 123, address: null })).status).toBe(400);
        expect((await request(app).post('/api/users/lan-migration/address').send({ token, address: 123 })).status).toBe(400);
        expect((await request(app).post('/api/users/lan-migration/address').send({ token })).status).toBe(400);

        // Public, cellular, and 198.18/15 addresses -> 400.
        for (const badAddress of ['not-an-ip', '203.0.113.9', '10.5.6.7', '198.18.0.1']) {
            const badRes = await request(app)
                .post('/api/users/lan-migration/address')
                .send({ token, address: badAddress });
            expect(badRes.status).toBe(400);
        }

        // Unknown token -> 404.
        expect((await request(app)
            .post('/api/users/lan-migration/address')
            .send({ token: 'f'.repeat(64), address: '100.64.1.2' })).status).toBe(404);

        // Different non-admin user -> 403.
        activeProfile = { handle: bobHandle, admin: false, enabled: true };
        expect((await request(app)
            .post('/api/users/lan-migration/address')
            .send({ token, address: '100.64.1.2' })).status).toBe(403);

        // Owner switches to Tier 3 overlay -> 200 with updated lanListener.
        activeProfile = { handle: aliceHandle, admin: false, enabled: true };
        const tier3Switch = await request(app)
            .post('/api/users/lan-migration/address')
            .send({ token, address: '100.64.1.2' });
        expect(tier3Switch.status).toBe(200);
        expect(tier3Switch.body.lanListener).toMatchObject({
            mode: 'managed',
            active: true,
            endpoints: [expect.objectContaining({ address: '100.64.1.2', port: 8000, iface: 'utun4' })],
        });

        // Admin switches to null -> 200 unbinds.
        activeProfile = { handle: adminHandle, admin: true, enabled: true };
        const clearSwitch = await request(app)
            .post('/api/users/lan-migration/address')
            .send({ token, address: null });
        expect(clearSwitch.status).toBe(200);
        expect(clearSwitch.body.lanListener).toEqual({
            mode: 'managed',
            active: false,
            endpoints: [],
            errors: [],
        });

        // Disallowed non-admin -> 403.
        process.env.LUKER_SYNC_ALLOW_PRIVATE_ADDRESSES_FOR_USERS = 'false';
        activeProfile = { handle: aliceHandle, admin: false, enabled: true };
        expect((await request(app)
            .post('/api/users/lan-migration/address')
            .send({ token, address: '192.168.1.20' })).status).toBe(403);
    });

    test('POST /lan-migration/import downloads via pinned-IP agent bypassing poisoned http.globalAgent and surfaces describeFetchFailure code', async () => {
        const starts = [];
        const ends = [];
        const protocolApp = createManagedProtocolApp({
            migrationTransferRouter: createLanMigrationTransferRouter({
                onTransferStart: token => starts.push(token),
                onTransferEnd: token => ends.push(token),
            }),
        });
        const sourceServer = await listenRealHttpServer(protocolApp, '127.0.0.1', 0);
        openServers.push(sourceServer);
        const sourcePort = sourceServer.address().port;

        const targetHandle = nextHandle('target-user');
        const targetDirs = seedUserFiles(targetHandle, { settings: { imported: false } });
        const targetApp = buildUserRouterApp({ handle: targetHandle, admin: true, enabled: true });
        const targetServer = await listenRealHttpServer(targetApp, '127.0.0.1', 0);
        openServers.push(targetServer);
        const targetPort = targetServer.address().port;

        const sourceHandle = nextHandle('source-user');
        seedUserFiles(sourceHandle, { settings: { imported: true, marker: 'from-lan' } });

        // Poison http.globalAgent so any code relying on globalAgent / requestProxy immediately fails.
        http.globalAgent = {
            createConnection() {
                throw new Error('poisoned http.globalAgent');
            },
            addRequest() {
                throw new Error('poisoned http.globalAgent');
            },
        };

        const clientAgent = new http.Agent({ keepAlive: false });
        try {
            // Test IPv4 literal URL and localhost hostname URL.
            for (const hostPart of [`127.0.0.1:${sourcePort}`, `localhost:${sourcePort}`]) {
                const offer = createLanMigrationOffer({
                    handle: sourceHandle,
                    selection: { settings: true },
                    includeGlobalExtensions: false,
                });
                const importRes = await fetch(`http://127.0.0.1:${targetPort}/api/users/lan-migration/import`, {
                    method: 'POST',
                    agent: clientAgent,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        handle: targetHandle,
                        url: `http://${hostPart}/api/users/transfer/backup/${offer.token}`,
                        selection: { settings: true },
                        mode: 'overwrite',
                    }),
                });
                expect(importRes.status).toBe(200);
                const importedSettings = JSON.parse(fs.readFileSync(path.join(targetDirs.root, 'settings.json'), 'utf8'));
                expect(importedSettings).toEqual({ imported: true, marker: 'from-lan' });
            }

            expect(starts).toHaveLength(2);
            expect(ends).toHaveLength(2);

            // Also verify IPv6 loopback [::1] works cleanly with pinned-IP agent.
            const ipv6Server = await listenRealHttpServer(protocolApp, '::1', 0);
            openServers.push(ipv6Server);
            const ipv6Port = ipv6Server.address().port;
            const ipv6Offer = createLanMigrationOffer({
                handle: sourceHandle,
                selection: { settings: true },
                includeGlobalExtensions: false,
            });
            const ipv6Res = await fetch(`http://127.0.0.1:${targetPort}/api/users/lan-migration/import`, {
                method: 'POST',
                agent: clientAgent,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    handle: targetHandle,
                    url: `http://[::1]:${ipv6Port}/api/users/transfer/backup/${ipv6Offer.token}`,
                    selection: { settings: true },
                    mode: 'overwrite',
                }),
            });
            expect(ipv6Res.status).toBe(200);

            // DNS TOCTOU protection: hostname resolves once during URL validation and is pinned for the HTTP socket.
            const lookupSpy = jest.spyOn(dns, 'lookup')
                .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
                .mockResolvedValue([{ address: '203.0.113.99', family: 4 }]);
            const rebindOffer = createLanMigrationOffer({
                handle: sourceHandle,
                selection: { settings: true },
                includeGlobalExtensions: false,
            });
            const rebindRes = await fetch(`http://127.0.0.1:${targetPort}/api/users/lan-migration/import`, {
                method: 'POST',
                agent: clientAgent,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    handle: targetHandle,
                    url: `http://peer-host.local:${sourcePort}/api/users/transfer/backup/${rebindOffer.token}`,
                    selection: { settings: true },
                    mode: 'overwrite',
                }),
            });
            expect(rebindRes.status).toBe(200);
            expect(lookupSpy).toHaveBeenCalledTimes(1);

            // Tier 3 CGNAT/overlay IP (100.64.0.0/10) is accepted on import while public, 198.18, and link-local/metadata IPs remain rejected.
            for (const rejectedHost of ['203.0.113.9', '8.8.8.8', '198.18.0.1', '169.254.169.254', '169.254.1.1', '[::ffff:169.254.169.254]', '[fe80::1]']) {
                const rejectedRes = await fetch(`http://127.0.0.1:${targetPort}/api/users/lan-migration/import`, {
                    method: 'POST',
                    agent: clientAgent,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        handle: targetHandle,
                        url: `http://${rejectedHost}:${sourcePort}/api/users/transfer/backup/${'a'.repeat(64)}`,
                        selection: { settings: true },
                    }),
                });
                expect(rejectedRes.status).toBe(400);
                expect((await rejectedRes.json()).error).toContain('LAN or localhost address');
            }

            const origCreateConnection = http.Agent.prototype.createConnection;
            const dialedHosts = [];
            const createConnSpy = jest.spyOn(http.Agent.prototype, 'createConnection')
                .mockImplementation(function (options, cb) {
                    dialedHosts.push(options.host);
                    if (options.host === '100.64.1.2') {
                        return net.connect({ ...options, host: '127.0.0.1' }, cb);
                    }
                    return origCreateConnection.call(this, options, cb);
                });
            try {
                const cgnatOffer = createLanMigrationOffer({
                    handle: sourceHandle,
                    selection: { settings: true },
                    includeGlobalExtensions: false,
                });
                const cgnatRes = await fetch(`http://127.0.0.1:${targetPort}/api/users/lan-migration/import`, {
                    method: 'POST',
                    agent: clientAgent,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        handle: targetHandle,
                        url: `http://100.64.1.2:${sourcePort}/api/users/transfer/backup/${cgnatOffer.token}`,
                        selection: { settings: true },
                        mode: 'overwrite',
                    }),
                });
                expect(cgnatRes.status).toBe(200);
                expect(dialedHosts).toContain('100.64.1.2');
            } finally {
                createConnSpy.mockRestore();
            }

            // Unreachable port surfaces actionable describeFetchFailure error code (ECONNREFUSED).
            const probeServer = await listenRealHttpServer(express(), '127.0.0.1', 0);
            const closedPort = probeServer.address().port;
            await closeRealHttpServer(probeServer);

            const failRes = await fetch(`http://127.0.0.1:${targetPort}/api/users/lan-migration/import`, {
                method: 'POST',
                agent: clientAgent,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    handle: targetHandle,
                    url: `http://127.0.0.1:${closedPort}/api/users/transfer/backup/${'a'.repeat(64)}`,
                    selection: { settings: true },
                }),
            });
            expect(failRes.status).toBe(400);
            const failBody = await failRes.json();
            expect(failBody.error).toContain('ECONNREFUSED');
        } finally {
            clientAgent.destroy();
        }
    });

    test('POST /lan-migration/import rejects disallowed non-admin with 403 SYNC_PRIVATE_ADDRESS and permits when allowPrivateAddressesForUsers is true', async () => {
        let sourceHits = 0;
        const protocolApp = createManagedProtocolApp({
            migrationTransferRouter: createLanMigrationTransferRouter({
                onTransferStart: () => { sourceHits += 1; },
            }),
        });
        const sourceServer = await listenRealHttpServer(protocolApp, '127.0.0.1', 0);
        openServers.push(sourceServer);
        const sourcePort = sourceServer.address().port;

        const sourceHandle = nextHandle('src-policy');
        seedUserFiles(sourceHandle, { settings: { imported: true, policy: 'allowed' } });
        const userHandle = nextHandle('user-policy');
        const userDirs = seedUserFiles(userHandle, { settings: { imported: false } });
        await storage.setItem(toKey(userHandle), { handle: userHandle, name: 'Member', admin: false, enabled: true });

        const targetApp = buildUserRouterApp({ handle: userHandle, admin: false, enabled: true });
        process.env.LUKER_ENABLE_USER_ACCOUNTS = 'true';
        process.env.LUKER_SYNC_ALLOW_PRIVATE_ADDRESSES_FOR_USERS = 'false';

        const blockedOffer = createLanMigrationOffer({
            handle: sourceHandle,
            selection: { settings: true },
            includeGlobalExtensions: false,
        });
        const blockedRes = await request(targetApp)
            .post('/api/users/lan-migration/import')
            .send({
                handle: userHandle,
                url: `http://127.0.0.1:${sourcePort}/api/users/transfer/backup/${blockedOffer.token}`,
                selection: { settings: true },
                mode: 'overwrite',
            });
        expect(blockedRes.status).toBe(403);
        expect(blockedRes.body).toEqual({
            error: 'Outbound sync to private addresses is disabled for this account',
            code: 'SYNC_PRIVATE_ADDRESS',
        });
        expect(sourceHits).toBe(0);

        process.env.LUKER_SYNC_ALLOW_PRIVATE_ADDRESSES_FOR_USERS = 'true';
        const allowedRes = await request(targetApp)
            .post('/api/users/lan-migration/import')
            .send({
                handle: userHandle,
                url: `http://127.0.0.1:${sourcePort}/api/users/transfer/backup/${blockedOffer.token}`,
                selection: { settings: true },
                mode: 'overwrite',
            });
        expect(allowedRes.status).toBe(200);
        expect(sourceHits).toBe(1);
        expect(JSON.parse(fs.readFileSync(path.join(userDirs.root, 'settings.json'), 'utf8'))).toEqual({
            imported: true,
            policy: 'allowed',
        });
    });

    test('POST /lan-migration/import aborts in-flight download and cleans up temporary file on client disconnect', async () => {
        let resolveStreaming;
        const streamingStarted = new Promise((resolve) => { resolveStreaming = resolve; });
        let resolveUpstreamClosed;
        const upstreamClosed = new Promise((resolve) => { resolveUpstreamClosed = resolve; });
        const token = 'b'.repeat(64);

        const slowSourceServer = await listenRealHttpServer((req, res) => {
            if (req.url === `/api/users/transfer/backup/${token}`) {
                res.writeHead(200, { 'Content-Type': 'application/zip' });
                res.write(Buffer.alloc(64 * 1024, 0x41), () => {
                    resolveStreaming();
                });
                req.once('close', () => resolveUpstreamClosed());
                res.once('close', () => resolveUpstreamClosed());
                return;
            }
            res.writeHead(404);
            res.end();
        }, '127.0.0.1', 0);
        openServers.push(slowSourceServer);
        const sourcePort = slowSourceServer.address().port;

        const targetHandle = nextHandle('abort-target');
        seedUserFiles(targetHandle, { settings: { ok: true } });
        const targetApp = buildUserRouterApp({ handle: targetHandle, admin: true, enabled: true });
        const targetServer = await listenRealHttpServer(targetApp, '127.0.0.1', 0);
        openServers.push(targetServer);
        const targetPort = targetServer.address().port;

        const payload = JSON.stringify({
            handle: targetHandle,
            url: `http://127.0.0.1:${sourcePort}/api/users/transfer/backup/${token}`,
            selection: { settings: true },
            mode: 'overwrite',
        });

        let resolveTempRemoved;
        const tempRemoved = new Promise((resolve) => { resolveTempRemoved = resolve; });
        const origRm = fs.promises.rm.bind(fs.promises);
        jest.spyOn(fs.promises, 'rm').mockImplementation(async (targetPath, options) => {
            try {
                return await origRm(targetPath, options);
            } finally {
                if (typeof targetPath === 'string' && path.basename(targetPath).startsWith('lan-migration-')) {
                    resolveTempRemoved(targetPath);
                }
            }
        });

        const clientReq = http.request({
            hostname: '127.0.0.1',
            port: targetPort,
            path: '/api/users/lan-migration/import',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            },
        });
        clientReq.on('error', () => {});
        clientReq.end(payload);

        await streamingStarted;
        clientReq.destroy();

        const [, removedPath] = await Promise.all([upstreamClosed, tempRemoved]);
        expect(path.basename(removedPath)).toMatch(/^lan-migration-.*\.zip$/);

        const uploadsDir = path.join(dataRoot, UPLOADS_DIRECTORY);
        const remaining = fs.existsSync(uploadsDir)
            ? fs.readdirSync(uploadsDir).filter(name => name.startsWith('lan-migration-'))
            : [];
        expect(remaining).toEqual([]);
    });
});
