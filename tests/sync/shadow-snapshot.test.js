import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { getShadowPaths, ensureShadowRepo, snapshotLiveToShadow } from '../../src/sync/shadow.js';
import { atomicFs } from '../../src/sync/pipeline/atomic-fs.js';
import { readCommitFiles, blobOidOf } from '../../src/sync/pipeline/git-tree.js';
import { commitFiles, commitTree, writeBlob, writeRawTree } from './_lib/commits.js';
import { makeUserDirs } from './_lib/user-dirs.js';

function fakeDirsAt(root) {
    return {
        root,
        characters: path.join(root, 'characters'),
        chats: path.join(root, 'chats'),
        groups: path.join(root, 'groups'),
        groupChats: path.join(root, 'group chats'),
        worlds: path.join(root, 'worlds'),
        cardApps: path.join(root, 'card-apps'),
    };
}

describe('snapshotLiveToShadow', () => {
    let userRoot, liveRoot;

    beforeEach(() => {
        userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-snap-shadow-'));
        liveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-snap-live-'));
        for (const sub of ['characters', 'chats', 'worlds', 'groups', 'group chats']) {
            fs.mkdirSync(path.join(liveRoot, sub), { recursive: true });
        }
    });
    afterEach(() => {
        fs.rmSync(userRoot, { recursive: true, force: true });
        fs.rmSync(liveRoot, { recursive: true, force: true });
    });

    test('copies enabled categories into the workdir and produces a commit', async () => {
        fs.writeFileSync(path.join(liveRoot, 'characters', 'char_001.png'), Buffer.from('\x89PNGfake'));
        fs.mkdirSync(path.join(liveRoot, 'chats', 'char_001'), { recursive: true });
        fs.writeFileSync(path.join(liveRoot, 'chats', 'char_001', 'chat_0.jsonl'), '{"name":"u","mes":"hi"}');

        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        const result = await snapshotLiveToShadow({
            userRoot,
            peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters', 'chats'],
        });

        expect(result.committed).toBe(true);
        expect(fs.existsSync(path.join(paths.workdir, 'characters/char_001.png'))).toBe(true);
        expect(fs.existsSync(path.join(paths.workdir, 'chats/char_001/chat_0.jsonl'))).toBe(true);

        const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
        const files = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
        expect(files.sort()).toEqual(['characters/char_001.png', 'chats/char_001/chat_0.jsonl']);
    });

    test('omits files in non-enabled categories', async () => {
        fs.writeFileSync(path.join(liveRoot, 'characters', 'char.png'), 'x');
        fs.writeFileSync(path.join(liveRoot, 'worlds', 'lore.json'), '{}');

        await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters'],
        });

        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        expect(fs.existsSync(path.join(paths.workdir, 'characters/char.png'))).toBe(true);
        expect(fs.existsSync(path.join(paths.workdir, 'worlds/lore.json'))).toBe(false);
    });

    test('unions additional sources into the same commit (SQL-mode disk-backed categories)', async () => {
        // Simulate the SQL-engine split: the materialized SQL-backed subset
        // lives in a staging tree passed as the main source, while
        // disk-backed categories (characters) live under the real user root
        // and arrive via `additionalSources`.
        const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-snap-staging-'));
        try {
            fs.mkdirSync(path.join(stagingRoot, 'worlds'), { recursive: true });
            fs.writeFileSync(path.join(stagingRoot, 'worlds', 'lore.json'), '{"name":"Lore"}');
            fs.writeFileSync(path.join(liveRoot, 'characters', 'char.png'), 'PNG');

            const result = await snapshotLiveToShadow({
                userRoot, peerId: 'p',
                directories: fakeDirsAt(stagingRoot),
                enabledCategoryIds: ['worlds'],
                liveRoot: stagingRoot,
                additionalSources: [{
                    directories: fakeDirsAt(liveRoot),
                    liveRoot,
                    enabledCategoryIds: ['characters'],
                }],
            });

            expect(result.committed).toBe(true);
            const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
            const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
            const files = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
            expect(files.sort()).toEqual(['characters/char.png', 'worlds/lore.json']);
        } finally {
            fs.rmSync(stagingRoot, { recursive: true, force: true });
        }
    });

    test('additional-source files are pruned when they disappear from live', async () => {
        const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-snap-staging-'));
        try {
            fs.mkdirSync(path.join(stagingRoot, 'worlds'), { recursive: true });
            fs.writeFileSync(path.join(stagingRoot, 'worlds', 'lore.json'), '{}');
            fs.writeFileSync(path.join(liveRoot, 'characters', 'char.png'), 'PNG');

            const makeArgs = () => ({
                userRoot, peerId: 'p',
                directories: fakeDirsAt(stagingRoot),
                enabledCategoryIds: ['worlds'],
                liveRoot: stagingRoot,
                additionalSources: [{
                    directories: fakeDirsAt(liveRoot),
                    liveRoot,
                    enabledCategoryIds: ['characters'],
                }],
            });

            await snapshotLiveToShadow(makeArgs());
            fs.unlinkSync(path.join(liveRoot, 'characters', 'char.png'));
            const second = await snapshotLiveToShadow(makeArgs());

            expect(second.committed).toBe(true);
            const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
            expect(fs.existsSync(path.join(paths.workdir, 'characters/char.png'))).toBe(false);
            expect(fs.existsSync(path.join(paths.workdir, 'worlds/lore.json'))).toBe(true);
        } finally {
            fs.rmSync(stagingRoot, { recursive: true, force: true });
        }
    });

    test('deletes shadow files that disappeared from live', async () => {
        fs.writeFileSync(path.join(liveRoot, 'characters', 'will_delete.png'), 'a');
        await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters'],
        });

        fs.unlinkSync(path.join(liveRoot, 'characters', 'will_delete.png'));
        const second = await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters'],
        });

        expect(second.committed).toBe(true);
        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        expect(fs.existsSync(path.join(paths.workdir, 'characters/will_delete.png'))).toBe(false);
    });

    test('returns committed:false when nothing changed (idempotent snapshot)', async () => {
        fs.writeFileSync(path.join(liveRoot, 'characters', 'char.png'), 'static');
        await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters'],
        });
        const second = await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters'],
        });
        expect(second.committed).toBe(false);
    });

    test('survives unicode filenames and deeply nested chats', async () => {
        const charDir = path.join(liveRoot, 'chats', '双子');
        fs.mkdirSync(charDir, { recursive: true });
        fs.writeFileSync(path.join(charDir, '对话_1.jsonl'), '{}');

        const result = await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['chats'],
        });
        expect(result.committed).toBe(true);

        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
        const files = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
        expect(files).toContain('chats/双子/对话_1.jsonl');
    });

    test('ignores nested .git directories in card-apps (spec §6.4)', async () => {
        // card-apps has its own git repos per character; snapshot must not recurse into them.
        fs.mkdirSync(path.join(liveRoot, 'card-apps', 'demo', '.git'), { recursive: true });
        fs.writeFileSync(path.join(liveRoot, 'card-apps', 'demo', '.git', 'HEAD'), 'ref: refs/heads/main');
        fs.writeFileSync(path.join(liveRoot, 'card-apps', 'demo', 'index.js'), '// app');

        await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['card-apps'],
        });

        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        expect(fs.existsSync(path.join(paths.workdir, 'card-apps/demo/index.js'))).toBe(true);
        expect(fs.existsSync(path.join(paths.workdir, 'card-apps/demo/.git'))).toBe(false);
    });

    test('handles file-kind category paths (settings.json at root)', async () => {
        // The 'settings' category resolves a file-kind SyncPath (rootFile('settings.json'))
        // rather than a directory-kind one — exercised here so the file branch of
        // snapshotLiveToShadow's category loop is covered end-to-end.
        fs.writeFileSync(path.join(liveRoot, 'settings.json'), '{"theme":"dark"}');

        const result = await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['settings'],
        });
        expect(result.committed).toBe(true);

        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        expect(fs.existsSync(path.join(paths.workdir, 'settings.json'))).toBe(true);
        expect(fs.readFileSync(path.join(paths.workdir, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}');

        const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
        const files = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
        expect(files).toContain('settings.json');
    });

    test('default liveRoot equals directories.root (signature default preserves fs-mode behavior)', async () => {
        // Locks the new signature's default: omitting liveRoot must walk and
        // produce the same desired-set as before its introduction. Sanity-pin
        // for callers (sync.js endpoint, orchestrator runPullBody) that omit
        // the parameter and rely on the default.
        fs.writeFileSync(path.join(liveRoot, 'characters', 'a.png'), 'A');
        fs.mkdirSync(path.join(liveRoot, 'chats', 'c1'), { recursive: true });
        fs.writeFileSync(path.join(liveRoot, 'chats', 'c1', 'log.jsonl'), '{}');

        const result = await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters', 'chats'],
            // liveRoot intentionally omitted
        });

        expect(result.committed).toBe(true);
        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
        const files = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
        expect(files.sort()).toEqual(['characters/a.png', 'chats/c1/log.jsonl']);
    });

    test('liveRoot can be set to an arbitrary directory (rel-path basis follows liveRoot)', async () => {
        // Prove rel-path computation pivots on liveRoot, not directories.root.
        // staging/ contains the files at the same relative layout the
        // categories resolve to; directories.root points to an unrelated tree
        // with different contents at those same paths. Pointing the resolvers
        // at staging while keeping directories.root unrelated would normally
        // produce wrong-rooted rel paths (../staging/...) and corrupt the
        // workdir layout — passing liveRoot: staging is what makes the walker
        // anchor rel paths at staging so they land cleanly under workdir.
        const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-snap-staging-'));
        try {
            for (const sub of ['characters', 'chats', 'worlds', 'groups', 'group chats']) {
                fs.mkdirSync(path.join(staging, sub), { recursive: true });
            }
            // Distinct file contents in each tree so we can detect which one
            // the walker actually copied.
            fs.writeFileSync(path.join(liveRoot, 'characters', 'shared.png'), 'live-bytes');
            fs.writeFileSync(path.join(staging, 'characters', 'shared.png'), 'staging-bytes');
            fs.writeFileSync(path.join(staging, 'characters', 'only-in-staging.png'), 'only');

            // directories.root → liveRoot (unrelated tree), but resolvers
            // (characters/chats/…) point at staging so the walker reads from
            // staging. liveRoot: staging anchors rel paths at staging too.
            const dirs = fakeDirsAt(staging);
            dirs.root = liveRoot;

            await snapshotLiveToShadow({
                userRoot, peerId: 'p',
                directories: dirs,
                enabledCategoryIds: ['characters'],
                liveRoot: staging,
            });

            const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
            // Workdir entries must come from staging, not the unrelated live tree.
            expect(fs.readFileSync(path.join(paths.workdir, 'characters/shared.png'), 'utf8')).toBe('staging-bytes');
            expect(fs.existsSync(path.join(paths.workdir, 'characters/only-in-staging.png'))).toBe(true);
            const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
            const tracked = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
            expect(tracked.sort()).toEqual(['characters/only-in-staging.png', 'characters/shared.png']);
        } finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    });

    test('liveRoot === workdir is a no-op copy for already-staged files (SQL-mode flow)', async () => {
        // SQL-mode flow: the materializer writes user data INTO the shadow
        // workdir, then snapshotLiveToShadow is called with liveRoot=workdir.
        // For files already at <workdir>/<rel>, src and dst are the same
        // path and the same-path guard in syncWorkdirToDesired must skip the
        // copyFile — observable by inode/mtime stability across the call.
        // The git commit step still runs as normal so the index/HEAD advance.
        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        // Pre-place files directly inside the workdir at the layout a
        // SQL-mode materialize step would produce.
        fs.mkdirSync(path.join(paths.workdir, 'characters'), { recursive: true });
        fs.writeFileSync(path.join(paths.workdir, 'characters', 'char_a.png'), 'pre-staged');
        fs.mkdirSync(path.join(paths.workdir, 'chats', 'char_a'), { recursive: true });
        fs.writeFileSync(path.join(paths.workdir, 'chats', 'char_a', 'log.jsonl'), '{}');

        const beforeStat = fs.statSync(path.join(paths.workdir, 'characters', 'char_a.png'));

        const dirs = fakeDirsAt(paths.workdir);
        const result = await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: dirs,
            enabledCategoryIds: ['characters', 'chats'],
            liveRoot: paths.workdir,
        });

        // Inode preserved → no copy happened. (On platforms where copyFile
        // preserves inode, this is still a fair signal because mtime/birth
        // would still change; copyFile generally overwrites the destination.)
        const afterStat = fs.statSync(path.join(paths.workdir, 'characters', 'char_a.png'));
        expect(afterStat.ino).toBe(beforeStat.ino);
        expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
        expect(afterStat.size).toBe(beforeStat.size);
        expect(fs.readFileSync(path.join(paths.workdir, 'characters', 'char_a.png'), 'utf8')).toBe('pre-staged');

        // Commit step still produces a real commit (first commit on this shadow).
        expect(result.committed).toBe(true);
        expect(typeof result.oid).toBe('string');
        const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
        const tracked = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
        expect(tracked.sort()).toEqual(['characters/char_a.png', 'chats/char_a/log.jsonl']);
    });

    test('unknown category ids in enabledCategoryIds are silently ignored', async () => {
        // The `database` category is gone — but the snapshot
        // walker has always filtered enabled ids against SYNC_CATEGORIES,
        // so unknown ids just drop out of the iteration. This pins that
        // contract: passing a stale id alongside a real one still produces
        // a clean snapshot of the real one, with no commit-time crash and
        // no surprise tracked entries for the stale id's would-be paths.
        fs.writeFileSync(path.join(liveRoot, 'characters', 'char.png'), 'x');
        // Place a file at the path the now-removed `database` category used
        // to resolve to. It must NOT be picked up — categories aren't
        // implicitly inferred from filenames.
        fs.writeFileSync(path.join(liveRoot, 'luker-storage.sqlite'), 'live-db-bytes');

        const result = await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters', 'database', 'does-not-exist'],
        });

        expect(result.committed).toBe(true);
        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
        const tracked = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
        expect(tracked).toEqual(['characters/char.png']);
        expect(fs.existsSync(path.join(paths.workdir, 'luker-storage.sqlite'))).toBe(false);
    });

    test.each(['directory', 'intermediate', 'file'])('refuses a linked %s category root before snapshot publication', async kind => {
        fs.writeFileSync(path.join(liveRoot, 'characters/safe.png'), 'SAFE');
        const args = { userRoot, peerId: 'p', directories: fakeDirsAt(liveRoot), enabledCategoryIds: ['characters'] };
        const before = await snapshotLiveToShadow(args);
        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-snapshot-outside-'));
        try {
            fs.writeFileSync(path.join(outside, 'private.png'), 'PRIVATE_OUTSIDE_BYTES');
            if (kind === 'file') {
                fs.symlinkSync(path.join(outside, 'private.png'), path.join(liveRoot, 'settings.json'));
                args.enabledCategoryIds = ['settings'];
            } else if (kind === 'intermediate') {
                fs.mkdirSync(path.join(outside, 'characters'));
                fs.writeFileSync(path.join(outside, 'characters/private.png'), 'PRIVATE_NESTED_BYTES');
                fs.symlinkSync(outside, path.join(liveRoot, 'linked'));
                args.directories.characters = path.join(liveRoot, 'linked/characters');
            } else {
                fs.unlinkSync(path.join(liveRoot, 'characters/safe.png'));
                fs.rmdirSync(path.join(liveRoot, 'characters'));
                fs.symlinkSync(outside, path.join(liveRoot, 'characters'));
            }
            const entries = fs.readdirSync(outside, { recursive: true }).sort();
            await expect(snapshotLiveToShadow(args)).rejects.toMatchObject({ code: 'SYNC_UNSAFE_LIVE_PATH' });
            expect(await git.resolveRef({ fs, gitdir: paths.gitDir, ref: 'HEAD' })).toBe(before.oid);
            expect(await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: before.oid })).toEqual(['characters/safe.png']);
            expect(fs.readdirSync(outside, { recursive: true }).sort()).toEqual(entries);
            expect(fs.readFileSync(path.join(outside, 'private.png'), 'utf8')).toBe('PRIVATE_OUTSIDE_BYTES');
            const contents = Object.fromEntries(entries.filter(entry => fs.statSync(path.join(outside, entry)).isFile()).map(entry => [entry, fs.readFileSync(path.join(outside, entry), 'utf8')]));
            expect(contents).toEqual(kind === 'intermediate'
                ? { 'private.png': 'PRIVATE_OUTSIDE_BYTES', 'characters/private.png': 'PRIVATE_NESTED_BYTES' }
                : { 'private.png': 'PRIVATE_OUTSIDE_BYTES' });
        } finally { fs.rmSync(outside, { recursive: true }); }
    });

    test('skips symlinks in the live tree', async () => {
        // Symlinks are not part of supported user data. The walker
        // warns and skips them; both the staged index AND the workdir must be
        // free of any symlink to avoid index↔workdir drift on later snapshots.
        fs.writeFileSync(path.join(liveRoot, 'characters', 'real.png'), 'realbytes');

        let symlinkCreated = false;
        try {
            fs.symlinkSync(
                path.join(liveRoot, 'characters', 'real.png'),
                path.join(liveRoot, 'characters', 'alias.png'),
            );
            symlinkCreated = true;
        } catch (err) {
            // Windows without developer mode (and a few hardened sandboxes) reject
            // symlink creation with EPERM/EACCES — the rest of the assertion
            // would be vacuous there, so degrade gracefully.
            if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
                expect(true).toBe(true);
                return;
            }
            throw err;
        }
        expect(symlinkCreated).toBe(true);

        const result = await snapshotLiveToShadow({
            userRoot, peerId: 'p',
            directories: fakeDirsAt(liveRoot),
            enabledCategoryIds: ['characters'],
        });
        expect(result.committed).toBe(true);

        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        // Workdir must contain the real file but not the alias (lstat-aware).
        expect(fs.existsSync(path.join(paths.workdir, 'characters/real.png'))).toBe(true);
        const workdirAliasLstat = (() => {
            try { return fs.lstatSync(path.join(paths.workdir, 'characters/alias.png')); }
            catch { return null; }
        })();
        expect(workdirAliasLstat).toBeNull();

        // Committed tree must not list the alias as a tracked entry.
        const headOid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
        const files = await git.listFiles({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: headOid });
        expect(files).toEqual(['characters/real.png']);
    });
});

