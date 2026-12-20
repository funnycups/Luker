import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import archiver from 'archiver';
import Database from 'better-sqlite3';
import multer from 'multer';
import request from 'supertest';
import yauzl from 'yauzl';

import { ENDPOINT_HARNESSES, makeEndpointHarness, uploadArchiveToSession } from '../harness/endpoint-harness.js';
import { router as usersPrivateRouter } from '../../../src/endpoints/users-private.js';
import { ENGINE_DUMP_ENTRY, ENGINE_META_ENTRY } from '../../../src/storage/engine-backup-entries.js';
import {
    getChatRepo,
    getSettingsRepo,
    getWorldInfoRepo,
    getNamedDocRepo,
    getPresetRepo,
    getGroupRepo,
    getStatsRepo,
    getStorageEngine,
} from '../../../src/storage/index.js';
import {
    evictStatsForHandle,
    getStatsForHandle,
    updateCharStatsForHandle,
} from '../../../src/stats/service.js';

const ALL_FALSE = Object.freeze({
    settings: false,
    secrets: false,
    characters: false,
    chats: false,
    lorebooks: false,
    presets: false,
    assets: false,
    extensions: false,
    globalExtensions: false,
    vectors: false,
});

const ALL_SELECTION = Object.freeze({
    ...ALL_FALSE,
    settings: true,
    secrets: true,
    characters: true,
    chats: true,
    lorebooks: true,
    presets: true,
    assets: true,
    extensions: true,
    vectors: true,
});

const HEADER_BACKUP = { user_name: 'backup', character_name: 'Alice', chat_metadata: { integrity: 'bk-c1-int' } };
const MESSAGES_BACKUP = [
    { name: 'User', is_user: true, mes: 'backup 你好 🌍' },
    { name: 'Alice', is_user: false, mes: 'backup 世界 ✨' },
];
const HEADER_LIVE = { user_name: 'live', character_name: 'Alice', chat_metadata: { integrity: 'live-c1-int' } };
const MESSAGES_LIVE = [{ name: 'User', is_user: true, mes: 'live message' }];

async function postBackup(harness, selection) {
    return await new Promise((resolve, reject) => {
        request(harness.server)
            .post('/api/users/backup')
            .send({ handle: harness.handle, selection })
            .buffer(true)
            .parse((res, cb) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks)));
                res.on('error', cb);
            })
            .end((err, res) => {
                if (err) reject(err);
                else resolve(res);
            });
    });
}

function listZipEntries(zipPath) {
    return new Promise((resolve, reject) => {
        yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
            if (err) return reject(err);
            const names = [];
            zip.readEntry();
            zip.on('entry', (entry) => { names.push(entry.fileName); zip.readEntry(); });
            zip.on('end', () => resolve(names));
            zip.on('error', reject);
        });
    });
}

function readZipEntry(zipPath, fileName) {
    return new Promise((resolve, reject) => {
        yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
            if (err) return reject(err);
            let found = false;
            zip.readEntry();
            zip.on('entry', (entry) => {
                if (entry.fileName !== fileName) {
                    zip.readEntry();
                    return;
                }
                found = true;
                zip.openReadStream(entry, (streamErr, stream) => {
                    if (streamErr) return reject(streamErr);
                    const chunks = [];
                    stream.on('data', (c) => chunks.push(c));
                    stream.on('end', () => resolve(Buffer.concat(chunks)));
                    stream.on('error', reject);
                });
            });
            zip.on('end', () => {
                if (!found) resolve(null);
            });
            zip.on('error', reject);
        });
    });
}

function buildZipBuffer(entries) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        const arc = archiver('zip');
        arc.on('data', (c) => chunks.push(c));
        arc.on('error', reject);
        arc.on('end', () => resolve(Buffer.concat(chunks)));
        for (const [name, content] of Object.entries(entries)) {
            arc.append(content, { name });
        }
        arc.finalize();
    });
}

