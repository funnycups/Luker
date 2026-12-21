import { jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Bash, InMemoryFs } from 'just-bash';

import { createLukerVfs } from '../../src/ai/vfs/index.js';
import {
    RESERVED_LEDGER_PREFIX,
    createTurnLedgerManager,
} from '../../src/ai/turn-ledger.js';
import { createCharacter, getCharacter } from '../../src/characters/service.js';
import { getChat, getChatState, saveChat } from '../../src/chats/service.js';
import { getPreset, getPresetState, savePreset } from '../../src/presets/service.js';
import { getSettings, saveSettings, flushSettingsBackups } from '../../src/settings/service.js';
import { flushChatBackups } from '../../src/chats/backups.js';
import { getWorldInfo, saveWorldInfo } from '../../src/worldinfo/service.js';
import { setSkillMemoryIndexInvalidator } from '../../src/skills/index-invalidation.js';
import {
    getNamedDocRepo,
    getStorageEngine,
    initStorage,
    setReadOnly,
} from '../../src/storage/index.js';
import { StorageReadOnlyError } from '../../src/storage/errors.js';
import { setDirtyListener } from '../../src/sync/in-progress-gate.js';
import { encodeBoundPresetStateKey } from '../../public/scripts/lib/bound-preset-state-key.js';
import { clearCapturedLogs, installLogCapture } from '../../src/log-capture.js';
import { startInspection, completeInspection, cleanupExpiredEntries } from '../../src/request-inspector.js';

function makeOwnerDirs(rootDir, handle) {
    const userRoot = path.join(rootDir, handle);
    const dirs = {
        root: userRoot,
        characters: path.join(userRoot, 'characters'),
        chats: path.join(userRoot, 'chats'),
        groupChats: path.join(userRoot, 'group chats'),
        groups: path.join(userRoot, 'groups'),
        worlds: path.join(userRoot, 'worlds'),
        openAI_Settings: path.join(userRoot, 'OpenAI Settings'),
        novelAI_Settings: path.join(userRoot, 'NovelAI Settings'),
        koboldAI_Settings: path.join(userRoot, 'KoboldAI Settings'),
        textGen_Settings: path.join(userRoot, 'TextGen Settings'),
        instruct: path.join(userRoot, 'instruct'),
        context: path.join(userRoot, 'context'),
        sysprompt: path.join(userRoot, 'sysprompt'),
        reasoning: path.join(userRoot, 'reasoning'),
        states: path.join(userRoot, 'states'),
        themes: path.join(userRoot, 'themes'),
        quickReplies: path.join(userRoot, 'QuickReplies'),
        movingUI: path.join(userRoot, 'movingUI'),
        backups: path.join(userRoot, 'backups'),
        extensions: path.join(userRoot, 'extensions'),
        skills: path.join(userRoot, 'skills'),
        cardApps: path.join(userRoot, 'card-apps'),
        thumbnailsAvatar: path.join(userRoot, 'thumbnails', 'avatar'),
    };
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    return dirs;
}

