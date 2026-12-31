// Regression tests for overwrite-mode backup restore when a target directory
// cannot be renamed to a sibling (Docker bind mounts returning EBUSY/EXDEV,
// read-only / non-writable parent directories returning EACCES/EROFS, or
// symlinked target directories).
//
// All tests drive the real `/api/users/restore-backup` endpoint against a real
// filesystem.

import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { jest } from '@jest/globals';

import archiver from 'archiver';
import request from 'supertest';
import yauzl from 'yauzl';

import { makeEndpointHarness, uploadArchiveToSession } from '../harness/endpoint-harness.js';
import { router as usersPrivateRouter } from '../../../src/endpoints/users-private.js';
import { PUBLIC_DIRECTORIES, setGlobalExtensionsDirectory } from '../../../src/constants.js';
import { STAGING_PREFIX } from '../../../src/sync/staging.js';

const GLOBAL_EXT_ONLY = {
    settings: false,
    secrets: false,
    characters: false,
    chats: false,
    lorebooks: false,
    presets: false,
    assets: false,
    extensions: false,
    globalExtensions: true,
    vectors: false,
};

function writeZip(zipPath, entries) {
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(zipPath);
        const archive = archiver('zip');
        archive.on('error', reject);
        out.on('error', reject);
        out.on('close', resolve);
        archive.pipe(out);
        for (const [name, content] of Object.entries(entries)) {
            archive.append(content, { name });
        }
        archive.finalize();
    });
}

function listZipEntriesFromBuffer(buf) {
    return new Promise((resolve, reject) => {
        const names = [];
        yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zipfile) => {
            if (err) return reject(err);
            zipfile.readEntry();
            zipfile.on('entry', (entry) => {
                names.push(entry.fileName);
                zipfile.readEntry();
            });
            zipfile.on('end', () => resolve(names));
            zipfile.on('error', reject);
        });
    });
}