async function seedBackupState(handle) {
    await getSettingsRepo().save(handle, { user_name: 'backup-user', marker: 'BACKUP' });
    await getNamedDocRepo().save(handle, 'globalStates', 'gs1', { value: 'backup-gs' });
    await getNamedDocRepo().save(handle, 'themes', 't1', { accent: '#111' });
    await getPresetRepo().save(handle, 'openai', 'p1', { temperature: 0.2 });
    await getPresetRepo().setState(handle, 'openai', 'orphan-backup', 'ns', { note: 'backup-orphan' });
    await getWorldInfoRepo().save(handle, 'w1', { entries: { '0': { content: 'backup-world' } } });
    await getChatRepo().saveRaw(handle, 'Alice', 'c1', {
        header: HEADER_BACKUP,
        body: MESSAGES_BACKUP,
        integrity: 'bk-c1-int',
        updatedAt: 2000,
        createdAt: 1000,
    });
    await getChatRepo().setState(handle, 'Alice', 'c1', 'bk-ns', { source: 'backup' });
    await getGroupRepo().save(handle, 'g1', { id: 'g1', name: 'BackupGroup', chats: [] });
    await getStatsRepo().save(handle, { Alice: { user_msg_count: 10 }, timestamp: 2000 });
}

async function seedLiveState(handle) {
    await getSettingsRepo().save(handle, { user_name: 'live-user', marker: 'LIVE' });
    await getNamedDocRepo().save(handle, 'globalStates', 'gs1', { value: 'live-gs' });
    await getNamedDocRepo().save(handle, 'globalStates', 'gs_live_only', { value: 'keep-me' });
    await getNamedDocRepo().save(handle, 'themes', 't1', { accent: '#fff' });
    await getPresetRepo().save(handle, 'openai', 'p1', { temperature: 0.9 });
    await getPresetRepo().save(handle, 'openai', 'p_live_only', { temperature: 0.4 });
    await getPresetRepo().setState(handle, 'openai', 'orphan-live', 'ns', { note: 'keep-orphan' });
    await getWorldInfoRepo().save(handle, 'w1', { entries: { '0': { content: 'live-world' } } });
    await getWorldInfoRepo().save(handle, 'w_live_only', { entries: { '0': { content: 'live-only-world' } } });
    await getChatRepo().saveRaw(handle, 'Alice', 'c1', {
        header: HEADER_LIVE,
        body: MESSAGES_LIVE,
        integrity: 'live-c1-int',
        updatedAt: 3000,
        createdAt: 1500,
    });
    await getChatRepo().setState(handle, 'Alice', 'c1', 'live-ns', { source: 'live-keep' });
    await getChatRepo().saveRaw(handle, 'Alice', 'c_live_only', {
        header: { user_name: 'live', character_name: 'Alice', chat_metadata: { integrity: 'live-only-int' } },
        body: [{ name: 'User', is_user: true, mes: 'keep live chat' }],
        integrity: 'live-only-int',
        updatedAt: 3100,
        createdAt: 1600,
    });
    // Orphan group chat not referenced by any group doc.
    await getChatRepo().saveRaw(handle, '', 'orphan-gc', {
        header: { chat_metadata: { integrity: 'orphan-gc-int' } },
        body: [{ name: 'User', is_user: true, mes: 'keep orphan group chat' }],
        integrity: 'orphan-gc-int',
        updatedAt: 3200,
        createdAt: 1700,
    }, { isGroup: true, groupId: 'orphan-gc' });
    await getGroupRepo().save(handle, 'g1', { id: 'g1', name: 'LiveGroup', chats: [] });
    await getStatsRepo().save(handle, { Alice: { user_msg_count: 99 }, timestamp: 3000 });
}

