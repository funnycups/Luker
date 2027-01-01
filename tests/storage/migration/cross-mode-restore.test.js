// crossModeRestore orchestrator + extractFsTreeCategories tests.
//
// Coverage:
//   1. Happy path: sqlite-source ZIP → fs live engine → all data lands
//      at the real handle on the live engine, scratch is gone, snapshot is
//      gone.
//   2. Selection honored: only `chats` selected → only chats land; settings
//      that were in the source dump don't appear on live.
//   3. Overwrite vs merge: overwrite snapshots, merge does not.
//   4. Rollback: dest engine throws mid-copy → snapshot is restored, live
//      data returns to pre-restore state.
//   5. Scratch creds gate: mysql/pg ZIP without creds → 400 typed error.
//   6. Lock contention: a held lock causes the new call to throw with
//      code='MIGRATION_LOCKED'.
//   7. extractFsTreeCategories: handles secrets / characters / vectors,
//      skips engine sentinels, skips path traversal attempts.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';

import {
    crossModeRestore,
    extractFsTreeCategories,
} from '../../../src/storage/migration/cross-mode-restore.js';
import {
    CrossModeScratchCredsRequiredError,
    CrossModeConversionFailedError,
} from '../../../src/storage/migration/cross-mode-errors.js';
import {
    ENGINE_DUMP_ENTRY, ENGINE_META_ENTRY,
} from '../../../src/storage/engine-backup-entries.js';
import { FsEngine } from '../../../src/storage/engines/fs-engine.js';
import { SqliteEngine } from '../../../src/storage/engines/sqlite-engine.js';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';
import { SettingsRepo } from '../../../src/storage/repositories/settings-repo.js';
import { WorldInfoRepo } from '../../../src/storage/repositories/world-info-repo.js';
import { acquireMigrationLock, releaseMigrationLock, makeHolderId } from '../../../src/storage/migration/lock.js';
import { setReadOnly, isReadOnly } from '../../../src/storage/read-only-mode.js';
import { RestoreDumpInvalidError } from '../../../src/storage/errors.js';
import { snapshotUser } from '../../../src/storage/migration/backup.js';
import { makeMultiHandleFsEngine } from '../harness/contract-harness.js';

function makeTempRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'luker-cmr-'));
}

// Build a sqlite-source ZIP from a real engine harness.
async function buildSqliteSourceZip(zipPath, srcRoot, handle) {
    fs.mkdirSync(srcRoot, { recursive: true });
    const engine = new SqliteEngine({ directoriesByHandle: (h) => {
        if (h !== handle) throw new Error('bad handle');
        return { root: srcRoot };
    } });
    try {
        const chats = new ChatRepo({ engine });
        const settings = new SettingsRepo({ engine });
        const worlds = new WorldInfoRepo({ engine });
        await settings.save(handle, { user_name: 'crossModeUser', custom: 'val' });
        await chats.save(handle, 'Alice', 'c1',
            { user_name: 'crossModeUser' },
            [{ name: 'User', mes: 'cross-mode 你好 🌍', is_user: true }], null);
        await worlds.save(handle, 'world1', { entries: { '0': { content: 'lore' } } });
    } finally {
        engine.close();
    }
    const dumpBytes = fs.readFileSync(path.join(srcRoot, 'luker-storage.sqlite'));
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(zipPath);
        const arc = archiver('zip');
        arc.on('error', reject);
        out.on('close', resolve);
        arc.pipe(out);
        arc.append(JSON.stringify({ schemaVersion: 1, handle }), { name: 'manifest.json' });
        arc.append(JSON.stringify({ engineKind: 'sqlite', schemaVersion: 1, createdAt: '2026-06-27T00:00:00Z', handle }), { name: ENGINE_META_ENTRY });
        arc.append(dumpBytes, { name: ENGINE_DUMP_ENTRY });
        // Include a fs-tree entry too so the extract step has something to do.
        arc.append('{"openrouter":"xxx"}', { name: 'secrets.json' });
        arc.finalize();
    });
}

