// Cross-engine round-trip tests parameterized across enabled DB engines
// (SQLite in storage-local; MySQL and Postgres in storage-sql). Proves data
// written via one engine round-trips through another without loss.

import fs from 'node:fs';

import {
    CONTRACT_HARNESSES,
    makeTempFsEngineHarness as makeFs,
    makeTempSqliteEngineHarness as makeSqlite,
} from './harness/contract-harness.js';
import { ChatRepo } from '../../src/storage/repositories/chat-repo.js';
import { GroupRepo } from '../../src/storage/repositories/group-repo.js';
import { PresetRepo } from '../../src/storage/repositories/preset-repo.js';
import { SettingsRepo } from '../../src/storage/repositories/settings-repo.js';
import { StatsRepo } from '../../src/storage/repositories/stats-repo.js';
import { WorldInfoRepo } from '../../src/storage/repositories/world-info-repo.js';
import { stripChatEngineMeta } from '../../src/storage/migration/equality.js';

const DB_ENGINES = CONTRACT_HARNESSES.filter((entry) => entry.name !== 'FsEngine');
const EXTERNAL_DB_ENGINES = DB_ENGINES.filter((entry) => entry.name !== 'SqliteEngine');
const INCLUDE_SQLITE_BULK = DB_ENGINES.some((entry) => entry.name === 'SqliteEngine');

