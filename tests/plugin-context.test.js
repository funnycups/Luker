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
import { createHostDescriptor, createPluginContext, SERVER_PLUGIN_API_VERSION } from '../src/plugin-context.js';
import { serverDirectory } from '../src/server-directory.js';
import { EVENT_NAMES, serverEvents } from '../src/server-events.js';
import { setupPrivateEndpoints } from '../src/server-startup.js';
import { getStorageEngine, initStorage, isStorageInitialized, setReadOnly } from '../src/storage/index.js';
import { BUCKET_TO_DIR } from '../src/storage/repositories/named-doc-repo.js';
import { PRESET_FOLDER_BY_API_ID } from '../src/storage/repositories/preset-repo.js';
import { setDirtyListener } from '../src/sync/in-progress-gate.js';

const EXPECTED_CHAT_METHODS = [
    'resolveChatTarget',
    'getChat',
    'getChatSummary',
    'searchChats',
    'getRecentChats',
    'exportChat',
    'getChatState',
    'getChatStateBatch',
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
        expect(await context.storage.presets.listStateNamespaces(owner, 'openai', 'DefaultPlus')).toEqual(['ns-1']);
        await context.storage.presets.renameStates(owner, 'openai', 'DefaultPlus', 'RenamedPreset');
        expect(await context.storage.presets.getState(owner, 'openai', 'RenamedPreset', 'ns-1')).toEqual({ step: 2 });
        await context.storage.presets.deleteState(owner, 'openai', 'RenamedPreset', 'ns-1');
        await context.storage.presets.setState(owner, 'openai', 'RenamedPreset', 'ns-2', { step: 3 });
        expect(await context.storage.presets.deleteAllStates(owner, 'openai', 'RenamedPreset')).toBe(1);
        await context.storage.presets.delete(owner, 'openai', 'DefaultPlus');
        expect(dirtyEvents.length).toBe(dirtyBeforePresets + 8);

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
            await expect(context.secrets.rotate(/** @type {any} */ (badOwner), SECRET_KEYS.OPENAI, 'id-1')).rejects.toThrow(TypeError);
            await expect(context.secrets.rename(/** @type {any} */ (badOwner), SECRET_KEYS.OPENAI, 'id-1', 'lbl')).rejects.toThrow(TypeError);
        }

        // getState returns all-null SecretStateMap without creating secrets.json
        const emptyStatePromise = context.secrets.getState(owner);
        expect(emptyStatePromise).toBeInstanceOf(Promise);
        const emptyState = await emptyStatePromise;
        expect(fs.existsSync(secretsPath)).toBe(false);
        expect(SECRET_KEYS._MIGRATED in emptyState).toBe(false);
        expect(emptyState[SECRET_KEYS.OPENAI]).toBeNull();
        expect(Object.values(emptyState).every(val => val === null)).toBe(true);
        expect(dirtyEvents).toHaveLength(0);

        const readEmptyPromise = context.secrets.read(owner, SECRET_KEYS.OPENAI);
        expect(readEmptyPromise).toBeInstanceOf(Promise);
        expect(await readEmptyPromise).toBe('');
        expect(dirtyEvents).toHaveLength(0);

        // Write standard + custom secret keys
        const id1 = await context.secrets.write(owner, SECRET_KEYS.OPENAI, 'sk-first-123456', 'Primary');
        const id2 = await context.secrets.write(owner, SECRET_KEYS.OPENAI, 'sk-second-654321', 'Backup');
        const customId = await context.secrets.write(owner, 'custom_plugin_token', 'tok-xyz-12345678', 'Plugin Token');
        expect(dirtyEvents).toHaveLength(3);

        expect(await context.secrets.read(owner, SECRET_KEYS.OPENAI)).toBe('sk-second-654321');
        expect(await context.secrets.read(owner, SECRET_KEYS.OPENAI, id1)).toBe('sk-first-123456');
        expect(await context.secrets.read(owner, 'custom_plugin_token')).toBe('tok-xyz-12345678');

        await context.secrets.rotate(owner, SECRET_KEYS.OPENAI, id1);
        expect(dirtyEvents).toHaveLength(4);
        expect(await context.secrets.read(owner, SECRET_KEYS.OPENAI)).toBe('sk-first-123456');

        await context.secrets.rename(owner, SECRET_KEYS.OPENAI, id2, 'Renamed Backup');
        expect(dirtyEvents).toHaveLength(5);

        const stateAfter = await context.secrets.getState(owner);
        expect(stateAfter[SECRET_KEYS.OPENAI]).toHaveLength(2);
        expect(stateAfter[SECRET_KEYS.OPENAI].find(entry => entry.id === id2).label).toBe('Renamed Backup');
        expect(stateAfter[SECRET_KEYS.OPENAI].find(entry => entry.id === id1).active).toBe(true);
        expect(dirtyEvents).toHaveLength(5);

        await context.secrets.delete(owner, SECRET_KEYS.OPENAI, id1);
        await context.secrets.delete(owner, 'custom_plugin_token', customId);
        expect(dirtyEvents).toHaveLength(7);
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

        const readdirSpy = jest.spyOn(fs.promises, 'readdir');
        const globalScope = { kind: 'global' };

        // Read methods do not trigger dirtyListener.
        expect(await skillRepo.list({ scope: 'all' })).toEqual([]);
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
});