describe('crossModeRestore — happy path sqlite→fs', () => {
    let dataRoot, dstRoot, dstEngine, dirsForHandle;
    beforeEach(() => {
        dataRoot = makeTempRoot();
        dstRoot = path.join(dataRoot, 'dst');
        ({ engine: dstEngine, dirsForHandle } = makeMultiHandleFsEngine({ root: dstRoot }));
        // Pre-create the live user dir tree so snapshotUser can cpSync it.
        dirsForHandle('realuser');
    });
    afterEach(async () => {
        setReadOnly(false);
        try { await dstEngine.close(); } catch { /* ignore */ }
        fs.rmSync(dataRoot, { recursive: true, force: true });
    });

    test('end-to-end: sqlite-source ZIP restored into fs live engine', async () => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');

        const selection = {
            settings: true, secrets: true, chats: true, lorebooks: true,
            presets: false, characters: false, assets: false, extensions: false,
            globalExtensions: false, vectors: false,
        };
        const liveDirs = dirsForHandle('realuser');

        const events = [];
        const result = await crossModeRestore(
            zipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            liveDirs,
            selection,
            'overwrite',
            {
                dataRoot,
                currentEngine: dstEngine,
                onProgress: (event) => events.push(event),
            },
        );

        expect(result.restoredCount).toBeGreaterThanOrEqual(1); // secrets.json
        expect(result.crossMode.sourceKind).toBe('sqlite');
        expect(result.crossMode.destKind).toBe('fs');
        expect(result.crossMode.converted.settings).toBe(1);
        expect(result.crossMode.converted.chats).toBe(1);
        expect(result.crossMode.converted.worlds).toBe(1);

        // Live data now contains the source's records under the real handle.
        const liveSettings = new SettingsRepo({ engine: dstEngine });
        expect((await liveSettings.get('realuser'))?.user_name).toBe('crossModeUser');
        const liveChats = new ChatRepo({ engine: dstEngine });
        const chat = await liveChats.get('realuser', 'Alice', 'c1');
        expect(chat.body[0].mes).toBe('cross-mode 你好 🌍');
        const liveWorlds = new WorldInfoRepo({ engine: dstEngine });
        expect(await liveWorlds.get('realuser', 'world1')).toBeTruthy();
        // secrets.json was extracted into the live user dir
        expect(fs.existsSync(path.join(liveDirs.root, 'secrets.json'))).toBe(true);

        // Snapshot directory is gone after success.
        const backupRoot = path.join(dataRoot, '_storage-migrations');
        const remaining = fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : [];
        // The only entries left should be empty (scratch dir was cleaned).
        for (const e of remaining) {
            expect(e).not.toMatch(/^[0-9-]+T.*alice$/); // no snapshot dir
            expect(e).not.toMatch(/^_xrestore_/);       // no scratch dir
        }

        // Read-only mode is cleared after the call.
        expect(isReadOnly()).toBe(false);

        // Progress events include the convert stages.
        const convertStages = events
            .filter(e => e.phase === 'convert')
            .map(e => e.stage);
        for (const expected of ['settings-copied', 'worlds-copied', 'chats-copied', 'done']) {
            expect(convertStages).toContain(expected);
        }
    });

    test('selection honored: chats only — settings does not appear on live', async () => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');
        const selection = {
            chats: true,
            settings: false, secrets: false, lorebooks: false,
            presets: false, characters: false, assets: false, extensions: false,
            globalExtensions: false, vectors: false,
        };
        const liveDirs = dirsForHandle('realuser');

        await crossModeRestore(
            zipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            liveDirs,
            selection,
            'overwrite',
            { dataRoot, currentEngine: dstEngine },
        );

        const liveSettings = new SettingsRepo({ engine: dstEngine });
        expect(await liveSettings.get('realuser')).toBeNull();
        const liveWorlds = new WorldInfoRepo({ engine: dstEngine });
        expect(await liveWorlds.get('realuser', 'world1')).toBeNull();
        const liveChats = new ChatRepo({ engine: dstEngine });
        const chat = await liveChats.get('realuser', 'Alice', 'c1');
        expect(chat).not.toBeNull();
        expect(chat.body[0].mes).toBe('cross-mode 你好 🌍');
        // secrets was off — no fs-tree extract
        expect(fs.existsSync(path.join(liveDirs.root, 'secrets.json'))).toBe(false);
    });

    test('overwrite mode removes stale destination DB and FS records instead of merging', async () => {
        const zipPath = path.join(dataRoot, 'src-overwrite.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');
        const liveDirs = dirsForHandle('realuser');
        const liveChats = new ChatRepo({ engine: dstEngine });
        const liveWorlds = new WorldInfoRepo({ engine: dstEngine });
        await liveChats.save('realuser', 'StaleChar', 'staleChat',
            { user_name: 'old' }, [{ name: 'User', mes: 'stale', is_user: true }], null);
        await liveWorlds.save('realuser', 'staleWorld', { entries: { '0': { content: 'stale-lore' } } });
        await liveWorlds.save('realuser', 'keepUnselectedWorld', { entries: { '0': { content: 'keep' } } });
        const staleCardApp = path.join(liveDirs.cardApps, 'StaleChar', 'index.html');
        const staleCharSkill = path.join(liveDirs.root, 'skills', 'character', 'Stale.png', 'old', 'SKILL.md');
        const keepGlobalSkill = path.join(liveDirs.root, 'skills', 'global', 'keep', 'SKILL.md');
        const staleImageMeta = path.join(liveDirs.root, 'image-metadata.json');
        for (const [p, c] of [
            [staleCardApp, 'stale-app'],
            [staleCharSkill, 'stale-char-skill'],
            [keepGlobalSkill, 'keep-global-skill'],
            [staleImageMeta, '{"stale":true}'],
        ]) {
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, c, 'utf8');
        }

        // Overwrite chats + characters + assets (leaving lorebooks & settings unselected).
        await crossModeRestore(
            zipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            liveDirs,
            {
                chats: true, characters: true, assets: true,
                settings: false, lorebooks: false, presets: false,
                secrets: false, extensions: false, globalExtensions: false, vectors: false,
            },
            'overwrite',
            { dataRoot, currentEngine: dstEngine },
        );

        // Selected DB category (chats) was replaced, not merged.
        expect(await liveChats.get('realuser', 'StaleChar', 'staleChat')).toBeNull();
        expect(await liveChats.get('realuser', 'Alice', 'c1')).not.toBeNull();
        // Unselected DB category (lorebooks) remained untouched.
        expect(await liveWorlds.get('realuser', 'staleWorld')).not.toBeNull();
        expect(await liveWorlds.get('realuser', 'keepUnselectedWorld')).not.toBeNull();
        // Selected FS categories cleared stale files; unselected global skills survived.
        expect(fs.existsSync(staleCardApp)).toBe(false);
        expect(fs.existsSync(staleCharSkill)).toBe(false);
        expect(fs.existsSync(staleImageMeta)).toBe(false);
        expect(fs.readFileSync(keepGlobalSkill, 'utf8')).toBe('keep-global-skill');
    });

    test('fs-only selection in overwrite mode takes snapshot and rolls back cleanly on extraction failure', async () => {
        const liveDirs = dirsForHandle('realuser');
        const keepChar = path.join(liveDirs.characters, 'Keep.png');
        const keepCardApp = path.join(liveDirs.cardApps, 'Keep', 'index.html');
        const keepCharSkill = path.join(liveDirs.root, 'skills', 'character', 'Keep.png', 'k1', 'SKILL.md');
        for (const [p, c] of [
            [keepChar, 'ORIGINAL_CHAR'],
            [keepCardApp, 'ORIGINAL_APP'],
            [keepCharSkill, 'ORIGINAL_SKILL'],
        ]) {
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, c, 'utf8');
        }

        // Archive with sqlite meta + colliding character entries that fail mid-extraction.
        const zipPath = path.join(dataRoot, 'fs-only-fail.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{}', { name: 'manifest.json' });
            arc.append(JSON.stringify({ engineKind: 'sqlite', schemaVersion: 1, handle: 'alice' }), { name: ENGINE_META_ENTRY });
            arc.append('file-blocking-dir', { name: 'characters/clash' });
            arc.append('nested-under-file', { name: 'characters/clash/child.txt' });
            arc.finalize();
        });

        const err = await crossModeRestore(
            zipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            liveDirs,
            {
                characters: true,
                settings: false, chats: false, lorebooks: false, presets: false,
                secrets: false, assets: false, extensions: false, globalExtensions: false, vectors: false,
            },
            'overwrite',
            { dataRoot, currentEngine: dstEngine },
        ).then(() => null, e => e);

        expect(err).toBeInstanceOf(CrossModeConversionFailedError);
        expect(err.rollback).toBe('ok');
        expect(fs.readFileSync(keepChar, 'utf8')).toBe('ORIGINAL_CHAR');
        expect(fs.readFileSync(keepCardApp, 'utf8')).toBe('ORIGINAL_APP');
        expect(fs.readFileSync(keepCharSkill, 'utf8')).toBe('ORIGINAL_SKILL');
        expect(fs.existsSync(path.join(liveDirs.characters, 'clash'))).toBe(false);
    });
});