describe('overwrite restore on bind-mounted / non-renameable directories', () => {
    let harness;
    let previousDataRoot;
    let previousGlobalExtensions;
    let tempDirs;

    beforeEach(async () => {
        previousDataRoot = globalThis.DATA_ROOT;
        previousGlobalExtensions = PUBLIC_DIRECTORIES.globalExtensions;
        tempDirs = [];
        harness = await makeEndpointHarness({
            mode: 'fs',
            handle: `mount-${randomBytes(4).toString('hex')}`,
            mount: (app) => {
                app.use('/api/users', usersPrivateRouter);
            },
        });
        globalThis.DATA_ROOT = harness.dataRoot;
    });

    afterEach(() => {
        jest.restoreAllMocks();
        setGlobalExtensionsDirectory(previousGlobalExtensions);
        globalThis.DATA_ROOT = previousDataRoot;
        for (const { dir, chmodRestore } of tempDirs) {
            if (chmodRestore) {
                try { fs.chmodSync(chmodRestore, 0o755); } catch { /* ignore */ }
            }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    function makeTempRoot() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-mount-restore-'));
        const entry = { dir, chmodRestore: null };
        tempDirs.push(entry);
        return entry;
    }

    test('REGRESSION: overwrite restore succeeds in place when directory rename throws EBUSY (bind mount)', async () => {
        const { dir: tempRoot } = makeTempRoot();
        const globalExtDir = path.join(tempRoot, 'third-party');
        fs.mkdirSync(path.join(globalExtDir, 'OldExt'), { recursive: true });
        fs.writeFileSync(path.join(globalExtDir, 'OldExt', 'manifest.json'), '{"display_name":"Old"}');
        fs.writeFileSync(path.join(globalExtDir, '.hidden-marker'), 'old-hidden');
        setGlobalExtensionsDirectory(globalExtDir);

        const inoBefore = fs.statSync(globalExtDir).ino;
        const resolvedGlobalExtDir = path.resolve(globalExtDir);
        const realRename = fsPromises.rename.bind(fsPromises);
        jest.spyOn(fsPromises, 'rename').mockImplementation(async (src, dest) => {
            if (path.resolve(String(src)) === resolvedGlobalExtDir) {
                throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${src}' -> '${dest}'`), { code: 'EBUSY' });
            }
            return realRename(src, dest);
        });

        const zipPath = path.join(harness.dataRoot, 'global-overwrite.zip');
        await writeZip(zipPath, {
            'public/scripts/extensions/third-party/NewExt/manifest.json': '{"display_name":"New"}',
            'public/scripts/extensions/third-party/NewExt/index.js': 'export const ok = true;\n',
        });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: GLOBAL_EXT_ONLY });

        expect(res.status).toBe(200);
        expect(res.body.restoredCount).toBe(2);
        expect(res.body.failedCount).toBe(0);
        expect(fs.statSync(globalExtDir).ino).toBe(inoBefore);
        expect(fs.existsSync(path.join(globalExtDir, 'OldExt'))).toBe(false);
        expect(fs.existsSync(path.join(globalExtDir, '.hidden-marker'))).toBe(false);
        expect(fs.readFileSync(path.join(globalExtDir, 'NewExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"New"}');
        expect(fs.readdirSync(globalExtDir).filter(name => name.startsWith(STAGING_PREFIX))).toEqual([]);
        expect(fs.readdirSync(tempRoot)).toEqual(['third-party']);
    });

    test('REGRESSION: overwrite restore rolls back contents in place when extraction fails on a bind mount (EBUSY)', async () => {
        const { dir: tempRoot } = makeTempRoot();
        const globalExtDir = path.join(tempRoot, 'third-party');
        fs.mkdirSync(path.join(globalExtDir, 'OldExt'), { recursive: true });
        fs.mkdirSync(path.join(globalExtDir, 'SharedExt'), { recursive: true });
        fs.writeFileSync(path.join(globalExtDir, 'OldExt', 'manifest.json'), '{"display_name":"Old"}');
        fs.writeFileSync(path.join(globalExtDir, 'SharedExt', 'index.js'), 'original-shared');
        setGlobalExtensionsDirectory(globalExtDir);

        const inoBefore = fs.statSync(globalExtDir).ino;
        const resolvedGlobalExtDir = path.resolve(globalExtDir);
        const realRename = fsPromises.rename.bind(fsPromises);
        jest.spyOn(fsPromises, 'rename').mockImplementation(async (src, dest) => {
            if (path.resolve(String(src)) === resolvedGlobalExtDir) {
                throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${src}' -> '${dest}'`), { code: 'EBUSY' });
            }
            return realRename(src, dest);
        });

        const zipPath = path.join(harness.dataRoot, 'global-overwrite-fail.zip');
        await writeZip(zipPath, {
            'public/scripts/extensions/third-party/SharedExt/index.js': 'incoming-shared',
            'public/scripts/extensions/third-party/clash': 'file-blocks-dir',
            'public/scripts/extensions/third-party/clash/child.txt': 'boom',
        });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: GLOBAL_EXT_ONLY });

        expect(res.status).toBe(500);
        expect(res.body.error).toContain('previous data restored from snapshot');
        expect(fs.statSync(globalExtDir).ino).toBe(inoBefore);
        expect(fs.readFileSync(path.join(globalExtDir, 'OldExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"Old"}');
        expect(fs.readFileSync(path.join(globalExtDir, 'SharedExt', 'index.js'), 'utf8')).toBe('original-shared');
        expect(fs.existsSync(path.join(globalExtDir, 'clash'))).toBe(false);
        expect(fs.readdirSync(globalExtDir).sort()).toEqual(['OldExt', 'SharedExt']);
    });

    test('REGRESSION: mid-snapshot failure inside a bind mount restores moved entries without deleting unmoved ones', async () => {
        const { dir: tempRoot } = makeTempRoot();
        const globalExtDir = path.join(tempRoot, 'third-party');
        for (const name of ['ExtA', 'ExtB', 'ExtC']) {
            fs.mkdirSync(path.join(globalExtDir, name), { recursive: true });
            fs.writeFileSync(path.join(globalExtDir, name, 'index.js'), `content-${name}`);
        }
        setGlobalExtensionsDirectory(globalExtDir);

        const resolvedGlobalExtDir = path.resolve(globalExtDir);
        const realRename = fsPromises.rename.bind(fsPromises);
        const movedBeforeFailure = [];
        let blockedEntryName = null;
        jest.spyOn(fsPromises, 'rename').mockImplementation(async (src, dest) => {
            const resolvedSrc = path.resolve(String(src));
            if (resolvedSrc === resolvedGlobalExtDir) {
                throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${src}' -> '${dest}'`), { code: 'EBUSY' });
            }
            if (path.dirname(resolvedSrc) === resolvedGlobalExtDir && !blockedEntryName) {
                if (movedBeforeFailure.length === 1) {
                    blockedEntryName = path.basename(resolvedSrc);
                    throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${src}' -> '${dest}'`), { code: 'EBUSY' });
                }
                movedBeforeFailure.push(path.basename(resolvedSrc));
            }
            return realRename(src, dest);
        });

        const zipPath = path.join(harness.dataRoot, 'global-nested-busy.zip');
        await writeZip(zipPath, {
            'public/scripts/extensions/third-party/NewExt/index.js': 'new-ext',
        });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: GLOBAL_EXT_ONLY });

        expect(res.status).toBe(500);
        expect(movedBeforeFailure).toHaveLength(1);
        expect(blockedEntryName).toBeTruthy();
        expect(res.body.error).toContain('Failed to snapshot existing data before overwrite');
        expect(res.body.error).toContain(blockedEntryName);
        expect(fs.readdirSync(globalExtDir).sort()).toEqual(['ExtA', 'ExtB', 'ExtC']);
        for (const name of ['ExtA', 'ExtB', 'ExtC']) {
            expect(fs.readFileSync(path.join(globalExtDir, name, 'index.js'), 'utf8')).toBe(`content-${name}`);
        }
    });

    test('REGRESSION: overwrite restore works and rolls back when parent directory is read-only (real EACCES)', async () => {
        if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
            return;
        }

        const tempEntry = makeTempRoot();
        const readonlyParent = path.join(tempEntry.dir, 'extensions');
        const globalExtDir = path.join(readonlyParent, 'third-party');
        fs.mkdirSync(path.join(globalExtDir, 'OldExt'), { recursive: true });
        fs.writeFileSync(path.join(globalExtDir, 'OldExt', 'manifest.json'), '{"display_name":"Old"}');
        fs.chmodSync(readonlyParent, 0o555);
        tempEntry.chmodRestore = readonlyParent;
        setGlobalExtensionsDirectory(globalExtDir);

        const inoBefore = fs.statSync(globalExtDir).ino;

        // 1. Overwrite restore succeeds without writing into the read-only parent.
        const okZipPath = path.join(harness.dataRoot, 'ro-parent-ok.zip');
        await writeZip(okZipPath, {
            'public/scripts/extensions/third-party/FreshExt/manifest.json': '{"display_name":"Fresh"}',
        });
        const okUploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(okZipPath), { handle: harness.handle });
        const okRes = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId: okUploadId, handle: harness.handle, mode: 'overwrite', selection: GLOBAL_EXT_ONLY });

        expect(okRes.status).toBe(200);
        expect(fs.statSync(globalExtDir).ino).toBe(inoBefore);
        expect(fs.readdirSync(globalExtDir)).toEqual(['FreshExt']);

        // 2. Empty directory rollback on extraction failure clears newly written entries and keeps dir intact.
        fs.rmSync(path.join(globalExtDir, 'FreshExt'), { recursive: true, force: true });
        expect(fs.readdirSync(globalExtDir)).toEqual([]);

        const failZipPath = path.join(harness.dataRoot, 'ro-parent-empty-fail.zip');
        await writeZip(failZipPath, {
            'public/scripts/extensions/third-party/PartialExt/index.js': 'partial',
            'public/scripts/extensions/third-party/clash': 'file',
            'public/scripts/extensions/third-party/clash/sub.txt': 'boom',
        });
        const failUploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(failZipPath), { handle: harness.handle });
        const failRes = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId: failUploadId, handle: harness.handle, mode: 'overwrite', selection: GLOBAL_EXT_ONLY });

        expect(failRes.status).toBe(500);
        expect(fs.statSync(globalExtDir).ino).toBe(inoBefore);
        expect(fs.readdirSync(globalExtDir)).toEqual([]);
    });

    test('REGRESSION: overwrite restore preserves a symlinked target directory', async () => {
        if (process.platform === 'win32') {
            return;
        }

        const { dir: tempRoot } = makeTempRoot();
        const realTarget = path.join(tempRoot, 'mounted-volume-extensions');
        const linkPath = path.join(tempRoot, 'third-party');
        fs.mkdirSync(path.join(realTarget, 'OldExt'), { recursive: true });
        fs.writeFileSync(path.join(realTarget, 'OldExt', 'manifest.json'), '{"display_name":"Old"}');
        fs.symlinkSync(realTarget, linkPath, 'dir');
        setGlobalExtensionsDirectory(linkPath);

        const zipPath = path.join(harness.dataRoot, 'symlink-overwrite.zip');
        await writeZip(zipPath, {
            'public/scripts/extensions/third-party/LinkExt/manifest.json': '{"display_name":"LinkExt"}',
        });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'overwrite', selection: GLOBAL_EXT_ONLY });

        expect(res.status).toBe(200);
        expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
        expect(fs.realpathSync(linkPath)).toBe(fs.realpathSync(realTarget));
        expect(fs.existsSync(path.join(realTarget, 'OldExt'))).toBe(false);
        expect(fs.readFileSync(path.join(realTarget, 'LinkExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"LinkExt"}');
    });

    test('overwrite restore with globalExtensions selected preserves host globalExtensions when archive has no global extension entries', async () => {
        const { dir: tempRoot } = makeTempRoot();
        const globalExtDir = path.join(tempRoot, 'third-party');
        fs.mkdirSync(path.join(globalExtDir, 'KeepExt'), { recursive: true });
        fs.writeFileSync(path.join(globalExtDir, '.gitkeep'), '');
        fs.writeFileSync(path.join(globalExtDir, 'KeepExt', 'manifest.json'), '{"display_name":"Keep"}');
        setGlobalExtensionsDirectory(globalExtDir);

        const zipPath = path.join(harness.dataRoot, 'no-global-ext-overwrite.zip');
        await writeZip(zipPath, {
            'settings.json': JSON.stringify({ theme: 'restored-theme' }),
        });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({
                uploadId,
                handle: harness.handle,
                mode: 'overwrite',
                selection: { ...GLOBAL_EXT_ONLY, settings: true },
            });

        expect(res.status).toBe(200);
        expect(fs.existsSync(path.join(globalExtDir, '.gitkeep'))).toBe(true);
        expect(fs.readFileSync(path.join(globalExtDir, 'KeepExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"Keep"}');
    });

    test('backup archive creation skips staging/snapshot directories inside extensions and user dirs', async () => {
        fs.mkdirSync(path.join(harness.dirs.extensions, 'GoodExt'), { recursive: true });
        fs.writeFileSync(path.join(harness.dirs.extensions, 'GoodExt', 'manifest.json'), '{"display_name":"Good"}');
        fs.mkdirSync(path.join(harness.dirs.extensions, `${STAGING_PREFIX}replaced-restore-snapshot-123`, 'StaleExt'), { recursive: true });
        fs.writeFileSync(path.join(harness.dirs.extensions, `${STAGING_PREFIX}replaced-restore-snapshot-123`, 'StaleExt', 'manifest.json'), '{"display_name":"Stale"}');
        fs.mkdirSync(path.join(harness.dirs.worlds, `${STAGING_PREFIX}replaced-restore-snapshot-123`), { recursive: true });
        fs.writeFileSync(path.join(harness.dirs.worlds, `${STAGING_PREFIX}replaced-restore-snapshot-123`, 'stale.json'), '{}');
        fs.writeFileSync(path.join(harness.dirs.worlds, 'good.json'), '{}');

        const res = await request(harness.server)
            .post('/api/users/backup')
            .buffer(true)
            .parse((response, callback) => {
                const chunks = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('end', () => callback(null, Buffer.concat(chunks)));
            })
            .send({
                handle: harness.handle,
                selection: {
                    ...GLOBAL_EXT_ONLY,
                    globalExtensions: false,
                    extensions: true,
                    lorebooks: true,
                },
            });

        expect(res.status).toBe(200);
        const entries = await listZipEntriesFromBuffer(res.body);
        expect(entries).toContain('extensions/GoodExt/manifest.json');
        expect(entries).toContain('worlds/good.json');
        expect(entries.some(name => name.includes(STAGING_PREFIX))).toBe(false);
    });
});
