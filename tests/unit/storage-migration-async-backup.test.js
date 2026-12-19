import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import express from 'express';
import storage from 'node-persist';
import request from 'supertest';
import yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { router as usersAdminRouter } from '../../src/endpoints/users-admin.js';
import { ensureRecentChatIndex } from '../../src/chats/recent-index.js';
import {
    evictStatsForHandle,
    getStatsForHandle,
    updateCharStatsForHandle,
} from '../../src/stats/service.js';
import {
    getChatRepo,
    getSettingsRepo,
    getStatsRepo,
    getStorageEngine,
    initStorage,
    isReadOnly,
} from '../../src/storage/index.js';
import { restoreFromSnapshot, snapshotUser } from '../../src/storage/migration/backup.js';
import { StatsRepo } from '../../src/storage/repositories/stats-repo.js';
import { getGateState, runGatedWrite } from '../../src/sync/in-progress-gate.js';
import { getUserDirectories, toKey } from '../../src/users.js';
import { getConfigFilePath, reloadConfigCache, setConfigFilePath } from '../../src/util.js';

let handleSeq = 0;
function uniqueHandle(prefix) {
    handleSeq += 1;
    return `${prefix}_${process.pid}_${handleSeq}`;
}

function makeAdminApp(handle = 'admin') {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: {
                handle,
                admin: true,
                enabled: true,
                name: handle,
                created: 0,
                password: '',
                salt: '',
            },
        };
        next();
    });
    app.use(usersAdminRouter);
    return app;
}

async function registerUsers(handles) {
    for (const handle of handles) {
        const dirs = getUserDirectories(handle);
        for (const dirPath of Object.values(dirs)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }
        await storage.setItem(toKey(handle), {
            handle,
            name: handle,
            created: 0,
            password: '',
            salt: '',
            admin: false,
            enabled: true,
        });
    }
}

describe('async migration backup snapshots', () => {
    let tmpRoot;

    beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-async-backup-'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('snapshotUser and restoreFromSnapshot round-trip files and DB dump without sync fs calls', async () => {
        const userRoot = path.join(tmpRoot, 'u');
        const backupRoot = path.join(tmpRoot, 'backups');
        fs.mkdirSync(path.join(userRoot, 'characters'), { recursive: true });
        fs.writeFileSync(path.join(userRoot, 'characters', 'Alice.png'), Buffer.from([1, 2, 3, 4]));
        fs.writeFileSync(path.join(userRoot, 'secrets.json'), '{"k":"v"}');

        const dumpPayload = '{"sql":"INSERT INTO settings VALUES (?)","params":["ok"]}\n';
        let restoredPayload = null;
        const fakeEngine = {
            kind: 'postgres',
            async dumpUser(handle) {
                expect(handle).toBe('u');
                return Readable.from([dumpPayload]);
            },
            async restoreUser(handle, stream) {
                expect(handle).toBe('u');
                const chunks = [];
                for await (const chunk of stream) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                }
                restoredPayload = Buffer.concat(chunks).toString('utf8');
            },
        };

        const cpSyncSpy = jest.spyOn(fs, 'cpSync');
        const rmSyncSpy = jest.spyOn(fs, 'rmSync');
        const mkdirSyncSpy = jest.spyOn(fs, 'mkdirSync');
        const writeFileSyncSpy = jest.spyOn(fs, 'writeFileSync');
        const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');

        const backupPath = await snapshotUser({ handle: 'u', userRoot, backupRoot, engine: fakeEngine });
        expect(cpSyncSpy).not.toHaveBeenCalled();
        expect(mkdirSyncSpy).not.toHaveBeenCalled();
        expect(writeFileSyncSpy).not.toHaveBeenCalled();

        // Mutate live dir to prove restore replaces cleanly.
        await fs.promises.writeFile(path.join(userRoot, 'stale.txt'), 'remove-me');
        await restoreFromSnapshot({ handle: 'u', userRoot, backupPath, engine: fakeEngine });

        expect(cpSyncSpy).not.toHaveBeenCalled();
        expect(rmSyncSpy).not.toHaveBeenCalled();
        expect(readFileSyncSpy).not.toHaveBeenCalled();
        expect(restoredPayload).toBe(dumpPayload);
        expect(fs.existsSync(path.join(userRoot, 'stale.txt'))).toBe(false);
        expect(fs.existsSync(path.join(userRoot, '_engine_dump.bin'))).toBe(false);
        expect(fs.existsSync(path.join(userRoot, '_engine_meta.json'))).toBe(false);
        expect(fs.readFileSync(path.join(userRoot, 'secrets.json'), 'utf8')).toBe('{"k":"v"}');
    });
});

