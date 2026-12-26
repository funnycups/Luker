// End-to-end tests for /restore-backup/probe, /restore-backup cross-mode
// delegation, and typed error mapping.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import archiver from 'archiver';
import request from 'supertest';

import {
    DB_ONLY_HARNESSES,
    ENDPOINT_HARNESSES,
    makeEndpointHarness,
    uploadArchiveToSession,
} from '../harness/endpoint-harness.js';
import { router as usersPrivateRouter } from '../../../src/endpoints/users-private.js';
import {
    getChatRepo,
    getSettingsRepo,
    getWorldInfoRepo,
} from '../../../src/storage/index.js';
import { ENGINE_DUMP_ENTRY, ENGINE_META_ENTRY } from '../../../src/storage/engine-backup-entries.js';
import { SqliteEngine } from '../../../src/storage/engines/sqlite-engine.js';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';
import { SettingsRepo } from '../../../src/storage/repositories/settings-repo.js';
import { WorldInfoRepo } from '../../../src/storage/repositories/world-info-repo.js';
import { acquireMigrationLock, releaseMigrationLock, makeHolderId } from '../../../src/storage/migration/lock.js';

const ALL_SELECTION = {
    settings: true, secrets: true, characters: true, chats: true,
    lorebooks: true, presets: true, assets: true, extensions: true,
    globalExtensions: false, vectors: true,
};

async function buildSqliteSourceZip(zipPath, srcDir, handle) {
    fs.mkdirSync(srcDir, { recursive: true });
    const engine = new SqliteEngine({ directoriesByHandle: () => ({ root: srcDir }) });
    try {
        await new SettingsRepo({ engine }).save(handle, { user_name: 'foreign-source', custom: 'XX' });
        await new ChatRepo({ engine }).save(handle, 'Alice', 'c1',
            { user_name: 'foreign-source' },
            [{ name: 'User', mes: 'cross-mode 你好 🌍', is_user: true }], null);
        await new WorldInfoRepo({ engine }).save(handle, 'w1', { entries: {} });
    } finally {
        engine.close();
    }
    const dumpBytes = fs.readFileSync(path.join(srcDir, 'luker-storage.sqlite'));
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(zipPath);
        const arc = archiver('zip');
        arc.on('error', reject);
        out.on('close', resolve);
        arc.pipe(out);
        arc.append(JSON.stringify({ schemaVersion: 1, handle, selection: ALL_SELECTION }), { name: 'manifest.json' });
        arc.append(JSON.stringify({ engineKind: 'sqlite', schemaVersion: 1, createdAt: '2026-06-27T00:00:00Z', handle }), { name: ENGINE_META_ENTRY });
        arc.append(dumpBytes, { name: ENGINE_DUMP_ENTRY });
        arc.append('{"openrouter":"xxx"}', { name: 'secrets.json' });
        arc.finalize();
    });
}

async function buildForeignDbSourceZip(zipPath, sourceKind, handle) {
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(zipPath);
        const arc = archiver('zip');
        arc.on('error', reject);
        out.on('close', resolve);
        arc.pipe(out);
        arc.append(JSON.stringify({ schemaVersion: 1, handle, selection: ALL_SELECTION }), { name: 'manifest.json' });
        arc.append(JSON.stringify({ engineKind: sourceKind, schemaVersion: 1, createdAt: '2026-06-27T00:00:00Z', handle }), { name: ENGINE_META_ENTRY });
        arc.append('placeholder dump', { name: ENGINE_DUMP_ENTRY });
        arc.finalize();
    });
}

async function buildLegacyFsZip(zipPath) {
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(zipPath);
        const arc = archiver('zip');
        arc.on('error', reject);
        out.on('close', resolve);
        arc.pipe(out);
        arc.append('{}', { name: 'manifest.json' });
        arc.finalize();
    });
}

describe.each(ENDPOINT_HARNESSES)('cross-mode probe parity on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => { app.use('/api/users', usersPrivateRouter); },
        });
        globalThis.DATA_ROOT = harness.dataRoot;
    });

    test('probe: same-mode ZIP returns crossModeRequired:false', async () => {
        const zipPath = path.join(harness.dataRoot, `probe-${randomBytes(4).toString('hex')}.zip`);
        if (mode === 'fs') {
            await buildLegacyFsZip(zipPath);
        } else {
            await buildForeignDbSourceZip(zipPath, mode, harness.handle);
        }
        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup/probe')
            .send({ uploadId });
        expect(res.status).toBe(200);
        expect(res.body.crossModeRequired).toBe(false);
        expect(res.body.scratchCredsNeeded).toBeNull();
        expect(res.body.engineKind).toBe(mode);
    });

    test('probe: foreign-db ZIP returns crossModeRequired:true with scratchCredsNeeded', async () => {
        const foreignKind = mode === 'mysql' ? 'postgres' : 'mysql';
        const zipPath = path.join(harness.dataRoot, `probe-foreign-${randomBytes(4).toString('hex')}.zip`);
        await buildForeignDbSourceZip(zipPath, foreignKind, harness.handle);
        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup/probe')
            .send({ uploadId });
        expect(res.status).toBe(200);
        expect(res.body.engineKind).toBe(foreignKind);
        expect(res.body.crossModeRequired).toBe(true);
        expect(res.body.scratchCredsNeeded).toBe(foreignKind);
    });
});

