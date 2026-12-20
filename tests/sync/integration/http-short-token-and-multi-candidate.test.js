import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import os from 'node:os';

import { startLanDevice, pair } from '../_lib/lan-devices.js';
import { until } from '../_lib/until.js';
import { encodeLanWordCode, decodeLanWordCode } from '../../../public/scripts/util/lan-pair-code.js';
import { statusForSyncCode } from '../../../src/endpoints/sync-backends.js';
import { peerErrorCode } from '../../../src/sync/backends/lan/client.js';
import { PAIR_CODE_HEADER, PAIR_SHORT_TOKEN_HEADER, recordFailedShortTokenAttempt } from '../../../src/sync/session.js';
import { readRegistry, updateRegistry } from '../../../src/sync/state.js';
import { syncService } from '../../../src/sync/sync-service.js';

function makeFakeLanListener() {
    return {
        reconcile: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
        getStatusForOwner: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
        getBoundUrls: jest.fn(() => []),
        registerPairingHold: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
        selectPairingHoldAddress: jest.fn(async () => ({ ok: true, status: { mode: 'managed', active: true, endpoints: [], errors: [] } })),
        releasePairingHold: jest.fn(async () => ({ mode: 'managed', active: false, endpoints: [], errors: [] })),
        acquireAcceptHold: jest.fn(async () => ({ address: null, error: null, release: async () => {} })),
    };
}

