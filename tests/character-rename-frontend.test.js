/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder, TextEncoder } from 'node:util';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

globalThis.TextEncoder ??= TextEncoder;
globalThis.TextDecoder ??= TextDecoder;
if (typeof globalThis.fetch !== 'function') {
    const nodeFetch = (await import('node-fetch')).default;
    globalThis.fetch = nodeFetch;
}

const { makeEndpointHarness } = await import('./storage/harness/endpoint-harness.js');
const { router: charactersRouter } = await import('../src/endpoints/characters.js');
const { getCharacter } = await import('../src/characters/service.js');
const { diskCache } = await import('../src/characters/cache.js');
const { write: writeCardChunk } = await import('../src/character-card-parser.js');
const { createIdempotencyMiddleware } = await import('../src/middleware/idempotency.js');
const { storageErrorHandler } = await import('../src/middleware/storage-errors.js');
const { getChatRepo, getGroupRepo, getSettingsRepo, setReadOnly } = await import('../src/storage/index.js');
const { syncWriteGateMiddleware } = await import('../src/sync/in-progress-gate.js');
const {
    createLiveSettingsDeltaController,
    createSettingsSaveCoordinator,
} = await import('../public/scripts/lib/settings-save-coordinator.js');

globalThis.CSS ??= { supports: () => true };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function loadRealJQuery() {
    const jqSource = fs.readFileSync(path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'), 'utf8');
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();

function seedCard(charsDir, avatarFile, { name } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        description: `Card for ${name}`,
        data: { name, description: `Card for ${name}`, extensions: {} },
    };
    fs.writeFileSync(path.join(charsDir, avatarFile), writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
}

const mockCharacters = [];
const mockChat = [];
const mockListeners = new Map();
const mockEmittedEvents = [];
const saveSettingsDebouncedMock = jest.fn();
const getCharactersMock = jest.fn(async () => {});
const selectCharacterByIdMock = jest.fn(async () => {});
const printCharactersMock = jest.fn(async () => {});
let setCharacterIdValue;
let setGroupControllerSelectedGroup = null;

function createEventBus() {
    return {
        on(type, fn) {
            if (!mockListeners.has(type)) {
                mockListeners.set(type, []);
            }
            mockListeners.get(type).push(fn);
        },
        async emit(type, ...args) {
            mockEmittedEvents.push({ type, args });
            for (const fn of mockListeners.get(type) || []) {
                await fn(...args);
            }
        },
    };
}

const mockEventSource = createEventBus();
const mockEventTypes = {
    CHARACTER_RENAMED: 'character_renamed',
    CHARACTER_RENAMED_IN_PAST_CHAT: 'character_renamed_in_past_chat',
    GROUP_UPDATED: 'group_updated',
    CHAT_RENAMED: 'chat_renamed',
    CHARACTER_DELETED: 'character_deleted',
    CHARACTER_MANAGEMENT_DROPDOWN: 'character_management_dropdown',
};

jest.unstable_mockModule('../public/lib.js', () => ({
    default: {},
    lodash: {},
    Fuse: class {},
    DOMPurify: { sanitize: (s) => String(s ?? '') },
    hljs: {},
    localforage: {},
    Handlebars: {},
    css: {},
    Bowser: { parse: () => ({ browser: {}, os: {}, platform: {} }) },
    DiffMatchPatch: class {},
    SVGInject: () => {},
    showdown: {},
    moment: () => ({}),
    seedrandom: () => Math.random,
    Popper: {},
    droll: {},
    morphdom: () => {},
    slideToggle: () => {},
    chalk: {},
    yaml: {},
    chevrotain: {},
    gzipSync: () => new Uint8Array(),
    gzip: () => {},
    sha256: () => '',
}));

jest.unstable_mockModule('../public/script.js', () => ({
    chat: mockChat,
    sendSystemMessage: jest.fn(),
    printMessages: jest.fn(),
    substituteParams: (s) => s,
    characters: mockCharacters,
    default_avatar: 'img/ai4.png',
    addOneMessage: jest.fn(),
    clearChat: jest.fn(),
    Generate: jest.fn(),
    select_rm_info: jest.fn(),
    setCharacterId: jest.fn((v) => { setCharacterIdValue = v; }),
    setCharacterName: jest.fn(),
    setEditedMessageId: jest.fn(),
    is_send_press: false,
    resetChatState: jest.fn(),
    setSendButtonState: jest.fn(),
    getCharacters: getCharactersMock,
    system_message_types: {},
    online_status: 'no_connection',
    talkativeness_default: 0.5,
    selectRightMenuWithAnimation: jest.fn(),
    deleteLastMessage: jest.fn(),
    showSwipeButtons: jest.fn(),
    hideSwipeButtons: jest.fn(),
    chat_metadata: {},
    updateChatMetadata: jest.fn(),
    getThumbnailUrl: jest.fn(),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    setMenuType: jest.fn(),
    menu_type: 'default',
    select_selected_character: jest.fn(),
    cancelTtsPlay: jest.fn(),
    displayPastChats: jest.fn(),
    sendMessageAsUser: jest.fn(),
    getBiasStrings: jest.fn(),
    saveChatConditional: jest.fn(),
    deactivateSendButtons: jest.fn(),
    activateSendButtons: jest.fn(),
    eventSource: mockEventSource,
    event_types: mockEventTypes,
    getCurrentChatId: jest.fn(),
    setCharacterSettingsOverrides: jest.fn(),
    system_avatar: 'img/five.png',
    shouldBlockChatSwitchWhileSaving: () => false,
    waitForChatSwitchAvailability: jest.fn(),
    setExternalAbortController: jest.fn(),
    baseChatReplace: jest.fn(),
    createLazyFields: jest.fn(),
    depth_prompt_depth_default: 4,
    loadItemizedPrompts: jest.fn(),
    animation_duration: 0,
    animation_easing: 'swing',
    depth_prompt_role_default: 'system',
    shouldAutoContinue: () => false,
    unshallowCharacter: jest.fn(),
    chatElement: null,
    ensureMessageMediaIsArray: jest.fn(),
    seedChatMetadataSnapshot: jest.fn(),
    seedChatMessageSnapshot: jest.fn(),
    getChatMetadataSnapshot: jest.fn(),
    getChatMessageSnapshot: jest.fn(),
    buildChatMetadataPatchOperationsAsync: jest.fn(),
    buildChatMessagePatchOperations: jest.fn(),
    applyIntegrityFromWritePayloadToTarget: jest.fn(),
    consumePendingForceOverwrite: jest.fn(),
    refreshSnapshotIntegrityFromActiveLive: jest.fn(),
    resolveChatWriteConflictForTarget: jest.fn(),
    runSerializedChatWrite: jest.fn(),
    getCharacterAlternateGreetings: jest.fn(),
    getCharacterDescription: jest.fn(),
    getCharacterFirstMessage: jest.fn(),
    isCharacterFavorite: jest.fn(),
    getCharacterMesExample: jest.fn(),
    getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
    getCharacterPersonality: jest.fn(),
    getCharacterScenario: jest.fn(),
    getCharacterTalkativeness: jest.fn(),
    cloneAsJsonWire: (x) => JSON.parse(JSON.stringify(x)),
    invalidateChatWriteSnapshot: jest.fn(),
    isChatTransitionInProgress: () => false,
    maybeApplyCharacterBoundPreset: jest.fn(),
    stopGeneration: jest.fn(),
    confirmChatSwitchGuard: jest.fn(),
    getChatTransitionEpoch: () => 0,
    bumpChatTransitionEpoch: jest.fn(),
    ensureChatTransition: jest.fn(),
    endChatTransition: jest.fn(() => true),
    drainPendingReplayPersistedRecovery: jest.fn(),
    flushPendingSettingsSave: jest.fn(async () => {}),
    printCharacters: printCharactersMock,
    reconcileServerSettingsDelta: jest.fn(),
    syncAfterBatchLorebooksMutated: jest.fn(async () => {}),
    this_chid: 0,
    startChatOpen: () => () => false,
    watchChatOpens: () => () => false,
    reloadAfterChatLoadError: jest.fn(async () => {}),
    chatLoadFailed: false,
    saveSettingsDebounced: saveSettingsDebouncedMock,
}));

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    shuffle: (a) => a,
    onlyUnique: (v, i, a) => a.indexOf(v) === i,
    debounce: (fn) => fn,
    delay: async () => {},
    isDataURL: () => false,
    createThumbnail: jest.fn(),
    extractAllWords: () => [],
    saveBase64AsFile: jest.fn(),
    PAGINATION_TEMPLATE: '',
    getBase64Async: jest.fn(),
    resetScrollHeight: jest.fn(),
    initScrollHeight: jest.fn(),
    localizePagination: jest.fn(),
    renderPaginationDropdown: jest.fn(),
    paginationDropdownChangeHandler: jest.fn(),
    uuidv4: () => 'uuid-1',
    loadFileToDocument: jest.fn(),
    getSanitizedFilename: (s) => s,
    getFileExtension: () => 'png',
    getVideoThumbnail: jest.fn(),
    clamp: (n) => n,
}));
jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({
    RA_CountCharTokens: jest.fn(),
    humanizedDateTime: () => 'now',
    dragElement: jest.fn(),
    favsToHotswap: jest.fn(),
    getMessageTimeStamp: () => 'now',
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    power_user: {},
    loadMovingUIState: jest.fn(),
    sortEntitiesList: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/constants.js', () => ({
    debounce_timeout: { short: 1, standard: 1, relaxed: 1 },
    MEDIA_REQUEST_TYPE: {},
    SWIPE_DIRECTION: { LEFT: 0, RIGHT: 1 },
    SWIPE_STATE: { NONE: 0 },
    VIDEO_EXTENSIONS: ['mp4', 'webm'],
}));
jest.unstable_mockModule('../public/scripts/lib/group-generation-controller.js', () => ({
    createGroupGenerationController: (deps) => {
        setGroupControllerSelectedGroup = deps.setSelectedGroup;
        return {
            generateGroupWrapper: jest.fn(),
            openGroupById: jest.fn(),
            openGroupChat: jest.fn(),
            onDeleteGroupClick: jest.fn(),
        };
    },
}));
jest.unstable_mockModule('../public/scripts/floor-state.js', () => ({ settleChatChanged: jest.fn() }));
jest.unstable_mockModule('../public/scripts/tags.js', () => ({
    printTagList: jest.fn(),
    createTagMapFromList: jest.fn(),
    applyTagsOnCharacterSelect: jest.fn(),
    tag_map: {},
    applyTagsOnGroupSelect: jest.fn(),
    printTagFilters: jest.fn(),
    tag_filter_type: {},
}));
jest.unstable_mockModule('../public/scripts/filters.js', () => ({ FILTER_TYPES: {}, FilterHelper: class {} }));
jest.unstable_mockModule('../public/scripts/chats.js', () => ({
    isExternalMediaAllowed: () => false,
    deleteMediaFromServer: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    POPUP_TYPE: { CONFIRM: 2 },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    Popup: { show: { confirm: jest.fn(async () => 1) } },
    callGenericPopup: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => (Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings)),
    translate: (s) => s,
}));
jest.unstable_mockModule('../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: { getItem: () => null, setItem: jest.fn(), removeItem: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/preset-manager.js', () => ({ autoSelectPreset: jest.fn() }));
jest.unstable_mockModule('../public/scripts/undo-toast.js', () => ({ showUndoToast: jest.fn() }));
jest.unstable_mockModule('../public/scripts/request-compression.js', () => ({ compressRequest: jest.fn() }));
jest.unstable_mockModule('../public/scripts/media-deletion-dialog.js', () => ({
    fetchMediaDeletionCandidates: jest.fn(),
    deleteMediaFiles: jest.fn(),
    promptMediaDeletion: jest.fn(),
    notifyMediaDeleteResult: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (x) => x },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string' },
    SlashCommandNamedArgument: { fromProps: (x) => x },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: { characters: () => () => [] },
}));
jest.unstable_mockModule('../public/scripts/dragdrop.js', () => ({
    DragAndDropHandler: class {},
}));

