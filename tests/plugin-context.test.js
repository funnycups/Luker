import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { diskCache, invalidateAllCharacterCaches } from '../src/characters/cache.js';
import * as characterService from '../src/characters/service.js';
import { flushChatBackups } from '../src/chats/backups.js';
import { invalidateRecentChatIndex } from '../src/chats/recent-index.js';
import * as chatService from '../src/chats/service.js';
import { USER_DIRECTORY_TEMPLATE } from '../src/constants.js';
import { SECRET_KEYS, SECRETS_FILE } from '../src/endpoints/secrets.js';
import * as fontErrors from '../src/fonts/errors.js';
import * as fontService from '../src/fonts/service.js';
import * as groupErrors from '../src/groups/errors.js';
import * as groupService from '../src/groups/service.js';
import { createHostDescriptor, createPluginContext, SERVER_PLUGIN_API_VERSION } from '../src/plugin-context.js';
import * as presetErrors from '../src/presets/errors.js';
import * as presetService from '../src/presets/service.js';
import { serverDirectory } from '../src/server-directory.js';
import { EVENT_NAMES, serverEvents } from '../src/server-events.js';
import { setupPrivateEndpoints } from '../src/server/private-endpoints.js';
import * as settingsErrors from '../src/settings/errors.js';
import * as settingsService from '../src/settings/service.js';
import { getStorageEngine, initStorage, isStorageInitialized, setReadOnly } from '../src/storage/index.js';
import { BUCKET_TO_DIR } from '../src/storage/repositories/named-doc-repo.js';
import { PRESET_FOLDER_BY_API_ID } from '../src/storage/repositories/preset-repo.js';
import { acquireWriter, setDirtyListener } from '../src/sync/in-progress-gate.js';
import * as themeErrors from '../src/themes/errors.js';
import * as themeService from '../src/themes/service.js';
import * as trashErrors from '../src/trash/errors.js';
import * as trashService from '../src/trash/service.js';
import * as worldInfoErrors from '../src/worldinfo/errors.js';
import * as worldInfoService from '../src/worldinfo/service.js';

const EXPECTED_CHAT_METHODS = [
    'resolveChatTarget',
    'getChat',
    'getChatSummary',
    'searchChats',
    'getRecentChats',
    'exportChat',
    'getChatState',
    'getChatStateBatch',
    'listChatStateNamespaces',
    'saveChat',
    'appendMessages',
    'patchMessages',
    'updateMetadata',
    'patchMetadata',
    'mergeChats',
    'splitChat',
    'renameChat',
    'renameChatAtomic',
    'renameCharacterChats',
    'deleteChat',
    'deleteChatAtomic',
    'deleteGroupAtomic',
    'listGroupChats',
    'branchChatAtomic',
    'convertSoloChatToGroup',
    'importCharacterChats',
    'importGroupChat',
    'patchChatState',
    'setChatState',
    'deleteChatState',
];

const EXPECTED_CHAT_ERRORS = [
    'ChatIntegrityConflictError',
    'ChatPatchValidationError',
    'ChatPatchConflictError',
    'ChatValidationError',
    'classifyChatPatchError',
];

const EXPECTED_CHARACTER_METHODS = [
    'resolveUniqueCharacterName',
    'writeCharacterCard',
    'getCharactersSnapshot',
    'getCharacter',
    'getCharacterResourceView',
    'getCharacterRuntimeMeta',
    'getCharacterSnapshot',
    'listCharacterChats',
    'getCharacterState',
    'getCharacterStateBatch',
    'listCharacterStateNamespaces',
    'exportCharacter',
    'createCharacter',
    'renameCharacter',
    'renameCharacterAtomic',
    'patchCharacter',
    'editCharacter',
    'editCharacterAvatar',
    'editCharacterAttribute',
    'mergeCharacterAttributes',
    'bulkMergeCharacterAttributes',
    'deleteCharacter',
    'deleteCharactersBatch',
    'duplicateCharacter',
    'batchDuplicateCharacters',
    'importCharacter',
    'setCharacterState',
    'patchCharacterState',
    'deleteCharacterState',
];

const EXPECTED_CHARACTER_ERRORS = [
    'CharacterDomainError',
    'CharacterValidationError',
    'CharacterNotFoundError',
    'CharacterInvalidResourceError',
    'CharacterForbiddenError',
];

const EXPECTED_TRASH_METHODS = [
    'stageTrashEntry',
    'restoreTrashEntry',
    'commitTrashEntry',
    'purgeUserTrash',
];

const EXPECTED_TRASH_ERRORS = [
    'TrashError',
    'TrashNotFoundError',
    'TrashValidationError',
    'TrashConflictError',
];

const EXPECTED_WORLD_INFO_METHODS = [
    'normalizeWorldInfoFile',
    'sanitizeImportedWorldInfoFilename',
    'findMatchingWorldInfoFilename',
    'listWorldInfo',
    'listWorldInfoWithMetadata',
    'getWorldInfoListWithMetadata',
    'getWorldInfo',
    'getWorldInfoBatch',
    'saveWorldInfo',
    'patchWorldInfo',
    'importWorldInfo',
    'renameWorldInfo',
    'deleteWorldInfo',
    'deleteWorldInfoBatch',
];

const EXPECTED_WORLD_INFO_ERRORS = [
    'WorldInfoDomainError',
    'WorldInfoValidationError',
    'WorldInfoNotFoundError',
    'WorldInfoConflictError',
    'WorldInfoBoundError',
];

const EXPECTED_PRESET_METHODS = [
    'listPresets',
    'getPreset',
    'getPresetEnvelope',
    'getPresetExtension',
    'savePreset',
    'patchPreset',
    'renamePreset',
    'deletePreset',
    'deletePresetsBatch',
    'getDefaultPreset',
    'restoreDefaultPreset',
    'getPresetState',
    'getPresetStatesBatch',
    'setPresetState',
    'patchPresetState',
    'deletePresetState',
    'deleteAllPresetStates',
    'renamePresetStates',
    'listPresetStateNamespaces',
];

const EXPECTED_PRESET_ERRORS = [
    'PresetDomainError',
    'PresetValidationError',
    'PresetNotFoundError',
    'PresetConflictError',
];

const EXPECTED_THEME_METHODS = [
    'getThemeDirectory',
    'listThemes',
    'getTheme',
    'loadThemesForSettings',
    'saveTheme',
    'patchTheme',
    'renameTheme',
    'deleteTheme',
    'deleteThemesBatch',
];

const EXPECTED_THEME_ERRORS = [
    'ThemeDomainError',
    'ThemeValidationError',
    'ThemeNotFoundError',
    'ThemeReadOnlyError',
    'ThemeConflictError',
];

const EXPECTED_SETTINGS_METHODS = [
    'getSettings',
    'loadOrInitializeSettings',
    'saveSettings',
    'patchSettings',
    'resetSettings',
    'buildSettingsResponse',
    'listSettingsSnapshots',
    'makeSettingsSnapshot',
    'loadSettingsSnapshot',
    'restoreSettingsSnapshot',
];

const EXCLUDED_SETTINGS_EXPORTS = [
    'initSettingsBackups',
    'flushSettingsBackups',
    'getSettingsBackupFilePrefix',
    'getRequestCompressionConfig',
    'loadOrInitializeSettingsReadEntry',
];

const EXPECTED_SETTINGS_ERRORS = [
    'SettingsDomainError',
    'SettingsValidationError',
    'SettingsNotFoundError',
];

const EXPECTED_GROUP_METHODS = [
    'listGroups',
    'getGroupsSnapshot',
    'getGroup',
    'createGroup',
    'editGroup',
    'deleteGroup',
    'saveGroupChatAndRegister',
    'convertSoloChatToGroup',
    'deleteGroupAtomic',
    'importGroupChat',
    'listGroupChats',
];

const EXPECTED_GROUP_ERRORS = [
    'GroupDomainError',
    'GroupValidationError',
    'GroupNotFoundError',
];

const EXPECTED_STORAGE_ERRORS = [
    'ConflictError',
    'NotFoundError',
    'PatchTestFailedError',
    'PatchMissingParentError',
    'UnsupportedPatchOpError',
    'UnsafePatchPathError',
    'StorageReadOnlyError',
    'InvalidArgumentError',
    'RestoreDumpInvalidError',
    'UnreadableResourceError',
];

function buildUserDirectories(userRoot) {
    const directories = {};
    for (const [key, relPath] of Object.entries(USER_DIRECTORY_TEMPLATE)) {
        directories[key] = path.join(userRoot, relPath);
    }
    return directories;
}

function makeSkillPayload(name, body = 'Sample skill body') {
    return {
        files: [
            {
                path: 'SKILL.md',
                content: `---\nname: ${name}\ndescription: Test skill ${name}\n---\n${body}\n`,
            },
        ],
    };
}

afterAll(() => {
    diskCache.dispose();
});

describe('createHostDescriptor & createPluginContext without storage or DATA_ROOT', () => {
    test('constructs frozen host and context cleanly before initStorage() and with DATA_ROOT unset', async () => {
        expect(isStorageInitialized()).toBe(false);
        expect(SERVER_PLUGIN_API_VERSION).toBe(1);

        const prevDataRoot = globalThis.DATA_ROOT;
        delete globalThis.DATA_ROOT;

        try {
            const host = await createHostDescriptor();
            const exitHooks = [];
            const context = createPluginContext({
                host,
                pluginInfo: {
                    id: 'sample-plugin',
                    name: 'Sample Plugin',
                    description: 'Test plugin description',
                },
                pluginDir: '/opt/luker/plugins/sample-plugin',
                registerExitHook: fn => exitHooks.push(fn),
            });

            expect(host.apiVersion).toBe(1);
            expect(host.name).toBe('luker');
            expect(typeof host.version).toBe('string');
            expect(typeof host.compatVersion).toBe('string');
            expect(host.packageName).toBe('@funnycups/luker');
            expect(host.serverDirectory).toBe(serverDirectory);
            expect(typeof host.isDocker).toBe('boolean');
            expect(typeof host.isNpmPackage).toBe('boolean');
            expect(host.dataRoot).toBeNull();
            expect(host.storageMode).toBeNull();
            expect(host.isReadOnly()).toBe(false);
            expect(typeof host.capabilities.hasWasm).toBe('boolean');
            expect(typeof host.capabilities.isMobileRuntime).toBe('boolean');
            expect(host.capabilities.accountsEnabled).toBe(false);

            expect(context.host).toBe(host);
            expect(context.storage.isInitialized()).toBe(false);
            expect(context.storage.isReadOnly()).toBe(false);
            expect(context.storage.getMode()).toBeNull();

            // Verify every top-level and nested namespace object is frozen.
            for (const frozenObj of [
                host,
                host.capabilities,
                context,
                context.plugin,
                context.config,
                context.events,
                context.events.EVENT_NAMES,
                context.users,
                context.chats,
                context.chats.errors,
                context.characters,
                context.characters.errors,
                context.trash,
                context.trash.errors,
                context.worldInfo,
                context.worldInfo.errors,
                context.presets,
                context.presets.errors,
                context.themes,
                context.themes.errors,
                context.fonts,
                context.fonts.errors,
                context.settings,
                context.settings.errors,
                context.groups,
                context.groups.errors,
                context.storage,
                context.storage.worldInfo,
                context.storage.groups,
                context.storage.presets,
                context.storage.presets.PRESET_FOLDER_BY_API_ID,
                context.storage.settings,
                context.storage.namedDocs,
                context.storage.namedDocs.BUCKET_TO_DIR,
                context.storage.pluginState,
                context.storage.errors,
                context.secrets,
                context.secrets.SECRET_KEYS,
                context.skills,
                context.sync,
                context.ai,
            ]) {
                expect(Object.isFrozen(frozenObj)).toBe(true);
            }

            // Dynamic dataRoot getter updates if DATA_ROOT is populated later.
            globalThis.DATA_ROOT = '/tmp/late-data-root';
            expect(host.dataRoot).toBe('/tmp/late-data-root');
            delete globalThis.DATA_ROOT;
            expect(host.dataRoot).toBeNull();

            // users.byHandle must work cleanly even when DATA_ROOT is unset.
            const defaultUser = await context.users.byHandle('default-user');
            expect(defaultUser).toEqual({
                handle: 'default-user',
                directories: null,
                profile: {
                    handle: 'default-user',
                    name: 'User',
                    created: expect.any(Number),
                    enabled: true,
                    admin: true,
                },
            });
            expect('password' in defaultUser.profile).toBe(false);
            expect('salt' in defaultUser.profile).toBe(false);
        } finally {
            if (prevDataRoot === undefined) {
                delete globalThis.DATA_ROOT;
            } else {
                globalThis.DATA_ROOT = prevDataRoot;
            }
        }
    });

    test('validates required constructor arguments', async () => {
        const host = await createHostDescriptor();
        expect(() => createPluginContext({ host: null, pluginInfo: { id: 'a', name: 'A', description: 'D' } })).toThrow(TypeError);
        expect(() => createPluginContext({ host, pluginInfo: { id: '', name: 'A', description: 'D' } })).toThrow(TypeError);
        expect(() => createPluginContext({ host, pluginInfo: { id: 'a', name: 'A', description: 'D' }, registerExitHook: /** @type {any} */ ('bad') })).toThrow(TypeError);
    });
});