async function allocateClosedPort() {
    const server = http.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

describe('short-token handshake, optional labels, diagnostics, and multi-candidate probing', () => {
    let devices;
    let prevCliArgs;
    let prevAccounts;

    const idle = device => Object.values(syncService.getRunning(device.userRoot)).every(running => !running);

    async function createDevice(options = {}) {
        const device = await startLanDevice(options);
        devices.push(device);
        return device;
    }

    beforeEach(() => {
        devices = [];
        prevCliArgs = globalThis.COMMAND_LINE_ARGS;
        prevAccounts = process.env.LUKER_ENABLE_USER_ACCOUNTS;
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        globalThis.COMMAND_LINE_ARGS = prevCliArgs;
        if (prevAccounts === undefined) delete process.env.LUKER_ENABLE_USER_ACCOUNTS;
        else process.env.LUKER_ENABLE_USER_ACCOUNTS = prevAccounts;
        for (const device of devices.reverse()) {
            await device.close();
        }
    });

    test('GET /health advertises short-pair-token and multi-candidate features', async () => {
        const A = await createDevice();
        expect(await A.call('GET', '/health')).toEqual({
            status: 200,
            body: {
                ok: true,
                protocol: 2,
                features: ['short-pair-token', 'multi-candidate'],
            },
        });
    });

    test('word-code pairing auto-fills blank labels on both sides, inherits categories, and syncs bidirectionally', async () => {
        const A = await createDevice({ handle: 'alice', deviceLabel: 'Alice Desktop' });
        const B = await createDevice({ handle: 'alice', deviceLabel: 'Bob Phone' });

        A.write('worlds/from-a.json', '{"origin":"A"}');
        B.write('worlds/from-b.json', '{"origin":"B"}');

        const started = await A.call('POST', '/pair/start', {
            body: { label: '', categories: ['worlds', 'chats'] },
        });
        expect(started.status).toBe(200);
        expect(started.body).toMatchObject({
            label: '',
            labelAuto: true,
            categories: ['worlds', 'chats'],
            shortToken: expect.stringMatching(/^[0-9a-f]{7}$/),
            pairCode: expect.stringMatching(/^[0-9a-f]{64}$/),
            pinnedAddress: null,
        });
        expect(typeof started.body.lanStatus).toBe('string');
        expect(started.body.wordCodes && typeof started.body.wordCodes).toBe('object');

        const peerId = started.body.peerId;
        const encoded = encodeLanWordCode({ baseUrl: A.baseUrl, shortToken: started.body.shortToken });
        expect(encoded).not.toBeNull();
        const decoded = decodeLanWordCode(encoded.code);
        expect(decoded).toMatchObject({ ok: true, baseUrl: A.baseUrl, shortToken: started.body.shortToken });

        const accepted = await B.call('POST', '/pair/accept', {
            body: { peerBaseUrl: decoded.baseUrl, pairShortToken: decoded.shortToken, label: '' },
        });
        expect(accepted).toMatchObject({
            status: 200,
            body: {
                ok: true,
                backendId: peerId,
                label: 'Alice Desktop',
            },
        });

        await until(() => idle(A) && idle(B));

        const regA = await readRegistry({ userRoot: A.userRoot });
        const regB = await readRegistry({ userRoot: B.userRoot });
        expect(regA.backends[peerId].label).toBe('Bob Phone');
        expect(regA.backends[peerId].labelAuto).toBeUndefined();
        expect(regB.backends[peerId].label).toBe('Alice Desktop');
        expect(regB.backends[peerId].labelAuto).toBeUndefined();
        expect(regB.backends[peerId].categories).toEqual(['worlds', 'chats']);

        expect(A.read('worlds/from-b.json')).toBe('{"origin":"B"}');
        expect(B.read('worlds/from-a.json')).toBe('{"origin":"A"}');

        // Subsequent syncSecret-authenticated syncs continue working unchanged.
        A.write('worlds/second.json', '{"round":2}');
        const followUp = await syncService.trigger(A.owner, peerId, 'manual');
        expect(followUp.ok).toBe(true);
        await until(() => idle(A) && idle(B));
        expect(B.read('worlds/second.json')).toBe('{"round":2}');
    });

    test('explicit sender label is not overwritten during short-token pairing', async () => {
        const A = await createDevice({ handle: 'alice', deviceLabel: 'Alice Desktop' });
        const B = await createDevice({ handle: 'alice', deviceLabel: 'Bob Phone' });

        const started = await A.call('POST', '/pair/start', {
            body: { label: 'Primary Phone', categories: ['worlds'] },
        });
        expect(started.status).toBe(200);
        expect(started.body.label).toBe('Primary Phone');
        expect(started.body.labelAuto).toBe(false);

        const accepted = await B.call('POST', '/pair/accept', {
            body: { peerBaseUrl: A.baseUrl, pairShortToken: started.body.shortToken, label: 'Workstation' },
        });
        expect(accepted).toMatchObject({ status: 200, body: { ok: true, label: 'Workstation' } });
        await until(() => idle(A) && idle(B));

        const regA = await readRegistry({ userRoot: A.userRoot });
        const regB = await readRegistry({ userRoot: B.userRoot });
        expect(regA.backends[started.body.peerId].label).toBe('Primary Phone');
        expect(regB.backends[started.body.peerId].label).toBe('Workstation');
    });

    test('handle mismatch with valid shortToken returns 412 HANDLE_MISMATCH without consuming or penalizing shortToken', async () => {
        const A = await createDevice({ handle: 'alice', deviceLabel: 'Alice Host' });
        const bob = await createDevice({ handle: 'bob', deviceLabel: 'Bob Host' });
        const alicePeer = await createDevice({ handle: 'alice', deviceLabel: 'Alice Laptop' });

        const started = await A.call('POST', '/pair/start', {
            body: { label: '', categories: ['worlds'] },
        });
        expect(started.status).toBe(200);
        const { shortToken, peerId } = started.body;

        // Mismatched /pair/accept translates sender A's 412 into receiver Bob's perspective.
        const mismatchAccept = await bob.call('POST', '/pair/accept', {
            body: { peerBaseUrl: A.baseUrl, pairShortToken: shortToken, label: '' },
        });
        expect(mismatchAccept).toMatchObject({
            status: 412,
            body: { code: 'HANDLE_MISMATCH', gotHandle: 'alice', expectedHandle: 'bob', stage: 'offer' },
        });

        // Direct offer with mismatched handle also leaves shortToken untouched.
        const mismatchOffer = await A.call('POST', '/session/offer', {
            headers: { [PAIR_SHORT_TOKEN_HEADER]: shortToken },
            body: { handle: 'charlie', protocol: 2, callback: bob.userStore.selfCallback() },
        });
        expect(mismatchOffer).toMatchObject({
            status: 412,
            body: { code: 'HANDLE_MISMATCH', gotHandle: 'charlie', expectedHandle: 'alice' },
        });

        // Four wrong short-token guesses still leave shortToken unlocked if mismatch did not penalize it.
        for (let i = 0; i < 4; i++) {
            const wrong = `000000${i}`;
            const guessed = await A.call('POST', '/session/offer', {
                headers: { [PAIR_SHORT_TOKEN_HEADER]: wrong === shortToken ? 'fffffff' : wrong },
                body: { handle: 'alice', protocol: 2, callback: alicePeer.userStore.selfCallback() },
            });
            expect(guessed.status).toBe(401);
        }

        const accepted = await alicePeer.call('POST', '/pair/accept', {
            body: { peerBaseUrl: A.baseUrl, pairShortToken: shortToken, label: '' },
        });
        expect(accepted).toMatchObject({ status: 200, body: { ok: true, backendId: peerId } });
        await until(() => idle(A) && idle(alicePeer));
    });

    test('5 wrong X-Sync-Pair-Short-Token attempts lock the active shortToken while 64-hex pairCode still succeeds', async () => {
        expect(statusForSyncCode('PAIR_CODE_LOCKED')).toBe(401);
        expect(peerErrorCode(401, { code: 'PAIR_CODE_LOCKED' })).toBe('PAIR_CODE_LOCKED');

        const A = await createDevice({ handle: 'alice', deviceLabel: 'Alice Host' });
        const B = await createDevice({ handle: 'alice', deviceLabel: 'Alice Phone' });

        const started = await A.call('POST', '/pair/start', {
            body: { label: '', categories: ['worlds'] },
        });
        expect(started.status).toBe(200);
        const { peerId, pairCode, shortToken } = started.body;

        for (let i = 0; i < 5; i++) {
            const candidate = `111111${i}`;
            const res = await A.call('POST', '/session/offer', {
                headers: { [PAIR_SHORT_TOKEN_HEADER]: candidate === shortToken ? 'eeeeeee' : candidate },
                body: { handle: 'alice', protocol: 2, callback: B.userStore.selfCallback() },
            });
            expect(res.status).toBe(401);
        }

        const locked = await B.call('POST', '/pair/accept', {
            body: { peerBaseUrl: A.baseUrl, pairShortToken: shortToken, label: '' },
        });
        expect(locked).toMatchObject({
            status: 401,
            body: { code: 'PAIR_CODE_LOCKED', stage: 'offer' },
        });

        // The 256-bit pairCode from the same session still pairs cleanly.
        const fallbackPair = await B.call('POST', '/pair/accept', {
            body: {
                peerBaseUrl: A.baseUrl,
                remotePeerId: peerId,
                label: 'Alice Host',
                categories: ['worlds'],
                pairCode,
            },
        });
        expect(fallbackPair).toMatchObject({ status: 200, body: { ok: true, backendId: peerId } });
        await until(() => idle(A) && idle(B));
    });

    test('multi-candidate /pair/accept probes in parallel, skips unreachable deadUrl, aborts hanging probe, and rejects all-self-loopback candidates', async () => {
        const A = await createDevice({ handle: 'alice', deviceLabel: 'Alice Host' });
        const B = await createDevice({ handle: 'alice', deviceLabel: 'Alice Tablet' });
        A.write('worlds/multi.json', '{"ok":true}');

        // Self-loopback check rejects before any outbound request.
        const bPort = new URL(B.baseUrl).port;
        const beforeSelfRequests = [...B.requests];
        const selfRes = await B.call('POST', '/pair/accept', {
            body: {
                candidateBaseUrls: [B.baseUrl, `http://localhost:${bPort}`, `http://[::1]:${bPort}`],
                pairShortToken: '0123456',
                label: '',
            },
        });
        expect(selfRes).toMatchObject({
            status: 400,
            body: { code: 'SELF_LOOPBACK_LINK', stage: 'offer' },
        });
        expect(B.requests.slice(beforeSelfRequests.length)).toEqual(['POST /api/sync/v1/pair/accept']);

        // Closed port deadUrl + liveUrl succeeds on liveUrl.
        const closedPort = await allocateClosedPort();
        const closedUrl = `http://127.0.0.1:${closedPort}`;
        const start1 = await A.call('POST', '/pair/start', { body: { label: '', categories: ['worlds'] } });
        const accept1 = await B.call('POST', '/pair/accept', {
            body: {
                candidateBaseUrls: [closedUrl, A.baseUrl],
                pairShortToken: start1.body.shortToken,
                label: '',
            },
        });
        expect(accept1).toMatchObject({ status: 200, body: { ok: true, backendId: start1.body.peerId } });
        await until(() => idle(A) && idle(B));
        expect(B.read('worlds/multi.json')).toBe('{"ok":true}');
        expect((await readRegistry({ userRoot: B.userRoot })).backends[start1.body.peerId].lan.peerBaseUrl).toBe(A.baseUrl);

        // Hanging socket deadUrl is aborted immediately once liveUrl responds healthy.
        let hangingSocketClosed = false;
        const hangingServer = http.createServer((req, _res) => {
            req.socket.once('close', () => {
                hangingSocketClosed = true;
            });
        });
        await new Promise(resolve => hangingServer.listen(0, '127.0.0.1', resolve));
        const hangingUrl = `http://127.0.0.1:${hangingServer.address().port}`;
        try {
            const start2 = await A.call('POST', '/pair/start', { body: { label: '', categories: ['worlds'] } });
            const accept2 = await B.call('POST', '/pair/accept', {
                body: {
                    candidateBaseUrls: [hangingUrl, A.baseUrl],
                    pairShortToken: start2.body.shortToken,
                    label: '',
                },
            });
            expect(accept2).toMatchObject({ status: 200, body: { ok: true, backendId: start2.body.peerId } });
            await until(() => hangingSocketClosed && idle(A) && idle(B));
        } finally {
            hangingServer.closeAllConnections?.();
            await new Promise(resolve => hangingServer.close(resolve));
        }
    });

    test('sender lanStatus matrix enforces precedence and side-effect hygiene', async () => {
        const fakeListener = makeFakeLanListener();
        const A = await createDevice({ handle: 'alice', lanListener: fakeListener });

        // 1. public_host_only takes precedence even for non-admin multi-user accounts.
        process.env.LUKER_ENABLE_USER_ACCOUNTS = 'true';
        A.profile.admin = false;
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8000 };
        jest.spyOn(os, 'networkInterfaces').mockReturnValue({
            wlan0: [{ address: '192.168.10.20', family: 'IPv4', internal: false, cidr: '192.168.10.20/24' }],
        });
        const pubRes = await A.call('POST', '/pair/start', {
            headers: {
                'X-Forwarded-Proto': 'https',
                'X-Forwarded-Host': 'luker.example.com',
            },
            body: { label: '', categories: ['worlds'] },
        });
        expect(pubRes.status).toBe(200);
        expect(pubRes.body).toMatchObject({
            lanStatus: 'public_host_only',
            peerBaseUrl: 'https://luker.example.com',
            candidateBaseUrls: [],
            candidateDetails: [],
            wordCodes: {},
            pinnedAddress: null,
            peerId: expect.any(String),
            pairCode: expect.stringMatching(/^[0-9a-f]{64}$/),
            shortToken: null,
        });
        expect(fakeListener.registerPairingHold).not.toHaveBeenCalled();

        // Confirm no short token was registered in public_host_only while pairCode still authenticates.
        for (let i = 0; i < 5; i++) {
            expect(recordFailedShortTokenAttempt().lockedPeerIds).not.toContain(pubRes.body.peerId);
        }
        // Temporarily permit the loopback callback check so /session/offer exercises the minted pairCode.
        A.profile.admin = true;
        const pubOffer = await A.call('POST', '/session/offer', {
            headers: { [PAIR_CODE_HEADER]: pubRes.body.pairCode },
            body: { peerId: pubRes.body.peerId, protocol: 2, callback: A.userStore.selfCallback() },
        });
        A.profile.admin = false;
        expect(pubOffer.status).toBe(200);
        expect(pubOffer.body.peerId).toBe(pubRes.body.peerId);
        expect(pubOffer.body.token).toMatch(/^[0-9a-f]{64}$/);

        // Remove the public-host pending entry before verifying zero writes for permission_denied / pinned_unavailable.
        await updateRegistry({ userRoot: A.userRoot }, registry => { delete registry.backends[pubRes.body.peerId]; });

        // 2. permission_denied for non-admin on local 127.0.0.1 in both listen: false and listen: true.
        for (const listen of [false, true]) {
            globalThis.COMMAND_LINE_ARGS = { listen, port: 8000 };
            const denied = await A.call('POST', '/pair/start', {
                body: { label: '', categories: ['worlds'] },
            });
            expect(denied.status).toBe(200);
            expect(denied.body).toMatchObject({
                lanStatus: 'permission_denied',
                peerId: null,
                pairCode: null,
                shortToken: null,
                wordCodes: {},
                candidateBaseUrls: [],
                candidateDetails: [],
                pinnedAddress: null,
            });
            expect((await readRegistry({ userRoot: A.userRoot })).backends).toEqual({});
            expect(fakeListener.registerPairingHold).not.toHaveBeenCalled();
        }

        // 3. pinned_unavailable when listen: true and configured IPv4 address is absent.
        A.profile.admin = true;
        globalThis.COMMAND_LINE_ARGS = { listen: true, port: 8000, listenAddressIPv4: '192.0.2.55' };
        const pinnedRes = await A.call('POST', '/pair/start', {
            body: { label: '', categories: ['worlds'] },
        });
        expect(pinnedRes.status).toBe(200);
        expect(pinnedRes.body).toMatchObject({
            lanStatus: 'pinned_unavailable',
            pinnedAddress: '192.0.2.55',
            peerId: null,
            pairCode: null,
            shortToken: null,
            wordCodes: {},
        });
        expect((await readRegistry({ userRoot: A.userRoot })).backends).toEqual({});
        expect(fakeListener.registerPairingHold).not.toHaveBeenCalled();

        // 4. ready binds all autoSelect LAN candidates and populates wordCodes.
        jest.spyOn(os, 'networkInterfaces').mockReturnValue({
            wlan0: [{ address: '192.168.10.20', family: 'IPv4', internal: false, cidr: '192.168.10.20/24' }],
            eth0: [{ address: '10.20.30.40', family: 'IPv4', internal: false, cidr: '10.20.30.40/24' }],
        });
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8123 };
        const readyRes = await A.call('POST', '/pair/start', {
            body: { label: '', categories: ['worlds'] },
        });
        expect(readyRes.status).toBe(200);
        expect(readyRes.body.lanStatus).toBe('ready');
        expect(readyRes.body.pinnedAddress).toBeNull();
        expect(fakeListener.registerPairingHold).toHaveBeenCalledWith(expect.objectContaining({
            peerId: readyRes.body.peerId,
            handle: 'alice',
            addresses: ['192.168.10.20', '10.20.30.40'],
        }));
        const readyUrl = 'http://192.168.10.20:8123';
        expect(readyRes.body.wordCodes[readyUrl]).toEqual(expect.any(String));
        expect(decodeLanWordCode(readyRes.body.wordCodes[readyUrl])).toMatchObject({
            ok: true,
            baseUrl: readyUrl,
            shortToken: readyRes.body.shortToken,
        });

        // 5. deprioritized_only populates wordCodes for overlay interface with no auto-bind.
        fakeListener.registerPairingHold.mockClear();
        jest.spyOn(os, 'networkInterfaces').mockReturnValue({
            utun9: [{ address: '100.64.250.2', family: 'IPv4', internal: false, cidr: '100.64.250.2/32' }],
        });
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8123 };
        const deprioRes = await A.call('POST', '/pair/start', {
            body: { label: '', categories: ['worlds'] },
        });
        expect(deprioRes.status).toBe(200);
        expect(deprioRes.body.lanStatus).toBe('deprioritized_only');
        const overlayUrl = 'http://100.64.250.2:8123';
        expect(deprioRes.body.wordCodes[overlayUrl]).toEqual(expect.any(String));
        expect(decodeLanWordCode(deprioRes.body.wordCodes[overlayUrl])).toMatchObject({
            ok: true,
            baseUrl: overlayUrl,
            shortToken: deprioRes.body.shortToken,
        });
        expect(fakeListener.registerPairingHold).toHaveBeenCalledWith(expect.objectContaining({
            peerId: deprioRes.body.peerId,
            handle: 'alice',
            addresses: [],
        }));

        // 6. no_lan persists pending backend and mints credentials with empty wordCodes.
        fakeListener.registerPairingHold.mockClear();
        jest.spyOn(os, 'networkInterfaces').mockReturnValue({
            lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }],
        });
        const noLanRes = await A.call('POST', '/pair/start', {
            body: { label: '', categories: ['worlds'] },
        });
        expect(noLanRes.status).toBe(200);
        expect(noLanRes.body).toMatchObject({
            lanStatus: 'no_lan',
            wordCodes: {},
            pinnedAddress: null,
            pairCode: expect.stringMatching(/^[0-9a-f]{64}$/),
            shortToken: expect.stringMatching(/^[0-9a-f]{7}$/),
        });
        expect((await readRegistry({ userRoot: A.userRoot })).backends[noLanRes.body.peerId]).toBeDefined();
    });

    test('legacy 64-hex pairCode pairing and syncSecret syncs remain green', async () => {
        const A = await createDevice({ handle: 'alice', deviceLabel: 'Legacy A' });
        const B = await createDevice({ handle: 'alice', deviceLabel: 'Legacy B' });
        A.write('worlds/legacy.json', '{"legacy":1}');
        const peerId = await pair(A, B, { categories: ['worlds'] });
        await until(() => idle(A) && idle(B));
        expect(B.read('worlds/legacy.json')).toBe('{"legacy":1}');
        B.write('worlds/legacy-b.json', '{"legacy":2}');
        expect((await syncService.trigger(B.owner, peerId, 'manual')).ok).toBe(true);
        await until(() => idle(A) && idle(B));
        expect(A.read('worlds/legacy-b.json')).toBe('{"legacy":2}');
    });

    test('non-admin multi-candidate /pair/accept probes public candidate without pre-gating on private LAN permission', async () => {
        const fakeListener = makeFakeLanListener();
        const resolvedHosts = [];
        const observations = [];
        const B = await createDevice({
            handle: 'alice',
            lanListener: fakeListener,
            network: {
                resolveAll: async (hostname) => {
                    resolvedHosts.push(hostname);
                    return [{ address: '93.184.216.34', family: 4 }];
                },
                onValidatedDial: (observation) => {
                    observations.push(observation);
                    throw new Error('Public dial stopped after validation');
                },
            },
        });
        process.env.LUKER_ENABLE_USER_ACCOUNTS = 'true';
        B.profile.admin = false;
        globalThis.COMMAND_LINE_ARGS = { listen: false, port: 8000 };

        // Mixed [privateLanUrl, publicUrl] must not short-circuit before probing the public candidate.
        await B.call('POST', '/pair/accept', {
            body: {
                candidateBaseUrls: ['http://192.168.10.20:8000', 'http://public-peer.example.com:8000'],
                pairShortToken: '0123456',
                label: '',
            },
        });
        expect(resolvedHosts).toEqual(['public-peer.example.com']);
        expect(observations).toEqual([{
            hostname: 'public-peer.example.com',
            address: '93.184.216.34',
            family: 4,
            port: 8000,
        }]);
        expect(fakeListener.acquireAcceptHold).not.toHaveBeenCalled();

        // Single public candidate also skips private-LAN permission gate and accept-hold acquisition.
        resolvedHosts.length = 0;
        observations.length = 0;
        const publicOnly = await B.call('POST', '/pair/accept', {
            body: {
                peerBaseUrl: 'http://public-peer.example.com:8000',
                pairShortToken: '0123456',
                label: '',
            },
        });
        expect(publicOnly).toMatchObject({
            status: 502,
            body: { code: 'PEER_UNREACHABLE', detail: expect.stringContaining('Public dial stopped after validation'), stage: 'offer' },
        });
        expect(resolvedHosts).toEqual(['public-peer.example.com']);
        expect(observations).toEqual([{
            hostname: 'public-peer.example.com',
            address: '93.184.216.34',
            family: 4,
            port: 8000,
        }]);
        expect(fakeListener.acquireAcceptHold).not.toHaveBeenCalled();

        // Single literal private IP is still blocked with 403 SYNC_PRIVATE_ADDRESS before dialing.
        resolvedHosts.length = 0;
        observations.length = 0;
        const privateOnly = await B.call('POST', '/pair/accept', {
            body: {
                peerBaseUrl: 'http://192.168.10.20:8000',
                pairShortToken: '0123456',
                label: '',
            },
        });
        expect(privateOnly).toMatchObject({
            status: 403,
            body: { code: 'SYNC_PRIVATE_ADDRESS', stage: 'offer' },
        });
        expect(resolvedHosts).toEqual([]);
        expect(observations).toEqual([]);
        expect(fakeListener.acquireAcceptHold).not.toHaveBeenCalled();
    });

    test('multi-candidate /pair/accept with listen:true pinned to loopback acquires accept hold and advertises bound managed URL', async () => {
        const lanInterface = Object.values(os.networkInterfaces())
            .flat()
            .find(entry => entry && entry.family === 'IPv4' && !entry.internal);
        expect(lanInterface?.address).toBeTruthy();
        const lanIp = lanInterface.address;

        const closedPort = await allocateClosedPort();
        const managedUrl = `http://${lanIp}:8123`;
        let boundUrls = [];
        let receivedOfferBody = null;
        let released = false;

        const peerServer = http.createServer(async (req, res) => {
            if (req.method === 'GET' && req.url === '/api/sync/v1/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, protocol: 2, features: ['short-pair-token', 'multi-candidate'] }));
                return;
            }
            if (req.method === 'POST' && req.url === '/api/sync/v1/session/offer') {
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                receivedOfferBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ code: 'PAIR_CODE_EXPIRED', error: 'expired' }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise(resolve => peerServer.listen(0, lanIp, resolve));
        const peerPort = peerServer.address().port;
        const peerUrl = `http://${lanIp}:${peerPort}`;

        try {
            const fakeListener = makeFakeLanListener();
            fakeListener.acquireAcceptHold.mockImplementation(async () => {
                boundUrls = [managedUrl];
                return {
                    address: lanIp,
                    error: null,
                    release: async () => {
                        released = true;
                        boundUrls = [];
                    },
                };
            });

            const B = await createDevice({ handle: 'alice', lanListener: fakeListener });
            const origSelfCallback = B.userStore.selfCallback;
            B.userStore.selfCallback = () => {
                const base = origSelfCallback();
                return { ...base, baseUrls: [...base.baseUrls, ...boundUrls] };
            };
            globalThis.COMMAND_LINE_ARGS = {
                listen: true,
                listenAddressIPv4: '127.0.0.1',
                enableIPv6: false,
                port: 8000,
            };

            const res = await B.call('POST', '/pair/accept', {
                body: {
                    candidateBaseUrls: [`http://127.0.0.1:${closedPort}`, peerUrl],
                    pairShortToken: '0123456',
                    label: '',
                },
            });
            expect(res.status).toBe(401);
            expect(fakeListener.acquireAcceptHold).toHaveBeenCalledTimes(1);
            expect(fakeListener.acquireAcceptHold).toHaveBeenCalledWith({ peerBaseUrl: peerUrl });
            expect(receivedOfferBody?.callback?.baseUrls).toContain(managedUrl);
            expect(released).toBe(true);
        } finally {
            peerServer.closeAllConnections?.();
            await new Promise(resolve => peerServer.close(resolve));
        }
    });
});