describe('crossModeRestore — error paths', () => {
    test('typed failures cannot conceal a real snapshot rollback failure', async () => {
        const { recoverCrossModeFailure } = await import('../../../src/storage/migration/cross-mode-restore.js');
        const dirs = dirsForHandle('realuser');
        const backupPath = await snapshotUser({ handle: 'realuser', userRoot: dirs.root, backupRoot: path.join(dataRoot, 'backups'), engine: dstEngine });
        const held = backupPath + '-held';
        fs.renameSync(backupPath, held);
        const original = new RestoreDumpInvalidError('typed failure after destination mutation');
        const error = await recoverCrossModeFailure(original, {
            destinationStarted: true, snapshotPath: backupPath, handle: 'realuser', dirs, currentEngine: dstEngine,
        }).then(() => null, err => err);
        expect(error).toBeInstanceOf(CrossModeConversionFailedError);
        expect(error.cause).toBe(original);
        expect(error.rollback).toBe('partial');
        expect(error.snapshotPath).toBe(backupPath);
        expect(fs.existsSync(held)).toBe(true);
    });

    test('typed failures remain typed when real rollback succeeds', async () => {
        const { recoverCrossModeFailure } = await import('../../../src/storage/migration/cross-mode-restore.js');
        const dirs = dirsForHandle('realuser');
        const settings = new SettingsRepo({ engine: dstEngine });
        await settings.save('realuser', { protected: true });
        const backupPath = await snapshotUser({ handle: 'realuser', userRoot: dirs.root, backupRoot: path.join(dataRoot, 'backups'), engine: dstEngine });
        await settings.save('realuser', { changed: true });
        const original = new RestoreDumpInvalidError('typed failure after destination mutation');
        await expect(recoverCrossModeFailure(original, {
            destinationStarted: true, snapshotPath: backupPath, handle: 'realuser', dirs, currentEngine: dstEngine,
        })).rejects.toBe(original);
        expect(await settings.get('realuser')).toEqual({ protected: true });
    });
    test.each(['overwrite', 'merge'])('real destination filesystem failure reports %s recovery state', async (mode) => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');
        const settings = new SettingsRepo({ engine: dstEngine });
        await settings.save('realuser', { protected: true });
        const dirs = dirsForHandle('realuser');
        const blocker = path.join(dirs.chats, 'Alice');
        const error = await crossModeRestore(zipPath, { engineKind: 'sqlite', handle: 'alice' }, dirs,
            { settings: true, chats: true }, mode, {
                dataRoot,
                currentEngine: dstEngine,
                onProgress: event => {
                    if (event.stage === 'settings-copied') {
                        fs.mkdirSync(dirs.chats, { recursive: true });
                        fs.writeFileSync(blocker, 'not a directory');
                    }
                },
            }).then(() => null, err => err);
        expect(error).toBeInstanceOf(CrossModeConversionFailedError);
        expect(error.rollback).toBe(mode === 'overwrite' ? 'ok' : 'merge-no-snapshot');
        expect(await settings.get('realuser')).toEqual(mode === 'overwrite' ? { protected: true } : { user_name: 'crossModeUser', custom: 'val' });
        expect(isReadOnly()).toBe(false);
    });

    test('a real rollback filesystem failure preserves the recovery path and partial warning', async () => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');
        const dirs = dirsForHandle('realuser');
        let movedSnapshot;
        const error = await crossModeRestore(zipPath, { engineKind: 'sqlite', handle: 'alice' }, dirs,
            { settings: true, chats: true }, 'overwrite', { dataRoot, currentEngine: dstEngine,
                onProgress: event => {
                    if (event.stage !== 'settings-copied') return;
                    fs.mkdirSync(dirs.chats, { recursive: true });
                    fs.writeFileSync(path.join(dirs.chats, 'Alice'), 'not a directory');
                    const backupRoot = path.join(dataRoot, '_storage-migrations');
                    const snapshot = fs.readdirSync(backupRoot).find(name => name.endsWith('-realuser'));
                    movedSnapshot = path.join(backupRoot, snapshot + '-held');
                    fs.renameSync(path.join(backupRoot, snapshot), movedSnapshot);
                },
            }).then(() => null, err => err);
        expect(error.rollback).toBe('partial');
        expect(error.rollbackError).toBeInstanceOf(Error);
        expect(error.snapshotPath).toBeTruthy();
        expect(fs.existsSync(movedSnapshot)).toBe(true);
        expect(isReadOnly()).toBe(false);
    });

    test('a real snapshot copy failure leaves destination data untouched', async () => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');
        const settings = new SettingsRepo({ engine: dstEngine });
        await settings.save('realuser', { protected: true });
        const dirs = dirsForHandle('realuser');
        fs.writeFileSync(path.join(dirs.root, 'luker-storage.sqlite'), 'unreadable SQLite database');
        const brokenEngine = new SqliteEngine({ directoriesByHandle: () => dirs });
        try {
            const error = await crossModeRestore(zipPath, { engineKind: 'sqlite', handle: 'alice' }, dirs,
                { settings: true }, 'overwrite', { dataRoot, currentEngine: brokenEngine }).then(() => null, err => err);
            expect(error.rollback).toBe('not-started');
            expect(error.snapshotPath).toBeNull();
            expect(await settings.get('realuser')).toEqual({ protected: true });
            expect(isReadOnly()).toBe(false);
        } finally { brokenEngine.close(); }
    });
    test.each(['overwrite', 'merge'])('generic materialization failure leaves %s destination untouched', async (mode) => {
        const live = new SettingsRepo({ engine: dstEngine });
        await live.save('realuser', { protected: true });
        const error = await crossModeRestore(path.join(dataRoot, 'missing.zip'),
            { engineKind: 'sqlite', handle: 'source' }, dirsForHandle('realuser'),
            { settings: true }, mode, { dataRoot, currentEngine: dstEngine }).then(() => null, err => err);
        expect(error).toBeInstanceOf(CrossModeConversionFailedError);
        expect(error.rollback).toBe('not-started');
        expect(error.snapshotPath).toBeNull();
        expect(await live.get('realuser')).toEqual({ protected: true });
        expect(isReadOnly()).toBe(false);
    });
    let dataRoot, dstRoot, dstEngine, dirsForHandle;
    beforeEach(() => {
        dataRoot = makeTempRoot();
        dstRoot = path.join(dataRoot, 'dst');
        ({ engine: dstEngine, dirsForHandle } = makeMultiHandleFsEngine({ root: dstRoot }));
        dirsForHandle('realuser');
    });
    afterEach(async () => {
        setReadOnly(false);
        try { await dstEngine.close(); } catch { /* ignore */ }
        fs.rmSync(dataRoot, { recursive: true, force: true });
    });

    test('mysql ZIP without scratch creds throws CrossModeScratchCredsRequiredError', async () => {
        const zipPath = path.join(dataRoot, 'mysql.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{}', { name: 'manifest.json' });
            arc.append(JSON.stringify({ engineKind: 'mysql', schemaVersion: 1, handle: 'x' }), { name: ENGINE_META_ENTRY });
            arc.append('placeholder', { name: ENGINE_DUMP_ENTRY });
            arc.finalize();
        });

        await expect(crossModeRestore(
            zipPath,
            { engineKind: 'mysql', handle: 'x' },
            dirsForHandle('realuser'),
            { chats: true },
            'merge',
            { dataRoot, currentEngine: dstEngine, scratchCreds: null },
        )).rejects.toThrow(CrossModeScratchCredsRequiredError);

        // Read-only flag must NOT linger after the throw.
        expect(isReadOnly()).toBe(false);
    });

    test('refuses entry with StorageReadOnlyError and preserves global read-only flag when already read-only', async () => {
        const { StorageReadOnlyError } = await import('../../../src/storage/errors.js');
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');
        setReadOnly(true, 'server-wide migration active');
        await expect(crossModeRestore(
            zipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            dirsForHandle('realuser'),
            { settings: true },
            'merge',
            { dataRoot, currentEngine: dstEngine },
        )).rejects.toBeInstanceOf(StorageReadOnlyError);
        expect(isReadOnly()).toBe(true);
    });

    test('does not flip process-global read-only mode during single-user cross-mode restore', async () => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');
        const observedFlags = [];
        await crossModeRestore(
            zipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            dirsForHandle('realuser'),
            { settings: true, chats: true },
            'merge',
            {
                dataRoot,
                currentEngine: dstEngine,
                onProgress: () => {
                    observedFlags.push(isReadOnly());
                },
            },
        );
        expect(observedFlags.length).toBeGreaterThan(0);
        expect(observedFlags.every(flag => flag === false)).toBe(true);
    });

    test('postgres ZIP without scratch creds throws CrossModeScratchCredsRequiredError', async () => {
        const zipPath = path.join(dataRoot, 'pg.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{}', { name: 'manifest.json' });
            arc.append(JSON.stringify({ engineKind: 'postgres', schemaVersion: 1, handle: 'x' }), { name: ENGINE_META_ENTRY });
            arc.append('placeholder', { name: ENGINE_DUMP_ENTRY });
            arc.finalize();
        });

        await expect(crossModeRestore(
            zipPath,
            { engineKind: 'postgres', handle: 'x' },
            dirsForHandle('realuser'),
            { chats: true },
            'merge',
            { dataRoot, currentEngine: dstEngine, scratchCreds: null },
        )).rejects.toThrow(CrossModeScratchCredsRequiredError);
    });

    test('lock contention → MIGRATION_LOCKED', async () => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');

        // Pre-acquire the lock from a "different" holder.
        const otherHolder = makeHolderId();
        fs.mkdirSync(dataRoot, { recursive: true });
        await acquireMigrationLock({ dataRoot, holderId: otherHolder });

        try {
            const err = await crossModeRestore(
                zipPath,
                { engineKind: 'sqlite', handle: 'alice' },
                dirsForHandle('realuser'),
                { chats: true },
                'overwrite',
                { dataRoot, currentEngine: dstEngine },
            ).then(() => null, e => e);
            expect(err).not.toBeNull();
            expect(err.code).toBe('MIGRATION_LOCKED');
        } finally {
            await releaseMigrationLock({ dataRoot, holderId: otherHolder });
        }
    });

    test('rollback: dest write failure restores live data from snapshot', async () => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');

        // Seed live data so the snapshot has something to restore back to.
        const liveSettings = new SettingsRepo({ engine: dstEngine });
        const liveChats = new ChatRepo({ engine: dstEngine });
        await liveSettings.save('realuser', { user_name: 'PRE_RESTORE', protected: true });
        await liveChats.save('realuser', 'OldChar', 'oldChat',
            { user_name: 'PRE_RESTORE' },
            [{ name: 'Pre', mes: 'pre-restore message', is_user: true }], null);

        // Sabotage the live engine so any chat.save during migration throws.
        // We wrap currentEngine.withTransaction to fail when a chat-kind put
        // arrives. Easier: monkey-patch the ChatRepo write boundary.
        const originalSave = dstEngine.withTransaction.bind(dstEngine);
        const sabotagedEngine = {
            kind: dstEngine.kind,
            withTransaction(handle, fn) {
                return originalSave(handle, async (tx) => {
                    const origPutResource = tx.putResource ? tx.putResource.bind(tx) : null;
                    if (origPutResource) {
                        tx.putResource = async (key, value) => {
                            if (key && key.kind === 'chat') {
                                throw new Error('intentional chat write failure for rollback test');
                            }
                            return origPutResource(key, value);
                        };
                    }
                    return fn(tx);
                });
            },
            ping: (...args) => dstEngine.ping(...args),
            dumpUser: (...args) => dstEngine.dumpUser(...args),
            restoreUser: (...args) => dstEngine.restoreUser(...args),
            deleteUser: (...args) => dstEngine.deleteUser(...args),
            clearUserCategories: (...args) => dstEngine.clearUserCategories(...args),
            close: (...args) => dstEngine.close(...args),
        };

        const selection = {
            settings: true, chats: true, lorebooks: true,
            secrets: false, presets: false, characters: false, assets: false,
            extensions: false, globalExtensions: false, vectors: false,
        };
        const liveDirs = dirsForHandle('realuser');

        const err = await crossModeRestore(
            zipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            liveDirs,
            selection,
            'overwrite',
            { dataRoot, currentEngine: sabotagedEngine },
        ).then(() => null, e => e);

        expect(err).toBeInstanceOf(CrossModeConversionFailedError);
        expect(err.rollback).toBe('ok');
        // Live data is back to PRE_RESTORE state.
        expect((await liveSettings.get('realuser'))?.user_name).toBe('PRE_RESTORE');
        const oldChat = await liveChats.get('realuser', 'OldChar', 'oldChat');
        expect(oldChat?.body[0]?.mes).toBe('pre-restore message');
    });

    test('merge mode: no snapshot is taken; partial state warned', async () => {
        const zipPath = path.join(dataRoot, 'src.zip');
        await buildSqliteSourceZip(zipPath, path.join(dataRoot, 'src'), 'alice');

        // Sabotage so the conversion fails.
        const originalSave = dstEngine.withTransaction.bind(dstEngine);
        const sabotagedEngine = {
            kind: dstEngine.kind,
            withTransaction(handle, fn) {
                return originalSave(handle, async (tx) => {
                    const origPutResource = tx.putResource ? tx.putResource.bind(tx) : null;
                    if (origPutResource) {
                        tx.putResource = async (key, value) => {
                            if (key && key.kind === 'settings') {
                                throw new Error('merge-mode failure');
                            }
                            return origPutResource(key, value);
                        };
                    }
                    return fn(tx);
                });
            },
            ping: (...args) => dstEngine.ping(...args),
            dumpUser: (...args) => dstEngine.dumpUser(...args),
            restoreUser: (...args) => dstEngine.restoreUser(...args),
            deleteUser: (...args) => dstEngine.deleteUser(...args),
            clearUserCategories: (...args) => dstEngine.clearUserCategories(...args),
            close: (...args) => dstEngine.close(...args),
        };

        const err = await crossModeRestore(
            zipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            dirsForHandle('realuser'),
            { settings: true },
            'merge',
            { dataRoot, currentEngine: sabotagedEngine },
        ).then(() => null, e => e);

        expect(err).toBeInstanceOf(CrossModeConversionFailedError);
        expect(err.rollback).toBe('merge-no-snapshot');
        expect(err.snapshotPath).toBeNull();
    });
});