describe.each(DB_ENGINES)('round-trip FS ↔ $name ↔ FS', ({ make }) => {
    test('SettingsRepo preserves settings doc verbatim', async () => {
        const fsh = await makeFs();
        const dbh = await make();
        const fsh2 = await makeFs();
        try {
            const original = {
                user_avatar: 'a.png',
                power_user: { fast: true, theme: 'dark' },
                nested: { arr: [1, 2, 3], deep: { x: 'y', y: null } },
                unicode: '世界 — résumé',
            };
            const fsRepo = new SettingsRepo({ engine: fsh.engine });
            await fsRepo.save(fsh.handle, original);
            const fromFs = await fsRepo.get(fsh.handle);

            const dbRepo = new SettingsRepo({ engine: dbh.engine });
            await dbRepo.save(dbh.handle, fromFs);
            const fromDb = await dbRepo.get(dbh.handle);
            expect(fromDb).toEqual(original);

            const fs2Repo = new SettingsRepo({ engine: fsh2.engine });
            await fs2Repo.save(fsh2.handle, fromDb);
            expect(await fs2Repo.get(fsh2.handle)).toEqual(original);
        } finally {
            fsh.cleanup();
            fsh2.cleanup();
            await dbh.cleanup();
        }
    });

    test('PresetRepo preserves preset docs and state sidecars across namespaces', async () => {
        const fsh = await makeFs();
        const dbh = await make();
        const fsh2 = await makeFs();
        try {
            const openaiDoc = {
                temperature: 0.7,
                top_p: 0.95,
                prompts: [{ name: 'a', content: 'hi' }, { name: 'b', content: 'bye' }],
                extra: { tool_blocks: [{ id: 'x' }] },
            };
            const textgenDoc = { temperature: 0.5, max_new_tokens: 1024, presets: [{ name: 'x' }] };
            const stateA = { iteration_lib: { nodes: ['a', 'b'], cfg: { x: 1 } } };
            const stateB = { agenda: { steps: [{ id: 1 }, { id: 2 }] } };

            const fsRepo = new PresetRepo({ engine: fsh.engine });
            await fsRepo.save(fsh.handle, 'openai', 'mypreset', openaiDoc);
            await fsRepo.save(fsh.handle, 'textgenerationwebui', 'mypreset', textgenDoc);
            await fsRepo.setState(fsh.handle, 'openai', 'mypreset', 'iter_lib', stateA);
            await fsRepo.setState(fsh.handle, 'openai', 'mypreset', 'agenda', stateB);

            const dbRepo = new PresetRepo({ engine: dbh.engine });
            await dbRepo.save(dbh.handle, 'openai', 'mypreset', await fsRepo.get(fsh.handle, 'openai', 'mypreset'));
            await dbRepo.save(dbh.handle, 'textgenerationwebui', 'mypreset', await fsRepo.get(fsh.handle, 'textgenerationwebui', 'mypreset'));
            await dbRepo.setState(dbh.handle, 'openai', 'mypreset', 'iter_lib', await fsRepo.getState(fsh.handle, 'openai', 'mypreset', 'iter_lib'));
            await dbRepo.setState(dbh.handle, 'openai', 'mypreset', 'agenda', await fsRepo.getState(fsh.handle, 'openai', 'mypreset', 'agenda'));

            expect(await dbRepo.get(dbh.handle, 'openai', 'mypreset')).toEqual(openaiDoc);
            expect(await dbRepo.get(dbh.handle, 'textgenerationwebui', 'mypreset')).toEqual(textgenDoc);
            expect(await dbRepo.getState(dbh.handle, 'openai', 'mypreset', 'iter_lib')).toEqual(stateA);
            expect(await dbRepo.getState(dbh.handle, 'openai', 'mypreset', 'agenda')).toEqual(stateB);

            const fs2Repo = new PresetRepo({ engine: fsh2.engine });
            await fs2Repo.save(fsh2.handle, 'openai', 'mypreset', await dbRepo.get(dbh.handle, 'openai', 'mypreset'));
            await fs2Repo.setState(fsh2.handle, 'openai', 'mypreset', 'iter_lib', await dbRepo.getState(dbh.handle, 'openai', 'mypreset', 'iter_lib'));
            await fs2Repo.setState(fsh2.handle, 'openai', 'mypreset', 'agenda', await dbRepo.getState(dbh.handle, 'openai', 'mypreset', 'agenda'));
            expect(await fs2Repo.get(fsh2.handle, 'openai', 'mypreset')).toEqual(openaiDoc);
            expect(await fs2Repo.getState(fsh2.handle, 'openai', 'mypreset', 'iter_lib')).toEqual(stateA);
            expect(await fs2Repo.getState(fsh2.handle, 'openai', 'mypreset', 'agenda')).toEqual(stateB);
        } finally {
            fsh.cleanup();
            fsh2.cleanup();
            await dbh.cleanup();
        }
    });

    test('WorldInfoRepo preserves non-ASCII world docs verbatim', async () => {
        const fsh = await makeFs();
        const dbh = await make();
        const fsh2 = await makeFs();
        try {
            fs.mkdirSync(fsh.dirs.worlds, { recursive: true });
            fs.mkdirSync(fsh2.dirs.worlds, { recursive: true });
            const worldName = '世界书 — Lore';
            const original = {
                name: worldName,
                entries: {
                    '0': { uid: 0, key: ['hello', '你好'], content: 'world', enabled: true },
                    '1': { uid: 1, key: ['foo'], content: 'bar', position: 4 },
                    '2': { uid: 2, key: [], content: 'always-on résumé', constant: true },
                },
                originalData: { foo: 'bar', nested: [{ a: 1 }] },
            };

            const fsRepo = new WorldInfoRepo({ engine: fsh.engine });
            await fsRepo.save(fsh.handle, worldName, original);
            const fromFs = await fsRepo.get(fsh.handle, worldName);

            const dbRepo = new WorldInfoRepo({ engine: dbh.engine });
            await dbRepo.save(dbh.handle, worldName, fromFs);
            const fromDb = await dbRepo.get(dbh.handle, worldName);
            expect(fromDb).toEqual(original);

            const fs2Repo = new WorldInfoRepo({ engine: fsh2.engine });
            await fs2Repo.save(fsh2.handle, worldName, fromDb);
            expect(await fs2Repo.get(fsh2.handle, worldName)).toEqual(original);
        } finally {
            fsh.cleanup();
            fsh2.cleanup();
            await dbh.cleanup();
        }
    });

    test('GroupRepo and StatsRepo preserve docs verbatim', async () => {
        const fsh = await makeFs();
        const dbh = await make();
        const fsh2 = await makeFs();
        try {
            fs.mkdirSync(fsh.dirs.groups, { recursive: true });
            fs.mkdirSync(fsh.dirs.groupChats, { recursive: true });
            fs.mkdirSync(fsh2.dirs.groups, { recursive: true });
            fs.mkdirSync(fsh2.dirs.groupChats, { recursive: true });

            const groupDoc = {
                id: 'grp-1',
                name: 'Crew',
                members: ['alice.png', 'bob.png', 'carol.png'],
                chats: ['chat-a', 'chat-b'],
                metadata: { created_at: 12345, tags: ['x', 'y'] },
            };
            const statsDoc = {
                'alice.png': { user_msg_count: 5, total_gen_time: 1234 },
                'bob.png': { user_msg_count: 12 },
                timestamp: 1700000000,
                notes: null,
            };

            const fsGroup = new GroupRepo({ engine: fsh.engine });
            const fsStats = new StatsRepo({ engine: fsh.engine });
            await fsGroup.save(fsh.handle, 'grp-1', groupDoc);
            await fsStats.save(fsh.handle, statsDoc);
            const fromFsGroup = await fsGroup.get(fsh.handle, 'grp-1');
            expect(fromFsGroup).toEqual({ ...groupDoc, date_added: expect.any(Number) });

            const dbGroup = new GroupRepo({ engine: dbh.engine });
            const dbStats = new StatsRepo({ engine: dbh.engine });
            await dbGroup.save(dbh.handle, 'grp-1', fromFsGroup);
            await dbStats.save(dbh.handle, await fsStats.get(fsh.handle));
            const fromDbGroup = await dbGroup.get(dbh.handle, 'grp-1');
            const fromDbStats = await dbStats.get(dbh.handle);
            expect(fromDbGroup).toEqual(fromFsGroup);
            expect(fromDbStats).toEqual(statsDoc);

            const fs2Group = new GroupRepo({ engine: fsh2.engine });
            const fs2Stats = new StatsRepo({ engine: fsh2.engine });
            await fs2Group.save(fsh2.handle, 'grp-1', fromDbGroup);
            await fs2Stats.save(fsh2.handle, fromDbStats);
            expect(await fs2Group.get(fsh2.handle, 'grp-1')).toEqual(fromFsGroup);
            expect(await fs2Stats.get(fsh2.handle)).toEqual(statsDoc);
        } finally {
            fsh.cleanup();
            fsh2.cleanup();
            await dbh.cleanup();
        }
    });

    test('ChatRepo preserves solo chat, group chat, and state sidecars (modulo integrity)', async () => {
        const fsh = await makeFs();
        const dbh = await make();
        const fsh2 = await makeFs();
        try {
            fs.mkdirSync(fsh.dirs.groupChats, { recursive: true });
            fs.mkdirSync(fsh2.dirs.groupChats, { recursive: true });

            const header = {
                user_name: 'User',
                chat_metadata: { foo: 'bar', variables: { v: 1 } },
                character_name: 'TestChar',
                future_field_xyz: { nested: [1, 2, 3] },
            };
            const body = [
                { name: 'User', mes: 'hi', is_user: true },
                { name: 'TestChar', mes: 'hello 世界', is_user: false, extra: { gen_id: 'g1' } },
            ];
            const mgDoc = { nodes: ['a', 'b'], anchors: [1, 2], meta: { last_floor: 3 } };
            const floorDoc = { current: 2, history: [{ id: 1 }, { id: 2 }] };
            const groupHeader = { user_name: 'User', chat_metadata: { gc: true } };
            const groupBody = [{ name: 'User', mes: 'gm1' }];

            const fsRepo = new ChatRepo({ engine: fsh.engine });
            await fsRepo.save(fsh.handle, 'TestChar', 'chat1', header, body, null);
            await fsRepo.setState(fsh.handle, 'TestChar', 'chat1', 'memory-graph', mgDoc);
            await fsRepo.setState(fsh.handle, 'TestChar', 'chat1', 'floor-state', floorDoc);
            await fsRepo.save(fsh.handle, null, 'gc-1', groupHeader, groupBody, null, { isGroup: true, groupId: 'gc-1' });
            const fromFs = await fsRepo.get(fsh.handle, 'TestChar', 'chat1');
            const fromFsGc = await fsRepo.get(fsh.handle, null, 'gc-1', { isGroup: true, groupId: 'gc-1' });

            const dbRepo = new ChatRepo({ engine: dbh.engine });
            await dbRepo.save(dbh.handle, 'TestChar', 'chat1', fromFs.header, fromFs.body, null);
            await dbRepo.setState(dbh.handle, 'TestChar', 'chat1', 'memory-graph', await fsRepo.getState(fsh.handle, 'TestChar', 'chat1', 'memory-graph'));
            await dbRepo.setState(dbh.handle, 'TestChar', 'chat1', 'floor-state', await fsRepo.getState(fsh.handle, 'TestChar', 'chat1', 'floor-state'));
            await dbRepo.save(dbh.handle, null, 'gc-1', fromFsGc.header, fromFsGc.body, null, { isGroup: true, groupId: 'gc-1' });

            const fromDb = await dbRepo.get(dbh.handle, 'TestChar', 'chat1');
            const fromDbGc = await dbRepo.get(dbh.handle, null, 'gc-1', { isGroup: true, groupId: 'gc-1' });
            expect(fromDb.body).toEqual(body);
            expect(typeof fromDb.integrity).toBe('string');
            expect(stripChatEngineMeta(fromDb)).toEqual(stripChatEngineMeta(fromFs));
            expect(await dbRepo.getState(dbh.handle, 'TestChar', 'chat1', 'memory-graph')).toEqual(mgDoc);
            expect(await dbRepo.getState(dbh.handle, 'TestChar', 'chat1', 'floor-state')).toEqual(floorDoc);
            expect(stripChatEngineMeta(fromDbGc)).toEqual(stripChatEngineMeta(fromFsGc));

            const fs2Repo = new ChatRepo({ engine: fsh2.engine });
            await fs2Repo.save(fsh2.handle, 'TestChar', 'chat1', fromDb.header, fromDb.body, null);
            await fs2Repo.save(fsh2.handle, null, 'gc-1', fromDbGc.header, fromDbGc.body, null, { isGroup: true, groupId: 'gc-1' });
            expect(stripChatEngineMeta(await fs2Repo.get(fsh2.handle, 'TestChar', 'chat1'))).toEqual(stripChatEngineMeta(fromFs));
            expect(stripChatEngineMeta(await fs2Repo.get(fsh2.handle, null, 'gc-1', { isGroup: true, groupId: 'gc-1' }))).toEqual(stripChatEngineMeta(fromFsGc));
        } finally {
            fsh.cleanup();
            fsh2.cleanup();
            await dbh.cleanup();
        }
    });
});