describe('POST /storage/migrate writer locks, stats flush/reload, and recent chat index invalidation', () => {
    let tempRoot = null;
    let prevDataRoot;
    let prevConfigPath;
    let configPath;
    const touchedHandles = new Set();

    beforeEach(async () => {
        prevDataRoot = globalThis.DATA_ROOT;
        prevConfigPath = getConfigFilePath();

        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-admin-migrate-locks-'));
        const dataRoot = path.join(tempRoot, 'data');
        fs.mkdirSync(dataRoot, { recursive: true });
        configPath = path.join(tempRoot, 'config.yaml');
        fs.writeFileSync(configPath, yaml.stringify({
            dataRoot,
            enableUserAccounts: true,
            storage: { mode: 'fs' },
        }), 'utf8');

        setConfigFilePath(configPath);
        reloadConfigCache();
        globalThis.DATA_ROOT = dataRoot;

        await storage.init({ dir: path.join(dataRoot, '_storage'), ttl: false, expiredInterval: 0 });
        await initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });
        await request(makeAdminApp()).post('/storage/migrate/reset').send({ confirm: true });
    });

    afterEach(async () => {
        await request(makeAdminApp()).post('/storage/migrate/reset').send({ confirm: true });
        for (const handle of touchedHandles) {
            evictStatsForHandle(handle);
        }
        touchedHandles.clear();
        try {
            await getStorageEngine()?.close?.();
        } catch {
            // ignore
        }
        globalThis.DATA_ROOT = prevDataRoot;
        setConfigFilePath(prevConfigPath);
        reloadConfigCache();
        if (tempRoot) {
            fs.rmSync(tempRoot, { recursive: true, force: true });
            tempRoot = null;
        }
    });

    test('acquires writer locks in sorted handle order, flushes unsaved stats before swap, reloads stats, and invalidates recent chat index', async () => {
        const handleA = uniqueHandle('a_first');
        const handleB = uniqueHandle('b_second');
        touchedHandles.add(handleA);
        touchedHandles.add(handleB);
        // Register in reverse order so sorting is proven.
        await registerUsers([handleB, handleA]);
        await getSettingsRepo().save(handleA, { marker: 'a' });
        await getSettingsRepo().save(handleB, { marker: 'b' });
        await getChatRepo().save(
            handleA,
            'Alice',
            'chat1',
            { user_name: 'T', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', mes: 'hi', is_user: false }],
            null,
            { isGroup: false },
        );

        // Prime recent chat index cache before migration.
        const ownerA = { handle: handleA, directories: getUserDirectories(handleA) };
        const preIndex = await ensureRecentChatIndex(ownerA);
        expect(preIndex.size).toBe(1);

        const ghostHandle = uniqueHandle('ghost_pre_swap');
        touchedHandles.add(ghostHandle);
        // Create unsaved in-memory stats for handleA and an inactive ghost handle.
        updateCharStatsForHandle(handleA, { Alice: { user_word_count: 77, non_user_msg_count: 3 } });
        updateCharStatsForHandle(ghostHandle, { Ghost: { user_word_count: 9 } });

        const reloadedOnTarget = [];
        const origStatsGet = StatsRepo.prototype.get;
        const statsGetSpy = jest.spyOn(StatsRepo.prototype, 'get').mockImplementation(async function (handle) {
            const value = await origStatsGet.call(this, handle);
            if (this._engine === getStorageEngine() && this._engine?.kind === 'sqlite') {
                reloadedOnTarget.push({ handle, value });
            }
            return value;
        });

        try {
            // Hold a reader slot on handleB to verify migration waits in sorted order (handleA locked before handleB).
            let releaseReader;
            let readerEntered;
            const readerEnteredP = new Promise(resolve => { readerEntered = resolve; });
            const readerP = runGatedWrite({ handle: handleB, userRoot: getUserDirectories(handleB).root }, async () => {
                readerEntered();
                await new Promise(resolve => { releaseReader = resolve; });
            });
            await readerEnteredP;

            // Kick off the supertest request immediately (supertest is lazy until .then/.end).
            const migrateP = request(makeAdminApp()).post('/storage/migrate').send({ targetMode: 'sqlite' }).then(r => r);

            let res;
            try {
                // Poll briefly for the migration request to reach the sorted lock queue.
                const deadline = Date.now() + 2000;
                while (getGateState(getUserDirectories(handleB).root).waitingWriters === 0 && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                expect(getGateState(getUserDirectories(handleA).root).writerHeld).toBe(true);
                expect(getGateState(getUserDirectories(handleB).root).waitingWriters).toBe(1);
                expect(isReadOnly()).toBe(false);
            } finally {
                releaseReader?.();
                await readerP;
                res = await migrateP;
            }
            expect(res.status).toBe(200);
            expect(res.body.ok).toBe(true);
            expect(res.body.cacheRefreshWarnings).toBeUndefined();
            expect(getStorageEngine().kind).toBe('sqlite');

            // Unsaved stats were flushed into the source engine before migration, copied into SQLite,
            // and reloaded from the target SQLite engine (inactive ghost handle evicted).
            expect(reloadedOnTarget.some(entry => entry.handle === handleA && entry.value?.Alice?.user_word_count === 77)).toBe(true);
            const persistedStats = await getStatsRepo().get(handleA);
            expect(persistedStats.Alice.user_word_count).toBe(77);
            expect(getStatsForHandle(handleA).Alice.user_word_count).toBe(77);
            expect(getStatsForHandle(ghostHandle)).toEqual({});
        } finally {
            statsGetSpy.mockRestore();
        }

        // Mutating SQLite directly after swap proves recentChatIndex cache was cleared during migration.
        await getChatRepo().save(
            handleA,
            'Alice',
            'chat2',
            { user_name: 'T', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', mes: 'post-migrate', is_user: false }],
            null,
            { isGroup: false },
        );
        const postIndex = await ensureRecentChatIndex(ownerA);
        expect([...postIndex.values()].map(e => e.file_name)).toEqual(expect.arrayContaining(['chat1.jsonl', 'chat2.jsonl']));
    });

    test('persists config and clears migration state before post-swap cache refresh and surfaces warnings on reload failure', async () => {
        const handleA = uniqueHandle('warn_u');
        touchedHandles.add(handleA);
        await registerUsers([handleA]);
        await getSettingsRepo().save(handleA, { marker: 'warn_test' });
        updateCharStatsForHandle(handleA, { Alice: { user_word_count: 11 } });

        const origStatsGet = StatsRepo.prototype.get;
        const statsGetSpy = jest.spyOn(StatsRepo.prototype, 'get').mockImplementation(async function (handle) {
            // Only fail once initStorage() has swapped the live global engine to sqlite,
            // so MigrationRunner's destination verification succeeds and only the post-swap reload fails.
            if (this._engine === getStorageEngine() && this._engine?.kind === 'sqlite') {
                throw new Error('target stats read boom');
            }
            return origStatsGet.call(this, handle);
        });
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        try {
            const app = makeAdminApp();
            const res = await request(app).post('/storage/migrate').send({ targetMode: 'sqlite' });

            expect(res.status).toBe(200);
            expect(res.body.ok).toBe(true);
            expect(res.body.currentMode).toBe('sqlite');
            expect(res.body.configPersisted).toBe(true);
            expect(res.body.cacheRefreshWarnings).toEqual([
                'stats reload failed: target stats read boom',
            ]);
            expect(getStorageEngine().kind).toBe('sqlite');
            expect(isReadOnly()).toBe(false);
            expect(yaml.parse(fs.readFileSync(configPath, 'utf8')).storage.mode).toBe('sqlite');

            const statusRes = await request(app).post('/storage/status').send({});
            expect(statusRes.status).toBe(200);
            expect(statusRes.body.currentMode).toBe('sqlite');
            expect(statusRes.body.state).toBeNull();
            expect(statusRes.body.lastMigration).toBeTruthy();

            expect(consoleErrorSpy).toHaveBeenCalledWith(
                'Failed to reload stats after storage swap:',
                expect.objectContaining({ message: 'target stats read boom' }),
            );
        } finally {
            statsGetSpy.mockRestore();
            consoleErrorSpy.mockRestore();
        }
    });
});
