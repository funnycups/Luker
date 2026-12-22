import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import {
    configureManagedLanListener,
    createManagedLanListener,
    createManagedProtocolApp,
    createOfferFailureRateLimiter,
    isIpInCidr,
    managedLanListener,
    resolveListenerMode,
    resolveLocalRouteAddress,
} from '../src/lan-listener.js';
import { getLanAddressCandidates, isManagedLanAddress } from '../src/util.js';

function makeFakeServerFactory({ listenDelayMs = 0, failOnHost = null } = {}) {
    const servers = [];
    const createHttpServer = jest.fn((_app) => {
        const server = new EventEmitter();
        server.listeningHost = null;
        server.listeningPort = null;
        server.closed = false;
        server.closedIdle = false;
        server.closedAll = false;
        server.listenCalls = [];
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
            server.listenCalls.push({ host, port });
            const complete = () => {
                const failure = typeof failOnHost === 'function' ? failOnHost(host, port) : null;
                if (failure) {
                    const err = Object.assign(new Error(failure.message || 'listen failed'), {
                        code: failure.code || 'EADDRINUSE',
                    });
                    server.emit('error', err);
                    return;
                }
                server.listeningHost = host;
                server.listeningPort = port;
                server.emit('listening');
            };
            if (listenDelayMs > 0) {
                const t = setTimeout(complete, listenDelayMs);
                t.unref?.();
            } else {
                Promise.resolve().then(complete);
            }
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
        server.listen({ host, port }, () => {
            resolve(server);
        });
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

describe('isIpInCidr', () => {
    test('matches IPv4 addresses within CIDR and rejects non-matching or malformed inputs', () => {
        expect(isIpInCidr('192.168.1.50', '192.168.1.10/24')).toBe(true);
        expect(isIpInCidr('100.64.5.1', '100.64.0.0/10')).toBe(true);
        expect(isIpInCidr('10.20.30.5', '192.168.1.10/24')).toBe(false);
        expect(isIpInCidr('::1', '192.168.1.0/24')).toBe(false);
        expect(isIpInCidr('192.168.1.1', 'fe80::/10')).toBe(false);
        expect(isIpInCidr('invalid-ip', '192.168.1.0/24')).toBe(false);
        expect(isIpInCidr('192.168.1.1', 'not-a-cidr')).toBe(false);
        expect(isIpInCidr('', '192.168.1.0/24')).toBe(false);
        expect(isIpInCidr(null, '192.168.1.0/24')).toBe(false);
    });
});

describe('resolveLocalRouteAddress', () => {
    const sampleInterfaces = {
        wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
        rndis0: [{ address: '192.168.42.129', family: 'IPv4', internal: false, cidr: '192.168.42.129/24' }],
        wg0: [{ address: '10.8.0.2', family: 'IPv4', internal: false, cidr: '10.8.0.2/24' }],
        utun4: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
        rmnet0: [{ address: '10.5.6.7', family: 'IPv4', internal: false, cidr: '10.5.6.7/30' }],
        tun0: [{ address: '198.18.0.1', family: 'IPv4', internal: false, cidr: '198.18.0.1/30' }],
        pub0: [{ address: '203.0.113.9', family: 'IPv4', internal: false, cidr: '203.0.113.9/24' }],
        lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }],
    };

    test('accepts Tier 0 and Tier 1 routed addresses even across subnets', async () => {
        await expect(resolveLocalRouteAddress('192.168.99.5', 8000, sampleInterfaces, async () => '192.168.1.10')).resolves.toEqual({
            address: '192.168.1.10',
            iface: 'wlan0',
            cidr: '192.168.1.10/24',
            tier: 'lan',
        });
        await expect(resolveLocalRouteAddress('172.16.0.9', 8000, sampleInterfaces, async () => '192.168.42.129')).resolves.toEqual({
            address: '192.168.42.129',
            iface: 'rndis0',
            cidr: '192.168.42.129/24',
            tier: 'private',
        });
    });

    test('falls back to on-link managed LAN interfaces when tunnel or cellular default routes override OS route probing', async () => {
        const expectedWlan = {
            address: '192.168.1.10',
            iface: 'wlan0',
            cidr: '192.168.1.10/24',
            tier: 'lan',
        };
        await expect(resolveLocalRouteAddress('192.168.1.50', 8000, sampleInterfaces, async () => '198.18.0.1')).resolves.toEqual(expectedWlan);
        await expect(resolveLocalRouteAddress('192.168.1.50', 8000, sampleInterfaces, async () => '10.8.0.2')).resolves.toEqual(expectedWlan);
        await expect(resolveLocalRouteAddress('192.168.1.50', 8000, sampleInterfaces, async () => '100.64.1.2')).resolves.toEqual(expectedWlan);
        await expect(resolveLocalRouteAddress('192.168.1.50', 8000, sampleInterfaces, async () => '10.5.6.7')).resolves.toEqual(expectedWlan);
        await expect(resolveLocalRouteAddress('192.168.1.50', 8000, sampleInterfaces, async () => null)).resolves.toEqual(expectedWlan);
        await expect(resolveLocalRouteAddress('192.168.1.50', 8000, sampleInterfaces, async () => { throw new Error('ENETUNREACH'); })).resolves.toEqual(expectedWlan);
        // Even if an off-link private adapter won the probe, an attached on-link CIDR wins for that subnet.
        await expect(resolveLocalRouteAddress('192.168.1.50', 8000, sampleInterfaces, async () => '192.168.42.129')).resolves.toEqual(expectedWlan);
    });

    test('rejects off-link Tier 3 default routes when no local interface is on-link while accepting on-link CIDR and 100.64/10 overlay matches', async () => {
        await expect(resolveLocalRouteAddress('192.168.99.50', 8000, sampleInterfaces, async () => '10.8.0.2')).resolves.toBeNull();
        await expect(resolveLocalRouteAddress('10.8.0.5', 8000, sampleInterfaces, async () => '10.8.0.2')).resolves.toEqual({
            address: '10.8.0.2',
            iface: 'wg0',
            cidr: '10.8.0.2/24',
            tier: 'deprioritized',
        });
        await expect(resolveLocalRouteAddress('10.8.0.5', 8000, sampleInterfaces, async () => '198.18.0.1')).resolves.toEqual({
            address: '10.8.0.2',
            iface: 'wg0',
            cidr: '10.8.0.2/24',
            tier: 'deprioritized',
        });
        await expect(resolveLocalRouteAddress('100.64.9.9', 8000, sampleInterfaces, async () => '100.64.1.2')).resolves.toEqual({
            address: '100.64.1.2',
            iface: 'utun4',
            cidr: null,
            tier: 'deprioritized',
        });
        await expect(resolveLocalRouteAddress('192.168.99.50', 8000, sampleInterfaces, async () => '100.64.1.2')).resolves.toBeNull();
    });

    test('rejects off-link cellular WAN, 198.18/15, public IPv4, loopback, and invalid target inputs', async () => {
        await expect(resolveLocalRouteAddress('192.168.99.50', 8000, sampleInterfaces, async () => '10.5.6.7')).resolves.toBeNull();
        await expect(resolveLocalRouteAddress('192.168.99.50', 8000, sampleInterfaces, async () => '198.18.0.1')).resolves.toBeNull();
        await expect(resolveLocalRouteAddress('203.0.113.10', 8000, sampleInterfaces, async () => '203.0.113.9')).resolves.toBeNull();
        await expect(resolveLocalRouteAddress('127.0.0.1', 8000, sampleInterfaces, async () => '127.0.0.1')).resolves.toBeNull();
        await expect(resolveLocalRouteAddress('not-an-ip', 8000, sampleInterfaces, async () => '192.168.1.10')).resolves.toBeNull();
        await expect(resolveLocalRouteAddress('192.168.1.50', 0, sampleInterfaces, async () => '192.168.1.10')).resolves.toBeNull();
    });

    test('default UDP route probe handles loopback and invalid ports without leaking sockets', async () => {
        await expect(resolveLocalRouteAddress('127.0.0.1', 8000)).resolves.toBeNull();
        await expect(resolveLocalRouteAddress('192.168.1.50', -1)).resolves.toBeNull();
    });
});

describe('createManagedProtocolApp', () => {
    const openServers = [];

    afterEach(async () => {
        while (openServers.length) {
            await closeRealHttpServer(openServers.pop());
        }
    });

    test('mounts sync protocol router without migration router, omits x-powered-by, and returns 404 for unknown routes', async () => {
        const syncRouter = express.Router();
        syncRouter.get('/health', (_req, res) => res.json({ ok: true, protocol: 2 }));
        const app = createManagedProtocolApp({ syncProtocolRouter: syncRouter });
        const server = await listenRealHttpServer(app);
        openServers.push(server);
        const { port } = server.address();

        const health = await fetch(`http://127.0.0.1:${port}/api/sync/v1/health`);
        expect(health.status).toBe(200);
        expect(health.headers.get('x-powered-by')).toBeNull();
        expect(await health.json()).toEqual({ ok: true, protocol: 2 });

        const root = await fetch(`http://127.0.0.1:${port}/`);
        expect(root.status).toBe(404);
        expect(root.headers.get('x-powered-by')).toBeNull();

        const backends = await fetch(`http://127.0.0.1:${port}/api/sync/v1/backends`);
        expect(backends.status).toBe(404);

        const transfer = await fetch(`http://127.0.0.1:${port}/api/users/transfer/backup/tok123`);
        expect(transfer.status).toBe(404);
    });

    test('rate limiter allows unlimited 200 offers, throttles 401/404/410/412 failures regardless of X-Forwarded-For, and resets on 200', async () => {
        let nextOfferStatus = 200;
        let nextTransferStatus = 410;
        const syncRouter = express.Router();
        syncRouter.post('/session/offer', (_req, res) => {
            res.status(nextOfferStatus).json({ status: nextOfferStatus });
        });
        const migrationRouter = express.Router();
        migrationRouter.get('/transfer/backup/:token', (_req, res) => {
            res.status(nextTransferStatus).json({ status: nextTransferStatus });
        });

        const app = createManagedProtocolApp({
            syncProtocolRouter: syncRouter,
            migrationTransferRouter: migrationRouter,
            rateLimitPoints: 4,
            rateLimitDurationSec: 60,
        });
        const server = await listenRealHttpServer(app);
        openServers.push(server);
        const { port } = server.address();

        for (let i = 0; i < 6; i++) {
            const res = await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, { method: 'POST' });
            expect(res.status).toBe(200);
        }

        // 3 mixed failures before a 200 reset
        nextOfferStatus = 401;
        expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '10.0.0.1' },
        })).status).toBe(401);

        nextOfferStatus = 404;
        expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '10.0.0.2' },
        })).status).toBe(404);

        nextOfferStatus = 412;
        expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '10.0.0.3' },
        })).status).toBe(412);

        // 200 resets the IP bucket
        nextOfferStatus = 200;
        expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, { method: 'POST' })).status).toBe(200);

        // Now 4 failures across offer and migration transfer exhaust points = 4
        nextOfferStatus = 401;
        expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '203.0.113.1' },
        })).status).toBe(401);

        nextOfferStatus = 404;
        expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '203.0.113.2' },
        })).status).toBe(404);

        nextTransferStatus = 410;
        expect((await fetch(`http://127.0.0.1:${port}/api/users/transfer/backup/deadbeef`, {
            headers: { 'X-Forwarded-For': '203.0.113.3' },
        })).status).toBe(410);

        nextOfferStatus = 412;
        expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '203.0.113.4' },
        })).status).toBe(412);

        const blockedOffer = await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '203.0.113.5' },
        });
        expect(blockedOffer.status).toBe(429);
        expect(Number(blockedOffer.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
        expect(await blockedOffer.json()).toEqual({
            error: 'Too many failed attempts. Try again later.',
            code: 'RATE_LIMITED',
        });

        const blockedTransfer = await fetch(`http://127.0.0.1:${port}/api/users/transfer/backup/deadbeef`, {
            headers: { 'X-Forwarded-For': '203.0.113.6' },
        });
        expect(blockedTransfer.status).toBe(429);
        expect(Number(blockedTransfer.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    });
});

