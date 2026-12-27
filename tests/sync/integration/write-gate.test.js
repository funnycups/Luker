import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';

import { makeEndpointHarness } from '../../storage/harness/endpoint-harness.js';
import { router as settingsRouter } from '../../../src/endpoints/settings.js';
import { router as worldInfoRouter } from '../../../src/endpoints/worldinfo.js';
import {
    acquireWriter,
    getGateState,
    runGatedWrite,
    setDirtyListener,
    syncWriteGateMiddleware,
} from '../../../src/sync/in-progress-gate.js';
import { startLanDevice, pair } from '../_lib/lan-devices.js';
import { upsertLanBackend } from '../../../src/sync/state.js';
import { registerSyncHooks } from '../../../src/sync/pipeline/sync-hooks.js';

const IDLE = { readers: 0, writerHeld: false, waitingReaders: 0, waitingWriters: 0 };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
    while (!predicate()) await tick();
}

describe('sync write gate with real routers (FS)', () => {
    let h;
    beforeEach(async () => {
        setDirtyListener(null);
        h = await makeEndpointHarness({
            mode: 'fs',
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use('/api/settings', settingsRouter);
                app.use('/api/worldinfo', worldInfoRouter);
            },
        });
    });
    afterEach(async () => {
        setDirtyListener(null);
        if (h) await h.cleanup();
    });

    test('a settings save during a writer hold waits then lands and marks dirty', async () => {
        const probe = jest.fn();
        setDirtyListener(probe);
        const settingsPath = path.join(h.dirs.root, 'settings.json');
        const release = await acquireWriter(h.dirs.root);
        let settled = false;
        const pending = request(h.server).post('/api/settings/save').send({ user_name: 'during' }).then((r) => { settled = true; return r; });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(settled).toBe(false);
        expect(fs.existsSync(settingsPath)).toBe(false);
        release();
        const res = await pending;
        expect(res.status).toBe(200);
        expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).user_name).toBe('during');
        await until(() => probe.mock.calls.length === 1);
        expect(probe).toHaveBeenCalledWith({ handle: h.handle, userRoot: h.dirs.root });
    });

    test('a rejected world edit does not mark dirty and an accepted one does', async () => {
        const probe = jest.fn();
        setDirtyListener(probe);
        await request(h.server).post('/api/worldinfo/edit').send({}).expect(400);
        await until(() => getGateState(h.dirs.root).readers === 0);
        await tick();
        expect(probe).not.toHaveBeenCalled();
        await request(h.server).post('/api/worldinfo/edit').send({ name: 'Lore', data: { entries: {} } }).expect(200);
        await until(() => probe.mock.calls.length === 1);
        expect(probe).toHaveBeenCalledWith({ handle: h.handle, userRoot: h.dirs.root });
    });
});

describe('write gate around LAN syncs', () => {
    let A;
    let B;
    beforeEach(async () => {
        A = await startLanDevice();
        B = await startLanDevice();
    });
    afterEach(async () => {
        await A.close();
        await B.close();
    });

    test('a manual sync leaves the gate idle and a failed sync still releases it', async () => {
        const id = await pair(A, B);
        B.write('worlds/w.json', '{}');
        await B.call('POST', `/backends/${id}/sync`);
        await until(() => A.idle() && B.idle());
        expect(getGateState(B.userRoot)).toEqual(IDLE);

        await upsertLanBackend({ userRoot: B.userRoot, backendId: id, label: 'A device', categories: ['worlds', 'chats'], peerBaseUrl: 'http://127.0.0.1:9' });
        expect((await B.call('POST', `/backends/${id}/sync`)).body).toMatchObject({ ok: false, code: 'PEER_UNREACHABLE' });
        expect(getGateState(B.userRoot)).toEqual(IDLE);
    });

    test('a write waits while a sync holds the writer gate and then succeeds', async () => {
        const id = await pair(A, B);
        A.write('worlds/from-a.json', '{"from":"A"}');

        let releaseHook;
        let markReached;
        const reached = new Promise(resolve => { markReached = resolve; });
        const held = new Promise(resolve => { releaseHook = resolve; });
        const unregister = registerSyncHooks({
            afterReconcile: async (owner) => {
                if (owner.userRoot === B.userRoot) {
                    markReached();
                    await held;
                }
            },
        });

        try {
            const sync = B.call('POST', `/backends/${id}/sync`);
            await reached;
            let wrote = false;
            const write = runGatedWrite({ userRoot: B.userRoot, handle: 'u' }, async () => {
                B.write('worlds/user.json', '{}');
                wrote = true;
            });
            await new Promise(resolve => setImmediate(resolve));
            expect(wrote).toBe(false);
            expect(getGateState(B.userRoot)).toMatchObject({ writerHeld: true, waitingReaders: 1 });
            releaseHook();
            await write;
            expect(wrote).toBe(true);
            expect((await sync).body.ok).toBe(true);
        } finally {
            releaseHook?.();
            unregister();
        }
    });
});
