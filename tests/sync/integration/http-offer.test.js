import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import git from 'isomorphic-git';

import { startLanDevice } from '../_lib/lan-devices.js';
import { readRegistry, removeBackendCompletely, updateRegistry, upsertLanBackend } from '../../../src/sync/state.js';
import { consumePairingCode, createPairingCode } from '../../../src/sync/session.js';
import { ensureShadowRepo, getShadowPaths } from '../../../src/sync/shadow.js';
import { readCommitFiles } from '../../../src/sync/pipeline/git-tree.js';
import { atomicFs } from '../../../src/sync/pipeline/atomic-fs.js';
import { incomingRefFor } from '../../../src/sync/backends/lan/incoming.js';
import { registerSyncHooks } from '../../../src/sync/pipeline/sync-hooks.js';
import { syncService } from '../../../src/sync/sync-service.js';
import { commitFiles } from '../_lib/commits.js';

const SECRET = 'a'.repeat(64);
const PEER = 'u@0a1b2c3d';
let callback;
const body = extra => ({ peerId: PEER, label: 'Phone', protocol: 2, callback, ...extra });

describe('authenticated /session/offer', () => {
    let A;
    let B;
    beforeEach(async () => {
        A = await startLanDevice();
        B = await startLanDevice();
        callback = B.userStore.selfCallback();
        await upsertLanBackend({ userRoot: A.userRoot, backendId: PEER, label: 'Phone', categories: ['worlds'], syncSecret: SECRET });
    });
    afterEach(async () => { await A.close(); await B.close(); });

    test.each([null, { scheme: 'http', port: 1, baseUrls: [] }])('failed pairing callback %j leaves the code and registry unchanged', async callback => {
        const code = createPairingCode({ handle: 'u', peerId: PEER });
        const before = await readRegistry({ userRoot: A.userRoot });
        const failed = await A.offer(body({ callback }), { pairCode: code });
        expect(failed).toMatchObject({ status: 502, body: { code: 'PEER_CALLBACK_UNREACHABLE' } });
        expect(failed.body.token).toBeUndefined();
        expect(failed.body.syncSecret).toBeUndefined();
        expect(await readRegistry({ userRoot: A.userRoot })).toEqual(before);
        const retry = await A.offer(body({ callback: B.userStore.selfCallback() }), { pairCode: code });
        expect(retry.status).toBe(200);
        expect(retry.body.syncSecret).toMatch(/^[a-f0-9]{64}$/);
        expect(B.requests).toEqual(['GET /api/sync/v1/health']);
    });

    test('an offer without credentials gets 401 and changes nothing', async () => {
        const before = await readRegistry({ userRoot: A.userRoot });
        expect(await A.offer(body())).toMatchObject({ status: 401, body: { code: 'PEER_AUTH_REQUIRED' } });
        expect(await readRegistry({ userRoot: A.userRoot })).toEqual(before);
    });

    test('an offer without protocol 2 gets 426', async () => {
        expect(await A.offer(body({ protocol: undefined }), { secret: SECRET })).toMatchObject({ status: 426, body: { code: 'PEER_PROTOCOL_OUTDATED' } });
        expect(await A.offer(body({ protocol: 1 }), { secret: SECRET })).toMatchObject({ status: 426 });
    });

    test('a wrong secret gets 401 PEER_AUTH_FAILED and changes nothing', async () => {
        const before = await readRegistry({ userRoot: A.userRoot });
        expect(await A.offer(body(), { secret: 'b'.repeat(64) })).toMatchObject({ status: 401, body: { code: 'PEER_AUTH_FAILED' } });
        expect(await readRegistry({ userRoot: A.userRoot })).toEqual(before);
    });

    test('an offer for a peer this user does not have gets 401 PEER_AUTH_FAILED', async () => {
        expect(await A.offer(body({ peerId: 'u@ffffffff' }), { secret: SECRET })).toMatchObject({ status: 401, body: { code: 'PEER_AUTH_FAILED' } });
    });

    test('an unknown peer gets 401 PEER_AUTH_FAILED without disclosing registration', async () => {
        expect(await A.offer(body({ peerId: 'u@ffffffff' }), { secret: 'b'.repeat(64) })).toMatchObject({ status: 401, body: { code: 'PEER_AUTH_FAILED' } });
    });

    test('a pair code for an unknown peer gets 404 PEER_FORGOTTEN and stays usable', async () => {
        const OTHER = 'u@ffffffff';
        const code = createPairingCode({ handle: 'u', peerId: OTHER });
        expect(await A.offer(body({ peerId: OTHER }), { pairCode: code })).toMatchObject({ status: 404, body: { code: 'PEER_FORGOTTEN' } });
        await upsertLanBackend({ userRoot: A.userRoot, backendId: OTHER, label: 'Tablet', categories: [] });
        const paired = await A.offer(body({ peerId: OTHER }), { pairCode: code });
        expect(paired.status).toBe(200);
        expect(paired.body.syncSecret).toMatch(/^[a-f0-9]{64}$/);
    });

    test('an unauthenticated offer for another handle gets 401 PEER_AUTH_FAILED', async () => {
        expect(await A.offer(body({ peerId: 'bob@0a1b2c3d' }), { secret: SECRET })).toMatchObject({ status: 401, body: { code: 'PEER_AUTH_FAILED' } });
    });

    test('a pair code is traded once for a durable secret', async () => {
        const code = createPairingCode({ handle: 'u', peerId: PEER });
        const first = await A.offer(body(), { pairCode: code });
        expect(first.status).toBe(200);
        expect(first.body.syncSecret).toMatch(/^[a-f0-9]{64}$/);
        expect((await readRegistry({ userRoot: A.userRoot })).backends[PEER].lan.syncSecret).toBe(first.body.syncSecret);
        expect((await A.offer(body(), { pairCode: code })).status).toBe(401);
        expect((await A.offer(body(), { secret: first.body.syncSecret })).status).toBe(200);
    });

    test('an offer snapshots live data into main before returning the token', async () => {
        A.write('worlds/w.json', '{"a":1}');
        const res = await A.offer(body(), { secret: SECRET });
        expect(res.body).toMatchObject({ peerId: PEER, protocol: 2, deviceLabel: expect.any(String) });
        const manifest = await A.call('GET', '/session/manifest', { headers: { Authorization: `Bearer ${res.body.token}` } });
        const { gitDir } = await ensureShadowRepo({ userRoot: A.userRoot, peerId: PEER });
        expect((await readCommitFiles({ gitdir: gitDir, commitOid: manifest.body.headOid })).has('worlds/w.json')).toBe(true);
    });

    test('an offer cannot move peerBaseUrl to a host other than its own address', async () => {
        await A.offer(body(), { secret: SECRET });
        expect((await readRegistry({ userRoot: A.userRoot })).backends[PEER].lan.peerBaseUrl).toBe(B.baseUrl);
    });

    test('a non-pairing offer preserves reverse-proxy and domain peerBaseUrl while still tracking direct IP changes', async () => {
        for (const preserved of ['https://luker.example.com', 'http://127.0.0.1:1', 'https://127.0.0.1:8443']) {
            await upsertLanBackend({ userRoot: A.userRoot, backendId: PEER, label: 'Phone', categories: ['worlds'], syncSecret: SECRET, peerBaseUrl: preserved });
            expect((await A.offer(body(), { secret: SECRET })).status).toBe(200);
            expect((await readRegistry({ userRoot: A.userRoot })).backends[PEER].lan.peerBaseUrl).toBe(preserved);
        }

        const port = new URL(B.baseUrl).port;
        await upsertLanBackend({ userRoot: A.userRoot, backendId: PEER, label: 'Phone', categories: ['worlds'], syncSecret: SECRET, peerBaseUrl: `http://192.0.2.10:${port}` });
        expect((await A.offer(body(), { secret: SECRET })).status).toBe(200);
        expect((await readRegistry({ userRoot: A.userRoot })).backends[PEER].lan.peerBaseUrl).toBe(B.baseUrl);
    });

    test('an offer merges a pending incoming push into live before returning', async () => {
        const { gitDir } = await ensureShadowRepo({ userRoot: A.userRoot, peerId: PEER });
        const pushed = await commitFiles(gitDir, { 'worlds/pushed.json': '{"from":"B"}' });
        await git.writeRef({ fs: atomicFs, gitdir: gitDir, ref: incomingRefFor(PEER), value: pushed, force: true });
        expect((await A.offer(body(), { secret: SECRET })).status).toBe(200);
        expect(A.read('worlds/pushed.json')).toBe('{"from":"B"}');
    });

    test('a pair-code offer whose local step fails leaves the code usable', async () => {
        const { gitDir } = await ensureShadowRepo({ userRoot: A.userRoot, peerId: PEER });
        const pushed = await commitFiles(gitDir, { 'worlds/pushed.json': '{"from":"B"}' });
        await git.writeRef({ fs: atomicFs, gitdir: gitDir, ref: incomingRefFor(PEER), value: pushed, force: true });
        const code = createPairingCode({ handle: 'u', peerId: PEER });
        const worldsDir = path.join(A.userRoot, 'worlds');
        fs.mkdirSync(worldsDir, { recursive: true });
        fs.chmodSync(worldsDir, 0o555);
        let failed;
        try {
            failed = await A.offer(body(), { pairCode: code });
        } finally {
            fs.chmodSync(worldsDir, 0o755);
        }
        expect(failed).toMatchObject({ status: 500, body: { code: expect.stringMatching(/^E(ACCES|PERM)$/) } });
        expect(failed.body.syncSecret).toBeUndefined();
        expect((await readRegistry({ userRoot: A.userRoot })).backends[PEER].lan.syncSecret).toBe(SECRET);

        const retry = await A.offer(body(), { pairCode: code });
        expect(retry.status).toBe(200);
        expect(retry.body.syncSecret).toMatch(/^[a-f0-9]{64}$/);
        expect((await readRegistry({ userRoot: A.userRoot })).backends[PEER].lan.syncSecret).toBe(retry.body.syncSecret);
        expect(A.read('worlds/pushed.json')).toBe('{"from":"B"}');
        expect((await A.offer(body(), { pairCode: code })).status).toBe(401);
    });

    test('an offer whose backend is removed after its local step gets 404 PEER_FORGOTTEN', async () => {
        const { gitDir } = await ensureShadowRepo({ userRoot: A.userRoot, peerId: PEER });
        const pushed = await commitFiles(gitDir, { 'worlds/pushed.json': '{"from":"B"}' });
        await git.writeRef({ fs: atomicFs, gitdir: gitDir, ref: incomingRefFor(PEER), value: pushed, force: true });
        // The registry serializes reads behind writes, so this deletion,
        // queued while the local step runs, lands before any registry read
        // the offer makes afterwards.
        let removed = null;
        const unregister = registerSyncHooks({
            afterReconcile: owner => {
                if (owner.userRoot !== A.userRoot || removed) return;
                removed = updateRegistry({ userRoot: A.userRoot }, registry => { delete registry.backends[PEER]; });
            },
        });
        try {
            expect(await A.offer(body(), { secret: SECRET })).toMatchObject({ status: 404, body: { code: 'PEER_FORGOTTEN' } });
        } finally {
            unregister();
            await removed;
        }
        expect(removed).not.toBeNull();
    });

    test('an offer racing the removal of its backend gets 404 PEER_FORGOTTEN', async () => {
        let release;
        const held = syncService.withShadowLock(A.userRoot, PEER, () => new Promise(resolve => { release = resolve; }));
        const removal = syncService.removeBackend(A.owner, PEER);
        try {
            expect(await A.offer(body(), { secret: SECRET })).toMatchObject({ status: 404, body: { code: 'PEER_FORGOTTEN' } });
        } finally {
            release();
            await held;
            await removal;
        }
        expect((await readRegistry({ userRoot: A.userRoot })).backends[PEER]).toBeUndefined();
    });

    test('a session of a removed backend gets 404 PEER_FORGOTTEN and recreates no shadow', async () => {
        const res = await A.offer(body(), { secret: SECRET });
        const auth = { headers: { Authorization: `Bearer ${res.body.token}` } };
        const { peerDir } = getShadowPaths({ userRoot: A.userRoot, peerId: PEER });
        await removeBackendCompletely({ userRoot: A.userRoot, backendId: PEER });
        const forgotten = { status: 404, body: { code: 'PEER_FORGOTTEN' } };
        expect(await A.call('GET', '/session/manifest', auth)).toMatchObject(forgotten);
        expect(await A.call('GET', `/session/object/${'a'.repeat(40)}`, auth)).toMatchObject(forgotten);
        expect(await A.call('POST', '/session/ref', { ...auth, body: { ref: 'refs/heads/main', expectedOid: '', newOid: 'a'.repeat(40) } })).toMatchObject(forgotten);
        expect(fs.existsSync(peerDir)).toBe(false);
    });

    test('a session whose backend left the registry gets 404 PEER_FORGOTTEN', async () => {
        const res = await A.offer(body(), { secret: SECRET });
        await updateRegistry({ userRoot: A.userRoot }, registry => { delete registry.backends[PEER]; });
        expect(await A.call('GET', '/session/manifest', { headers: { Authorization: `Bearer ${res.body.token}` } }))
            .toMatchObject({ status: 404, body: { code: 'PEER_FORGOTTEN' } });
    });

    test('removing the backend closes the sessions its offers issued', async () => {
        const res = await A.offer(body(), { secret: SECRET });
        const auth = { headers: { Authorization: `Bearer ${res.body.token}` } };
        expect((await A.call('GET', '/session/manifest', auth)).status).toBe(200);
        await syncService.removeBackend({ ...A.owner, userRoot: A.userRoot + path.sep }, PEER);
        expect((await A.call('GET', '/session/manifest', auth)).status).toBe(401);
    });

    test('consumed or invalid pairing code on a registered backend returns 401 PAIR_CODE_EXPIRED while wrong secret returns PEER_AUTH_FAILED', async () => {
        expect(await A.offer(body(), { pairCode: 'f'.repeat(64) })).toMatchObject({
            status: 401,
            body: { code: 'PAIR_CODE_EXPIRED' },
        });
        const code = createPairingCode({ handle: 'u', peerId: PEER });
        expect((await A.offer(body(), { pairCode: code })).status).toBe(200);
        expect(await A.offer(body(), { pairCode: code })).toMatchObject({
            status: 401,
            body: { code: 'PAIR_CODE_EXPIRED' },
        });
        expect(await A.offer(body(), { secret: 'b'.repeat(64) })).toMatchObject({
            status: 401,
            body: { code: 'PEER_AUTH_FAILED' },
        });
    });

    test('DELETE /backends/:id revokes pending pairing code immediately', async () => {
        const code = createPairingCode({ handle: 'u', peerId: PEER });
        expect((await A.call('DELETE', `/backends/${PEER}`)).status).toBe(204);
        expect(await A.offer(body(), { pairCode: code })).toMatchObject({
            status: 401,
            body: { code: 'PAIR_CODE_EXPIRED' },
        });
        expect(consumePairingCode(code, { handle: 'u', peerId: PEER })).toBeNull();
    });

    test('reverse callback HTTP 403 returns 502 PEER_CALLBACK_FORBIDDEN with detail and leaves pairing code usable', async () => {
        const stub = http.createServer((_req, res) => {
            res.writeHead(403, { 'Content-Type': 'text/html' });
            res.end('<html><body>Forbidden</body></html>');
        });
        await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
        const stubPort = stub.address().port;
        const code = createPairingCode({ handle: 'u', peerId: PEER });
        try {
            const failed = await A.offer(body({
                callback: { scheme: 'http', port: stubPort, baseUrls: [`http://127.0.0.1:${stubPort}`] },
            }), { pairCode: code });
            expect(failed).toMatchObject({
                status: 502,
                body: {
                    code: 'PEER_CALLBACK_FORBIDDEN',
                    detail: `127.0.0.1:${stubPort}`,
                },
            });
            const retry = await A.offer(body({ callback: B.userStore.selfCallback() }), { pairCode: code });
            expect(retry.status).toBe(200);
            expect(retry.body.syncSecret).toMatch(/^[a-f0-9]{64}$/);
        } finally {
            await new Promise(resolve => stub.close(resolve));
        }
    });

    test('successful pair-code /session/offer releases pairing hold while failed callback keeps it', async () => {
        const fakeListener = {
            reconcile: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            getStatusForOwner: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            getBoundUrls: jest.fn(() => []),
            registerPairingHold: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            selectPairingHoldAddress: jest.fn(),
            releasePairingHold: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
            acquireAcceptHold: jest.fn(async () => ({ address: null, error: null, release: async () => {} })),
        };
        const managedDevice = await startLanDevice({ lanListener: fakeListener });
        try {
            await upsertLanBackend({ userRoot: managedDevice.userRoot, backendId: PEER, label: 'Phone', categories: ['worlds'] });
            const code = createPairingCode({ handle: 'u', peerId: PEER });
            const failed = await managedDevice.offer(body({ callback: null }), { pairCode: code });
            expect(failed.status).toBe(502);
            expect(fakeListener.releasePairingHold).not.toHaveBeenCalled();

            const ok = await managedDevice.offer(body({ callback: B.userStore.selfCallback() }), { pairCode: code });
            expect(ok.status).toBe(200);
            expect(fakeListener.releasePairingHold).toHaveBeenCalledWith(PEER);
        } finally {
            await managedDevice.close();
        }
    });
});