describe('real socket coexistence', () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length) {
            await cleanups.pop()();
        }
    });

    test('coexists with 127.0.0.1 main server on the same port and isolates protocol routes', async () => {
        const mainApp = express();
        mainApp.get('/', (_req, res) => res.status(200).send('main-ok'));
        const mainServer = await listenRealHttpServer(mainApp, '127.0.0.1', 0);
        cleanups.push(() => closeRealHttpServer(mainServer));
        const port = mainServer.address().port;

        const mainRes = await fetch(`http://127.0.0.1:${port}/`);
        expect(mainRes.status).toBe(200);
        expect(await mainRes.text()).toBe('main-ok');

        const realLan = getLanAddressCandidates().find(c => isManagedLanAddress(c.address));
        if (!realLan) {
            return;
        }

        const syncRouter = express.Router();
        syncRouter.get('/health', (_req, res) => res.json({ ok: true, protocol: 2 }));
        const migrationRouter = express.Router();
        migrationRouter.get('/transfer/backup/:token', (req, res) => res.json({ token: req.params.token }));

        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port, ssl: false }),
            createProtocolApp: () => createManagedProtocolApp({
                syncProtocolRouter: syncRouter,
                migrationTransferRouter: migrationRouter,
            }),
        });
        cleanups.push(() => listener.dispose());

        const status = await listener.registerPairingHold({
            peerId: 'alice@peer1',
            handle: 'alice',
            address: realLan.address,
            ttlMs: 60000,
        });
        expect(status.mode).toBe('managed');
        expect(status.active).toBe(true);
        expect(status.endpoints).toEqual([
            {
                url: `http://${realLan.address}:${port}`,
                address: realLan.address,
                port,
                iface: realLan.iface,
            },
        ]);

        const [mainAfter, healthRes, rootLanRes, backendsLanRes, migrationRes] = await Promise.all([
            fetch(`http://127.0.0.1:${port}/`),
            fetch(`http://${realLan.address}:${port}/api/sync/v1/health`),
            fetch(`http://${realLan.address}:${port}/`),
            fetch(`http://${realLan.address}:${port}/api/sync/v1/backends`),
            fetch(`http://${realLan.address}:${port}/api/users/transfer/backup/tok99`),
        ]);

        expect(mainAfter.status).toBe(200);
        expect(await mainAfter.text()).toBe('main-ok');

        expect(healthRes.status).toBe(200);
        expect(healthRes.headers.get('x-powered-by')).toBeNull();
        expect(await healthRes.json()).toEqual({ ok: true, protocol: 2 });

        expect(rootLanRes.status).toBe(404);
        expect(rootLanRes.headers.get('x-powered-by')).toBeNull();

        expect(backendsLanRes.status).toBe(404);
        expect(backendsLanRes.headers.get('x-powered-by')).toBeNull();

        expect(migrationRes.status).toBe(200);
        expect(await migrationRes.json()).toEqual({ token: 'tok99' });

        await listener.releasePairingHold('alice@peer1');
        expect(listener.getStatus().active).toBe(false);
        await expect(fetch(`http://${realLan.address}:${port}/api/sync/v1/health`)).rejects.toThrow();
    });
});

