import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';

import { makeEndpointHarness } from '../../storage/harness/endpoint-harness.js';
import { getChatRepo, getStorageEngine } from '../../../src/storage/index.js';
import { router as statsRouter, flushStatsForHandle, registerStatsSyncHooks } from '../../../src/endpoints/stats.js';
import { write as writeCardChunk } from '../../../src/character-card-parser.js';
import {
    getCachedCharacterResourceView,
    readCharacterData,
    rememberCharacterResourceView,
} from '../../../src/characters/cache.js';
import { buildCharacterSourceView } from '../../../src/character-resource-view.js';
import { createSkillRepository } from '../../../src/skills/repository.js';
import { createMemoryIndex } from '../../../src/skills/memory-index.js';
import { setSkillMemoryIndexInvalidator } from '../../../src/skills/index-invalidation.js';
import { ensureRecentChatIndex } from '../../../src/chats/recent-index.js';
import { runSyncCycle } from '../../../src/sync/pipeline/cycle.js';
import { getLiveReconcileState, resetLiveReconcileState, runAfterReconcile, runBeforeSnapshot } from '../../../src/sync/pipeline/sync-hooks.js';
import { withWriterLock, setDirtyListener, getGateState } from '../../../src/sync/in-progress-gate.js';
import { readBlobBytes, readCommitFiles } from '../../../src/sync/pipeline/git-tree.js';
import { DirectoryBackend } from '../_lib/directory-backend.js';
import { until } from '../_lib/until.js';
import { BACKEND_ID, makeDevice, makeRemote, remoteHead } from '../_lib/devices.js';

const SEED_PNG = fileURLToPath(new URL('../../../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function buildCardPngBuffer(name, description) {
    return writeCardChunk(SEED_BUFFER, JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: { name, description, personality: '', scenario: '', first_mes: 'Hello', mes_example: '' },
    }));
}

function makeSyncCtx(harness, remote, owner, categories) {
    return {
        userRoot: harness.dirs.root,
        handle: harness.handle,
        directories: harness.dirs,
        backendId: BACKEND_ID,
        categories,
        engine: getStorageEngine(),
        backend: new DirectoryBackend({ id: BACKEND_ID, remoteDir: remote.remoteDir, userRoot: harness.dirs.root }),
        beforeSnapshot: () => runBeforeSnapshot(owner),
        onLiveApplied: report => runAfterReconcile(owner, report),
    };
}

