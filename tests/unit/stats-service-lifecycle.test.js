import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import storage from 'node-persist';
import request from 'supertest';

import { testWithResources } from '../harness/jest.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';
import { StorageReadOnlyError } from '../../src/storage/errors.js';
import { getChatRepo, getStatsRepo, setReadOnly } from '../../src/storage/index.js';
import { ChatRepo } from '../../src/storage/repositories/chat-repo.js';
import { withWriterLock } from '../../src/sync/in-progress-gate.js';
import { initUserStorage, toKey } from '../../src/users.js';
import { router as statsRouter } from '../../src/endpoints/stats.js';
import * as statsEndpoint from '../../src/endpoints/stats.js';
import {
    calculateTotalGenTimeAndWordCountFromBody,
    evictStatsForHandle,
    flushAllStats,
    flushStatsForHandle,
    getStatsForHandle,
    init,
    recreateStats,
    registerStatsSyncHooks,
    reloadStatsForHandle,
    replaceAllStatsFromStorage,
    replaceStatsFromStorage,
    updateCharStatsForHandle,
} from '../../src/stats/service.js';

const HEADER = { user_name: 'tester', character_name: 'Alice', chat_metadata: {} };

describe('stats service lifecycle and bounded recreation', () => {
    const touchedHandles = new Set();

    afterEach(() => {
        setReadOnly(false);
        jest.restoreAllMocks();
        for (const handle of touchedHandles) {
            evictStatsForHandle(handle);
        }
        touchedHandles.clear();
    });

    function mountStats(app) {
        app.use('/api/stats', statsRouter);
        app.use(storageErrorHandler);
    }

    testWithResources('rejects updateCharStatsForHandle and POST /api/stats/update with 503 when read-only', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'ro-user', mount: mountStats });
        touchedHandles.add(harness.handle);

        updateCharStatsForHandle(harness.handle, { Alice: { user_word_count: 10 } });
        setReadOnly(true);

        expect(() => updateCharStatsForHandle(harness.handle, { Alice: { user_word_count: 99 } }))
            .toThrow(StorageReadOnlyError);

        const response = await request(harness.server)
            .post('/api/stats/update')
            .send({ Alice: { user_word_count: 77 } });

        expect(response.status).toBe(503);
        expect(response.body).toEqual(expect.objectContaining({ error: 'storage_read_only' }));
        expect(getStatsForHandle(harness.handle).Alice.user_word_count).toBe(10);
    });

    testWithResources('updates in the same millisecond as a flush are saved exactly once', async (scope) => {
        const { handle, dirs } = await makeEndpointHarness({ scope, mode: 'fs', handle: 'same-tick', mount: mountStats });
        touchedHandles.add(handle);
        const owner = { handle, userRoot: dirs.root };
        const saves = jest.spyOn(getStatsRepo(), 'save');
        jest.spyOn(Date, 'now').mockReturnValue(1700000000000);

        updateCharStatsForHandle(handle, { Alice: { user_word_count: 1 } });
        await flushStatsForHandle(owner);
        updateCharStatsForHandle(handle, { Alice: { user_word_count: 2 } });
        await flushStatsForHandle(owner);
        await flushStatsForHandle(owner);

        expect((await getStatsRepo().get(handle)).Alice.user_word_count).toBe(2);
        expect(saves).toHaveBeenCalledTimes(2);
    });

    /** Runs each save through `hook` first and records how many ran at the same time. */
    function trackSaves(hook = async () => {}) {
        const repo = getStatsRepo();
        const save = repo.save.bind(repo);
        const tracked = { words: [], active: 0, maxActive: 0 };
        jest.spyOn(repo, 'save').mockImplementation(async (handle, stats) => {
            tracked.maxActive = Math.max(tracked.maxActive, ++tracked.active);
            tracked.words.push(stats.Alice?.user_word_count);
            try {
                await hook(tracked.words.length, stats);
                await save(handle, stats);
            } finally {
                tracked.active--;
            }
        });
        return tracked;
    }

    testWithResources('overlapping flushes run one at a time and save each update once', async (scope) => {
        const { handle, dirs } = await makeEndpointHarness({ scope, mode: 'fs', handle: 'overlap', mount: mountStats });
        touchedHandles.add(handle);
        const owner = { handle, userRoot: dirs.root };
        const firstSave = Promise.withResolvers();
        const started = Promise.withResolvers();
        const saves = trackSaves(async (call) => {
            if (call !== 1) return;
            started.resolve();
            await firstSave.promise;
        });

        updateCharStatsForHandle(handle, { Alice: { user_word_count: 1 } });
        const flushes = [flushStatsForHandle(owner), flushStatsForHandle(owner, { dirty: false })];
        await started.promise;
        updateCharStatsForHandle(handle, { Alice: { user_word_count: 2 } });
        flushes.push(flushStatsForHandle(owner), flushStatsForHandle(owner));
        await new Promise(resolve => setImmediate(resolve));
        firstSave.reject(new Error('disk full'));
        const results = await Promise.allSettled(flushes);

        // A failed save does not stop the ones queued behind it.
        expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
        expect(saves).toMatchObject({ words: [1, 2], maxActive: 1 });
        expect((await getStatsRepo().get(handle)).Alice.user_word_count).toBe(2);
    });

    testWithResources('a flush waiting for the gate does not block a flush made under the writer lock', async (scope) => {
        const { handle, dirs } = await makeEndpointHarness({ scope, mode: 'fs', handle: 'writer-overlap', mount: mountStats });
        touchedHandles.add(handle);
        const owner = { handle, userRoot: dirs.root };
        const firstSave = Promise.withResolvers();
        const started = Promise.withResolvers();
        const saves = trackSaves(async (call) => {
            started.resolve();
            if (call === 1) await firstSave.promise;
        });

        updateCharStatsForHandle(handle, { Alice: { user_word_count: 1 } });
        const running = flushStatsForHandle(owner);
        await started.promise;
        // A storage migration flushes the stats while it holds the writer lock.
        const migration = withWriterLock(dirs.root, () => flushStatsForHandle(owner));
        const waiting = flushStatsForHandle(owner);
        updateCharStatsForHandle(handle, { Alice: { user_word_count: 2 } });
        firstSave.resolve();
        await Promise.all([running, migration, waiting]);

        expect(saves).toMatchObject({ words: [1, 2], maxActive: 1 });
    });

    testWithResources('recreated stats are saved after a flush that is already running', async (scope) => {
        const { handle, dirs } = await makeEndpointHarness({ scope, mode: 'fs', handle: 'recreate-overlap', mount: mountStats });
        touchedHandles.add(handle);
        const owner = { handle, userRoot: dirs.root };
        fs.writeFileSync(path.join(dirs.characters, 'Alice.png'), 'stub');
        const firstSave = Promise.withResolvers();
        const collected = Promise.withResolvers();
        jest.spyOn(ChatRepo.prototype, 'listForCharacter').mockImplementation(async () => {
            collected.resolve();
            return [];
        });
        const saves = trackSaves(call => (call === 1 ? firstSave.promise : undefined));

        updateCharStatsForHandle(handle, { Alice: { user_word_count: 5 } });
        const flush = flushStatsForHandle(owner);
        const recreate = recreateStats(handle, dirs.chats, dirs.characters);
        await collected.promise;
        await new Promise(resolve => setImmediate(resolve));
        firstSave.resolve();
        await Promise.all([flush, recreate]);
        await flushStatsForHandle(owner);

        expect(saves).toMatchObject({ words: [5, 0], maxActive: 1 });
        expect((await getStatsRepo().get(handle)).Alice.user_word_count).toBe(0);
        expect(getStatsForHandle(handle).Alice.user_word_count).toBe(0);
    });

    testWithResources('changing and re-submitting the cached object during a save keeps the change pending', async (scope) => {
        const { handle, dirs } = await makeEndpointHarness({ scope, mode: 'fs', handle: 'same-reference', mount: mountStats });
        touchedHandles.add(handle);
        const owner = { handle, userRoot: dirs.root };
        const saves = trackSaves(async (call) => {
            if (call !== 1) return;
            const cached = getStatsForHandle(handle);
            cached.Alice.user_word_count = 9;
            cached.Bob = { user_word_count: 3 };
            updateCharStatsForHandle(handle, cached);
        });

        updateCharStatsForHandle(handle, { Alice: { user_word_count: 4 } });
        await flushStatsForHandle(owner);
        const stored = await getStatsRepo().get(handle);
        expect(stored.Alice.user_word_count).toBe(4);
        expect(stored.Bob).toBeUndefined();

        // Bob was never saved, so a synced file without Bob must not remove him.
        await reloadStatsForHandle(handle);
        expect(getStatsForHandle(handle).Bob).toEqual({ user_word_count: 3 });

        await flushStatsForHandle(owner);
        expect(saves.words).toEqual([4, 9]);
        expect(await getStatsRepo().get(handle)).toMatchObject({ Alice: { user_word_count: 9 }, Bob: { user_word_count: 3 } });
    });

    testWithResources('an update after a future-dated restore stays pending if saving fails', async (scope) => {
        const { handle, dirs } = await makeEndpointHarness({ scope, mode: 'fs', handle: 'clock-skew', mount: mountStats });
        touchedHandles.add(handle);
        const owner = { handle, userRoot: dirs.root };
        const repo = getStatsRepo();
        await repo.save(handle, { timestamp: Date.now() + 60_000 });
        await replaceStatsFromStorage(handle);
        updateCharStatsForHandle(handle, { Alice: { user_word_count: 7 } });

        jest.spyOn(repo, 'save').mockRejectedValueOnce(new Error('disk full'));
        await expect(flushStatsForHandle(owner)).rejects.toThrow('disk full');
        await flushStatsForHandle(owner);
        expect((await repo.get(handle)).Alice.user_word_count).toBe(7);
    });

    testWithResources('replaceStatsFromStorage overwrites unsaved in-memory stats and prevents stale flush', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'replace-user', mount: mountStats });
        touchedHandles.add(harness.handle);
        const owner = { handle: harness.handle, userRoot: harness.dirs.root };

        const restored = { Alice: { user_word_count: 42 }, timestamp: 50 };
        await getStatsRepo().save(harness.handle, restored);

        updateCharStatsForHandle(harness.handle, { Alice: { user_word_count: 999 }, Stale: { user_word_count: 5 } });
        expect(getStatsForHandle(harness.handle).Stale).toBeDefined();

        await replaceStatsFromStorage(harness.handle);
        expect(getStatsForHandle(harness.handle)).toEqual(restored);

        await flushStatsForHandle(owner);
        expect(await getStatsRepo().get(harness.handle)).toEqual(restored);
    });

    testWithResources('replaceStatsFromStorage evicts in-memory maps when storage returns null', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'replace-null-user', mount: mountStats });
        touchedHandles.add(harness.handle);
        const owner = { handle: harness.handle, userRoot: harness.dirs.root };

        updateCharStatsForHandle(harness.handle, { Ghost: { user_word_count: 15 } });
        await replaceStatsFromStorage(harness.handle);

        const getRes = await request(harness.server).post('/api/stats/get');
        expect(getRes.status).toBe(200);
        expect(getRes.body).toEqual({});

        await flushStatsForHandle(owner);
        expect(await getStatsRepo().get(harness.handle)).toBeNull();
    });

    testWithResources('evictStatsForHandle clears cached, pending and saved stats so get returns empty object', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'evict-user', mount: mountStats });
        touchedHandles.add(harness.handle);
        const owner = { handle: harness.handle, userRoot: harness.dirs.root };

        updateCharStatsForHandle(harness.handle, { Ghost: { user_word_count: 1 } });
        await flushStatsForHandle(owner);

        evictStatsForHandle(harness.handle);

        const getRes = await request(harness.server).post('/api/stats/get');
        expect(getRes.status).toBe(200);
        expect(getRes.body).toEqual({});

        // Verify SAVED base was also cleared: updating Fresh and reloading against
        // a storage doc containing Ghost + Fresh must keep Ghost instead of treating
        // it as deleted relative to the evicted SAVED snapshot.
        updateCharStatsForHandle(harness.handle, { Fresh: { user_word_count: 2 } });
        await getStatsRepo().save(harness.handle, { Ghost: { user_word_count: 9 }, Fresh: { user_word_count: 2 }, timestamp: 5 });
        await reloadStatsForHandle(harness.handle);
        expect(getStatsForHandle(harness.handle)).toMatchObject({
            Ghost: { user_word_count: 9 },
            Fresh: { user_word_count: 2 },
        });
    });

    testWithResources('reloadStatsForHandle preserves unsaved merge semantics and evicts when storage is null without unsaved changes', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'reload-user', mount: mountStats });
        touchedHandles.add(harness.handle);
        const owner = { handle: harness.handle, userRoot: harness.dirs.root };

        // 1. Saved baseline + newer unsaved update -> merge over incoming storage doc.
        updateCharStatsForHandle(harness.handle, { Alice: { user_word_count: 1 }, Dropped: { user_word_count: 3 } });
        await flushStatsForHandle(owner);

        updateCharStatsForHandle(harness.handle, { Alice: { user_word_count: 7 }, Added: { user_word_count: 2 } });
        await getStatsRepo().save(harness.handle, { Alice: { user_word_count: 4 }, Remote: { user_word_count: 8 }, timestamp: 10 });
        await reloadStatsForHandle(harness.handle);

        expect(getStatsForHandle(harness.handle)).toMatchObject({
            Alice: { user_word_count: 7 },
            Added: { user_word_count: 2 },
            Remote: { user_word_count: 8 },
        });
        expect(getStatsForHandle(harness.handle).Dropped).toBeUndefined();

        // 2. While unsaved, storage returning null must keep unsaved in-memory stats.
        fs.unlinkSync(path.join(harness.dirs.root, 'stats.json'));
        await reloadStatsForHandle(harness.handle);
        expect(getStatsForHandle(harness.handle).Alice.user_word_count).toBe(7);

        // 3. After flushing and then deleting storage, reload with no unsaved changes evicts memory.
        await flushStatsForHandle(owner);
        fs.unlinkSync(path.join(harness.dirs.root, 'stats.json'));
        await reloadStatsForHandle(harness.handle);
        expect(getStatsForHandle(harness.handle)).toEqual({});
    });

    testWithResources('recreateStats accumulates UTF-8 chat_size bytes and keeps a character named timestamp apart', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'utf8-user', mount: mountStats });
        touchedHandles.add(harness.handle);

        fs.writeFileSync(path.join(harness.dirs.characters, 'Alice.png'), 'stub');
        fs.writeFileSync(path.join(harness.dirs.characters, 'timestamp.png'), 'stub');
        const body = [
            { name: 'User', is_user: true, mes: '你好世界，这是一个多字节测试 🌍' },
            { name: 'Alice', is_user: false, mes: 'こんにちは！テストメッセージ ✨' },
        ];
        await getChatRepo().save(harness.handle, 'Alice', 'utf8-chat', HEADER, body, null);
        await getChatRepo().save(harness.handle, 'timestamp', 'chat-1', HEADER, [{ name: 'User', is_user: true, mes: 'hello' }], null);

        await recreateStats(harness.handle, harness.dirs.chats, harness.dirs.characters);

        const savedChat = await getChatRepo().get(harness.handle, 'Alice', 'utf8-chat');
        const expectedBytes = Buffer.byteLength(JSON.stringify(savedChat.header), 'utf8')
            + Buffer.byteLength(JSON.stringify(savedChat.body), 'utf8');
        const jsLength = JSON.stringify(savedChat.header).length + JSON.stringify(savedChat.body).length;
        const stats = await getStatsRepo().get(harness.handle);

        expect(expectedBytes).toBeGreaterThan(jsLength);
        expect(stats.Alice.chat_size).toBe(expectedBytes);
        expect(stats.Alice.chat_size).toBeGreaterThan(0);
        expect(stats.timestamp).toEqual(expect.any(Number));
        expect(stats['timestamp.png'].user_msg_count).toBe(1);
    });

    testWithResources('stats in an older format are normalized when they are loaded or updated', async (scope) => {
        const { handle, dirs, server } = await makeEndpointHarness({ scope, mode: 'fs', handle: 'legacy-user', mount: mountStats });
        touchedHandles.add(handle);
        const legacy = Object.freeze({
            'Alice.png': { user_msg_count: 7, date_first_chat: 253402300799999 },
            Alice: { user_msg_count: 2, date_first_chat: 0 },
            timestamp: 10,
        });
        const normalized = { Alice: { user_msg_count: 7, date_first_chat: 0 }, timestamp: 10 };
        const served = async () => (await request(server).post('/api/stats/get').send({})).body;

        await getStatsRepo().save(handle, legacy);
        for (const load of [replaceStatsFromStorage, reloadStatsForHandle]) {
            evictStatsForHandle(handle);
            await load(handle);
            expect(await served()).toEqual(normalized);
        }

        // An update normalizes a copy, and a reload merges it with the saved document.
        updateCharStatsForHandle(handle, legacy);
        expect(await served()).toEqual({ ...normalized, timestamp: expect.any(Number) });
        expect(legacy.timestamp).toBe(10);
        updateCharStatsForHandle(handle, { Alice: { user_msg_count: 3 }, 'Bob.png': { user_msg_count: 1 } });
        await reloadStatsForHandle(handle);
        await flushStatsForHandle({ handle, userRoot: dirs.root });
        expect(await getStatsRepo().get(handle)).toEqual({
            Alice: { user_msg_count: 7, date_first_chat: 0 },
            Bob: { user_msg_count: 1 },
            timestamp: expect.any(Number),
        });
    });

    testWithResources('recreateStats bounds character hydration concurrency to 4 across 12 character PNGs', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'bounded-user', mount: mountStats });
        touchedHandles.add(harness.handle);

        const charNames = Array.from({ length: 12 }, (_, idx) => `Char${String(idx + 1).padStart(2, '0')}`);
        for (const name of charNames) {
            fs.writeFileSync(path.join(harness.dirs.characters, `${name}.png`), 'stub');
            await getChatRepo().save(
                harness.handle,
                name,
                'chat-1',
                { ...HEADER, character_name: name },
                [{ name: 'User', is_user: true, mes: `hello ${name}` }],
                null,
            );
        }

        const originalGet = ChatRepo.prototype.get;
        let active = 0;
        let maxActive = 0;
        jest.spyOn(ChatRepo.prototype, 'get').mockImplementation(async function (...args) {
            active++;
            if (active > maxActive) maxActive = active;
            try {
                await new Promise((resolve) => setTimeout(resolve, 20));
                return await originalGet.apply(this, args);
            } finally {
                active--;
            }
        });

        await recreateStats(harness.handle, harness.dirs.chats, harness.dirs.characters);

        expect(maxActive).toBeGreaterThan(1);
        expect(maxActive).toBeLessThanOrEqual(4);

        const stats = await getStatsRepo().get(harness.handle);
        for (const name of charNames) {
            expect(stats[name]).toBeDefined();
            expect(stats[name].user_msg_count).toBe(1);
            expect(stats[name].chat_size).toBeGreaterThan(0);
        }
    });

    testWithResources('flushAllStats and replaceAllStatsFromStorage handle batch lifecycle across users', async (scope) => {
        const prevDataRoot = globalThis.DATA_ROOT;
        const harness = await makeEndpointHarness({
            scope,
            mode: 'fs',
            handle: 'alice',
            extraHandles: ['bob'],
            mount: mountStats,
        });
        touchedHandles.add('alice');
        touchedHandles.add('bob');
        touchedHandles.add('removed-user');

        globalThis.DATA_ROOT = harness.dataRoot;
        try {
            await initUserStorage(harness.dataRoot);
            await storage.clear();
            await storage.setItem(toKey('alice'), { handle: 'alice', name: 'Alice', enabled: true, admin: true, created: 0, password: '', salt: '' });
            await storage.setItem(toKey('bob'), { handle: 'bob', name: 'Bob', enabled: true, admin: false, created: 0, password: '', salt: '' });

            updateCharStatsForHandle('alice', { Alice: { user_word_count: 11 } });
            updateCharStatsForHandle('bob', { Bob: { user_word_count: 22 } });
            updateCharStatsForHandle('removed-user', { Gone: { user_word_count: 33 } });

            await flushAllStats();

            expect((await getStatsRepo().get('alice')).Alice.user_word_count).toBe(11);
            expect((await getStatsRepo().get('bob')).Bob.user_word_count).toBe(22);

            await getStatsRepo().save('alice', { Alice: { user_word_count: 101 }, timestamp: 99 });
            fs.unlinkSync(path.join(harness.extraDirs.bob.root, 'stats.json'));

            await replaceAllStatsFromStorage();

            expect(getStatsForHandle('alice').Alice.user_word_count).toBe(101);
            expect(getStatsForHandle('bob')).toEqual({});
            expect(getStatsForHandle('removed-user')).toEqual({});
        } finally {
            await storage.clear();
            globalThis.DATA_ROOT = prevDataRoot;
        }
    });

    testWithResources('src/endpoints/stats.js re-exports legacy and service lifecycle helpers', async () => {
        expect(typeof statsEndpoint.init).toBe('function');
        expect(typeof statsEndpoint.onExit).toBe('function');
        expect(typeof statsEndpoint.recreateStats).toBe('function');
        expect(typeof statsEndpoint.flushStatsForHandle).toBe('function');
        expect(typeof statsEndpoint.registerStatsSyncHooks).toBe('function');
        expect(statsEndpoint.recreateStats).toBe(recreateStats);
        expect(statsEndpoint.flushStatsForHandle).toBe(flushStatsForHandle);
        expect(statsEndpoint.registerStatsSyncHooks).toBe(registerStatsSyncHooks);
        expect(statsEndpoint.getStatsForHandle).toBe(getStatsForHandle);
        expect(statsEndpoint.updateCharStatsForHandle).toBe(updateCharStatsForHandle);
        expect(statsEndpoint.reloadStatsForHandle).toBe(reloadStatsForHandle);
        expect(statsEndpoint.evictStatsForHandle).toBe(evictStatsForHandle);
        expect(statsEndpoint.replaceStatsFromStorage).toBe(replaceStatsFromStorage);
        expect(statsEndpoint.flushAllStats).toBe(flushAllStats);
        expect(statsEndpoint.replaceAllStatsFromStorage).toBe(replaceAllStatsFromStorage);
    });

    testWithResources('POST /api/stats/recreate returns 503 when read-only without corrupting existing STATS', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'ro-recreate', mount: mountStats });
        touchedHandles.add(harness.handle);

        updateCharStatsForHandle(harness.handle, { Alice: { user_word_count: 17 } });
        setReadOnly(true);

        await expect(recreateStats(harness.handle, harness.dirs.chats, harness.dirs.characters))
            .rejects.toThrow(StorageReadOnlyError);

        const response = await request(harness.server)
            .post('/api/stats/recreate')
            .send({});

        expect(response.status).toBe(503);
        expect(response.body).toEqual(expect.objectContaining({ error: 'storage_read_only' }));
        expect(getStatsForHandle(harness.handle).Alice.user_word_count).toBe(17);
    });

    testWithResources('recreateStats preserves prior stats on directory or save errors and initializes missing directories', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'save-fail-recreate', mount: mountStats });
        touchedHandles.add(harness.handle);
        const owner = { handle: harness.handle, userRoot: harness.dirs.root };

        // Missing characters directory still initializes a timestamp-only stats document.
        const missingDir = path.join(harness.dirs.root, 'not-created-yet');
        await recreateStats(harness.handle, harness.dirs.chats, missingDir);
        expect(await getStatsRepo().get(harness.handle)).toEqual({ timestamp: expect.any(Number) });

        // Non-ENOENT directory error returns 500 and preserves both saved and pending stats.
        const saved = { Existing: { user_word_count: 50 }, timestamp: 100 };
        await getStatsRepo().save(harness.handle, saved);
        updateCharStatsForHandle(harness.handle, { Existing: { user_word_count: 55 } });
        const backupDir = `${harness.dirs.characters}-original`;
        fs.renameSync(harness.dirs.characters, backupDir);
        try {
            fs.writeFileSync(harness.dirs.characters, 'not a directory');
            await request(harness.server).post('/api/stats/recreate').send({}).expect(500);
            expect(await getStatsRepo().get(harness.handle)).toEqual(saved);
            expect(getStatsForHandle(harness.handle).Existing.user_word_count).toBe(55);
        } finally {
            fs.rmSync(harness.dirs.characters, { force: true });
            fs.renameSync(backupDir, harness.dirs.characters);
        }

        // Repository save rejection also leaves prior pending stats intact and flushable.
        const statsRepo = getStatsRepo();
        const saveSpy = jest.spyOn(statsRepo, 'save').mockRejectedValueOnce(new Error('disk full'));

        await expect(recreateStats(harness.handle, harness.dirs.chats, harness.dirs.characters))
            .rejects.toThrow('disk full');

        expect(saveSpy).toHaveBeenCalledTimes(1);
        expect(getStatsForHandle(harness.handle).Existing.user_word_count).toBe(55);
        await flushStatsForHandle(owner);
        expect((await getStatsRepo().get(harness.handle)).Existing.user_word_count).toBe(55);
    });

    testWithResources('init treats future-dated stats as clean so a reload with null evicts them', async (scope) => {
        const prevDataRoot = globalThis.DATA_ROOT;
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'init-seed', mount: mountStats });
        touchedHandles.add(harness.handle);

        globalThis.DATA_ROOT = harness.dataRoot;
        const intervalSpy = jest.spyOn(globalThis, 'setInterval').mockReturnValue({ unref() {} });
        try {
            await initUserStorage(harness.dataRoot);
            await storage.clear();
            await storage.setItem(toKey(harness.handle), {
                handle: harness.handle,
                name: 'Init Seed',
                enabled: true,
                admin: true,
                created: 0,
                password: '',
                salt: '',
            });

            const timestamp = Date.now() + 60_000;
            await getStatsRepo().save(harness.handle, { 'Alice.png': { user_word_count: 33 }, timestamp });

            await init();
            expect(getStatsForHandle(harness.handle)).toEqual({ Alice: { user_word_count: 33 }, timestamp });
            expect(intervalSpy).toHaveBeenCalled();

            fs.unlinkSync(path.join(harness.dirs.root, 'stats.json'));
            await reloadStatsForHandle(harness.handle);
            expect(getStatsForHandle(harness.handle)).toEqual({});
        } finally {
            await storage.clear();
            globalThis.DATA_ROOT = prevDataRoot;
        }
    });
});