describe('shadow repo paths and init', () => {
    let userRoot;

    beforeEach(() => { userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-shadow-')); });
    afterEach(() => { fs.rmSync(userRoot, { recursive: true, force: true }); });

    test('getShadowPaths derives peer-scoped paths and rejects traversal peerIds', () => {
        const p = getShadowPaths({ userRoot, peerId: 'alice@phone' });
        expect(p.syncRoot).toBe(path.join(userRoot, '.sync'));
        expect(p.peerDir).toBe(path.join(userRoot, '.sync', 'alice@phone'));
        expect(p.gitDir).toBe(path.join(userRoot, '.sync', 'alice@phone', 'repo.git'));
        expect(p.workdir).toBe(path.join(userRoot, '.sync', 'alice@phone', 'workdir'));
        expect(p.statePath).toBe(path.join(userRoot, '.sync', 'state.json'));

        for (const bad of ['..', '.', '...', 'a/b', '', null]) {
            expect(() => getShadowPaths({ userRoot, peerId: bad })).toThrow();
        }
    });

    test('ensureShadowRepo creates a usable git repo idempotently', async () => {
        const p = await ensureShadowRepo({ userRoot, peerId: 'alice@phone' });
        expect(fs.existsSync(p.gitDir)).toBe(true);
        expect(fs.existsSync(p.workdir)).toBe(true);
        await git.statusMatrix({ fs, dir: p.workdir, gitdir: p.gitDir });

        await git.setConfig({ fs, dir: p.workdir, gitdir: p.gitDir, path: 'user.name', value: 'SENTINEL' });
        await ensureShadowRepo({ userRoot, peerId: 'alice@phone' });
        expect(await git.getConfig({ fs, dir: p.workdir, gitdir: p.gitDir, path: 'user.name' })).toBe('SENTINEL');
    });

    test.each(['workdir', 'gitDir', '.sync'])('shadow initialization refuses a legacy %s symlink before writing', async name => {
        const outside = path.join(userRoot, 'outside');
        fs.mkdirSync(outside);
        const paths = getShadowPaths({ userRoot, peerId: 'p' });
        const target = name === '.sync' ? path.join(userRoot, '.sync') : paths[name];
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.symlinkSync(outside, target);
        await expect(ensureShadowRepo({ userRoot, peerId: 'p' })).rejects.toMatchObject({ code: 'UNSAFE_WORKDIR_PATH' });
        await expect(snapshotLiveToShadow({ userRoot, peerId: 'p', directories: { root: userRoot }, enabledCategoryIds: [], deviceLabel: 'Must not commit' })).rejects.toMatchObject({ code: 'UNSAFE_WORKDIR_PATH' });
        expect(fs.readdirSync(outside)).toEqual([]);
        expect(fs.existsSync(path.join(paths.gitDir, 'objects'))).toBe(false);
    });
});

async function headBlobText(paths, filepath) {
    const oid = await git.resolveRef({ fs, dir: paths.workdir, gitdir: paths.gitDir, ref: 'HEAD' });
    const { blob } = await git.readBlob({ fs, dir: paths.workdir, gitdir: paths.gitDir, oid, filepath });
    return Buffer.from(blob).toString('utf8');
}

describe('snapshotLiveToShadow same-size edits', () => {
    let userRoot, liveRoot;

    beforeEach(() => {
        userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-samesize-shadow-'));
        liveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sync-samesize-live-'));
        fs.mkdirSync(path.join(liveRoot, 'worlds'), { recursive: true });
    });
    afterEach(() => {
        fs.rmSync(userRoot, { recursive: true, force: true });
        fs.rmSync(liveRoot, { recursive: true, force: true });
    });

    test('commits immediate and identical-mtime same-size live rewrites', async () => {
        const live = path.join(liveRoot, 'worlds', 'w.json');
        const fixed = new Date('2026-01-01T00:00:00Z');
        fs.writeFileSync(live, '{"v":"A"}');
        fs.utimesSync(live, fixed, fixed);
        const args = { userRoot, peerId: 'p', directories: fakeDirsAt(liveRoot), enabledCategoryIds: ['worlds'] };
        expect((await snapshotLiveToShadow(args)).committed).toBe(true);

        fs.writeFileSync(live, '{"v":"B"}');
        fs.utimesSync(live, fixed, fixed);
        const second = await snapshotLiveToShadow(args);
        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        expect(second.committed).toBe(true);
        expect(await headBlobText(paths, 'worlds/w.json')).toBe('{"v":"B"}');

        fs.writeFileSync(live, '{"v":"C"}');
        const third = await snapshotLiveToShadow(args);
        expect(third.committed).toBe(true);
        expect(await headBlobText(paths, 'worlds/w.json')).toBe('{"v":"C"}');
    });

    test('commits a same-size rewrite written directly into the workdir with liveRoot set to workdir', async () => {
        const paths = await ensureShadowRepo({ userRoot, peerId: 'p' });
        const dirs = fakeDirsAt(paths.workdir);
        fs.mkdirSync(dirs.worlds, { recursive: true });
        const staged = path.join(dirs.worlds, 'w.json');
        const args = { userRoot, peerId: 'p', directories: dirs, liveRoot: paths.workdir, enabledCategoryIds: ['worlds'] };

        fs.writeFileSync(staged, '{"v":"A"}');
        await snapshotLiveToShadow(args);
        fs.writeFileSync(staged, '{"v":"B"}');
        const second = await snapshotLiveToShadow(args);

        expect(second.committed).toBe(true);
        expect(await headBlobText(paths, 'worlds/w.json')).toBe('{"v":"B"}');
    });
});

describe('snapshot keeps HEAD paths outside enabled categories', () => {
    let root;
    let dirs;
    let shadow;
    const snapshot = categories => snapshotLiveToShadow({ userRoot: root, peerId: 'p', directories: dirs, enabledCategoryIds: categories });
    const tree = async oid => Object.fromEntries([...(await readCommitFiles({ gitdir: shadow.gitDir, commitOid: oid }))].map(([p, f]) => [p, f.oid]));

    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-carry-'));
        dirs = makeUserDirs(root);
        shadow = await ensureShadowRepo({ userRoot: root, peerId: 'p' });
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    test('sync metadata and disabled categories survive a snapshot and prune when dropped from HEAD', async () => {
        fs.writeFileSync(path.join(dirs.characters, 'a.png'), 'A');
        const first = await snapshot(['characters']);
        const withExtra = await commitFiles(shadow.gitDir, {
            'characters/a.png': 'A',
            '.luker-sync/conflicts.json': '{"entries":{}}',
            'worlds/remote.json': '{}',
        }, [first.oid]);
        await git.writeRef({ fs: atomicFs, gitdir: shadow.gitDir, ref: 'refs/heads/main', value: withExtra, force: true });

        expect(await snapshot(['characters'])).toEqual({ committed: false, oid: withExtra });
        expect(fs.existsSync(path.join(shadow.workdir, 'worlds/remote.json'))).toBe(true);

        fs.writeFileSync(path.join(dirs.characters, 'b.png'), 'B');
        const next = await snapshot(['characters']);
        expect(next.committed).toBe(true);
        expect(await tree(next.oid)).toEqual({
            'characters/a.png': blobOidOf(Buffer.from('A')),
            'characters/b.png': blobOidOf(Buffer.from('B')),
            '.luker-sync/conflicts.json': blobOidOf(Buffer.from('{"entries":{}}')),
            'worlds/remote.json': blobOidOf(Buffer.from('{}')),
        });
        expect(fs.existsSync(path.join(root, '.luker-sync'))).toBe(false);
        expect(fs.existsSync(path.join(dirs.worlds, 'remote.json'))).toBe(false);

        fs.unlinkSync(path.join(dirs.characters, 'b.png'));
        await git.writeRef({ fs: atomicFs, gitdir: shadow.gitDir, ref: 'refs/heads/main', value: first.oid, force: true });
        expect(await snapshot(['characters'])).toEqual({ committed: false, oid: first.oid });
        expect(fs.existsSync(path.join(shadow.workdir, 'worlds/remote.json'))).toBe(false);
    });

    test('refuses symlink/submodule HEAD entries, symlinked workdir dirs, and path-traversal HEAD entries', async () => {
        fs.writeFileSync(path.join(dirs.characters, 'a.png'), 'A');
        const first = await snapshot(['characters']);
        const linkBlob = await writeBlob(shadow.gitDir, '../../../settings.json');
        const worlds = await writeRawTree(shadow.gitDir, [
            { mode: '120000', name: 'link.json', oid: linkBlob },
            { mode: '160000', name: 'module', oid: first.oid },
        ]);
        const aBlob = await writeBlob(shadow.gitDir, 'A');
        const characters = await writeRawTree(shadow.gitDir, [{ mode: '100644', name: 'a.png', oid: aBlob }]);
        const rootTree = await writeRawTree(shadow.gitDir, [{ mode: '40000', name: 'characters', oid: characters }, { mode: '40000', name: 'worlds', oid: worlds }]);
        const withRefused = await commitTree(shadow.gitDir, rootTree, [first.oid]);
        await git.writeRef({ fs: atomicFs, gitdir: shadow.gitDir, ref: 'refs/heads/main', value: withRefused, force: true });
        await snapshot(['characters']);
        expect(fs.existsSync(path.join(shadow.workdir, 'worlds'))).toBe(false);

        const withExtra = await commitFiles(shadow.gitDir, { 'characters/a.png': 'A', 'worlds/remote.json': '{}' }, [first.oid]);
        await git.writeRef({ fs: atomicFs, gitdir: shadow.gitDir, ref: 'refs/heads/main', value: withExtra, force: true });
        const outsideWorlds = path.join(root, 'outside-worlds');
        const outsideCharacters = path.join(root, 'outside-characters');
        fs.mkdirSync(outsideWorlds);
        fs.mkdirSync(outsideCharacters);
        fs.rmSync(path.join(shadow.workdir, 'characters'), { recursive: true, force: true });
        fs.symlinkSync(outsideWorlds, path.join(shadow.workdir, 'worlds'), 'dir');
        fs.symlinkSync(outsideCharacters, path.join(shadow.workdir, 'characters'), 'dir');
        const symlinkRes = await snapshot(['characters']);
        expect(fs.readdirSync(outsideWorlds)).toEqual([]);
        expect(fs.readdirSync(outsideCharacters)).toEqual([]);
        expect(fs.lstatSync(path.join(shadow.workdir, 'worlds')).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(shadow.workdir, 'characters')).isSymbolicLink()).toBe(false);
        expect(symlinkRes).toEqual({ committed: false, oid: withExtra });

        const stolenBlob = await writeBlob(shadow.gitDir, '{"stolen":true}');
        let badTree = await writeRawTree(shadow.gitDir, [{ mode: '100644', name: 'settings.json', oid: stolenBlob }]);
        for (let depth = 0; depth < 3; depth++) badTree = await writeRawTree(shadow.gitDir, [{ mode: '40000', name: '..', oid: badTree }]);
        const hostileRoot = await writeRawTree(shadow.gitDir, [{ mode: '40000', name: '..', oid: badTree }, { mode: '40000', name: 'characters', oid: characters }]);
        const hostile = await commitTree(shadow.gitDir, hostileRoot, [first.oid]);
        await git.writeRef({ fs: atomicFs, gitdir: shadow.gitDir, ref: 'refs/heads/main', value: hostile, force: true });
        await snapshot(['characters']);
        expect(fs.existsSync(path.join(root, 'settings.json'))).toBe(false);
        expect(fs.existsSync(path.join(shadow.peerDir, 'settings.json'))).toBe(false);
        expect(fs.existsSync(path.join(root, '.sync', 'settings.json'))).toBe(false);
    });
});
