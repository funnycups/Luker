import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import path from 'node:path';

import { makeEndpointHarness } from '../../storage/harness/endpoint-harness.js';
import { getChatRepo, getStorageEngine } from '../../../src/storage/index.js';
import { ensureRecentChatIndex } from '../../../src/chats/recent-index.js';
import { runSyncCycle } from '../../../src/sync/pipeline/cycle.js';
import { runAfterReconcile, runBeforeSnapshot } from '../../../src/sync/pipeline/sync-hooks.js';
import { DirectoryBackend } from '../_lib/directory-backend.js';
import { BACKEND_ID, makeDevice, makeRemote } from '../_lib/devices.js';

describe('recent chat index invalidation across sync', () => {
    let harness;
    let remote;
    let owner;

    const syncCtx = (categories = ['chats']) => ({
        userRoot: harness.dirs.root,
        handle: harness.handle,
        directories: harness.dirs,
        backendId: BACKEND_ID,
        categories,
        engine: getStorageEngine(),
        backend: new DirectoryBackend({ id: BACKEND_ID, remoteDir: remote.remoteDir, userRoot: harness.dirs.root }),
        beforeSnapshot: () => runBeforeSnapshot(owner),
        onLiveApplied: report => runAfterReconcile(owner, report),
    });

    beforeEach(async () => {
        remote = await makeRemote();
        harness = await makeEndpointHarness({ mode: 'sqlite', mount: () => {} });
        owner = { handle: harness.handle, userRoot: harness.dirs.root, directories: harness.dirs };
    });

    afterEach(async () => {
        await harness.cleanup();
        remote.cleanup();
    });

    test('reconciled SQL chat invalidates recentChatIndexCache and stores millisecond timestamps', async () => {
        await getChatRepo().save(
            harness.handle,
            'Alice',
            'initial',
            { user_name: 'U', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'U', is_user: true, mes: 'hello' }],
            null,
        );
        const initialIndex = await ensureRecentChatIndex(owner);
        expect(initialIndex.size).toBe(1);

        const peer = makeDevice({ remoteDir: remote.remoteDir, categories: ['chats'] });
        try {
            const beforeSyncMs = Date.now();
            peer.write(
                'chats/Alice/synced_chat.jsonl',
                `${JSON.stringify({ user_name: 'U', character_name: 'Alice', chat_metadata: {} })}\n${JSON.stringify({ name: 'Alice', is_user: false, mes: 'from peer' })}\n`,
            );
            await runSyncCycle(peer.ctx);
            await runSyncCycle(syncCtx(['chats']));
            const afterSyncMs = Date.now();

            const refreshedIndex = await ensureRecentChatIndex(owner);
            const syncedPath = path.resolve(harness.dirs.chats, 'Alice', 'synced_chat.jsonl');
            expect(refreshedIndex.has(syncedPath)).toBe(true);
            const entry = refreshedIndex.get(syncedPath);
            expect(entry.mes).toBe('from peer');
            expect(entry.sort_time).toBeGreaterThanOrEqual(beforeSyncMs);
            expect(entry.sort_time).toBeLessThanOrEqual(afterSyncMs);
        } finally {
            peer.cleanup();
        }
    });

    test('newly enabled chats category seeded in snapshotStep invalidates recentChatIndexCache', async () => {
        const peer = makeDevice({ remoteDir: remote.remoteDir, categories: ['characters', 'chats'] });
        try {
            peer.write('characters/Alice.png', 'PNG');
            peer.write(
                'chats/Alice/seeded_chat.jsonl',
                `${JSON.stringify({ user_name: 'U', character_name: 'Alice', chat_metadata: {} })}\n${JSON.stringify({ name: 'Alice', is_user: false, mes: 'seeded message' })}\n`,
            );
            await runSyncCycle(peer.ctx);

            // First sync only characters so chats is initially disabled on this device.
            await runSyncCycle(syncCtx(['characters']));
            const warmBefore = await ensureRecentChatIndex(owner);
            expect(warmBefore.size).toBe(0);

            // Enable chats: snapshotStep seeds remote chats without conflicts.
            const outcome = await runSyncCycle(syncCtx(['characters', 'chats']));
            expect(outcome.seeded?.written).toContain('chats/Alice/seeded_chat.jsonl');

            const warmAfter = await ensureRecentChatIndex(owner);
            const seededPath = path.resolve(harness.dirs.chats, 'Alice', 'seeded_chat.jsonl');
            expect(warmAfter.has(seededPath)).toBe(true);
            expect(warmAfter.get(seededPath).mes).toBe('seeded message');
        } finally {
            peer.cleanup();
        }
    });
});
