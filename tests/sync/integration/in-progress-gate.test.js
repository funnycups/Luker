import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';

import { startLanDevice, pair } from '../_lib/lan-devices.js';
import { upsertLanBackend } from '../../../src/sync/state.js';
import { getGateState, runGatedWrite } from '../../../src/sync/in-progress-gate.js';
import { registerSyncHooks } from '../../../src/sync/pipeline/sync-hooks.js';

const IDLE = { readers: 0, writerHeld: false, waitingReaders: 0, waitingWriters: 0 };

describe('the write gate around LAN syncs', () => {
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

    test('a manual sync leaves the gate idle when it returns', async () => {
        const id = await pair(A, B);
        B.write('worlds/w.json', '{}');
        await B.call('POST', `/backends/${id}/sync`);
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

    test('a failed sync still releases the gate', async () => {
        const id = await pair(A, B);
        await upsertLanBackend({ userRoot: B.userRoot, backendId: id, label: 'A device', categories: ['worlds', 'chats'], peerBaseUrl: 'http://127.0.0.1:9' });
        expect((await B.call('POST', `/backends/${id}/sync`)).body).toMatchObject({ ok: false, code: 'PEER_UNREACHABLE' });
        expect(getGateState(B.userRoot)).toEqual(IDLE);
    });
});