async function dumpEngineBuffer(handle) {
    const stream = await getStorageEngine().dumpUser(handle);
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

describe.each(ENDPOINT_HARNESSES)('same-mode selective & merge DB backup/restore on $name', ({ mode }) => {
    if (mode === 'fs') return;

    let harness;
    let uploadsDir;
    let prevDataRoot;

    beforeEach(async () => {
        const handle = `sel-${randomBytes(6).toString('hex')}`;
        harness = await makeEndpointHarness({
            mode,
            handle,
            mount: (app) => {
                uploadsDir = path.join(os.tmpdir(), `luker-sel-uploads-${randomBytes(6).toString('hex')}`);
                fs.mkdirSync(uploadsDir, { recursive: true });
                const upload = multer({
                    storage: multer.diskStorage({
                        destination: (_req, _file, cb) => cb(null, uploadsDir),
                    }),
                }).single('avatar');
                app.use('/api/users/import/data-zip', upload);
                app.use('/api/users', usersPrivateRouter);
            },
        });
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = harness.dataRoot;
        evictStatsForHandle(harness.handle);
    });

    afterEach(() => {
        evictStatsForHandle(harness.handle);
        globalThis.DATA_ROOT = prevDataRoot;
        if (uploadsDir) {
            fs.rmSync(uploadsDir, { recursive: true, force: true });
            uploadsDir = null;
        }
    });

    test('pure-FS backup (extensions only) omits _engine_meta.json and _engine_dump.bin', async () => {
        await seedBackupState(harness.handle);
        const extPath = path.join(harness.dirs.extensions, 'demo', 'index.js');
        fs.mkdirSync(path.dirname(extPath), { recursive: true });
        fs.writeFileSync(extPath, 'export const ok = true;\n', 'utf8');

        const res = await postBackup(harness, { ...ALL_FALSE, extensions: true });
        expect(res.status).toBe(200);

        const zipPath = path.join(harness.dataRoot, 'pure-fs.zip');
        fs.writeFileSync(zipPath, res.body);
        const entries = await listZipEntries(zipPath);

        expect(entries).toContain('extensions/demo/index.js');
        expect(entries).not.toContain(ENGINE_META_ENTRY);
        expect(entries).not.toContain(ENGINE_DUMP_ENTRY);
    });

    test('selective settings-only backup writes categories metadata, prunes unselected rows, and preserves live data on FULL_IMPORT_SELECTION restore', async () => {
        await seedBackupState(harness.handle);
        const backupRes = await postBackup(harness, { ...ALL_FALSE, settings: true });
        expect(backupRes.status).toBe(200);

        const zipPath = path.join(harness.dataRoot, 'settings-only.zip');
        fs.writeFileSync(zipPath, backupRes.body);
        const meta = JSON.parse((await readZipEntry(zipPath, ENGINE_META_ENTRY)).toString('utf8'));
        expect(meta.categories).toEqual({
            settings: true,
            globalStates: true,
            presets: false,
            namedDocs: false,
            worlds: false,
            chats: false,
            groups: false,
            stats: false,
        });

        if (mode === 'sqlite') {
            const dumpBuf = await readZipEntry(zipPath, ENGINE_DUMP_ENTRY);
            const dumpPath = path.join(harness.dataRoot, 'inspect-dump.sqlite');
            fs.writeFileSync(dumpPath, dumpBuf);
            const db = new Database(dumpPath, { readonly: true });
            try {
                expect(db.prepare('SELECT COUNT(*) AS c FROM settings').get().c).toBe(1);
                expect(db.prepare('SELECT COUNT(*) AS c FROM named_docs WHERE bucket = \'globalStates\'').get().c).toBe(1);
                expect(db.prepare('SELECT COUNT(*) AS c FROM named_docs WHERE bucket <> \'globalStates\'').get().c).toBe(0);
                expect(db.prepare('SELECT COUNT(*) AS c FROM chats').get().c).toBe(0);
                expect(db.prepare('SELECT COUNT(*) AS c FROM worlds').get().c).toBe(0);
                expect(db.prepare('SELECT COUNT(*) AS c FROM presets').get().c).toBe(0);
                expect(db.prepare('SELECT COUNT(*) AS c FROM groups_table').get().c).toBe(0);
                expect(db.prepare('SELECT COUNT(*) AS c FROM stats').get().c).toBe(0);
            } finally {
                db.close();
            }
        }

        // Replace live DB with distinct live state + unsaved in-memory STATS.
        await getStorageEngine().deleteUser(harness.handle);
        if (mode === 'sqlite') {
            fs.rmSync(path.join(harness.dirs.root, 'luker-storage.sqlite'), { force: true });
        }
        await seedLiveState(harness.handle);
        const liveGroupBefore = await getGroupRepo().get(harness.handle, 'g1');
        updateCharStatsForHandle(harness.handle, { Alice: { user_msg_count: 777 } });

        // Restore via /import/data-zip (FULL_IMPORT_SELECTION, overwrite).
        const importRes = await request(harness.server)
            .post('/api/users/import/data-zip')
            .field('mode', 'overwrite')
            .attach('avatar', backupRes.body, 'settings-only.zip');
        expect(importRes.status).toBe(200);
        expect(importRes.body.crossMode).toBeUndefined();

        expect(await getSettingsRepo().get(harness.handle)).toEqual({ user_name: 'backup-user', marker: 'BACKUP' });
        expect(await getNamedDocRepo().get(harness.handle, 'globalStates', 'gs1')).toEqual({ value: 'backup-gs' });
        expect(await getNamedDocRepo().get(harness.handle, 'globalStates', 'gs_live_only')).toBeNull();
        // Unexported categories MUST remain untouched.
        expect((await getChatRepo().get(harness.handle, 'Alice', 'c1'))?.body).toEqual(MESSAGES_LIVE);
        expect(await getWorldInfoRepo().get(harness.handle, 'w1')).toEqual({ entries: { '0': { content: 'live-world' } } });
        expect(await getPresetRepo().get(harness.handle, 'openai', 'p1')).toEqual({ temperature: 0.9 });
        expect(await getPresetRepo().getState(handleOr(harness), 'openai', 'orphan-live', 'ns')).toEqual({ note: 'keep-orphan' });
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 't1')).toEqual({ accent: '#fff' });
        expect(await getGroupRepo().get(harness.handle, 'g1')).toEqual(liveGroupBefore);
        expect((await getStatsRepo().get(harness.handle))?.Alice?.user_msg_count).toBe(99);
        expect(getStatsForHandle(harness.handle)?.Alice?.user_msg_count).toBe(777);

        // Disjoint overwrite selection must return 400 and protect live data.
        const uploadId = await uploadArchiveToSession(harness.server, backupRes.body, { handle: harness.handle });
        const disjointRes = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: { ...ALL_FALSE, lorebooks: true } });
        expect(disjointRes.status).toBe(400);
        expect(String(disjointRes.body?.error || '')).toMatch(/Archive does not match selected restore categories/i);
        expect(await getWorldInfoRepo().get(harness.handle, 'w1')).toEqual({ entries: { '0': { content: 'live-world' } } });
    });

    test('legacy backup ZIP without categories in _engine_meta.json restores selected subset', async () => {
        await seedBackupState(harness.handle);
        const dumpBytes = await dumpEngineBuffer(harness.handle);
        const legacyZip = await buildZipBuffer({
            'manifest.json': JSON.stringify({ schemaVersion: 1, handle: harness.handle, selection: ALL_SELECTION }),
            [ENGINE_META_ENTRY]: JSON.stringify({
                engineKind: mode,
                schemaVersion: 1,
                createdAt: '2026-01-01T00:00:00.000Z',
                handle: harness.handle,
            }),
            [ENGINE_DUMP_ENTRY]: dumpBytes,
        });

        await getStorageEngine().deleteUser(harness.handle);
        if (mode === 'sqlite') {
            fs.rmSync(path.join(harness.dirs.root, 'luker-storage.sqlite'), { force: true });
        }
        await seedLiveState(harness.handle);

        const uploadId = await uploadArchiveToSession(harness.server, legacyZip, { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: { ...ALL_FALSE, lorebooks: true } });

        expect(res.status).toBe(200);
        expect(res.body.crossMode).toBeUndefined();
        expect(await getWorldInfoRepo().get(harness.handle, 'w1')).toEqual({ entries: { '0': { content: 'backup-world' } } });
        expect(await getWorldInfoRepo().get(harness.handle, 'w_live_only')).toBeNull();
        expect(await getSettingsRepo().get(harness.handle)).toEqual({ user_name: 'live-user', marker: 'LIVE' });
        expect((await getChatRepo().get(harness.handle, 'Alice', 'c1'))?.body).toEqual(MESSAGES_LIVE);
        expect(await getPresetRepo().get(harness.handle, 'openai', 'p1')).toEqual({ temperature: 0.9 });
    });

    test('same-mode overwrite selecting only settings updates settings + globalStates, invalidates settings read cache, preserves other tables, orphan rows, and unsaved STATS', async () => {
        await seedBackupState(harness.handle);
        const backupRes = await postBackup(harness, ALL_SELECTION);
        expect(backupRes.status).toBe(200);

        await getStorageEngine().deleteUser(harness.handle);
        if (mode === 'sqlite') {
            fs.rmSync(path.join(harness.dirs.root, 'luker-storage.sqlite'), { force: true });
        }
        await seedLiveState(harness.handle);
        const liveGroupBefore = await getGroupRepo().get(harness.handle, 'g1');
        // Prime SQLite settings read cache.
        expect((await getSettingsRepo().read(harness.handle)).value).toEqual({ user_name: 'live-user', marker: 'LIVE' });
        updateCharStatsForHandle(harness.handle, { Alice: { user_msg_count: 555 } });

        const uploadId = await uploadArchiveToSession(harness.server, backupRes.body, { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: { ...ALL_FALSE, settings: true } });

        expect(res.status).toBe(200);
        expect(res.body.crossMode).toBeUndefined();
        expect((await getSettingsRepo().read(harness.handle)).value).toEqual({ user_name: 'backup-user', marker: 'BACKUP' });
        expect(await getNamedDocRepo().get(harness.handle, 'globalStates', 'gs1')).toEqual({ value: 'backup-gs' });
        expect(await getNamedDocRepo().get(harness.handle, 'globalStates', 'gs_live_only')).toBeNull();
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 't1')).toEqual({ accent: '#fff' });
        expect((await getChatRepo().get(harness.handle, 'Alice', 'c1'))?.body).toEqual(MESSAGES_LIVE);
        expect(await getChatRepo().get(harness.handle, '', 'orphan-gc', { isGroup: true, groupId: 'orphan-gc' })).not.toBeNull();
        expect(await getWorldInfoRepo().get(harness.handle, 'w1')).toEqual({ entries: { '0': { content: 'live-world' } } });
        expect(await getPresetRepo().get(harness.handle, 'openai', 'p1')).toEqual({ temperature: 0.9 });
        expect(await getPresetRepo().getState(harness.handle, 'openai', 'orphan-live', 'ns')).toEqual({ note: 'keep-orphan' });
        expect(await getGroupRepo().get(harness.handle, 'g1')).toEqual(liveGroupBefore);
        expect((await getStatsRepo().get(harness.handle))?.Alice?.user_msg_count).toBe(99);
        expect(getStatsForHandle(harness.handle)?.Alice?.user_msg_count).toBe(555);
    });

    test('same-mode merge selecting chats upserts backup rows, preserves non-colliding live rows and orphan rows, preserves generated integrity, and refreshes STATS', async () => {
        await seedBackupState(harness.handle);
        const backupRes = await postBackup(harness, ALL_SELECTION);
        expect(backupRes.status).toBe(200);

        await getStorageEngine().deleteUser(harness.handle);
        if (mode === 'sqlite') {
            fs.rmSync(path.join(harness.dirs.root, 'luker-storage.sqlite'), { force: true });
        }
        await seedLiveState(harness.handle);
        updateCharStatsForHandle(harness.handle, { Alice: { user_msg_count: 888 } });

        const uploadId = await uploadArchiveToSession(harness.server, backupRes.body, { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'merge', selection: { ...ALL_FALSE, chats: true } });

        expect(res.status).toBe(200);
        expect(res.body.crossMode).toBeUndefined();

        const restoredChat = await getChatRepo().get(harness.handle, 'Alice', 'c1');
        expect(restoredChat?.body).toEqual(MESSAGES_BACKUP);
        expect(restoredChat?.integrity).toBe('bk-c1-int');
        // Merge must upsert without triggering ON DELETE CASCADE on non-colliding live chat_states.
        expect(await getChatRepo().getState(harness.handle, 'Alice', 'c1', 'bk-ns')).toEqual({ source: 'backup' });
        expect(await getChatRepo().getState(harness.handle, 'Alice', 'c1', 'live-ns')).toEqual({ source: 'live-keep' });
        // Non-colliding live chat and orphan group chat survive merge.
        expect((await getChatRepo().get(harness.handle, 'Alice', 'c_live_only'))?.integrity).toBe('live-only-int');
        expect((await getChatRepo().get(harness.handle, '', 'orphan-gc', { isGroup: true, groupId: 'orphan-gc' }))?.integrity).toBe('orphan-gc-int');
        // Unselected categories and orphan preset_states survive merge.
        expect(await getSettingsRepo().get(harness.handle)).toEqual({ user_name: 'live-user', marker: 'LIVE' });
        expect(await getPresetRepo().getState(harness.handle, 'openai', 'orphan-live', 'ns')).toEqual({ note: 'keep-orphan' });
        // Stats were restored and replaceStatsFromStorage updated in-memory cache.
        expect((await getStatsRepo().get(harness.handle))?.Alice?.user_msg_count).toBe(10);
        expect(getStatsForHandle(harness.handle)?.Alice?.user_msg_count).toBe(10);
    });

    test('same-mode merge selecting lorebooks upserts backup world while preserving live world and unsaved STATS', async () => {
        await seedBackupState(harness.handle);
        const backupRes = await postBackup(harness, ALL_SELECTION);
        expect(backupRes.status).toBe(200);

        await getStorageEngine().deleteUser(harness.handle);
        if (mode === 'sqlite') {
            fs.rmSync(path.join(harness.dirs.root, 'luker-storage.sqlite'), { force: true });
        }
        await seedLiveState(harness.handle);
        updateCharStatsForHandle(harness.handle, { Alice: { user_msg_count: 444 } });

        const uploadId = await uploadArchiveToSession(harness.server, backupRes.body, { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'merge', selection: { ...ALL_FALSE, lorebooks: true } });

        expect(res.status).toBe(200);
        expect(res.body.crossMode).toBeUndefined();
        expect(await getWorldInfoRepo().get(harness.handle, 'w1')).toEqual({ entries: { '0': { content: 'backup-world' } } });
        expect(await getWorldInfoRepo().get(harness.handle, 'w_live_only')).toEqual({ entries: { '0': { content: 'live-only-world' } } });
        expect(getStatsForHandle(harness.handle)?.Alice?.user_msg_count).toBe(444);
    });

    test('probe surfaces engineMeta.categories when present and omits it on legacy archives', async () => {
        await seedBackupState(harness.handle);
        const backupRes = await postBackup(harness, { ...ALL_FALSE, settings: true });
        expect(backupRes.status).toBe(200);

        const uploadId = await uploadArchiveToSession(harness.server, backupRes.body, { handle: harness.handle });
        const probeRes = await request(harness.server)
            .post('/api/users/restore-backup/probe')
            .send({ uploadId });
        expect(probeRes.status).toBe(200);
        expect(probeRes.body.categories).toEqual({
            settings: true,
            globalStates: true,
            presets: false,
            namedDocs: false,
            worlds: false,
            chats: false,
            groups: false,
            stats: false,
        });

        const legacyZip = await buildZipBuffer({
            'manifest.json': '{}',
            [ENGINE_META_ENTRY]: JSON.stringify({ engineKind: mode, schemaVersion: 1, handle: harness.handle }),
            [ENGINE_DUMP_ENTRY]: Buffer.from('placeholder'),
        });
        const legacyUploadId = await uploadArchiveToSession(harness.server, legacyZip, { handle: harness.handle });
        const legacyProbe = await request(harness.server)
            .post('/api/users/restore-backup/probe')
            .send({ uploadId: legacyUploadId });
        expect(legacyProbe.status).toBe(200);
        expect(legacyProbe.body.categories).toBeUndefined();
    });
});

