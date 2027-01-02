// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from '@jest/globals';
import {
    createFloorStateWithDeps,
    settleMessageDeleted,
} from '../../public/scripts/floor-state.js';
import {
    getFloorStateInstance,
    resetFloorStateInstance,
} from '../../public/scripts/extensions/memory-graph/persistence.js';

describe('memory-graph FloorState singleton reset lifecycle', () => {
    afterEach(async () => {
        await resetFloorStateInstance();
    });

    test('resetFloorStateInstance destroys the previous FloorState instance so structural settles do not multiply writes', async () => {
        const logState = {
            version: 1,
            commits: [
                { id: 'c1', floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
                { id: 'c2', floor: 1, swipeId: 0, patches: [{ op: 'add', path: '/b', value: 2 }] },
            ],
        };
        const liveChat = [
            { mes: 'm0', is_user: false, swipe_id: 0 },
            { mes: 'm1', is_user: false, swipe_id: 0 },
        ];
        let writeCount = 0;
        const deps = {
            getChatState: async (ns) => (ns === 'memory_graph__floor_log'
                ? { ok: true, state: structuredClone(logState) }
                : { ok: true, state: null }),
            updateChatState: async (ns, updater) => {
                if (ns === 'memory_graph__floor_log') {
                    writeCount += 1;
                    const next = updater(structuredClone(logState));
                    logState.commits = next.commits;
                }
                return { ok: true };
            },
            deleteChatState: async () => ({ ok: true }),
            buildObjectPatchOperationsAsync: async () => [],
            getChat: () => liveChat,
            getTarget: () => ({ avatar_url: 'alice.png', file_name: 'chat-a' }),
            getCurrentChatId: () => 'chat-a',
        };
        const mockContext = {
            createFloorState: async (opts) => createFloorStateWithDeps(opts, deps),
        };

        const inst1 = await getFloorStateInstance(mockContext);
        await inst1.get();
        await resetFloorStateInstance();

        const inst2 = await getFloorStateInstance(mockContext);
        await inst2.get();
        await resetFloorStateInstance();

        const inst3 = await getFloorStateInstance(mockContext);
        await inst3.get();

        liveChat.pop();
        await settleMessageDeleted(1);

        expect(writeCount).toBe(1);
        expect(logState.commits).toHaveLength(1);
        expect(logState.commits[0].id).toBe('c1');
    });

    test('late rejection from an old pending createFloorState after reset does not clear the newer instance cache or leak allInstances', async () => {
        const logState = {
            version: 1,
            commits: [
                { id: 'c1', floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
                { id: 'c2', floor: 1, swipeId: 0, patches: [{ op: 'add', path: '/b', value: 2 }] },
            ],
        };
        const liveChat = [
            { mes: 'm0', is_user: false, swipe_id: 0 },
            { mes: 'm1', is_user: false, swipe_id: 0 },
        ];
        let writeCount = 0;
        let createCount = 0;
        let rejectFirstPending;

        const deps = {
            getChatState: async (ns) => (ns === 'memory_graph__floor_log'
                ? { ok: true, state: structuredClone(logState) }
                : { ok: true, state: null }),
            updateChatState: async (ns, updater) => {
                if (ns === 'memory_graph__floor_log') {
                    writeCount += 1;
                    const next = updater(structuredClone(logState));
                    logState.commits = next.commits;
                }
                return { ok: true };
            },
            deleteChatState: async () => ({ ok: true }),
            buildObjectPatchOperationsAsync: async () => [],
            getChat: () => liveChat,
            getTarget: () => ({ avatar_url: 'alice.png', file_name: 'chat-a' }),
            getCurrentChatId: () => 'chat-a',
        };
        const mockContext = {
            createFloorState: (opts) => {
                createCount += 1;
                if (createCount === 1) {
                    return new Promise((_resolve, reject) => {
                        rejectFirstPending = reject;
                    });
                }
                return Promise.resolve(createFloorStateWithDeps(opts, deps));
            },
        };

        const staleAttempt = getFloorStateInstance(mockContext);
        const resetPromise = resetFloorStateInstance();

        // While the stale promise is still pending, create a fresh replacement instance.
        const freshInst = await getFloorStateInstance(mockContext);
        await freshInst.get();

        // Now let the old pending promise reject late.
        rejectFirstPending(new Error('stale init failed'));
        await expect(staleAttempt).rejects.toThrow('stale init failed');
        await resetPromise;

        // The cached singleton must still point to freshInst (no duplicate instance created).
        const cachedInst = await getFloorStateInstance(mockContext);
        expect(cachedInst).toBe(freshInst);
        expect(createCount).toBe(2);

        liveChat.pop();
        await settleMessageDeleted(1);
        expect(writeCount).toBe(1);
        expect(logState.commits).toHaveLength(1);
        expect(logState.commits[0].id).toBe('c1');
    });
});