describe('plugin, onExit, config, events, and users namespaces', () => {
    let host;

    beforeEach(async () => {
        host = await createHostDescriptor();
    });

    test('exposes plugin metadata and validates onExit callbacks', () => {
        const hooks = [];
        const context = createPluginContext({
            host,
            pluginInfo: {
                id: 'alpha_1',
                name: 'Alpha Plugin',
                description: 'Handles alpha tasks',
            },
            pluginDir: '/srv/plugins/alpha_1',
            registerExitHook: fn => hooks.push(fn),
        });

        expect(context.plugin).toEqual({
            id: 'alpha_1',
            name: 'Alpha Plugin',
            description: 'Handles alpha tasks',
            mountPath: '/api/plugins/alpha_1',
            dir: '/srv/plugins/alpha_1',
        });

        const noDirContext = createPluginContext({
            host,
            pluginInfo: { id: 'beta', name: 'Beta', description: 'Desc' },
        });
        expect(noDirContext.plugin.dir).toBeNull();

        const cleanup = () => {};
        context.onExit(cleanup);
        expect(hooks).toEqual([cleanup]);

        for (const bad of [null, undefined, 42, 'fn', {}]) {
            expect(() => context.onExit(/** @type {any} */ (bad))).toThrow(TypeError);
        }
    });

    test('config.get reads values with default fallback and type conversion', () => {
        const context = createPluginContext({
            host,
            pluginInfo: { id: 'cfg-test', name: 'Cfg', description: 'Cfg' },
        });

        expect(typeof context.config.get('port', 8000, 'number')).toBe('number');
        expect(context.config.get('enableUserAccounts', true, 'boolean')).toBe(false);
        expect(context.config.get('nonExistent.nested.key', 'fallback-val')).toBe('fallback-val');
    });

    test('events supports on/once/off without exposing emit or removeAllListeners', () => {
        const context = createPluginContext({
            host,
            pluginInfo: { id: 'evt-test', name: 'Evt', description: 'Evt' },
        });

        expect(context.events.EVENT_NAMES).toBe(EVENT_NAMES);
        expect('emit' in context.events).toBe(false);
        expect('removeAllListeners' in context.events).toBe(false);
        expect('removeListener' in context.events).toBe(false);

        const seenOn = [];
        const seenOnce = [];
        const onHandler = payload => seenOn.push(payload);
        const onceHandler = payload => seenOnce.push(payload);

        try {
            const chainTarget = context.events.on(EVENT_NAMES.SERVER_STARTED, onHandler);
            expect(chainTarget).toBe(context.events);
            context.events.once(EVENT_NAMES.SERVER_STARTED, onceHandler);

            serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { seq: 1 });
            serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { seq: 2 });
            expect(seenOn).toEqual([{ seq: 1 }, { seq: 2 }]);
            expect(seenOnce).toEqual([{ seq: 1 }]);

            context.events.off(EVENT_NAMES.SERVER_STARTED, onHandler);
            serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { seq: 3 });
            expect(seenOn).toEqual([{ seq: 1 }, { seq: 2 }]);
        } finally {
            serverEvents.off(EVENT_NAMES.SERVER_STARTED, onHandler);
            serverEvents.off(EVENT_NAMES.SERVER_STARTED, onceHandler);
        }
    });

    test('users resolves sanitized fromRequest, byHandle, listHandles, and requireAdmin', async () => {
        const context = createPluginContext({
            host,
            pluginInfo: { id: 'users-test', name: 'Users', description: 'Users' },
        });

        expect(context.users.accountsEnabled).toBe(false);

        const sanitized = context.users.fromRequest({
            user: {
                profile: {
                    handle: 'alice',
                    name: 'Alice',
                    created: 1700000000000,
                    enabled: true,
                    admin: false,
                    password: 'secret-hash',
                    salt: 'secret-salt',
                },
                directories: { root: '/tmp/alice' },
            },
        });
        expect(sanitized).toEqual({
            handle: 'alice',
            directories: { root: '/tmp/alice' },
            profile: {
                handle: 'alice',
                name: 'Alice',
                created: 1700000000000,
                enabled: true,
                admin: false,
            },
        });
        expect('password' in sanitized.profile).toBe(false);
        expect('salt' in sanitized.profile).toBe(false);

        for (const badReq of [null, undefined, {}, { user: {} }, { user: { profile: { handle: '   ' }, directories: {} } }, { user: { profile: { handle: 'alice' } } }]) {
            expect(context.users.fromRequest(/** @type {any} */ (badReq))).toBeNull();
        }

        const resolvedDefault = await context.users.byHandle('default-user');
        expect(resolvedDefault).toEqual({
            handle: 'default-user',
            directories: expect.objectContaining({
                root: path.join(globalThis.DATA_ROOT, 'default-user', ''),
                chats: path.join(globalThis.DATA_ROOT, 'default-user', 'chats'),
            }),
            profile: {
                handle: 'default-user',
                name: 'User',
                created: expect.any(Number),
                enabled: true,
                admin: true,
            },
        });
        expect('password' in resolvedDefault.profile).toBe(false);
        expect('salt' in resolvedDefault.profile).toBe(false);

        expect(await context.users.byHandle('unknown-user')).toBeNull();
        expect(await context.users.byHandle('')).toBeNull();
        expect(await context.users.byHandle(/** @type {any} */ (null))).toBeNull();

        expect(await context.users.listHandles()).toEqual(['default-user']);
        expect(typeof context.users.requireAdmin).toBe('function');

        const app = express();
        app.use((req, _res, next) => {
            if (req.headers['x-role'] === 'admin') {
                req.user = { profile: { handle: 'admin', admin: true }, directories: { root: '/tmp' } };
            } else if (req.headers['x-role'] === 'member') {
                req.user = { profile: { handle: 'member', admin: false }, directories: { root: '/tmp' } };
            }
            next();
        });
        app.get('/admin', context.users.requireAdmin, (_req, res) => res.json({ ok: true }));

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await request(app).get('/admin').expect(403);
            await request(app).get('/admin').set('x-role', 'member').expect(403);
            await request(app).get('/admin').set('x-role', 'admin').expect(200, { ok: true });
            expect(warnSpy).toHaveBeenCalledTimes(1);
        } finally {
            warnSpy.mockRestore();
        }
    });
});