if (DB_ONLY_HARNESSES.length > 0) {
    describe.each(DB_ONLY_HARNESSES)('cross-mode legacy FS probe on $name', ({ mode }) => {
        let harness;

        beforeEach(async () => {
            harness = await makeEndpointHarness({
                mode,
                mount: (app) => { app.use('/api/users', usersPrivateRouter); },
            });
            globalThis.DATA_ROOT = harness.dataRoot;
        });

        test('probe: legacy fs ZIP on db server returns crossModeRequired:true, scratchCredsNeeded:null', async () => {
            const zipPath = path.join(harness.dataRoot, `probe-legacy-${randomBytes(4).toString('hex')}.zip`);
            await buildLegacyFsZip(zipPath);
            const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
            const res = await request(harness.server)
                .post('/api/users/restore-backup/probe')
                .send({ uploadId });
            expect(res.status).toBe(200);
            expect(res.body.engineKind).toBe('fs');
            expect(res.body.crossModeRequired).toBe(true);
            expect(res.body.scratchCredsNeeded).toBeNull();
        });
    });
}

if (process.env.LUKER_SKIP_LOCAL_HARNESSES !== '1') {
    describe('cross-mode restore end-to-end & error mapping (FS)', () => {
        let harness;

        beforeEach(async () => {
            harness = await makeEndpointHarness({
                mode: 'fs',
                mount: (app) => { app.use('/api/users', usersPrivateRouter); },
            });
            globalThis.DATA_ROOT = harness.dataRoot;
        });

        test('sqlite-source ZIP cross-restores end-to-end into fs server', async () => {
            const zipPath = path.join(harness.dataRoot, `xmode-${randomBytes(4).toString('hex')}.zip`);
            const srcDir = path.join(harness.dataRoot, 'src-dir');
            await buildSqliteSourceZip(zipPath, srcDir, harness.handle);

            const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
            const res = await request(harness.server)
                .post('/api/users/restore-backup')
                .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: ALL_SELECTION });
            expect(res.status).toBe(200);
            expect(res.body.crossMode?.sourceKind).toBe('sqlite');
            expect(res.body.crossMode?.destKind).toBe('fs');
            expect((await getSettingsRepo().get(harness.handle))?.user_name).toBe('foreign-source');
            expect((await getChatRepo().get(harness.handle, 'Alice', 'c1'))?.body[0]?.mes).toBe('cross-mode 你好 🌍');
            expect(await getWorldInfoRepo().get(harness.handle, 'w1')).toBeTruthy();
        });

        test('400 + crossModeScratchRequired when mysql ZIP arrives without creds', async () => {
            const zipPath = path.join(harness.dataRoot, 'mysql.zip');
            await buildForeignDbSourceZip(zipPath, 'mysql', harness.handle);

            const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
            const res = await request(harness.server)
                .post('/api/users/restore-backup')
                .send({ uploadId, handle: harness.handle, mode: 'merge', selection: ALL_SELECTION });
            expect(res.status).toBe(400);
            expect(res.body?.crossModeScratchRequired?.kind).toBe('mysql');
            expect(res.body?.error).toMatch(/scratch mysql/i);
        });

        test('400 + crossModeScratchConnection when scratch URL is unreachable', async () => {
            const zipPath = path.join(harness.dataRoot, 'mysql-bad.zip');
            await buildForeignDbSourceZip(zipPath, 'mysql', harness.handle);

            const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
            const res = await request(harness.server)
                .post('/api/users/restore-backup')
                .send({
                    uploadId,
                    handle: harness.handle,
                    mode: 'merge',
                    selection: ALL_SELECTION,
                    scratchMysqlUrl: 'mysql://nobody:wrong@127.0.0.1:1/none',
                });
            expect(res.status).toBe(400);
            expect(res.body?.crossModeScratchConnection?.kind).toBe('mysql');
            expect(res.body?.error).toMatch(/scratch mysql/i);
        });

        test('409 when the migration lock is already held', async () => {
            const zipPath = path.join(harness.dataRoot, 'sqlite.zip');
            const Database = (await import('better-sqlite3')).default;
            const tmpDb = path.join(harness.dataRoot, 'tmp.sqlite');
            const db = new Database(tmpDb);
            try { db.prepare('CREATE TABLE x (y INT)').run(); } finally { db.close(); }
            const dumpBytes = fs.readFileSync(tmpDb);
            await new Promise((res, rej) => {
                const out = fs.createWriteStream(zipPath);
                const arc = archiver('zip');
                arc.on('error', rej);
                out.on('close', res);
                arc.pipe(out);
                arc.append('{}', { name: 'manifest.json' });
                arc.append(JSON.stringify({ engineKind: 'sqlite', schemaVersion: 1, createdAt: '2026-06-27T00:00:00Z', handle: harness.handle }), { name: ENGINE_META_ENTRY });
                arc.append(dumpBytes, { name: ENGINE_DUMP_ENTRY });
                arc.finalize();
            });

            const otherHolder = makeHolderId();
            fs.mkdirSync(harness.dataRoot, { recursive: true });
            await acquireMigrationLock({ dataRoot: harness.dataRoot, holderId: otherHolder });
            try {
                const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
                const res = await request(harness.server)
                    .post('/api/users/restore-backup')
                    .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: ALL_SELECTION });
                expect(res.status).toBe(409);
            } finally {
                await releaseMigrationLock({ dataRoot: harness.dataRoot, holderId: otherHolder });
            }
        });
    });
}