function handleOr(harness) {
    return harness.handle;
}

describe.each(ENDPOINT_HARNESSES)('pure-FS archive overwrite guard & stats preservation on $name', ({ mode }) => {
    let harness;
    let uploadsDir;
    let prevDataRoot;

    beforeEach(async () => {
        const handle = `pfs-${randomBytes(6).toString('hex')}`;
        harness = await makeEndpointHarness({
            mode,
            handle,
            mount: (app) => {
                uploadsDir = path.join(os.tmpdir(), `luker-pfs-uploads-${randomBytes(6).toString('hex')}`);
                fs.mkdirSync(uploadsDir, { recursive: true });
                const upload = multer({
                    storage: multer.diskStorage({
                        destination: (_req, _file, cb) => cb(null, uploadsDir),
                    }),
                }).single('avatar');
                app.use('/api/users/import/data-zip', upload);
                app.use('/api/users', usersPrivateRouter);
            },
        });
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = harness.dataRoot;
        evictStatsForHandle(harness.handle);
    });

    afterEach(() => {
        evictStatsForHandle(harness.handle);
        globalThis.DATA_ROOT = prevDataRoot;
        if (uploadsDir) {
            fs.rmSync(uploadsDir, { recursive: true, force: true });
            uploadsDir = null;
        }
    });

    test('extensions-only ZIP with overwrite and settings:true returns 400 and protects live data', async () => {
        await getSettingsRepo().save(harness.handle, { user_name: 'protected-user', keep: true });
        const pureFsZip = await buildZipBuffer({
            'manifest.json': JSON.stringify({ schemaVersion: 1, handle: harness.handle }),
            'extensions/demo/index.js': 'export const demo = 1;\n',
        });

        const uploadId = await uploadArchiveToSession(harness.server, pureFsZip, { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({
                uploadId,
                handle: harness.handle,
                mode: 'overwrite',
                selection: { ...ALL_FALSE, settings: true },
            });

        expect(res.status).toBe(400);
        expect(String(res.body?.error || '')).toMatch(/Archive does not match selected restore categories/i);
        expect(await getSettingsRepo().get(harness.handle)).toEqual({ user_name: 'protected-user', keep: true });
    });

    test('extensions-only ZIP in merge mode with chats:true preserves unsaved in-memory STATS', async () => {
        await getSettingsRepo().save(harness.handle, { user_name: 'keep-me' });
        updateCharStatsForHandle(harness.handle, { Alice: { user_msg_count: 642 } });
        const pureFsZip = await buildZipBuffer({
            'manifest.json': JSON.stringify({ schemaVersion: 1, handle: harness.handle }),
            'extensions/demo/index.js': 'export const demo = 2;\n',
        });

        const uploadId = await uploadArchiveToSession(harness.server, pureFsZip, { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({
                uploadId,
                handle: harness.handle,
                mode: 'merge',
                selection: { ...ALL_FALSE, chats: true },
            });

        expect(res.status).toBe(200);
        expect(getStatsForHandle(harness.handle)?.Alice?.user_msg_count).toBe(642);
    });

    test('extensions-only ZIP via /import/data-zip preserves unsaved in-memory STATS', async () => {
        if (mode !== 'fs') return;
        updateCharStatsForHandle(harness.handle, { Alice: { user_msg_count: 314 } });
        const pureFsZip = await buildZipBuffer({
            'manifest.json': JSON.stringify({ schemaVersion: 1, handle: harness.handle }),
            'extensions/demo/index.js': 'export const demo = 3;\n',
        });

        const res = await request(harness.server)
            .post('/api/users/import/data-zip')
            .field('mode', 'merge')
            .attach('avatar', pureFsZip, 'extensions-only.zip');

        expect(res.status).toBe(200);
        expect(getStatsForHandle(harness.handle)?.Alice?.user_msg_count).toBe(314);
    });
});