if (EXTERNAL_DB_ENGINES.length) {
    describe.each(EXTERNAL_DB_ENGINES)('round-trip SQLite ↔ $name ↔ SQLite', ({ make }) => {
        test('full per-user payload round-trips cleanly across SQLite and $name', async () => {
            const sqh = await makeSqlite();
            const dbh = await make();
            const sqh2 = await makeSqlite();
            try {
                const reposOf = (engine) => ({
                    settings: new SettingsRepo({ engine }),
                    preset: new PresetRepo({ engine }),
                    world: new WorldInfoRepo({ engine }),
                    group: new GroupRepo({ engine }),
                    stats: new StatsRepo({ engine }),
                    chat: new ChatRepo({ engine }),
                });
                const sq1 = reposOf(sqh.engine);
                const db = reposOf(dbh.engine);
                const sq2 = reposOf(sqh2.engine);

                const settingsDoc = { user_avatar: 'b.png', power_user: { fast: false }, list: [1, 'two', null, { deep: true }] };
                const presetDoc = { temperature: 0.5, max_new_tokens: 1024, presets: [{ name: 'x' }] };
                const presetState = { iteration_lib: { nodes: ['a', 'b'], cfg: { x: 1, y: null } } };
                const worldDoc = { name: 'W', entries: { '0': { content: 'a' }, '5': { content: 'b' } } };
                const groupDoc = { id: 'grp-1', name: 'Crew', members: ['a.png'], chats: ['gc-1'] };
                const statsDoc = { 'alice.png': { user_msg_count: 5 }, timestamp: 1700000000 };
                const chatHeader = { user_name: 'U', chat_metadata: { x: 1, note: '剧本' } };
                const chatBody = [{ name: 'U', mes: 'hi' }, { name: 'C', mes: 'hello', extra: { future: { tool: 'x' } } }];
                const chatState = { nodes: ['a', 'b'], anchors: [1, 2] };

                await sq1.settings.save(sqh.handle, settingsDoc);
                await sq1.preset.save(sqh.handle, 'textgenerationwebui', 'mypreset', presetDoc);
                await sq1.preset.setState(sqh.handle, 'textgenerationwebui', 'mypreset', 'iter_lib', presetState);
                await sq1.world.save(sqh.handle, 'W', worldDoc);
                await sq1.group.save(sqh.handle, 'grp-1', groupDoc);
                await sq1.stats.save(sqh.handle, statsDoc);
                await sq1.chat.save(sqh.handle, 'Char', 'c1', chatHeader, chatBody, null);
                await sq1.chat.setState(sqh.handle, 'Char', 'c1', 'memory-graph', chatState);

                const fromSq1Group = await sq1.group.get(sqh.handle, 'grp-1');
                const fromSq1Chat = await sq1.chat.get(sqh.handle, 'Char', 'c1');

                // SQLite -> External DB
                await db.settings.save(dbh.handle, await sq1.settings.get(sqh.handle));
                await db.preset.save(dbh.handle, 'textgenerationwebui', 'mypreset', await sq1.preset.get(sqh.handle, 'textgenerationwebui', 'mypreset'));
                await db.preset.setState(dbh.handle, 'textgenerationwebui', 'mypreset', 'iter_lib', await sq1.preset.getState(sqh.handle, 'textgenerationwebui', 'mypreset', 'iter_lib'));
                await db.world.save(dbh.handle, 'W', await sq1.world.get(sqh.handle, 'W'));
                await db.group.save(dbh.handle, 'grp-1', fromSq1Group);
                await db.stats.save(dbh.handle, await sq1.stats.get(sqh.handle));
                await db.chat.save(dbh.handle, 'Char', 'c1', fromSq1Chat.header, fromSq1Chat.body, null);
                await db.chat.setState(dbh.handle, 'Char', 'c1', 'memory-graph', await sq1.chat.getState(sqh.handle, 'Char', 'c1', 'memory-graph'));

                // External DB -> SQLite
                const fromDbChat = await db.chat.get(dbh.handle, 'Char', 'c1');
                await sq2.settings.save(sqh2.handle, await db.settings.get(dbh.handle));
                await sq2.preset.save(sqh2.handle, 'textgenerationwebui', 'mypreset', await db.preset.get(dbh.handle, 'textgenerationwebui', 'mypreset'));
                await sq2.preset.setState(sqh2.handle, 'textgenerationwebui', 'mypreset', 'iter_lib', await db.preset.getState(dbh.handle, 'textgenerationwebui', 'mypreset', 'iter_lib'));
                await sq2.world.save(sqh2.handle, 'W', await db.world.get(dbh.handle, 'W'));
                await sq2.group.save(sqh2.handle, 'grp-1', await db.group.get(dbh.handle, 'grp-1'));
                await sq2.stats.save(sqh2.handle, await db.stats.get(dbh.handle));
                await sq2.chat.save(sqh2.handle, 'Char', 'c1', fromDbChat.header, fromDbChat.body, null);
                await sq2.chat.setState(sqh2.handle, 'Char', 'c1', 'memory-graph', await db.chat.getState(dbh.handle, 'Char', 'c1', 'memory-graph'));

                expect(await sq2.settings.get(sqh2.handle)).toEqual(settingsDoc);
                expect(await sq2.preset.get(sqh2.handle, 'textgenerationwebui', 'mypreset')).toEqual(presetDoc);
                expect(await sq2.preset.getState(sqh2.handle, 'textgenerationwebui', 'mypreset', 'iter_lib')).toEqual(presetState);
                expect(await sq2.world.get(sqh2.handle, 'W')).toEqual(worldDoc);
                expect(await sq2.group.get(sqh2.handle, 'grp-1')).toEqual(fromSq1Group);
                expect(await sq2.stats.get(sqh2.handle)).toEqual(statsDoc);
                expect(stripChatEngineMeta(await sq2.chat.get(sqh2.handle, 'Char', 'c1'))).toEqual(stripChatEngineMeta(fromSq1Chat));
                expect(await sq2.chat.getState(sqh2.handle, 'Char', 'c1', 'memory-graph')).toEqual(chatState);
            } finally {
                sqh.cleanup();
                sqh2.cleanup();
                await dbh.cleanup();
            }
        });
    });
}