describe('character cache and skill memory index invalidation across sync', () => {
    let harness;
    let remote;
    let owner;
    let previousSkillInvalidator;

    beforeEach(async () => {
        remote = await makeRemote();
        harness = await makeEndpointHarness({ mode: 'fs', mount: () => {} });
        owner = { handle: harness.handle, userRoot: harness.dirs.root, directories: harness.dirs };
        previousSkillInvalidator = setSkillMemoryIndexInvalidator(null);
    });

    afterEach(async () => {
        setSkillMemoryIndexInvalidator(previousSkillInvalidator ?? null);
        await harness.cleanup();
        remote.cleanup();
    });

    test('reconciled character updates invalidate character resource views and card caches', async () => {
        const peer = makeDevice({ remoteDir: remote.remoteDir, categories: ['characters'] });
        try {
            peer.write('characters/Alice.png', buildCardPngBuffer('Alice', 'Initial description'));
            await runSyncCycle(peer.ctx);
            await runSyncCycle(makeSyncCtx(harness, remote, owner, ['characters']));

            const cardPath = path.join(harness.dirs.characters, 'Alice.png');
            const initialRaw = await readCharacterData(cardPath);
            expect(JSON.parse(initialRaw)?.data?.description).toBe('Initial description');
            rememberCharacterResourceView(harness.handle, 'Alice.png', {
                raw: initialRaw,
                view: buildCharacterSourceView({ raw: initialRaw, account: harness.handle, avatar: 'Alice.png' }),
                fieldRepresentations: new Map(),
                fieldsDirectoryRepresentation: null,
            });
            expect(getCachedCharacterResourceView(harness.handle, 'Alice.png')).toBeDefined();

            peer.write('characters/Alice.png', buildCardPngBuffer('Alice', 'Updated via sync'));
            await runSyncCycle(peer.ctx);
            await runSyncCycle(makeSyncCtx(harness, remote, owner, ['characters']));

            expect(getCachedCharacterResourceView(harness.handle, 'Alice.png')).toBeUndefined();
            expect(JSON.parse(await readCharacterData(cardPath))?.data?.description).toBe('Updated via sync');
        } finally {
            peer.cleanup();
        }
    });

    test('reconciled skill updates and deletions invalidate skill memory index', async () => {
        const repo = createSkillRepository(harness.dirs.root);
        const memoryIndex = createMemoryIndex(repo);
        let pendingRebuild = Promise.resolve();
        setSkillMemoryIndexInvalidator((handle) => {
            if (handle === harness.handle) pendingRebuild = memoryIndex.invalidate();
        });
        await memoryIndex.rebuild();
        expect(memoryIndex.getVisible({})).toEqual([]);

        const peer = makeDevice({ remoteDir: remote.remoteDir, categories: ['skills'] });
        try {
            peer.write('skills/global/synced-guide/SKILL.md', '---\nname: synced-guide\ndescription: Synced skill guide\n---\nGuide body.\n');
            await runSyncCycle(peer.ctx);
            await runSyncCycle(makeSyncCtx(harness, remote, owner, ['skills']));
            await pendingRebuild;
            expect(memoryIndex.getVisible({}).map(entry => entry.name)).toEqual(['synced-guide']);

            peer.remove('skills/global/synced-guide/SKILL.md');
            await runSyncCycle(peer.ctx);
            await runSyncCycle(makeSyncCtx(harness, remote, owner, ['skills']));
            await pendingRebuild;
            expect(memoryIndex.getVisible({})).toEqual([]);
        } finally {
            peer.cleanup();
        }
    });

    test('reconciled global state updates classify as global-states rather than settings', async () => {
        resetLiveReconcileState(harness.handle);
        const peer = makeDevice({ remoteDir: remote.remoteDir, categories: ['global-states'] });
        try {
            const payload = JSON.stringify({ version: 2, sessions: [{ id: 's1', kind: 'ask', title: 'Synced ask', updatedAt: 100 }] });
            peer.write('states/workbench_sessions.json', payload);
            await runSyncCycle(peer.ctx);

            const beforeSeq = getLiveReconcileState(harness.handle).liveReconcileSeq;
            await runSyncCycle(makeSyncCtx(harness, remote, owner, ['global-states']));

            const liveState = getLiveReconcileState(harness.handle);
            expect(liveState.liveReconcileSeq).toBe(beforeSeq + 1);
            expect(liveState.lastReconcileCategories).toEqual(['global-states']);
        } finally {
            peer.cleanup();
        }
    });
});