describe.each(['fs', 'sqlite'])('src/ai/vfs LukerVfs (%s engine)', (storageMode) => {
    let tempRoot;
    let fixturesRoot;
    let owner;
    let dirtyCalls;
    let skillInvalidations;
    let avatarName;

    beforeEach(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `luker-vfs-${storageMode}-`));
        fixturesRoot = path.join(tempRoot, '_fixtures');
        fs.mkdirSync(fixturesRoot, { recursive: true });

        const handle = 'vfs_tester';
        const directories = makeOwnerDirs(tempRoot, handle);
        owner = { handle, directories, isAdmin: true };

        await initStorage({
            mode: storageMode,
            directoriesByHandle: (h) => {
                if (h !== handle) throw new Error(`unexpected handle: ${h}`);
                return directories;
            },
        });

        dirtyCalls = [];
        setDirtyListener((info) => {
            dirtyCalls.push(info);
        });
        skillInvalidations = [];
        setSkillMemoryIndexInvalidator((h) => {
            skillInvalidations.push(h);
        });
        setReadOnly(false);

        await saveSettings(owner, {
            main_api: 'openai',
            power_user: {
                persona_description_lorebook: 'PersonaLore',
                persona_descriptions: {},
            },
            oai_settings: {
                preset_settings_openai: 'SharedPreset',
                temperature: 0.7,
            },
            world_info_settings: {
                world_info: {
                    globalSelect: ['GlobalLore'],
                    charLore: [],
                },
            },
            variables: {
                global: { greeting_count: 1 },
            },
            extension_settings: {
                regex: [
                    { id: 'r-global-1', scriptName: 'GlobalTrim', findRegex: '/foo/g', replaceString: 'bar', disabled: false },
                ],
                character_allowed_regex: [],
                preset_allowed_regex: {},
                connectionManager: { activeProfile: 'MainAPI' },
                workbench: { enabled: true },
            },
        }, { syncGate: false });

        await saveWorldInfo(owner, 'GlobalLore', {
            entries: {
                0: { uid: 0, key: ['dragon'], content: 'Ancient dragon lore', disable: false },
            },
            extensions: { tag: 'global' },
        }, { syncGate: false });

        await saveWorldInfo(owner, 'AliceWorld', {
            entries: {
                0: { uid: 0, key: ['castle'], content: 'Alice castle entry', disable: false },
                2: { uid: 2, key: ['sword'], content: 'Silver blade', disable: false },
            },
            extensions: { author: 'tester' },
        }, { syncGate: false });

        await saveWorldInfo(owner, 'PersonaLore', {
            entries: {
                0: { uid: 0, key: ['traveler'], content: 'Wanderer background', disable: false },
            },
        }, { syncGate: false });

        await savePreset(owner, 'openai', 'SharedPreset', {
            temperature: 0.7,
            prompts: [
                { identifier: 'main', name: 'Main Prompt', content: 'Global main', role: 'system', enabled: true },
                { identifier: 'chatHistory', name: 'Chat History', marker: true },
            ],
            prompt_order: [
                {
                    character_id: 100001,
                    order: [
                        { identifier: 'main', enabled: true },
                        { identifier: 'chatHistory', enabled: true },
                    ],
                },
            ],
            extensions: {
                regex_scripts: [
                    { id: 'r-global-preset', scriptName: 'GlobalPresetRegex', findRegex: '/gp/g', replaceString: 'GP' },
                ],
            },
        }, { syncGate: false });

        const created = await createCharacter(owner, {
            body: {
                ch_name: 'Alice',
                description: 'A brave knight.\nSecond line of description.',
                personality: 'Kind and sharp.',
                scenario: 'In the royal court.',
                first_mes: 'Greetings, traveler!',
                world: 'AliceWorld',
            },
            syncGate: false,
        });
        avatarName = created.avatarName;

        await saveChat(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'chat-1' }, {
            chatData: [
                {
                    user_name: 'User',
                    character_name: 'Alice',
                    chat_metadata: {
                        variables: { gold: 10 },
                        world_info: 'AliceWorld',
                    },
                },
                {
                    name: 'Alice',
                    is_user: false,
                    is_system: false,
                    mes: 'Welcome to the castle!',
                    swipes: ['Welcome to the castle!', 'Welcome back!'],
                    swipe_id: 0,
                    extra: {},
                },
                {
                    name: 'User',
                    is_user: true,
                    is_system: false,
                    mes: 'Hello Alice!',
                    extra: {},
                },
            ],
            force: true,
            checkIntegrity: false,
            syncGate: false,
        });

        dirtyCalls.length = 0;
        skillInvalidations.length = 0;
    });

    afterEach(async () => {
        setDirtyListener(null);
        setSkillMemoryIndexInvalidator(null);
        setReadOnly(false);
        clearCapturedLogs();
        cleanupExpiredEntries(Date.now() + 24 * 60 * 60 * 1000);
        try {
            await flushSettingsBackups(owner.directories.root);
        } catch {
            // ignore
        }
        try {
            flushChatBackups(owner.directories.backups);
        } catch {
            // ignore
        }
        try {
            getStorageEngine().close?.();
        } catch {
            // FsEngine has no close()
        }
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    function createVfs(overrides = {}) {
        const defaultTabContext = {
            tabId: 'tab-1',
            characterAvatar: avatarName,
            groupId: null,
            chatId: 'chat-1',
            isGroup: false,
            presetRef: {
                apiId: 'openai',
                name: 'SharedPreset',
                origin: { kind: 'global' },
            },
        };
        return createLukerVfs({
            owner,
            sessionId: 'sess-1',
            activeTabContext: defaultTabContext,
            ...overrides,
        });
    }

    test('character card, arbitrary extension keys, aux_worlds, character state, bound-presets & origin routing', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-char', tabId: 'tab-1' });
        const mutations = [];
        const vfs = createVfs({
            turnLedger: ledger,
            turnId: 'turn-char',
            onMutated: (ev) => mutations.push(ev),
        });

        // /character/catalog.json is RO
        const catalog = JSON.parse(await vfs.readFile('/character/catalog.json'));
        expect(catalog).toEqual(expect.arrayContaining([
            expect.objectContaining({ avatar: avatarName, name: 'Alice' }),
        ]));
        await expect(vfs.writeFile('/character/catalog.json', '[]')).rejects.toThrow(/EROFS/);

        // /character/current symlink
        const linkStat = await vfs.lstat('/character/current');
        expect(linkStat.isSymbolicLink).toBe(true);
        expect(await vfs.readlink('/character/current')).toBe(`/character/by-avatar/${avatarName}`);
        expect(await vfs.realpath('/character/current/card.json')).toBe(`/character/by-avatar/${avatarName}/card.json`);

        // Edit card.json: create arbitrary custom_plugin extension + delete another key
        const card = JSON.parse(await vfs.readFile('/character/current/card.json'));
        card.data.extensions.custom_plugin = { foo: 'bar', removable: 123 };
        card.description = 'Updated description.';
        card.data.description = 'Updated description.';
        await vfs.writeFile('/character/current/card.json', JSON.stringify(card, null, 2));

        const cardAfterAdd = JSON.parse(await vfs.readFile('/character/current/card.json'));
        expect(cardAfterAdd.data.extensions.custom_plugin).toEqual({ foo: 'bar', removable: 123 });
        expect(cardAfterAdd.avatar).toBe(avatarName);

        // Delete key inside custom_plugin
        delete cardAfterAdd.data.extensions.custom_plugin.removable;
        await vfs.writeFile('/character/current/card.json', JSON.stringify(cardAfterAdd, null, 2));
        const persistedCard = await getCharacter(owner, avatarName);
        expect(persistedCard.data.extensions.custom_plugin).toEqual({ foo: 'bar' });
        expect('removable' in persistedCard.data.extensions.custom_plugin).toBe(false);

        // aux_worlds.json writes settings.world_info_settings.world_info.charLore[]
        const stem = avatarName.replace(/\.png$/i, '');
        expect(JSON.parse(await vfs.readFile('/character/current/aux_worlds.json'))).toEqual({ extraBooks: [] });
        await vfs.writeFile('/character/current/aux_worlds.json', JSON.stringify({ extraBooks: ['GlobalLore', 'PersonaLore'] }));
        const liveSettings = await getSettings(owner);
        expect(liveSettings.world_info_settings.world_info.charLore).toEqual([
            { name: stem, extraBooks: ['GlobalLore', 'PersonaLore'] },
        ]);

        // Character state create / list / delete
        await vfs.writeFile('/character/current/state/custom_ns.json', JSON.stringify({ hp: 100 }));
        expect(await vfs.readdir('/character/current/state')).toContain('custom_ns.json');
        expect(JSON.parse(await vfs.readFile('/character/current/state/custom_ns.json'))).toEqual({ hp: 100 });
        await vfs.rm('/character/current/state/custom_ns.json');
        expect(await vfs.exists('/character/current/state/custom_ns.json')).toBe(false);

        // Bound preset with same name as global preset ("SharedPreset") + state hashing + origin routing (Review Focus #4)
        await vfs.writeFile('/character/current/bound-presets/SharedPreset.json', JSON.stringify({
            temperature: 1.25,
            prompts: [
                { identifier: 'main', name: 'Main', content: 'Bound main', role: 'system', enabled: true },
                { identifier: 'extra_bound', name: 'Extra', content: 'Extra bound prompt', role: 'system', enabled: true },
            ],
            prompt_order: [
                { character_id: 100001, order: [{ identifier: 'main', enabled: true }] },
            ],
            extensions: {
                regex_scripts: [
                    { id: 'r-bound-1', scriptName: 'BoundRegex', findRegex: '/bp/g', replaceString: 'BP' },
                ],
            },
        }));

        const boundPreset = JSON.parse(await vfs.readFile('/character/current/bound-presets/SharedPreset.json'));
        expect(boundPreset.temperature).toBe(1.25);
        expect(boundPreset.prompt_order[0].order.map(e => e.identifier)).toEqual(['main', 'extra_bound']);

        // Bound preset state stored under __lc__.* key and excluded from /preset/state/openai/
        await vfs.writeFile('/character/current/bound-preset-state/SharedPreset/tracker.json', JSON.stringify({ stage: 2 }));
        expect(JSON.parse(await vfs.readFile('/character/current/bound-preset-state/SharedPreset/tracker.json'))).toEqual({ stage: 2 });
        const encodedKey = encodeBoundPresetStateKey(avatarName, 'SharedPreset');
        expect(await getPresetState(owner, 'openai', encodedKey, 'tracker')).toEqual({ stage: 2 });

        const globalPresetStateDirs = await vfs.readdir('/preset/state/openai');
        expect(globalPresetStateDirs.some(name => name.startsWith('__lc__.'))).toBe(false);

        // When activeTabContext.presetRef.origin.kind === 'character', /preset/current.json and /settings/regex/preset.json route to bound preset!
        const boundVfs = createVfs({
            activeTabContext: {
                tabId: 'tab-1',
                characterAvatar: avatarName,
                groupId: null,
                chatId: 'chat-1',
                isGroup: false,
                presetRef: {
                    apiId: 'openai',
                    name: 'SharedPreset',
                    origin: { kind: 'character', avatar: avatarName },
                },
            },
        });
        expect(await boundVfs.readlink('/preset/current.json')).toBe(`/character/by-avatar/${avatarName}/bound-presets/SharedPreset.json`);
        const currentBoundDoc = JSON.parse(await boundVfs.readFile('/preset/current.json'));
        expect(currentBoundDoc.temperature).toBe(1.25);
        const boundPresetRegex = JSON.parse(await boundVfs.readFile('/settings/regex/preset.json'));
        expect(boundPresetRegex.map(r => r.id)).toEqual(['r-bound-1']);

        // Global preset was untouched
        const globalPresetDoc = await getPreset(owner, 'openai', 'SharedPreset');
        expect(globalPresetDoc.temperature).toBe(0.7);

        // Renaming bound preset cascades __lc__.* preset state keys
        await vfs.mv('/character/current/bound-presets/SharedPreset.json', '/character/current/bound-presets/RenamedPreset.json');
        expect(await vfs.exists('/character/current/bound-presets/SharedPreset.json')).toBe(false);
        expect(await vfs.exists('/character/current/bound-presets/RenamedPreset.json')).toBe(true);
        expect(await getPresetState(owner, 'openai', encodedKey, 'tracker')).toBeNull();
        const renamedKey = encodeBoundPresetStateKey(avatarName, 'RenamedPreset');
        expect(await getPresetState(owner, 'openai', renamedKey, 'tracker')).toEqual({ stage: 2 });

        // Deleting renamed bound preset cascades __lc__.* preset state cleanup
        await vfs.rm('/character/current/bound-presets/RenamedPreset.json');
        expect(await vfs.exists('/character/current/bound-presets/RenamedPreset.json')).toBe(false);
        expect(await getPresetState(owner, 'openai', renamedKey, 'tracker')).toBeNull();

        // Ledger records aux_worlds under settings:world_info_char_lore separate from card:<avatar>
        const summary = await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-char' });
        const resourceIds = summary.changes.map(c => c.resourceId);
        expect(resourceIds).toContain(`card:${avatarName}`);
        expect(resourceIds).toContain('settings:world_info_char_lore');
        expect(mutations.some(m => m.domain === 'character')).toBe(true);
    });

    test('preset prompts <-> prompt_order[100001] auto-sync on add and remove', async () => {
        const vfs = createVfs();
        const preset = JSON.parse(await vfs.readFile('/preset/openai/SharedPreset.json'));
        preset.prompts.push({
            identifier: 'style_guide',
            name: 'Style Guide',
            content: 'Write vividly.',
            role: 'system',
            enabled: true,
        });
        await vfs.writeFile('/preset/openai/SharedPreset.json', JSON.stringify(preset, null, 2));

        let saved = await getPreset(owner, 'openai', 'SharedPreset');
        expect(saved.prompt_order.find(g => g.character_id === 100001).order.map(o => o.identifier))
            .toEqual(['main', 'chatHistory', 'style_guide']);

        // Removing an entry from prompts[] removes it from prompt_order[100001]
        saved.prompts = saved.prompts.filter(p => p.identifier !== 'style_guide');
        await vfs.writeFile('/preset/openai/SharedPreset.json', JSON.stringify(saved, null, 2));
        saved = await getPreset(owner, 'openai', 'SharedPreset');
        expect(saved.prompt_order.find(g => g.character_id === 100001).order.map(o => o.identifier))
            .toEqual(['main', 'chatHistory']);
    });

    test('worldbooks bound symlinks, new.json alias normalization without zombie keys, and book.json per-entry ledger decomposition', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-wb', tabId: 'tab-1' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-wb' });

        // bound.json and bound/ symlinks
        const boundInfo = JSON.parse(await vfs.readFile('/worldbooks/bound.json'));
        expect(boundInfo.global).toContain('GlobalLore');
        expect(boundInfo.primaryCard).toBe('AliceWorld');
        expect(boundInfo.ordered).toEqual(expect.arrayContaining(['GlobalLore', 'AliceWorld', 'PersonaLore']));

        const boundEntries = await vfs.readdir('/worldbooks/bound');
        expect(boundEntries).toEqual(expect.arrayContaining(['GlobalLore', 'AliceWorld']));
        expect(await vfs.readlink('/worldbooks/bound/AliceWorld')).toBe('../all/AliceWorld');

        // Read through symlink
        const castleEntry = JSON.parse(await vfs.readFile('/worldbooks/bound/AliceWorld/entries/0.json'));
        expect(castleEntry.content).toBe('Alice castle entry');

        // Create entries/new.json -> allocates next integer uid (3) and normalizes aliases without leaving zombie keys
        await vfs.writeFile('/worldbooks/all/AliceWorld/entries/new.json', JSON.stringify({
            key: ['shield'],
            content: 'Aegis shield',
            enabled: true,
            selective_logic: 1,
            exclude_recursion: true,
            prevent_recursion: true,
            delay_until_recursion: 2,
        }));

        const bookAfterNew = await getWorldInfo(owner, 'AliceWorld');
        const createdEntry = bookAfterNew.entries['3'];
        expect(createdEntry).toBeDefined();
        expect(createdEntry.uid).toBe(3);
        expect(createdEntry.disable).toBe(false);
        expect(createdEntry.selectiveLogic).toBe(1);
        expect(createdEntry.excludeRecursion).toBe(true);
        expect(createdEntry.preventRecursion).toBe(true);
        expect(createdEntry.delayUntilRecursion).toBe(2);
        expect('enabled' in createdEntry).toBe(false);
        expect('selective_logic' in createdEntry).toBe(false);
        expect('exclude_recursion' in createdEntry).toBe(false);
        expect('prevent_recursion' in createdEntry).toBe(false);
        expect('delay_until_recursion' in createdEntry).toBe(false);

        // Batch edit book.json -> modifies uid 0 and uid 2, leaves uid 3 unchanged -> decomposes into per-entry ledger records
        const fullBook = JSON.parse(await vfs.readFile('/worldbooks/all/AliceWorld/book.json'));
        fullBook.entries['0'].content = 'Updated castle entry';
        fullBook.entries['2'].enabled = false;
        await vfs.writeFile('/worldbooks/all/AliceWorld/book.json', JSON.stringify(fullBook, null, 2));

        const persistedBook = await getWorldInfo(owner, 'AliceWorld');
        expect(persistedBook.entries['2'].disable).toBe(true);
        expect('enabled' in persistedBook.entries['2']).toBe(false);

        const summary = await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-wb' });
        const ids = summary.changes.map(c => c.resourceId).sort();
        expect(ids).toEqual([
            'wb_entry:AliceWorld#0',
            'wb_entry:AliceWorld#2',
            'wb_entry:AliceWorld#3',
        ]);
    });

    test('chat floors, metadata, floor-state single-write log-only, 0-floor EINVAL, and memory-graph watermarks', async () => {
        const mutations = [];
        const vfs = createVfs({ onMutated: (ev) => mutations.push(ev) });

        // metadata.json
        const meta = JSON.parse(await vfs.readFile('/chat/metadata.json'));
        expect(meta.variables.gold).toBe(10);
        meta.variables.gold = 25;
        await vfs.writeFile('/chat/metadata.json', JSON.stringify(meta));
        const liveChat = await getChat(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'chat-1' });
        expect(liveChat.header.chat_metadata.variables.gold).toBe(25);

        // floors.jsonl is RO
        const jsonl = await vfs.readFile('/chat/floors.jsonl');
        expect(jsonl.trim().split('\n')).toHaveLength(2);
        await expect(vfs.writeFile('/chat/floors.jsonl', '')).rejects.toThrow(/EROFS/);

        // floors/0.json edit
        const floor0 = JSON.parse(await vfs.readFile('/chat/floors/0.json'));
        floor0.mes = 'Welcome to the grand castle!';
        await vfs.writeFile('/chat/floors/0.json', JSON.stringify(floor0));
        expect((await getChat(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'chat-1' })).body[0].mes)
            .toBe('Welcome to the grand castle!');

        // Plain chat state works
        await vfs.writeFile('/chat/state/plain_ns.json', JSON.stringify({ counter: 1 }));
        expect(await vfs.readdir('/chat/state')).toContain('plain_ns.json');

        // Floor-state single-write log-only contract (Review Focus #2)
        await vfs.writeFile('/chat/floor-state/rpg_stats.json', JSON.stringify({ hp: 80, mp: 40 }));
        const chatTarget = { isGroup: false, avatarUrl: avatarName, fileName: 'chat-1' };
        expect(await getChatState(owner, chatTarget, 'rpg_stats')).toBeNull();
        const rawLog = await getChatState(owner, chatTarget, 'rpg_stats__floor_log');
        expect(rawLog).toBeDefined();
        expect(Array.isArray(rawLog.commits)).toBe(true);
        expect(rawLog.commits).toHaveLength(1);
        expect(rawLog.commits[0].floor).toBe(1);
        expect(JSON.parse(await vfs.readFile('/chat/floor-state/rpg_stats.json'))).toEqual({ hp: 80, mp: 40 });

        // /chat/state/ hides *__floor_log and refuses raw write when <ns>__floor_log exists
        const stateListing = await vfs.readdir('/chat/state');
        expect(stateListing.some(f => f.includes('__floor_log'))).toBe(false);
        await expect(vfs.writeFile('/chat/state/rpg_stats.json', JSON.stringify({ hp: 999 })))
            .rejects.toThrow(/EINVAL.*floor-state\/rpg_stats\.json/);

        // 0-floor chat rejects /chat/floor-state/<ns>.json with EINVAL
        await saveChat(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'empty-chat' }, {
            chatData: [{ user_name: 'User', character_name: 'Alice', chat_metadata: {} }],
            force: true,
            checkIntegrity: false,
            syncGate: false,
        });
        const emptyChatVfs = createVfs({
            activeTabContext: {
                tabId: 'tab-1',
                characterAvatar: avatarName,
                groupId: null,
                chatId: 'empty-chat',
                isGroup: false,
                presetRef: null,
            },
        });
        await expect(emptyChatVfs.writeFile('/chat/floor-state/rpg_stats.json', JSON.stringify({ hp: 10 })))
            .rejects.toThrow(/EINVAL/);

        // Memory Graph nodes & edges write to memory_graph__floor_log preserving nodeSeq/seqCounter watermarks
        await vfs.writeFile('/memory-graph/nodes/n_5.json', JSON.stringify({
            id: 'n_5',
            type: 'fact',
            title: 'Royal Decree',
            seqTo: 7,
            fields: { summary: 'The king summoned Alice.' },
        }));
        await vfs.writeFile('/memory-graph/edges.json', JSON.stringify([
            { from: 'n_5', to: 'n_5', type: 'relates_to' },
        ]));

        expect(await getChatState(owner, chatTarget, 'memory_graph')).toBeNull();
        const overview = JSON.parse(await vfs.readFile('/memory-graph/overview.json'));
        expect(overview.nodeCount).toBe(1);
        expect(overview.edgeCount).toBe(1);
        expect(overview.nodeSeq).toBeGreaterThanOrEqual(5);
        expect(overview.seqCounter).toBeGreaterThanOrEqual(7);
        expect(mutations).toEqual(expect.arrayContaining([
            expect.objectContaining({
                domain: 'memory_graph',
                meta: expect.objectContaining({ upsertedNodeIds: ['n_5'], deletedNodeIds: [] }),
            }),
        ]));

        // Delete node preserves high watermarks and emits deletedNodeIds
        await vfs.rm('/memory-graph/nodes/n_5.json');
        const overviewAfterDelete = JSON.parse(await vfs.readFile('/memory-graph/overview.json'));
        expect(overviewAfterDelete.nodeCount).toBe(0);
        expect(overviewAfterDelete.nodeSeq).toBeGreaterThanOrEqual(5);
        expect(overviewAfterDelete.seqCounter).toBeGreaterThanOrEqual(7);
        expect(mutations).toEqual(expect.arrayContaining([
            expect.objectContaining({
                domain: 'memory_graph',
                meta: expect.objectContaining({ deletedNodeIds: ['n_5'] }),
            }),
        ]));
    });

    test('settings mounts, new extension creation, secrets exclusion, and turn ledger hiding', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-hide', tabId: 'tab-1' });
        ledger.recordMutation(owner, {
            turnId: 'turn-hide',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { greeting_count: 1 } },
            readAfter: { existed: true, value: { greeting_count: 2 } },
        });
        await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-hide' });

        const vfs = createVfs({
            pageRpc: async (action) => {
                if (action === 'read_plugin_regex') return [{ id: 'plugin-rx', scriptName: 'PluginRule' }];
                return null;
            },
        });

        // secrets.json is never mounted
        expect(await vfs.exists('/settings/secrets.json')).toBe(false);
        await expect(vfs.readFile('/settings/secrets.json')).rejects.toThrow(/ENOENT/);
        await expect(vfs.writeFile('/settings/secrets.json', '{}')).rejects.toThrow(/ENOENT|EROFS|EACCES/);

        // __luker_ai_turn_* hidden in /settings/global-state/
        await vfs.writeFile('/settings/global-state/user_notes.json', JSON.stringify({ hello: 'world' }));
        const gsEntries = await vfs.readdir('/settings/global-state');
        expect(gsEntries).toEqual(['user_notes.json']);
        expect(gsEntries.some(f => f.startsWith(RESERVED_LEDGER_PREFIX))).toBe(false);
        await expect(vfs.readFile(`/settings/global-state/${RESERVED_LEDGER_PREFIX}turn-hide.json`))
            .rejects.toThrow(/ENOENT/);
        await expect(vfs.writeFile(`/settings/global-state/${RESERVED_LEDGER_PREFIX}hack.json`, '{}'))
            .rejects.toThrow(/EACCES|EINVAL/);

        // Create brand-new extension setting key
        await vfs.writeFile('/settings/extensions/my_new_ext.json', JSON.stringify({ enabled: true, mode: 'fast' }));
        expect(JSON.parse(await vfs.readFile('/settings/extensions/my_new_ext.json'))).toEqual({ enabled: true, mode: 'fast' });
        const settingsAfter = await getSettings(owner);
        expect(settingsAfter.extension_settings.my_new_ext).toEqual({ enabled: true, mode: 'fast' });

        // Regex mounts
        const allowlist = JSON.parse(await vfs.readFile('/settings/regex/allowlist.json'));
        expect(allowlist).toEqual({ character_allowed_regex: [], preset_allowed_regex: {} });
        allowlist.character_allowed_regex.push(avatarName);
        await vfs.writeFile('/settings/regex/allowlist.json', JSON.stringify(allowlist));
        expect((await getSettings(owner)).extension_settings.character_allowed_regex).toEqual([avatarName]);

        const pluginRegex = JSON.parse(await vfs.readFile('/settings/regex/plugin.json'));
        expect(pluginRegex).toEqual([{ id: 'plugin-rx', scriptName: 'PluginRule' }]);
        await expect(vfs.writeFile('/settings/regex/plugin.json', '[]')).rejects.toThrow(/EROFS/);

        // Global variables & power_user & chat_completion & connections
        await vfs.writeFile('/settings/global_variables.json', JSON.stringify({ greeting_count: 9 }));
        expect((await getSettings(owner)).variables.global).toEqual({ greeting_count: 9 });
        const conns = JSON.parse(await vfs.readFile('/settings/connections.json'));
        expect(conns.main_api).toBe('openai');
        expect(conns.connectionManager).toEqual({ activeProfile: 'MainAPI' });
    });

    test('skills (system RO + user 4 scopes), runtime views, changelog exclusion, traversal guard, and multi-user server.log EACCES', async () => {
        // Prepare fixture dirs for system skills, docs, scripts, and outside secret file
        const sysSkillsDir = path.join(fixturesRoot, 'system-skills');
        fs.mkdirSync(path.join(sysSkillsDir, 'luker-test-skill'), { recursive: true });
        fs.writeFileSync(path.join(sysSkillsDir, 'luker-test-skill', 'SKILL.md'), '---\nname: luker-test-skill\ndescription: Test built-in skill\n---\nBody\n');

        const docsDir = path.join(fixturesRoot, 'docs');
        fs.mkdirSync(path.join(docsDir, 'zh-CN'), { recursive: true });
        fs.mkdirSync(path.join(docsDir, 'zh-TW'), { recursive: true });
        fs.mkdirSync(path.join(docsDir, 'superpowers'), { recursive: true });
        fs.mkdirSync(path.join(docsDir, '.vitepress'), { recursive: true });
        fs.writeFileSync(path.join(docsDir, 'guide.md'), '# Guide\n');
        fs.writeFileSync(path.join(docsDir, 'changelog.md'), '# Changelog\n');
        fs.writeFileSync(path.join(docsDir, 'zh-CN', 'changelog.md'), '# 更新日志\n');
        fs.writeFileSync(path.join(docsDir, 'zh-TW', 'changelog.md'), '# 更新日誌\n');
        fs.writeFileSync(path.join(docsDir, 'superpowers', 'spec.md'), '# Secret spec\n');
        fs.writeFileSync(path.join(docsDir, '.vitepress', 'config.ts'), 'export default {};\n');

        const outsideFile = path.join(fixturesRoot, 'outside.txt');
        fs.writeFileSync(outsideFile, 'SHOULD_NOT_ESCAPE');
        try {
            fs.symlinkSync(outsideFile, path.join(docsDir, 'escape-link.md'));
        } catch {
            // Skip symlink creation if platform forbids it
        }

        const scriptsDir = path.join(fixturesRoot, 'scripts');
        fs.mkdirSync(scriptsDir, { recursive: true });
        fs.writeFileSync(path.join(scriptsDir, 'app.js'), 'export const ok = true;\n');

        // Seed Request Inspector entries: one normal, one newer workbench-agent
        const mockReqNormal = {
            user: { profile: { handle: owner.handle } },
            headers: { 'x-luker-request-source': 'main-chat' },
            body: {
                chat_completion_source: 'openai',
                model: 'gpt-test',
                messages: [{ role: 'user', content: 'Hi' }],
            },
        };
        startInspection(mockReqNormal);
        const normalId = mockReqNormal.__inspectorId;
        completeInspection(mockReqNormal, {
            choices: [{ message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });

        const mockReqWb = {
            user: { profile: { handle: owner.handle } },
            headers: { 'x-luker-request-source': 'workbench-agent' },
            body: {
                chat_completion_source: 'openai',
                model: 'gpt-wb',
                messages: [{ role: 'user', content: 'Debug' }],
            },
        };
        startInspection(mockReqWb);
        completeInspection(mockReqWb, {
            choices: [{ message: { role: 'assistant', content: 'Checking...' }, finish_reason: 'stop' }],
        });

        // Seed server log
        installLogCapture();
        console.info('vfs-test-server-log-line');

        // Missing systemSkillsDir gracefully returns []
        const emptySysVfs = createVfs({ systemSkillsDir: path.join(fixturesRoot, 'does-not-exist') });
        expect(await emptySysVfs.readdir('/skills/system')).toEqual([]);

        const vfs = createVfs({
            systemSkillsDir: sysSkillsDir,
            docsDir,
            scriptsDir,
            enableUserAccounts: true,
        });

        // /skills/system is RO
        expect(await vfs.readdir('/skills/system')).toEqual(['luker-test-skill']);
        expect(await vfs.readFile('/skills/system/luker-test-skill/SKILL.md')).toContain('luker-test-skill');
        await expect(vfs.writeFile('/skills/system/luker-test-skill/SKILL.md', 'nope')).rejects.toThrow(/EROFS/);

        // /skills/user across all 4 scopes
        const skillTargets = [
            '/skills/user/global/my-global/SKILL.md',
            '/skills/user/preset/SharedPreset/my-preset-skill/SKILL.md',
            '/skills/user/orch-preset/spec/SharedPreset/my-orch-skill/SKILL.md',
            `/skills/user/character/${avatarName}/my-char-skill/SKILL.md`,
        ];
        for (const skillPath of skillTargets) {
            const skillName = path.basename(path.dirname(skillPath));
            const md = `---\nname: ${skillName}\ndescription: Skill ${skillName}\n---\nInitial body\n`;
            await vfs.writeFile(skillPath, md);
            expect(await vfs.readFile(skillPath)).toBe(md);
            const updatedMd = `---\nname: ${skillName}\ndescription: Skill ${skillName}\n---\nUpdated body\n`;
            await vfs.writeFile(skillPath, updatedMd);
            expect(await vfs.readFile(skillPath)).toBe(updatedMd);
        }
        expect(skillInvalidations.length).toBeGreaterThanOrEqual(4);
        await vfs.rm('/skills/user/global/my-global/SKILL.md');
        expect(await vfs.exists('/skills/user/global/my-global/SKILL.md')).toBe(false);

        // /runtime/requests/latest skips workbench-agent
        expect(await vfs.readlink('/runtime/requests/latest')).toBe(`./${normalId}`);
        const latestMeta = JSON.parse(await vfs.readFile('/runtime/requests/latest/meta.json'));
        expect(latestMeta.id).toBe(normalId);
        expect(await vfs.readFile('/runtime/requests/latest/reply.md')).toContain('Hello!');

        // /runtime/docs excludes changelog.md & superpowers & .vitepress, and blocks traversal/symlink escape
        const rootDocs = await vfs.readdir('/runtime/docs');
        expect(rootDocs).toContain('guide.md');
        expect(rootDocs).not.toContain('changelog.md');
        expect(rootDocs).not.toContain('superpowers');
        expect(rootDocs).not.toContain('.vitepress');
        await expect(vfs.readFile('/runtime/docs/changelog.md')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/runtime/docs/zh-CN/changelog.md')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/runtime/docs/zh-TW/changelog.md')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/runtime/docs/escape-link.md')).rejects.toThrow(/ENOENT|EACCES/);
        await expect(vfs.readFile('/runtime/docs/../outside.txt')).rejects.toThrow(/ENOENT/);

        // /runtime/code/scripts works RO
        expect(await vfs.readFile('/runtime/code/scripts/app.js')).toContain('export const ok = true');
        await expect(vfs.writeFile('/runtime/code/scripts/app.js', 'hack')).rejects.toThrow(/EROFS/);

        // Admin can read /runtime/logs/server.log; non-admin in multi-user mode gets EACCES
        expect(await vfs.readFile('/runtime/logs/server.log')).toContain('vfs-test-server-log-line');

        const nonAdminVfs = createVfs({
            owner: { ...owner, isAdmin: false },
            enableUserAccounts: true,
        });
        await expect(nonAdminVfs.readFile('/runtime/logs/server.log')).rejects.toThrow(/EACCES/);
    });

    test('0-byte/malformed JSON EINVAL guard, read-only guard vs /scratch, just-bash integration, and turnLedger revert round-trip', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-guard', tabId: 'tab-1' });
        const scratchFs = new InMemoryFs();
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-guard', scratchFs });

        // Review Focus #1: 0-byte & bad JSON fail with EINVAL without mutating storage or recording ledger
        await expect(vfs.writeFile('/preset/openai/SharedPreset.json', '')).rejects.toThrow(/EINVAL/);
        await expect(vfs.writeFile('/preset/openai/SharedPreset.json', '{ bad json')).rejects.toThrow(/EINVAL/);
        expect((await getPreset(owner, 'openai', 'SharedPreset')).temperature).toBe(0.7);
        expect(dirtyCalls).toHaveLength(0);

        // Read-only mode blocks persistent writes with StorageReadOnlyError, allows /scratch & /tmp with 0 dirtyCalls
        setReadOnly(true);
        await expect(vfs.writeFile('/settings/global_variables.json', JSON.stringify({ greeting_count: 42 })))
            .rejects.toBeInstanceOf(StorageReadOnlyError);
        await vfs.writeFile('/scratch/note.txt', 'ephemeral');
        expect(await vfs.readFile('/tmp/note.txt')).toBe('ephemeral');
        expect(dirtyCalls).toHaveLength(0);
        setReadOnly(false);

        // Real just-bash pipeline over LukerVfs
        const bash = new Bash({ fs: vfs });
        const bashRes = await bash.exec('jq -r ".entries[\\"0\\"].content" /worldbooks/bound/AliceWorld/book.json');
        expect(bashRes.exitCode).toBe(0);
        expect(bashRes.stdout.trim()).toBe('Alice castle entry');

        // Mutate multiple carriers in one turn, finalize, then revertTurn through vfs.readResourceState/applyResourceState
        const preset = JSON.parse(await vfs.readFile('/preset/openai/SharedPreset.json'));
        preset.temperature = 1.4;
        await vfs.writeFile('/preset/openai/SharedPreset.json', JSON.stringify(preset, null, 2));

        await vfs.writeFile('/settings/extensions/temp_ext.json', JSON.stringify({ flag: true }));
        await vfs.writeFile('/chat/floor-state/quest.json', JSON.stringify({ step: 1 }));
        await vfs.writeFile('/skills/user/global/revert-me/SKILL.md', '---\nname: revert-me\ndescription: Temporary skill\n---\nHello\n');

        const summary = await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-guard' });
        expect(summary.changes.length).toBeGreaterThanOrEqual(4);

        const revertOutcome = await ledger.revertTurn(owner, {
            turnId: 'turn-guard',
            readResourceState: (record) => vfs.readResourceState(record),
            applyResourceState: (params) => vfs.applyResourceState(params),
        });
        expect(revertOutcome.ok).toBe(true);
        expect(revertOutcome.conflicts).toEqual([]);

        expect((await getPreset(owner, 'openai', 'SharedPreset')).temperature).toBe(0.7);
        expect((await getSettings(owner)).extension_settings.temp_ext).toBeUndefined();
        expect(await getChatState(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'chat-1' }, 'quest__floor_log')).toBeNull();
        expect(await vfs.exists('/skills/user/global/revert-me/SKILL.md')).toBe(false);
    });

    test('review fixes: root card edits, existing entry snake_case aliases, preset lorebook bound view, dual-view decomposition, and # in ResourceIds', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-fixes-1', tabId: 'tab-1' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-fixes-1' });

        // Finding 1: editing ONLY root card.description and card.name without touching card.data.* persists cleanly
        await vfs.writeFile('/character/current/bound-presets/Bound #1.json', JSON.stringify({
            temperature: 0.9,
            openai_model: 'should-be-stripped',
            custom_url: 'https://example.invalid',
            prompts: [],
        }));
        const rawBound = JSON.parse(await vfs.readFile('/character/current/bound-presets/Bound #1.json'));
        expect(rawBound.openai_model).toBeUndefined();
        expect(rawBound.custom_url).toBeUndefined();

        const card = JSON.parse(await vfs.readFile('/character/current/card.json'));
        // Finding 6: card.json excludes chat_completion_preset
        expect(card.data?.extensions?.luker?.chat_completion_preset).toBeUndefined();
        card.description = 'Root-only description update';
        card.name = 'Alice Prime';
        await vfs.writeFile('/character/current/card.json', JSON.stringify(card, null, 2));

        const cardAfter = JSON.parse(await vfs.readFile('/character/current/card.json'));
        expect(cardAfter.description).toBe('Root-only description update');
        expect(cardAfter.data.description).toBe('Root-only description update');
        expect(cardAfter.name).toBe('Alice Prime');
        expect(cardAfter.data.name).toBe('Alice Prime');
        // Bound preset was preserved when writing card.json
        expect(await vfs.exists('/character/current/bound-presets/Bound #1.json')).toBe(true);

        // Finding 3: snake_case alias edit on an EXISTING worldbook entry updates canonical camelCase fields
        await saveWorldInfo(owner, 'Lore #1', {
            entries: {
                0: {
                    uid: 0,
                    key: ['relic'],
                    content: 'Old relic',
                    disable: false,
                    selectiveLogic: 0,
                    excludeRecursion: false,
                },
            },
        }, { syncGate: false });
        const existingEntry = JSON.parse(await vfs.readFile('/worldbooks/all/Lore #1/entries/0.json'));
        existingEntry.selective_logic = 2;
        existingEntry.exclude_recursion = true;
        await vfs.writeFile('/worldbooks/all/Lore #1/entries/0.json', JSON.stringify(existingEntry, null, 2));
        const updatedEntry = (await getWorldInfo(owner, 'Lore #1')).entries['0'];
        expect(updatedEntry.selectiveLogic).toBe(2);
        expect(updatedEntry.excludeRecursion).toBe(true);
        expect('selective_logic' in updatedEntry).toBe(false);
        expect('exclude_recursion' in updatedEntry).toBe(false);

        // Finding 4: preset-linked lorebook appears in /worldbooks/bound.json and /worldbooks/bound/
        await saveWorldInfo(owner, 'PresetLore', {
            entries: { 0: { uid: 0, key: ['preset_key'], content: 'From preset', disable: false } },
        }, { syncGate: false });
        const presetDoc = JSON.parse(await vfs.readFile('/preset/openai/SharedPreset.json'));
        presetDoc.extensions.preset_lorebook = { version: 1, name: 'PresetLore', data: { entries: {} } };
        await vfs.writeFile('/preset/openai/SharedPreset.json', JSON.stringify(presetDoc, null, 2));
        const boundView = JSON.parse(await vfs.readFile('/worldbooks/bound.json'));
        expect(boundView.preset).toBe('PresetLore');
        expect(boundView.ordered).toContain('PresetLore');
        expect(await vfs.readdir('/worldbooks/bound')).toContain('PresetLore');

        // Finding 6: connections.json omits auxiliary and decomposes into ext_settings:* / settings:main_api;
        // regex/global.json and regex/allowlist.json share canonical ext_settings:* ResourceIds
        const conns = JSON.parse(await vfs.readFile('/settings/connections.json'));
        expect('auxiliary' in conns).toBe(false);
        conns.connectionManager.activeProfile = 'AltProfile';
        await vfs.writeFile('/settings/connections.json', JSON.stringify(conns));
        await vfs.writeFile('/settings/regex/global.json', JSON.stringify([
            { id: 'r-global-2', scriptName: 'NextGlobal', findRegex: '/a/g', replaceString: 'b' },
        ]));
        await vfs.writeFile('/settings/regex/allowlist.json', JSON.stringify({
            character_allowed_regex: [avatarName],
            preset_allowed_regex: { openai: ['SharedPreset'] },
        }));

        // Finding 5: create brand-new worldbook and append new chat floor
        await vfs.writeFile('/worldbooks/all/TempBook/book.json', JSON.stringify({
            entries: { 0: { uid: 0, key: ['tmp'], content: 'Temporary', disable: false } },
            extensions: { temp: true },
        }));
        await vfs.writeFile('/chat/floors/2.json', JSON.stringify({
            name: 'Alice',
            is_user: false,
            is_system: false,
            mes: 'Appended floor!',
            extra: {},
        }));

        // Finding 7: '#' in global preset name
        await vfs.writeFile('/preset/openai/RP #1.json', JSON.stringify({ temperature: 0.85 }));

        const summary = await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-fixes-1' });
        const ids = summary.changes.map(c => c.resourceId);
        expect(ids).toContain('ext_settings:connectionManager');
        expect(ids).toContain('ext_settings:regex');
        expect(ids).toContain('ext_settings:character_allowed_regex');
        expect(ids).toContain('ext_settings:preset_allowed_regex');

        // Revert entire turn cleanly (including '#', new worldbook deletion, tail floor deletion)
        const rev = await ledger.revertTurn(owner, {
            turnId: 'turn-fixes-1',
            readResourceState: (r) => vfs.readResourceState(r),
            applyResourceState: (p) => vfs.applyResourceState(p),
        });
        expect(rev.ok).toBe(true);
        expect(rev.conflicts).toEqual([]);
        expect(await getWorldInfo(owner, 'TempBook')).toBeNull();
        expect((await getChat(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'chat-1' })).body).toHaveLength(2);
        expect(await vfs.exists('/preset/openai/RP #1.json')).toBe(false);
        expect((await getWorldInfo(owner, 'Lore #1')).entries['0'].selectiveLogic).toBe(0);
        expect((await getSettings(owner)).extension_settings.connectionManager.activeProfile).toBe('MainAPI');
    });

    test('review fix #2: cascaded deletions and renames revert cleanly in reverse order across bound presets, global presets, MG nodes, and multi-file skills', async () => {
        const ledger = createTurnLedgerManager();
        const vfsSetup = createVfs();

        // Seed bound preset + state, global preset + state + skill with aux file, MG node + edge, and global multi-file skill
        await vfsSetup.writeFile('/character/current/bound-presets/Alpha.json', JSON.stringify({ temperature: 0.8 }));
        await vfsSetup.writeFile('/character/current/bound-preset-state/Alpha/tracker.json', JSON.stringify({ count: 7 }));
        await vfsSetup.writeFile('/character/current/bound-presets/Beta.json', JSON.stringify({ temperature: 0.6 }));
        await vfsSetup.writeFile('/character/current/bound-preset-state/Beta/tracker.json', JSON.stringify({ count: 9 }));

        await vfsSetup.writeFile('/preset/openai/DisposablePreset.json', JSON.stringify({ temperature: 0.5 }));
        await vfsSetup.writeFile('/preset/state/openai/DisposablePreset/memo.json', JSON.stringify({ note: 'keep-me' }));
        await vfsSetup.writeFile('/skills/user/preset/DisposablePreset/preset-skill/SKILL.md', '---\nname: preset-skill\ndescription: Preset skill\n---\nMain\n');
        await vfsSetup.writeFile('/skills/user/preset/DisposablePreset/preset-skill/refs/guide.md', 'Aux guide content\n');

        await vfsSetup.writeFile('/memory-graph/nodes/n_1.json', JSON.stringify({ id: 'n_1', type: 'fact', title: 'Node 1', seqTo: 1, fields: {} }));
        await vfsSetup.writeFile('/memory-graph/nodes/n_2.json', JSON.stringify({ id: 'n_2', type: 'fact', title: 'Node 2', seqTo: 2, fields: {} }));
        await vfsSetup.writeFile('/memory-graph/edges.json', JSON.stringify([{ from: 'n_1', to: 'n_2', type: 'links' }]));

        await vfsSetup.writeFile('/skills/user/global/multi-skill/SKILL.md', '---\nname: multi-skill\ndescription: Multi-file skill\n---\nRoot\n');
        await vfsSetup.writeFile('/skills/user/global/multi-skill/references/extra.md', 'Extra reference text\n');

        // Run all 5 cascaded mutations inside one turn
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-cascade', tabId: 'tab-1' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-cascade' });

        await vfs.mv('/character/current/bound-presets/Alpha.json', '/character/current/bound-presets/AlphaRenamed.json');
        await vfs.rm('/character/current/bound-presets/Beta.json');
        await vfs.rm('/preset/openai/DisposablePreset.json');
        await vfs.rm('/memory-graph/nodes/n_1.json');
        await vfs.rm('/skills/user/global/multi-skill/SKILL.md');

        // Confirm all cascaded side-effects happened live
        expect(await vfs.exists('/character/current/bound-presets/AlphaRenamed.json')).toBe(true);
        expect(await vfs.exists('/character/current/bound-preset-state/AlphaRenamed/tracker.json')).toBe(true);
        expect(await vfs.exists('/character/current/bound-preset-state/Beta/tracker.json')).toBe(false);
        expect(await vfs.exists('/preset/state/openai/DisposablePreset/memo.json')).toBe(false);
        expect(await vfs.exists('/skills/user/preset/DisposablePreset/preset-skill/SKILL.md')).toBe(false);
        expect(JSON.parse(await vfs.readFile('/memory-graph/edges.json'))).toEqual([]);
        expect(await vfs.exists('/skills/user/global/multi-skill/references/extra.md')).toBe(false);

        await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-cascade' });

        // Revert entire turn and verify every cascaded child resource is restored intact!
        const rev = await ledger.revertTurn(owner, {
            turnId: 'turn-cascade',
            readResourceState: (r) => vfs.readResourceState(r),
            applyResourceState: (p) => vfs.applyResourceState(p),
        });
        expect(rev.ok).toBe(true);
        expect(rev.conflicts).toEqual([]);

        // 1. Bound preset rename + state reverted
        expect(await vfs.exists('/character/current/bound-presets/AlphaRenamed.json')).toBe(false);
        expect(await vfs.exists('/character/current/bound-preset-state/AlphaRenamed/tracker.json')).toBe(false);
        expect(JSON.parse(await vfs.readFile('/character/current/bound-presets/Alpha.json')).temperature).toBe(0.8);
        expect(JSON.parse(await vfs.readFile('/character/current/bound-preset-state/Alpha/tracker.json'))).toEqual({ count: 7 });

        // 2. Bound preset delete + state reverted
        expect(JSON.parse(await vfs.readFile('/character/current/bound-presets/Beta.json')).temperature).toBe(0.6);
        expect(JSON.parse(await vfs.readFile('/character/current/bound-preset-state/Beta/tracker.json'))).toEqual({ count: 9 });

        // 3. Global preset delete + state + preset-scoped skill + aux file reverted
        expect((await getPreset(owner, 'openai', 'DisposablePreset')).temperature).toBe(0.5);
        expect(JSON.parse(await vfs.readFile('/preset/state/openai/DisposablePreset/memo.json'))).toEqual({ note: 'keep-me' });
        expect(await vfs.readFile('/skills/user/preset/DisposablePreset/preset-skill/SKILL.md')).toContain('Preset skill');
        expect(await vfs.readFile('/skills/user/preset/DisposablePreset/preset-skill/refs/guide.md')).toBe('Aux guide content\n');

        // 4. Memory Graph node delete + incident edge reverted
        expect(JSON.parse(await vfs.readFile('/memory-graph/nodes/n_1.json')).title).toBe('Node 1');
        expect(JSON.parse(await vfs.readFile('/memory-graph/edges.json'))).toEqual([{ from: 'n_1', to: 'n_2', type: 'links' }]);

        // 5. Multi-file skill delete + auxiliary file reverted
        expect(await vfs.readFile('/skills/user/global/multi-skill/SKILL.md')).toContain('Multi-file skill');
        expect(await vfs.readFile('/skills/user/global/multi-skill/references/extra.md')).toBe('Extra reference text\n');
    });

    test('review fix round 2: bound-preset mv overwrite + self-rename no-op + container revert-delete guards against surviving children', async () => {
        const ledger = createTurnLedgerManager();
        const setupVfs = createVfs();

        // Seed Alpha and Beta bound presets with both colliding (tracker) and target-only (extra) state namespaces
        await setupVfs.writeFile('/character/current/bound-presets/Alpha.json', JSON.stringify({ temperature: 0.81 }));
        await setupVfs.writeFile('/character/current/bound-preset-state/Alpha/tracker.json', JSON.stringify({ owner: 'alpha' }));
        await setupVfs.writeFile('/character/current/bound-presets/Beta.json', JSON.stringify({ temperature: 0.42 }));
        await setupVfs.writeFile('/character/current/bound-preset-state/Beta/tracker.json', JSON.stringify({ owner: 'beta' }));
        await setupVfs.writeFile('/character/current/bound-preset-state/Beta/extra.json', JSON.stringify({ onlyOn: 'beta' }));

        // 1. Self-rename mv A A is a strict no-op (zero events, zero ledger changes)
        const selfRenameEvents = [];
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-self-mv', tabId: 'tab-1' });
        const selfVfs = createVfs({
            turnLedger: ledger,
            turnId: 'turn-self-mv',
            onMutated: (ev) => selfRenameEvents.push(ev),
        });
        await selfVfs.mv('/character/current/bound-presets/Alpha.json', '/character/current/bound-presets/Alpha.json');
        const selfSummary = await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-self-mv' });
        expect(selfRenameEvents).toEqual([]);
        expect(selfSummary.changes).toEqual([]);

        // 2. Overwriting mv Alpha.json -> Beta.json succeeds cleanly and reverts 100% losslessly
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-overwrite-mv', tabId: 'tab-1' });
        const mvVfs = createVfs({ turnLedger: ledger, turnId: 'turn-overwrite-mv' });
        await mvVfs.mv('/character/current/bound-presets/Alpha.json', '/character/current/bound-presets/Beta.json');

        expect(await mvVfs.exists('/character/current/bound-presets/Alpha.json')).toBe(false);
        expect(await mvVfs.exists('/character/current/bound-preset-state/Alpha/tracker.json')).toBe(false);
        expect(JSON.parse(await mvVfs.readFile('/character/current/bound-presets/Beta.json')).temperature).toBe(0.81);
        expect(JSON.parse(await mvVfs.readFile('/character/current/bound-preset-state/Beta/tracker.json'))).toEqual({ owner: 'alpha' });
        expect(await mvVfs.exists('/character/current/bound-preset-state/Beta/extra.json')).toBe(false);

        await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-overwrite-mv' });

        const mvRevert = await ledger.revertTurn(owner, {
            turnId: 'turn-overwrite-mv',
            readResourceState: (r) => mvVfs.readResourceState(r),
            applyResourceState: (p) => mvVfs.applyResourceState(p),
        });
        expect(mvRevert.ok).toBe(true);
        expect(mvRevert.conflicts).toEqual([]);
        expect(JSON.parse(await mvVfs.readFile('/character/current/bound-presets/Alpha.json')).temperature).toBe(0.81);
        expect(JSON.parse(await mvVfs.readFile('/character/current/bound-preset-state/Alpha/tracker.json'))).toEqual({ owner: 'alpha' });
        expect(JSON.parse(await mvVfs.readFile('/character/current/bound-presets/Beta.json')).temperature).toBe(0.42);
        expect(JSON.parse(await mvVfs.readFile('/character/current/bound-preset-state/Beta/tracker.json'))).toEqual({ owner: 'beta' });
        expect(JSON.parse(await mvVfs.readFile('/character/current/bound-preset-state/Beta/extra.json'))).toEqual({ onlyOn: 'beta' });

        // 3. Post-turn child edits/additions block parent revert-delete without wiping surviving children
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-guarded-create', tabId: 'tab-1' });
        const createVfsInst = createVfs({ turnLedger: ledger, turnId: 'turn-guarded-create' });

        await createVfsInst.writeFile('/worldbooks/all/GuardedBook/book.json', JSON.stringify({
            entries: { 0: { uid: 0, key: ['k'], content: 'initial entry', disable: false } },
            extensions: {},
        }));
        await createVfsInst.writeFile('/preset/openai/GuardedPreset.json', JSON.stringify({ temperature: 0.7 }));
        await createVfsInst.writeFile('/preset/state/openai/GuardedPreset/memo.json', JSON.stringify({ v: 1 }));
        await createVfsInst.writeFile('/skills/user/global/guarded-skill/SKILL.md', '---\nname: guarded-skill\ndescription: Guarded\n---\nRoot\n');
        await createVfsInst.writeFile('/skills/user/global/guarded-skill/helper.md', 'initial helper\n');
        await createVfsInst.writeFile('/character/current/bound-presets/GuardedBound.json', JSON.stringify({ temperature: 0.5 }));
        await createVfsInst.writeFile('/character/current/bound-preset-state/GuardedBound/state1.json', JSON.stringify({ step: 1 }));
        await createVfsInst.writeFile('/chat/floors/2.json', JSON.stringify({ name: 'Alice', is_user: false, is_system: false, mes: 'Floor 2', extra: {} }));

        await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-guarded-create' });

        // Post-turn mutations (outside turn-guarded-create) modify children and append a newer floor
        const postVfs = createVfs();
        await postVfs.writeFile('/worldbooks/all/GuardedBook/entries/0.json', JSON.stringify({ uid: 0, key: ['k'], content: 'post-turn edited entry', disable: false }));
        await postVfs.writeFile('/preset/state/openai/GuardedPreset/memo.json', JSON.stringify({ v: 2 }));
        await postVfs.writeFile('/skills/user/global/guarded-skill/helper.md', 'post-turn edited helper\n');
        await postVfs.writeFile('/character/current/bound-preset-state/GuardedBound/state1.json', JSON.stringify({ step: 2 }));
        await postVfs.writeFile('/chat/floors/3.json', JSON.stringify({ name: 'User', is_user: true, is_system: false, mes: 'Floor 3', extra: {} }));

        const guardedRevert = await ledger.revertTurn(owner, {
            turnId: 'turn-guarded-create',
            readResourceState: (r) => postVfs.readResourceState(r),
            applyResourceState: (p) => postVfs.applyResourceState(p),
        });
        expect(guardedRevert.ok).toBe(false);

        const conflictIds = guardedRevert.conflicts.map(c => c.resourceId);
        expect(conflictIds).toContain('wb_meta:GuardedBook');
        expect(conflictIds).toContain('preset:openai:GuardedPreset');
        expect(conflictIds).toContain('skill:global:guarded-skill/SKILL.md');
        expect(conflictIds).toContain(`bound_preset:${encodeURIComponent(avatarName)}#GuardedBound`);
        expect(conflictIds.some(id => id.startsWith('chat_floor:') && id.endsWith('#2'))).toBe(true);
        expect(guardedRevert.reverted).not.toContain('wb_meta:GuardedBook');
        expect(guardedRevert.reverted).not.toContain('preset:openai:GuardedPreset');
        expect(guardedRevert.reverted).not.toContain('skill:global:guarded-skill/SKILL.md');

        // Verify all surviving post-turn child data remains 100% intact on disk!
        expect((await getWorldInfo(owner, 'GuardedBook')).entries['0'].content).toBe('post-turn edited entry');
        expect(JSON.parse(await postVfs.readFile('/preset/state/openai/GuardedPreset/memo.json'))).toEqual({ v: 2 });
        expect(await postVfs.readFile('/skills/user/global/guarded-skill/helper.md')).toBe('post-turn edited helper\n');
        expect(JSON.parse(await postVfs.readFile('/character/current/bound-preset-state/GuardedBound/state1.json'))).toEqual({ step: 2 });
        expect((await getChat(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'chat-1' })).body).toHaveLength(4);
    });
});
