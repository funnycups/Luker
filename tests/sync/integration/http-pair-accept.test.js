import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import express from 'express';
import request from 'supertest';

import { startLanDevice, pair } from '../_lib/lan-devices.js';
import { createManagedLanListener } from '../../../src/lan-listener.js';
import { createSyncProtocolRouter } from '../../../src/endpoints/sync.js';
import { isPrivateSyncPermitted } from '../../../src/sync/net-guard.js';
import { readRegistry, upsertLanBackend } from '../../../src/sync/state.js';

function barrier() {
    let enter, release;
    return { reached: new Promise(r => { enter = r; }), released: new Promise(r => { release = r; }), enter: () => enter(), release: () => release() };
}
import { until } from '../_lib/until.js';
import { syncService } from '../../../src/sync/sync-service.js';

describe('pair accept', () => {
    let A;
    let B;
    let peerId;
    const idle = device => Object.values(syncService.getRunning(device.userRoot)).every(running => !running);

    beforeEach(async () => {
        A = await startLanDevice();
        B = await startLanDevice();
    });
    afterEach(async () => {
        if (peerId) {
            await syncService.removeBackend(A.owner, peerId);
            await syncService.removeBackend(B.owner, peerId);
        }
        await A.close();
        await B.close();
    });

    test('every session opened at the other device is closed again', async () => {
        const started = await A.call('POST', '/pair/start', { body: { label: 'B device', categories: ['worlds'] } });
        expect(started.status).toBe(200);
        peerId = started.body.peerId;
        B.write('worlds/b.json', '{"b":1}');
        const accepted = await B.call('POST', '/pair/accept', {
            body: { peerBaseUrl: A.baseUrl, remotePeerId: peerId, label: 'A device', categories: ['worlds'], pairCode: started.body.pairCode },
        });
        expect(accepted).toMatchObject({ status: 200, body: { ok: true } });
        // Runs a push starts on the other device by notify keep one of the
        // two devices running until both are in sync.
        await until(() => idle(A) && idle(B));
        const count = route => A.requests.filter(r => r === `POST /api/sync/v1/session/${route}`).length;
        expect(count('offer')).toBeGreaterThan(0);
        expect(count('close')).toBe(count('offer'));
    });

    test('a current nonadmin profile is refused before any outbound request', async () => {
        const previous = process.env.LUKER_ENABLE_USER_ACCOUNTS;
        process.env.LUKER_ENABLE_USER_ACCOUNTS = 'true';
        try {
            const started = await A.call('POST', '/pair/start', { body: { label: 'B', categories: ['worlds'] } });
            peerId = started.body.peerId;
            B.profile.admin = false;
            const before = A.requests.length;
            const result = await B.call('POST', '/pair/accept', { body: { peerBaseUrl: A.baseUrl, remotePeerId: peerId, categories: ['worlds'], pairCode: started.body.pairCode } });
            expect(result).toMatchObject({ status: 403, body: { code: 'SYNC_PRIVATE_ADDRESS' } });
            expect(A.requests).toHaveLength(before);
            expect((await readRegistry({ userRoot: B.userRoot })).backends[peerId]).toBeUndefined();
        } finally {
            if (previous === undefined) delete process.env.LUKER_ENABLE_USER_ACCOUNTS;
            else process.env.LUKER_ENABLE_USER_ACCOUNTS = previous;
        }
    });

    test('a nonadmin generating owner rejects the real reverse callback without consuming its pairing code', async () => {
        const previous = process.env.LUKER_ENABLE_USER_ACCOUNTS;
        process.env.LUKER_ENABLE_USER_ACCOUNTS = 'true';
        try {
            const started = await A.call('POST', '/pair/start', { body: { label: 'B reverse', categories: ['worlds'] } });
            expect(started.status).toBe(200);
            peerId = started.body.peerId;
            A.profile.admin = false;
            const before = [...B.requests];
            const body = { peerId, protocol: 2, callback: B.userStore.selfCallback() };
            const refused = await A.offer(body, { pairCode: started.body.pairCode });
            expect(refused).toMatchObject({ status: 403, body: { code: 'SYNC_PRIVATE_ADDRESS' } });
            expect(B.requests).toEqual(before);
            expect((await readRegistry({ userRoot: A.userRoot })).backends[peerId].lan.syncSecret).toBe('');
            A.profile.admin = true;
            const accepted = await A.offer(body, { pairCode: started.body.pairCode });
            expect(accepted).toMatchObject({ status: 200, body: { protocol: 2, syncSecret: expect.stringMatching(/^[a-f0-9]{64}$/) } });
            expect(B.requests.slice(before.length)).toEqual(['GET /api/sync/v1/health']);
            expect(await A.call('POST', '/session/close', { headers: { Authorization: `Bearer ${accepted.body.token}` } })).toMatchObject({ status: 200 });
        } finally {
            if (previous === undefined) delete process.env.LUKER_ENABLE_USER_ACCOUNTS;
            else process.env.LUKER_ENABLE_USER_ACCOUNTS = previous;
        }
    });

    test.each(['maintenance', 'removed', 'recreated'])('existing acceptance cannot bypass %s while its real offer is in flight', async mode => {
        peerId = await pair(A, B, { categories: ['worlds'] });
        await syncService.trigger(A.owner, peerId, 'manual');
        await syncService.trigger(B.owner, peerId, 'manual');
        await until(() => idle(A) && idle(B));
        const held = barrier();
        const remote = await startLanDevice({ beforeRequest: async req => {
            if (req.path.endsWith('/session/offer')) { held.enter(); await held.released; }
        } });
        // A genuine peer router accepts the already stored durable secret.
        const original = (await readRegistry({ userRoot: B.userRoot })).backends[peerId];
        await upsertLanBackend({ userRoot: remote.userRoot, backendId: peerId, label: 'remote', categories: ['worlds'], syncSecret: original.lan.syncSecret });
        const controlHeld = barrier();
        try {
            const acceptance = B.call('POST', '/pair/accept', { body: { peerBaseUrl: remote.baseUrl, remotePeerId: peerId, label: 'new label', categories: ['characters'] } });
            await held.reached;
            if (mode === 'maintenance') {
                const active = syncService.withBackendOperation(B.owner, peerId, 'prepare', async () => { controlHeld.enter(); await controlHeld.released; });
                await controlHeld.reached;
                let maintained = false;
                const control = syncService.withBackendMaintenance(B.owner, peerId, async () => { maintained = true; });
                held.release();
                // The peer closing its issued session proves the outbound offer
                // finished without waiting on the local drain.
                await until(() => remote.requests.includes('POST /api/sync/v1/session/close'));
                expect(maintained).toBe(false);
                expect((await readRegistry({ userRoot: B.userRoot })).backends[peerId]).toEqual(original);
                controlHeld.release();
                await Promise.all([active, control]);
                expect((await acceptance).status).toBe(200);
                expect((await readRegistry({ userRoot: B.userRoot })).backends[peerId].categories).toEqual(['characters']);
            } else {
                await syncService.removeBackend(B.owner, peerId);
                if (mode === 'recreated') await upsertLanBackend({ userRoot: B.userRoot, backendId: peerId, label: 'replacement', categories: ['worlds'], syncSecret: 'b'.repeat(64) });
                const before = (await readRegistry({ userRoot: B.userRoot })).backends[peerId];
                held.release();
                expect(await acceptance).toMatchObject({ status: 404, body: { code: 'UNKNOWN_BACKEND', stage: 'record' } });
                expect((await readRegistry({ userRoot: B.userRoot })).backends[peerId]).toEqual(before);
            }
        } finally { held.release(); controlHeld.release(); await remote.close(); }
    });

    test.each([
        [403, 'text/html', '<html><body>403 Forbidden</body></html>', 403, 'PEER_FORBIDDEN'],
        [401, 'text/html', '<html><body>Unauthorized</body></html>', 401, 'PEER_AUTH_FAILED'],
        [500, 'text/plain', 'Internal error', 502, 'PEER_ERROR'],
    ])('peer /health HTTP %i (%s) yields %i %s instead of 426 PEER_PROTOCOL_OUTDATED', async (peerStatus, contentType, bodyText, expectedStatus, expectedCode) => {
        const stub = http.createServer((_req, res) => {
            res.writeHead(peerStatus, { 'Content-Type': contentType });
            res.end(bodyText);
        });
        await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
        try {
            const res = await B.call('POST', '/pair/accept', {
                body: {
                    peerBaseUrl: `http://127.0.0.1:${stub.address().port}`,
                    remotePeerId: 'u@0a1b2c3d',
                    label: 'Peer',
                    categories: ['worlds'],
                    pairCode: 'c'.repeat(64),
                },
            });
            expect(res).toMatchObject({
                status: expectedStatus,
                body: { code: expectedCode, stage: 'offer' },
            });
        } finally {
            await new Promise(resolve => stub.close(resolve));
        }
    });

    test('self-loopback peerBaseUrl returns 400 SELF_LOOPBACK_LINK before any outbound request', async () => {
        const beforeRequests = [...B.requests];
        const port = new URL(B.baseUrl).port;
        for (const loopbackUrl of [B.baseUrl, `http://localhost:${port}`, `http://[::1]:${port}`]) {
            const res = await B.call('POST', '/pair/accept', {
                body: {
                    peerBaseUrl: loopbackUrl,
                    remotePeerId: 'u@0a1b2c3d',
                    label: 'Self',
                    categories: ['worlds'],
                    pairCode: 'c'.repeat(64),
                },
            });
            expect(res).toMatchObject({
                status: 400,
                body: { code: 'SELF_LOOPBACK_LINK', stage: 'offer' },
            });
        }
        // Only the /pair/accept admin requests themselves hit B; zero /health or /session/offer calls.
        expect(B.requests.slice(beforeRequests.length)).toEqual([
            'POST /api/sync/v1/pair/accept',
            'POST /api/sync/v1/pair/accept',
            'POST /api/sync/v1/pair/accept',
        ]);
    });

    test('forwards PEER_CALLBACK_FORBIDDEN and detail from peer /session/offer', async () => {
        const stub = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/api/sync/v1/health') {
                return res.end(JSON.stringify({ ok: true, protocol: 2 }));
            }
            res.statusCode = 502;
            return res.end(JSON.stringify({
                code: 'PEER_CALLBACK_FORBIDDEN',
                error: 'The other device was rejected when connecting back (HTTP 403)',
                detail: '192.168.43.2:8000',
            }));
        });
        await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
        try {
            const res = await B.call('POST', '/pair/accept', {
                body: {
                    peerBaseUrl: `http://127.0.0.1:${stub.address().port}`,
                    remotePeerId: 'u@0a1b2c3d',
                    label: 'Peer',
                    categories: ['worlds'],
                    pairCode: 'c'.repeat(64),
                },
            });
            expect(res).toMatchObject({
                status: 502,
                body: {
                    code: 'PEER_CALLBACK_FORBIDDEN',
                    detail: '192.168.43.2:8000',
                    stage: 'offer',
                },
            });
        } finally {
            await new Promise(resolve => stub.close(resolve));
        }
    });

    test('short-circuits with 500 LAN_LISTENER_FAILED without contacting peer when accept hold fails to bind', async () => {
        const peerHits = [];
        const stub = http.createServer((req, res) => {
            peerHits.push(req.url);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ ok: true, protocol: 2 }));
        });
        await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
        const previousArgs = globalThis.COMMAND_LINE_ARGS;
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8000 };
        const releaseAcceptHold = jest.fn(async () => {});
        const fakeListener = {
            reconcile: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            getStatusForOwner: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            getBoundUrls: jest.fn(() => []),
            registerPairingHold: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            selectPairingHoldAddress: jest.fn(),
            releasePairingHold: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            acquireAcceptHold: jest.fn(async () => ({
                address: null,
                error: { address: '192.168.43.2', port: 8000, code: 'EADDRINUSE', message: 'in use' },
                release: releaseAcceptHold,
            })),
        };
        const acceptingDevice = await startLanDevice({ lanListener: fakeListener });
        try {
            const res = await acceptingDevice.call('POST', '/pair/accept', {
                body: {
                    peerBaseUrl: 'http://192.168.43.1:8000',
                    remotePeerId: 'u@0a1b2c3d',
                    label: 'Peer',
                    categories: ['worlds'],
                    pairCode: 'c'.repeat(64),
                },
            });
            expect(res).toMatchObject({
                status: 500,
                body: {
                    code: 'LAN_LISTENER_FAILED',
                    stage: 'listener',
                    detail: '192.168.43.2:8000 (EADDRINUSE)',
                },
            });
            expect(peerHits).toEqual([]);
            expect(releaseAcceptHold).toHaveBeenCalledTimes(1);
        } finally {
            globalThis.COMMAND_LINE_ARGS = previousArgs;
            await acceptingDevice.close();
            await new Promise(resolve => stub.close(resolve));
        }
    });

    test('POST /listener/select validates hold ownership and IP eligibility and updates lanListener', async () => {
        const fakeInterfaces = {
            wlan0: [{ address: '192.168.254.10', family: 'IPv4', internal: false, cidr: '192.168.254.10/24' }],
            utun9: [{ address: '100.64.250.2', family: 'IPv4', internal: false, cidr: '100.64.250.2/32' }],
            rmnet0: [{ address: '10.254.254.7', family: 'IPv4', internal: false, cidr: '10.254.254.7/30' }],
            pub0: [{ address: '203.0.113.9', family: 'IPv4', internal: false, cidr: '203.0.113.9/24' }],
        };
        const createFakeHttpServer = () => {
            const server = new EventEmitter();
            server.close = jest.fn();
            server.closeIdleConnections = jest.fn();
            server.closeAllConnections = jest.fn();
            server.listen = jest.fn(({ host, port }) => {
                server.address = () => ({ address: host, family: 'IPv4', port });
                Promise.resolve().then(() => server.emit('listening'));
            });
            return server;
        };
        const previousArgs = globalThis.COMMAND_LINE_ARGS;
        const previousAccounts = process.env.LUKER_ENABLE_USER_ACCOUNTS;
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8000 };
        const listener = createManagedLanListener({
            getCliArgs: () => globalThis.COMMAND_LINE_ARGS,
            getInterfaces: () => fakeInterfaces,
            createHttpServer: createFakeHttpServer,
            isPermitted: isPrivateSyncPermitted,
        });
        const ownerDevice = await startLanDevice({ handle: 'alice', lanListener: listener });
        const otherDevice = await startLanDevice({ handle: 'bob', lanListener: listener });
        try {
            const start = await ownerDevice.call('POST', '/pair/start', {
                body: { label: 'Tablet', categories: ['worlds'] },
            });
            expect(start.status).toBe(200);
            expect(Array.isArray(start.body.candidateDetails)).toBe(true);
            expect(start.body.lanListener).toMatchObject({ mode: 'managed' });
            const createdPeerId = start.body.peerId;
            peerId = createdPeerId;

            // Cellular and public IPs are rejected with 400.
            expect(await ownerDevice.call('POST', '/listener/select', {
                body: { peerId: createdPeerId, address: '10.254.254.7' },
            })).toMatchObject({ status: 400, body: { code: 'INVALID_LAN_ADDRESS' } });
            expect(await ownerDevice.call('POST', '/listener/select', {
                body: { peerId: createdPeerId, address: '203.0.113.9' },
            })).toMatchObject({ status: 400, body: { code: 'INVALID_LAN_ADDRESS' } });

            // Wrong owner receives 403; unknown hold receives 404.
            expect(await otherDevice.call('POST', '/listener/select', {
                body: { peerId: createdPeerId, address: '100.64.250.2' },
            })).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
            expect(await ownerDevice.call('POST', '/listener/select', {
                body: { peerId: 'alice@ffffffff', address: '100.64.250.2' },
            })).toMatchObject({ status: 404, body: { code: 'HOLD_NOT_FOUND' } });

            // Valid non-cellular overlay IP binds and returns 200 { lanListener }.
            const switched = await ownerDevice.call('POST', '/listener/select', {
                body: { peerId: createdPeerId, address: '100.64.250.2' },
            });
            expect(switched).toMatchObject({
                status: 200,
                body: {
                    lanListener: {
                        mode: 'managed',
                        active: true,
                        endpoints: [expect.objectContaining({ address: '100.64.250.2', port: 8000, iface: 'utun9' })],
                        errors: [],
                    },
                },
            });

            // Switching to null unbinds.
            const cleared = await ownerDevice.call('POST', '/listener/select', {
                body: { peerId: createdPeerId, address: null },
            });
            expect(cleared).toMatchObject({
                status: 200,
                body: {
                    lanListener: { mode: 'managed', active: false, endpoints: [], errors: [] },
                },
            });

            // Non-admin under multi-user policy is refused with 403 SYNC_PRIVATE_ADDRESS.
            process.env.LUKER_ENABLE_USER_ACCOUNTS = 'true';
            ownerDevice.profile.admin = false;
            expect(await ownerDevice.call('POST', '/listener/select', {
                body: { peerId: createdPeerId, address: '192.168.254.10' },
            })).toMatchObject({ status: 403, body: { code: 'SYNC_PRIVATE_ADDRESS' } });
        } finally {
            peerId = undefined;
            if (previousAccounts === undefined) delete process.env.LUKER_ENABLE_USER_ACCOUNTS;
            else process.env.LUKER_ENABLE_USER_ACCOUNTS = previousAccounts;
            globalThis.COMMAND_LINE_ARGS = previousArgs;
            await ownerDevice.close();
            await otherDevice.close();
            await listener.dispose();
        }
    });

    test('createSyncProtocolRouter exposes only /health and /session/* while hiding admin routes', async () => {
        const app = express();
        app.use((req, _res, next) => {
            req.user = { profile: A.profile, directories: A.directories };
            next();
        });
        app.use('/api/sync/v1', createSyncProtocolRouter({ userStore: A.userStore }));
        expect((await request(app).get('/api/sync/v1/health')).status).toBe(200);
        expect((await request(app).get('/api/sync/v1/backends')).status).toBe(404);
        expect((await request(app).post('/api/sync/v1/pair/start')).status).toBe(404);
        expect((await request(app).post('/api/sync/v1/listener/select')).status).toBe(404);
    });

    test('pending LAN pairing created by /pair/start is skipped by scheduled triggerAll runs without recording NO_BASE_URL', async () => {
        const started = await A.call('POST', '/pair/start', {
            body: { label: 'Phone', categories: ['worlds'] },
        });
        expect(started.status).toBe(200);
        peerId = started.body.peerId;

        for (const reason of ['startup', 'idle', 'poll']) {
            await syncService.triggerAll(A.owner, reason);
        }
        await until(() => idle(A));

        const registry = await readRegistry({ userRoot: A.userRoot });
        expect(registry.backends[peerId].lastSync).toEqual({
            at: null,
            head: null,
            mergeCase: null,
            stalled: null,
            error: null,
        });
    });

    test('aborting an in-flight /pair/accept request cancels the outbound peer socket, releases acceptHold, and keeps the pairing code usable', async () => {
        const started = await A.call('POST', '/pair/start', {
            body: { label: 'Phone', categories: ['worlds'] },
        });
        expect(started.status).toBe(200);
        peerId = started.body.peerId;

        const healthReached = barrier();
        let peerSocketClosed = false;
        const hangingPeer = http.createServer((req, _res) => {
            if (req.url === '/api/sync/v1/health') {
                req.socket.once('close', () => {
                    peerSocketClosed = true;
                });
                healthReached.enter();
            }
        });
        await new Promise(resolve => hangingPeer.listen(0, '127.0.0.1', resolve));

        const previousArgs = globalThis.COMMAND_LINE_ARGS;
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8000 };
        const releaseAcceptHold = jest.fn(async () => {});
        const fakeListener = {
            reconcile: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            getStatusForOwner: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            getBoundUrls: jest.fn(() => []),
            registerPairingHold: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            selectPairingHoldAddress: jest.fn(),
            releasePairingHold: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            acquireAcceptHold: jest.fn(async () => ({
                address: '192.168.43.2',
                error: null,
                release: releaseAcceptHold,
            })),
        };
        const acceptingDevice = await startLanDevice({
            lanListener: fakeListener,
            network: { resolveAll: async () => [{ address: '127.0.0.1', family: 4 }] },
        });
        const clientAbort = new AbortController();
        try {
            const pendingFetch = fetch(`${acceptingDevice.baseUrl}/api/sync/v1/pair/accept`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    peerBaseUrl: `http://peer.sync.test:${hangingPeer.address().port}`,
                    remotePeerId: peerId,
                    label: 'Desktop',
                    categories: ['worlds'],
                    pairCode: started.body.pairCode,
                }),
                signal: clientAbort.signal,
            }).catch(err => err);

            await healthReached.reached;
            expect(fakeListener.acquireAcceptHold).toHaveBeenCalledTimes(1);
            expect(releaseAcceptHold).not.toHaveBeenCalled();

            clientAbort.abort();
            await pendingFetch;
            await until(() => peerSocketClosed && releaseAcceptHold.mock.calls.length === 1);

            expect((await readRegistry({ userRoot: acceptingDevice.userRoot })).backends[peerId]).toBeUndefined();

            // Pairing with the real device A using the same pairing code still succeeds!
            const retried = await B.call('POST', '/pair/accept', {
                body: {
                    peerBaseUrl: A.baseUrl,
                    remotePeerId: peerId,
                    label: 'Desktop',
                    categories: ['worlds'],
                    pairCode: started.body.pairCode,
                },
            });
            expect(retried).toMatchObject({ status: 200, body: { ok: true } });
            await until(() => idle(A) && idle(B));
        } finally {
            globalThis.COMMAND_LINE_ARGS = previousArgs;
            await acceptingDevice.close();
            hangingPeer.closeAllConnections?.();
            await new Promise(resolve => hangingPeer.close(resolve));
        }
    });
});