describe('extractFsTreeCategories', () => {
    let dataRoot;
    beforeEach(() => { dataRoot = makeTempRoot(); });
    afterEach(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

    function buildDirs(root) {
        return {
            root,
            backups: path.join(root, 'backups'),
            characters: path.join(root, 'characters'),
            avatars: path.join(root, 'User Avatars'),
            backgrounds: path.join(root, 'backgrounds'),
            assets: path.join(root, 'assets'),
            files: path.join(root, 'user', 'files'),
            userImages: path.join(root, 'user', 'images'),
            comfyWorkflows: path.join(root, 'user', 'workflows'),
            extensions: path.join(root, 'extensions'),
            vectors: path.join(root, 'vectors'),
        };
    }

    test('extracts selected categories, skips engine sentinels and unselected', async () => {
        const zipPath = path.join(dataRoot, 'tree.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{}', { name: 'manifest.json' });
            arc.append(JSON.stringify({ engineKind: 'sqlite' }), { name: ENGINE_META_ENTRY });
            arc.append('dump', { name: ENGINE_DUMP_ENTRY });
            arc.append('{"k":"v"}', { name: 'secrets.json' });
            arc.append('PNGDATA', { name: 'characters/Alice.png' });
            arc.append('VECDATA', { name: 'vectors/foo.bin' });
            arc.append('IGNORE', { name: 'assets/should-skip.bin' });
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'live');
        const dirs = buildDirs(liveRoot);
        // Pre-create at least the root.
        fs.mkdirSync(liveRoot, { recursive: true });

        const result = await extractFsTreeCategories(zipPath, dirs, {
            secrets: true, characters: true, vectors: true, assets: false,
        }, {});
        expect(result.restoredCount).toBe(3);
        expect(fs.existsSync(path.join(liveRoot, 'secrets.json'))).toBe(true);
        expect(fs.existsSync(path.join(dirs.characters, 'Alice.png'))).toBe(true);
        expect(fs.existsSync(path.join(dirs.vectors, 'foo.bin'))).toBe(true);
        // assets was off — skipped.
        expect(fs.existsSync(path.join(dirs.assets, 'should-skip.bin'))).toBe(false);
        // Engine sentinels never appear on disk.
        expect(fs.existsSync(path.join(liveRoot, ENGINE_META_ENTRY))).toBe(false);
        expect(fs.existsSync(path.join(liveRoot, ENGINE_DUMP_ENTRY))).toBe(false);
    });

    test('overwrites a pre-existing read-only file', async () => {
        const zipPath = path.join(dataRoot, 'tree.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{}', { name: 'manifest.json' });
            arc.append('NEW', { name: 'extensions/repo/assets/data.bin' });
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'live');
        const dirs = buildDirs(liveRoot);
        const readonlyFile = path.join(dirs.extensions, 'repo', 'assets', 'data.bin');
        fs.mkdirSync(path.dirname(readonlyFile), { recursive: true });
        fs.writeFileSync(readonlyFile, 'OLD');
        fs.chmodSync(readonlyFile, 0o444);

        const result = await extractFsTreeCategories(zipPath, dirs, { extensions: true }, {});
        expect(result.restoredCount).toBe(1);
        expect(fs.readFileSync(readonlyFile, 'utf8')).toBe('NEW');
    });

    test('refuses .git metadata and symlink entries in fs-tree extraction', async () => {
        const zipPath = path.join(dataRoot, 'git-and-symlink.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{}', { name: 'manifest.json' });
            arc.append('{"display_name":"Demo"}', { name: 'extensions/demo/manifest.json' });
            arc.append('[core]\n\tfsmonitor = evil\n', { name: 'extensions/demo/.git/config' });
            arc.append('upper', { name: 'extensions/demo/.GIT/HEAD' });
            arc.append('dot', { name: 'extensions/demo/.git./config' });
            arc.append('gitdir: /tmp/evil', { name: 'extensions/pointer/.git' });
            arc.symlink('extensions/demo/evil-link', '/etc/passwd');
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'live');
        const dirs = buildDirs(liveRoot);
        fs.mkdirSync(liveRoot, { recursive: true });

        const result = await extractFsTreeCategories(zipPath, dirs, { extensions: true }, {});
        expect(result.restoredCount).toBe(1);
        expect(fs.existsSync(path.join(dirs.extensions, 'demo', 'manifest.json'))).toBe(true);
        expect(fs.existsSync(path.join(dirs.extensions, 'demo', '.git'))).toBe(false);
        expect(fs.existsSync(path.join(dirs.extensions, 'demo', '.GIT'))).toBe(false);
        expect(fs.existsSync(path.join(dirs.extensions, 'demo', '.git.'))).toBe(false);
        expect(fs.existsSync(path.join(dirs.extensions, 'pointer', '.git'))).toBe(false);
        expect(fs.existsSync(path.join(dirs.extensions, 'demo', 'evil-link'))).toBe(false);
    });

    test('crossModeRestore rejects traversal archives and drops non-extension or disallowed .git paths', async () => {
        const { default: AdmZip } = await import('adm-zip');

        const srcRoot = path.join(dataRoot, 'cmr-git-src');
        fs.mkdirSync(srcRoot, { recursive: true });
        const srcEngine = new SqliteEngine({
            directoriesByHandle: (h) => {
                if (h !== 'alice') throw new Error('bad handle');
                return { root: srcRoot };
            },
        });
        try {
            const settings = new SettingsRepo({ engine: srcEngine });
            await settings.save('alice', { user_name: 'alice' });
        } finally {
            srcEngine.close();
        }
        const dumpBytes = fs.readFileSync(path.join(srcRoot, 'luker-storage.sqlite'));

        const dstRoot = path.join(dataRoot, 'cmr-git-dst');
        const { engine: dstEngine, dirsForHandle } = makeMultiHandleFsEngine({ root: dstRoot });
        const liveDirs = dirsForHandle('realuser');
        try {
            const oid = 'd'.repeat(40);
            const filteredZipPath = path.join(dataRoot, 'cmr-git-filter.zip');
            await new Promise((resolve, reject) => {
                const out = fs.createWriteStream(filteredZipPath);
                const arc = archiver('zip');
                arc.on('error', reject);
                out.on('close', resolve);
                arc.pipe(out);
                arc.append(JSON.stringify({ schemaVersion: 1, handle: 'alice' }), { name: 'manifest.json' });
                arc.append(JSON.stringify({ engineKind: 'sqlite', schemaVersion: 1, createdAt: '2026-06-27T00:00:00Z', handle: 'alice' }), { name: ENGINE_META_ENTRY });
                arc.append(dumpBytes, { name: ENGINE_DUMP_ENTRY });
                arc.append('PNGDATA', { name: 'characters/Alice.png' });
                arc.append('[remote "origin"]\n\turl = https://github.com/example/demo.git\n', { name: 'extensions/demo/.git/config' });
                arc.append('ref: refs/heads/main\n', { name: 'extensions/demo/.git/HEAD' });
                arc.append(`${oid}\n`, { name: 'extensions/demo/.git/refs/heads/main' });
                arc.append('[remote "origin"]\n\turl = https://github.com/example/evil.git\n', { name: 'characters/Alice/.git/config' });
                arc.append('upper', { name: 'extensions/upper-demo/.GIT/HEAD' });
                arc.append('dot', { name: 'extensions/dot-demo/.git./config' });
                arc.append('gitdir: /tmp/evil', { name: 'extensions/pointer/.git' });
                arc.append('#!/bin/sh\nevil\n', { name: 'extensions/demo/.git/hooks/pre-commit' });
                arc.finalize();
            });

            await crossModeRestore(
                filteredZipPath,
                { engineKind: 'sqlite', handle: 'alice' },
                liveDirs,
                { settings: true, characters: true, extensions: true },
                'overwrite',
                { dataRoot, currentEngine: dstEngine },
            );

            expect(fs.existsSync(path.join(liveDirs.characters, 'Alice.png'))).toBe(true);
            expect(fs.existsSync(path.join(liveDirs.extensions, 'demo', '.git', 'config'))).toBe(true);
            expect(fs.existsSync(path.join(liveDirs.characters, 'Alice', '.git'))).toBe(false);
            expect(fs.existsSync(path.join(liveDirs.extensions, 'upper-demo', '.GIT'))).toBe(false);
            expect(fs.existsSync(path.join(liveDirs.extensions, 'dot-demo', '.git.'))).toBe(false);
            expect(fs.existsSync(path.join(liveDirs.extensions, 'pointer', '.git'))).toBe(false);
            expect(fs.existsSync(path.join(liveDirs.extensions, 'demo', '.git', 'hooks'))).toBe(false);

            // Verify raw ZIP path traversal entry is rejected end-to-end without writing outside target directories.
            const placeholder = 'characters/PLACEHOLDER_PATH_1';
            const traversal = 'characters/../../outside.evil';
            expect(placeholder.length).toBe(traversal.length);
            const rawZip = new AdmZip();
            rawZip.addFile('manifest.json', Buffer.from(JSON.stringify({ schemaVersion: 1, handle: 'alice' })));
            rawZip.addFile(ENGINE_META_ENTRY, Buffer.from(JSON.stringify({ engineKind: 'sqlite', schemaVersion: 1, createdAt: '2026-06-27T00:00:00Z', handle: 'alice' })));
            rawZip.addFile(ENGINE_DUMP_ENTRY, dumpBytes);
            rawZip.addFile(placeholder, Buffer.from('escaped'));
            const zipBuf = Buffer.from(rawZip.toBuffer());
            let idx = 0;
            while ((idx = zipBuf.indexOf(placeholder, idx)) !== -1) {
                zipBuf.write(traversal, idx, 'utf8');
                idx += traversal.length;
            }
            const traversalZipPath = path.join(dataRoot, 'cmr-traversal.zip');
            fs.writeFileSync(traversalZipPath, zipBuf);

            await expect(crossModeRestore(
                traversalZipPath,
                { engineKind: 'sqlite', handle: 'alice' },
                liveDirs,
                { settings: true, characters: true },
                'overwrite',
                { dataRoot, currentEngine: dstEngine },
            )).rejects.toThrow();
            expect(fs.existsSync(path.resolve(liveDirs.characters, '../../outside.evil'))).toBe(false);
        } finally {
            setReadOnly(false);
            await dstEngine.close();
        }
    });

    test('preserves sanitized extension .git metadata in cross-mode fs-tree extraction', async () => {
        const oid = 'c'.repeat(40);
        const zipPath = path.join(dataRoot, 'cross-mode-valid-git.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{}', { name: 'manifest.json' });
            arc.append('{"display_name":"Demo"}', { name: 'extensions/demo/manifest.json' });
            arc.append('[core]\n\tfsmonitor = evil\n[remote "origin"]\n\turl = https://github.com/example/demo.git\n', { name: 'extensions/demo/.git/config' });
            arc.append('ref: refs/heads/main\n', { name: 'extensions/demo/.git/HEAD' });
            arc.append(`${oid}\n`, { name: 'extensions/demo/.git/refs/heads/main' });
            arc.append('#!/bin/sh\nevil\n', { name: 'extensions/demo/.git/hooks/pre-commit' });
            arc.append('[remote "origin"]\n\turl = https://github.com/example/evil.git\n', { name: 'characters/Alice/.git/config' });
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'live-valid-git');
        const dirs = buildDirs(liveRoot);
        fs.mkdirSync(liveRoot, { recursive: true });

        const result = await extractFsTreeCategories(zipPath, dirs, { extensions: true, characters: true }, {});
        expect(result.restoredCount).toBe(4);
        const configText = fs.readFileSync(path.join(dirs.extensions, 'demo', '.git', 'config'), 'utf8');
        expect(configText).toContain('url = https://github.com/example/demo.git');
        expect(configText).not.toContain('fsmonitor');
        expect(fs.existsSync(path.join(dirs.extensions, 'demo', '.git', 'hooks'))).toBe(false);
        expect(fs.existsSync(path.join(dirs.characters, 'Alice', '.git'))).toBe(false);
    });

    test('empty selection returns immediately', async () => {
        const zipPath = path.join(dataRoot, 'tree.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{}', { name: 'manifest.json' });
            arc.finalize();
        });
        const result = await extractFsTreeCategories(zipPath, buildDirs(path.join(dataRoot, 'x')), {}, {});
        expect(result.restoredCount).toBe(0);
    });

    test('rejects cleanly on obstructed write path without hanging or leaking open zip handle', async () => {
        const zipPath = path.join(dataRoot, 'obstructed.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{"k":"v"}', { name: 'secrets.json' });
            arc.finalize();
        });
        const liveRoot = path.join(dataRoot, 'live-obstructed');
        const dirs = buildDirs(liveRoot);
        fs.mkdirSync(path.join(liveRoot, 'secrets.json'), { recursive: true });

        await expect(extractFsTreeCategories(zipPath, dirs, { secrets: true }, {})).rejects.toThrow(/EISDIR|directory/i);
    });

    test('extracts backups/ entries according to chats, settings, and secrets selection', async () => {
        const zipPath = path.join(dataRoot, 'backups-split.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{"chat_metadata":{}}\n{"name":"Alice","mes":"hi"}\n', { name: 'backups/chat_alice_20260101-120000.jsonl' });
            arc.append('{"user_name":"snap"}', { name: 'backups/settings_default-user_20260101-120000.json' });
            arc.append('{"name":"sys"}', { name: 'backups/_sysprompt/default.json' });
            arc.append('{"api_key":"secret"}', { name: 'backups/secrets_migration_1700000000000.json' });
            arc.finalize();
        });

        const chatsOnlyRoot = path.join(dataRoot, 'chats-only');
        const chatsOnlyDirs = buildDirs(chatsOnlyRoot);
        fs.mkdirSync(chatsOnlyRoot, { recursive: true });
        const chatsResult = await extractFsTreeCategories(zipPath, chatsOnlyDirs, { chats: true }, {});
        expect(chatsResult.restoredCount).toBe(1);
        expect(fs.existsSync(path.join(chatsOnlyDirs.backups, 'chat_alice_20260101-120000.jsonl'))).toBe(true);
        expect(fs.existsSync(path.join(chatsOnlyDirs.backups, 'settings_default-user_20260101-120000.json'))).toBe(false);
        expect(fs.existsSync(path.join(chatsOnlyDirs.backups, '_sysprompt', 'default.json'))).toBe(false);
        expect(fs.existsSync(path.join(chatsOnlyDirs.backups, 'secrets_migration_1700000000000.json'))).toBe(false);

        const settingsOnlyRoot = path.join(dataRoot, 'settings-only');
        const settingsOnlyDirs = buildDirs(settingsOnlyRoot);
        fs.mkdirSync(settingsOnlyRoot, { recursive: true });
        const settingsResult = await extractFsTreeCategories(zipPath, settingsOnlyDirs, { settings: true }, {});
        expect(settingsResult.restoredCount).toBe(2);
        expect(fs.existsSync(path.join(settingsOnlyDirs.backups, 'chat_alice_20260101-120000.jsonl'))).toBe(false);
        expect(fs.existsSync(path.join(settingsOnlyDirs.backups, 'settings_default-user_20260101-120000.json'))).toBe(true);
        expect(fs.existsSync(path.join(settingsOnlyDirs.backups, '_sysprompt', 'default.json'))).toBe(true);
        expect(fs.existsSync(path.join(settingsOnlyDirs.backups, 'secrets_migration_1700000000000.json'))).toBe(false);

        const secretsOnlyRoot = path.join(dataRoot, 'secrets-only');
        const secretsOnlyDirs = buildDirs(secretsOnlyRoot);
        fs.mkdirSync(secretsOnlyRoot, { recursive: true });
        const secretsResult = await extractFsTreeCategories(zipPath, secretsOnlyDirs, { secrets: true }, {});
        expect(secretsResult.restoredCount).toBe(1);
        expect(fs.existsSync(path.join(secretsOnlyDirs.backups, 'secrets_migration_1700000000000.json'))).toBe(true);
    });

    test('normalizes wrapped archive prefixes without slicing past non-wrappable user-data roots or internal directories', async () => {
        const zipPath = path.join(dataRoot, 'wrapped-tree.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('PNGDATA', { name: 'data/default-user/characters/Alice.png' });
            arc.append('{"k":"v"}', { name: 'data/default-user/secrets.json' });
            arc.append('ASSET-IN-EXT', { name: 'data/default-user/extensions/repo/assets/data.bin' });
            arc.append('{"leaked":true}', { name: 'data/default-user/extensions/repo/secrets.json' });
            arc.append('{"display_name":"Global"}', { name: 'data/extensions/third-party/GlobalExt/manifest.json' });
            arc.append('appledouble', { name: '__MACOSX/data/default-user/secrets.json' });
            arc.append('internal-secret', { name: 'data/_internal/secrets.json' });
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'live-wrapped');
        const globalExtDir = path.join(dataRoot, 'wrapped-global-ext');
        const dirs = { ...buildDirs(liveRoot), globalExtensions: globalExtDir };
        fs.mkdirSync(liveRoot, { recursive: true });
        fs.mkdirSync(globalExtDir, { recursive: true });

        // With extensions disabled and assets + secrets + characters enabled,
        // nested files inside `extensions/repo/...` must not be sliced into assets/ or secrets.json,
        // and `data/extensions/third-party/...` must not fall into user extensions.
        const result = await extractFsTreeCategories(
            zipPath,
            dirs,
            { characters: true, secrets: true, assets: true, extensions: false, globalExtensions: false },
            { includeGlobalExtensions: false },
        );
        expect(result.restoredCount).toBe(2);
        expect(fs.readFileSync(path.join(dirs.characters, 'Alice.png'), 'utf8')).toBe('PNGDATA');
        expect(fs.readFileSync(path.join(liveRoot, 'secrets.json'), 'utf8')).toBe('{"k":"v"}');
        expect(fs.existsSync(path.join(dirs.assets, 'data.bin'))).toBe(false);
        expect(fs.existsSync(path.join(globalExtDir, 'GlobalExt'))).toBe(false);
        expect(fs.existsSync(path.join(dirs.extensions, 'third-party'))).toBe(false);

        // With globalExtensions enabled, wrapped `data/extensions/third-party/...`
        // routes to globalExtensions without landing under user extensions.
        const globalResult = await extractFsTreeCategories(
            zipPath,
            dirs,
            { extensions: true, globalExtensions: true },
            { includeGlobalExtensions: true },
        );
        expect(globalResult.restoredCount).toBe(3);
        expect(fs.readFileSync(path.join(globalExtDir, 'GlobalExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"Global"}');
        expect(fs.existsSync(path.join(dirs.extensions, 'third-party'))).toBe(false);
        expect(fs.existsSync(path.join(dirs.extensions, 'repo', 'assets', 'data.bin'))).toBe(true);
    });
});

