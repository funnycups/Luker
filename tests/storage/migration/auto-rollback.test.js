import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONTRACT_HARNESSES, makeTempFsEngineHarness } from '../harness/contract-harness.js';
import { MigrationRunner } from '../../../src/storage/migration/runner.js';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';
import { SettingsRepo } from '../../../src/storage/repositories/settings-repo.js';
import { PresetRepo } from '../../../src/storage/repositories/preset-repo.js';
import { WorldInfoRepo } from '../../../src/storage/repositories/world-info-repo.js';
import { NamedDocRepo } from '../../../src/storage/repositories/named-doc-repo.js';
import { GroupRepo } from '../../../src/storage/repositories/group-repo.js';
import { StatsRepo } from '../../../src/storage/repositories/stats-repo.js';
import { setReadOnly } from '../../../src/storage/read-only-mode.js';

const HEADER = { user_name: 'tester', character_name: 'Alice', chat_metadata: {} };
const ORIGINAL_BODY = [{ name: 'User', is_user: true, mes: 'original' }];
const MUTATED_BODY = [{ name: 'User', is_user: true, mes: 'CORRUPTED_BY_FAULT' }];

const FS_HARNESSES = CONTRACT_HARNESSES.filter(({ name }) => name === 'FsEngine');
const DB_HARNESSES = CONTRACT_HARNESSES.filter(({ name }) => name !== 'FsEngine');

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

function ensureUserDirs(dirs) {
    for (const d of Object.values(dirs)) {
        fs.mkdirSync(d, { recursive: true });
    }
}

function snapshotTree(root) {
    const entries = [];
    function walk(currentAbs, currentRel) {
        const items = fs.readdirSync(currentAbs, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
            const abs = path.join(currentAbs, item.name);
            const rel = currentRel ? `${currentRel}/${item.name}` : item.name;
            if (item.isDirectory()) {
                entries.push([rel, 'dir', '']);
                walk(abs, rel);
            } else if (item.isFile()) {
                entries.push([rel, 'file', fs.readFileSync(abs).toString('base64')]);
            }
        }
    }
    walk(root, '');
    return entries;
}

if (FS_HARNESSES.length > 0) {
    describe('MigrationRunner: auto-rollback on copy failure (FS)', () => {
        let tmpRoot, src, dst;

        beforeEach(async () => {
            tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-runner-rollback-'));
            src = await makeTempFsEngineHarness();
            dst = await makeTempFsEngineHarness();
            ensureUserDirs(src.dirs);
            ensureUserDirs(dst.dirs);
            src.repos = buildRepos(src.engine);
            dst.repos = buildRepos(dst.engine);
        });

        afterEach(async () => {
            setReadOnly(false);
            await src.cleanup();
            await dst.cleanup();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        });

        test('auto-rollback restores user dir byte-for-byte after copy failure', async () => {
            await src.repos.settings.save(src.handle, { user_avatar: 'a.png', flag: true });
            await src.repos.preset.save(src.handle, 'openai', 'GPT', { temperature: 0.7 });
            await src.repos.worldInfo.save(src.handle, 'MyWorld', { entries: { '0': { content: 'hi' } } });
            await src.repos.chat.save(
                src.handle, 'TestChar', 'chat1',
                { chat_metadata: { foo: 'bar' }, user_name: 'U' },
                [{ name: 'U', mes: 'hi', is_user: true }],
                null,
            );
            await src.repos.chat.save(
                src.handle, 'TestChar', 'chat2',
                { chat_metadata: {}, user_name: 'U' },
                [{ name: 'U', mes: 'two' }],
                null,
            );

            const preState = snapshotTree(src.dirs.root);
            expect(preState.length).toBeGreaterThan(0);

            const origSaveRaw = dst.repos.chat.saveRaw.bind(dst.repos.chat);
            let saveCount = 0;
            dst.repos.chat.saveRaw = async (...args) => {
                saveCount++;
                if (saveCount === 1) return origSaveRaw(...args);
                fs.writeFileSync(path.join(src.dirs.root, 'settings.json'), '{"corrupted":true}');
                fs.rmSync(path.join(src.dirs.chats, 'TestChar'), { recursive: true, force: true });
                throw new Error('Synthetic copy failure');
            };

            const backupRoot = path.join(tmpRoot, '_storage-migrations');
            const runner = new MigrationRunner({
                sourceRepos: src.repos,
                destRepos: dst.repos,
                snapshotPaths: {
                    dataRoot: tmpRoot,
                    backupRoot,
                    getUserRoot: () => src.dirs.root,
                },
            });

            await expect(runner.migrateUser(src.handle)).rejects.toThrow(/Synthetic copy failure/);

            const backupEntries = fs.readdirSync(backupRoot);
            expect(backupEntries.length).toBeGreaterThan(0);
            expect(fs.existsSync(path.join(backupRoot, backupEntries[0], 'settings.json'))).toBe(true);
            expect(snapshotTree(src.dirs.root)).toEqual(preState);
            expect(await src.repos.settings.get(src.handle)).toEqual({ user_avatar: 'a.png', flag: true });
            const restoredChat = await src.repos.chat.get(src.handle, 'TestChar', 'chat1');
            expect(restoredChat?.body).toEqual([{ name: 'U', mes: 'hi', is_user: true }]);
        });

        test('rollback re-creates userRoot even if the failure already removed it', async () => {
            await src.repos.settings.save(src.handle, { user_avatar: 'a.png' });
            const preState = snapshotTree(src.dirs.root);

            const origSave = dst.repos.settings.save.bind(dst.repos.settings);
            dst.repos.settings.save = async (...args) => {
                await origSave(...args);
                fs.rmSync(src.dirs.root, { recursive: true, force: true });
                throw new Error('Synthetic post-write failure');
            };

            const backupRoot = path.join(tmpRoot, '_storage-migrations');
            const runner = new MigrationRunner({
                sourceRepos: src.repos,
                destRepos: dst.repos,
                snapshotPaths: {
                    dataRoot: tmpRoot, backupRoot, getUserRoot: () => src.dirs.root,
                },
            });

            await expect(runner.migrateUser(src.handle)).rejects.toThrow(/Synthetic post-write failure/);

            expect(fs.existsSync(src.dirs.root)).toBe(true);
            expect(snapshotTree(src.dirs.root)).toEqual(preState);
        });
    });
}

