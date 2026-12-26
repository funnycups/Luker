import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTempFsEngineHarness } from '../harness/contract-harness.js';
import { MigrationRunner } from '../../../src/storage/migration/runner.js';
import { gcScratch } from '../../../src/storage/migration/gc-scratch.js';
import { SCRATCH_HANDLE_PREFIX } from '../../../src/storage/engine-backup-entries.js';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';
import { SettingsRepo } from '../../../src/storage/repositories/settings-repo.js';
import { PresetRepo } from '../../../src/storage/repositories/preset-repo.js';
import { WorldInfoRepo } from '../../../src/storage/repositories/world-info-repo.js';
import { NamedDocRepo } from '../../../src/storage/repositories/named-doc-repo.js';
import { GroupRepo } from '../../../src/storage/repositories/group-repo.js';
import { StatsRepo } from '../../../src/storage/repositories/stats-repo.js';
import { setReadOnly } from '../../../src/storage/read-only-mode.js';

function buildRepos(engine) {
    return {
        chat: new ChatRepo({ engine }),
        settings: new SettingsRepo({ engine }),
        preset: new PresetRepo({ engine }),
        worldInfo: new WorldInfoRepo({ engine }),
        namedDoc: new NamedDocRepo({ engine }),
        group: new GroupRepo({ engine }),
        stats: new StatsRepo({ engine }),
    };
}

function makeScratch(root, name, ageMs) {
    const dir = path.join(root, '_storage-migrations', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sentinel.txt'), 'x');
    if (ageMs != null) {
        const mtime = new Date(Date.now() - ageMs);
        fs.utimesSync(dir, mtime, mtime);
    }
    return dir;
}

describe('MigrationRunner: snapshot GC', () => {
    let tmpRoot, src, dst;

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-runner-gc-'));
        src = await makeTempFsEngineHarness();
        dst = await makeTempFsEngineHarness();
        for (const d of Object.values(src.dirs)) fs.mkdirSync(d, { recursive: true });
        for (const d of Object.values(dst.dirs)) fs.mkdirSync(d, { recursive: true });
        src.repos = buildRepos(src.engine);
        dst.repos = buildRepos(dst.engine);
    });

    afterEach(async () => {
        setReadOnly(false);
        await src.cleanup();
        await dst.cleanup();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('successful migrateUser removes snapshot by default', async () => {
        await src.repos.settings.save(src.handle, { user_avatar: 'a.png', flag: true });
        await src.repos.preset.save(src.handle, 'openai', 'GPT', { temperature: 0.7 });
        await src.repos.worldInfo.save(src.handle, 'MyWorld', { entries: { '0': { content: 'hi' } } });
        await src.repos.chat.save(
            src.handle, 'TestChar', 'chat1',
            { chat_metadata: { foo: 'bar' }, user_name: 'U' },
            [{ name: 'U', mes: 'hi', is_user: true }],
            null,
        );

        const backupRoot = path.join(tmpRoot, '_storage-migrations');
        const runner = new MigrationRunner({
            sourceRepos: src.repos,
            destRepos: dst.repos,
            snapshotPaths: { dataRoot: tmpRoot, backupRoot, getUserRoot: () => src.dirs.root },
        });

        const stats = await runner.migrateUser(src.handle);
        expect(stats.errors).toEqual([]);
        expect(stats.verified).toBe(true);
        expect(stats.backupPath).toBeNull();
        expect(fs.existsSync(backupRoot)).toBe(true);
        expect(fs.readdirSync(backupRoot)).toEqual([]);
    });

    test('failed migrateUser preserves snapshot for forensics', async () => {
        await src.repos.settings.save(src.handle, { user_avatar: 'a.png', flag: true });
        await src.repos.preset.save(src.handle, 'openai', 'GPT', { temperature: 0.7 });
        await src.repos.chat.save(
            src.handle, 'TestChar', 'chat1',
            { chat_metadata: {}, user_name: 'U' },
            [{ name: 'U', mes: 'hi' }],
            null,
        );

        dst.repos.settings.save = async () => {
            throw new Error('Synthetic copy failure for GC test');
        };

        const backupRoot = path.join(tmpRoot, '_storage-migrations');
        const runner = new MigrationRunner({
            sourceRepos: src.repos,
            destRepos: dst.repos,
            snapshotPaths: { dataRoot: tmpRoot, backupRoot, getUserRoot: () => src.dirs.root },
        });

        await expect(runner.migrateUser(src.handle)).rejects.toThrow(/Synthetic copy failure/);

        const backupEntries = fs.readdirSync(backupRoot);
        expect(backupEntries.length).toBeGreaterThan(0);
        expect(fs.existsSync(path.join(backupRoot, backupEntries[0], 'settings.json'))).toBe(true);
    });

    test('keepSnapshot=true preserves successful snapshots', async () => {
        await src.repos.settings.save(src.handle, { user_avatar: 'a.png' });
        await src.repos.chat.save(
            src.handle, 'TestChar', 'chat1',
            { chat_metadata: {}, user_name: 'U' },
            [{ name: 'U', mes: 'hi' }],
            null,
        );

        const backupRoot = path.join(tmpRoot, '_storage-migrations');
        const runner = new MigrationRunner({
            sourceRepos: src.repos,
            destRepos: dst.repos,
            snapshotPaths: { dataRoot: tmpRoot, backupRoot, getUserRoot: () => src.dirs.root },
            keepSnapshot: true,
        });

        const stats = await runner.migrateUser(src.handle);
        expect(stats.errors).toEqual([]);
        expect(stats.verified).toBe(true);
        expect(typeof stats.backupPath).toBe('string');
        expect(fs.existsSync(path.join(stats.backupPath, 'settings.json'))).toBe(true);
    });
});

describe('gcScratch', () => {
    test('removes _xrestore_ dirs older than maxAgeMs and preserves fresh or non-scratch dirs', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-gc-'));
        try {
            const oldDir = makeScratch(root, `${SCRATCH_HANDLE_PREFIX}old`, 25 * 3600 * 1000);
            const freshDir = makeScratch(root, `${SCRATCH_HANDLE_PREFIX}fresh`, 1 * 1000);
            const realSnapshotDir = path.join(root, '_storage-migrations', '2026-01-01T00-00-00-000Z-realuser');
            fs.mkdirSync(realSnapshotDir, { recursive: true });
            fs.writeFileSync(path.join(realSnapshotDir, 'data.txt'), 'x');
            const oldMtime = new Date(Date.now() - 100 * 24 * 3600 * 1000);
            fs.utimesSync(realSnapshotDir, oldMtime, oldMtime);

            const counts = await gcScratch({ dataRoot: root, maxAgeMs: 24 * 3600 * 1000 });
            expect(counts.scanned).toBe(2);
            expect(counts.removed).toBe(1);
            expect(counts.kept).toBe(1);
            expect(fs.existsSync(oldDir)).toBe(false);
            expect(fs.existsSync(freshDir)).toBe(true);
            expect(fs.existsSync(realSnapshotDir)).toBe(true);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('missing migrations root or missing dataRoot is a no-op', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-gc-'));
        try {
            expect(await gcScratch({ dataRoot: root })).toMatchObject({ scanned: 0, removed: 0, errors: 0 });
            expect((await gcScratch({})).scanned).toBe(0);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