describe('recent chat index invalidation across SQL sync', () => {
    let harness;
    let remote;
    let owner;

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
            harness.handle, 'Alice', 'initial',
            { user_name: 'U', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'U', is_user: true, mes: 'hello' }],
            null,
        );
        expect((await ensureRecentChatIndex(owner)).size).toBe(1);

        const peer = makeDevice({ remoteDir: remote.remoteDir, categories: ['chats'] });
        try {
            const beforeSyncMs = Date.now();
            peer.write(
                'chats/Alice/synced_chat.jsonl',
                `${JSON.stringify({ user_name: 'U', character_name: 'Alice', chat_metadata: {} })}\n${JSON.stringify({ name: 'Alice', is_user: false, mes: 'from peer' })}\n`,
            );
            await runSyncCycle(peer.ctx);
            await runSyncCycle(makeSyncCtx(harness, remote, owner, ['chats']));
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

            await runSyncCycle(makeSyncCtx(harness, remote, owner, ['characters']));
            expect((await ensureRecentChatIndex(owner)).size).toBe(0);

            const outcome = await runSyncCycle(makeSyncCtx(harness, remote, owner, ['characters', 'chats']));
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

describe('stats around sync', () => {
    let harness;
    let remote;
    let unregister;
    let owner;
    const statsFile = () => JSON.parse(fs.readFileSync(path.join(harness.dirs.root, 'stats.json'), 'utf8'));

    beforeEach(async () => {
        setDirtyListener(null);
        remote = await makeRemote();
        harness = await makeEndpointHarness({ mode: 'fs', mount: app => app.use('/api/stats', statsRouter) });
        owner = { handle: harness.handle, userRoot: harness.dirs.root, directories: harness.dirs };
        unregister = registerStatsSyncHooks();
    });
    afterEach(async () => {
        unregister();
        setDirtyListener(null);
        await harness.cleanup();
        remote.cleanup();
    });

    test('in-memory stats are flushed before the snapshot without a dirty mark', async () => {
        const dirty = [];
        setDirtyListener(info => dirty.push(info));
        expect((await request(harness.server).post('/api/stats/update').send({ Seraphina: { user_word_count: 42 } })).status).toBe(200);
        await runSyncCycle(makeSyncCtx(harness, remote, owner, ['stats']));
        const files = await readCommitFiles({ gitdir: remote.remoteDir, commitOid: await remoteHead(remote.remoteDir) });
        const pushed = JSON.parse((await readBlobBytes({ gitdir: remote.remoteDir, oid: files.get('stats.json').oid })).toString('utf8'));
        expect(pushed.Seraphina.user_word_count).toBe(42);
        expect(dirty).toEqual([]);
    });

    test('a synced stats.json from another device becomes the in-memory stats', async () => {
        const A = makeDevice({ remoteDir: remote.remoteDir, categories: ['stats'] });
        try {
            A.write('stats.json', JSON.stringify({ Seraphina: { user_word_count: 7 }, timestamp: 3 }));
            await runSyncCycle(A.ctx);
            await runSyncCycle(makeSyncCtx(harness, remote, owner, ['stats']));
            expect((await request(harness.server).post('/api/stats/get')).body).toEqual({ Seraphina: { user_word_count: 7 }, timestamp: 3 });
        } finally {
            A.cleanup();
        }
    });

    test('a flush waiting on the gate cannot overwrite stats.json written by a sync', async () => {
        expect((await request(harness.server).post('/api/stats/update').send({ Seraphina: { user_word_count: 1 } })).status).toBe(200);
        const synced = { Seraphina: { user_word_count: 99 }, timestamp: 5 };
        let release;
        const writer = withWriterLock(harness.dirs.root, () => new Promise(resolve => { release = resolve; }));
        await until(() => getGateState(harness.dirs.root).writerHeld && release);
        fs.writeFileSync(path.join(harness.dirs.root, 'stats.json'), JSON.stringify(synced));
        const flush = flushStatsForHandle(owner);
        await new Promise(resolve => setImmediate(resolve));
        expect(getGateState(harness.dirs.root).waitingReaders).toBe(1);
        await runAfterReconcile(owner, { written: ['stats.json'], deleted: [], alreadyApplied: [], skipped: [], ignored: [] });
        release();
        await writer;
        await flush;
        expect(statsFile().Seraphina.user_word_count).toBe(99);
        expect((await request(harness.server).post('/api/stats/get')).body).toEqual(statsFile());
    });

    test('stats updated after the last flush are merged over a synced stats.json and saved by the next flush', async () => {
        const update = body => request(harness.server).post('/api/stats/update').send(body);
        expect((await update({ Seraphina: { user_word_count: 1 }, Lilith: { user_word_count: 4 } })).status).toBe(200);
        await flushStatsForHandle(owner);
        const flushedAt = Date.now();
        await until(() => Date.now() > flushedAt);
        expect((await update({ Seraphina: { user_word_count: 5 }, Lilith: { user_word_count: 4 }, Mira: { user_word_count: 2 } })).status).toBe(200);
        fs.writeFileSync(path.join(harness.dirs.root, 'stats.json'), JSON.stringify({ Seraphina: { user_word_count: 3 }, Other: { user_word_count: 8 }, timestamp: 5 }));
        await runAfterReconcile(owner, { written: ['stats.json'], deleted: [], alreadyApplied: [], skipped: [], ignored: [] });
        const merged = (await request(harness.server).post('/api/stats/get')).body;
        expect(merged).toMatchObject({ Seraphina: { user_word_count: 5 }, Mira: { user_word_count: 2 }, Other: { user_word_count: 8 } });
        expect(merged.Lilith).toBeUndefined();
        await flushStatsForHandle(owner);
        expect(statsFile()).toEqual(merged);
    });
});
