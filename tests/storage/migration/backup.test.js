import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONTRACT_HARNESSES } from '../harness/contract-harness.js';
import { SqliteEngine } from '../../../src/storage/engines/sqlite-engine.js';
import { SettingsRepo } from '../../../src/storage/repositories/settings-repo.js';
import { snapshotUser, restoreFromSnapshot } from '../../../src/storage/migration/backup.js';

const HEADER = { user_name: 'tester', character_name: 'Alice', chat_metadata: {} };
const ORIGINAL_BODY = [{ name: 'User', is_user: true, mes: 'hi' }];
const MUTATED_BODY = [{ name: 'User', is_user: true, mes: 'MUTATED' }];

const DB_HARNESSES = CONTRACT_HARNESSES.filter(({ name }) => name !== 'FsEngine');

if (process.env.LUKER_SKIP_LOCAL_HARNESSES !== '1') {
    describe('snapshotUser — filesystem & handle mechanics', () => {
        let tmpRoot;
        beforeEach(() => { tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-backup-')); });
        afterEach(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

        test('creates timestamped filename-safe backup dir preserving text and binary content', async () => {
            const userRoot = path.join(tmpRoot, 'u');
            fs.mkdirSync(path.join(userRoot, 'chats', 'TestChar'), { recursive: true });
            fs.writeFileSync(path.join(userRoot, 'chats', 'TestChar', 'chat1.jsonl'), 'line1\nline2\n');
            fs.writeFileSync(path.join(userRoot, 'settings.json'), '{"x":1}');
            const blob = Buffer.from([0x00, 0x01, 0xFF, 0xAB, 0xCD]);
            fs.writeFileSync(path.join(userRoot, 'luker-storage.sqlite'), blob);
            const backupRoot = path.join(tmpRoot, 'deep', 'nested', '_storage-migrations');

            const dest = await snapshotUser({ handle: 'u', userRoot, backupRoot });

            expect(fs.existsSync(dest)).toBe(true);
            const base = path.basename(dest);
            expect(base).toMatch(/-u$/);
            expect(base).not.toMatch(/[:.]/);
            expect(fs.readFileSync(path.join(dest, 'settings.json'), 'utf-8')).toBe('{"x":1}');
            expect(fs.readFileSync(path.join(dest, 'chats', 'TestChar', 'chat1.jsonl'), 'utf-8')).toBe('line1\nline2\n');
            expect(fs.readFileSync(path.join(dest, 'luker-storage.sqlite')).equals(blob)).toBe(true);

            await new Promise((r) => setTimeout(r, 5));
            const second = await snapshotUser({ handle: 'u', userRoot, backupRoot });
            expect(second).not.toBe(dest);
            expect(fs.existsSync(second)).toBe(true);
        });

        test('throws when source userRoot or required args are missing', async () => {
            await expect(snapshotUser({
                handle: 'u',
                userRoot: path.join(tmpRoot, 'nonexistent'),
                backupRoot: path.join(tmpRoot, 'backup'),
            })).rejects.toThrow(/does not exist/);
            await expect(snapshotUser({ handle: 'u', userRoot: tmpRoot })).rejects.toThrow(/backupRoot/);
            await expect(snapshotUser({ handle: 'u', backupRoot: tmpRoot })).rejects.toThrow(/userRoot/);
            await expect(snapshotUser({ userRoot: tmpRoot, backupRoot: tmpRoot })).rejects.toThrow(/handle/);
        });

        test('restoreFromSnapshot evicts cached SqliteEngine handle before removing userRoot', async () => {
            const userRoot = path.join(tmpRoot, 'u');
            fs.mkdirSync(userRoot, { recursive: true });
            const engine = new SqliteEngine({ directoriesByHandle: () => ({ root: userRoot }) });
            try {
                const settings = new SettingsRepo({ engine });
                await settings.save('u', { stage: 'before-failure' });
                const snap = await snapshotUser({
                    handle: 'u',
                    userRoot,
                    backupRoot: path.join(tmpRoot, 'backup'),
                    engine,
                });
                await settings.save('u', { stage: 'corrupted-mid-flight' });
                fs.rmSync(path.join(snap, '_engine_dump.bin'), { force: true });
                fs.rmSync(path.join(snap, '_engine_meta.json'), { force: true });
                await restoreFromSnapshot({ handle: 'u', userRoot, backupPath: snap, engine });
                expect(await settings.get('u')).toEqual({ stage: 'before-failure' });
            } finally {
                engine.close();
            }
        });
    });
}

if (CONTRACT_HARNESSES.length > 0) {
    describe.each(CONTRACT_HARNESSES)('snapshotUser engine dump on $name', ({ make }) => {
        let h;

        beforeEach(async () => {
            h = await make();
            if (typeof h.engine.ping === 'function') await h.engine.ping(h.handle);
            fs.mkdirSync(h.dirs.root, { recursive: true });
            await h.engine.withTransaction(h.handle, async (tx) => {
                await tx.putResource(
                    { kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'c1' },
                    { header: HEADER, body: ORIGINAL_BODY },
                );
            });
        });

        afterEach(async () => { if (h) await h.cleanup(); });

        test('snapshot includes engine dump + meta in db modes and omits them when engine arg omitted or fs', async () => {
            const backupRoot = path.join(h.dataRoot, '_storage-migrations');
            const backupPath = await snapshotUser({
                handle: h.handle,
                userRoot: h.dirs.root,
                backupRoot,
                engine: h.engine,
            });
            expect(fs.existsSync(backupPath)).toBe(true);
            if (h.kind === 'fs') {
                expect(fs.existsSync(path.join(backupPath, '_engine_dump.bin'))).toBe(false);
                expect(fs.existsSync(path.join(backupPath, '_engine_meta.json'))).toBe(false);
            } else {
                expect(fs.statSync(path.join(backupPath, '_engine_dump.bin')).size).toBeGreaterThan(0);
                const meta = JSON.parse(fs.readFileSync(path.join(backupPath, '_engine_meta.json'), 'utf8'));
                expect(meta.engineKind).toBe(h.kind);
                expect(meta.handle).toBe(h.handle);
                expect(meta.schemaVersion).toBe(1);
                expect(typeof meta.createdAt).toBe('string');
            }

            const noEnginePath = await snapshotUser({
                handle: h.handle,
                userRoot: h.dirs.root,
                backupRoot: path.join(h.dataRoot, '_storage-migrations-no-engine'),
            });
            expect(fs.existsSync(path.join(noEnginePath, '_engine_dump.bin'))).toBe(false);
            expect(fs.existsSync(path.join(noEnginePath, '_engine_meta.json'))).toBe(false);
        });

        test('restoreFromSnapshot replays engine rows and does not leak snapshot artifacts', async () => {
            const backupRoot = path.join(h.dataRoot, '_storage-migrations');
            const backupPath = await snapshotUser({
                handle: h.handle,
                userRoot: h.dirs.root,
                backupRoot,
                engine: h.engine,
            });

            await h.engine.withTransaction(h.handle, async (tx) => {
                await tx.putResource(
                    { kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'c1' },
                    { header: HEADER, body: MUTATED_BODY },
                );
            });
            const mid = await h.engine.withTransaction(h.handle, (tx) =>
                tx.getResource({ kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'c1' }));
            expect(mid.body).toEqual(MUTATED_BODY);

            await restoreFromSnapshot({
                handle: h.handle,
                userRoot: h.dirs.root,
                backupPath,
                engine: h.engine,
            });

            const after = await h.engine.withTransaction(h.handle, (tx) =>
                tx.getResource({ kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'c1' }));
            expect(after?.body).toEqual(ORIGINAL_BODY);
            expect(fs.existsSync(path.join(h.dirs.root, '_engine_dump.bin'))).toBe(false);
            expect(fs.existsSync(path.join(h.dirs.root, '_engine_meta.json'))).toBe(false);
        });
    });
}

if (DB_HARNESSES.length > 0) {
    describe.each(DB_HARNESSES)('restoreFromSnapshot engineKind guard on $name', ({ make }) => {
        let h;
        beforeEach(async () => {
            h = await make();
            if (typeof h.engine.ping === 'function') await h.engine.ping(h.handle);
            fs.mkdirSync(h.dirs.root, { recursive: true });
            await h.engine.withTransaction(h.handle, async (tx) => {
                await tx.putResource(
                    { kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'c1' },
                    { header: HEADER, body: ORIGINAL_BODY },
                );
            });
        });
        afterEach(async () => { if (h) await h.cleanup(); });

        test('rejects an engineKind mismatch', async () => {
            const backupPath = await snapshotUser({
                handle: h.handle,
                userRoot: h.dirs.root,
                backupRoot: path.join(h.dataRoot, '_storage-migrations'),
                engine: h.engine,
            });
            const metaPath = path.join(backupPath, '_engine_meta.json');
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            meta.engineKind = meta.engineKind === 'sqlite' ? 'mysql' : 'sqlite';
            fs.writeFileSync(metaPath, JSON.stringify(meta));

            await expect(restoreFromSnapshot({
                handle: h.handle,
                userRoot: h.dirs.root,
                backupPath,
                engine: h.engine,
            })).rejects.toThrow(/engineKind mismatch/);
        });
    });
}