if (DB_HARNESSES.length > 0) {
    describe.each(DB_HARNESSES)(
        'MigrationRunner: engine-side auto-rollback on $name source',
        ({ make }) => {
            let src, dst, tmpRoot;

            beforeEach(async () => {
                src = await make();
                if (typeof src.engine.ping === 'function') await src.engine.ping(src.handle);
                fs.mkdirSync(src.dirs.root, { recursive: true });
                tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-engine-rollback-'));
                dst = await makeTempFsEngineHarness();
                ensureUserDirs(dst.dirs);
                dst.repos = buildRepos(dst.engine);
            });

            afterEach(async () => {
                setReadOnly(false);
                await dst.cleanup();
                await src.cleanup();
                fs.rmSync(tmpRoot, { recursive: true, force: true });
            });

            test('engine rows mutated by fault are restored from the snapshot dump', async () => {
                await src.engine.withTransaction(src.handle, async (tx) => {
                    await tx.putResource(
                        { kind: 'chat', handle: src.handle, charDir: 'Alice', name: 'c1' },
                        { header: HEADER, body: ORIGINAL_BODY },
                    );
                    await tx.putResource(
                        { kind: 'chat', handle: src.handle, charDir: 'Alice', name: 'c2' },
                        { header: HEADER, body: ORIGINAL_BODY },
                    );
                });

                const origSaveRaw = dst.repos.chat.saveRaw.bind(dst.repos.chat);
                let saveCount = 0;
                dst.repos.chat.saveRaw = async (...args) => {
                    saveCount++;
                    if (saveCount === 1) return origSaveRaw(...args);
                    await src.engine.withTransaction(src.handle, async (tx) => {
                        await tx.putResource(
                            { kind: 'chat', handle: src.handle, charDir: 'Alice', name: 'c1' },
                            { header: HEADER, body: MUTATED_BODY },
                        );
                    });
                    throw new Error('Synthetic engine-corruption failure');
                };

                const backupRoot = path.join(tmpRoot, '_storage-migrations');
                const runner = new MigrationRunner({
                    sourceRepos: buildRepos(src.engine),
                    sourceEngine: src.engine,
                    destRepos: dst.repos,
                    snapshotPaths: {
                        dataRoot: tmpRoot,
                        backupRoot,
                        getUserRoot: () => src.dirs.root,
                    },
                });

                await expect(runner.migrateUser(src.handle)).rejects.toThrow(
                    /Synthetic engine-corruption failure/,
                );
                expect(saveCount).toBeGreaterThanOrEqual(2);

                const after = await src.engine.withTransaction(src.handle, (tx) =>
                    tx.getResource({ kind: 'chat', handle: src.handle, charDir: 'Alice', name: 'c1' }));
                expect(after).not.toBeNull();
                expect(after.body).toEqual(ORIGINAL_BODY);

                const backupEntries = fs.readdirSync(backupRoot);
                expect(backupEntries.length).toBeGreaterThan(0);
                const backupPath = path.join(backupRoot, backupEntries[0]);
                expect(fs.existsSync(path.join(backupPath, '_engine_dump.bin'))).toBe(true);
                expect(fs.existsSync(path.join(backupPath, '_engine_meta.json'))).toBe(true);
                expect(fs.existsSync(path.join(src.dirs.root, '_engine_dump.bin'))).toBe(false);
                expect(fs.existsSync(path.join(src.dirs.root, '_engine_meta.json'))).toBe(false);
            });
        },
    );
}