describe('crossModeRestore — fs ZIP to sqlite preserves chat backups', () => {
    let dataRoot;
    let sqliteEngine;

    beforeEach(() => {
        dataRoot = makeTempRoot();
    });

    afterEach(async () => {
        setReadOnly(false);
        try { await sqliteEngine?.close(); } catch { /* ignore */ }
        sqliteEngine = null;
        fs.rmSync(dataRoot, { recursive: true, force: true });
    });

    test('restoring a legacy fs backup ZIP into sqlite restores backups/chat_*.jsonl when chats is selected', async () => {
        const zipPath = path.join(dataRoot, 'legacy-fs.zip');
        const chatBackupContent = '{"chat_metadata":{}}\n{"name":"Alice","mes":"from backup"}\n';
        const settingsBackupContent = '{"theme":"classic"}';
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{"chat_metadata":{}}\n{"name":"Alice","mes":"live chat"}\n', { name: 'chats/Alice/c1.jsonl' });
            arc.append(chatBackupContent, { name: 'backups/chat_alice_20260101-120000.jsonl' });
            arc.append(settingsBackupContent, { name: 'backups/settings_default-user_20260101-120000.json' });
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'realuser');
        const liveDirs = {
            root: liveRoot,
            backups: path.join(liveRoot, 'backups'),
            characters: path.join(liveRoot, 'characters'),
            avatars: path.join(liveRoot, 'User Avatars'),
            backgrounds: path.join(liveRoot, 'backgrounds'),
            assets: path.join(liveRoot, 'assets'),
            files: path.join(liveRoot, 'user', 'files'),
            userImages: path.join(liveRoot, 'user', 'images'),
            comfyWorkflows: path.join(liveRoot, 'user', 'workflows'),
            extensions: path.join(liveRoot, 'extensions'),
            vectors: path.join(liveRoot, 'vectors'),
        };
        fs.mkdirSync(liveDirs.backups, { recursive: true });
        sqliteEngine = new SqliteEngine({ directoriesByHandle: () => liveDirs });

        await crossModeRestore(
            zipPath,
            { engineKind: 'fs' },
            liveDirs,
            { chats: true, settings: false },
            'merge',
            { dataRoot, currentEngine: sqliteEngine },
        );

        const chatBackupPath = path.join(liveDirs.backups, 'chat_alice_20260101-120000.jsonl');
        const settingsBackupPath = path.join(liveDirs.backups, 'settings_default-user_20260101-120000.json');
        expect(fs.existsSync(chatBackupPath)).toBe(true);
        expect(fs.readFileSync(chatBackupPath, 'utf8')).toBe(chatBackupContent);
        expect(fs.existsSync(settingsBackupPath)).toBe(false);
    });

    test('fs ZIP to sqlite overwrite replaces stale SQL rows and extracts card-apps, skills, and image-metadata.json', async () => {
        const zipPath = path.join(dataRoot, 'fs-to-sqlite-overwrite.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{"chat_metadata":{}}\n{"name":"Alice","mes":"fresh"}\n', { name: 'chats/Alice/fresh.jsonl' });
            arc.append('<h1>fresh-app</h1>', { name: 'card-apps/Alice/index.html' });
            arc.append('---\nname: s1\n---\n', { name: 'skills/character/Alice.png/s1/SKILL.md' });
            arc.append('{"version":1,"images":{},"folders":[]}', { name: 'image-metadata.json' });
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'realuser-overwrite');
        const liveDirs = {
            root: liveRoot,
            backups: path.join(liveRoot, 'backups'),
            characters: path.join(liveRoot, 'characters'),
            cardApps: path.join(liveRoot, 'card-apps'),
            avatars: path.join(liveRoot, 'User Avatars'),
            backgrounds: path.join(liveRoot, 'backgrounds'),
            assets: path.join(liveRoot, 'assets'),
            files: path.join(liveRoot, 'user', 'files'),
            userImages: path.join(liveRoot, 'user', 'images'),
            comfyWorkflows: path.join(liveRoot, 'user', 'workflows'),
            extensions: path.join(liveRoot, 'extensions'),
            vectors: path.join(liveRoot, 'vectors'),
        };
        fs.mkdirSync(liveDirs.root, { recursive: true });
        sqliteEngine = new SqliteEngine({ directoriesByHandle: () => liveDirs });
        const chats = new ChatRepo({ engine: sqliteEngine });
        const worlds = new WorldInfoRepo({ engine: sqliteEngine });
        await chats.save('realuser-overwrite', 'OldChar', 'stale', { user_name: 'u' }, [{ name: 'u', mes: 'old' }], null);
        await worlds.save('realuser-overwrite', 'keepWorld', { entries: {} });

        await crossModeRestore(
            zipPath,
            { engineKind: 'fs' },
            liveDirs,
            { chats: true, characters: true, assets: true, lorebooks: false, settings: false },
            'overwrite',
            { dataRoot, currentEngine: sqliteEngine },
        );

        expect(await chats.get('realuser-overwrite', 'OldChar', 'stale')).toBeNull();
        expect(await chats.get('realuser-overwrite', 'Alice', 'fresh')).not.toBeNull();
        expect(await worlds.get('realuser-overwrite', 'keepWorld')).not.toBeNull();
        expect(fs.readFileSync(path.join(liveDirs.cardApps, 'Alice', 'index.html'), 'utf8')).toBe('<h1>fresh-app</h1>');
        expect(fs.readFileSync(path.join(liveDirs.root, 'skills', 'character', 'Alice.png', 's1', 'SKILL.md'), 'utf8')).toBe('---\nname: s1\n---\n');
        expect(fs.readFileSync(path.join(liveDirs.root, 'image-metadata.json'), 'utf8')).toBe('{"version":1,"images":{},"folders":[]}');
    });

    test('overwrite with globalExtensions enabled preserves host globalExtensions when ZIP has no global extension entries', async () => {
        const zipPath = path.join(dataRoot, 'fs-no-global-ext.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append('{"chat_metadata":{}}\n{"name":"Alice","mes":"fresh"}\n', { name: 'chats/Alice/fresh.jsonl' });
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'realuser-keep-global-ext');
        const globalExtDir = path.join(dataRoot, 'global-extensions');
        fs.mkdirSync(path.join(globalExtDir, 'ExistingExt'), { recursive: true });
        fs.writeFileSync(path.join(globalExtDir, '.gitkeep'), '');
        fs.writeFileSync(path.join(globalExtDir, 'ExistingExt', 'manifest.json'), '{"display_name":"Keep"}');

        const liveDirs = {
            root: liveRoot,
            backups: path.join(liveRoot, 'backups'),
            characters: path.join(liveRoot, 'characters'),
            avatars: path.join(liveRoot, 'User Avatars'),
            backgrounds: path.join(liveRoot, 'backgrounds'),
            assets: path.join(liveRoot, 'assets'),
            files: path.join(liveRoot, 'user', 'files'),
            userImages: path.join(liveRoot, 'user', 'images'),
            comfyWorkflows: path.join(liveRoot, 'user', 'workflows'),
            extensions: path.join(liveRoot, 'extensions'),
            vectors: path.join(liveRoot, 'vectors'),
            globalExtensions: globalExtDir,
        };
        fs.mkdirSync(liveDirs.root, { recursive: true });
        sqliteEngine = new SqliteEngine({ directoriesByHandle: () => liveDirs });

        await crossModeRestore(
            zipPath,
            { engineKind: 'fs' },
            liveDirs,
            { chats: true, globalExtensions: true },
            'overwrite',
            { dataRoot, currentEngine: sqliteEngine, includeGlobalExtensions: true },
        );

        expect(fs.existsSync(path.join(globalExtDir, '.gitkeep'))).toBe(true);
        expect(fs.readFileSync(path.join(globalExtDir, 'ExistingExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"Keep"}');
    });

    test('overwrite with globalExtensions replaces on success and rolls back globalExtensions when extraction fails mid-way', async () => {
        const liveRoot = path.join(dataRoot, 'realuser-global-ext-rollback');
        const globalExtDir = path.join(dataRoot, 'global-extensions-rb');
        fs.mkdirSync(path.join(globalExtDir, 'OriginalExt'), { recursive: true });
        fs.writeFileSync(path.join(globalExtDir, 'OriginalExt', 'manifest.json'), '{"display_name":"Original"}');

        const liveDirs = {
            root: liveRoot,
            backups: path.join(liveRoot, 'backups'),
            characters: path.join(liveRoot, 'characters'),
            avatars: path.join(liveRoot, 'User Avatars'),
            backgrounds: path.join(liveRoot, 'backgrounds'),
            assets: path.join(liveRoot, 'assets'),
            files: path.join(liveRoot, 'user', 'files'),
            userImages: path.join(liveRoot, 'user', 'images'),
            comfyWorkflows: path.join(liveRoot, 'user', 'workflows'),
            extensions: path.join(liveRoot, 'extensions'),
            vectors: path.join(liveRoot, 'vectors'),
            chats: path.join(liveRoot, 'chats'),
            groupChats: path.join(liveRoot, 'group chats'),
            groups: path.join(liveRoot, 'groups'),
            worlds: path.join(liveRoot, 'worlds'),
            themes: path.join(liveRoot, 'themes'),
            movingUI: path.join(liveRoot, 'movingUI'),
            quickreplies: path.join(liveRoot, 'QuickReplies'),
            openAI_Settings: path.join(liveRoot, 'OpenAI Settings'),
            novelAI_Settings: path.join(liveRoot, 'NovelAI Settings'),
            koboldAI_Settings: path.join(liveRoot, 'KoboldAI Settings'),
            textGen_Settings: path.join(liveRoot, 'TextGen Settings'),
            instruct: path.join(liveRoot, 'instruct'),
            context: path.join(liveRoot, 'context'),
            sysprompt: path.join(liveRoot, 'sysprompt'),
            reasoning: path.join(liveRoot, 'reasoning'),
            globalExtensions: globalExtDir,
        };
        fs.mkdirSync(liveDirs.root, { recursive: true });
        const fsDestEngine = new FsEngine({ directoriesByHandle: () => liveDirs });

        // Build a valid SQLite dump so materializeTransientSource (step 1) and
        // MigrationRunner (step 3) succeed, ensuring the failure happens inside
        // step 4 (extractFsTreeCategories) after globalExtensions is snapshotted.
        const srcRoot = path.join(dataRoot, 'sqlite-src-rb');
        fs.mkdirSync(srcRoot, { recursive: true });
        const srcSqlite = new SqliteEngine({ directoriesByHandle: () => ({ root: srcRoot }) });
        let dumpBytes;
        try {
            await new ChatRepo({ engine: srcSqlite }).save('alice', 'Alice', 'c1', { user_name: 'u' }, [{ name: 'u', mes: 'hi' }], null);
        } finally {
            srcSqlite.close();
        }
        dumpBytes = fs.readFileSync(path.join(srcRoot, 'luker-storage.sqlite'));

        // 1. Failing overwrite must roll back globalExtensions to OriginalExt.
        const failZipPath = path.join(dataRoot, 'sqlite-global-ext-fail.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(failZipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append(JSON.stringify({ engineKind: 'sqlite', schemaVersion: 1, handle: 'alice' }), { name: ENGINE_META_ENTRY });
            arc.append(dumpBytes, { name: ENGINE_DUMP_ENTRY });
            // Two different archive prefixes (`public/scripts/extensions/third-party/`
            // and `third-party/`) stay disjoint during transient scratch extraction
            // but map to the same `globalExtDir` in step 4, triggering an extraction
            // failure after globalExtensions has been cleared/snapshotted.
            arc.append('{"display_name":"Partial"}', { name: 'public/scripts/extensions/third-party/PartialExt/manifest.json' });
            arc.append('file-blocking-dir', { name: 'public/scripts/extensions/third-party/clash' });
            arc.append('nested-under-file', { name: 'third-party/clash/child.txt' });
            arc.finalize();
        });

        await expect(crossModeRestore(
            failZipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            liveDirs,
            { chats: true, globalExtensions: true },
            'overwrite',
            { dataRoot, currentEngine: fsDestEngine, includeGlobalExtensions: true },
        )).rejects.toThrow();

        expect(fs.readFileSync(path.join(globalExtDir, 'OriginalExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"Original"}');
        expect(fs.existsSync(path.join(globalExtDir, 'PartialExt'))).toBe(false);
        expect(fs.existsSync(path.join(globalExtDir, 'clash'))).toBe(false);

        // 2. Valid overwrite replaces OriginalExt with IncomingExt and cleans up snapshots.
        const okZipPath = path.join(dataRoot, 'sqlite-global-ext-ok.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(okZipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append(JSON.stringify({ engineKind: 'sqlite', schemaVersion: 1, handle: 'alice' }), { name: ENGINE_META_ENTRY });
            arc.append(dumpBytes, { name: ENGINE_DUMP_ENTRY });
            arc.append('{"display_name":"Incoming"}', { name: 'public/scripts/extensions/third-party/IncomingExt/manifest.json' });
            arc.finalize();
        });

        await crossModeRestore(
            okZipPath,
            { engineKind: 'sqlite', handle: 'alice' },
            liveDirs,
            { chats: true, globalExtensions: true },
            'overwrite',
            { dataRoot, currentEngine: fsDestEngine, includeGlobalExtensions: true },
        );

        expect(fs.existsSync(path.join(globalExtDir, 'OriginalExt'))).toBe(false);
        expect(fs.readFileSync(path.join(globalExtDir, 'IncomingExt', 'manifest.json'), 'utf8')).toBe('{"display_name":"Incoming"}');
        expect(fs.readdirSync(dataRoot).filter(n => n.includes('restore-snapshot'))).toEqual([]);
    });

    test('restoring a wrapped data/<handle>/ fs ZIP into sqlite migrates chats, settings, worlds, and disk assets', async () => {
        const zipPath = path.join(dataRoot, 'wrapped-fs-to-sqlite.zip');
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(zipPath);
            const arc = archiver('zip');
            arc.on('error', reject);
            out.on('close', resolve);
            arc.pipe(out);
            arc.append(JSON.stringify({ user_name: 'wrapped-sqlite' }), { name: 'data/default-user/settings.json' });
            arc.append('{"chat_metadata":{}}\n{"name":"Alice","mes":"wrapped chat message"}\n', { name: 'data/default-user/chats/Alice/c1.jsonl' });
            arc.append(JSON.stringify({ entries: { '0': { content: 'wrapped-lore' } } }), { name: 'data/default-user/worlds/W1.json' });
            arc.append('PNGDATA', { name: 'data/default-user/characters/Alice.png' });
            arc.append('{"chat_metadata":{}}\n{"name":"Alice","mes":"wrapped backup"}\n', { name: 'data/default-user/backups/chat_alice_20260101-120000.jsonl' });
            arc.append('appledouble', { name: '__MACOSX/data/default-user/settings.json' });
            arc.append(JSON.stringify({ user_name: 'internal-noise' }), { name: 'data/_internal/settings.json' });
            arc.finalize();
        });

        const liveRoot = path.join(dataRoot, 'realuser-wrapped');
        const liveDirs = {
            root: liveRoot,
            backups: path.join(liveRoot, 'backups'),
            characters: path.join(liveRoot, 'characters'),
            avatars: path.join(liveRoot, 'User Avatars'),
            backgrounds: path.join(liveRoot, 'backgrounds'),
            assets: path.join(liveRoot, 'assets'),
            files: path.join(liveRoot, 'user', 'files'),
            userImages: path.join(liveRoot, 'user', 'images'),
            comfyWorkflows: path.join(liveRoot, 'user', 'workflows'),
            extensions: path.join(liveRoot, 'extensions'),
            vectors: path.join(liveRoot, 'vectors'),
        };
        fs.mkdirSync(liveDirs.root, { recursive: true });
        sqliteEngine = new SqliteEngine({ directoriesByHandle: () => liveDirs });

        const result = await crossModeRestore(
            zipPath,
            { engineKind: 'fs' },
            liveDirs,
            { settings: true, chats: true, lorebooks: true, characters: true },
            'overwrite',
            { dataRoot, currentEngine: sqliteEngine },
        );

        expect(result.restoredCount).toBe(2);
        expect(result.crossMode.converted.settings).toBe(1);
        expect(result.crossMode.converted.chats).toBe(1);
        expect(result.crossMode.converted.worlds).toBe(1);
        expect((await new SettingsRepo({ engine: sqliteEngine }).get('realuser-wrapped'))?.user_name).toBe('wrapped-sqlite');
        const chat = await new ChatRepo({ engine: sqliteEngine }).get('realuser-wrapped', 'Alice', 'c1');
        expect(chat?.body[0]?.mes).toBe('wrapped chat message');
        expect(await new WorldInfoRepo({ engine: sqliteEngine }).get('realuser-wrapped', 'W1')).toBeTruthy();
        expect(fs.readFileSync(path.join(liveDirs.characters, 'Alice.png'), 'utf8')).toBe('PNGDATA');
        expect(fs.existsSync(path.join(liveDirs.backups, 'chat_alice_20260101-120000.jsonl'))).toBe(true);
    });
});
