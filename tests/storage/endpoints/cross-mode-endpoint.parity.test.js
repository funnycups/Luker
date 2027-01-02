// End-to-end tests for /restore-backup/probe, /restore-backup cross-mode
// delegation, and typed error mapping.

import fs from 'node:fs';
import http from 'node:http';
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
import { PUBLIC_DIRECTORIES, setGlobalExtensionsDirectory } from '../../../src/constants.js';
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

async function buildSqliteSourceZip(zipPath, srcDir, handle, extraEntries = {}) {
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
        for (const [entryName, content] of Object.entries(extraEntries)) {
            arc.append(content, { name: entryName });
        }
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

    test('probe: rejects oversized _engine_meta.json zip bomb with 413', async () => {
        const zipPath = path.join(harness.dataRoot, `probe-bomb-${randomBytes(4).toString('hex')}.zip`);
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip', { zlib: { level: 9 } });
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append(Buffer.alloc(4 * 1024 * 1024, 0), { name: ENGINE_META_ENTRY });
            arc.finalize();
        });
        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup/probe')
            .send({ uploadId });
        expect(res.status).toBe(413);
        expect(String(res.body.error || '')).toMatch(/exceeds maximum size/i);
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

        test('admin cross-mode overwrite restores globalExtensions when ZIP carries them and preserves them when ZIP does not', async () => {
            const prevGlobalExt = PUBLIC_DIRECTORIES.globalExtensions;
            const globalExtDir = path.join(harness.dataRoot, 'global-extensions');
            fs.mkdirSync(path.join(globalExtDir, 'HostExt'), { recursive: true });
            fs.writeFileSync(path.join(globalExtDir, 'HostExt', 'manifest.json'), '{"display_name":"Host"}');
            setGlobalExtensionsDirectory(globalExtDir);

            try {
                // 1. Archive without global extension entries must not wipe HostExt even with globalExtensions: true.
                const noExtZip = path.join(harness.dataRoot, `xmode-no-gext-${randomBytes(4).toString('hex')}.zip`);
                await buildSqliteSourceZip(noExtZip, path.join(harness.dataRoot, 'src-no-gext'), harness.handle);
                const noExtUpload = await uploadArchiveToSession(harness.server, fs.readFileSync(noExtZip), { handle: harness.handle });
                const noExtRes = await request(harness.server)
                    .post('/api/users/restore-backup')
                    .send({
                        uploadId: noExtUpload,
                        handle: harness.handle,
                        mode: 'overwrite',
                        selection: { ...ALL_SELECTION, globalExtensions: true },
                    });
                expect(noExtRes.status).toBe(200);
                expect(fs.readFileSync(path.join(globalExtDir, 'HostExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"Host"}');

                // 2. Archive carrying global extension entries replaces HostExt with RestoredExt.
                const withExtZip = path.join(harness.dataRoot, `xmode-gext-${randomBytes(4).toString('hex')}.zip`);
                await buildSqliteSourceZip(withExtZip, path.join(harness.dataRoot, 'src-gext'), harness.handle, {
                    'public/scripts/extensions/third-party/RestoredExt/manifest.json': '{"display_name":"Restored"}',
                });
                const withExtUpload = await uploadArchiveToSession(harness.server, fs.readFileSync(withExtZip), { handle: harness.handle });
                const withExtRes = await request(harness.server)
                    .post('/api/users/restore-backup')
                    .send({
                        uploadId: withExtUpload,
                        handle: harness.handle,
                        mode: 'overwrite',
                        selection: { ...ALL_SELECTION, globalExtensions: true },
                    });
                expect(withExtRes.status).toBe(200);
                expect(fs.existsSync(path.join(globalExtDir, 'HostExt'))).toBe(false);
                expect(fs.readFileSync(path.join(globalExtDir, 'RestoredExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"Restored"}');
            } finally {
                setGlobalExtensionsDirectory(prevGlobalExt);
            }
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

        test('403 when non-admin supplies scratch database credentials on /restore-backup, /lan-migration/import, or /import/data-zip', async () => {
            const memberHandle = 'member';
            let uploadsDir = '';
            const nonAdminHarness = await makeEndpointHarness({
                mode: 'fs',
                handle: memberHandle,
                profile: { handle: memberHandle, admin: false, enabled: true, name: 'Member', created: 0, password: '', salt: '' },
                mount: (app, { dirs }) => {
                    uploadsDir = path.join(path.dirname(dirs.root), 'data-zip-uploads');
                    fs.mkdirSync(uploadsDir, { recursive: true });
                    app.set('uploadsPath', uploadsDir);
                    app.use('/api/users', usersPrivateRouter);
                },
            });
            const prevDataRoot = globalThis.DATA_ROOT;
            globalThis.DATA_ROOT = nonAdminHarness.dataRoot;

            let migrationHits = 0;
            const migrationServer = await new Promise((resolve) => {
                const srv = http.createServer((_req, res) => {
                    migrationHits += 1;
                    res.writeHead(200, { 'Content-Type': 'application/zip' });
                    res.end(Buffer.from('PK'));
                });
                srv.listen(0, '127.0.0.1', () => resolve(srv));
            });
            const migrationPort = migrationServer.address().port;

            try {
                const zipPath = path.join(nonAdminHarness.dataRoot, 'foreign-db.zip');
                await buildForeignDbSourceZip(zipPath, 'mysql', memberHandle);
                const zipBytes = fs.readFileSync(zipPath);
                const expectedError = 'Cross-mode scratch database credentials require administrator privileges.';

                for (const [field, url] of [
                    ['scratchMysqlUrl', 'mysql://user:pass@127.0.0.1:3306/scratch'],
                    ['scratchPostgresUrl', 'postgres://user:pass@127.0.0.1:5432/scratch'],
                ]) {
                    const uploadId = await uploadArchiveToSession(nonAdminHarness.server, zipBytes, { handle: memberHandle });
                    const restoreRes = await request(nonAdminHarness.server)
                        .post('/api/users/restore-backup')
                        .send({
                            uploadId,
                            handle: memberHandle,
                            mode: 'merge',
                            selection: ALL_SELECTION,
                            [field]: url,
                        });
                    expect(restoreRes.status).toBe(403);
                    expect(restoreRes.body).toEqual({ error: expectedError });

                    const lanRes = await request(nonAdminHarness.server)
                        .post('/api/users/lan-migration/import')
                        .send({
                            handle: memberHandle,
                            url: `http://127.0.0.1:${migrationPort}/api/users/transfer/backup/${'a'.repeat(64)}`,
                            mode: 'merge',
                            selection: ALL_SELECTION,
                            [field]: url,
                        });
                    expect(lanRes.status).toBe(403);
                    expect(lanRes.body).toEqual({ error: expectedError });
                    expect(migrationHits).toBe(0);

                    const zipRes = await request(nonAdminHarness.server)
                        .post('/api/users/import/data-zip')
                        .field('mode', 'merge')
                        .field(field, url)
                        .attach('avatar', zipBytes, 'backup.zip');
                    expect(zipRes.status).toBe(403);
                    expect(zipRes.body).toEqual({ error: expectedError });
                    expect(fs.readdirSync(uploadsDir)).toEqual([]);
                }
            } finally {
                await new Promise((resolve) => migrationServer.close(resolve));
                globalThis.DATA_ROOT = prevDataRoot;
                await nonAdminHarness.cleanup();
            }
        });
    });

    describe('wrapped fs archive cross-mode restore into sqlite endpoint', () => {
        let harness;

        beforeEach(async () => {
            harness = await makeEndpointHarness({
                mode: 'sqlite',
                mount: (app, { dirs }) => {
                    const uploadsDir = path.join(path.dirname(dirs.root), 'wrapped-uploads');
                    fs.mkdirSync(uploadsDir, { recursive: true });
                    app.set('uploadsPath', uploadsDir);
                    app.use('/api/users', usersPrivateRouter);
                },
            });
            globalThis.DATA_ROOT = harness.dataRoot;
        });

        async function buildWrappedFsZip(zipPath) {
            await new Promise((resolve, reject) => {
                const out = fs.createWriteStream(zipPath);
                const arc = archiver('zip');
                arc.on('error', reject);
                out.on('close', resolve);
                arc.pipe(out);
                arc.append(JSON.stringify({ user_name: 'wrapped-http' }), { name: 'data/default-user/settings.json' });
                arc.append(
                    JSON.stringify({ user_name: 'wrapped-http' }) + '\n' +
                    JSON.stringify({ name: 'User', mes: 'wrapped sqlite restore 你好', is_user: true }),
                    { name: 'data/default-user/chats/Alice/c1.jsonl' },
                );
                arc.append(JSON.stringify({ entries: { '0': { content: 'lore' } } }), { name: 'data/default-user/worlds/w1.json' });
                arc.append('PNGDATA', { name: 'data/default-user/characters/Alice.png' });
                arc.append(JSON.stringify({ user_name: 'ignored-internal' }), { name: 'data/_internal/settings.json' });
                arc.append('appledouble', { name: '__MACOSX/data/default-user/settings.json' });
                arc.finalize();
            });
        }

        test('POST /api/users/restore-backup migrates wrapped data/<handle>/ archive into sqlite with accurate counts', async () => {
            const zipPath = path.join(harness.dataRoot, `wrapped-restore-${randomBytes(4).toString('hex')}.zip`);
            await buildWrappedFsZip(zipPath);

            const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
            const res = await request(harness.server)
                .post('/api/users/restore-backup')
                .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: ALL_SELECTION });

            expect(res.status).toBe(200);
            expect(res.body.crossMode?.sourceKind).toBe('fs');
            expect(res.body.crossMode?.destKind).toBe('sqlite');
            expect(res.body.crossMode?.converted?.settings).toBe(1);
            expect(res.body.crossMode?.converted?.chats).toBe(1);
            expect(res.body.crossMode?.converted?.worlds).toBe(1);
            expect(res.body.restoredCount).toBe(1);
            expect(res.body.skippedCount).toBe(2);
            expect(res.body.rejectedCount).toBe(0);
            expect((await getSettingsRepo().get(harness.handle))?.user_name).toBe('wrapped-http');
            expect((await getChatRepo().get(harness.handle, 'Alice', 'c1'))?.body[0]?.mes).toBe('wrapped sqlite restore 你好');
            expect(await getWorldInfoRepo().get(harness.handle, 'w1')).toBeTruthy();
            expect(fs.readFileSync(path.join(harness.dirs.characters, 'Alice.png'), 'utf8')).toBe('PNGDATA');
        });

        test('POST /api/users/import/data-zip migrates wrapped data/<handle>/ archive into sqlite', async () => {
            const zipPath = path.join(harness.dataRoot, `wrapped-datazip-${randomBytes(4).toString('hex')}.zip`);
            await buildWrappedFsZip(zipPath);

            const res = await request(harness.server)
                .post('/api/users/import/data-zip')
                .field('mode', 'merge')
                .attach('avatar', zipPath);

            expect(res.status).toBe(200);
            expect(res.body.crossMode?.converted?.chats).toBe(1);
            expect((await getChatRepo().get(harness.handle, 'Alice', 'c1'))?.body[0]?.mes).toBe('wrapped sqlite restore 你好');
            expect(fs.readFileSync(path.join(harness.dirs.characters, 'Alice.png'), 'utf8')).toBe('PNGDATA');
        });
    });
}
