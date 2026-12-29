import { jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Bash, InMemoryFs } from 'just-bash';

import { createLukerVfs } from '../../src/ai/vfs/index.js';
import { editVfsFile, writeVfsFile } from '../../src/ai/file-ops.js';
import {
    RESERVED_LEDGER_PREFIX,
    createTurnLedgerManager,
} from '../../src/ai/turn-ledger.js';
import { createCharacter, getCharacter } from '../../src/characters/service.js';
import { createGroup, getGroup } from '../../src/groups/service.js';
import { getChat, getChatState, saveChat } from '../../src/chats/service.js';
import { getPreset, getPresetState, savePreset } from '../../src/presets/service.js';
import { getSettings, saveSettings, flushSettingsBackups } from '../../src/settings/service.js';
import { flushChatBackups } from '../../src/chats/backups.js';
import { getWorldInfo, saveWorldInfo } from '../../src/worldinfo/service.js';
import { setSkillMemoryIndexInvalidator } from '../../src/skills/index-invalidation.js';
import {
    getPresetRepo,
    getStorageEngine,
    initStorage,
    setReadOnly,
} from '../../src/storage/index.js';
import { StorageReadOnlyError, UnreadableResourceError } from '../../src/storage/errors.js';
import { setDirtyListener } from '../../src/sync/in-progress-gate.js';
import { encodeBoundPresetStateKey } from '../../public/scripts/lib/bound-preset-state-key.js';
import { clearCapturedLogs, installLogCapture } from '../../src/log-capture.js';
import { startInspection, completeInspection, cleanupExpiredEntries } from '../../src/request-inspector.js';
import { attachChatPersistence } from '../../src/luker-dispatch/chat-persistence.js';
import { createDeliveryTask, failDeliveryTask } from '../../src/ws-delivery/task-store.js';
import { sweepExpiredTrashEntries } from '../../src/trash/service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function cloneJsonFromTest(value) {
    return JSON.parse(JSON.stringify(value));
}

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
        quickreplies: path.join(userRoot, 'QuickReplies'),
        comfyWorkflows: path.join(userRoot, 'user', 'workflows'),
        fonts: path.join(userRoot, 'user', 'fonts'),
        backgrounds: path.join(userRoot, 'backgrounds'),
        avatars: path.join(userRoot, 'User Avatars'),
        movingUI: path.join(userRoot, 'movingUI'),
        backups: path.join(userRoot, 'backups'),
        extensions: path.join(userRoot, 'extensions'),
        skills: path.join(userRoot, 'skills'),
        cardApps: path.join(userRoot, 'card-apps'),
        thumbnailsAvatar: path.join(userRoot, 'thumbnails', 'avatar'),
        thumbnailsBg: path.join(userRoot, 'thumbnails', 'bg'),
        thumbnailsPersona: path.join(userRoot, 'thumbnails', 'persona'),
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
            extension_settings: {
                variables: {
                    global: { greeting_count: 1 },
                },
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

        // floors.jsonl is RW and rejects malformed NDJSON lines with EINVAL
        const jsonl = await vfs.readFile('/chat/floors.jsonl');
        expect(jsonl.trim().split('\n')).toHaveLength(2);
        await expect(vfs.writeFile('/chat/floors.jsonl', '{bad json\n')).rejects.toThrow(/EINVAL/);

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
        expect(JSON.parse(await vfs.readFile('/settings/global_variables.json'))).toEqual({ greeting_count: 1 });
        await vfs.writeFile('/settings/global_variables.json', JSON.stringify({ greeting_count: 9 }));
        const settingsAfterGlobalVars = await getSettings(owner);
        expect(settingsAfterGlobalVars.extension_settings.variables.global).toEqual({ greeting_count: 9 });
        expect(settingsAfterGlobalVars.variables).toBeUndefined();
        const conns = JSON.parse(await vfs.readFile('/settings/connections.json'));
        expect(conns.main_api).toBe('openai');
        expect(conns.connectionManager).toEqual({ activeProfile: 'MainAPI' });
    });

    test('skills (unified 5 scopes RW), runtime views, changelog exclusion, traversal guard, and multi-user server.log EACCES', async () => {
        // Prepare fixture dirs for docs, scripts, and outside secret file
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

        // /skills/system and /skills/user are removed; unified /skills/<scope>/ mounts all 5 canonical scopes [RW]
        const vfs = createVfs({
            docsDir,
            scriptsDir,
            enableUserAccounts: true,
        });

        await expect(vfs.stat('/skills/system')).rejects.toThrow(/ENOENT/);
        await expect(vfs.stat('/skills/user')).rejects.toThrow(/ENOENT/);
        expect((await vfs.readdir('/skills')).sort()).toEqual([
            'character',
            'extensions',
            'global',
            'index.json',
            'orch-preset',
            'preset',
            'workbench',
        ]);

        // /skills across all 5 canonical scopes
        const skillTargets = [
            '/skills/workbench/my-workbench-skill/SKILL.md',
            '/skills/global/my-global/SKILL.md',
            '/skills/preset/SharedPreset/my-preset-skill/SKILL.md',
            '/skills/orch-preset/spec/SharedPreset/my-orch-skill/SKILL.md',
            `/skills/character/${avatarName}/my-char-skill/SKILL.md`,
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
        expect(skillInvalidations.length).toBeGreaterThanOrEqual(5);
        await vfs.rm('/skills/global/my-global/SKILL.md');
        expect(await vfs.exists('/skills/global/my-global/SKILL.md')).toBe(false);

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

        // Admin can list and read /runtime/logs/server.log; non-admin in multi-user mode neither lists nor reads it
        expect(await vfs.readdir('/runtime/logs')).toContain('server.log');
        expect(await vfs.readFile('/runtime/logs/server.log')).toContain('vfs-test-server-log-line');

        const nonAdminVfs = createVfs({
            owner: { ...owner, isAdmin: false },
            enableUserAccounts: true,
        });
        expect(await nonAdminVfs.readdir('/runtime/logs')).toEqual(['frontend.log']);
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
        await vfs.writeFile('/skills/global/revert-me/SKILL.md', '---\nname: revert-me\ndescription: Temporary skill\n---\nHello\n');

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
        expect(await vfs.exists('/skills/global/revert-me/SKILL.md')).toBe(false);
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
        await vfsSetup.writeFile('/skills/preset/DisposablePreset/preset-skill/SKILL.md', '---\nname: preset-skill\ndescription: Preset skill\n---\nMain\n');
        await vfsSetup.writeFile('/skills/preset/DisposablePreset/preset-skill/refs/guide.md', 'Aux guide content\n');

        await vfsSetup.writeFile('/memory-graph/nodes/n_1.json', JSON.stringify({ id: 'n_1', type: 'fact', title: 'Node 1', seqTo: 1, fields: {} }));
        await vfsSetup.writeFile('/memory-graph/nodes/n_2.json', JSON.stringify({ id: 'n_2', type: 'fact', title: 'Node 2', seqTo: 2, fields: {} }));
        await vfsSetup.writeFile('/memory-graph/edges.json', JSON.stringify([{ from: 'n_1', to: 'n_2', type: 'links' }]));

        await vfsSetup.writeFile('/skills/global/multi-skill/SKILL.md', '---\nname: multi-skill\ndescription: Multi-file skill\n---\nRoot\n');
        await vfsSetup.writeFile('/skills/global/multi-skill/references/extra.md', 'Extra reference text\n');

        // Run all 5 cascaded mutations inside one turn
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-cascade', tabId: 'tab-1' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-cascade' });

        await vfs.mv('/character/current/bound-presets/Alpha.json', '/character/current/bound-presets/AlphaRenamed.json');
        await vfs.rm('/character/current/bound-presets/Beta.json');
        await vfs.rm('/preset/openai/DisposablePreset.json');
        await vfs.rm('/memory-graph/nodes/n_1.json');
        await vfs.rm('/skills/global/multi-skill/SKILL.md');

        // Confirm all cascaded side-effects happened live
        expect(await vfs.exists('/character/current/bound-presets/AlphaRenamed.json')).toBe(true);
        expect(await vfs.exists('/character/current/bound-preset-state/AlphaRenamed/tracker.json')).toBe(true);
        expect(await vfs.exists('/character/current/bound-preset-state/Beta/tracker.json')).toBe(false);
        expect(await vfs.exists('/preset/state/openai/DisposablePreset/memo.json')).toBe(false);
        expect(await vfs.exists('/skills/preset/DisposablePreset/preset-skill/SKILL.md')).toBe(false);
        expect(JSON.parse(await vfs.readFile('/memory-graph/edges.json'))).toEqual([]);
        expect(await vfs.exists('/skills/global/multi-skill/references/extra.md')).toBe(false);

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
        expect(await vfs.readFile('/skills/preset/DisposablePreset/preset-skill/SKILL.md')).toContain('Preset skill');
        expect(await vfs.readFile('/skills/preset/DisposablePreset/preset-skill/refs/guide.md')).toBe('Aux guide content\n');

        // 4. Memory Graph node delete + incident edge reverted
        expect(JSON.parse(await vfs.readFile('/memory-graph/nodes/n_1.json')).title).toBe('Node 1');
        expect(JSON.parse(await vfs.readFile('/memory-graph/edges.json'))).toEqual([{ from: 'n_1', to: 'n_2', type: 'links' }]);

        // 5. Multi-file skill delete + auxiliary file reverted
        expect(await vfs.readFile('/skills/global/multi-skill/SKILL.md')).toContain('Multi-file skill');
        expect(await vfs.readFile('/skills/global/multi-skill/references/extra.md')).toBe('Extra reference text\n');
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
        await createVfsInst.writeFile('/skills/global/guarded-skill/SKILL.md', '---\nname: guarded-skill\ndescription: Guarded\n---\nRoot\n');
        await createVfsInst.writeFile('/skills/global/guarded-skill/helper.md', 'initial helper\n');
        await createVfsInst.writeFile('/character/current/bound-presets/GuardedBound.json', JSON.stringify({ temperature: 0.5 }));
        await createVfsInst.writeFile('/character/current/bound-preset-state/GuardedBound/state1.json', JSON.stringify({ step: 1 }));
        await createVfsInst.writeFile('/chat/floors/2.json', JSON.stringify({ name: 'Alice', is_user: false, is_system: false, mes: 'Floor 2', extra: {} }));

        await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-guarded-create' });

        // Post-turn mutations (outside turn-guarded-create) modify children and append a newer floor
        const postVfs = createVfs();
        await postVfs.writeFile('/worldbooks/all/GuardedBook/entries/0.json', JSON.stringify({ uid: 0, key: ['k'], content: 'post-turn edited entry', disable: false }));
        await postVfs.writeFile('/preset/state/openai/GuardedPreset/memo.json', JSON.stringify({ v: 2 }));
        await postVfs.writeFile('/skills/global/guarded-skill/helper.md', 'post-turn edited helper\n');
        await postVfs.writeFile('/character/current/bound-preset-state/GuardedBound/state1.json', JSON.stringify({ step: 2 }));
        await postVfs.writeFile('/chat/floors/3.json', JSON.stringify({ name: 'User', is_user: true, is_system: false, mes: 'Floor 3', extra: {} }));

        const guardedRevert = await ledger.revertTurn(owner, {
            turnId: 'turn-guarded-create',
            readResourceState: (r) => postVfs.readResourceState(r),
            preflightResourceState: (p) => postVfs.preflightResourceState(p),
            applyResourceState: (p) => postVfs.applyResourceState(p),
        });
        expect(guardedRevert.ok).toBe(false);
        expect(guardedRevert.reverted).toEqual([]);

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
        expect(await postVfs.readFile('/skills/global/guarded-skill/helper.md')).toBe('post-turn edited helper\n');
        expect(JSON.parse(await postVfs.readFile('/character/current/bound-preset-state/GuardedBound/state1.json'))).toEqual({ step: 2 });
        expect((await getChat(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'chat-1' })).body).toHaveLength(4);
    });

    test('readdir /settings/regex/{character,preset} returns [] on ENOENT and rethrows storage/corruption errors', async () => {
        // ENOENT (no active solo character / no active preset) returns []
        const emptyCtxVfs = createVfs({
            activeTabContext: {
                tabId: 'tab-empty',
                characterAvatar: '',
                groupId: null,
                isGroup: false,
                chatId: 'chat-1',
                presetRef: null,
            },
        });
        expect(await emptyCtxVfs.readdir('/settings/regex/character')).toEqual([]);
        expect(await emptyCtxVfs.readdir('/settings/regex/preset')).toEqual([]);

        const vfs = createVfs();

        // Non-ENOENT error on /settings/regex/preset surfaces instead of returning []
        const presetReadSpy = jest.spyOn(getPresetRepo(), 'read').mockRejectedValueOnce(
            new Error('corrupted preset storage record'),
        );
        try {
            await expect(vfs.readdir('/settings/regex/preset')).rejects.toThrow('corrupted preset storage record');
        } finally {
            presetReadSpy.mockRestore();
        }

        // Non-ENOENT error on /settings/regex/character surfaces instead of returning []
        let charDirReads = 0;
        const failingCharDirs = {
            ...owner.directories,
            get characters() {
                charDirReads += 1;
                if (charDirReads > 1) {
                    throw new Error('character storage I/O failure');
                }
                return owner.directories.characters;
            },
        };
        const brokenCharVfs = createVfs({
            owner: { handle: owner.handle, directories: failingCharDirs, isAdmin: true },
        });
        await expect(brokenCharVfs.readdir('/settings/regex/character')).rejects.toThrow('character storage I/O failure');
    });

    test('runtime mount blocks .git metadata, dotfiles, and non-markdown docs while surfacing skill IO errors', async () => {
        const extDir = path.join(owner.directories.extensions, 'ext-with-git');
        fs.mkdirSync(path.join(extDir, '.git'), { recursive: true });
        fs.writeFileSync(path.join(extDir, '.git', 'config'), '[remote "origin"]\nurl = https://token:secret@example.com/repo.git\n');
        fs.writeFileSync(path.join(extDir, '.env'), 'SECRET_TOKEN=topsecret\n');
        fs.writeFileSync(path.join(extDir, 'index.js'), 'export const ok = true;\n');

        const docsDir = path.join(fixturesRoot, 'docs');
        fs.mkdirSync(path.join(docsDir, 'guide'), { recursive: true });
        fs.mkdirSync(path.join(docsDir, '.hidden'), { recursive: true });
        fs.writeFileSync(path.join(docsDir, 'guide', 'intro.md'), '# Intro\n');
        fs.writeFileSync(path.join(docsDir, 'guide', 'script.js'), 'console.log("no");\n');
        fs.writeFileSync(path.join(docsDir, '.hidden', 'secret.md'), '# Hidden\n');

        const vfs = createVfs({ docsDir });

        const extEntries = await vfs.readdir('/runtime/code/user-extensions/ext-with-git');
        expect(extEntries).toEqual(['index.js']);
        await expect(vfs.readFile('/runtime/code/user-extensions/ext-with-git/.git/config')).rejects.toThrow(/ENOENT/);
        await expect(vfs.lstat('/runtime/code/user-extensions/ext-with-git/.git')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/runtime/code/user-extensions/ext-with-git/.env')).rejects.toThrow(/ENOENT/);
        expect(await vfs.readFile('/runtime/code/user-extensions/ext-with-git/index.js')).toContain('ok = true');

        const docGuideEntries = await vfs.readdir('/runtime/docs/guide');
        expect(docGuideEntries).toEqual(['intro.md']);
        await expect(vfs.readFile('/runtime/docs/guide/script.js')).rejects.toThrow(/ENOENT/);
        await expect(vfs.lstat('/runtime/docs/guide/script.js')).rejects.toThrow(/ENOENT/);
        await expect(vfs.readFile('/runtime/docs/.hidden/secret.md')).rejects.toThrow(/ENOENT/);
        expect(await vfs.readFile('/runtime/docs/guide/intro.md')).toContain('# Intro');

        // Real filesystem I/O errors in skill snapshot reads must propagate instead of fabricating existed:false
        await vfs.writeFile('/skills/global/io-check/SKILL.md', '---\nname: io-check\ndescription: IO check\n---\nBody\n');
        const skillFilePath = path.join(owner.directories.root, 'skills', 'global', 'io-check', 'SKILL.md');
        const eaccesErr = Object.assign(new Error('permission denied'), { code: 'EACCES' });
        const readSpy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (targetPath, ...rest) => {
            if (String(targetPath) === fs.realpathSync(skillFilePath)) {
                throw eaccesErr;
            }
            return readSpy.getMockImplementation ? fs.readFileSync(targetPath, ...rest) : '';
        });
        try {
            await expect(vfs.readResourceState({ resourceId: 'skill:global:io-check/SKILL.md' })).rejects.toThrow('permission denied');
        } finally {
            readSpy.mockRestore();
        }
    });

    test('mounts world_info_char_lore, comfy-workflows, group.json, canonicalPath on new worldbook entry, and filtered env.json', async () => {
        const ledger = createTurnLedgerManager();

        // 1. /env.json filters metadata keys, disabledExtensions, and retired extensions
        await saveSettings(owner, {
            main_api: 'openai',
            extension_settings: {
                disabledExtensions: ['memory-graph', 'third-party/disabled-ext'],
                notifyUpdates: true,
                character_allowed_regex: ['a.png'],
                preset_allowed_regex: {},
                character_editor_assistant: { legacy: true },
                completion_preset_assistant: { legacy: true },
                memory_graph: { enabled: false },
                workbench: { uiMode: 'pro' },
                regex: [],
            },
        });
        const envVfs = createVfs();
        const envDoc = JSON.parse(await envVfs.readFile('/env.json'));
        expect(envDoc.disabledExtensions).toEqual(['memory-graph', 'third-party/disabled-ext']);
        expect(envDoc.enabledExtensions).toEqual(['regex', 'workbench']);
        expect(envDoc.enabledExtensions).not.toContain('disabledExtensions');
        expect(envDoc.enabledExtensions).not.toContain('notifyUpdates');
        expect(envDoc.enabledExtensions).not.toContain('character_editor_assistant');
        expect(envDoc.enabledExtensions).not.toContain('memory_graph');

        // 2. /settings/world_info_char_lore.json is readable & writable without 404
        ledger.beginTurn(owner, { sessionId: 'sess-carriers', turnId: 'turn-carriers-1' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-carriers-1' });
        expect(await vfs.readdir('/settings')).toContain('world_info_char_lore.json');
        expect(await vfs.readdir('/settings')).toContain('comfy-workflows');

        await vfs.writeFile('/character/current/aux_worlds.json', JSON.stringify({ extraBooks: ['AuxBook1'] }));
        const charLoreFromSettings = JSON.parse(await vfs.readFile('/settings/world_info_char_lore.json'));
        expect(charLoreFromSettings).toEqual([{ name: avatarName.replace(/\.png$/i, ''), extraBooks: ['AuxBook1'] }]);

        // Legacy top-level settings.world_info.charLore (without world_info_settings): read, write in-place without forking, and revert
        await saveWorldInfo(owner, 'LegacyAuxBook', {
            entries: { 0: { uid: 0, key: ['legacy'], content: 'Legacy aux lore', disable: false } },
        }, { syncGate: false });
        await saveWorldInfo(owner, 'LegacyAuxBook2', {
            entries: { 0: { uid: 0, key: ['legacy2'], content: 'Legacy aux lore 2', disable: false } },
        }, { syncGate: false });
        const stemForLegacy = avatarName.replace(/\.png$/i, '');
        const preLegacySettings = await getSettings(owner);
        const legacyDoc = cloneJsonFromTest(preLegacySettings);
        delete legacyDoc.world_info_settings;
        legacyDoc.world_info_depth = 6;
        legacyDoc.world_info = {
            globalSelect: ['GlobalLore'],
            charLore: [{ name: stemForLegacy, extraBooks: ['LegacyAuxBook'] }],
        };
        await saveSettings(owner, legacyDoc, { syncGate: false });

        const legacyTurnId = 'turn-legacy-charlore';
        ledger.beginTurn(owner, { sessionId: 'sess-carriers', turnId: legacyTurnId });
        const legacyVfs = createVfs({ turnLedger: ledger, turnId: legacyTurnId });

        expect(JSON.parse(await legacyVfs.readFile('/character/current/aux_worlds.json'))).toEqual({
            extraBooks: ['LegacyAuxBook'],
        });
        expect(JSON.parse(await legacyVfs.readFile('/settings/world_info_char_lore.json'))).toEqual([
            { name: stemForLegacy, extraBooks: ['LegacyAuxBook'] },
        ]);
        const boundOnLegacy = JSON.parse(await legacyVfs.readFile('/worldbooks/bound.json'));
        expect(boundOnLegacy.auxCard).toEqual(['LegacyAuxBook']);
        expect(boundOnLegacy.global).toEqual(['GlobalLore']);

        await legacyVfs.writeFile(
            '/character/current/aux_worlds.json',
            JSON.stringify({ extraBooks: ['LegacyAuxBook', 'LegacyAuxBook2'] }),
        );
        const persistedLegacyAfterWrite = await getSettings(owner);
        expect(persistedLegacyAfterWrite.world_info_settings).toBeUndefined();
        expect(persistedLegacyAfterWrite.world_info_depth).toBe(6);
        expect(persistedLegacyAfterWrite.world_info).toEqual({
            globalSelect: ['GlobalLore'],
            charLore: [{ name: stemForLegacy, extraBooks: ['LegacyAuxBook', 'LegacyAuxBook2'] }],
        });

        await ledger.finalizeTurn(owner, { sessionId: 'sess-carriers', turnId: legacyTurnId });
        const legacyRev = await ledger.revertTurn(owner, {
            turnId: legacyTurnId,
            readResourceState: (r) => legacyVfs.readResourceState(r),
            preflightResourceState: (p) => legacyVfs.preflightResourceState(p),
            applyResourceState: (p) => legacyVfs.applyResourceState(p),
        });
        expect(legacyRev.ok).toBe(true);
        const persistedLegacyAfterRevert = await getSettings(owner);
        expect(persistedLegacyAfterRevert.world_info_settings).toBeUndefined();
        expect(persistedLegacyAfterRevert.world_info).toEqual({
            globalSelect: ['GlobalLore'],
            charLore: [{ name: stemForLegacy, extraBooks: ['LegacyAuxBook'] }],
        });

        // Restore modern shape for the rest of this test
        await saveSettings(owner, preLegacySettings, { syncGate: false });

        // 3. /worldbooks/all/<book>/entries/new.json returns canonicalPath & uid
        const newEntryRes = await writeVfsFile(vfs, {
            path: '/worldbooks/all/NewEntryBook/entries/new.json',
            content: JSON.stringify({ key: ['hero'], content: 'Hero bio', enabled: true }),
        });
        expect(newEntryRes).toEqual({
            ok: true,
            path: '/worldbooks/all/NewEntryBook/entries/new.json',
            action: 'written',
            canonicalPath: '/worldbooks/all/NewEntryBook/entries/0.json',
            uid: 0,
        });

        // 4. /settings/comfy-workflows/<name>.json CRUD + Undo
        await vfs.writeFile('/settings/comfy-workflows/portrait.json', JSON.stringify({ nodes: { '1': { class_type: 'KSampler' } } }));
        expect(await vfs.readdir('/settings/comfy-workflows')).toEqual(['portrait.json']);
        expect(JSON.parse(await vfs.readFile('/settings/comfy-workflows/portrait.json')).nodes['1'].class_type).toBe('KSampler');

        // 5. /chat/group.json read/write + Undo
        const group = await createGroup(owner, { name: 'Guild Party', members: [avatarName], activation_strategy: 0 });
        const groupVfs = createVfs({
            turnLedger: ledger,
            turnId: 'turn-carriers-1',
            activeTabContext: {
                tabId: 'tab-group',
                characterAvatar: null,
                groupId: group.id,
                isGroup: true,
                chatId: null,
                presetRef: null,
            },
        });
        expect(await groupVfs.readdir('/chat')).toContain('group.json');
        const groupDoc = JSON.parse(await groupVfs.readFile('/chat/group.json'));
        expect(groupDoc.name).toBe('Guild Party');
        groupDoc.name = 'Updated Guild Party';
        await groupVfs.writeFile('/chat/group.json', JSON.stringify(groupDoc));
        expect((await getGroup(owner, group.id)).name).toBe('Updated Guild Party');

        const fin = await ledger.finalizeTurn(owner, { sessionId: 'sess-carriers', turnId: 'turn-carriers-1' });
        expect(fin.changes.some(c => c.path === '/settings/comfy-workflows/portrait.json')).toBe(true);
        expect(fin.changes.some(c => c.path === '/chat/group.json')).toBe(true);

        const rev = await ledger.revertTurn(owner, {
            turnId: 'turn-carriers-1',
            readResourceState: (r) => vfs.readResourceState(r),
            applyResourceState: (p) => vfs.applyResourceState(p),
        });
        expect(rev.ok).toBe(true);
        expect(await vfs.exists('/settings/comfy-workflows/portrait.json')).toBe(false);
        expect((await getGroup(owner, group.id)).name).toBe('Guild Party');
    });

    test('concurrent card.json and bound-presets writes serialize via character file locks without clobbering', async () => {
        const vfs = createVfs();
        const card = JSON.parse(await vfs.readFile('/character/current/card.json'));
        card.data.description = 'Updated concurrently';

        await Promise.all([
            vfs.writeFile('/character/current/bound-presets/ConcurrentPreset.json', JSON.stringify({ temperature: 0.77 })),
            vfs.writeFile('/character/current/card.json', JSON.stringify(card)),
        ]);

        const finalCard = JSON.parse(await vfs.readFile('/character/current/card.json'));
        expect(finalCard.data.description).toBe('Updated concurrently');
        const finalBound = JSON.parse(await vfs.readFile('/character/current/bound-presets/ConcurrentPreset.json'));
        expect(finalBound.temperature).toBe(0.77);
    });

    test('blocks dotfile and hidden segments under /skills with EINVAL without touching disk or TurnLedger', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-dotfile', turnId: 'turn-dotfile' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-dotfile' });

        await vfs.writeFile('/skills/global/demo/SKILL.md', '---\nname: demo\ndescription: Demo skill\n---\nBody\n');

        await expect(vfs.writeFile('/skills/global/demo/.env', 'SECRET=1\n')).rejects.toThrow(/EINVAL/);
        await expect(vfs.writeFile('/skills/global/demo/.git/config', '[core]\n')).rejects.toThrow(/EINVAL/);
        await expect(vfs.writeFile('/skills/global/.hidden/SKILL.md', '---\nname: .hidden\ndescription: x\n---\n')).rejects.toThrow(/EINVAL/);
        await expect(vfs.writeFile('/skills/preset/.evil/demo/SKILL.md', '---\nname: demo\ndescription: x\n---\n')).rejects.toThrow(/EINVAL/);

        const demoDir = path.join(owner.directories.root, 'skills', 'global', 'demo');
        expect(fs.existsSync(path.join(demoDir, '.env'))).toBe(false);
        expect(fs.existsSync(path.join(demoDir, '.git'))).toBe(false);

        const fin = await ledger.finalizeTurn(owner, { sessionId: 'sess-dotfile', turnId: 'turn-dotfile' });
        expect(fin.changes.map(c => c.path)).toEqual(['/skills/global/demo/SKILL.md']);
    });

    test('reverts same-turn child-before-parent creation atomically in dependency order (preset state written before preset)', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-child-first', turnId: 'turn-child-first' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-child-first' });

        // Deliberately write child preset state BEFORE creating parent preset in the same turn
        await vfs.writeFile('/preset/state/openai/NewP/ns.json', JSON.stringify({ step: 1 }));
        await vfs.writeFile('/preset/openai/NewP.json', JSON.stringify({ temperature: 0.85 }));

        const fin = await ledger.finalizeTurn(owner, { sessionId: 'sess-child-first', turnId: 'turn-child-first' });
        expect(fin.changes.map(c => c.path)).toEqual([
            '/preset/state/openai/NewP/ns.json',
            '/preset/openai/NewP.json',
        ]);

        const applyOrder = [];
        const rev = await ledger.revertTurn(owner, {
            turnId: 'turn-child-first',
            readResourceState: (r) => vfs.readResourceState(r),
            preflightResourceState: (p) => vfs.preflightResourceState(p),
            applyResourceState: async (p) => {
                applyOrder.push(`${p.action}:${p.resourceId}`);
                return await vfs.applyResourceState(p);
            },
        });

        expect(rev.ok).toBe(true);
        expect(rev.conflicts).toEqual([]);
        expect(applyOrder).toEqual([
            'delete:state:preset:openai:NewP#ns',
            'delete:preset:openai:NewP',
        ]);
        expect(await vfs.exists('/preset/state/openai/NewP/ns.json')).toBe(false);
        expect(await vfs.exists('/preset/openai/NewP.json')).toBe(false);
    });

    test('ignores host .DS_Store dotfiles inside skill directories during both new-skill revert deletion and deleted-skill revert restoration', async () => {
        const ledger = createTurnLedgerManager();

        // 1. Create a new skill (+ auxiliary file), drop host .DS_Store files on disk, then Undo (revertTurn -> delete)
        ledger.beginTurn(owner, { sessionId: 'sess-dsstore', turnId: 'turn-skill-create-ds' });
        const vfsCreate = createVfs({ turnLedger: ledger, turnId: 'turn-skill-create-ds' });
        await vfsCreate.writeFile('/skills/global/ds-create/SKILL.md', '---\nname: ds-create\ndescription: Created skill\n---\nCreated body\n');
        await vfsCreate.writeFile('/skills/global/ds-create/references/notes.md', '# Notes\n');
        await ledger.finalizeTurn(owner, { sessionId: 'sess-dsstore', turnId: 'turn-skill-create-ds' });

        const createdSkillDir = path.join(owner.directories.root, 'skills', 'global', 'ds-create');
        fs.writeFileSync(path.join(createdSkillDir, '.DS_Store'), 'macos-finder-noise');
        fs.writeFileSync(path.join(createdSkillDir, 'references', '.DS_Store'), 'nested-finder-noise');

        const revCreate = await ledger.revertTurn(owner, {
            turnId: 'turn-skill-create-ds',
            readResourceState: (r) => vfsCreate.readResourceState(r),
            preflightResourceState: (p) => vfsCreate.preflightResourceState(p),
            applyResourceState: (p) => vfsCreate.applyResourceState(p),
        });
        expect(revCreate.ok).toBe(true);
        expect(revCreate.conflicts).toEqual([]);
        expect(fs.existsSync(createdSkillDir)).toBe(false);

        // 2. Existing skill on disk has root & nested .DS_Store -> delete skill via VFS -> Undo (revertTurn -> restore)
        const preVfs = createVfs();
        await preVfs.writeFile('/skills/global/ds-restore/SKILL.md', '---\nname: ds-restore\ndescription: Restorable skill\n---\nRestore body\n');
        await preVfs.writeFile('/skills/global/ds-restore/references/guide.md', 'Guide text\n');
        const restoreSkillDir = path.join(owner.directories.root, 'skills', 'global', 'ds-restore');
        fs.writeFileSync(path.join(restoreSkillDir, '.DS_Store'), 'macos-finder-noise');
        fs.writeFileSync(path.join(restoreSkillDir, 'references', '.DS_Store'), 'nested-finder-noise');

        ledger.beginTurn(owner, { sessionId: 'sess-dsstore', turnId: 'turn-skill-delete-ds' });
        const vfsDelete = createVfs({ turnLedger: ledger, turnId: 'turn-skill-delete-ds' });
        await vfsDelete.rm('/skills/global/ds-restore', { recursive: true });
        const finDelete = await ledger.finalizeTurn(owner, { sessionId: 'sess-dsstore', turnId: 'turn-skill-delete-ds' });

        // TurnLedger must never record .DS_Store paths
        expect(finDelete.changes.map(c => c.path)).toEqual([
            '/skills/global/ds-restore/references/guide.md',
            '/skills/global/ds-restore/SKILL.md',
        ]);
        expect(fs.existsSync(restoreSkillDir)).toBe(false);

        const revDelete = await ledger.revertTurn(owner, {
            turnId: 'turn-skill-delete-ds',
            readResourceState: (r) => vfsDelete.readResourceState(r),
            preflightResourceState: (p) => vfsDelete.preflightResourceState(p),
            applyResourceState: (p) => vfsDelete.applyResourceState(p),
        });
        expect(revDelete.ok).toBe(true);
        expect(revDelete.conflicts).toEqual([]);
        expect(await preVfs.readFile('/skills/global/ds-restore/SKILL.md')).toContain('Restore body');
        expect(await preVfs.readFile('/skills/global/ds-restore/references/guide.md')).toBe('Guide text\n');
        expect(fs.existsSync(path.join(restoreSkillDir, '.DS_Store'))).toBe(false);

        // 3. Preset deletion cascading preset-scoped skill with .DS_Store also omits .DS_Store and reverts atomically
        await preVfs.writeFile('/preset/openai/DsPreset.json', JSON.stringify({ temperature: 0.6 }));
        await preVfs.writeFile('/skills/preset/DsPreset/pskill/SKILL.md', '---\nname: pskill\ndescription: Preset skill\n---\nPreset skill body\n');
        await preVfs.writeFile('/skills/preset/DsPreset/pskill/extra.md', 'Extra content\n');
        const presetSkillDir = path.join(owner.directories.root, 'skills', 'preset', 'DsPreset', 'pskill');
        fs.writeFileSync(path.join(presetSkillDir, '.DS_Store'), 'preset-finder-noise');

        ledger.beginTurn(owner, { sessionId: 'sess-dsstore', turnId: 'turn-preset-delete-ds' });
        const vfsPresetDel = createVfs({ turnLedger: ledger, turnId: 'turn-preset-delete-ds' });
        await vfsPresetDel.rm('/preset/openai/DsPreset.json');
        const finPresetDel = await ledger.finalizeTurn(owner, { sessionId: 'sess-dsstore', turnId: 'turn-preset-delete-ds' });
        expect(finPresetDel.changes.some(c => c.path.includes('.DS_Store'))).toBe(false);

        const revPresetDel = await ledger.revertTurn(owner, {
            turnId: 'turn-preset-delete-ds',
            readResourceState: (r) => vfsPresetDel.readResourceState(r),
            preflightResourceState: (p) => vfsPresetDel.preflightResourceState(p),
            applyResourceState: (p) => vfsPresetDel.applyResourceState(p),
        });
        expect(revPresetDel.ok).toBe(true);
        expect(revPresetDel.conflicts).toEqual([]);
        expect(await preVfs.readFile('/skills/preset/DsPreset/pskill/extra.md')).toBe('Extra content\n');
    });

    test('branched or switched group chat (tab.chatId !== tab.groupId) targets active chatId file across /chat, /worldbooks/bound.json, and Undo without touching <groupId>.jsonl', async () => {
        const group = await createGroup(owner, { name: 'Branched Guild', members: [avatarName], activation_strategy: 0 });
        await saveWorldInfo(owner, 'InitialGroupLore', {
            entries: { 0: { uid: 0, key: ['init'], content: 'Initial lore', disable: false } },
        }, { syncGate: false });
        await saveWorldInfo(owner, 'BranchedGroupLore', {
            entries: { 0: { uid: 0, key: ['branch'], content: 'Branch lore', disable: false } },
        }, { syncGate: false });

        // Seed BOTH <group.id>.jsonl (initial group chat) and branch-chat-2.jsonl (active branched group chat)
        await saveChat(owner, { isGroup: true, id: group.id, parentGroupId: group.id }, {
            chatData: [
                { chat_metadata: { world_info: 'InitialGroupLore', topic: 'initial-only' } },
                { name: 'User', is_user: true, is_system: false, mes: 'Initial group message', extra: {} },
            ],
            force: true,
            checkIntegrity: false,
            syncGate: false,
        });
        await saveChat(owner, { isGroup: true, id: 'branch-chat-2', parentGroupId: group.id }, {
            chatData: [
                { chat_metadata: { world_info: 'BranchedGroupLore', topic: 'active-branch' } },
                { name: 'User', is_user: true, is_system: false, mes: 'Branch floor 0', extra: {} },
            ],
            force: true,
            checkIntegrity: false,
            syncGate: false,
        });

        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-grp-branch', turnId: 'turn-grp-branch' });
        const branchVfs = createVfs({
            turnLedger: ledger,
            turnId: 'turn-grp-branch',
            activeTabContext: {
                tabId: 'tab-grp-branch',
                characterAvatar: null,
                groupId: group.id,
                isGroup: true,
                chatId: 'branch-chat-2',
                presetRef: null,
            },
        });

        // 1. /chat/metadata.json, /chat/floors/0.json, and /worldbooks/bound.json read from branch-chat-2.jsonl
        expect(JSON.parse(await branchVfs.readFile('/chat/metadata.json')).topic).toBe('active-branch');
        expect(JSON.parse(await branchVfs.readFile('/chat/floors/0.json')).mes).toBe('Branch floor 0');
        expect(JSON.parse(await branchVfs.readFile('/worldbooks/bound.json')).chat).toBe('BranchedGroupLore');

        // 2. Writes to /chat/floors/0.json, /chat/metadata.json, and /chat/state/quest.json mutate branch-chat-2.jsonl ONLY
        await branchVfs.writeFile('/chat/floors/0.json', JSON.stringify({
            name: 'User',
            is_user: true,
            is_system: false,
            mes: 'Edited branch floor 0',
            extra: {},
        }));
        await branchVfs.writeFile('/chat/metadata.json', JSON.stringify({
            world_info: 'BranchedGroupLore',
            topic: 'edited-branch-topic',
        }));
        await branchVfs.writeFile('/chat/state/quest.json', JSON.stringify({ stage: 'branch-2' }));

        const untouchedInitial = await getChat(owner, { isGroup: true, id: group.id, parentGroupId: group.id });
        expect(untouchedInitial.header.chat_metadata.topic).toBe('initial-only');
        expect(untouchedInitial.body[0].mes).toBe('Initial group message');
        expect(await getChatState(owner, { isGroup: true, id: group.id, parentGroupId: group.id }, 'quest')).toBeNull();

        const mutatedBranch = await getChat(owner, { isGroup: true, id: 'branch-chat-2', parentGroupId: group.id });
        expect(mutatedBranch.header.chat_metadata.topic).toBe('edited-branch-topic');
        expect(mutatedBranch.body[0].mes).toBe('Edited branch floor 0');
        expect(await getChatState(owner, { isGroup: true, id: 'branch-chat-2', parentGroupId: group.id }, 'quest')).toEqual({ stage: 'branch-2' });

        // 3. Undo via parseChatKey resourceIds reverts branch-chat-2.jsonl cleanly without touching <group.id>.jsonl
        await ledger.finalizeTurn(owner, { sessionId: 'sess-grp-branch', turnId: 'turn-grp-branch' });
        const rev = await ledger.revertTurn(owner, {
            turnId: 'turn-grp-branch',
            readResourceState: (r) => branchVfs.readResourceState(r),
            preflightResourceState: (p) => branchVfs.preflightResourceState(p),
            applyResourceState: (p) => branchVfs.applyResourceState(p),
        });
        expect(rev.ok).toBe(true);
        expect(rev.conflicts).toEqual([]);

        const revertedBranch = await getChat(owner, { isGroup: true, id: 'branch-chat-2', parentGroupId: group.id });
        expect(revertedBranch.header.chat_metadata.topic).toBe('active-branch');
        expect(revertedBranch.body[0].mes).toBe('Branch floor 0');
        expect(await getChatState(owner, { isGroup: true, id: 'branch-chat-2', parentGroupId: group.id }, 'quest')).toBeNull();
        expect((await getChat(owner, { isGroup: true, id: group.id, parentGroupId: group.id })).body[0].mes).toBe('Initial group message');
    });

    test('mv guards self-move and non-removable sources, cascades global preset renames reversibly, blocks cp dir-into-self, and enforces EROFS on /env.json and /tmp rm', async () => {
        const ledger = createTurnLedgerManager();
        const setupVfs = createVfs({
            activeTabContext: {
                tabId: 'tab-mv',
                characterAvatar: avatarName,
                groupId: null,
                isGroup: false,
                chatId: 'chat-1',
                presetRef: { apiId: 'openai', name: 'SelfMove', origin: { kind: 'global' } },
            },
        });

        await setupVfs.writeFile('/preset/openai/SelfMove.json', JSON.stringify({ temperature: 0.72 }));
        await setupVfs.writeFile('/preset/state/openai/SelfMove/tracker.json', JSON.stringify({ step: 3 }));
        await setupVfs.writeFile('/skills/preset/SelfMove/self-skill/SKILL.md', '---\nname: self-skill\ndescription: Keep on self move\n---\nBody\n');

        // 1. Direct self-move and symlink-to-self move must be strict no-ops without deleting preset, states, or skills
        const selfEvents = [];
        ledger.beginTurn(owner, { sessionId: 'sess-mv', turnId: 'turn-self-preset' });
        const selfVfs = createVfs({
            turnLedger: ledger,
            turnId: 'turn-self-preset',
            onMutated: (ev) => selfEvents.push(ev),
            activeTabContext: {
                tabId: 'tab-mv',
                characterAvatar: avatarName,
                groupId: null,
                isGroup: false,
                chatId: 'chat-1',
                presetRef: { apiId: 'openai', name: 'SelfMove', origin: { kind: 'global' } },
            },
        });

        await selfVfs.mv('/preset/openai/SelfMove.json', '/preset/openai/SelfMove.json');
        await selfVfs.mv('/preset/openai/SelfMove.json', '/preset/current.json');
        await expect(selfVfs.mv('/preset/openai/MissingSelf.json', '/preset/openai/MissingSelf.json')).rejects.toThrow(/ENOENT/);

        const selfFin = await ledger.finalizeTurn(owner, { sessionId: 'sess-mv', turnId: 'turn-self-preset' });
        expect(selfEvents).toEqual([]);
        expect(selfFin.changes).toEqual([]);
        expect(JSON.parse(await selfVfs.readFile('/preset/openai/SelfMove.json')).temperature).toBe(0.72);
        expect(JSON.parse(await selfVfs.readFile('/preset/state/openai/SelfMove/tracker.json'))).toEqual({ step: 3 });
        expect(await selfVfs.readFile('/skills/preset/SelfMove/self-skill/SKILL.md')).toContain('Keep on self move');

        // 2. Moving virtual symlinks, read-only files, non-removable files, or floors under active generation fails BEFORE writing dest
        ledger.beginTurn(owner, { sessionId: 'sess-mv', turnId: 'turn-ro-mv' });
        const roMvVfs = createVfs({
            turnLedger: ledger,
            turnId: 'turn-ro-mv',
            activeTabContext: {
                tabId: 'tab-mv',
                characterAvatar: avatarName,
                groupId: null,
                isGroup: false,
                chatId: 'chat-1',
                presetRef: { apiId: 'openai', name: 'SelfMove', origin: { kind: 'global' } },
            },
        });

        await expect(roMvVfs.mv('/env.json', '/preset/openai/LeakedEnv.json')).rejects.toThrow(/EROFS/);
        await expect(roMvVfs.mv('/preset/current.json', '/preset/openai/SelfMove.json')).rejects.toThrow(/EROFS/);
        await expect(roMvVfs.mv('/character/current/card.json', '/scratch/leaked-card.json')).rejects.toThrow(/EROFS/);

        const activeGenReq = {
            user: { profile: { handle: owner.handle }, directories: owner.directories },
            body: { model: 'test-model' },
        };
        const activeGenTask = createDeliveryTask(activeGenReq, {
            taskId: `vfs-busy-tail-${storageMode}`,
            endpoint: 'chat-completions',
        });
        attachChatPersistence(activeGenTask, {
            request: activeGenReq,
            persistTarget: { kind: 'character', avatar_url: avatarName, file_name: 'chat-1' },
        });
        try {
            await expect(roMvVfs.mv('/chat/floors/1.json', '/scratch/leaked-busy-tail.json')).rejects.toThrow(/EBUSY|active|generation/i);
        } finally {
            failDeliveryTask(activeGenTask, 'cleanup');
        }

        expect(await roMvVfs.exists('/preset/openai/LeakedEnv.json')).toBe(false);
        expect(await roMvVfs.exists('/scratch/leaked-card.json')).toBe(false);
        expect(await roMvVfs.exists('/scratch/leaked-busy-tail.json')).toBe(false);
        const roMvFin = await ledger.finalizeTurn(owner, { sessionId: 'sess-mv', turnId: 'turn-ro-mv' });
        expect(roMvFin.changes).toEqual([]);

        // 3. Global preset mv cascades preset states, exclusive preset-scoped skills, and settings references with full 3-way Undo
        await setupVfs.writeFile('/preset/openai/TargetExisting.json', JSON.stringify({ temperature: 0.33 }));
        await setupVfs.writeFile('/preset/state/openai/TargetExisting/tracker.json', JSON.stringify({ step: 99 }));
        await setupVfs.writeFile('/preset/state/openai/TargetExisting/extra.json', JSON.stringify({ targetOnly: true }));
        await setupVfs.writeFile('/skills/preset/TargetExisting/target-skill/SKILL.md', '---\nname: target-skill\ndescription: Target skill\n---\nTarget body\n');
        const settingsBeforeRename = await getSettings(owner);
        settingsBeforeRename.oai_settings = { ...(settingsBeforeRename.oai_settings || {}), preset_settings_openai: 'SelfMove' };
        await saveSettings(owner, settingsBeforeRename);

        ledger.beginTurn(owner, { sessionId: 'sess-mv', turnId: 'turn-global-preset-mv' });
        const presetMvVfs = createVfs({ turnLedger: ledger, turnId: 'turn-global-preset-mv' });
        await presetMvVfs.mv('/preset/openai/SelfMove.json', '/preset/openai/TargetExisting.json');

        expect(await presetMvVfs.exists('/preset/openai/SelfMove.json')).toBe(false);
        expect(await presetMvVfs.exists('/preset/state/openai/SelfMove/tracker.json')).toBe(false);
        expect(await presetMvVfs.exists('/skills/preset/SelfMove/self-skill/SKILL.md')).toBe(false);
        expect(JSON.parse(await presetMvVfs.readFile('/preset/openai/TargetExisting.json')).temperature).toBe(0.72);
        expect(JSON.parse(await presetMvVfs.readFile('/preset/state/openai/TargetExisting/tracker.json'))).toEqual({ step: 3 });
        expect(await presetMvVfs.exists('/preset/state/openai/TargetExisting/extra.json')).toBe(false);
        expect(await presetMvVfs.readFile('/skills/preset/TargetExisting/self-skill/SKILL.md')).toContain('Keep on self move');
        expect(await presetMvVfs.exists('/skills/preset/TargetExisting/target-skill/SKILL.md')).toBe(false);
        expect((await getSettings(owner)).oai_settings.preset_settings_openai).toBe('TargetExisting');

        await ledger.finalizeTurn(owner, { sessionId: 'sess-mv', turnId: 'turn-global-preset-mv' });

        const presetMvRev = await ledger.revertTurn(owner, {
            turnId: 'turn-global-preset-mv',
            readResourceState: (r) => presetMvVfs.readResourceState(r),
            preflightResourceState: (p) => presetMvVfs.preflightResourceState(p),
            applyResourceState: (p) => presetMvVfs.applyResourceState(p),
        });
        expect(presetMvRev.ok).toBe(true);
        expect(presetMvRev.conflicts).toEqual([]);
        expect(JSON.parse(await presetMvVfs.readFile('/preset/openai/SelfMove.json')).temperature).toBe(0.72);
        expect(JSON.parse(await presetMvVfs.readFile('/preset/state/openai/SelfMove/tracker.json'))).toEqual({ step: 3 });
        expect(await presetMvVfs.readFile('/skills/preset/SelfMove/self-skill/SKILL.md')).toContain('Keep on self move');
        expect(JSON.parse(await presetMvVfs.readFile('/preset/openai/TargetExisting.json')).temperature).toBe(0.33);
        expect(JSON.parse(await presetMvVfs.readFile('/preset/state/openai/TargetExisting/tracker.json'))).toEqual({ step: 99 });
        expect(JSON.parse(await presetMvVfs.readFile('/preset/state/openai/TargetExisting/extra.json'))).toEqual({ targetOnly: true });
        expect(await presetMvVfs.readFile('/skills/preset/TargetExisting/target-skill/SKILL.md')).toContain('Target skill');
        expect((await getSettings(owner)).oai_settings.preset_settings_openai).toBe('SelfMove');

        // 4. rm on /env.json and /tmp rejects with EROFS even when force: true, and cp rejects copying directory into itself
        await expect(setupVfs.rm('/env.json')).rejects.toThrow(/EROFS/);
        await expect(setupVfs.rm('/env.json', { force: true })).rejects.toThrow(/EROFS/);
        await expect(setupVfs.rm('/tmp')).rejects.toThrow(/EROFS/);
        await expect(setupVfs.rm('/tmp', { force: true })).rejects.toThrow(/EROFS/);

        await setupVfs.mkdir('/scratch/cdir', { recursive: true });
        await setupVfs.writeFile('/scratch/cdir/a.txt', 'hello');
        await expect(setupVfs.cp('/scratch/cdir', '/scratch/cdir/sub', { recursive: true })).rejects.toThrow(/EINVAL/);
        await expect(setupVfs.cp('/', '/scratch/cdir/root-copy', { recursive: true })).rejects.toThrow(/EINVAL/);
        expect(await setupVfs.exists('/scratch/cdir/root-copy')).toBe(false);
        await expect(setupVfs.cp('/scratch/cdir/a.txt', '/scratch/cdir/a.txt')).rejects.toThrow(/EINVAL/);
    });

    test('serializes concurrent per-user persistent VFS writes across worldbook new.json, settings slices, aux_worlds, memory-graph nodes, and editVfsFile without lost updates', async () => {
        const secondChar = await createCharacter(owner, {
            body: { ch_name: 'Bob', description: 'Second character' },
        });
        const bobAvatar = secondChar.avatarName;

        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-conc', turnId: 'turn-conc' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-conc' });

        await vfs.writeFile('/settings/global_variables.json', JSON.stringify({
            alpha: 'init_a',
            beta: 'init_b',
        }));

        // 1. Concurrent entries/new.json allocations must yield distinct UIDs [0, 1, 2, 3] with zero lost entries
        const newEntryResults = await Promise.all([
            writeVfsFile(vfs, { path: '/worldbooks/all/ConcurrentLore/entries/new.json', content: JSON.stringify({ key: ['k0'], content: 'Entry 0' }) }),
            writeVfsFile(vfs, { path: '/worldbooks/all/ConcurrentLore/entries/new.json', content: JSON.stringify({ key: ['k1'], content: 'Entry 1' }) }),
            writeVfsFile(vfs, { path: '/worldbooks/all/ConcurrentLore/entries/new.json', content: JSON.stringify({ key: ['k2'], content: 'Entry 2' }) }),
            writeVfsFile(vfs, { path: '/worldbooks/all/ConcurrentLore/entries/new.json', content: JSON.stringify({ key: ['k3'], content: 'Entry 3' }) }),
        ]);
        const allocatedUids = newEntryResults.map(r => r.uid).sort((a, b) => a - b);
        expect(allocatedUids).toEqual([0, 1, 2, 3]);
        const savedLore = await getWorldInfo(owner, 'ConcurrentLore');
        expect(Object.keys(savedLore.entries).sort()).toEqual(['0', '1', '2', '3']);

        // 2. Concurrent settings slices + two characters' aux_worlds.json must preserve all 4 updates
        await Promise.all([
            vfs.writeFile('/settings/extensions/conc_ext_a.json', JSON.stringify({ enabled: true, mode: 'a' })),
            vfs.writeFile('/settings/extensions/conc_ext_b.json', JSON.stringify({ enabled: true, mode: 'b' })),
            vfs.writeFile(`/character/by-avatar/${avatarName}/aux_worlds.json`, JSON.stringify({ extraBooks: ['AliceAux'] })),
            vfs.writeFile(`/character/by-avatar/${bobAvatar}/aux_worlds.json`, JSON.stringify({ extraBooks: ['BobAux'] })),
        ]);
        expect(JSON.parse(await vfs.readFile('/settings/extensions/conc_ext_a.json'))).toEqual({ enabled: true, mode: 'a' });
        expect(JSON.parse(await vfs.readFile('/settings/extensions/conc_ext_b.json'))).toEqual({ enabled: true, mode: 'b' });
        expect(JSON.parse(await vfs.readFile(`/character/by-avatar/${avatarName}/aux_worlds.json`))).toEqual({ extraBooks: ['AliceAux'] });
        expect(JSON.parse(await vfs.readFile(`/character/by-avatar/${bobAvatar}/aux_worlds.json`))).toEqual({ extraBooks: ['BobAux'] });

        // 3. Concurrent memory-graph node writes must preserve every node in floor-state log replay
        await Promise.all([
            vfs.writeFile('/memory-graph/nodes/c_1.json', JSON.stringify({ id: 'c_1', type: 'fact', title: 'Fact 1', seqTo: 1, fields: {} })),
            vfs.writeFile('/memory-graph/nodes/c_2.json', JSON.stringify({ id: 'c_2', type: 'fact', title: 'Fact 2', seqTo: 2, fields: {} })),
            vfs.writeFile('/memory-graph/nodes/c_3.json', JSON.stringify({ id: 'c_3', type: 'fact', title: 'Fact 3', seqTo: 3, fields: {} })),
        ]);
        expect((await vfs.readdir('/memory-graph/nodes')).sort()).toEqual(['c_1.json', 'c_2.json', 'c_3.json']);

        // 4. Concurrent editVfsFile calls on distinct anchors of the same persistent JSON file must preserve both edits
        const [editA, editB] = await Promise.all([
            editVfsFile(vfs, {
                path: '/settings/global_variables.json',
                old_string: '"alpha": "init_a"',
                new_string: '"alpha": "done_a"',
            }),
            editVfsFile(vfs, {
                path: '/settings/global_variables.json',
                old_string: '"beta": "init_b"',
                new_string: '"beta": "done_b"',
            }),
        ]);
        expect(editA.ok).toBe(true);
        expect(editB.ok).toBe(true);
        expect(JSON.parse(await vfs.readFile('/settings/global_variables.json'))).toEqual({
            alpha: 'done_a',
            beta: 'done_b',
        });

        const fin = await ledger.finalizeTurn(owner, { sessionId: 'sess-conc', turnId: 'turn-conc' });
        expect(fin.changes.length).toBeGreaterThanOrEqual(11);
    });

    test('preflights revert write targets atomically without partial rollback and orders chat_floor writes/deletes cleanly with floor_state', async () => {
        const ledger = createTurnLedgerManager();
        const doomedChar = await createCharacter(owner, {
            body: { ch_name: 'DoomedChar', description: 'Temporary character' },
        });
        const doomedAvatar = doomedChar.avatarName;

        const seedVfs = createVfs();
        await seedVfs.writeFile('/settings/global_variables.json', JSON.stringify({ atomic_probe: 'initial' }));
        await seedVfs.writeFile(`/character/by-avatar/${doomedAvatar}/bound-presets/DoomedBound.json`, JSON.stringify({ temperature: 0.65 }));
        await seedVfs.writeFile(`/character/by-avatar/${doomedAvatar}/bound-preset-state/DoomedBound/st.json`, JSON.stringify({ count: 1 }));
        await seedVfs.writeFile('/skills/global/doomed-skill/SKILL.md', '---\nname: doomed-skill\ndescription: Doomed\n---\nBody\n');
        await seedVfs.writeFile('/skills/global/doomed-skill/refs/note.md', 'Aux note\n');
        await seedVfs.writeFile('/worldbooks/all/DoomedBook/book.json', JSON.stringify({
            entries: {
                0: { uid: 0, key: ['a'], content: 'Entry A', disable: false },
                1: { uid: 1, key: ['b'], content: 'Entry B', disable: false },
            },
        }));
        await seedVfs.writeFile('/chat/floors/2.json', JSON.stringify({ name: 'User', is_user: true, is_system: false, mes: 'Floor 2', extra: {} }));
        await seedVfs.writeFile('/chat/floors/3.json', JSON.stringify({ name: 'Alice', is_user: false, is_system: false, mes: 'Floor 3', extra: {} }));

        // 1. Turn modifies global_variables AND deletes child resources whose parents/predecessors will later disappear
        ledger.beginTurn(owner, { sessionId: 'sess-preflight-w', turnId: 'turn-preflight-w' });
        const turnVfs = createVfs({ turnLedger: ledger, turnId: 'turn-preflight-w' });
        await turnVfs.writeFile('/settings/global_variables.json', JSON.stringify({ atomic_probe: 'mutated' }));
        await turnVfs.rm(`/character/by-avatar/${doomedAvatar}/bound-presets/DoomedBound.json`);
        await turnVfs.rm('/skills/global/doomed-skill/refs/note.md');
        await turnVfs.rm('/worldbooks/all/DoomedBook/entries/1.json');
        await turnVfs.rm('/chat/floors/3.json');
        await ledger.finalizeTurn(owner, { sessionId: 'sess-preflight-w', turnId: 'turn-preflight-w' });

        // Post-turn deletions remove parent containers and floor #2
        fs.unlinkSync(path.join(owner.directories.characters, doomedAvatar));
        await seedVfs.rm('/skills/global/doomed-skill/SKILL.md');
        await seedVfs.rm('/worldbooks/all/DoomedBook', { recursive: true });
        await seedVfs.rm('/chat/floors/2.json');

        const failedRevert = await ledger.revertTurn(owner, {
            turnId: 'turn-preflight-w',
            readResourceState: (r) => seedVfs.readResourceState(r),
            preflightResourceState: (p) => seedVfs.preflightResourceState(p),
            applyResourceState: (p) => seedVfs.applyResourceState(p),
        });
        expect(failedRevert.ok).toBe(false);
        expect(failedRevert.reverted).toEqual([]);
        const failedIds = failedRevert.conflicts.map(c => c.resourceId);
        expect(failedIds).toContain(`bound_preset:${encodeURIComponent(doomedAvatar)}#DoomedBound`);
        expect(failedIds).toContain(`bound_preset_state:${encodeURIComponent(doomedAvatar)}#DoomedBound#st`);
        expect(failedIds).toContain('skill:global:doomed-skill/refs%2Fnote.md');
        expect(failedIds).toContain('wb_entry:DoomedBook#1');
        expect(failedIds.some(id => id.startsWith('chat_floor:') && id.endsWith('#3'))).toBe(true);
        // Zero partial rollback: global_variables.json must remain untouched
        expect(JSON.parse(await seedVfs.readFile('/settings/global_variables.json'))).toEqual({ atomic_probe: 'mutated' });

        // 2. Single-floor chat: deleting floor #0 FIRST and floor-state SECOND reverts cleanly by restoring floor #0 before floor-state
        await saveChat(owner, { isGroup: false, avatarUrl: avatarName, fileName: 'solo-floor-chat' }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                { name: 'Alice', is_user: false, is_system: false, mes: 'Greeting floor 0', extra: {} },
            ],
            force: true,
            checkIntegrity: false,
            syncGate: false,
        });
        const makeSoloVfs = (extra = {}) => createVfs({
            activeTabContext: {
                tabId: 'tab-solo',
                characterAvatar: avatarName,
                groupId: null,
                isGroup: false,
                chatId: 'solo-floor-chat',
                presetRef: null,
            },
            ...extra,
        });
        const soloSetup = makeSoloVfs();
        await soloSetup.writeFile('/chat/floor-state/tracker.json', JSON.stringify({ hp: 100 }));

        ledger.beginTurn(owner, { sessionId: 'sess-solo', turnId: 'turn-zero-floor' });
        const soloTurn1 = makeSoloVfs({ turnLedger: ledger, turnId: 'turn-zero-floor' });
        await soloTurn1.rm('/chat/floors/0.json');
        await soloTurn1.rm('/chat/floor-state/tracker.json');
        await ledger.finalizeTurn(owner, { sessionId: 'sess-solo', turnId: 'turn-zero-floor' });

        const revZeroFloor = await ledger.revertTurn(owner, {
            turnId: 'turn-zero-floor',
            readResourceState: (r) => soloSetup.readResourceState(r),
            preflightResourceState: (p) => soloSetup.preflightResourceState(p),
            applyResourceState: (p) => soloSetup.applyResourceState(p),
        });
        expect(revZeroFloor.ok).toBe(true);
        expect(revZeroFloor.conflicts).toEqual([]);
        expect(JSON.parse(await soloSetup.readFile('/chat/floors/0.json')).mes).toBe('Greeting floor 0');
        expect(JSON.parse(await soloSetup.readFile('/chat/floor-state/tracker.json'))).toEqual({ hp: 100 });

        // 3. Turn appends floor #1 and edits floor-state; post-turn edit adds sibling key; revert deletes floor #1 BEFORE committing merged floor-state onto surviving floor #0
        ledger.beginTurn(owner, { sessionId: 'sess-solo', turnId: 'turn-floor-merge' });
        const soloTurn2 = makeSoloVfs({ turnLedger: ledger, turnId: 'turn-floor-merge' });
        await soloTurn2.writeFile('/chat/floors/1.json', JSON.stringify({ name: 'User', is_user: true, is_system: false, mes: 'Floor 1', extra: {} }));
        await soloTurn2.writeFile('/chat/floor-state/tracker.json', JSON.stringify({ hp: 80 }));
        await ledger.finalizeTurn(owner, { sessionId: 'sess-solo', turnId: 'turn-floor-merge' });

        await soloSetup.writeFile('/chat/floor-state/tracker.json', JSON.stringify({ hp: 80, mana: 50 }));

        const revFloorMerge = await ledger.revertTurn(owner, {
            turnId: 'turn-floor-merge',
            readResourceState: (r) => soloSetup.readResourceState(r),
            preflightResourceState: (p) => soloSetup.preflightResourceState(p),
            applyResourceState: (p) => soloSetup.applyResourceState(p),
        });
        expect(revFloorMerge.ok).toBe(true);
        expect(revFloorMerge.conflicts).toEqual([]);
        expect(await soloSetup.readdir('/chat/floors')).toEqual(['0.json']);
        expect(JSON.parse(await soloSetup.readFile('/chat/floor-state/tracker.json'))).toEqual({ hp: 100, mana: 50 });
    });

    test('readGlobalPresetSnapshot surfaces corrupted preset JSON as EIO on read and write', async () => {
        const brokenRaw = '{not valid json';
        if (storageMode === 'fs') {
            fs.writeFileSync(path.join(owner.directories.openAI_Settings, 'BrokenPreset.json'), brokenRaw, 'utf8');
        } else {
            const db = getStorageEngine()._dbFor(owner.handle);
            db.prepare('INSERT OR REPLACE INTO presets (handle, dir_key, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(owner.handle, 'openAI_Settings', 'BrokenPreset', brokenRaw, Date.now());
        }

        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-broken-preset', turnId: 'turn-broken-preset' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-broken-preset' });

        await expect(vfs.readFile('/preset/openai/BrokenPreset.json')).rejects.toMatchObject({ code: 'EIO' });
        await expect(vfs.writeFile('/preset/openai/BrokenPreset.json', '{}')).rejects.toMatchObject({ code: 'EIO' });
        await expect(vfs.rm('/preset/openai/BrokenPreset.json')).rejects.toMatchObject({ code: 'EIO' });

        const fin = await ledger.finalizeTurn(owner, { sessionId: 'sess-broken-preset', turnId: 'turn-broken-preset' });
        expect(fin.changes).toEqual([]);
    });

    test('resolveBoundWorldBooks rethrows storage corruption errors instead of swallowing them', async () => {
        const brokenRaw = '{not valid json';
        if (storageMode === 'fs') {
            fs.writeFileSync(path.join(owner.directories.openAI_Settings, 'BrokenBoundPreset.json'), brokenRaw, 'utf8');
        } else {
            const db = getStorageEngine()._dbFor(owner.handle);
            db.prepare('INSERT OR REPLACE INTO presets (handle, dir_key, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(owner.handle, 'openAI_Settings', 'BrokenBoundPreset', brokenRaw, Date.now());
        }

        const presetVfs = createVfs({
            activeTabContext: {
                tabId: 'tab-broken-preset',
                characterAvatar: avatarName,
                groupId: null,
                isGroup: false,
                chatId: null,
                presetRef: { apiId: 'openai', name: 'BrokenBoundPreset', origin: { kind: 'global' } },
            },
        });
        await expect(presetVfs.readFile('/worldbooks/bound.json')).rejects.toMatchObject({ code: 'EIO' });

        if (storageMode === 'fs') {
            const charDir = avatarName.replace(/\.png$/i, '');
            const chatFolder = path.join(owner.directories.chats, charDir);
            fs.mkdirSync(chatFolder, { recursive: true });
            fs.writeFileSync(path.join(chatFolder, 'corrupted-chat.jsonl'), '{broken jsonl header\n', 'utf8');

            const chatVfs = createVfs({
                activeTabContext: {
                    tabId: 'tab-corrupted-chat',
                    characterAvatar: avatarName,
                    groupId: null,
                    isGroup: false,
                    chatId: 'corrupted-chat',
                    presetRef: null,
                },
            });
            await expect(chatVfs.readFile('/worldbooks/bound.json')).rejects.toBeInstanceOf(UnreadableResourceError);
        }
    });

    test('corrupted global-state and quick_replies files surface EIO without fabricating existed:false snapshots', async () => {
        const brokenRaw = '{corrupted json';
        if (storageMode === 'fs') {
            fs.mkdirSync(owner.directories.states, { recursive: true });
            fs.mkdirSync(owner.directories.quickreplies, { recursive: true });
            fs.writeFileSync(path.join(owner.directories.states, 'BrokenState.json'), brokenRaw, 'utf8');
            fs.writeFileSync(path.join(owner.directories.quickreplies, 'BrokenQr.json'), brokenRaw, 'utf8');
        } else {
            const db = getStorageEngine()._dbFor(owner.handle);
            db.prepare('INSERT OR REPLACE INTO named_docs (handle, bucket, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(owner.handle, 'globalStates', 'BrokenState', brokenRaw, Date.now());
            db.prepare('INSERT OR REPLACE INTO named_docs (handle, bucket, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(owner.handle, 'quickReplies', 'BrokenQr', brokenRaw, Date.now());
        }

        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-corrupt-named', turnId: 'turn-corrupt-named' });
        const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-corrupt-named' });

        await expect(vfs.readFile('/settings/global-state/BrokenState.json')).rejects.toMatchObject({ code: 'EIO' });
        await expect(vfs.writeFile('/settings/global-state/BrokenState.json', '{"ok":true}')).rejects.toMatchObject({ code: 'EIO' });
        await expect(vfs.rm('/settings/global-state/BrokenState.json')).rejects.toMatchObject({ code: 'EIO' });

        await expect(vfs.readFile('/settings/quick_replies/BrokenQr.json')).rejects.toMatchObject({ code: 'EIO' });
        await expect(vfs.writeFile('/settings/quick_replies/BrokenQr.json', '{"name":"BrokenQr"}')).rejects.toMatchObject({ code: 'EIO' });
        await expect(vfs.rm('/settings/quick_replies/BrokenQr.json')).rejects.toMatchObject({ code: 'EIO' });

        const fin = await ledger.finalizeTurn(owner, { sessionId: 'sess-corrupt-named', turnId: 'turn-corrupt-named' });
        expect(fin.changes).toEqual([]);
        const preservedStateRaw = storageMode === 'fs'
            ? fs.readFileSync(path.join(owner.directories.states, 'BrokenState.json'), 'utf8')
            : brokenRaw;
        const preservedQrRaw = storageMode === 'fs'
            ? fs.readFileSync(path.join(owner.directories.quickreplies, 'BrokenQr.json'), 'utf8')
            : brokenRaw;
        expect(preservedStateRaw).toBe(brokenRaw);
        expect(preservedQrRaw).toBe(brokenRaw);
    });

    test('settings/world_info_global_select.json supports shell world_info_settings dual-shape read/write and cleans stale top-level globalSelect', async () => {
        const baselineSettings = structuredClone(await getSettings(owner));
        try {
            const shellDoc = structuredClone(baselineSettings);
            shellDoc.world_info_settings = { world_info: {} };
            shellDoc.world_info = { globalSelect: ['GlobalLore'], extraFlag: true };
            await saveSettings(owner, shellDoc, { syncGate: false });

            const ledger = createTurnLedgerManager();
            ledger.beginTurn(owner, { sessionId: 'sess-wi-global', turnId: 'turn-wi-global' });
            const vfs = createVfs({ turnLedger: ledger, turnId: 'turn-wi-global' });

            const entries = await vfs.readdir('/settings');
            expect(entries).toContain('world_info_global_select.json');
            const stat = await vfs.lstat('/settings/world_info_global_select.json');
            expect(stat.isFile).toBe(true);

            // Empty world_info_settings shell must not hide top-level settings.world_info.globalSelect
            expect(JSON.parse(await vfs.readFile('/settings/world_info_global_select.json'))).toEqual(['GlobalLore']);
            expect(JSON.parse(await vfs.readFile('/worldbooks/bound.json')).global).toEqual(['GlobalLore']);

            // Reject non-array payloads
            await expect(vfs.writeFile('/settings/world_info_global_select.json', '{"not":"array"}')).rejects.toMatchObject({ code: 'EINVAL' });

            // Write modern array -> persists under world_info_settings.world_info.globalSelect and removes stale top-level globalSelect
            await vfs.writeFile('/settings/world_info_global_select.json', JSON.stringify(['GlobalLore', 'AliceWorld']));
            const afterWrite = await getSettings(owner);
            expect(afterWrite.world_info_settings.world_info.globalSelect).toEqual(['GlobalLore', 'AliceWorld']);
            expect(Object.prototype.hasOwnProperty.call(afterWrite.world_info || {}, 'globalSelect')).toBe(false);
            expect(afterWrite.world_info.extraFlag).toBe(true);

            await ledger.finalizeTurn(owner, { sessionId: 'sess-wi-global', turnId: 'turn-wi-global' });
            const rev = await ledger.revertTurn(owner, {
                turnId: 'turn-wi-global',
                readResourceState: (r) => vfs.readResourceState(r),
                preflightResourceState: (p) => vfs.preflightResourceState(p),
                applyResourceState: (p) => vfs.applyResourceState(p),
            });
            expect(rev.ok).toBe(true);
            expect(JSON.parse(await vfs.readFile('/settings/world_info_global_select.json'))).toEqual(['GlobalLore']);
        } finally {
            await saveSettings(owner, baselineSettings, { syncGate: false });
        }
    });

    test('resolveBoundWorldBooks exposes multi-book chat_metadata.world_info arrays and dedicated persona lorebooks with pu.persona_description_lorebook priority', async () => {
        const baselineSettings = structuredClone(await getSettings(owner));
        const baselineCard = JSON.parse(await createVfs().readFile(`/character/by-avatar/${avatarName}/card.json`));
        const setupVfs = createVfs();
        try {
            await setupVfs.writeFile('/worldbooks/all/ChatBookA/book.json', JSON.stringify({ entries: {} }));
            await setupVfs.writeFile('/worldbooks/all/ChatBookB/book.json', JSON.stringify({ entries: {} }));
            await setupVfs.writeFile('/worldbooks/all/DedicatedLore/book.json', JSON.stringify({ entries: {} }));
            await setupVfs.writeFile('/worldbooks/all/ActivePersonaLore/book.json', JSON.stringify({ entries: {} }));

            // Attach multi-book chat_metadata.world_info array
            await setupVfs.writeFile('/chat/metadata.json', JSON.stringify({ world_info: ['ChatBookA', 'ChatBookB', 'ChatBookA'] }));

            // Attach dedicated persona with lorebook on character card
            const cardWithDedicated = structuredClone(baselineCard);
            cardWithDedicated.data.extensions.luker = {
                ...(cardWithDedicated.data.extensions.luker || {}),
                dedicated_personas: [
                    { avatar: 'ded-knight.png', name: 'Knight', lorebook: 'DedicatedLore' },
                ],
            };
            await setupVfs.writeFile(`/character/by-avatar/${avatarName}/card.json`, JSON.stringify(cardWithDedicated));

            // 1. Dedicated persona selected with empty pu.persona_description_lorebook -> resolves DedicatedLore even when global map has another book
            const settingsDedicated = structuredClone(baselineSettings);
            settingsDedicated.user_avatar = 'ded-knight.png';
            settingsDedicated.power_user = {
                ...(settingsDedicated.power_user || {}),
                persona_description_lorebook: '',
                persona_descriptions: {
                    ...(settingsDedicated.power_user?.persona_descriptions || {}),
                    'ded-knight.png': { lorebook: 'PersonaLore' },
                },
            };
            await saveSettings(owner, settingsDedicated, { syncGate: false });

            const bound1 = JSON.parse(await setupVfs.readFile('/worldbooks/bound.json'));
            expect(bound1.chat).toEqual(['ChatBookA', 'ChatBookB']);
            expect(bound1.persona).toBe('DedicatedLore');
            expect(bound1.ordered).toEqual(expect.arrayContaining(['ChatBookA', 'ChatBookB', 'DedicatedLore']));
            const symlinks1 = await setupVfs.readdir('/worldbooks/bound');
            expect(symlinks1).toEqual(expect.arrayContaining(['ChatBookA', 'ChatBookB', 'DedicatedLore']));

            // 2. pu.persona_description_lorebook takes precedence over both dedicated_personas and persona_descriptions
            const settingsPriority = structuredClone(settingsDedicated);
            settingsPriority.power_user.persona_description_lorebook = 'ActivePersonaLore';
            await saveSettings(owner, settingsPriority, { syncGate: false });

            const bound2 = JSON.parse(await setupVfs.readFile('/worldbooks/bound.json'));
            expect(bound2.persona).toBe('ActivePersonaLore');
            expect(bound2.ordered).toContain('ActivePersonaLore');
        } finally {
            await saveSettings(owner, baselineSettings, { syncGate: false });
            await setupVfs.writeFile(`/character/by-avatar/${avatarName}/card.json`, JSON.stringify(baselineCard));
            await setupVfs.writeFile('/chat/metadata.json', JSON.stringify({}));
        }
    });

    test('preset mv emits domain:preset action:rename with settingsDelta instead of fake delete and still reverts cleanly', async () => {
        const baselineSettings = structuredClone(await getSettings(owner));
        const setupVfs = createVfs();
        try {
            await setupVfs.writeFile('/preset/openai/MvOrigin.json', JSON.stringify({ temperature: 0.64 }));
            const nextSettings = structuredClone(await getSettings(owner));
            nextSettings.oai_settings = {
                ...(nextSettings.oai_settings || {}),
                preset_settings_openai: 'MvOrigin',
                global_preset_settings_openai: 'MvOrigin',
            };
            await saveSettings(owner, nextSettings, { syncGate: false });

            const events = [];
            const ledger = createTurnLedgerManager();
            ledger.beginTurn(owner, { sessionId: 'sess-preset-rename-evt', turnId: 'turn-preset-rename-evt' });
            const mvVfs = createVfs({
                turnLedger: ledger,
                turnId: 'turn-preset-rename-evt',
                onMutated: (evt) => { events.push(evt); },
            });

            await mvVfs.mv('/preset/openai/MvOrigin.json', '/preset/openai/MvRenamed.json');

            const presetEvents = events.filter((e) => e?.domain === 'preset');
            expect(presetEvents).toHaveLength(1);
            expect(presetEvents[0].action).toBe('rename');
            expect(presetEvents[0].target).toEqual({ apiId: 'openai', name: 'MvOrigin', newName: 'MvRenamed' });
            expect(Array.isArray(presetEvents[0].settingsDelta?.operations)).toBe(true);
            expect(presetEvents[0].settingsDelta.operations.length).toBeGreaterThan(0);
            expect(presetEvents.some((e) => e.action === 'delete')).toBe(false);

            await ledger.finalizeTurn(owner, { sessionId: 'sess-preset-rename-evt', turnId: 'turn-preset-rename-evt' });
            const rev = await ledger.revertTurn(owner, {
                turnId: 'turn-preset-rename-evt',
                readResourceState: (r) => mvVfs.readResourceState(r),
                preflightResourceState: (p) => mvVfs.preflightResourceState(p),
                applyResourceState: (p) => mvVfs.applyResourceState(p),
            });
            expect(rev.ok).toBe(true);
            expect(await mvVfs.exists('/preset/openai/MvOrigin.json')).toBe(true);
            expect(await mvVfs.exists('/preset/openai/MvRenamed.json')).toBe(false);
        } finally {
            await saveSettings(owner, baselineSettings, { syncGate: false });
        }
    });

    test('themes VFS supports read-only builtins, cp -r copy, split custom.css editing, active switching, mv rename, rm, and TurnLedger revert', async () => {
        const baselineSettings = structuredClone(await getSettings(owner));
        const ledger = createTurnLedgerManager();
        const events = [];
        try {
            const vfs = createVfs();
            const builtinNames = await vfs.readdir('/themes/builtin');
            expect(builtinNames).toContain('Lens');

            const lensJson = JSON.parse(await vfs.readFile('/themes/builtin/Lens/theme.json'));
            expect(lensJson.name).toBe('Lens');
            expect(lensJson.custom_css).toBeUndefined();
            const lensCss = await vfs.readFile('/themes/builtin/Lens/custom.css');
            expect(lensCss.length).toBeGreaterThan(20);

            await expect(vfs.writeFile('/themes/builtin/Lens/custom.css', 'body{}')).rejects.toThrow(/EROFS/);

            // Copy built-in Lens to a user theme, edit CSS, activate, and rename inside a tracked turn
            ledger.beginTurn(owner, { sessionId: 'sess-themes', turnId: 'turn-themes-1' });
            const tVfs = createVfs({
                turnLedger: ledger,
                turnId: 'turn-themes-1',
                onMutated: (ev) => { events.push(ev); },
            });

            await tVfs.cp('/themes/builtin/Lens', '/themes/user/MyLens', { recursive: true });
            expect(await tVfs.readdir('/themes/user')).toContain('MyLens');
            const copiedCss = await tVfs.readFile('/themes/user/MyLens/custom.css');
            expect(copiedCss).toBe(lensCss);

            await tVfs.writeFile('/themes/user/MyLens/custom.css', `${copiedCss}\n/* custom-accent */`);
            await tVfs.writeFile('/themes/active.json', JSON.stringify({ name: 'MyLens', source: 'user' }));
            const activeAfter = JSON.parse(await tVfs.readFile('/themes/active.json'));
            expect(activeAfter).toEqual({ name: 'MyLens', source: 'user' });

            await tVfs.mv('/themes/user/MyLens', '/themes/user/MyLensRenamed');
            expect(await tVfs.exists('/themes/user/MyLens/theme.json')).toBe(false);
            expect(await tVfs.exists('/themes/user/MyLensRenamed/custom.css')).toBe(true);
            const activeAfterRename = JSON.parse(await tVfs.readFile('/themes/active.json'));
            expect(activeAfterRename.name).toBe('MyLensRenamed');

            expect(events.some(e => e.domain === 'theme' && e.action === 'activate')).toBe(true);
            expect(events.some(e => e.domain === 'theme' && e.action === 'rename')).toBe(true);

            await ledger.finalizeTurn(owner, { sessionId: 'sess-themes', turnId: 'turn-themes-1' });
            const rev = await ledger.revertTurn(owner, {
                turnId: 'turn-themes-1',
                readResourceState: (r) => tVfs.readResourceState(r),
                preflightResourceState: (p) => tVfs.preflightResourceState(p),
                applyResourceState: (p) => tVfs.applyResourceState(p),
            });
            expect(rev.ok).toBe(true);
            expect(await tVfs.exists('/themes/user/MyLensRenamed/theme.json')).toBe(false);
            expect(await tVfs.exists('/themes/user/MyLens/theme.json')).toBe(false);

            // Also verify delete + revert restores both theme.json and custom.css cleanly
            await vfs.cp('/themes/builtin/Lens', '/themes/user/ToDeleteTheme', { recursive: true });
            await vfs.writeFile('/themes/user/ToDeleteTheme/custom.css', '/* survive-revert */');

            ledger.beginTurn(owner, { sessionId: 'sess-themes', turnId: 'turn-themes-del' });
            const delVfs = createVfs({ turnLedger: ledger, turnId: 'turn-themes-del' });
            await delVfs.rm('/themes/user/ToDeleteTheme', { recursive: true });
            expect(await delVfs.exists('/themes/user/ToDeleteTheme/theme.json')).toBe(false);
            await ledger.finalizeTurn(owner, { sessionId: 'sess-themes', turnId: 'turn-themes-del' });
            const revDel = await ledger.revertTurn(owner, {
                turnId: 'turn-themes-del',
                readResourceState: (r) => delVfs.readResourceState(r),
                preflightResourceState: (p) => delVfs.preflightResourceState(p),
                applyResourceState: (p) => delVfs.applyResourceState(p),
            });
            expect(revDel.ok).toBe(true);
            expect(await delVfs.readFile('/themes/user/ToDeleteTheme/custom.css')).toBe('/* survive-revert */');
            await vfs.rm('/themes/user/ToDeleteTheme', { recursive: true });
        } finally {
            await saveSettings(owner, baselineSettings, { syncGate: false });
        }
    });

    test('runtime code public/server mounts and /admin/config.yaml enforce admin gating, safety validation, and TurnLedger revert', async () => {
        const tmpConfig = path.join(tempRoot, 'test-config.yaml');
        const initialYaml = 'listen: false\nwhitelistMode: true\nprotocol:\n  ipv4: true\n  ipv6: false\n';
        fs.writeFileSync(tmpConfig, initialYaml, 'utf8');

        // Non-admin in multi-user mode: public code allowed, server code & /admin denied
        const nonAdminVfs = createVfs({
            owner: { ...owner, isAdmin: false },
            enableUserAccounts: true,
            configPath: tmpConfig,
        });
        expect(await nonAdminVfs.readdir('/')).not.toContain('admin');
        expect(await nonAdminVfs.readdir('/runtime/code')).toEqual(['public', 'scripts', 'user-extensions']);
        expect(await nonAdminVfs.readdir('/runtime/code/public')).toEqual(expect.arrayContaining(['css', 'script.js', 'style.css']));
        expect(await nonAdminVfs.readFile('/runtime/code/public/style.css')).toContain(':root');
        await expect(nonAdminVfs.readdir('/runtime/code/server')).rejects.toThrow(/EACCES/);
        await expect(nonAdminVfs.readFile('/runtime/code/server/util.js')).rejects.toThrow(/EACCES/);
        await expect(nonAdminVfs.readFile('/admin/config.yaml')).rejects.toThrow(/EACCES/);
        await expect(nonAdminVfs.writeFile('/admin/config.yaml', initialYaml)).rejects.toThrow(/EACCES/);

        // Admin in multi-user mode: full read on server code, validated read/write + Undo on config.yaml
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-admin', turnId: 'turn-admin-1' });
        const adminVfs = createVfs({
            owner: { ...owner, isAdmin: true },
            enableUserAccounts: true,
            configPath: tmpConfig,
            turnLedger: ledger,
            turnId: 'turn-admin-1',
        });
        expect(await adminVfs.readdir('/')).toContain('admin');
        expect(await adminVfs.readdir('/runtime/code')).toContain('server');
        expect(await adminVfs.readFile('/runtime/code/server/config-safety.js')).toContain('validateConfigSafety');
        expect(await adminVfs.readFile('/admin/config.yaml')).toBe(initialYaml);

        // Safety validator blocks unsafe config (listen: true with all auth disabled)
        const unsafeYaml = 'listen: true\nwhitelistMode: false\nbasicAuthMode: false\nenableUserAccounts: false\n';
        await expect(adminVfs.writeFile('/admin/config.yaml', unsafeYaml)).rejects.toThrow(/EINVAL/);
        expect(fs.readFileSync(tmpConfig, 'utf8')).toBe(initialYaml);

        // Safe update succeeds and reverts cleanly
        const updatedYaml = 'listen: false\nwhitelistMode: true\nport: 8123\nprotocol:\n  ipv4: true\n  ipv6: false\n';
        await adminVfs.writeFile('/admin/config.yaml', updatedYaml);
        expect(fs.readFileSync(tmpConfig, 'utf8')).toBe(updatedYaml);
        await ledger.finalizeTurn(owner, { sessionId: 'sess-admin', turnId: 'turn-admin-1' });

        const rev = await ledger.revertTurn(owner, {
            turnId: 'turn-admin-1',
            readResourceState: (r) => adminVfs.readResourceState(r),
            preflightResourceState: (p) => adminVfs.preflightResourceState(p),
            applyResourceState: (p) => adminVfs.applyResourceState(p),
        });
        expect(rev.ok).toBe(true);
        expect(fs.readFileSync(tmpConfig, 'utf8')).toBe(initialYaml);
    });

    test('headless /chats and /groups mounts support cross-chat edits, writable floors.jsonl, middle-floor deletion, floor-state-logs editing, and TurnLedger revert', async () => {
        const ledger = createTurnLedgerManager();
        // Headless VFS (no activeTabContext!)
        const headlessVfs = createVfs({ activeTabContext: null });

        // 1. /groups CRUD + TurnLedger revert
        ledger.beginTurn(owner, { sessionId: 'sess-p2', turnId: 'turn-groups-1' });
        const gVfs = createVfs({ activeTabContext: null, turnLedger: ledger, turnId: 'turn-groups-1' });
        const createdGroup = await gVfs.writeFile('/groups/by-id/new.json', JSON.stringify({
            name: 'Headless Party',
            members: [avatarName],
        }));
        const groupId = createdGroup.id;
        expect(await gVfs.readdir('/groups/by-id')).toContain(`${groupId}.json`);
        const catalog = JSON.parse(await gVfs.readFile('/groups/catalog.json'));
        expect(catalog.some(g => g.id === groupId && g.name === 'Headless Party')).toBe(true);

        // Create a group chat under /chats/by-group/<groupId>/<chat>
        const gChatBase = `/chats/by-group/${groupId}/party-chat-1`;
        await gVfs.writeFile(`${gChatBase}/floors.jsonl`, [
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'Welcome to the party.' }),
            JSON.stringify({ name: 'User', is_user: true, mes: 'Let us begin.' }),
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'Onward!' }),
        ].join('\n') + '\n');
        expect(await gVfs.readdir(`/chats/by-group/${groupId}`)).toContain('party-chat-1');
        expect(JSON.parse(await gVfs.readFile(`${gChatBase}/floors/1.json`)).mes).toBe('Let us begin.');

        await ledger.finalizeTurn(owner, { sessionId: 'sess-p2', turnId: 'turn-groups-1' });

        // 2. Solo multi-chat headless access, writable floors.jsonl, middle-floor rm, floor-state-logs surgery, and full Undo
        const soloChatBase = `/chats/by-character/${avatarName}/headless-branch`;
        await headlessVfs.writeFile(`${soloChatBase}/floors.jsonl`, [
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'Floor Zero' }),
            JSON.stringify({ name: 'User', is_user: true, mes: 'Floor One (middle)' }),
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'Floor Two' }),
        ].join('\n') + '\n');
        await headlessVfs.writeFile(`${soloChatBase}/floor-state/stats.json`, JSON.stringify({ hp: 100, gold: 10 }));

        // Verify floor-state-logs exposes raw commits[] and allows surgical correction
        const rawLog = JSON.parse(await headlessVfs.readFile(`${soloChatBase}/floor-state-logs/stats.json`));
        expect(Array.isArray(rawLog.commits)).toBe(true);
        expect(rawLog.commits.length).toBeGreaterThan(0);

        ledger.beginTurn(owner, { sessionId: 'sess-p2', turnId: 'turn-chat-surgery' });
        const sVfs = createVfs({ activeTabContext: null, turnLedger: ledger, turnId: 'turn-chat-surgery' });

        // Delete middle floor #1
        await sVfs.rm(`${soloChatBase}/floors/1.json`);
        const afterMidDelete = (await sVfs.readFile(`${soloChatBase}/floors.jsonl`)).trim().split('\n').map(l => JSON.parse(l));
        expect(afterMidDelete.map(m => m.mes)).toEqual(['Floor Zero', 'Floor Two']);

        // Rewrite floors.jsonl directly (replace text + append)
        await sVfs.writeFile(`${soloChatBase}/floors.jsonl`, [
            JSON.stringify({ index: 0, name: 'Alice', is_user: false, mes: 'Floor Zero Edited' }),
            JSON.stringify({ index: 1, name: 'Alice', is_user: false, mes: 'Floor Two' }),
            JSON.stringify({ index: 2, name: 'User', is_user: true, mes: 'Floor Three Added' }),
        ].join('\n') + '\n');
        const floor0 = JSON.parse(await sVfs.readFile(`${soloChatBase}/floors/0.json`));
        expect(floor0.mes).toBe('Floor Zero Edited');
        expect(floor0.index).toBeUndefined();

        // Directly patch raw floor-state-logs commits[]
        const editedLog = {
            version: rawLog.version,
            commits: [
                { floor: 0, swipeId: 0, patches: [{ op: 'replace', path: '', value: { hp: 77, gold: 999 } }] },
            ],
        };
        await sVfs.writeFile(`${soloChatBase}/floor-state-logs/stats.json`, JSON.stringify(editedLog));
        expect(JSON.parse(await sVfs.readFile(`${soloChatBase}/floor-state/stats.json`))).toEqual({ hp: 77, gold: 999 });

        // Write per-chat memory-graph node headlessly
        await sVfs.writeFile(`${soloChatBase}/memory-graph/nodes/n_1.json`, JSON.stringify({
            id: 'n_1',
            type: 'fact',
            title: 'Headless Memory',
            content: 'Stored without any browser tab',
            seqFrom: 1,
            seqTo: 1,
        }));
        expect(JSON.parse(await sVfs.readFile(`${soloChatBase}/memory-graph/overview.json`)).nodeCount).toBe(1);

        await ledger.finalizeTurn(owner, { sessionId: 'sess-p2', turnId: 'turn-chat-surgery' });
        const revSurgery = await ledger.revertTurn(owner, {
            turnId: 'turn-chat-surgery',
            readResourceState: (r) => sVfs.readResourceState(r),
            preflightResourceState: (p) => sVfs.preflightResourceState(p),
            applyResourceState: (p) => sVfs.applyResourceState(p),
        });
        expect(revSurgery.ok).toBe(true);

        const restoredFloors = (await headlessVfs.readFile(`${soloChatBase}/floors.jsonl`)).trim().split('\n').map(l => JSON.parse(l));
        expect(restoredFloors.map(m => m.mes)).toEqual(['Floor Zero', 'Floor One (middle)', 'Floor Two']);
        expect(JSON.parse(await headlessVfs.readFile(`${soloChatBase}/floor-state/stats.json`))).toEqual({ hp: 100, gold: 10 });

        // 3. Atomic chat mv rename within same character
        await headlessVfs.mv(`${soloChatBase}`, `/chats/by-character/${avatarName}/headless-renamed`);
        expect(await headlessVfs.readdir(`/chats/by-character/${avatarName}`)).toContain('headless-renamed');
        expect(await headlessVfs.readdir(`/chats/by-character/${avatarName}`)).not.toContain('headless-branch');

        // Cleanup group created in step 1
        await headlessVfs.rm(`/groups/by-id/${groupId}.json`);
        expect(await headlessVfs.exists(`/groups/by-id/${groupId}.json`)).toBe(false);
    });

    test('character lifecycle (create, CardApp tree, mv rename, Trash-backed rm & pinned Undo), worldbook mv rename, and remaining /settings slices', async () => {
        const ledger = createTurnLedgerManager();

        // 1. Create a new character via /character/by-avatar/new/card.json + CardApp files + TurnLedger Undo revert-delete
        ledger.beginTurn(owner, { sessionId: 'sess-p3', turnId: 'turn-char-create' });
        const vfsCreate = createVfs({ activeTabContext: null, turnLedger: ledger, turnId: 'turn-char-create' });

        const created = await vfsCreate.writeFile('/character/by-avatar/new/card.json', JSON.stringify({
            name: 'NewHero',
            description: 'Born from VFS',
            data: {
                name: 'NewHero',
                description: 'Born from VFS',
                extensions: { card_app: { enabled: true, entry: 'index.html' } },
            },
        }));
        const createdAv = created.avatar;
        expect(createdAv).toMatch(/\.png$/);
        expect(await vfsCreate.exists(`/character/by-avatar/${createdAv}/card.json`)).toBe(true);

        // CardApp text & binary CRUD, mkdir, mv, and .git rejection
        await vfsCreate.mkdir(`/character/by-avatar/${createdAv}/card-app/components`, { recursive: true });
        await vfsCreate.writeFile(`/character/by-avatar/${createdAv}/card-app/index.html`, '<h1>Hello CardApp</h1>');
        await vfsCreate.writeFile(`/character/by-avatar/${createdAv}/card-app/components/panel.js`, 'export const x = 1;');
        const binBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
        await vfsCreate.writeFile(`/character/by-avatar/${createdAv}/card-app/icon.png`, binBytes);
        await expect(
            vfsCreate.writeFile(`/character/by-avatar/${createdAv}/card-app/.git/config`, 'bad'),
        ).rejects.toThrow(/EINVAL/);

        expect(await vfsCreate.readFile(`/character/by-avatar/${createdAv}/card-app/index.html`)).toBe('<h1>Hello CardApp</h1>');
        expect(Array.from(await vfsCreate.readFileBuffer(`/character/by-avatar/${createdAv}/card-app/icon.png`))).toEqual(Array.from(binBytes));
        await vfsCreate.mv(
            `/character/by-avatar/${createdAv}/card-app/components/panel.js`,
            `/character/by-avatar/${createdAv}/card-app/components/hud.js`,
        );
        expect(await vfsCreate.exists(`/character/by-avatar/${createdAv}/card-app/components/hud.js`)).toBe(true);
        expect(await vfsCreate.exists(`/character/by-avatar/${createdAv}/card-app/components/panel.js`)).toBe(false);

        await ledger.finalizeTurn(owner, { sessionId: 'sess-p3', turnId: 'turn-char-create' });

        // Undo character creation + CardApp files cleanly removes them
        const revCreate = await ledger.revertTurn(owner, {
            turnId: 'turn-char-create',
            readResourceState: (r) => vfsCreate.readResourceState(r),
            preflightResourceState: (p) => vfsCreate.preflightResourceState(p),
            applyResourceState: (p) => vfsCreate.applyResourceState(p),
        });
        expect(revCreate.ok).toBe(true);
        expect(await vfsCreate.exists(`/character/by-avatar/${createdAv}/card.json`)).toBe(false);

        // 2. Explicit character create + atomic mv rename + Trash-backed delete (character, chat, group) pinned across TTL sweep + TurnLedger restore
        const headless = createVfs({ activeTabContext: null });
        await headless.writeFile('/character/by-avatar/BetaHero.png/card.json', JSON.stringify({
            name: 'BetaHero',
            data: { name: 'BetaHero', description: 'Ready to move' },
        }));
        await headless.writeFile('/character/by-avatar/BetaHero.png/card-app/app.js', 'console.log("beta");');
        await headless.writeFile('/chats/by-character/BetaHero.png/beta-chat/floors.jsonl', JSON.stringify({
            name: 'BetaHero',
            is_user: false,
            mes: 'Hi from Beta!',
        }) + '\n');

        await headless.mv('/character/by-avatar/BetaHero.png', '/character/by-avatar/GammaHero.png');
        expect(await headless.exists('/character/by-avatar/BetaHero.png')).toBe(false);
        expect(await headless.exists('/character/by-avatar/GammaHero.png/card.json')).toBe(true);
        expect(await headless.readFile('/character/by-avatar/GammaHero.png/card-app/app.js')).toBe('console.log("beta");');
        expect(await headless.readdir('/chats/by-character/GammaHero.png')).toContain('beta-chat');

        // Also prepare a chat & a group for Trash-backed deletion
        await headless.writeFile(`/chats/by-character/${avatarName}/trash-me-chat/floors.jsonl`, JSON.stringify({
            name: 'Alice',
            is_user: false,
            mes: 'Keep me in trash!',
        }) + '\n');
        const createdGroup = await headless.writeFile('/groups/by-id/new.json', JSON.stringify({
            name: 'Trashable Group',
            members: [avatarName],
        }));
        const trashGroupId = createdGroup.id;

        ledger.beginTurn(owner, { sessionId: 'sess-p3', turnId: 'turn-trash-del' });
        const vfsDel = createVfs({ activeTabContext: null, turnLedger: ledger, turnId: 'turn-trash-del' });
        await expect(vfsDel.rm('/character/by-avatar/GammaHero.png')).rejects.toThrow(/EISDIR/);
        await vfsDel.rm('/character/by-avatar/GammaHero.png', { recursive: true });
        await vfsDel.rm(`/chats/by-character/${avatarName}/trash-me-chat`, { recursive: true });
        await vfsDel.rm(`/groups/by-id/${trashGroupId}.json`);
        await ledger.finalizeTurn(owner, { sessionId: 'sess-p3', turnId: 'turn-trash-del' });

        expect(await headless.exists('/character/by-avatar/GammaHero.png')).toBe(false);
        expect(await headless.exists(`/chats/by-character/${avatarName}/trash-me-chat`)).toBe(false);
        expect(await headless.exists(`/groups/by-id/${trashGroupId}.json`)).toBe(false);

        // Pinned Trash entries survive far-future TTL sweep!
        const sweepRes = await sweepExpiredTrashEntries(tempRoot, { now: () => Date.now() + 24 * 60 * 60 * 1000 });
        expect(sweepRes.removed).toBe(0);

        // TurnLedger Undo restores character (+ CardApp + chats), solo chat, and group atomically
        const revDel = await ledger.revertTurn(owner, {
            turnId: 'turn-trash-del',
            readResourceState: (r) => vfsDel.readResourceState(r),
            preflightResourceState: (p) => vfsDel.preflightResourceState(p),
            applyResourceState: (p) => vfsDel.applyResourceState(p),
        });
        expect(revDel.ok).toBe(true);
        expect(await headless.exists('/character/by-avatar/GammaHero.png/card.json')).toBe(true);
        expect(await headless.readFile('/character/by-avatar/GammaHero.png/card-app/app.js')).toBe('console.log("beta");');
        expect(await headless.readdir('/chats/by-character/GammaHero.png')).toContain('beta-chat');
        expect(JSON.parse(await headless.readFile(`/chats/by-character/${avatarName}/trash-me-chat/floors/0.json`)).mes).toBe('Keep me in trash!');
        expect(JSON.parse(await headless.readFile(`/groups/by-id/${trashGroupId}.json`)).name).toBe('Trashable Group');

        // 3. Worldbook atomic mv rename (cascades bound card + globalSelect) + TurnLedger Undo
        await saveWorldInfo(owner, 'OldLore', { entries: { 0: { uid: 0, key: ['dragon'], content: 'Fire', disable: false } } });
        const gammaCard = JSON.parse(await headless.readFile('/character/by-avatar/GammaHero.png/card.json'));
        gammaCard.data.extensions = { ...(gammaCard.data.extensions || {}), world: 'OldLore' };
        await headless.writeFile('/character/by-avatar/GammaHero.png/card.json', JSON.stringify(gammaCard));
        await headless.writeFile('/settings/world_info_global_select.json', JSON.stringify(['OldLore']));

        ledger.beginTurn(owner, { sessionId: 'sess-p3', turnId: 'turn-wb-mv' });
        const vfsWb = createVfs({ activeTabContext: null, turnLedger: ledger, turnId: 'turn-wb-mv' });
        await vfsWb.mv('/worldbooks/all/OldLore', '/worldbooks/all/NewLore');
        await ledger.finalizeTurn(owner, { sessionId: 'sess-p3', turnId: 'turn-wb-mv' });

        expect(await headless.exists('/worldbooks/all/OldLore')).toBe(false);
        expect(await headless.exists('/worldbooks/all/NewLore/entries/0.json')).toBe(true);
        expect(JSON.parse(await headless.readFile('/character/by-avatar/GammaHero.png/card.json')).data.extensions.world).toBe('NewLore');
        expect(JSON.parse(await headless.readFile('/settings/world_info_global_select.json'))).toEqual(['NewLore']);

        const revWb = await ledger.revertTurn(owner, {
            turnId: 'turn-wb-mv',
            readResourceState: (r) => vfsWb.readResourceState(r),
            preflightResourceState: (p) => vfsWb.preflightResourceState(p),
            applyResourceState: (p) => vfsWb.applyResourceState(p),
        });
        expect(revWb.ok).toBe(true);
        expect(await headless.exists('/worldbooks/all/OldLore/entries/0.json')).toBe(true);
        expect(await headless.exists('/worldbooks/all/NewLore')).toBe(false);
        expect(JSON.parse(await headless.readFile('/character/by-avatar/GammaHero.png/card.json')).data.extensions.world).toBe('OldLore');
        expect(JSON.parse(await headless.readFile('/settings/world_info_global_select.json'))).toEqual(['OldLore']);

        // 4. Remaining /settings/ slices: world_info.json, tags.json, persona.json, generation.json, moving_ui/<name>.json + Undo
        const settingsList = await headless.readdir('/settings');
        for (const expected of ['world_info.json', 'tags.json', 'persona.json', 'generation.json', 'moving_ui']) {
            expect(settingsList).toContain(expected);
        }

        ledger.beginTurn(owner, { sessionId: 'sess-p3', turnId: 'turn-settings-p3' });
        const vfsSet = createVfs({ activeTabContext: null, turnLedger: ledger, turnId: 'turn-settings-p3' });

        await vfsSet.writeFile('/settings/world_info.json', JSON.stringify({ world_info_depth: 7, world_info_budget: 33 }));
        // Nested world_info.globalSelect must stay intact
        expect(JSON.parse(await vfsSet.readFile('/settings/world_info_global_select.json'))).toEqual(['OldLore']);
        expect(JSON.parse(await vfsSet.readFile('/settings/world_info.json')).world_info_depth).toBe(7);

        await vfsSet.writeFile('/settings/tags.json', JSON.stringify({
            tags: [{ id: 't1', name: 'Sci-Fi' }],
            tag_map: { [avatarName]: ['t1'] },
        }));
        expect(JSON.parse(await vfsSet.readFile('/settings/tags.json')).tags[0].name).toBe('Sci-Fi');

        await vfsSet.writeFile('/settings/persona.json', JSON.stringify({
            user_avatar: 'hero.png',
            personas: { 'hero.png': 'Commander' },
            persona_descriptions: { 'hero.png': { description: 'Starship captain', position: 0 } },
            default_persona: 'hero.png',
        }));
        const personaAfter = JSON.parse(await vfsSet.readFile('/settings/persona.json'));
        expect(personaAfter.user_avatar).toBe('hero.png');
        expect(personaAfter.personas['hero.png']).toBe('Commander');

        await vfsSet.writeFile('/settings/generation.json', JSON.stringify({ amount_gen: 512, max_context: 8192 }));
        expect(JSON.parse(await vfsSet.readFile('/settings/generation.json')).amount_gen).toBe(512);

        await vfsSet.writeFile('/settings/moving_ui/Compact.json', JSON.stringify({ sheld: { width: '60vw' } }));
        expect(await vfsSet.readdir('/settings/moving_ui')).toContain('Compact.json');
        expect(JSON.parse(await vfsSet.readFile('/settings/moving_ui/Compact.json')).sheld.width).toBe('60vw');

        await ledger.finalizeTurn(owner, { sessionId: 'sess-p3', turnId: 'turn-settings-p3' });
        const revSet = await ledger.revertTurn(owner, {
            turnId: 'turn-settings-p3',
            readResourceState: (r) => vfsSet.readResourceState(r),
            preflightResourceState: (p) => vfsSet.preflightResourceState(p),
            applyResourceState: (p) => vfsSet.applyResourceState(p),
        });
        expect(revSet.ok).toBe(true);
        expect(await headless.exists('/settings/moving_ui/Compact.json')).toBe(false);
        expect(JSON.parse(await headless.readFile('/settings/tags.json')).tags).toEqual([]);
        expect(JSON.parse(await headless.readFile('/settings/persona.json')).user_avatar).toBe('');
    });

    test('/assets/{fonts,backgrounds,avatars,sprites} binary VFS with bash cp from /attachments and character avatar.png swap preserving V2 metadata', async () => {
        const ledger = createTurnLedgerManager();

        // Prepare realistic attachment files on disk (a WOFF2-header font + a real PNG image from default avatar)
        const fontAttachmentPath = path.join(fixturesRoot, 'DreamSerif.woff2');
        const fakeWoff2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
        fs.writeFileSync(fontAttachmentPath, fakeWoff2);

        const portraitAttachmentPath = path.join(fixturesRoot, 'portrait.png');
        const defaultAvatarPng = fs.readFileSync(path.join(REPO_ROOT, 'public', 'img', 'ai4.png'));
        fs.writeFileSync(portraitAttachmentPath, defaultAvatarPng);

        const attachments = [
            { virtualName: 'DreamSerif.woff2', realTarget: fontAttachmentPath, size: fakeWoff2.length },
            { virtualName: 'portrait.png', realTarget: portraitAttachmentPath, size: defaultAvatarPng.length },
        ];

        // Seed character custom description so we verify avatar.png swap preserves embedded V2 metadata
        const baseVfs = createVfs({ activeTabContext: null, attachments });
        const cardBefore = JSON.parse(await baseVfs.readFile(`/character/by-avatar/${avatarName}/card.json`));
        cardBefore.data.description = 'Preserve this exact V2 description across avatar swap';
        await baseVfs.writeFile(`/character/by-avatar/${avatarName}/card.json`, JSON.stringify(cardBefore));

        ledger.beginTurn(owner, { sessionId: 'sess-p4', turnId: 'turn-assets-1' });
        const vfs = createVfs({ activeTabContext: null, attachments, turnLedger: ledger, turnId: 'turn-assets-1' });
        const bash = new Bash({ fs: vfs });

        // 1. Natural bash `cp` from /attachments to /assets/fonts/ invokes uploadFont & populates catalog.json
        const cpFont = await bash.exec('cp /attachments/DreamSerif.woff2 /assets/fonts/DreamSerif.woff2');
        expect(cpFont.exitCode).toBe(0);

        const fontCatalog = JSON.parse(await vfs.readFile('/assets/fonts/catalog.json'));
        expect(fontCatalog).toHaveLength(1);
        expect(fontCatalog[0].name).toBe('DreamSerif');
        expect(fontCatalog[0].format).toBe('woff2');
        expect(fontCatalog[0].family).toMatch(/^LukerFont_f_/);
        const fontFile = fontCatalog[0].file;
        expect(await vfs.readdir('/assets/fonts')).toContain(fontFile);

        // Invalid binary rejected by uploadFont magic-byte check
        await expect(vfs.writeFile('/assets/fonts/Bad.woff2', Buffer.from('not-a-font'))).rejects.toThrow();

        // Font display rename via mv
        await vfs.mv(`/assets/fonts/${fontFile}`, '/assets/fonts/DreamSerifRenamed');
        const renamedCatalog = JSON.parse(await vfs.readFile('/assets/fonts/catalog.json'));
        expect(renamedCatalog[0].name).toBe('DreamSerifRenamed');

        // 2. Backgrounds (with subfolder), avatars, and sprites binary CRUD + mv
        await vfs.mkdir('/assets/backgrounds/scifi', { recursive: true });
        const cpBg = await bash.exec('cp /attachments/portrait.png /assets/backgrounds/scifi/bridge.png');
        expect(cpBg.exitCode).toBe(0);
        expect(await vfs.readdir('/assets/backgrounds/scifi')).toContain('bridge.png');
        await vfs.mv('/assets/backgrounds/scifi/bridge.png', '/assets/backgrounds/scifi/deck.png');
        expect(await vfs.exists('/assets/backgrounds/scifi/deck.png')).toBe(true);
        expect(await vfs.exists('/assets/backgrounds/scifi/bridge.png')).toBe(false);

        const cpUserAv = await bash.exec('cp /attachments/portrait.png /assets/avatars/player.png');
        expect(cpUserAv.exitCode).toBe(0);
        expect(await vfs.readdir('/assets/avatars')).toContain('player.png');

        await vfs.mkdir('/assets/sprites/Alice', { recursive: true });
        const cpSprite = await bash.exec('cp /attachments/portrait.png /assets/sprites/Alice/joy.png');
        expect(cpSprite.exitCode).toBe(0);
        expect(await vfs.readdir('/assets/sprites')).toContain('Alice');
        // Character card PNGs in characters/ root must never leak into /assets/sprites listing
        expect(await vfs.readdir('/assets/sprites')).not.toContain(avatarName);
        expect(await vfs.readdir('/assets/sprites/Alice')).toContain('joy.png');

        // 3. Character avatar.png binary swap via bash cp preserves embedded V2 character JSON
        const cpCharAv = await bash.exec(`cp /attachments/portrait.png /character/by-avatar/${avatarName}/avatar.png`);
        expect(cpCharAv.exitCode).toBe(0);
        const cardAfterSwap = JSON.parse(await vfs.readFile(`/character/by-avatar/${avatarName}/card.json`));
        expect(cardAfterSwap.data.description).toBe('Preserve this exact V2 description across avatar swap');
        const swappedBuf = await vfs.readFileBuffer(`/character/by-avatar/${avatarName}/avatar.png`);
        expect(swappedBuf.byteLength).toBeGreaterThan(0);

        await ledger.finalizeTurn(owner, { sessionId: 'sess-p4', turnId: 'turn-assets-1' });

        // 4. TurnLedger Undo cleans up uploaded font, background, avatar, sprite, and restores original avatar PNG
        const revAssets = await ledger.revertTurn(owner, {
            turnId: 'turn-assets-1',
            readResourceState: (r) => vfs.readResourceState(r),
            preflightResourceState: (p) => vfs.preflightResourceState(p),
            applyResourceState: (p) => vfs.applyResourceState(p),
        });
        expect(revAssets.ok).toBe(true);
        expect(JSON.parse(await baseVfs.readFile('/assets/fonts/catalog.json'))).toEqual([]);
        expect(await baseVfs.exists('/assets/backgrounds/scifi/deck.png')).toBe(false);
        expect(await baseVfs.exists('/assets/avatars/player.png')).toBe(false);
        expect(await baseVfs.exists('/assets/sprites/Alice/joy.png')).toBe(false);
        expect(JSON.parse(await baseVfs.readFile(`/character/by-avatar/${avatarName}/card.json`)).data.description)
            .toBe('Preserve this exact V2 description across avatar swap');
    });

    test('TurnLedger reverts newly created chats, character/chat renames, card-app text-to-binary switches, and empty mg_edges cleanly', async () => {
        const ledger = createTurnLedgerManager();
        const events = [];
        const baseVfs = createVfs({ activeTabContext: null, onMutated: (e) => events.push(e) });

        // Create seed character
        const seedPng = fs.readFileSync(path.join(REPO_ROOT, 'public', 'img', 'ai4.png'));
        await baseVfs.writeFile('/character/by-avatar/RenSource.png/card.json', JSON.stringify({
            name: 'RenSource',
            description: 'Rename revert subject',
        }));
        const turnVfs = (turnId) => createVfs({
            activeTabContext: null,
            turnLedger: ledger,
            turnId,
            onMutated: (e) => events.push(e),
        });

        // 1. Newly created chat via mkdir + metadata + floor reverts cleanly without EINVAL
        ledger.beginTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-new-chat' });
        const v1 = turnVfs('turn-new-chat');
        await v1.mkdir('/chats/by-character/RenSource.png/brand_new_chat');
        await v1.writeFile('/chats/by-character/RenSource.png/brand_new_chat/metadata.json', JSON.stringify({ note: 'fresh' }));
        await v1.writeFile('/chats/by-character/RenSource.png/brand_new_chat/floors/0.json', JSON.stringify({
            name: 'RenSource',
            is_user: false,
            mes: 'First greeting',
        }));
        await ledger.finalizeTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-new-chat' });
        expect(await baseVfs.exists('/chats/by-character/RenSource.png/brand_new_chat/metadata.json')).toBe(true);

        const revNewChat = await ledger.revertTurn(owner, {
            turnId: 'turn-new-chat',
            readResourceState: (r) => baseVfs.readResourceState(r),
            preflightResourceState: (p) => baseVfs.preflightResourceState(p),
            applyResourceState: (p) => baseVfs.applyResourceState(p),
        });
        expect(revNewChat.ok).toBe(true);
        expect(await baseVfs.exists('/chats/by-character/RenSource.png/brand_new_chat/metadata.json')).toBe(false);

        // 2. Chat rename + character rename are recorded and revert atomically
        await baseVfs.writeFile('/chats/by-character/RenSource.png/chat_alpha/floors/0.json', JSON.stringify({
            name: 'RenSource',
            is_user: false,
            mes: 'Alpha floor',
        }));
        ledger.beginTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-chat-rename' });
        const v2 = turnVfs('turn-chat-rename');
        await v2.mv('/chats/by-character/RenSource.png/chat_alpha', '/chats/by-character/RenSource.png/chat_beta');
        const finChatRen = await ledger.finalizeTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-chat-rename' });
        expect(finChatRen.changes).toHaveLength(1);
        expect(finChatRen.changes[0].resourceId).toMatch(/^chat_rename:/);

        const revChatRen = await ledger.revertTurn(owner, {
            turnId: 'turn-chat-rename',
            readResourceState: (r) => baseVfs.readResourceState(r),
            preflightResourceState: (p) => baseVfs.preflightResourceState(p),
            applyResourceState: (p) => baseVfs.applyResourceState(p),
        });
        expect(revChatRen.ok).toBe(true);
        expect(await baseVfs.exists('/chats/by-character/RenSource.png/chat_alpha/floors/0.json')).toBe(true);
        expect(await baseVfs.exists('/chats/by-character/RenSource.png/chat_beta/floors/0.json')).toBe(false);

        ledger.beginTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-char-rename' });
        const v3 = turnVfs('turn-char-rename');
        await v3.mv('/character/by-avatar/RenSource.png', '/character/by-avatar/RenTarget.png');
        const finCharRen = await ledger.finalizeTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-char-rename' });
        expect(finCharRen.changes).toHaveLength(1);
        expect(finCharRen.changes[0].resourceId).toMatch(/^char_rename:/);
        expect(await baseVfs.exists('/character/by-avatar/RenTarget.png/card.json')).toBe(true);

        const revCharRen = await ledger.revertTurn(owner, {
            turnId: 'turn-char-rename',
            readResourceState: (r) => baseVfs.readResourceState(r),
            preflightResourceState: (p) => baseVfs.preflightResourceState(p),
            applyResourceState: (p) => baseVfs.applyResourceState(p),
        });
        expect(revCharRen.ok).toBe(true);
        expect(await baseVfs.exists('/character/by-avatar/RenSource.png/card.json')).toBe(true);
        expect(await baseVfs.exists('/character/by-avatar/RenTarget.png/card.json')).toBe(false);

        // 3. CardApp same-path text -> binary switch inside one turn coalesces into a single resourceId and reverts cleanly
        await baseVfs.writeFile('/character/by-avatar/RenSource.png/card-app/blob.dat', 'initial-plain-text');
        ledger.beginTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-cardapp-switch' });
        const v4 = turnVfs('turn-cardapp-switch');
        await v4.writeFile('/character/by-avatar/RenSource.png/card-app/blob.dat', 'intermediate-text');
        await v4.writeFile('/character/by-avatar/RenSource.png/card-app/blob.dat', seedPng);
        const finCardApp = await ledger.finalizeTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-cardapp-switch' });
        expect(finCardApp.changes).toHaveLength(1);
        expect(finCardApp.changes[0].resourceId).toMatch(/^card_app_file:/);

        const revCardApp = await ledger.revertTurn(owner, {
            turnId: 'turn-cardapp-switch',
            readResourceState: (r) => baseVfs.readResourceState(r),
            preflightResourceState: (p) => baseVfs.preflightResourceState(p),
            applyResourceState: (p) => baseVfs.applyResourceState(p),
        });
        expect(revCardApp.ok).toBe(true);
        expect(await baseVfs.readFile('/character/by-avatar/RenSource.png/card-app/blob.dat')).toBe('initial-plain-text');

        // 4. Newly created mg_edges-only floor_log is removed on revert rather than leaving a stub log
        ledger.beginTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-mg-edges' });
        const v5 = turnVfs('turn-mg-edges');
        await v5.writeFile('/chats/by-character/RenSource.png/chat_alpha/memory-graph/edges.json', JSON.stringify([
            { from: 'a', to: 'b', label: 'knows' },
        ]));
        await ledger.finalizeTurn(owner, { sessionId: 'sess-b4', turnId: 'turn-mg-edges' });
        expect(await baseVfs.exists('/chats/by-character/RenSource.png/chat_alpha/floor-state-logs/memory_graph.json')).toBe(true);

        const revMg = await ledger.revertTurn(owner, {
            turnId: 'turn-mg-edges',
            readResourceState: (r) => baseVfs.readResourceState(r),
            preflightResourceState: (p) => baseVfs.preflightResourceState(p),
            applyResourceState: (p) => baseVfs.applyResourceState(p),
        });
        expect(revMg.ok).toBe(true);
        expect(await baseVfs.exists('/chats/by-character/RenSource.png/chat_alpha/floor-state-logs/memory_graph.json')).toBe(false);
    });
});