describe('createManagedLanListener demand lifecycle and guards', () => {
    const instances = [];

    afterEach(async () => {
        jest.useRealTimers();
        while (instances.length) {
            await instances.pop().dispose();
        }
    });

    test('returns mode main when listen is true and never creates managed servers', async () => {
        const { createHttpServer, servers } = makeFakeServerFactory();
        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: true, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
            }),
            listOwners: async () => [{ handle: 'alice', userRoot: '/tmp/alice' }],
            readRegistry: async () => ({
                backends: {
                    p1: { kind: 'lan', lan: { peerId: 'p1', peerBaseUrl: 'http://192.168.1.50:8001', syncSecret: 'a'.repeat(64) } },
                },
            }),
            isPermitted: async () => true,
        });
        instances.push(listener);

        const status = await listener.registerPairingHold({ peerId: 'p2', handle: 'alice', address: '192.168.1.10' });
        expect(status).toEqual({ mode: 'main', active: false, endpoints: [], errors: [] });
        expect(await listener.reconcile()).toEqual({ mode: 'main', active: false, endpoints: [], errors: [] });
        expect(await listener.getStatusForOwner({ handle: 'alice' })).toEqual({ mode: 'main', active: false, endpoints: [], errors: [] });
        expect(listener.getBoundUrls()).toEqual([]);
        expect(servers).toHaveLength(0);
    });

    test('returns mode disabled with zero binds when cliArgs is missing or port <= 0', async () => {
        const { createHttpServer, servers } = makeFakeServerFactory();
        let currentCliArgs = undefined;
        const listener = createManagedLanListener({
            getCliArgs: () => currentCliArgs,
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
            }),
        });
        instances.push(listener);

        expect(await listener.reconcile()).toEqual({ mode: 'disabled', active: false, endpoints: [], errors: [] });
        currentCliArgs = { listen: false, port: 0 };
        expect(await listener.reconcile()).toEqual({ mode: 'disabled', active: false, endpoints: [], errors: [] });
        currentCliArgs = { listen: false, port: -5 };
        expect(await listener.reconcile()).toEqual({ mode: 'disabled', active: false, endpoints: [], errors: [] });
        currentCliArgs = { listen: false, port: Number.NaN };
        expect(await listener.reconcile()).toEqual({ mode: 'disabled', active: false, endpoints: [], errors: [] });
        expect(servers).toHaveLength(0);
    });

    test('unconfigured managedLanListener singleton is a safe no-op and configureManagedLanListener activates it', async () => {
        expect(managedLanListener.getStatus()).toEqual({ mode: 'disabled', active: false, endpoints: [], errors: [] });
        expect(managedLanListener.getBoundUrls()).toEqual([]);
        expect(await managedLanListener.reconcile()).toEqual({ mode: 'disabled', active: false, endpoints: [], errors: [] });
        expect(await managedLanListener.getStatusForOwner(null)).toEqual({ mode: 'disabled', active: false, endpoints: [], errors: [] });
        expect(await managedLanListener.registerPairingHold({ peerId: 'p1', handle: 'a', address: '192.168.1.1' })).toEqual({
            mode: 'disabled', active: false, endpoints: [], errors: [],
        });
        expect(await managedLanListener.selectPairingHoldAddress({ peerId: 'p1', handle: 'a', address: '192.168.1.1' })).toMatchObject({
            ok: false, status: 404, code: 'HOLD_NOT_FOUND',
        });
        expect(await managedLanListener.selectMigrationHoldAddress({ token: 't1', callerHandle: 'a', isAdmin: false, address: null })).toMatchObject({
            ok: false, status: 404, code: 'HOLD_NOT_FOUND',
        });
        const hold = await managedLanListener.acquireAcceptHold({ peerBaseUrl: 'http://192.168.1.50:8000' });
        expect(hold.address).toBeNull();
        expect(hold.error).toBeNull();
        await hold.release();
        managedLanListener.markMigrationInFlight('t1');
        await managedLanListener.releasePairingHold('p1');
        await managedLanListener.releaseMigrationHold('t1');
        await managedLanListener.dispose();

        const { createHttpServer } = makeFakeServerFactory();
        const configured = configureManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
            }),
        });
        instances.push(configured);
        await managedLanListener.registerPairingHold({ peerId: 'p1', handle: 'alice', address: '192.168.1.10' });
        expect(managedLanListener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);
        await managedLanListener.dispose();
        expect(managedLanListener.getBoundUrls()).toEqual([]);
    });

    test('pairingHold switches IP, validates inputs/ownership, closes gracefully on unbind, and closes on expiry timer', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
        const { createHttpServer, servers } = makeFakeServerFactory();
        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
                ap0: [{ address: '192.168.43.1', family: 'IPv4', internal: false, cidr: '192.168.43.1/24' }],
                rmnet0: [{ address: '10.5.6.7', family: 'IPv4', internal: false, cidr: '10.5.6.7/30' }],
                clash0: [{ address: '198.18.0.1', family: 'IPv4', internal: false, cidr: '198.18.0.1/30' }],
                pub0: [{ address: '203.0.113.9', family: 'IPv4', internal: false, cidr: '203.0.113.9/24' }],
            }),
        });
        instances.push(listener);

        let status = await listener.registerPairingHold({
            peerId: 'alice@p1',
            handle: 'alice',
            address: '192.168.1.10',
            ttlMs: 5000,
        });
        expect(status.active).toBe(true);
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);
        expect(servers).toHaveLength(1);

        // Wrong user -> 403
        expect(await listener.selectPairingHoldAddress({
            peerId: 'alice@p1',
            handle: 'bob',
            address: '192.168.43.1',
        })).toMatchObject({ ok: false, status: 403 });

        // Unknown peerId -> 404
        expect(await listener.selectPairingHoldAddress({
            peerId: 'alice@unknown',
            handle: 'alice',
            address: '192.168.43.1',
        })).toMatchObject({ ok: false, status: 404 });

        // Disallowed IPs -> 400
        for (const badIp of ['not-an-ip', '127.0.0.1', '203.0.113.9', '10.5.6.7', '198.18.0.1']) {
            expect(await listener.selectPairingHoldAddress({
                peerId: 'alice@p1',
                handle: 'alice',
                address: badIp,
            })).toMatchObject({ ok: false, status: 400 });
        }

        // Valid switch -> binds new IP and stream-safe closes old socket
        const switched = await listener.selectPairingHoldAddress({
            peerId: 'alice@p1',
            handle: 'alice',
            address: '192.168.43.1',
        });
        expect(switched.ok).toBe(true);
        expect(switched.status.endpoints.map(e => e.address)).toEqual(['192.168.43.1']);
        expect(servers[0].close).toHaveBeenCalledTimes(1);
        expect(servers[0].closeIdleConnections).toHaveBeenCalledTimes(1);
        expect(servers[0].closeAllConnections).not.toHaveBeenCalled();

        // Switch to null -> closes socket without removing hold
        const cleared = await listener.selectPairingHoldAddress({
            peerId: 'alice@p1',
            handle: 'alice',
            address: null,
        });
        expect(cleared.ok).toBe(true);
        expect(cleared.status.active).toBe(false);
        expect(servers[1].close).toHaveBeenCalledTimes(1);
        expect(servers[1].closeIdleConnections).toHaveBeenCalledTimes(1);

        // Re-select and let expiry timer close socket
        const rebound = await listener.selectPairingHoldAddress({
            peerId: 'alice@p1',
            handle: 'alice',
            address: '192.168.1.10',
        });
        expect(rebound.ok).toBe(true);
        expect(listener.getStatus().active).toBe(true);

        await jest.advanceTimersByTimeAsync(5000);
        expect(listener.getStatus().active).toBe(false);
        expect(servers[2].close).toHaveBeenCalledTimes(1);
        expect(servers[2].closeIdleConnections).toHaveBeenCalledTimes(1);
        expect(servers[2].closeAllConnections).not.toHaveBeenCalled();

        // Hold expired -> 404
        expect(await listener.selectPairingHoldAddress({
            peerId: 'alice@p1',
            handle: 'alice',
            address: '192.168.1.10',
        })).toMatchObject({ ok: false, status: 404 });

        // Re-register & releasePairingHold closes socket, dispose uses closeAllConnections
        await listener.registerPairingHold({ peerId: 'alice@p2', handle: 'alice', address: '192.168.1.10', ttlMs: 60000 });
        expect(listener.getStatus().active).toBe(true);
        status = await listener.releasePairingHold('alice@p2');
        expect(status.active).toBe(false);
        expect(servers[3].closeIdleConnections).toHaveBeenCalledTimes(1);
        expect(servers[3].closeAllConnections).not.toHaveBeenCalled();

        await listener.registerPairingHold({ peerId: 'alice@p3', handle: 'alice', address: '192.168.1.10', ttlMs: 60000 });
        expect(listener.getStatus().active).toBe(true);
        await listener.dispose();
        expect(servers[4].close).toHaveBeenCalledTimes(1);
        expect(servers[4].closeAllConnections).toHaveBeenCalledTimes(1);
    });

    test('serializes concurrent hold mutations overlapping slow async listen with zero orphaned sockets', async () => {
        const { createHttpServer, servers } = makeFakeServerFactory({ listenDelayMs: 25 });
        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
                ap0: [{ address: '192.168.43.1', family: 'IPv4', internal: false, cidr: '192.168.43.1/24' }],
            }),
        });
        instances.push(listener);

        const p1 = listener.registerPairingHold({ peerId: 'alice@p1', handle: 'alice', address: '192.168.1.10' });
        const p2 = listener.selectPairingHoldAddress({ peerId: 'alice@p1', handle: 'alice', address: '192.168.43.1' });
        const [, switchResult] = await Promise.all([p1, p2]);

        expect(switchResult.ok).toBe(true);
        expect(listener.getBoundUrls()).toEqual(['http://192.168.43.1:8000']);
        expect(servers).toHaveLength(2);
        expect(servers[0].closed).toBe(true);
        expect(servers[0].closedIdle).toBe(true);
        expect(servers[1].closed).toBe(false);

        const p3 = listener.registerPairingHold({ peerId: 'alice@p2', handle: 'alice', address: '192.168.1.10' });
        const p4 = listener.releasePairingHold('alice@p2');
        await Promise.all([p3, p4]);
        expect(listener.getBoundUrls()).toEqual(['http://192.168.43.1:8000']);
        expect(servers[2].closed).toBe(true);
    });

    test('host with only Tier 3 overlay and cellular binds nothing on null hold and allows manual Tier 3 selection', async () => {
        const { createHttpServer } = makeFakeServerFactory();
        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wg0: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
                rmnet0: [{ address: '10.5.6.7', family: 'IPv4', internal: false, cidr: '10.5.6.7/30' }],
            }),
        });
        instances.push(listener);

        const initial = await listener.registerPairingHold({
            peerId: 'alice@p1',
            handle: 'alice',
            address: null,
        });
        expect(initial.active).toBe(false);
        expect(initial.endpoints).toEqual([]);

        const cellular = await listener.selectPairingHoldAddress({
            peerId: 'alice@p1',
            handle: 'alice',
            address: '10.5.6.7',
        });
        expect(cellular).toMatchObject({ ok: false, status: 400 });

        const manual = await listener.selectPairingHoldAddress({
            peerId: 'alice@p1',
            handle: 'alice',
            address: '100.64.1.2',
        });
        expect(manual.ok).toBe(true);
        expect(manual.status.active).toBe(true);
        expect(manual.status.endpoints.map(e => e.address)).toEqual(['100.64.1.2']);
    });

    test('acceptHold binds routed Tier 0/1 or on-link/CGNAT Tier 3 IP, skips off-link Tier 3, and reports bind errors', async () => {
        let routedIp = '192.168.1.10';
        let failBind = false;
        const { createHttpServer, servers } = makeFakeServerFactory({
            failOnHost: (host) => (failBind ? { code: 'EADDRINUSE', message: `${host} in use` } : null),
        });
        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
                wg0: [{ address: '10.8.0.2', family: 'IPv4', internal: false, cidr: '10.8.0.2/24' }],
                utun4: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
            }),
            resolveRoute: (ip, port, ifaces) => resolveLocalRouteAddress(ip, port, ifaces, async () => routedIp),
        });
        instances.push(listener);

        // Tier 0 routed
        const h1 = await listener.acquireAcceptHold({ peerBaseUrl: 'http://192.168.1.50:8001' });
        expect(h1.address).toBe('192.168.1.10');
        expect(h1.error).toBeNull();
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);
        await h1.release();
        expect(listener.getBoundUrls()).toEqual([]);
        expect(servers[0].closeIdleConnections).toHaveBeenCalledTimes(1);

        // Tunnel default route hijacking an on-link LAN peer still binds the on-link LAN interface
        routedIp = '10.8.0.2';
        const h2OnLink = await listener.acquireAcceptHold({ peerBaseUrl: 'http://192.168.1.50:8001' });
        expect(h2OnLink.address).toBe('192.168.1.10');
        expect(h2OnLink.error).toBeNull();
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);
        await h2OnLink.release();
        expect(listener.getBoundUrls()).toEqual([]);

        // Off-link Tier 3 default route rejected when no local interface is on-link
        const h2 = await listener.acquireAcceptHold({ peerBaseUrl: 'http://192.168.99.50:8001' });
        expect(h2.address).toBeNull();
        expect(h2.error).toBeNull();
        await h2.release();
        expect(listener.getBoundUrls()).toEqual([]);

        // On-link Tier 3 accepted
        const h3 = await listener.acquireAcceptHold({ peerBaseUrl: 'http://10.8.0.5:8001' });
        expect(h3.address).toBe('10.8.0.2');
        expect(h3.error).toBeNull();
        await h3.release();

        // 100.64/10 Tier 3 accepted
        routedIp = '100.64.1.2';
        const h4 = await listener.acquireAcceptHold({ peerBaseUrl: 'http://100.64.9.9:8001' });
        expect(h4.address).toBe('100.64.1.2');
        expect(h4.error).toBeNull();
        await h4.release();

        // Bind error surfaced cleanly
        routedIp = '192.168.1.10';
        failBind = true;
        const h5 = await listener.acquireAcceptHold({ peerBaseUrl: 'http://192.168.1.50:8001' });
        expect(h5.address).toBeNull();
        expect(h5.error).toMatchObject({ address: '192.168.1.10', port: 8000, code: 'EADDRINUSE' });
        await h5.release();
        expect(listener.getStatus().errors).toEqual([]);
    });

    test('migrationHold stays alive while in flight past TTL, closes on release, and enforces caller/admin authorization', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
        const { createHttpServer, servers } = makeFakeServerFactory();
        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
                ap0: [{ address: '192.168.43.1', family: 'IPv4', internal: false, cidr: '192.168.43.1/24' }],
            }),
        });
        instances.push(listener);

        await listener.registerMigrationHold({
            token: 'mig-tok-1',
            callerHandle: 'alice',
            targetHandle: 'alice',
            address: '192.168.1.10',
            ttlMs: 1000,
        });
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);

        // Cross-user non-admin blocked with 403
        expect(await listener.selectMigrationHoldAddress({
            token: 'mig-tok-1',
            callerHandle: 'bob',
            isAdmin: false,
            address: '192.168.43.1',
        })).toMatchObject({ ok: false, status: 403 });

        // Unknown token -> 404, invalid IP -> 400
        expect(await listener.selectMigrationHoldAddress({
            token: 'missing-tok',
            callerHandle: 'alice',
            isAdmin: false,
            address: '192.168.43.1',
        })).toMatchObject({ ok: false, status: 404 });
        expect(await listener.selectMigrationHoldAddress({
            token: 'mig-tok-1',
            callerHandle: 'alice',
            isAdmin: false,
            address: '203.0.113.9',
        })).toMatchObject({ ok: false, status: 400 });

        // Admin succeeds
        const adminSwitch = await listener.selectMigrationHoldAddress({
            token: 'mig-tok-1',
            callerHandle: 'admin',
            isAdmin: true,
            address: '192.168.43.1',
        });
        expect(adminSwitch.ok).toBe(true);
        expect(listener.getBoundUrls()).toEqual(['http://192.168.43.1:8000']);

        // Mark in-flight and advance beyond TTL -> remains active
        listener.markMigrationInFlight('mig-tok-1');
        await jest.advanceTimersByTimeAsync(5000);
        expect(listener.getStatus().active).toBe(true);
        expect(listener.getBoundUrls()).toEqual(['http://192.168.43.1:8000']);

        // Release closes socket cleanly
        await listener.releaseMigrationHold('mig-tok-1');
        expect(listener.getStatus().active).toBe(false);
        expect(servers[1].close).toHaveBeenCalledTimes(1);
        expect(servers[1].closeIdleConnections).toHaveBeenCalledTimes(1);
        expect(servers[1].closeAllConnections).not.toHaveBeenCalled();
    });

    test('persisted LAN backends enforce on-link CIDR gating, V1 auto-bind, loopback exclusion, and owner permissions', async () => {
        const { createHttpServer, servers } = makeFakeServerFactory();
        let currentInterfaces = {
            wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
            wg0: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
        };
        let currentOwners = [{ handle: 'alice', userRoot: '/u/alice' }];
        let currentRegistries = {
            '/u/alice': {
                backends: {
                    p1: {
                        kind: 'lan',
                        lan: { peerId: 'p1', peerBaseUrl: 'http://192.168.1.50:8001', syncSecret: 'a'.repeat(64) },
                    },
                },
            },
        };
        let permitted = true;

        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => currentInterfaces,
            listOwners: async () => currentOwners,
            readRegistry: async ({ userRoot }) => currentRegistries[userRoot] ?? { backends: {} },
            isPermitted: async () => permitted,
            lookupHost: async (host) => (host === 'home-peer.local' ? '192.168.1.50' : null),
        });
        instances.push(listener);

        // Same-subnet peer auto-binds 192.168.1.10
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);

        // Moving to cafe Wi-Fi unbinds 192.168.1.10 and does NOT bind 10.20.30.5
        currentInterfaces = {
            wlan0: [{ address: '10.20.30.5', family: 'IPv4', internal: false, cidr: '10.20.30.5/24' }],
            wg0: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
        };
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual([]);
        expect(servers[0].closeIdleConnections).toHaveBeenCalledTimes(1);

        // Return home with hostname peer
        currentInterfaces = {
            wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
            wg0: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
        };
        currentRegistries['/u/alice'].backends.p1.lan.peerBaseUrl = 'http://home-peer.local:8001';
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);

        // Unresolvable hostname peer binds nothing cleanly
        currentRegistries['/u/alice'].backends.p1.lan.peerBaseUrl = 'http://missing-peer.local:8001';
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual([]);

        // Paired 100.64/10 overlay peer binds local 100.64/10 interface
        currentRegistries['/u/alice'].backends.p1.lan.peerBaseUrl = 'http://100.64.9.9:8001';
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual(['http://100.64.1.2:8000']);

        // V1-migrated backend with empty peerBaseUrl binds top Tier 0/1 candidate (NOT Tier 3)
        currentRegistries['/u/alice'].backends.p1.lan.peerBaseUrl = '';
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);

        // When only Tier 3 exists, V1-migrated backend binds nothing
        currentInterfaces = {
            wg0: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
        };
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual([]);

        // Restore wlan0; non-permitted owner binds nothing and getStatusForOwner returns disabled
        currentInterfaces = {
            wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
        };
        permitted = false;
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual([]);
        expect(await listener.getStatusForOwner(currentOwners[0])).toEqual({
            mode: 'disabled', active: false, endpoints: [], errors: [],
        });

        // Permitted again + loopback-only peer -> binds nothing
        permitted = true;
        currentRegistries['/u/alice'].backends.p1.lan.peerBaseUrl = 'http://127.0.0.1:8001';
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual([]);

        // Non-loopback peer binds, removing last backend unbinds
        currentRegistries['/u/alice'].backends.p1.lan.peerBaseUrl = 'http://192.168.1.50:8001';
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);
        currentRegistries['/u/alice'].backends = {};
        await listener.reconcile();
        expect(listener.getBoundUrls()).toEqual([]);
    });

    test('supports HTTPS mode reading certPath, keyPath, and keyPassphrase', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'luker-lan-ssl-'));
        try {
            const certPath = path.join(tmpDir, 'cert.pem');
            const keyPath = path.join(tmpDir, 'key.pem');
            await fs.writeFile(certPath, 'FAKE-CERT');
            await fs.writeFile(keyPath, 'FAKE-KEY');

            const { createHttpServer: createHttpsServer, servers } = makeFakeServerFactory();
            const capturedSslOptions = [];
            const wrappedHttps = (sslOptions, app) => {
                capturedSslOptions.push(sslOptions);
                return createHttpsServer(app);
            };

            const listener = createManagedLanListener({
                getCliArgs: () => ({
                    listen: false,
                    port: 8443,
                    ssl: true,
                    certPath,
                    keyPath,
                    keyPassphrase: 'secret',
                }),
                createHttpsServer: wrappedHttps,
                getInterfaces: () => ({
                    wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
                }),
            });
            instances.push(listener);

            const status = await listener.registerPairingHold({
                peerId: 'alice@p1',
                handle: 'alice',
                address: '192.168.1.10',
            });
            expect(status.endpoints).toEqual([
                {
                    url: 'https://192.168.1.10:8443',
                    address: '192.168.1.10',
                    port: 8443,
                    iface: 'wlan0',
                },
            ]);
            expect(servers).toHaveLength(1);
            expect(capturedSslOptions).toHaveLength(1);
            expect(capturedSslOptions[0].cert.toString()).toBe('FAKE-CERT');
            expect(capturedSslOptions[0].key.toString()).toBe('FAKE-KEY');
            expect(capturedSslOptions[0].passphrase).toBe('secret');
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true });
        }
    });

    test('ensureListening leaves healthy endpoints untouched and rebinds defunct endpoints after suspend', async () => {
        const { createHttpServer, servers } = makeFakeServerFactory();
        let reachable = true;

        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
            }),
            probeListener: async () => reachable,
        });
        instances.push(listener);

        await listener.registerPairingHold({
            peerId: 'alice@p1',
            handle: 'alice',
            address: '192.168.1.10',
        });
        expect(servers).toHaveLength(1);
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);

        // Healthy listener stays untouched.
        await listener.ensureListening();
        expect(servers).toHaveLength(1);
        expect(servers[0].close).not.toHaveBeenCalled();

        // Simulate kernel socket shutdown (LISTEN -> CLOSED): ensureListening tears down old server and binds a fresh one.
        reachable = false;
        const status = await listener.ensureListening();
        expect(servers[0].close).toHaveBeenCalledTimes(1);
        expect(servers[0].closeAllConnections).toHaveBeenCalledTimes(1);
        expect(servers).toHaveLength(2);
        expect(servers[1].listeningHost).toBe('192.168.1.10');
        expect(servers[1].listeningPort).toBe(8000);
        expect(status.endpoints).toEqual([
            {
                url: 'http://192.168.1.10:8000',
                address: '192.168.1.10',
                port: 8000,
                iface: 'wlan0',
            },
        ]);
    });

    test('activates managed mode when listen is true on loopback-only addresses', async () => {
        const loopbackCliArgs = {
            listen: true,
            listenAddressIPv4: '127.0.0.1',
            enableIPv6: false,
            port: 8000,
        };
        expect(resolveListenerMode(loopbackCliArgs)).toBe('managed');
        expect(resolveListenerMode({
            listen: true,
            listenAddressIPv4: 'localhost',
            enableIPv6: false,
            port: 8000,
        })).toBe('main');

        const { createHttpServer, servers } = makeFakeServerFactory();
        const listener = createManagedLanListener({
            getCliArgs: () => loopbackCliArgs,
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
            }),
        });
        instances.push(listener);

        const status = await listener.registerPairingHold({
            peerId: 'alice@loopback',
            handle: 'alice',
            address: '192.168.1.10',
        });
        expect(status.mode).toBe('managed');
        expect(status.active).toBe(true);
        expect(listener.getBoundUrls()).toEqual(['http://192.168.1.10:8000']);
        expect(servers).toHaveLength(1);
    });

    test('registerPairingHold supports multiple simultaneous addresses, selectPairingHoldAddress narrows to one, and releasePairingHold closes all', async () => {
        const { createHttpServer, servers } = makeFakeServerFactory();
        const listener = createManagedLanListener({
            getCliArgs: () => ({ listen: false, port: 8000 }),
            createHttpServer,
            getInterfaces: () => ({
                wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
                eth0: [{ address: '192.168.2.20', family: 'IPv4', internal: false, cidr: '192.168.2.20/24' }],
            }),
        });
        instances.push(listener);

        const both = await listener.registerPairingHold({
            peerId: 'alice@multi-release',
            handle: 'alice',
            addresses: ['192.168.1.10', '192.168.2.20'],
        });
        expect(both.active).toBe(true);
        expect(listener.getBoundUrls().sort()).toEqual(['http://192.168.1.10:8000', 'http://192.168.2.20:8000']);
        expect(servers).toHaveLength(2);

        const released = await listener.releasePairingHold('alice@multi-release');
        expect(released.active).toBe(false);
        expect(listener.getBoundUrls()).toEqual([]);
        expect(servers[0].close).toHaveBeenCalledTimes(1);
        expect(servers[1].close).toHaveBeenCalledTimes(1);

        await listener.registerPairingHold({
            peerId: 'alice@multi-select',
            handle: 'alice',
            addresses: ['192.168.1.10', '192.168.2.20'],
        });
        expect(listener.getBoundUrls().sort()).toEqual(['http://192.168.1.10:8000', 'http://192.168.2.20:8000']);

        const narrowed = await listener.selectPairingHoldAddress({
            peerId: 'alice@multi-select',
            handle: 'alice',
            address: '192.168.2.20',
        });
        expect(narrowed.ok).toBe(true);
        expect(listener.getBoundUrls()).toEqual(['http://192.168.2.20:8000']);
        expect(servers[2].close).toHaveBeenCalledTimes(1);
        expect(servers[3].close).not.toHaveBeenCalled();

        await listener.releasePairingHold('alice@multi-select');
        expect(servers[3].close).toHaveBeenCalledTimes(1);
    });

    test('acquireAcceptHold rolls back acceptHolds entry when reconcileInternal throws', async () => {
        let ifaceCalls = 0;
        const { createHttpServer, servers } = makeFakeServerFactory();
        const listener = createManagedLanListener({
            app: express(),
            createHttpServer,
            getCliArgs: () => ({ listen: false, port: 8000, listenAddressIPv4: '0.0.0.0' }),
            getInterfaces: () => {
                ifaceCalls += 1;
                if (ifaceCalls === 2) {
                    throw new Error('transient interface read failure');
                }
                return {
                    en0: [{ address: '192.168.1.10', family: 'IPv4', internal: false, cidr: '192.168.1.10/24' }],
                };
            },
            resolveRoute: async () => ({ address: '192.168.1.10' }),
            lookupHost: async () => '192.168.1.50',
        });

        await expect(listener.acquireAcceptHold({ peerBaseUrl: 'http://192.168.1.50:8000' }))
            .rejects.toThrow('transient interface read failure');

        const status = await listener.reconcile();
        expect(status.active).toBe(false);
        expect(listener.getBoundUrls()).toEqual([]);
        expect(servers).toHaveLength(0);
    });

    test('exported createOfferFailureRateLimiter throttles failures per socket IP and resets on 200', async () => {
        let nextStatus = 401;
        const app = express();
        app.post('/api/sync/v1/session/offer', createOfferFailureRateLimiter({
            rateLimitPoints: 2,
            rateLimitDurationSec: 60,
        }), (_req, res) => {
            res.status(nextStatus).json({ status: nextStatus });
        });
        const server = await listenRealHttpServer(app);
        try {
            const { port } = server.address();
            expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
                method: 'POST',
                headers: { 'X-Forwarded-For': '10.0.0.1' },
            })).status).toBe(401);
            nextStatus = 200;
            expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
                method: 'POST',
            })).status).toBe(200);
            nextStatus = 401;
            expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
                method: 'POST',
                headers: { 'X-Forwarded-For': '10.0.0.2' },
            })).status).toBe(401);
            expect((await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
                method: 'POST',
                headers: { 'X-Forwarded-For': '10.0.0.3' },
            })).status).toBe(401);
            const blocked = await fetch(`http://127.0.0.1:${port}/api/sync/v1/session/offer`, {
                method: 'POST',
                headers: { 'X-Forwarded-For': '10.0.0.4' },
            });
            expect(blocked.status).toBe(429);
        } finally {
            await closeRealHttpServer(server);
        }
    });
});