if (INCLUDE_SQLITE_BULK) {
    describe('round-trip: bulk fixture FS → SQLite', () => {
        test('full per-user payload (chats+state, settings, presets, world, group, stats) FS → SQLite', async () => {
            const fsh = await makeFs();
            const sqh = await makeSqlite();
            try {
                fs.mkdirSync(fsh.dirs.worlds, { recursive: true });
                fs.mkdirSync(fsh.dirs.groups, { recursive: true });
                fs.mkdirSync(fsh.dirs.groupChats, { recursive: true });

                const fsSettings = new SettingsRepo({ engine: fsh.engine });
                const fsPreset = new PresetRepo({ engine: fsh.engine });
                const fsWorld = new WorldInfoRepo({ engine: fsh.engine });
                const fsGroup = new GroupRepo({ engine: fsh.engine });
                const fsStats = new StatsRepo({ engine: fsh.engine });
                const fsChat = new ChatRepo({ engine: fsh.engine });

                await fsSettings.save(fsh.handle, { user_avatar: 'a.png', power_user: { theme: 'dark' } });
                await fsPreset.save(fsh.handle, 'openai', 'creative', { temperature: 0.7, top_p: 0.95 });
                await fsPreset.save(fsh.handle, 'openai', 'precise', { temperature: 0.3, max_tokens: 4096 });
                await fsPreset.save(fsh.handle, 'textgenerationwebui', 'local', { instruct_mode: 'mistral', context_size: 8192 });
                await fsPreset.setState(fsh.handle, 'openai', 'creative', 'iter_lib', { iter_lib: { nodes: ['n1'] } });
                await fsWorld.save(fsh.handle, 'Lore', { name: 'Lore', entries: { '0': { uid: 0, key: ['x'], content: 'y' } } });
                await fsGroup.save(fsh.handle, 'grp-1', { id: 'grp-1', name: 'Crew', members: ['a.png', 'b.png'], chats: ['gc-1', 'gc-2'] });
                await fsChat.save(fsh.handle, null, 'gc-1', { user_name: 'U' }, [{ mes: 'gm1', name: 'U' }], null, { isGroup: true, groupId: 'gc-1' });
                await fsChat.save(fsh.handle, null, 'gc-2', { user_name: 'U' }, [{ mes: 'gm2', name: 'U' }], null, { isGroup: true, groupId: 'gc-2' });
                await fsChat.save(fsh.handle, 'Alice', 'c1', { user_name: 'U', chat_metadata: { foo: 'bar' } }, [
                    { mes: 'hi', name: 'U', is_user: true },
                    { mes: 'hello', name: 'Alice', is_user: false },
                ], null);
                await fsChat.setState(fsh.handle, 'Alice', 'c1', 'memory-graph', { nodes: ['root'] });
                await fsChat.save(fsh.handle, 'Alice', 'c2', { user_name: 'U' }, [{ mes: 'two', name: 'U' }], null);
                await fsStats.save(fsh.handle, { 'alice.png': { user_msg_count: 5 }, timestamp: 1700000000 });

                const snapshot = {
                    settings: await fsSettings.get(fsh.handle),
                    presets: {
                        openaiCreative: await fsPreset.get(fsh.handle, 'openai', 'creative'),
                        openaiPrecise: await fsPreset.get(fsh.handle, 'openai', 'precise'),
                        textgenLocal: await fsPreset.get(fsh.handle, 'textgenerationwebui', 'local'),
                    },
                    presetState: await fsPreset.getState(fsh.handle, 'openai', 'creative', 'iter_lib'),
                    world: await fsWorld.get(fsh.handle, 'Lore'),
                    group: await fsGroup.get(fsh.handle, 'grp-1'),
                    stats: await fsStats.get(fsh.handle),
                    chatAliceC1: await fsChat.get(fsh.handle, 'Alice', 'c1'),
                    chatAliceC1Mg: await fsChat.getState(fsh.handle, 'Alice', 'c1', 'memory-graph'),
                    chatAliceC2: await fsChat.get(fsh.handle, 'Alice', 'c2'),
                    groupChatGc1: await fsChat.get(fsh.handle, null, 'gc-1', { isGroup: true, groupId: 'gc-1' }),
                    groupChatGc2: await fsChat.get(fsh.handle, null, 'gc-2', { isGroup: true, groupId: 'gc-2' }),
                };

                const sqSettings = new SettingsRepo({ engine: sqh.engine });
                const sqPreset = new PresetRepo({ engine: sqh.engine });
                const sqWorld = new WorldInfoRepo({ engine: sqh.engine });
                const sqGroup = new GroupRepo({ engine: sqh.engine });
                const sqStats = new StatsRepo({ engine: sqh.engine });
                const sqChat = new ChatRepo({ engine: sqh.engine });

                await sqSettings.save(sqh.handle, snapshot.settings);
                await sqPreset.save(sqh.handle, 'openai', 'creative', snapshot.presets.openaiCreative);
                await sqPreset.save(sqh.handle, 'openai', 'precise', snapshot.presets.openaiPrecise);
                await sqPreset.save(sqh.handle, 'textgenerationwebui', 'local', snapshot.presets.textgenLocal);
                await sqPreset.setState(sqh.handle, 'openai', 'creative', 'iter_lib', snapshot.presetState);
                await sqWorld.save(sqh.handle, 'Lore', snapshot.world);
                await sqGroup.save(sqh.handle, 'grp-1', snapshot.group);
                await sqStats.save(sqh.handle, snapshot.stats);
                await sqChat.save(sqh.handle, 'Alice', 'c1', snapshot.chatAliceC1.header, snapshot.chatAliceC1.body, null);
                await sqChat.setState(sqh.handle, 'Alice', 'c1', 'memory-graph', snapshot.chatAliceC1Mg);
                await sqChat.save(sqh.handle, 'Alice', 'c2', snapshot.chatAliceC2.header, snapshot.chatAliceC2.body, null);
                await sqChat.save(sqh.handle, null, 'gc-1', snapshot.groupChatGc1.header, snapshot.groupChatGc1.body, null, { isGroup: true, groupId: 'gc-1' });
                await sqChat.save(sqh.handle, null, 'gc-2', snapshot.groupChatGc2.header, snapshot.groupChatGc2.body, null, { isGroup: true, groupId: 'gc-2' });

                expect(await sqSettings.get(sqh.handle)).toEqual(snapshot.settings);
                expect(await sqPreset.get(sqh.handle, 'openai', 'creative')).toEqual(snapshot.presets.openaiCreative);
                expect(await sqPreset.get(sqh.handle, 'openai', 'precise')).toEqual(snapshot.presets.openaiPrecise);
                expect(await sqPreset.get(sqh.handle, 'textgenerationwebui', 'local')).toEqual(snapshot.presets.textgenLocal);
                expect(await sqPreset.getState(sqh.handle, 'openai', 'creative', 'iter_lib')).toEqual(snapshot.presetState);
                expect(await sqWorld.get(sqh.handle, 'Lore')).toEqual(snapshot.world);
                expect(await sqGroup.get(sqh.handle, 'grp-1')).toEqual(snapshot.group);
                expect(await sqStats.get(sqh.handle)).toEqual(snapshot.stats);
                expect(stripChatEngineMeta(await sqChat.get(sqh.handle, 'Alice', 'c1'))).toEqual(stripChatEngineMeta(snapshot.chatAliceC1));
                expect(await sqChat.getState(sqh.handle, 'Alice', 'c1', 'memory-graph')).toEqual(snapshot.chatAliceC1Mg);
                expect(stripChatEngineMeta(await sqChat.get(sqh.handle, 'Alice', 'c2'))).toEqual(stripChatEngineMeta(snapshot.chatAliceC2));
                expect(stripChatEngineMeta(await sqChat.get(sqh.handle, null, 'gc-1', { isGroup: true, groupId: 'gc-1' }))).toEqual(stripChatEngineMeta(snapshot.groupChatGc1));
                expect(stripChatEngineMeta(await sqChat.get(sqh.handle, null, 'gc-2', { isGroup: true, groupId: 'gc-2' }))).toEqual(stripChatEngineMeta(snapshot.groupChatGc2));
            } finally {
                fsh.cleanup();
                sqh.cleanup();
            }
        });
    });
}
