import { jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import storage from 'node-persist';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { router as usersPrivateRouter } from '../../../src/endpoints/users-private.js';
import { router as usersAdminRouter } from '../../../src/endpoints/users-admin.js';
import {
    getChatRepo,
    getPresetRepo,
    getSettingsRepo,
    getWorldInfoRepo,
    getNamedDocRepo,
    getGroupRepo,
    getStatsRepo,
    getStorageEngine,
} from '../../../src/storage/index.js';
import {
    evictStatsForHandle,
    getStatsForHandle,
    updateCharStatsForHandle,
} from '../../../src/stats/service.js';
import {
    ensureRecentChatIndex,
    getReadyRecentChatIndexEntry,
} from '../../../src/chats/recent-index.js';

const KEYV_PREFIX = 'user:';
const CHAT_HEADER = { user_name: 'tester', character_name: 'Alice', chat_metadata: {} };
const CHAT_MESSAGES = [{ name: 'User', is_user: true, mes: 'hello' }];

async function seedAllRepos(handle) {
    await getSettingsRepo().save(handle, { user_name: 'custom-before-reset', customFlag: true });
    await getChatRepo().save(handle, 'Alice', 'c1', CHAT_HEADER, CHAT_MESSAGES, null);
    await getPresetRepo().save(handle, 'openai', 'p1', { temperature: 0.5 });
    await getWorldInfoRepo().save(handle, 'w1', { entries: {} });
    await getNamedDocRepo().save(handle, 'themes', 't1', { accent: '#abc' });
    await getGroupRepo().save(handle, 'g1', { id: 'g1', name: 'G', chats: [] });
    await getStatsRepo().save(handle, { Alice: { user_msg_count: 42 }, timestamp: 100 });
}

async function probeAllRepos(handle) {
    return {
        chat: await getChatRepo().get(handle, 'Alice', 'c1'),
        preset: await getPresetRepo().get(handle, 'openai', 'p1'),
        world: await getWorldInfoRepo().get(handle, 'w1'),
        namedDoc: await getNamedDocRepo().get(handle, 'themes', 't1'),
        group: await getGroupRepo().get(handle, 'g1'),
        settings: await getSettingsRepo().get(handle),
        stats: await getStatsRepo().get(handle),
    };
}

describe.each(ENDPOINT_HARNESSES)('user reset, admin delete & recreate lifecycle on $name', ({ mode }) => {
    let harness;
    let prevDataRoot;
    let handle;
    let targetHandle;

    beforeEach(async () => {
        const suffix = randomBytes(6).toString('hex');
        handle = `rst-${suffix}`;
        targetHandle = `rst-del-${suffix}`;
        harness = await makeEndpointHarness({
            mode,
            handle,
            extraHandles: [targetHandle],
            profile: {
                handle,
                admin: true,
                enabled: true,
                name: 'Tester',
                created: 0,
                password: '',
                salt: '',
            },
            mount: (app) => {
                app.use('/api/users', usersPrivateRouter);
                app.use('/api/users', usersAdminRouter);
            },
        });
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = harness.dataRoot;
        await storage.init({
            dir: path.join(harness.dataRoot, '_storage'),
            ttl: false,
            expiredInterval: 0,
        });
        await storage.setItem(`${KEYV_PREFIX}${targetHandle}`, {
            handle: targetHandle,
            name: 'Target',
            created: 0,
            password: '',
            salt: '',
            admin: false,
            enabled: true,
        });
        evictStatsForHandle(handle);
        evictStatsForHandle(targetHandle);
    });

    afterEach(() => {
        evictStatsForHandle(handle);
        evictStatsForHandle(targetHandle);
        globalThis.DATA_ROOT = prevDataRoot;
    });

    test('POST /api/users/reset-step2 wipes DB rows, reopens sqlite cleanly, reseeds defaults, evicts STATS, and invalidates recentChatIndex', async () => {
        await seedAllRepos(handle);
        const owner = { handle, directories: harness.dirs };
        await ensureRecentChatIndex(owner);
        const chatPath = path.join(harness.dirs.chats, 'Alice', 'c1.jsonl');
        expect(await getReadyRecentChatIndexEntry(owner, chatPath)).not.toBeNull();
        updateCharStatsForHandle(handle, { Alice: { user_msg_count: 999 } });

        let resetCode = null;
        const logSpy = jest.spyOn(console, 'log').mockImplementation((...args) => {
            const joined = args.map((a) => String(a)).join(' ');
            const match = joined.match(/reset code is:.*?(\d{6})/);
            if (match) resetCode = match[1];
        });
        try {
            await request(harness.server).post('/api/users/reset-step1').send({}).expect(204);
        } finally {
            logSpy.mockRestore();
        }
        expect(resetCode).toMatch(/^\d{6}$/);

        await request(harness.server)
            .post('/api/users/reset-step2')
            .send({ code: resetCode })
            .expect(204);

        expect(getStatsForHandle(handle)).toEqual({});
        expect(await getReadyRecentChatIndexEntry(owner, chatPath)).toBeNull();

        expect(await getChatRepo().get(handle, 'Alice', 'c1')).toBeNull();
        expect(await getWorldInfoRepo().get(handle, 'w1')).toBeNull();
        expect(await getPresetRepo().get(handle, 'openai', 'p1')).toBeNull();
        expect(await getNamedDocRepo().get(handle, 'themes', 't1')).toBeNull();
        expect(await getGroupRepo().get(handle, 'g1')).toBeNull();
        expect(await getStatsRepo().get(handle)).toBeNull();

        const settingsAfter = await getSettingsRepo().get(handle);
        expect(settingsAfter).not.toBeNull();
        expect(settingsAfter.customFlag).toBeUndefined();

        await getWorldInfoRepo().save(handle, 'post-reset-world', { entries: { '0': { content: 'alive' } } });
        await harness.reopenEngine();
        expect(await getWorldInfoRepo().get(handle, 'post-reset-world')).toEqual({ entries: { '0': { content: 'alive' } } });
        expect(await getChatRepo().get(handle, 'Alice', 'c1')).toBeNull();
    }, 60_000);

    test('POST /api/users/delete (purge=true) empties every Repo-backed table and removes keyv record', async () => {
        await seedAllRepos(targetHandle);
        expect(await getChatRepo().get(targetHandle, 'Alice', 'c1')).not.toBeNull();

        await request(harness.server)
            .post('/api/users/delete')
            .send({ handle: targetHandle, purge: true })
            .expect(204);

        if (mode === 'fs' || mode === 'sqlite') {
            fs.mkdirSync(harness.extraDirs[targetHandle].root, { recursive: true });
        }

        const probes = await probeAllRepos(targetHandle);
        for (const [k, v] of Object.entries(probes)) {
            expect({ [k]: v }).toEqual({ [k]: null });
        }
        expect(await storage.getItem(`${KEYV_PREFIX}${targetHandle}`)).toBeUndefined();
    }, 60_000);

    test('POST /api/users/delete (purge=false) keeps non-engine files, enforces per-mode row sweep, evicts caches, and /create starts clean', async () => {
        await seedAllRepos(targetHandle);
        const survivorPath = path.join(harness.extraDirs[targetHandle].avatars, 'profile.png');
        fs.mkdirSync(harness.extraDirs[targetHandle].avatars, { recursive: true });
        fs.writeFileSync(survivorPath, 'pretend-png');

        const owner = { handle: targetHandle, directories: harness.extraDirs[targetHandle] };
        await ensureRecentChatIndex(owner);
        const chatPath = path.join(harness.extraDirs[targetHandle].chats, 'Alice', 'c1.jsonl');
        expect(await getReadyRecentChatIndexEntry(owner, chatPath)).not.toBeNull();
        updateCharStatsForHandle(targetHandle, { Alice: { user_msg_count: 321 } });

        await request(harness.server)
            .post('/api/users/delete')
            .send({ handle: targetHandle, purge: false })
            .expect(204);

        expect(fs.existsSync(survivorPath)).toBe(true);
        expect(await storage.getItem(`${KEYV_PREFIX}${targetHandle}`)).toBeUndefined();
        expect(getStatsForHandle(targetHandle)).toEqual({});
        expect(await getReadyRecentChatIndexEntry(owner, chatPath)).toBeNull();

        const probes = await probeAllRepos(targetHandle);
        if (mode === 'fs' || mode === 'sqlite') {
            for (const value of Object.values(probes)) {
                expect(value).not.toBeNull();
            }
        } else {
            for (const [k, v] of Object.entries(probes)) {
                expect({ [k]: v }).toEqual({ [k]: null });
            }
        }

        updateCharStatsForHandle(targetHandle, { Alice: { user_msg_count: 654 } });
        const createRes = await request(harness.server)
            .post('/api/users/create')
            .send({ handle: targetHandle, name: 'Recreated' })
            .expect(200);
        expect(createRes.body.handle).toBe(targetHandle);
        expect(getStatsForHandle(targetHandle)).toEqual({});
    }, 60_000);

    test('admin cannot delete themselves (self-delete guard)', async () => {
        const res = await request(harness.server)
            .post('/api/users/delete')
            .send({ handle, purge: false })
            .expect(400);
        expect(res.body.error).toMatch(/yourself/i);
        expect(typeof getStorageEngine().deleteUser).toBe('function');
    });
});