describe('calculateTotalGenTimeAndWordCountFromBody', () => {
    const timed = (seconds) => ({ gen_started: '2026-01-01T00:00:00.000Z', gen_finished: `2026-01-01T00:00:0${seconds}.000Z` });
    const totals = (...messages) => calculateTotalGenTimeAndWordCountFromBody(messages, new Set());

    test('counts every stored reply once, whichever swipe is selected', () => {
        const none = { totalGenTime: 0, userWordCount: 0, nonUserWordCount: 0, userMsgCount: 0, nonUserMsgCount: 0, totalSwipeCount: 0 };
        const swipes = ['one', 'two words', '', 'now three words'];
        const swipe_info = [timed(1), timed(2), timed(3), timed(4)];
        const all = { ...none, totalGenTime: 10_000, nonUserWordCount: 6, nonUserMsgCount: 4, totalSwipeCount: 3 };
        for (const [swipe_id, mes] of swipes.entries()) {
            expect(totals({ mes, swipes, swipe_id, swipe_info, ...swipe_info[swipe_id] })).toEqual(all);
            // The timings of the selected swipe may only be stored in `swipe_info`.
            expect(totals({ mes, swipes, swipe_id, swipe_info })).toEqual(all);
            // Old chats lack `swipe_info`, and the oldest ones also lack `swipe_id`.
            expect(totals({ mes, swipes, swipe_id, ...timed(2) })).toEqual({ ...all, totalGenTime: 8000 });
            expect(totals({ mes, swipes, ...timed(2) })).toEqual({ ...all, totalGenTime: 8000 });
            // An index without a stored swipe does not hide which text is selected.
            expect(totals({ mes, swipes, swipe_id: 4, swipe_info })).toEqual(all);
            // A reply that started but did not finish must not be paired with the finish of another one.
            expect(totals({ mes, swipes, swipe_id, swipe_info, gen_started: '2026-01-05T00:00:00.000Z' })).toEqual(all);
        }

        // Only text counts as a reply, so "messages minus swipes" stays at one per message.
        const single = { ...none, totalGenTime: 2000, nonUserWordCount: 2, nonUserMsgCount: 1 };
        expect(totals({ mes: 'All good', ...timed(2) })).toEqual(single);
        expect(totals({ mes: 'All good', swipes: ['All good'], swipe_id: 0, ...timed(2) })).toEqual(single);
        expect(totals({ mes: 'All good', swipes: [null, 'All good', null, 7], swipe_id: 1, ...timed(2) })).toEqual(single);
        expect(totals({ mes: 'All good', swipes: [null, 'All good'], swipe_id: 1, swipe_info: [null, timed(2)] })).toEqual(single);
        expect(totals(null, { mes: 7 }, { mes: { text: 'x' }, swipes: 'x', swipe_info: {} })).toEqual(none);

        // A repeated text is the same message in another chat file, but empty messages say nothing about that.
        expect(totals({ mes: 'All good', ...timed(2) }, { mes: 'All good', ...timed(2) })).toEqual(single);
        expect(totals({ mes: '' }, { mes: '' })).toEqual({ ...none, nonUserMsgCount: 2 });

        // Swipes are replies of the character, so a user message never adds to them.
        expect(totals({ is_user: true, mes: 'hi', swipes: ['hi', 'hello there'], swipe_id: 0 }))
            .toEqual({ ...none, userWordCount: 3, userMsgCount: 2 });
        expect(totals({ is_user: true, mes: '' })).toEqual({ ...none, userMsgCount: 1 });
    });
});