let groupChats;
let galleryExt;
let renameCharacterFlow;
let origFetch;

beforeAll(async () => {
    origFetch = globalThis.fetch;
    document.body.innerHTML = '<div id="char-management-dropdown"></div>';
    groupChats = await import('../public/scripts/group-chats.js');
    galleryExt = await import('../public/scripts/extensions/gallery/index.js');
    renameCharacterFlow = await import('../public/scripts/character/rename-character-flow.js');
});

afterAll(() => {
    diskCache.dispose();
});

describe('character rename frontend cascade (gallery, group-chats, and end-to-end flow)', () => {
    let harness;
    let idempotency;
    let baseUrl;
    let extensionSettings;

    beforeEach(async () => {
        mockCharacters.length = 0;
        mockChat.length = 0;
        mockEmittedEvents.length = 0;
        mockListeners.clear();
        groupChats.groups.length = 0;
        setGroupControllerSelectedGroup(null);
        setCharacterIdValue = undefined;
        jest.clearAllMocks();

        document.body.innerHTML = `
            <div id="char-management-dropdown"></div>
            <input id="selected_chat_pole" />
        `;
        extensionSettings = {
            gallery: { folders: {} },
            note: { chara: [] },
        };
        globalThis.toastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() };
        globalThis.Luker = {
            getContext: () => ({
                extensionSettings,
                saveSettingsDebounced: saveSettingsDebouncedMock,
                groups: groupChats.groups,
                groupId: groupChats.selected_group,
                characterId: 0,
                characters: mockCharacters,
            }),
        };

        await galleryExt.init();
        saveSettingsDebouncedMock.mockClear();

        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode: 'sqlite',
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/characters', charactersRouter);
                app.use(storageErrorHandler);
            },
        });
        baseUrl = `http://127.0.0.1:${harness.server.address().port}`;
        globalThis.fetch = async (url, init) => {
            const urlStr = String(url);
            const resolved = urlStr.startsWith('/') ? `${baseUrl}${urlStr}` : urlStr;
            return await origFetch(resolved, init);
        };
    });

    afterEach(() => {
        setReadOnly(false);
        globalThis.fetch = origFetch;
        idempotency?.dispose();
    });

    test('gallery CHARACTER_RENAMED preserves folders[newAvatar] on same-stem rename and does not emit redundant save', async () => {
        extensionSettings.gallery.folders['Alice_v2.png'] = 'Alice Old';

        await mockEventSource.emit(mockEventTypes.CHARACTER_RENAMED, 'Alice_v2.png', 'Alice_v2.png');

        expect(extensionSettings.gallery.folders['Alice_v2.png']).toBe('Alice Old');
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();

        // Cross-stem already migrated by reconcileServerSettingsDelta
        extensionSettings.gallery.folders = { 'Alicia.png': 'Alice' };
        await mockEventSource.emit(mockEventTypes.CHARACTER_RENAMED, 'Alice.png', 'Alicia.png');
        expect(extensionSettings.gallery.folders['Alicia.png']).toBe('Alice');
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();
    });

    test('renameGroupMember syncs updatedGroups, updates open group chat[], and emits CHARACTER_RENAMED_IN_PAST_CHAT + GROUP_UPDATED', async () => {
        groupChats.groups.push({
            id: 'g1',
            name: 'Party',
            members: ['Alice.png', 'Other.png'],
            disabled_members: ['Alice.png'],
            chats: ['g1-chat'],
            chat_id: 'g1-chat',
        });
        setGroupControllerSelectedGroup('g1');
        mockChat.push(
            { chat_metadata: {} },
            { name: 'User', is_user: true, mes: 'Hi' },
            {
                name: 'Alice',
                is_user: false,
                is_system: false,
                force_avatar: '/thumbnail?type=avatar&file=Alice.png',
                original_avatar: 'Alice.png',
                mes: 'Greetings',
            },
        );

        await groupChats.renameGroupMember('Alice.png', 'Alicia.png', 'Alicia', {
            updatedGroups: [{
                id: 'g1',
                members: ['Alicia.png', 'Other.png'],
                disabled_members: ['Alicia.png'],
                chats: ['g1-chat'],
                chat_id: 'g1-chat',
            }],
        });

        expect(groupChats.groups[0].members).toEqual(['Alicia.png', 'Other.png']);
        expect(groupChats.groups[0].disabled_members).toEqual(['Alicia.png']);
        expect(mockChat[2].name).toBe('Alicia');
        expect(mockChat[2].force_avatar).toBe('/thumbnail?type=avatar&file=Alicia.png');
        expect(mockChat[2].original_avatar).toBe('Alicia.png');
        expect(mockEmittedEvents).toContainEqual({
            type: mockEventTypes.CHARACTER_RENAMED_IN_PAST_CHAT,
            args: [mockChat, 'Alice.png', 'Alicia.png'],
        });
        expect(mockEmittedEvents).toContainEqual({
            type: mockEventTypes.GROUP_UPDATED,
            args: [],
        });

        // Same-stem rename while open group chat stays open also updates message.name
        mockEmittedEvents.length = 0;
        await groupChats.renameGroupMember('Alicia.png', 'Alicia.png', 'Alicia Supreme', {
            updatedGroups: [{
                id: 'g1',
                members: ['Alicia.png', 'Other.png'],
                disabled_members: ['Alicia.png'],
                chats: ['g1-chat'],
                chat_id: 'g1-chat',
            }],
        });
        expect(mockChat[2].name).toBe('Alicia Supreme');
        expect(mockEmittedEvents).toContainEqual({
            type: mockEventTypes.CHARACTER_RENAMED_IN_PAST_CHAT,
            args: [mockChat, 'Alicia.png', 'Alicia.png'],
        });
    });

    test('executeCharacterRename runs atomic rename, keeps same-stem gallery binding, updates open group chat[], and surfaces failedChatFiles', async () => {
        const owner = { handle: harness.handle, directories: harness.dirs };
        const settingsRepo = getSettingsRepo();
        const groupRepo = getGroupRepo();
        const chatRepo = getChatRepo();

        // Seed imported card Alice_v2.png with display name "Alice Old" + gallery images under user/images/Alice Old
        seedCard(harness.dirs.characters, 'Alice_v2.png', { name: 'Alice Old' });
        fs.mkdirSync(path.join(harness.dirs.userImages, 'Alice Old'), { recursive: true });
        fs.writeFileSync(path.join(harness.dirs.userImages, 'Alice Old', 'pic.png'), 'img');
        mockCharacters.push(await getCharacter(owner, 'Alice_v2.png'));

        // Seed open group g1 containing Alice_v2.png
        const groupDoc = {
            id: 'g1',
            name: 'Raid',
            members: ['Alice_v2.png'],
            disabled_members: [],
            chats: ['g1-chat'],
            chat_id: 'g1-chat',
        };
        await groupRepo.save(harness.handle, 'g1', groupDoc);
        groupChats.groups.push(JSON.parse(JSON.stringify(groupDoc)));
        setGroupControllerSelectedGroup('g1');
        mockChat.push(
            { chat_metadata: {} },
            {
                name: 'Alice Old',
                is_user: false,
                is_system: false,
                force_avatar: '/thumbnail?type=avatar&file=Alice_v2.png',
                original_avatar: 'Alice_v2.png',
                mes: 'In party',
            },
        );
        await chatRepo.save(
            harness.handle,
            '',
            'g1-chat',
            { chat_metadata: {}, user_name: 'u', character_name: 'c' },
            [mockChat[1]],
            null,
            { isGroup: true, groupId: 'g1-chat' },
        );

        // Seed a solo chat named broken so renameCharacterChats records failedChatFiles while renameChatFiles=false
        await chatRepo.save(
            harness.handle,
            'Alice_v2',
            'broken',
            { user_name: 'u', character_name: 'Alice Old', chat_metadata: {} },
            [{ name: 'Alice Old', is_user: false, mes: 'Solo line' }],
            null,
        );
        const origGet = chatRepo.get.bind(chatRepo);
        jest.spyOn(chatRepo, 'get').mockImplementation(async (h, charDir, chatName, opts) => {
            if (charDir === 'Alice_v2' && chatName === 'broken') {
                throw new Error('corrupt solo chat');
            }
            return origGet(h, charDir, chatName, opts);
        });

        await settingsRepo.save(harness.handle, {
            tag_map: { 'Alice_v2.png': [] },
            extension_settings: extensionSettings,
            note: { chara: [] },
            world_info: { charLore: [] },
        });
        let latestSettings = await settingsRepo.get(harness.handle);
        const coordinator = createSettingsSaveCoordinator({
            buildSettingsPayload: () => JSON.stringify({ ...latestSettings, extension_settings: extensionSettings }),
            getSettingsSnapshot: () => JSON.stringify(latestSettings),
            rememberSettingsSnapshot: (snap) => { latestSettings = JSON.parse(snap); },
        });
        const deltaController = createLiveSettingsDeltaController({
            coordinator,
            getMirrors: () => ({
                'extension_settings.gallery.folders': extensionSettings.gallery.folders,
                'extension_settings.note': extensionSettings.note,
                extension_settings: extensionSettings,
            }),
            getPersistedSettings: () => latestSettings,
            setPersistedSettings: (next) => { latestSettings = next; },
            isPersistedSettingsSynced: () => true,
        });

        const accountMap = new Map([['AlertRegex_Alice_v2.png', 'true']]);
        const accountStorage = {
            getItem: (k) => accountMap.get(k) ?? null,
            setItem: (k, v) => accountMap.set(k, v),
            removeItem: (k) => accountMap.delete(k),
        };
        const invalidatedAvatars = [];

        const newAvatar = await renameCharacterFlow.executeCharacterRename(
            0,
            'Alice_v2',
            { silent: true, renameChats: true, renameChatFiles: false, deferSelection: true },
            {
                characters: mockCharacters,
                getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
                sanitizeDisplayName: (s) => s,
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                flushPendingSettingsSave: async () => {},
                reconcileServerSettingsDelta: (ops) => deltaController.reconcile(ops),
                renameGroupMember: groupChats.renameGroupMember,
                accountStorage,
                invalidateCharacterResource: async (avatar) => { invalidatedAvatars.push(avatar); },
                eventSource: mockEventSource,
                event_types: mockEventTypes,
                toastr: globalThis.toastr,
                Popup: { show: { confirm: async () => 1 } },
                POPUP_RESULT: { AFFIRMATIVE: 1 },
                t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
                setCharacterId: (id) => { setCharacterIdValue = id; },
                printCharacters: printCharactersMock,
                selectCharacterById: selectCharacterByIdMock,
                updateSelectedChatPole: () => {},
                delay: async () => {},
                getThisChid: () => setCharacterIdValue,
            },
        );

        expect(newAvatar).toBe('Alice_v2.png');
        expect(getCharactersMock).not.toHaveBeenCalled();
        expect(extensionSettings.gallery.folders['Alice_v2.png']).toBe('Alice Old');
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();
        expect(mockChat[1].name).toBe('Alice_v2');
        expect(mockEmittedEvents).toContainEqual({
            type: mockEventTypes.CHARACTER_RENAMED_IN_PAST_CHAT,
            args: [mockChat, 'Alice_v2.png', 'Alice_v2.png'],
        });
        expect(globalThis.toastr.error).toHaveBeenCalledWith(expect.stringContaining('broken.jsonl'));
        expect(invalidatedAvatars).toEqual(['Alice_v2.png']);
    });

    test('executeCharacterRename invalidates presetStateRequestCache for both oldAvatar and newAvatar when avatar changes', async () => {
        const invalidatedStateTargets = [];
        const invalidatedAvatars = [];
        const chars = [{ avatar: 'OldHero.png', name: 'OldHero', chat: '' }];
        const origFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/characters/rename-atomic') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        oldAvatar: 'OldHero.png',
                        newAvatar: 'NewHero.png',
                        character: { avatar: 'NewHero.png', name: 'NewHero', chat: '', data: { name: 'NewHero' } },
                        updatedGroups: [],
                        settingsDelta: { operations: [] },
                        failedChatFiles: [],
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        try {
            const newAvatar = await renameCharacterFlow.executeCharacterRename(
                0,
                'NewHero',
                { silent: true, renameChats: false, deferSelection: true },
                {
                    characters: chars,
                    getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
                    sanitizeDisplayName: (s) => s,
                    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                    flushPendingSettingsSave: async () => {},
                    reconcileServerSettingsDelta: () => {},
                    renameGroupMember: async () => {},
                    accountStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
                    invalidateCharacterResource: async (avatar) => { invalidatedAvatars.push(avatar); },
                    invalidatePresetStateCache: async (opts) => { invalidatedStateTargets.push(opts); },
                    eventSource: mockEventSource,
                    event_types: mockEventTypes,
                    toastr: globalThis.toastr,
                    Popup: { show: { confirm: async () => 1 } },
                    POPUP_RESULT: { AFFIRMATIVE: 1 },
                    t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
                    setCharacterId: () => {},
                    printCharacters: async () => {},
                    selectCharacterById: async () => {},
                    updateSelectedChatPole: () => {},
                    delay: async () => {},
                    getThisChid: () => 0,
                },
            );

            expect(newAvatar).toBe('NewHero.png');
            expect(invalidatedAvatars).toEqual(['OldHero.png', 'NewHero.png']);
            expect(invalidatedStateTargets).toEqual([
                { target: { avatar: 'OldHero.png' } },
                { target: { avatar: 'NewHero.png' } },
            ]);
        } finally {
            globalThis.fetch = origFetch;
        }
    });
});
