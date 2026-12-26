import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import request from 'supertest';

import { makeEndpointHarness } from '../../storage/harness/endpoint-harness.js';
import { router as syncRouter } from '../../../src/endpoints/sync.js';
import { isBasicAuthExemptRequest } from '../../../src/middleware/basicAuth.js';
import { createSyncSession } from '../../../src/sync/session.js';
import { startLanDevice } from '../_lib/lan-devices.js';
import { readRegistry, upsertLanBackend } from '../../../src/sync/state.js';
import { ensureShadowRepo } from '../../../src/sync/shadow.js';
import { readCommitFiles } from '../../../src/sync/pipeline/git-tree.js';

const SECRET = 'c'.repeat(64);
const PEER = 'u@0a1b2c3d';

describe('sync session lifecycle, health & auth exemptions', () => {
    let device;

    beforeEach(async () => {
        device = await startLanDevice();
        await upsertLanBackend({ userRoot: device.userRoot, backendId: PEER, label: 'p', categories: [], syncSecret: SECRET });
    });

    afterEach(async () => {
        await device.close();
    });

    const offer = (extra = {}) => device.offer({ peerId: PEER, label: 'p', protocol: 2, ...extra }, { secret: SECRET });
    const bearer = token => ({ headers: { Authorization: `Bearer ${token}` } });

    test('GET /health reports protocol 2 + features and basic-auth exemptions match contract', async () => {
        expect(await device.call('GET', '/health')).toEqual({
            status: 200,
            body: { ok: true, protocol: 2, features: ['short-pair-token', 'multi-candidate'] },
        });
        expect(isBasicAuthExemptRequest({ path: '/api/sync/v1/health', method: 'GET', headers: {} })).toBe(true);
        expect(isBasicAuthExemptRequest({ path: '/api/sync/v1/session/offer', method: 'POST', headers: { 'x-sync-peer-secret': 'a'.repeat(64) } })).toBe(true);
        expect(isBasicAuthExemptRequest({ path: '/api/sync/v1/session/offer', method: 'POST', headers: {} })).toBe(false);
        expect(isBasicAuthExemptRequest({ path: '/api/sync/v1/backends', method: 'GET', headers: {} })).toBe(false);
    });

    test('POST /session/offer issues a usable bearer token and rejects missing/blank peerId', async () => {
        const r = await offer();
        expect(r.status).toBe(200);
        expect(r.body.token).toMatch(/^[a-f0-9]{64}$/);
        expect(r.body.url).toContain('/api/sync/v1/session/manifest');
        expect(r.body.expiresAt).toBeGreaterThan(Date.now());
        expect(r.body.peerId).toBe(PEER);
        expect(r.body.protocol).toBe(2);

        const m = await device.call('GET', '/session/manifest', bearer(r.body.token));
        expect(m.status).toBe(200);
        expect(m.body).toEqual(expect.objectContaining({ peerId: PEER, handle: device.handle }));

        const noPeer = await device.offer({ label: 'no peerId', protocol: 2 }, { secret: SECRET });
        expect(noPeer.status).toBe(400);
        expect(noPeer.body.error).toMatch(/peerId/i);

        const blankPeer = await device.offer({ peerId: '   ', label: 'still no peerId', protocol: 2 }, { secret: SECRET });
        expect(blankPeer.status).toBe(400);
    });

    test('the offer body categories are ignored', async () => {
        await upsertLanBackend({ userRoot: device.userRoot, backendId: PEER, label: 'p', categories: ['worlds'] });
        device.write('worlds/w.json', '{"a":1}');
        device.write('chats/Seraphina/c1.jsonl', '{"chat_metadata":{}}\n');
        const r = await offer({ categories: ['chats'] });
        expect(r.status).toBe(200);
        expect((await readRegistry({ userRoot: device.userRoot })).backends[PEER].categories).toEqual(['worlds']);
        const manifest = await device.call('GET', '/session/manifest', bearer(r.body.token));
        const { gitDir } = await ensureShadowRepo({ userRoot: device.userRoot, peerId: PEER });
        const files = await readCommitFiles({ gitdir: gitDir, commitOid: manifest.body.headOid });
        expect([...files.keys()]).toEqual(['worlds/w.json']);
    });

    test('POST /session/close invalidates the bearer token and requires a valid bearer', async () => {
        expect((await device.call('POST', '/session/close')).status).toBe(401);
        expect((await device.call('POST', '/session/close', bearer('not-hex'))).status).toBe(401);
        expect((await device.call('POST', '/session/close', bearer('a'.repeat(64)))).status).toBe(401);

        const r = await offer();
        expect(r.status).toBe(200);
        const token = r.body.token;
        expect((await device.call('GET', '/session/manifest', bearer(token))).status).toBe(200);
        expect(await device.call('POST', '/session/close', bearer(token))).toEqual({ status: 200, body: { ok: true } });
        expect((await device.call('GET', '/session/manifest', bearer(token))).status).toBe(401);
    });
});

describe('sync router bearer-token validation on mounted Express app (FS)', () => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode: 'fs',
            mount: app => app.use('/api/sync/v1', syncRouter),
        });
    });

    test('GET /session/manifest accepts issued session tokens and rejects missing, malformed, or unknown tokens', async () => {
        await upsertLanBackend({ userRoot: harness.dirs.root, backendId: 'alice@phone', label: 'Phone', categories: [] });
        await ensureShadowRepo({ userRoot: harness.dirs.root, peerId: 'alice@phone' });
        const { token, expiresAt } = createSyncSession({
            handle: 'alice',
            peerId: 'alice@phone',
            userRoot: harness.dirs.root,
        });

        const ok = await request(harness.server)
            .get('/api/sync/v1/session/manifest')
            .set('Authorization', `Bearer ${token}`);
        expect(ok.status).toBe(200);
        expect(ok.body).toEqual({ handle: 'alice', peerId: 'alice@phone', expiresAt, headOid: null, incomingOid: null });

        await request(harness.server).get('/api/sync/v1/session/manifest').expect(401);
        await request(harness.server).get('/api/sync/v1/session/manifest').set('Authorization', 'Bearer not-hex').expect(401);
        await request(harness.server).get('/api/sync/v1/session/manifest').set('Authorization', `Bearer ${'z'.repeat(64)}`).expect(401);
        await request(harness.server).get('/api/sync/v1/session/manifest').set('Authorization', `Bearer ${'a'.repeat(64)}`).expect(401);
    });
});