describe.each([
    { name: 'fs', mode: 'fs' },
    { name: 'sqlite', mode: 'sqlite' },
])('chats, characters, storage, secrets, skills, and sync on $name engine', ({ mode }) => {
    const handle = 'default-user';
    let tmpRoot;
    let directories;
    let owner;
    let dirtyEvents;
    let host;
    let context;

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `luker-plugin-ctx-${mode}-`));
        const userRoot = path.join(tmpRoot, handle);
        directories = buildUserDirectories(userRoot);
        for (const dirPath of Object.values(directories)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }

        await initStorage({
            mode,
            directoriesByHandle: (requestedHandle) => {
                if (requestedHandle === handle) return directories;
                throw new Error(`Unknown handle: ${requestedHandle}`);
            },
        });

        owner = { handle, directories };
        dirtyEvents = [];
        setDirtyListener(info => dirtyEvents.push(info));
        setReadOnly(false);

        host = await createHostDescriptor();
        context = createPluginContext({
            host,
            pluginInfo: {
                id: 'demo',
                name: 'Demo Plugin',
                description: 'Integration test plugin',
            },
            pluginDir: path.join(tmpRoot, 'plugins', 'demo'),
        });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        setReadOnly(false);
        setDirtyListener(null);
        await settingsService.flushSettingsBackups(directories.root);
        flushChatBackups(directories.backups);
        await invalidateRecentChatIndex(owner);
        invalidateAllCharacterCaches(handle, {
            filePaths: fs.existsSync(directories.characters)
                ? fs.readdirSync(directories.characters).map(name => path.join(directories.characters, name))
                : [],
            avatars: fs.existsSync(directories.characters)
                ? fs.readdirSync(directories.characters)
                : [],
        });
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('chats and characters expose full service APIs and error classes with end-to-end round-trips', async () => {
        for (const fnName of EXPECTED_CHAT_METHODS) {
            expect(typeof context.chats[fnName]).toBe('function');
        }
        expect(Object.keys(context.chats).filter(k => k !== 'errors').sort()).toEqual(Object.keys(chatService).sort());
        for (const errName of EXPECTED_CHAT_ERRORS) {
            expect(typeof context.chats.errors[errName]).toBe('function');
        }
        for (const fnName of EXPECTED_CHARACTER_METHODS) {
            expect(typeof context.characters[fnName]).toBe('function');
        }
        expect(Object.keys(context.characters).filter(k => k !== 'errors').sort()).toEqual(Object.keys(characterService).sort());
        for (const errName of EXPECTED_CHARACTER_ERRORS) {
            expect(typeof context.characters.errors[errName]).toBe('function');
        }

        const { CharacterDomainError, CharacterNotFoundError } = context.characters.errors;
        expect(new CharacterNotFoundError('missing')).toBeInstanceOf(CharacterDomainError);

        const createdChar = await context.characters.createCharacter(owner, {
            body: { ch_name: 'Lyra', description: 'Chronicle keeper' },
        });
        expect(createdChar.avatarName).toBe('Lyra.png');
        const charRead = await context.characters.getCharacter(owner, 'Lyra.png');
        expect(charRead.name).toBe('Lyra');

        const exportedV3 = await context.characters.exportCharacter(owner, 'Lyra.png', { format: 'json' });
        expect(JSON.parse(exportedV3.json).spec).toBe('chara_card_v3');
        const exportedV2 = await context.characters.exportCharacter(owner, 'Lyra.png', { format: 'json', cardSpec: 'v2' });
        expect(JSON.parse(exportedV2.json).spec).toBe('chara_card_v2');
        await expect(context.characters.exportCharacter(owner, 'Lyra.png', { format: 'json', cardSpec: 'v3-compat' })).rejects.toThrow();

        await context.characters.setCharacterState(owner, {
            avatarUrl: 'Lyra.png',
            namespace: 'demo_state',
            data: { counter: 7 },
        });
        expect(await context.characters.getCharacterState(owner, 'Lyra.png', 'demo_state')).toEqual({ counter: 7 });

        const target = { charDir: 'Lyra', name: 'opening-scene' };
        const chatHeader = { user_name: 'User', character_name: 'Lyra', chat_metadata: {} };
        const firstMes = { name: 'Lyra', is_user: false, is_system: false, send_date: '2026-11-29T00:00:00.000Z', mes: 'Welcome.' };
        const savedChat = await context.chats.saveChat(owner, target, { chatData: [chatHeader, firstMes] });
        expect(typeof savedChat.integrity).toBe('string');

        const loadedChat = await context.chats.getChat(owner, target);
        expect(loadedChat).not.toBeNull();
        expect(loadedChat.header.character_name).toBe('Lyra');
        expect(loadedChat.body).toHaveLength(1);
        expect(loadedChat.body[0].mes).toBe('Welcome.');

        await context.chats.setChatState(owner, target, {
            namespace: 'demo_chat_state',
            data: { turn: 1 },
        });
        expect(await context.chats.getChatState(owner, target, 'demo_chat_state')).toEqual({ turn: 1 });
        expect(dirtyEvents.length).toBeGreaterThanOrEqual(4);

        const bulkRename = await context.chats.renameCharacterChats(owner, {
            avatarUrl: 'Lyra.png',
            newName: 'Lyra Prime',
        });
        expect(bulkRename).toEqual({
            updatedCount: 1,
            renamedFiles: [],
            failedFiles: [],
            renamedActiveChat: null,
        });
        expect((await context.chats.getChat(owner, target)).body[0].name).toBe('Lyra Prime');

        await context.chats.deleteChat(owner, target);
        await context.characters.deleteCharacter(owner, { avatarUrl: 'Lyra.png', deleteChats: true });
    });

    test('trash exposes frozen methods and errors with syncGate, read-only guard, and atomic lifecycle round-trips', async () => {
        for (const fnName of EXPECTED_TRASH_METHODS) {
            expect(typeof context.trash[fnName]).toBe('function');
        }
        expect(Object.keys(context.trash).filter(k => k !== 'errors').sort()).toEqual([...EXPECTED_TRASH_METHODS].sort());
        for (const errName of EXPECTED_TRASH_ERRORS) {
            expect(typeof context.trash.errors[errName]).toBe('function');
            expect(typeof trashService[errName === 'TrashError' ? 'TRASH_TTL_MS' : 'stageTrashEntry']).not.toBe('undefined');
        }
        expect(Object.keys(context.trash.errors).sort()).toEqual(Object.keys(trashErrors).sort());
        expect(Object.keys(context.trash.errors).sort()).toEqual([...EXPECTED_TRASH_ERRORS].sort());

        const {
            TrashError,
            TrashNotFoundError,
            TrashValidationError,
            TrashConflictError,
        } = context.trash.errors;
        expect(new TrashNotFoundError()).toBeInstanceOf(TrashError);
        expect(new TrashValidationError()).toBeInstanceOf(TrashError);
        expect(new TrashConflictError()).toBeInstanceOf(TrashError);

        // stageTrashEntry + restoreTrashEntry + commitTrashEntry + purgeUserTrash
        const themeFileA = path.join(directories.themes, 'StageA.json');
        const themeFileB = path.join(directories.themes, 'StageB.json');
        fs.writeFileSync(themeFileA, JSON.stringify({ name: 'StageA', main_text_color: '#111' }));
        fs.writeFileSync(themeFileB, JSON.stringify({ name: 'StageB', main_text_color: '#222' }));

        const dirtyBeforeStage = dirtyEvents.length;
        const stagedA = await context.trash.stageTrashEntry(owner, {
            kind: 'theme',
            fsMoves: [{ from: themeFileA, kind: 'theme_file' }],
        });
        expect(fs.existsSync(themeFileA)).toBe(false);
        expect(dirtyEvents.length).toBe(dirtyBeforeStage + 1);

        // syncGate: false skips dirty notification
        const stagedB = await context.trash.stageTrashEntry(owner, {
            kind: 'theme',
            fsMoves: [{ from: themeFileB, kind: 'theme_file' }],
        }, { syncGate: false });
        expect(fs.existsSync(themeFileB)).toBe(false);
        expect(dirtyEvents.length).toBe(dirtyBeforeStage + 1);

        // restoreTrashEntry defaults syncGate: true
        const restoredA = await context.trash.restoreTrashEntry(owner, stagedA.tokenId);
        expect(restoredA.ok).toBe(true);
        expect(fs.existsSync(themeFileA)).toBe(true);
        expect(dirtyEvents.length).toBe(dirtyBeforeStage + 2);

        const committedB = await context.trash.commitTrashEntry(owner, stagedB.tokenId);
        expect(committedB).toEqual({ ok: true, alreadyPurged: false });
        expect(await context.trash.commitTrashEntry(owner, stagedB.tokenId)).toEqual({ ok: true, alreadyPurged: true });

        // purgeUserTrash clears staged entries for target handle
        const purgeTarget = path.join(directories.themes, 'StagePurge.json');
        fs.writeFileSync(purgeTarget, JSON.stringify({ name: 'StagePurge' }));
        const stagedPurge = await context.trash.stageTrashEntry(owner, {
            kind: 'theme',
            fsMoves: [{ from: purgeTarget, kind: 'theme_file' }],
        });
        const trashRoot = trashService.resolveUserTrashRoot(owner);
        expect(fs.existsSync(path.join(trashRoot, stagedPurge.tokenId, 'manifest.json'))).toBe(true);
        await context.trash.purgeUserTrash(owner, handle);
        expect(fs.existsSync(trashRoot)).toBe(false);

        // Atomic characters & chats round-trips + trash undo
        const { StorageReadOnlyError } = context.storage.errors;
        await context.characters.createCharacter(owner, {
            body: { ch_name: 'Aria', description: 'Archive keeper' },
        });
        const spritesOldDir = path.join(directories.characters, 'Aria');
        fs.mkdirSync(spritesOldDir, { recursive: true });
        fs.writeFileSync(path.join(spritesOldDir, 'joy.png'), Buffer.from('png'));

        await context.storage.groups.save(owner, 'grp-aria', {
            id: 'grp-aria',
            name: 'Aria Circle',
            members: ['Aria.png'],
            disabled_members: [],
            chats: [],
            chat_id: '',
        });

        const ariaChatTarget = { charDir: 'Aria', name: 'scene-one' };
        await context.chats.saveChat(owner, ariaChatTarget, {
            chatData: [
                { user_name: 'User', character_name: 'Aria', chat_metadata: {} },
                { name: 'Aria', is_user: false, is_system: false, send_date: '2026-12-01T00:00:00.000Z', mes: 'First line.' },
            ],
        });
        const branched = await context.chats.branchChatAtomic(owner, {
            avatarUrl: 'Aria.png',
            sourceChatFile: 'scene-one',
            mesId: 0,
            targetChatFile: 'scene-branch',
        });
        expect(branched.ok).toBe(true);
        expect(branched.newChatFile).toBe('scene-branch');
        expect(typeof branched.sourceIntegrity).toBe('string');
        expect(branched.sourceIntegrity.length).toBeGreaterThan(0);
        expect(typeof branched.branchIntegrity).toBe('string');
        expect(branched.branchIntegrity.length).toBeGreaterThan(0);
        expect(branched.branchIntegrity).not.toBe(branched.sourceIntegrity);

        const renamedChat = await context.chats.renameChatAtomic(owner, {
            avatarUrl: 'Aria.png',
            oldFileName: 'scene-branch',
            newFileName: 'scene-branch-2',
        });
        expect(renamedChat.sanitizedFileName).toBe('scene-branch-2');

        const convertedGroup = await context.chats.convertSoloChatToGroup(owner, {
            avatarUrl: 'Aria.png',
            chatFile: 'scene-one',
            groupName: 'SoloConverted',
        });
        expect(convertedGroup.ok).toBe(true);
        const groupSummaries = await context.chats.listGroupChats(owner, { groupId: convertedGroup.group.id });
        expect(groupSummaries.map(s => s.file_name)).toContain(`${convertedGroup.chatId}.jsonl`);

        const renamedChar = await context.characters.renameCharacterAtomic(owner, {
            avatarUrl: 'Aria.png',
            newName: 'Aria Nova',
            renameSprites: true,
        });
        expect(renamedChar.newAvatar).toBe('Aria Nova.png');
        expect(fs.existsSync(path.join(directories.characters, 'Aria Nova', 'joy.png'))).toBe(true);
        expect((await context.storage.groups.get(owner, 'grp-aria')).members).toContain('Aria Nova.png');

        const dupResult = await context.characters.batchDuplicateCharacters(owner, {
            avatars: ['Aria Nova.png', 'Aria Nova.png'],
        });
        expect(dupResult.ok).toBe(true);
        expect(dupResult.created).toHaveLength(1);
        expect(dupResult.created[0].sourceAvatar).toBe('Aria Nova.png');
        expect(dupResult.created[0].character.avatar).toBe(dupResult.created[0].avatar);
        const dupAvatar = dupResult.created[0].avatar;

        const deletedChat = await context.chats.deleteChatAtomic(owner, {
            avatarUrl: 'Aria Nova.png',
            chatFile: 'scene-branch-2',
            undoable: true,
        });
        expect(typeof deletedChat.undoToken).toBe('string');
        expect(await context.chats.getChat(owner, { charDir: 'Aria Nova', name: 'scene-branch-2' })).toBeNull();
        await context.trash.restoreTrashEntry(owner, deletedChat.undoToken);
        expect(await context.chats.getChat(owner, { charDir: 'Aria Nova', name: 'scene-branch-2' })).not.toBeNull();

        const deletedGroup = await context.chats.deleteGroupAtomic(owner, {
            groupId: convertedGroup.group.id,
            undoable: true,
        });
        expect(typeof deletedGroup.undoToken).toBe('string');
        expect(await context.storage.groups.get(owner, convertedGroup.group.id)).toBeNull();
        await context.trash.restoreTrashEntry(owner, deletedGroup.undoToken);
        expect(await context.storage.groups.get(owner, convertedGroup.group.id)).not.toBeNull();

        const deletedBatch = await context.characters.deleteCharactersBatch(owner, {
            avatars: ['Aria Nova.png', dupAvatar],
            deleteChats: true,
            undoable: true,
        });
        expect(deletedBatch.deleted).toEqual(expect.arrayContaining(['Aria Nova.png', dupAvatar]));
        expect(typeof deletedBatch.undoToken).toBe('string');
        await expect(context.characters.getCharacter(owner, 'Aria Nova.png')).rejects.toThrow();

        await context.trash.restoreTrashEntry(owner, deletedBatch.undoToken);
        expect((await context.characters.getCharacter(owner, 'Aria Nova.png')).name).toBe('Aria Nova');

        // Read-only guard parity across all trash methods
        const roTheme = path.join(directories.themes, 'ReadOnlyStage.json');
        fs.writeFileSync(roTheme, JSON.stringify({ name: 'ReadOnlyStage' }));
        const roStaged = await context.trash.stageTrashEntry(owner, {
            kind: 'theme',
            fsMoves: [{ from: roTheme, kind: 'theme_file' }],
        });
        setReadOnly(true);
        await expect(context.trash.stageTrashEntry(owner, { kind: 'theme', repoRecords: [] })).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.trash.restoreTrashEntry(owner, roStaged.tokenId)).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.trash.commitTrashEntry(owner, roStaged.tokenId)).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.trash.purgeUserTrash(owner, handle)).rejects.toBeInstanceOf(StorageReadOnlyError);
        setReadOnly(false);
        await context.trash.commitTrashEntry(owner, roStaged.tokenId);
    });

    test('storage exposes all 5 repos + errors, supports owner and handle, gates writes, and blocks read-only writes', async () => {
        expect(context.storage.isInitialized()).toBe(true);
        expect(context.storage.isReadOnly()).toBe(false);
        expect(context.storage.getMode()).toBe(mode);
        expect(host.storageMode).toBe(mode);
        expect('stats' in context.storage).toBe(false);
        expect('getStorageEngine' in context.storage).toBe(false);

        for (const errName of EXPECTED_STORAGE_ERRORS) {
            expect(typeof context.storage.errors[errName]).toBe('function');
        }
        const { StorageReadOnlyError } = context.storage.errors;

        expect(context.storage.presets.PRESET_FOLDER_BY_API_ID).toEqual(PRESET_FOLDER_BY_API_ID);
        expect(context.storage.namedDocs.BUCKET_TO_DIR).toEqual(BUCKET_TO_DIR);

        // WorldInfo with handle string and owner object
        await context.storage.worldInfo.save(handle, 'lore-a', { entries: { 0: { uid: 0, content: 'alpha' } } });
        expect(dirtyEvents).toHaveLength(1);
        expect(await context.storage.worldInfo.exists(owner, 'lore-a')).toBe(true);
        expect((await context.storage.worldInfo.get(owner, 'lore-a')).entries[0].content).toBe('alpha');
        expect(await context.storage.worldInfo.read(owner, 'lore-a')).toMatchObject({
            exists: true,
            valid: true,
            canonical: 'lore-a',
            value: { entries: { 0: { uid: 0, content: 'alpha' } } },
        });
        expect(await context.storage.worldInfo.read(handle, 'missing-world')).toEqual({ exists: false });
        expect(await context.storage.worldInfo.listNames(handle)).toContain('lore-a');
        expect(await context.storage.worldInfo.resolveName(owner, 'lore-a')).toBe('lore-a');
        expect(typeof await context.storage.worldInfo.getVersion(owner, 'lore-a')).toBe('string');
        expect(await context.storage.worldInfo.list(handle)).toHaveLength(1);
        const resolveIdentity = await context.storage.worldInfo.captureIdentity(owner);
        expect(typeof resolveIdentity).toBe('function');
        expect(await resolveIdentity('lore-a')).toBe('lore-a');
        await context.storage.worldInfo.patch(owner, 'lore-a', [{ op: 'replace', path: '/entries/0/content', value: 'beta' }]);
        expect((await context.storage.worldInfo.get(handle, 'lore-a')).entries[0].content).toBe('beta');
        expect(dirtyEvents).toHaveLength(2);

        // Groups
        await context.storage.groups.save(owner, 'grp-1', { id: 'grp-1', name: 'Council', members: [], chats: [] });
        expect((await context.storage.groups.get(handle, 'grp-1')).name).toBe('Council');
        expect(await context.storage.groups.list(owner)).toHaveLength(1);
        expect(await context.storage.groups.listWithChatStats(handle)).toHaveLength(1);
        expect(dirtyEvents).toHaveLength(3);

        // Presets + preset states (8 write calls -> +8 dirty events)
        const dirtyBeforePresets = dirtyEvents.length;
        await context.storage.presets.save(handle, 'openai', 'DefaultPlus', { temp: 0.7 });
        expect(await context.storage.presets.exists(owner, 'openai', 'DefaultPlus')).toBe(true);
        expect((await context.storage.presets.get(owner, 'openai', 'DefaultPlus')).temp).toBe(0.7);
        expect((await context.storage.presets.read(handle, 'openai', 'DefaultPlus')).exists).toBe(true);
        expect(await context.storage.presets.list(owner, 'openai')).toHaveLength(1);
        expect(await context.storage.presets.listWithDocs(handle, 'openai')).toEqual([{ name: 'DefaultPlus', doc: { temp: 0.7 } }]);
        await context.storage.presets.patch(owner, 'openai', 'DefaultPlus', [{ op: 'replace', path: '/temp', value: 0.9 }]);
        expect((await context.storage.presets.get(handle, 'openai', 'DefaultPlus')).temp).toBe(0.9);
        await context.storage.presets.setState(owner, 'openai', 'DefaultPlus', 'ns-1', { step: 2 });
        expect(await context.storage.presets.getState(handle, 'openai', 'DefaultPlus', 'ns-1')).toEqual({ step: 2 });
        expect(await context.storage.presets.getStatesBatch(handle, 'openai', 'DefaultPlus', ['ns-1', 'ns-missing'])).toEqual({
            'ns-1': { step: 2 },
            'ns-missing': null,
        });
        const patchedPresetState = await context.storage.presets.patchState(
            owner,
            'openai',
            'DefaultPlus',
            'ns-1',
            [{ op: 'replace', path: '/step', value: 5 }],
        );
        expect(patchedPresetState).toEqual({ state: { step: 5 }, created: false, applied: 1 });
        expect(await context.storage.presets.listStateNamespaces(owner, 'openai', 'DefaultPlus')).toEqual(['ns-1']);
        expect(await context.storage.presets.listStateRecords(handle, 'openai')).toEqual([
            { name: 'DefaultPlus', namespace: 'ns-1' },
        ]);
        await context.storage.presets.renameStates(owner, 'openai', 'DefaultPlus', 'RenamedPreset');
        expect(await context.storage.presets.getState(owner, 'openai', 'RenamedPreset', 'ns-1')).toEqual({ step: 5 });
        await context.storage.presets.deleteState(owner, 'openai', 'RenamedPreset', 'ns-1');
        await context.storage.presets.setState(owner, 'openai', 'RenamedPreset', 'ns-2', { step: 3 });
        expect(await context.storage.presets.deleteAllStates(owner, 'openai', 'RenamedPreset')).toBe(1);
        await context.storage.presets.delete(owner, 'openai', 'DefaultPlus');
        expect(dirtyEvents.length).toBe(dirtyBeforePresets + 9);

        // Settings (2 write methods -> +2 dirty events)
        const dirtyBeforeSettings = dirtyEvents.length;
        await context.storage.settings.save(owner, { theme: 'Night', power_user: { fast_ui: true } });
        expect((await context.storage.settings.get(handle)).theme).toBe('Night');
        expect((await context.storage.settings.read(owner)).exists).toBe(true);
        expect(await context.storage.settings.getField(handle, '/power_user/fast_ui')).toMatchObject({ exists: true, value: true, type: 'boolean' });
        expect(await context.storage.settings.getFieldType(owner, '/theme')).toMatchObject({ exists: true, type: 'string' });
        await context.storage.settings.patch(handle, [{ op: 'replace', path: '/theme', value: 'Day' }]);
        expect((await context.storage.settings.get(owner)).theme).toBe('Day');
        expect(dirtyEvents.length).toBe(dirtyBeforeSettings + 2);

        // NamedDocs (2 write methods here + delete below)
        const dirtyBeforeNamedDocs = dirtyEvents.length;
        await context.storage.namedDocs.save(owner, 'themes', 'ocean', { bg: '#012' });
        expect(await context.storage.namedDocs.get(handle, 'themes', 'ocean')).toEqual({ bg: '#012' });
        expect((await context.storage.namedDocs.read(owner, 'themes', 'ocean')).exists).toBe(true);
        expect(await context.storage.namedDocs.list(handle, 'themes')).toHaveLength(1);
        expect(await context.storage.namedDocs.listWithDocs(owner, 'themes')).toEqual([{ name: 'ocean', doc: { bg: '#012' } }]);
        await context.storage.namedDocs.patch(owner, 'themes', 'ocean', [{ op: 'add', path: '/fg', value: '#fff' }]);
        expect(await context.storage.namedDocs.get(owner, 'themes', 'ocean')).toEqual({ bg: '#012', fg: '#fff' });
        expect(dirtyEvents.length).toBe(dirtyBeforeNamedDocs + 2);

        // Cleanup deletes (+3 dirty events)
        const dirtyBeforeDeletes = dirtyEvents.length;
        await context.storage.namedDocs.delete(owner, 'themes', 'ocean');
        await context.storage.groups.delete(owner, 'grp-1');
        await context.storage.worldInfo.delete(owner, 'lore-a');
        expect(dirtyEvents.length).toBe(dirtyBeforeDeletes + 3);

        // Read-only mode blocks all write operations with StorageReadOnlyError
        const dirtyBeforeReadOnly = dirtyEvents.length;
        setReadOnly(true);
        expect(context.storage.isReadOnly()).toBe(true);
        expect(host.isReadOnly()).toBe(true);
        await expect(context.storage.worldInfo.save(owner, 'ro-world', { entries: {} })).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.storage.groups.save(owner, 'ro-group', { id: 'ro-group', name: 'RO' })).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.storage.presets.save(owner, 'openai', 'ro-preset', {})).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.storage.settings.save(owner, { theme: 'RO' })).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.storage.namedDocs.save(owner, 'themes', 'ro-theme', {})).rejects.toBeInstanceOf(StorageReadOnlyError);
        expect(dirtyEvents.length).toBe(dirtyBeforeReadOnly);
    });

    test('storage.resolveHandleAndRoot allows bare handles when DATA_ROOT is unset and rejects invalid handles', async () => {
        const prevDataRoot = globalThis.DATA_ROOT;
        delete globalThis.DATA_ROOT;

        try {
            const countBefore = dirtyEvents.length;
            await context.storage.namedDocs.save({ handle }, 'globalStates', 'no-root-test', { ok: true });
            await context.storage.namedDocs.save(handle, 'globalStates', 'bare-handle-test', { bare: true });

            // Without DATA_ROOT or owner.directories.root, runGatedWrite is bypassed (no dirtyListener) while repo write succeeds.
            expect(dirtyEvents.length).toBe(countBefore);
            expect(await context.storage.namedDocs.get(handle, 'globalStates', 'no-root-test')).toEqual({ ok: true });
            expect(await context.storage.namedDocs.get({ handle }, 'globalStates', 'bare-handle-test')).toEqual({ bare: true });
            expect(await context.storage.listGlobalStateNamespaces(handle)).toEqual(['bare-handle-test', 'no-root-test']);
            expect(await context.storage.listGlobalStateNamespaces({ handle })).toEqual(['bare-handle-test', 'no-root-test']);

            for (const badOwner of ['', '   ', null, undefined, 123, [], {}, { handle: '' }, { handle: '   ' }, { handle: 99 }]) {
                await expect(context.storage.namedDocs.get(/** @type {any} */ (badOwner), 'globalStates', 'no-root-test')).rejects.toThrow(TypeError);
                await expect(context.storage.namedDocs.save(/** @type {any} */ (badOwner), 'globalStates', 'no-root-test', { x: 1 })).rejects.toThrow(TypeError);
            }
        } finally {
            if (prevDataRoot === undefined) {
                delete globalThis.DATA_ROOT;
            } else {
                globalThis.DATA_ROOT = prevDataRoot;
            }
        }
    });

    test('storage.pluginState isolates namespaces by plugin ID, validates subKeys and docs, and triggers dirtyListener', async () => {
        const { InvalidArgumentError, StorageReadOnlyError } = context.storage.errors;
        const otherContext = createPluginContext({
            host,
            pluginInfo: { id: 'demo2', name: 'Demo 2', description: 'Second plugin' },
        });

        await context.storage.pluginState.save(owner, { count: 1 });
        await context.storage.pluginState.save(owner, { mode: 'fast' }, 'prefs');
        await context.storage.pluginState.save(owner, { v: 1 }, 'v1.sub');
        await otherContext.storage.pluginState.save(owner, { count: 99 });
        await otherContext.storage.pluginState.save(owner, { other: true }, 'prefs');

        expect(await context.storage.pluginState.get(handle)).toEqual({ count: 1 });
        expect(await context.storage.pluginState.get(owner, 'prefs')).toEqual({ mode: 'fast' });
        expect(await context.storage.pluginState.get(owner, 'v1.sub')).toEqual({ v: 1 });
        expect(await otherContext.storage.pluginState.get(owner)).toEqual({ count: 99 });
        expect(await otherContext.storage.pluginState.get(owner, 'prefs')).toEqual({ other: true });

        expect(await context.storage.pluginState.listKeys(owner)).toEqual(['', 'prefs', 'v1.sub']);
        expect(await otherContext.storage.pluginState.listKeys(owner)).toEqual(['', 'prefs']);

        // Confirm physical storage key uses plugin.<id> / plugin.<id>.<subKey>
        expect(await context.storage.namedDocs.get(owner, 'globalStates', 'plugin.demo')).toEqual({ count: 1 });
        expect(await context.storage.namedDocs.get(owner, 'globalStates', 'plugin.demo.prefs')).toEqual({ mode: 'fast' });
        expect(await context.storage.namedDocs.get(owner, 'globalStates', 'plugin.demo.v1.sub')).toEqual({ v: 1 });

        await context.storage.pluginState.patch(owner, [{ op: 'replace', path: '/count', value: 2 }]);
        expect(await context.storage.pluginState.get(owner)).toEqual({ count: 2 });

        const dirtyCountBeforeDelete = dirtyEvents.length;
        expect(dirtyCountBeforeDelete).toBeGreaterThanOrEqual(6);
        expect(await context.storage.pluginState.delete(owner, 'prefs')).toBe(true);
        expect(dirtyEvents.length).toBe(dirtyCountBeforeDelete + 1);
        expect(await context.storage.pluginState.listKeys(owner)).toEqual(['', 'v1.sub']);

        for (const badSubKey of ['../x', 'a/b', 'a\\b', '.hidden', 'a..b', 'a\0b', 'foo.json', '   ', 123, 'x'.repeat(130)]) {
            await expect(context.storage.pluginState.get(owner, /** @type {any} */ (badSubKey))).rejects.toBeInstanceOf(InvalidArgumentError);
            await expect(context.storage.pluginState.save(owner, { a: 1 }, /** @type {any} */ (badSubKey))).rejects.toBeInstanceOf(InvalidArgumentError);
            await expect(context.storage.pluginState.patch(owner, [{ op: 'add', path: '/a', value: 1 }], /** @type {any} */ (badSubKey))).rejects.toBeInstanceOf(InvalidArgumentError);
            await expect(context.storage.pluginState.delete(owner, /** @type {any} */ (badSubKey))).rejects.toBeInstanceOf(InvalidArgumentError);
        }

        for (const badDoc of [null, undefined, 'string', 42, true, ['array']]) {
            await expect(context.storage.pluginState.save(owner, /** @type {any} */ (badDoc))).rejects.toBeInstanceOf(InvalidArgumentError);
        }

        setReadOnly(true);
        await expect(context.storage.pluginState.save(owner, { blocked: true })).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.storage.pluginState.patch(owner, [{ op: 'add', path: '/blocked', value: true }])).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(context.storage.pluginState.delete(owner)).rejects.toBeInstanceOf(StorageReadOnlyError);
    });

    test('secrets exposes async methods, validates owner root, avoids creating file on getState, and gates writes', async () => {
        expect(context.secrets.SECRET_KEYS).toEqual(SECRET_KEYS);
        expect(Object.isFrozen(context.secrets.SECRET_KEYS)).toBe(true);

        const secretsPath = path.join(directories.root, SECRETS_FILE);
        expect(fs.existsSync(secretsPath)).toBe(false);

        const missingRootOwners = [null, undefined, {}, { handle }, { handle, directories: {} }, { handle, directories: { root: '   ' } }];
        for (const badOwner of missingRootOwners) {
            await expect(context.secrets.getState(/** @type {any} */ (badOwner))).rejects.toThrow(TypeError);
            await expect(context.secrets.read(/** @type {any} */ (badOwner), SECRET_KEYS.OPENAI)).rejects.toThrow(TypeError);
            await expect(context.secrets.write(/** @type {any} */ (badOwner), SECRET_KEYS.OPENAI, 'sk-1')).rejects.toThrow(TypeError);
            await expect(context.secrets.delete(/** @type {any} */ (badOwner), SECRET_KEYS.OPENAI)).rejects.toThrow(TypeError);
            await expect(context.secrets.deleteMany(/** @type {any} */ (badOwner), [])).rejects.toThrow(TypeError);
            await expect(context.secrets.rotate(/** @type {any} */ (badOwner), SECRET_KEYS.OPENAI, 'id-1')).rejects.toThrow(TypeError);
            await expect(context.secrets.rename(/** @type {any} */ (badOwner), SECRET_KEYS.OPENAI, 'id-1', 'lbl')).rejects.toThrow(TypeError);
        }
        await expect(context.secrets.deleteMany(owner, /** @type {any} */ ('not-an-array'))).rejects.toThrow(TypeError);

        // getState returns all-null SecretStateMap without creating secrets.json or calling blocking fs.existsSync
        const existsSyncSpy = jest.spyOn(fs, 'existsSync');
        const emptyStatePromise = context.secrets.getState(owner);
        expect(emptyStatePromise).toBeInstanceOf(Promise);
        const emptyState = await emptyStatePromise;
        expect(existsSyncSpy).not.toHaveBeenCalled();
        existsSyncSpy.mockRestore();
        expect(fs.existsSync(secretsPath)).toBe(false);
        expect(SECRET_KEYS._MIGRATED in emptyState).toBe(false);
        expect(emptyState[SECRET_KEYS.OPENAI]).toBeNull();
        expect(Object.values(emptyState).every(val => val === null)).toBe(true);
        expect(dirtyEvents).toHaveLength(0);

        expect(typeof context.secrets.HOST_SECRET_PREFIX).toBe('string');
        expect(typeof context.secrets.getHostSecretKey).toBe('function');
        expect(context.secrets.getHostSecretKey('api.example.com')).toBe(`${context.secrets.HOST_SECRET_PREFIX}api.example.com`);
        expect(typeof context.secrets.SecretResolutionError).toBe('function');
        expect(typeof context.secrets.resolveSecretValue).toBe('function');
        expect(typeof context.secrets.resolveRequestSecret).toBe('function');
        expect(typeof context.secrets.requireRequestSecret).toBe('function');
        expect(typeof context.secrets.parseRequestedSecretId).toBe('function');
        expect(context.secrets.parseRequestedSecretId({ body: { secret_id: '  sec-1  ' } })).toBe('sec-1');
        expect(() => context.secrets.resolveSecretValue({
            directories,
            key: SECRET_KEYS.OPENAI,
            required: true,
        })).toThrow(context.secrets.SecretResolutionError);

        const readEmptyPromise = context.secrets.read(owner, SECRET_KEYS.OPENAI);
        expect(readEmptyPromise).toBeInstanceOf(Promise);
        expect(await readEmptyPromise).toBe('');
        expect(dirtyEvents).toHaveLength(0);

        // Write standard + custom secret keys (including non-activating write)
        const id1 = await context.secrets.write(owner, SECRET_KEYS.OPENAI, 'sk-first-123456', 'Primary');
        const id2 = await context.secrets.write(owner, SECRET_KEYS.OPENAI, 'sk-second-654321', 'Backup');
        const idInactive = await context.secrets.write(owner, SECRET_KEYS.OPENAI, 'sk-inactive-000000', 'Standby', { activate: false });
        const customId = await context.secrets.write(owner, 'custom_plugin_token', 'tok-xyz-12345678', 'Plugin Token');
        expect(dirtyEvents).toHaveLength(4);

        expect(await context.secrets.read(owner, SECRET_KEYS.OPENAI)).toBe('sk-second-654321');
        expect(await context.secrets.read(owner, SECRET_KEYS.OPENAI, idInactive)).toBe('sk-inactive-000000');
        expect(await context.secrets.read(owner, SECRET_KEYS.OPENAI, id1)).toBe('sk-first-123456');
        expect(context.secrets.resolveSecretValue({
            directories,
            key: SECRET_KEYS.OPENAI,
            secretId: id1,
            required: true,
        })).toBe('sk-first-123456');
        expect(context.secrets.resolveRequestSecret(
            { user: { directories }, body: { secret_id: id2 } },
            SECRET_KEYS.OPENAI,
            { required: true },
        )).toBe('sk-second-654321');
        expect(context.secrets.resolveSecretValue({
            directories,
            key: SECRET_KEYS.OPENAI,
            strictSecretId: true,
        })).toBe('');
        expect(context.secrets.resolveRequestSecret(
            { user: { directories }, body: { strict_secret_id: true } },
            SECRET_KEYS.OPENAI,
        )).toBe('');
        const mwReq = { user: { directories }, body: { secret_id: id1 } };
        let mwNextCalled = false;
        context.secrets.requireRequestSecret(SECRET_KEYS.OPENAI)(mwReq, {}, () => {
            mwNextCalled = true;
        });
        expect(mwNextCalled).toBe(true);
        expect(mwReq.resolvedSecret).toBe('sk-first-123456');
        expect(await context.secrets.read(owner, 'custom_plugin_token')).toBe('tok-xyz-12345678');

        await context.secrets.rotate(owner, SECRET_KEYS.OPENAI, id1);
        expect(dirtyEvents).toHaveLength(5);
        expect(await context.secrets.read(owner, SECRET_KEYS.OPENAI)).toBe('sk-first-123456');

        await context.secrets.rename(owner, SECRET_KEYS.OPENAI, id2, 'Renamed Backup');
        expect(dirtyEvents).toHaveLength(6);

        const stateAfter = await context.secrets.getState(owner);
        expect(stateAfter[SECRET_KEYS.OPENAI]).toHaveLength(3);
        expect(stateAfter[SECRET_KEYS.OPENAI].find(entry => entry.id === id2).label).toBe('Renamed Backup');
        expect(stateAfter[SECRET_KEYS.OPENAI].find(entry => entry.id === id1).active).toBe(true);
        expect(dirtyEvents).toHaveLength(6);

        await context.secrets.delete(owner, SECRET_KEYS.OPENAI, idInactive);
        expect(dirtyEvents).toHaveLength(7);
        const batchOutcome = await context.secrets.deleteMany(owner, [
            { key: SECRET_KEYS.OPENAI, id: id1 },
            { key: 'custom_plugin_token', id: customId },
        ]);
        expect(batchOutcome).toEqual({
            deleted: 2,
            affectedKeys: [SECRET_KEYS.OPENAI, 'custom_plugin_token'],
        });
        expect(dirtyEvents).toHaveLength(8);
        expect(await context.secrets.read(owner, SECRET_KEYS.OPENAI)).toBe('sk-second-654321');
        expect(await context.secrets.read(owner, 'custom_plugin_token')).toBe('');
    });

    test('skills.forOwner gates all writes, refreshes skill memory index, and sync.runGatedWrite forwards options', async () => {
        for (const badOwner of [null, undefined, {}, { handle }, { handle, directories: {} }, { handle, directories: { root: '' } }]) {
            expect(() => context.skills.forOwner(/** @type {any} */ (badOwner))).toThrow(TypeError);
            expect(() => context.sync.runGatedWrite(/** @type {any} */ (badOwner), async () => {})).toThrow(TypeError);
        }
        expect(() => context.sync.runGatedWrite(owner, /** @type {any} */ ('not-a-fn'))).toThrow(TypeError);

        // Register a live skill memoryIndex under a mode-unique handle so writes verify invalidation cleanly.
        const skillHandle = `skill-idx-${mode}`;
        const skillOwner = { handle: skillHandle, directories };
        const app = express();
        app.use((req, _res, next) => {
            req.user = { profile: { handle: skillHandle }, directories };
            next();
        });
        setupPrivateEndpoints(app);
        await request(app).get('/api/skills?scope=all').expect(200);
        await new Promise(resolve => setTimeout(resolve, 30));

        const skillRepo = context.skills.forOwner(skillOwner);
        expect(Object.isFrozen(skillRepo)).toBe(true);
        expect(Object.isFrozen(context.skills.SKILL_REFUSAL_CODES)).toBe(true);
        expect(context.skills.SKILL_REFUSAL_CODES).toEqual({
            SHA256_MISMATCH: 'sha256_mismatch',
            INSTALLED_HASH_MISMATCH: 'installed_hash_mismatch',
            FILE_EXISTS: 'file_exists',
            SKILL_EXISTS: 'skill_exists',
        });

        const readdirSpy = jest.spyOn(fs.promises, 'readdir');
        const globalScope = { kind: 'global' };

        // Read methods do not trigger dirtyListener.
        expect(await skillRepo.list({ scope: 'all' })).toEqual([]);
        expect(await skillRepo.inspect('alpha-skill', globalScope)).toEqual({ status: 'missing', entry: null });
        const preview = await skillRepo.previewInstall({ scope: globalScope, payload: makeSkillPayload('alpha-skill') });
        expect(preview.conflict).toBe('new');
        expect(dirtyEvents).toHaveLength(0);

        // Write methods trigger dirtyListener and invalidateSkillMemoryIndex.
        const installResult = await skillRepo.install({ scope: globalScope, payload: makeSkillPayload('alpha-skill') });
        expect(installResult).toEqual({ action: 'installed', name: 'alpha-skill' });
        expect(dirtyEvents).toHaveLength(1);
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(readdirSpy).toHaveBeenCalledWith(path.join(directories.root, 'skills', 'global'));

        // More read methods (no dirty)
        expect((await skillRepo.inspect('alpha-skill', globalScope))).toMatchObject({
            status: 'valid',
            entry: expect.objectContaining({ name: 'alpha-skill' }),
        });
        expect((await skillRepo.get('alpha-skill', globalScope)).name).toBe('alpha-skill');
        expect((await skillRepo.readFile({ scope: globalScope, name: 'alpha-skill' })).content).toContain('Sample skill body');
        expect(await skillRepo.listFiles({ scope: globalScope, name: 'alpha-skill' })).toHaveLength(1);
        expect(await skillRepo.listFileStats({ scope: globalScope, name: 'alpha-skill' })).toHaveLength(1);
        expect((await skillRepo.search({ scope: globalScope, name: 'alpha-skill', query: 'Sample' })).hits).toHaveLength(1);
        expect(dirtyEvents).toHaveLength(1);

        // Additional write methods trigger dirtyListener (settle index walk between mutations)
        await skillRepo.writeFile({ scope: globalScope, name: 'alpha-skill', path: 'notes.txt', content: 'v1' });
        await new Promise(resolve => setTimeout(resolve, 20));
        await skillRepo.editFile({ scope: globalScope, name: 'alpha-skill', path: 'notes.txt', oldString: 'v1', newString: 'v2' });
        await new Promise(resolve => setTimeout(resolve, 20));
        await skillRepo.renameFile({ scope: globalScope, name: 'alpha-skill', fromPath: 'notes.txt', toPath: 'notes2.txt' });
        await new Promise(resolve => setTimeout(resolve, 20));
        await skillRepo.deleteFile({ scope: globalScope, name: 'alpha-skill', path: 'notes2.txt' });
        await new Promise(resolve => setTimeout(resolve, 20));
        await skillRepo.rename({ scope: globalScope, fromName: 'alpha-skill', toName: 'beta-skill' });
        await new Promise(resolve => setTimeout(resolve, 20));
        const presetScope = { kind: 'preset', name: 'DemoPreset' };
        await skillRepo.moveScope({ name: 'beta-skill', fromScope: globalScope, toScope: presetScope });
        await new Promise(resolve => setTimeout(resolve, 20));
        await skillRepo.copyScope(presetScope, { kind: 'preset', name: 'CopiedPreset' });
        await new Promise(resolve => setTimeout(resolve, 20));
        await skillRepo.renameScope({ kind: 'preset', name: 'CopiedPreset' }, 'RenamedPreset');
        await new Promise(resolve => setTimeout(resolve, 20));
        await skillRepo.delete('beta-skill', { kind: 'preset', name: 'RenamedPreset' });
        await new Promise(resolve => setTimeout(resolve, 20));
        await skillRepo.deleteScope(presetScope);
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(dirtyEvents).toHaveLength(11);

        // sync.runGatedWrite forwards dirty option
        const syncResult = await context.sync.runGatedWrite(owner, async () => 'gated-ok');
        expect(syncResult).toBe('gated-ok');
        expect(dirtyEvents).toHaveLength(12);

        const quietResult = await context.sync.runGatedWrite(owner, async () => 'quiet-ok', { dirty: false });
        expect(quietResult).toBe('quiet-ok');
        expect(dirtyEvents).toHaveLength(12);
    });

    test('worldInfo exposes 1:1 service API and errors with syncGate, alias parity, batch undo, and read-only guard', async () => {
        for (const fnName of EXPECTED_WORLD_INFO_METHODS) {
            expect(typeof context.worldInfo[fnName]).toBe('function');
        }
        expect(Object.keys(context.worldInfo).filter(k => k !== 'errors').sort()).toEqual(Object.keys(worldInfoService).sort());
        expect(Object.keys(context.worldInfo.errors).sort()).toEqual(Object.keys(worldInfoErrors).sort());
        expect(Object.keys(context.worldInfo.errors).sort()).toEqual([...EXPECTED_WORLD_INFO_ERRORS].sort());
        expect(context.worldInfo.getWorldInfoListWithMetadata).toBe(context.worldInfo.listWorldInfoWithMetadata);

        const {
            WorldInfoDomainError,
            WorldInfoConflictError,
            WorldInfoBoundError,
        } = context.worldInfo.errors;
        expect(new WorldInfoBoundError('bound')).toBeInstanceOf(WorldInfoConflictError);
        expect(new WorldInfoBoundError('bound')).toBeInstanceOf(WorldInfoDomainError);

        expect(context.worldInfo.sanitizeImportedWorldInfoFilename(' My Lore.txt ')).toBe('My Lore.json');
        expect(context.worldInfo.normalizeWorldInfoFile({ entries: [{ content: 'arr' }] }).changed).toBe(true);
        expect(context.worldInfo.findMatchingWorldInfoFilename(['My  Realm.json'], 'My Realm')).toBe('My  Realm.json');

        const dirtyBefore = dirtyEvents.length;
        const saved = await context.worldInfo.saveWorldInfo(owner, 'atlas', {
            entries: { 0: { uid: 0, content: 'north' } },
        });
        expect(saved.ok).toBe(true);
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        // syncGate: false skips dirty notification
        await context.worldInfo.saveWorldInfo(owner, 'atlas-quiet', {
            entries: { 0: { uid: 0, content: 'quiet' } },
        }, { syncGate: false });
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        expect(await context.worldInfo.listWorldInfo(owner)).toEqual(expect.arrayContaining(['atlas', 'atlas-quiet']));
        expect(await context.worldInfo.listWorldInfo(owner, { includeMetadata: true })).toEqual(
            expect.arrayContaining([expect.objectContaining({ file_id: 'atlas' })]),
        );
        const withMeta = await context.worldInfo.listWorldInfoWithMetadata(owner);
        expect(withMeta.names).toEqual(expect.arrayContaining(['atlas', 'atlas-quiet']));

        expect((await context.worldInfo.getWorldInfo(owner, 'atlas')).entries[0].content).toBe('north');
        const batch = await context.worldInfo.getWorldInfoBatch(owner, ['atlas', 'missing-book']);
        expect(batch.atlas.entries[0].content).toBe('north');
        expect(batch['missing-book']).toEqual({ entries: {} });

        await context.worldInfo.patchWorldInfo(owner, 'atlas', [{ op: 'replace', path: '/entries/0/content', value: 'south' }]);
        expect((await context.worldInfo.getWorldInfo(owner, 'atlas')).entries[0].content).toBe('south');
        expect(dirtyEvents.length).toBe(dirtyBefore + 2);

        const imported = await context.worldInfo.importWorldInfo(owner, {
            originalName: 'chronicle.json',
            rawContent: JSON.stringify({ entries: { 0: { uid: 0, content: 'era-1' } } }),
        });
        expect(imported.name).toBe('chronicle');
        expect(dirtyEvents.length).toBe(dirtyBefore + 3);

        const renamed = await context.worldInfo.renameWorldInfo(owner, {
            oldName: 'chronicle',
            newName: 'chronicle-2',
        });
        expect(renamed.ok).toBe(true);
        expect(await context.worldInfo.getWorldInfo(owner, 'chronicle')).toBeNull();
        expect((await context.worldInfo.getWorldInfo(owner, 'chronicle-2')).entries[0].content).toBe('era-1');
        expect(dirtyEvents.length).toBe(dirtyBefore + 4);

        const batchDeleted = await context.worldInfo.deleteWorldInfoBatch(owner, {
            names: ['chronicle-2'],
            undoable: true,
        });
        expect(typeof batchDeleted.undoToken).toBe('string');
        expect(await context.worldInfo.getWorldInfo(owner, 'chronicle-2')).toBeNull();
        await context.trash.restoreTrashEntry(owner, batchDeleted.undoToken);
        expect((await context.worldInfo.getWorldInfo(owner, 'chronicle-2')).entries[0].content).toBe('era-1');

        await context.worldInfo.deleteWorldInfo(owner, 'chronicle-2');
        await context.worldInfo.deleteWorldInfo(owner, 'atlas-quiet');
        await context.worldInfo.deleteWorldInfo(owner, 'atlas');

        const { StorageReadOnlyError } = context.storage.errors;
        setReadOnly(true);
        await expect(context.worldInfo.saveWorldInfo(owner, 'ro-lore', { entries: {} })).rejects.toBeInstanceOf(StorageReadOnlyError);
    });

    test('presets exposes 1:1 service API and errors with state patch, default restore, skill cascade, and syncGate', async () => {
        for (const fnName of EXPECTED_PRESET_METHODS) {
            expect(typeof context.presets[fnName]).toBe('function');
        }
        expect(Object.keys(context.presets).filter(k => k !== 'errors').sort()).toEqual(Object.keys(presetService).sort());
        expect(Object.keys(context.presets.errors).sort()).toEqual(Object.keys(presetErrors).sort());
        expect(Object.keys(context.presets.errors).sort()).toEqual([...EXPECTED_PRESET_ERRORS].sort());

        const { PresetDomainError, PresetNotFoundError } = context.presets.errors;
        expect(new PresetNotFoundError('missing')).toBeInstanceOf(PresetDomainError);

        const dirtyBefore = dirtyEvents.length;
        await context.presets.savePreset(owner, 'openai', 'StudioPreset', {
            temperature: 0.6,
            extensions: { sample: { enabled: true } },
        });
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        await context.presets.savePreset(owner, 'openai', 'QuietPreset', { temperature: 0.5 }, { syncGate: false });
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        expect((await context.presets.listPresets(owner, 'openai')).names).toEqual(
            expect.arrayContaining(['StudioPreset', 'QuietPreset']),
        );
        expect((await context.presets.getPreset(owner, 'openai', 'StudioPreset')).temperature).toBe(0.6);
        expect((await context.presets.getPresetEnvelope(owner, 'openai', 'StudioPreset')).hasExtensions).toBe(true);
        expect(await context.presets.getPresetExtension(owner, 'openai', 'StudioPreset', 'sample')).toEqual({ enabled: true });

        await context.presets.patchPreset(owner, 'openai', 'StudioPreset', [{ op: 'replace', path: '/temperature', value: 0.8 }]);
        expect((await context.presets.getPreset(owner, 'openai', 'StudioPreset')).temperature).toBe(0.8);
        expect(dirtyEvents.length).toBe(dirtyBefore + 2);

        await context.presets.setPresetState(owner, 'openai', 'StudioPreset', 'ns-a', { count: 1 });
        expect(await context.presets.getPresetState(owner, 'openai', 'StudioPreset', 'ns-a')).toEqual({ count: 1 });
        expect(await context.presets.getPresetStatesBatch(owner, 'openai', 'StudioPreset', ['ns-a', 'ns-missing'])).toEqual({
            'ns-a': { count: 1 },
            'ns-missing': null,
        });
        await context.presets.patchPresetState(owner, 'openai', 'StudioPreset', 'ns-a', [{ op: 'replace', path: '/count', value: 2 }]);
        expect(await context.presets.getPresetState(owner, 'openai', 'StudioPreset', 'ns-a')).toEqual({ count: 2 });
        expect(await context.presets.listPresetStateNamespaces(owner, 'openai', 'StudioPreset')).toEqual(['ns-a']);
        await context.presets.renamePresetStates(owner, 'openai', 'StudioPreset', 'StudioRenamed');
        expect(await context.presets.getPresetState(owner, 'openai', 'StudioRenamed', 'ns-a')).toEqual({ count: 2 });
        await context.presets.deletePresetState(owner, 'openai', 'StudioRenamed', 'ns-a');
        await context.presets.setPresetState(owner, 'openai', 'StudioRenamed', 'ns-b', { count: 3 });
        expect((await context.presets.deleteAllPresetStates(owner, 'openai', 'StudioRenamed')).deleted).toBe(1);

        await context.presets.renamePreset(owner, {
            apiId: 'openai',
            oldName: 'StudioPreset',
            newName: 'StudioFinal',
        });
        expect((await context.presets.getPreset(owner, 'openai', 'StudioFinal')).temperature).toBe(0.8);

        // Skill scope cascade on deletePreset
        const skillRepo = context.skills.forOwner(owner);
        await skillRepo.install({
            scope: { kind: 'preset', name: 'StudioFinal' },
            payload: makeSkillPayload('preset-skill'),
        });
        const deletedPreset = await context.presets.deletePreset(owner, 'openai', 'StudioFinal');
        expect(deletedPreset).toMatchObject({ ok: true, name: 'StudioFinal', deletedSkills: true });
        expect(await skillRepo.list({ scope: { kind: 'preset', name: 'StudioFinal' } })).toEqual([]);

        // Default preset lookup & in-place restore preserving state
        const defaultInfo = await context.presets.getDefaultPreset(owner, 'instruct', 'Alpaca');
        expect(defaultInfo.isDefault).toBe(true);
        await context.presets.savePreset(owner, 'instruct', 'Alpaca', { ...defaultInfo.preset, input_sequence: 'MODIFIED' });
        await context.presets.setPresetState(owner, 'instruct', 'Alpaca', 'keep-ns', { preserved: true });
        const restoredDefault = await context.presets.restoreDefaultPreset(owner, { apiId: 'instruct', name: 'Alpaca' });
        expect(restoredDefault.ok).toBe(true);
        expect((await context.presets.getPreset(owner, 'instruct', 'Alpaca')).input_sequence).toBe(defaultInfo.preset.input_sequence);
        expect(await context.presets.getPresetState(owner, 'instruct', 'Alpaca', 'keep-ns')).toEqual({ preserved: true });

        const batchDeleted = await context.presets.deletePresetsBatch(owner, {
            apiId: 'openai',
            names: ['QuietPreset'],
            undoable: true,
        });
        expect(typeof batchDeleted.undoToken).toBe('string');
        await context.trash.restoreTrashEntry(owner, batchDeleted.undoToken);
        expect((await context.presets.getPreset(owner, 'openai', 'QuietPreset')).temperature).toBe(0.5);

        const { StorageReadOnlyError } = context.storage.errors;
        setReadOnly(true);
        await expect(context.presets.savePreset(owner, 'openai', 'RoPreset', { temp: 1 })).rejects.toBeInstanceOf(StorageReadOnlyError);
    });

    test('themes exposes 1:1 service API and errors with built-in protection, batch undo, and syncGate', async () => {
        for (const fnName of EXPECTED_THEME_METHODS) {
            expect(typeof context.themes[fnName]).toBe('function');
        }
        expect(Object.keys(context.themes).filter(k => k !== 'errors').sort()).toEqual(Object.keys(themeService).sort());
        expect(Object.keys(context.themes.errors).sort()).toEqual(Object.keys(themeErrors).sort());
        expect(Object.keys(context.themes.errors).sort()).toEqual([...EXPECTED_THEME_ERRORS].sort());

        const { ThemeDomainError, ThemeReadOnlyError, ThemeConflictError } = context.themes.errors;
        expect(new ThemeReadOnlyError()).toBeInstanceOf(ThemeDomainError);
        expect(new ThemeConflictError()).toBeInstanceOf(ThemeDomainError);

        const dir = await context.themes.getThemeDirectory(owner);
        expect(Array.isArray(dir.builtin)).toBe(true);
        expect(dir.builtin.length).toBeGreaterThan(0);
        const builtinName = dir.builtin[0];
        await expect(context.themes.saveTheme(owner, { name: builtinName })).rejects.toBeInstanceOf(ThemeReadOnlyError);

        const dirtyBefore = dirtyEvents.length;
        await context.themes.saveTheme(owner, { name: 'Velvet Dusk', main_text_color: '#eee' });
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        await context.themes.saveTheme(owner, { name: 'Quiet Dusk', main_text_color: '#ccc' }, { syncGate: false });
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        expect((await context.themes.listThemes(owner)).user).toEqual(expect.arrayContaining(['Velvet Dusk', 'Quiet Dusk']));
        expect((await context.themes.getTheme(owner, 'Velvet Dusk')).main_text_color).toBe('#eee');
        expect((await context.themes.getTheme(owner, builtinName, { source: 'builtin' })).name).toBe(builtinName);
        const assembled = await context.themes.loadThemesForSettings(owner, { includeContents: false, selectedThemeName: 'Velvet Dusk' });
        expect(assembled.theme_directory.user).toEqual(expect.arrayContaining(['Velvet Dusk', 'Quiet Dusk']));

        const patched = await context.themes.patchTheme(owner, 'Velvet Dusk', { main_text_color: '#fff' });
        expect(patched.theme.main_text_color).toBe('#fff');
        expect(dirtyEvents.length).toBe(dirtyBefore + 2);

        const renamedTheme = await context.themes.renameTheme(owner, {
            oldName: 'Velvet Dusk',
            newName: 'Velvet Dawn',
        });
        expect(renamedTheme).toMatchObject({
            ok: true,
            oldName: 'Velvet Dusk',
            newName: 'Velvet Dawn',
            name: 'Velvet Dawn',
        });
        expect(dirtyEvents.length).toBe(dirtyBefore + 3);
        await expect(
            context.themes.renameTheme(owner, { oldName: 'Velvet Dawn', newName: 'Quiet Dusk' }),
        ).rejects.toBeInstanceOf(ThemeConflictError);

        await context.settings.saveSettings(owner, { power_user: { theme_overrides: { 'Velvet Dawn': { blur: 4 } } } });
        const batchDeleted = await context.themes.deleteThemesBatch(owner, { names: ['Velvet Dawn'], undoable: true });
        expect(typeof batchDeleted.undoToken).toBe('string');
        expect((await context.settings.getSettings(owner)).power_user.theme_overrides['Velvet Dawn']).toBeUndefined();
        await context.trash.restoreTrashEntry(owner, batchDeleted.undoToken);
        expect((await context.themes.getTheme(owner, 'Velvet Dawn')).main_text_color).toBe('#fff');

        await context.themes.deleteTheme(owner, 'Velvet Dawn');
        await context.themes.deleteTheme(owner, 'Quiet Dusk');

        const { StorageReadOnlyError } = context.storage.errors;
        setReadOnly(true);
        await expect(context.themes.saveTheme(owner, { name: 'RoTheme' })).rejects.toBeInstanceOf(StorageReadOnlyError);
    });

    test('fonts exposes 1:1 service API and errors with local upload, rename, delete, syncGate, and read-only guard', async () => {
        const expectedMethods = ['listFonts', 'uploadFont', 'importRemoteFont', 'renameFont', 'deleteFont'];
        const expectedErrors = ['FontDomainError', 'FontValidationError', 'FontNotFoundError', 'FontImportError'];
        for (const fnName of expectedMethods) {
            expect(typeof context.fonts[fnName]).toBe('function');
        }
        expect(Object.keys(context.fonts).filter(k => k !== 'errors').sort()).toEqual(Object.keys(fontService).sort());
        expect(Object.keys(context.fonts.errors).sort()).toEqual(Object.keys(fontErrors).sort());
        expect(Object.keys(context.fonts.errors).sort()).toEqual([...expectedErrors].sort());

        const woff2Bytes = Buffer.concat([Buffer.from('wOF2', 'ascii'), Buffer.alloc(32, 0x11)]);
        const dirtyBefore = dirtyEvents.length;
        const created = await context.fonts.uploadFont(owner, { buffer: woff2Bytes, originalName: 'PluginFont.woff2', name: 'Plugin Font' });
        expect(created.valid).toBe(true);
        expect(created.name).toBe('Plugin Font');
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        const listed = await context.fonts.listFonts(owner);
        expect(listed.map(f => f.id)).toContain(created.id);

        const renamed = await context.fonts.renameFont(owner, created.id, 'Plugin Font v2', { syncGate: false });
        expect(renamed.name).toBe('Plugin Font v2');
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        await context.fonts.deleteFont(owner, created.id);
        expect((await context.fonts.listFonts(owner)).map(f => f.id)).not.toContain(created.id);

        const { StorageReadOnlyError } = context.storage.errors;
        setReadOnly(true);
        await expect(context.fonts.uploadFont(owner, { buffer: woff2Bytes, originalName: 'RoFont.woff2' })).rejects.toBeInstanceOf(StorageReadOnlyError);
    });

    test('settings exposes curated domain API and errors with auto-seed, snapshots, reset, syncGate, and read-only guard', async () => {
        for (const fnName of EXPECTED_SETTINGS_METHODS) {
            expect(typeof context.settings[fnName]).toBe('function');
        }
        expect(Object.keys(context.settings).filter(k => k !== 'errors').sort()).toEqual([...EXPECTED_SETTINGS_METHODS].sort());
        for (const excluded of EXCLUDED_SETTINGS_EXPORTS) {
            expect(excluded in context.settings).toBe(false);
        }
        expect(Object.keys(context.settings.errors).sort()).toEqual(Object.keys(settingsErrors).sort());
        expect(Object.keys(context.settings.errors).sort()).toEqual([...EXPECTED_SETTINGS_ERRORS].sort());

        const { SettingsDomainError, SettingsNotFoundError } = context.settings.errors;
        expect(new SettingsNotFoundError('missing')).toBeInstanceOf(SettingsDomainError);

        // Fresh user patch auto-seeds under syncGate
        const dirtyBefore = dirtyEvents.length;
        await context.settings.patchSettings(owner, [{ op: 'add', path: '/theme', value: 'Dawn' }]);
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);
        expect((await context.settings.getSettings(owner)).theme).toBe('Dawn');

        await context.settings.saveSettings(owner, { theme: 'Noon', power_user: {} }, { syncGate: false });
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);
        expect((await context.settings.loadOrInitializeSettings(owner)).theme).toBe('Noon');

        const built = await context.settings.buildSettingsResponse(owner, { includePresetContents: false, includeThemeContents: false });
        expect(JSON.parse(built.settings).theme).toBe('Noon');

        await context.settings.makeSettingsSnapshot(owner);
        expect(dirtyEvents.length).toBe(dirtyBefore + 2);
        const snapshots = await context.settings.listSettingsSnapshots(owner);
        expect(snapshots).toHaveLength(1);
        expect(JSON.parse(await context.settings.loadSettingsSnapshot(owner, snapshots[0].name)).theme).toBe('Noon');

        await context.settings.saveSettings(owner, { theme: 'Dusk' });
        expect(dirtyEvents.length).toBe(dirtyBefore + 3);
        await context.settings.restoreSettingsSnapshot(owner, snapshots[0].name);
        expect((await context.settings.getSettings(owner)).theme).toBe('Noon');
        expect(dirtyEvents.length).toBe(dirtyBefore + 4);

        await context.settings.resetSettings(owner);
        expect((await context.settings.getSettings(owner)).theme).not.toBe('Noon');
        expect(dirtyEvents.length).toBe(dirtyBefore + 5);

        const { StorageReadOnlyError } = context.storage.errors;
        setReadOnly(true);
        await expect(context.settings.saveSettings(owner, { theme: 'RO' })).rejects.toBeInstanceOf(StorageReadOnlyError);
    });

    test('groups exposes 1:1 service API and errors with atomic chat registration, import, undo, and read-only guard', async () => {
        for (const fnName of EXPECTED_GROUP_METHODS) {
            expect(typeof context.groups[fnName]).toBe('function');
        }
        expect(Object.keys(context.groups).filter(k => k !== 'errors').sort()).toEqual(Object.keys(groupService).sort());
        expect(Object.keys(context.groups.errors).sort()).toEqual(Object.keys(groupErrors).sort());
        expect(Object.keys(context.groups.errors).sort()).toEqual([...EXPECTED_GROUP_ERRORS].sort());

        const { GroupDomainError, GroupNotFoundError } = context.groups.errors;
        expect(new GroupNotFoundError('missing')).toBeInstanceOf(GroupDomainError);

        const dirtyBefore = dirtyEvents.length;
        const created = await context.groups.createGroup(owner, { name: 'Council', members: [] });
        expect(typeof created.id).toBe('string');
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);

        await context.groups.editGroup(owner, { ...created, name: 'High Council' }, { syncGate: false });
        expect(dirtyEvents.length).toBe(dirtyBefore + 1);
        expect((await context.groups.getGroup(owner, created.id)).name).toBe('High Council');
        expect(await context.groups.listGroups(owner)).toHaveLength(1);
        expect(await context.groups.getGroupsSnapshot(owner)).toHaveLength(1);

        const savedChat = await context.groups.saveGroupChatAndRegister(owner, {
            id: 'grp-chat-registered',
            registerGroupId: created.id,
            chatData: [
                { user_name: 'User', character_name: 'Group', chat_metadata: {} },
                { name: 'Guide', is_user: false, is_system: false, send_date: '2026-12-19T00:00:00.000Z', mes: 'Welcome.' },
            ],
        });
        expect(savedChat.ok).toBe(true);
        expect(savedChat.group.chats).toContain('grp-chat-registered');
        expect(dirtyEvents.length).toBe(dirtyBefore + 2);

        const imported = await context.groups.importGroupChat(owner, {
            groupId: created.id,
            rawData: [
                JSON.stringify({ user_name: 'User', character_name: 'Group', chat_metadata: {} }),
                JSON.stringify({ name: 'Guide', is_user: false, is_system: false, send_date: '2026-12-19T00:01:00.000Z', mes: 'Imported.' }),
            ].join('\n'),
        });
        expect(imported.group.chats).toContain(imported.chatName);
        expect((await context.groups.listGroupChats(owner, { groupId: created.id })).map(s => s.file_name)).toEqual(
            expect.arrayContaining(['grp-chat-registered.jsonl', `${imported.chatName}.jsonl`]),
        );

        await context.characters.createCharacter(owner, { body: { ch_name: 'Echo', description: 'Voice' } });
        await context.chats.saveChat(owner, { charDir: 'Echo', name: 'solo-to-group' }, {
            chatData: [
                { user_name: 'User', character_name: 'Echo', chat_metadata: {} },
                { name: 'Echo', is_user: false, is_system: false, send_date: '2026-12-19T00:02:00.000Z', mes: 'Hello.' },
            ],
        });
        const converted = await context.groups.convertSoloChatToGroup(owner, {
            avatarUrl: 'Echo.png',
            chatFile: 'solo-to-group',
            groupName: 'Echo Circle',
        });
        expect(converted.ok).toBe(true);

        const deletedAtomic = await context.groups.deleteGroupAtomic(owner, { groupId: converted.group.id, undoable: true });
        expect(typeof deletedAtomic.undoToken).toBe('string');
        expect(await context.groups.getGroup(owner, converted.group.id)).toBeNull();
        await context.trash.restoreTrashEntry(owner, deletedAtomic.undoToken);
        expect(await context.groups.getGroup(owner, converted.group.id)).not.toBeNull();

        const deletedDirect = await context.groups.deleteGroup(owner, created.id);
        expect(deletedDirect.ok).toBe(true);
        expect(await context.groups.getGroup(owner, created.id)).toBeNull();

        const { StorageReadOnlyError } = context.storage.errors;
        setReadOnly(true);
        await expect(context.groups.createGroup(owner, { name: 'RoGroup' })).rejects.toBeInstanceOf(StorageReadOnlyError);
    });

    test('handle-only owner ({ handle } without directories) enters runGatedWrite and notifies dirtyListener across all 8 domain services', async () => {
        const handleOnlyOwner = { handle };

        const assertGatedAndDirty = async (label, runOp, { expectDirty = 1 } = {}) => {
            const dirtyBefore = dirtyEvents.length;
            const releaseWriter = await acquireWriter(directories.root);
            let completedWhileWriterHeld = false;
            const pending = Promise.resolve().then(runOp).then((res) => {
                completedWhileWriterHeld = true;
                return res;
            });
            await new Promise((r) => setTimeout(r, 25));
            expect(completedWhileWriterHeld).toBe(false);
            releaseWriter();
            const result = await pending;
            const expectedDelta = expectDirty === true ? 1 : (expectDirty === false ? 0 : expectDirty);
            expect(dirtyEvents.length).toBe(dirtyBefore + expectedDelta);
            return result;
        };

        await assertGatedAndDirty('settings', () =>
            context.settings.saveSettings(handleOnlyOwner, { theme: 'HandleGateTheme', power_user: {} }));
        await assertGatedAndDirty('worldInfo', () =>
            context.worldInfo.saveWorldInfo(handleOnlyOwner, 'HandleGateBook', { entries: {} }));
        await assertGatedAndDirty('presets', () =>
            context.presets.savePreset(handleOnlyOwner, 'openai', 'HandleGatePreset', { temperature: 0.7 }));
        await assertGatedAndDirty('themes', () =>
            context.themes.saveTheme(handleOnlyOwner, { name: 'HandleGateUserTheme', main_text_color: '#ddd' }));
        await assertGatedAndDirty('groups', () =>
            context.groups.createGroup(handleOnlyOwner, { name: 'HandleGateGroup', members: [] }));
        await assertGatedAndDirty('chats', () =>
            context.chats.saveChat(handleOnlyOwner, { charDir: 'HandleHero', name: 'gate-chat' }, {
                chatData: [
                    { user_name: 'User', character_name: 'HandleHero', chat_metadata: {} },
                    { name: 'HandleHero', is_user: false, mes: 'Hi.' },
                ],
            }));
        const createdChar = await assertGatedAndDirty('characters', () =>
            context.characters.createCharacter(handleOnlyOwner, {
                body: { ch_name: 'HandleHero', description: 'handle-only character' },
            }));

        const stageFile = path.join(directories.themes, 'HandleTrashStage.json');
        fs.writeFileSync(stageFile, JSON.stringify({ name: 'HandleTrashStage' }));
        const staged = await assertGatedAndDirty('trash.stageTrashEntry', () =>
            context.trash.stageTrashEntry(handleOnlyOwner, {
                kind: 'theme',
                fsMoves: [{ from: stageFile, kind: 'theme_file' }],
            }));
        await assertGatedAndDirty('trash.restoreTrashEntry', () =>
            context.trash.restoreTrashEntry(handleOnlyOwner, staged.tokenId));
        expect(fs.existsSync(stageFile)).toBe(true);

        // context.ai handle-only owner: persistent write gate (+ implicit turn persist) + directory reads + turn revert
        const implicitWrite = await assertGatedAndDirty('ai.writeFile', () =>
            context.ai.writeFile(handleOnlyOwner, {
                sessionId: 'handle-ai-sess',
                path: '/settings/global_variables.json',
                content: JSON.stringify({ handle_ai_k: 'v' }),
            }), { expectDirty: 2 });
        expect(implicitWrite.turnId).toMatch(/^auto_/);
        const handleLs = await context.ai.execBash(handleOnlyOwner, {
            sessionId: 'handle-ai-sess',
            command: 'ls /character/by-avatar',
        });
        expect(handleLs.exitCode).toBe(0);
        expect(handleLs.stdout.trim()).toBe(createdChar.avatarName);

        context.ai.beginTurn(handleOnlyOwner, { sessionId: 'handle-ai-sess', turnId: 'handle-ai-turn' });
        await context.ai.writeFile(handleOnlyOwner, {
            sessionId: 'handle-ai-sess',
            turnId: 'handle-ai-turn',
            path: '/settings/global_variables.json',
            content: JSON.stringify({ handle_ai_k: 'v2' }),
        });
        await assertGatedAndDirty('ai.finalizeTurn', () =>
            context.ai.finalizeTurn(handleOnlyOwner, {
                sessionId: 'handle-ai-sess',
                turnId: 'handle-ai-turn',
            }));
        const handleRev = await assertGatedAndDirty('ai.revertTurn', () =>
            context.ai.revertTurn(handleOnlyOwner, { turnId: 'handle-ai-turn' }));
        expect(handleRev.ok).toBe(true);
        const afterRevSettings = await context.settings.getSettings(owner);
        expect(afterRevSettings.extension_settings.variables.global.handle_ai_k).toBe('v');
    });

    test('ai namespace is frozen and exposes turn, VFS, and page-bridge operations', async () => {
        expect(Object.isFrozen(context.ai)).toBe(true);
        expect(Object.keys(context.ai).sort()).toEqual([
            'beginTurn',
            'deleteSession',
            'editFile',
            'execBash',
            'finalizeTurn',
            'getActivePageContext',
            'getTurnSummary',
            'listDir',
            'listTurns',
            'mkdir',
            'moveFile',
            'readBinary',
            'readFile',
            'removeFile',
            'requestPageAction',
            'revertTurn',
            'statFile',
            'writeBinary',
            'writeFile',
        ]);

        expect(context.ai.getActivePageContext(owner)).toBeNull();
        const offlineRpc = await context.ai.requestPageAction(owner, { action: 'app_snapshot', params: {} });
        expect(offlineRpc).toMatchObject({ ok: false, code: 'no_active_page' });

        await context.settings.saveSettings(owner, {
            main_api: 'openai',
            extension_settings: { variables: { global: { plugin_ai_key: 'initial' } } },
        });

        context.ai.beginTurn(owner, { sessionId: 'plugin-ai-sess', turnId: 'plugin-ai-turn-1' });
        const writeRes = await context.ai.writeFile(owner, {
            sessionId: 'plugin-ai-sess',
            turnId: 'plugin-ai-turn-1',
            path: '/settings/global_variables.json',
            content: JSON.stringify({ plugin_ai_key: 'updated' }, null, 2),
        });
        expect(writeRes).toEqual({ ok: true, path: '/settings/global_variables.json', action: 'written' });

        const readRes = await context.ai.readFile(owner, {
            sessionId: 'plugin-ai-sess',
            turnId: 'plugin-ai-turn-1',
            path: '/settings/global_variables.json',
        });
        expect(readRes.content).toContain('"plugin_ai_key": "updated"');

        const editRes = await context.ai.editFile(owner, {
            sessionId: 'plugin-ai-sess',
            turnId: 'plugin-ai-turn-1',
            path: '/settings/global_variables.json',
            old_string: '"updated"',
            new_string: '"edited"',
        });
        expect(editRes.ok).toBe(true);

        const bashRes = await context.ai.execBash(owner, {
            sessionId: 'plugin-ai-sess',
            turnId: 'plugin-ai-turn-1',
            command: 'jq -r .plugin_ai_key /settings/global_variables.json',
        });
        expect(bashRes.exitCode).toBe(0);
        expect(bashRes.stdout.trim()).toBe('edited');

        const fin = await context.ai.finalizeTurn(owner, {
            sessionId: 'plugin-ai-sess',
            turnId: 'plugin-ai-turn-1',
        });
        expect(fin.changes).toHaveLength(1);

        const rev = await context.ai.revertTurn(owner, { turnId: 'plugin-ai-turn-1' });
        expect(rev.ok).toBe(true);
        const restored = await context.settings.getSettings(owner);
        expect(restored.extension_settings.variables.global.plugin_ai_key).toBe('initial');

        await context.ai.writeFile(owner, {
            sessionId: 'plugin-ai-sess',
            path: '/scratch/ephemeral.txt',
            content: 'temporary',
        });
        expect(context.ai.deleteSession(owner, { sessionId: 'plugin-ai-sess' })).toEqual({ ok: true, deleted: true });
        expect(context.ai.deleteSession(owner, { sessionId: 'plugin-ai-sess' })).toEqual({ ok: true, deleted: false });
        await expect(context.ai.readFile(owner, {
            sessionId: 'plugin-ai-sess',
            path: '/scratch/ephemeral.txt',
        })).rejects.toThrow(/ENOENT/);
    });
});
