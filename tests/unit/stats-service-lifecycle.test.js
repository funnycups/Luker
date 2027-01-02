import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, jest } from '@jest/globals';
import storage from 'node-persist';
import request from 'supertest';

import { testWithResources } from '../harness/jest.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';
import { StorageReadOnlyError } from '../../src/storage/errors.js';
import { getChatRepo, getStatsRepo, setReadOnly } from '../../src/storage/index.js';
import { ChatRepo } from '../../src/storage/repositories/chat-repo.js';
import { initUserStorage, toKey } from '../../src/users.js';
import { router as statsRouter } from '../../src/endpoints/stats.js';
import * as statsEndpoint from '../../src/endpoints/stats.js';
import {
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

async function waitNextMillisecond(previousTimestamp) {
    while (Date.now() <= previousTimestamp) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
}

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

    testWithResources('evictStatsForHandle clears STATS, TIMESTAMPS, and SAVED so get returns empty object', async (scope) => {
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
        await waitNextMillisecond(Date.now());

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

    testWithResources('recreateStats accumulates UTF-8 chat_size bytes for non-ASCII messages', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode: 'fs', handle: 'utf8-user', mount: mountStats });
        touchedHandles.add(harness.handle);

        fs.writeFileSync(path.join(harness.dirs.characters, 'Alice.png'), 'stub');
        const body = [
            { name: 'User', is_user: true, mes: '你好世界，这是一个多字节测试 🌍' },
            { name: 'Alice', is_user: false, mes: 'こんにちは！テストメッセージ ✨' },
        ];
        await getChatRepo().save(harness.handle, 'Alice', 'utf8-chat', HEADER, body, null);

        await recreateStats(harness.handle, harness.dirs.chats, harness.dirs.characters);

        const savedChat = await getChatRepo().get(harness.handle, 'Alice', 'utf8-chat');
        const expectedBytes = Buffer.byteLength(JSON.stringify(savedChat.header), 'utf8')
            + Buffer.byteLength(JSON.stringify(savedChat.body), 'utf8');
        const jsLength = JSON.stringify(savedChat.header).length + JSON.stringify(savedChat.body).length;
        const stats = await getStatsRepo().get(harness.handle);

        expect(expectedBytes).toBeGreaterThan(jsLength);
        expect(stats.Alice.chat_size).toBe(expectedBytes);
        expect(stats.Alice.chat_size).toBeGreaterThan(0);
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

    testWithResources('init seeds TIMESTAMPS for persisted stats so reloadStatsForHandle with null evicts cleanly', async (scope) => {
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

            const persisted = { Alice: { user_word_count: 33 }, timestamp: Date.now() + 60_000 };
            await getStatsRepo().save(harness.handle, persisted);

            await init();
            expect(getStatsForHandle(harness.handle)).toEqual(persisted);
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
