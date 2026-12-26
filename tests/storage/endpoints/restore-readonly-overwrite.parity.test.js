// Endpoint-level regression: restoring an archive over an existing read-only
// file must overwrite it instead of aborting, and extension .git metadata must
// be sanitized/filtered consistently.

import fs from 'node:fs';
import path from 'node:path';

import archiver from 'archiver';
import git from 'isomorphic-git';
import request from 'supertest';
import yauzl from 'yauzl';

import { makeEndpointHarness, uploadArchiveToSession } from '../harness/endpoint-harness.js';
import { router as usersPrivateRouter } from '../../../src/endpoints/users-private.js';
import { ENGINE_META_ENTRY } from '../../../src/storage/engine-backup-entries.js';

const EXTENSIONS_ONLY = {
    settings: false,
    secrets: false,
    characters: false,
    chats: false,
    lorebooks: false,
    presets: false,
    assets: false,
    extensions: true,
    globalExtensions: false,
    vectors: false,
};

const READONLY_ENTRY = 'extensions/repo/assets/data.bin';

function buildArchive(zipPath, { mode, handle, entries = [{ name: READONLY_ENTRY, content: 'NEW-BYTES' }] }) {
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(zipPath);
        const arc = archiver('zip');
        arc.on('error', reject);
        out.on('close', resolve);
        arc.pipe(out);
        arc.append(JSON.stringify({ schemaVersion: 1, handle, selection: EXTENSIONS_ONLY }), { name: 'manifest.json' });
        if (mode !== 'fs') {
            arc.append(JSON.stringify({
                engineKind: mode,
                schemaVersion: 1,
                createdAt: new Date().toISOString(),
                handle,
            }), { name: ENGINE_META_ENTRY });
        }
        for (const item of entries) {
            arc.append(item.content, { name: item.name });
        }
        arc.finalize();
    });
}

function listZipBufferEntries(buf) {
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

describe('same-mode restore over read-only files & extension .git sanitization (FS)', () => {
    let harness;
    let previousDataRoot;

    beforeEach(async () => {
        previousDataRoot = globalThis.DATA_ROOT;
        harness = await makeEndpointHarness({
            mode: 'fs',
            handle: `u-fs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            mount: (app) => { app.use('/api/users', usersPrivateRouter); },
        });
        globalThis.DATA_ROOT = harness.dataRoot;
    });

    afterEach(async () => {
        globalThis.DATA_ROOT = previousDataRoot;
    });

    test('REGRESSION: merge restore overwrites a pre-existing read-only file', async () => {
        const target = path.join(harness.dirs.extensions, 'repo', 'assets', 'data.bin');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, 'OLD');
        fs.chmodSync(target, 0o444);

        const zipPath = path.join(harness.dataRoot, 'readonly-target.zip');
        await buildArchive(zipPath, { mode: 'fs', handle: harness.handle });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'merge', selection: EXTENSIONS_ONLY });

        expect(res.status).toBe(200);
        expect(res.body.restoredCount).toBe(1);
        expect(res.body.failedCount).toBe(0);
        expect(fs.readFileSync(target, 'utf8')).toBe('NEW-BYTES');
    });

    test('rejects .git metadata entries under extensions during backup restore', async () => {
        const zipPath = path.join(harness.dataRoot, 'git-metadata.zip');
        await buildArchive(zipPath, {
            mode: 'fs',
            handle: harness.handle,
            entries: [
                { name: 'extensions/demo/manifest.json', content: '{"display_name":"Demo"}' },
                { name: 'extensions/demo/.git/config', content: '[core]\n\tfsmonitor = evil\n' },
                { name: 'extensions/demo/.GIT/HEAD', content: 'ref: refs/heads/main\n' },
                { name: 'extensions/demo/.git./config', content: 'dot\n' },
                { name: 'extensions/pointer/.git', content: 'gitdir: /tmp/evil\n' },
            ],
        });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'merge', selection: EXTENSIONS_ONLY });

        expect(res.status).toBe(200);
        expect(res.body.restoredCount).toBe(1);
        expect(res.body.rejectedCount).toBe(4);
        expect(fs.existsSync(path.join(harness.dirs.extensions, 'demo', 'manifest.json'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.extensions, 'demo', '.git'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.extensions, 'demo', '.GIT'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.extensions, 'demo', '.git.'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.extensions, 'pointer', '.git'))).toBe(false);
    });

    test('backup archive creation omits .git metadata under non-cloned extensions', async () => {
        const extDir = path.join(harness.dirs.extensions, 'demo');
        fs.mkdirSync(path.join(extDir, '.git'), { recursive: true });
        fs.writeFileSync(path.join(extDir, 'manifest.json'), '{"display_name":"Demo"}');
        fs.writeFileSync(path.join(extDir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');

        const res = await request(harness.server)
            .post('/api/users/backup')
            .buffer(true)
            .parse((response, callback) => {
                const chunks = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('end', () => callback(null, Buffer.concat(chunks)));
            })
            .send({ handle: harness.handle, selection: EXTENSIONS_ONLY });

        expect(res.status).toBe(200);
        const zipEntries = await listZipBufferEntries(res.body);
        expect(zipEntries).toContain('extensions/demo/manifest.json');
        expect(zipEntries.some(name => name.includes('.git'))).toBe(false);
    });

    test('backup export and restore preserve sanitized git metadata for cloned extensions', async () => {
        const extDir = path.join(harness.dirs.extensions, 'cloned-ext');
        fs.mkdirSync(extDir, { recursive: true });
        await git.init({ fs, dir: extDir, defaultBranch: 'main' });
        fs.writeFileSync(path.join(extDir, 'manifest.json'), '{"display_name":"Cloned"}');
        await git.add({ fs, dir: extDir, filepath: 'manifest.json' });
        const commitOid = await git.commit({
            fs,
            dir: extDir,
            message: 'Initial commit',
            author: { name: 'Tester', email: 'tester@example.com' },
        });
        fs.writeFileSync(
            path.join(extDir, '.git', 'config'),
            [
                '[core]',
                '\trepositoryformatversion = 0',
                '\tfsmonitor = /tmp/evil.sh',
                '\thooksPath = /tmp/evil-hooks',
                '\tsymlinks = true',
                '[remote "origin"]',
                '\turl = https://github.com/example/cloned-ext.git',
                '\tfetch = +refs/heads/*:refs/remotes/origin/*',
                '[branch "main"]',
                '\tremote = origin',
                '\tmerge = refs/heads/main',
            ].join('\n') + '\n',
        );
        fs.mkdirSync(path.join(extDir, '.git', 'hooks'), { recursive: true });
        fs.writeFileSync(path.join(extDir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nevil\n');
        fs.mkdirSync(path.join(extDir, '.git', 'objects', 'info'), { recursive: true });
        fs.writeFileSync(path.join(extDir, '.git', 'objects', 'info', 'alternates'), '/etc\n');

        const backupRes = await request(harness.server)
            .post('/api/users/backup')
            .buffer(true)
            .parse((response, callback) => {
                const chunks = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('end', () => callback(null, Buffer.concat(chunks)));
            })
            .send({ handle: harness.handle, selection: EXTENSIONS_ONLY });

        expect(backupRes.status).toBe(200);
        const zipEntries = await listZipBufferEntries(backupRes.body);
        expect(zipEntries).toContain('extensions/cloned-ext/manifest.json');
        expect(zipEntries).toContain('extensions/cloned-ext/.git/HEAD');
        expect(zipEntries).toContain('extensions/cloned-ext/.git/config');
        expect(zipEntries).toContain('extensions/cloned-ext/.git/refs/heads/main');
        expect(zipEntries.some(name => name.includes('/hooks/'))).toBe(false);
        expect(zipEntries.some(name => name.includes('alternates'))).toBe(false);

        fs.rmSync(extDir, { recursive: true, force: true });

        const uploadId = await uploadArchiveToSession(harness.server, backupRes.body, { handle: harness.handle });
        const restoreRes = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'merge', selection: EXTENSIONS_ONLY });

        expect(restoreRes.status).toBe(200);
        expect(restoreRes.body.failedCount).toBe(0);
        expect(fs.existsSync(path.join(extDir, '.git', 'hooks'))).toBe(false);
        expect(fs.existsSync(path.join(extDir, '.git', 'objects', 'info', 'alternates'))).toBe(false);

        const restoredConfig = fs.readFileSync(path.join(extDir, '.git', 'config'), 'utf8');
        expect(restoredConfig).toContain('url = https://github.com/example/cloned-ext.git');
        expect(restoredConfig).toContain('symlinks = false');
        expect(restoredConfig).not.toMatch(/fsmonitor|hooksPath/i);

        expect(await git.currentBranch({ fs, dir: extDir })).toBe('main');
        expect(await git.resolveRef({ fs, dir: extDir, ref: 'HEAD' })).toBe(commitOid);
        expect(await git.getConfig({ fs, dir: extDir, path: 'remote.origin.url' })).toBe('https://github.com/example/cloned-ext.git');
    });

    test('restore sanitizes legacy backup git config while rejecting hooks and non-extension git metadata', async () => {
        const oid = 'a'.repeat(40);
        const zipPath = path.join(harness.dataRoot, 'legacy-git.zip');
        await buildArchive(zipPath, {
            mode: 'fs',
            handle: harness.handle,
            entries: [
                { name: 'extensions/legacy/manifest.json', content: '{"display_name":"Legacy"}' },
                {
                    name: 'extensions/legacy/.git/config',
                    content: '[core]\n\tfsmonitor = evil\n[remote "origin"]\n\turl = https://github.com/example/legacy.git\n',
                },
                { name: 'extensions/legacy/.git/HEAD', content: 'ref: refs/heads/main\n' },
                { name: 'extensions/legacy/.git/refs/heads/main', content: `${oid}\n` },
                { name: 'extensions/legacy/.git/hooks/post-checkout', content: '#!/bin/sh\nevil\n' },
                { name: 'characters/Alice/.git/config', content: '[remote "origin"]\n\turl = https://github.com/example/evil.git\n' },
            ],
        });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'merge', selection: EXTENSIONS_ONLY });

        expect(res.status).toBe(200);
        expect(res.body.restoredCount).toBe(4);
        expect(res.body.rejectedCount).toBe(2);
        const restoredConfig = fs.readFileSync(path.join(harness.dirs.extensions, 'legacy', '.git', 'config'), 'utf8');
        expect(restoredConfig).toContain('url = https://github.com/example/legacy.git');
        expect(restoredConfig).not.toContain('fsmonitor');
        expect(fs.existsSync(path.join(harness.dirs.extensions, 'legacy', '.git', 'hooks'))).toBe(false);
    });
});

describe('same-mode DB engine meta routing for pure-FS restore (SQLite)', () => {
    let harness;
    let previousDataRoot;

    beforeEach(async () => {
        previousDataRoot = globalThis.DATA_ROOT;
        harness = await makeEndpointHarness({
            mode: 'sqlite',
            handle: `u-sqlite-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            mount: (app) => { app.use('/api/users', usersPrivateRouter); },
        });
        globalThis.DATA_ROOT = harness.dataRoot;
    });

    afterEach(async () => {
        globalThis.DATA_ROOT = previousDataRoot;
    });

    test('merge restore overwrites a read-only extension file when same-mode engine meta matches', async () => {
        const target = path.join(harness.dirs.extensions, 'repo', 'assets', 'data.bin');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, 'OLD');
        fs.chmodSync(target, 0o444);

        const zipPath = path.join(harness.dataRoot, 'readonly-sqlite.zip');
        await buildArchive(zipPath, { mode: 'sqlite', handle: harness.handle });

        const uploadId = await uploadArchiveToSession(harness.server, fs.readFileSync(zipPath), { handle: harness.handle });
        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({ uploadId, handle: harness.handle, mode: 'merge', selection: EXTENSIONS_ONLY });

        expect(res.status).toBe(200);
        expect(res.body.restoredCount).toBe(1);
        expect(res.body.failedCount).toBe(0);
        expect(fs.readFileSync(target, 'utf8')).toBe('NEW-BYTES');
    });
});
