/**
 * Shared mock stack for the checkpoint and branch/conversion frontend tests
 * (tests/bookmarks/checkpoint-*.test.js).
 */

import { jest } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from './script-exports.js';
import { GROUP_CHATS_EXPORT_NAMES } from './group-chats-exports.js';

export const state = {
    chat: [],
    characters: [],
    this_chid: 0,
    chat_metadata: {},
    selected_group: false,
    groups: [],
};

// Call log of every chat-mutating mock, in call order: [label, ...args].
export const calls = [];
const record = (label, impl) => jest.fn(async (...args) => {
    calls.push([label, ...args]);
    return impl ? impl(...args) : undefined;
});
const recordSync = (label, impl) => jest.fn((...args) => {
    calls.push([label, ...args]);
    return impl ? impl(...args) : undefined;
});

export const settleSpy = record('settle');
export const emitSpy = record('emit');
export const saveConditionalSpy = record('saveConditional');
export const flushSettingsSpy = record('flushSettings');
export const reconcileDeltaSpy = recordSync('reconcileDelta');
export const refreshSnapshotSpy = record('refreshSnapshot');
export const applyIntegritySpy = recordSync('applyIntegrity');
export const seedMetadataSnapshotSpy = recordSync('seedMetadataSnapshot');
export const seedMessageSnapshotSpy = recordSync('seedMessageSnapshot');
export const resolveChatStateTargetSpy = jest.fn((target = null) => target || {
    is_group: Boolean(state.selected_group),
    id: state.selected_group ? 'grp-main' : 'chat-main',
});
export const printCharactersSpy = record('printCharacters');
export const getCharactersSpy = record('getCharacters');
export const setActiveGroupSpy = recordSync('setActiveGroup');
export const openGroupByIdSpy = record('openGroupById');
export const openGroupChatSpy = record('openGroupChat');
export const openCharacterChatSpy = record('openCharacterChat');

export const fetchHandler = {
    impl: null,
};

function genericStub() {
    return function unusedExportStub() {};
}

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((n) => [n, genericStub()])),
    get chat() { return state.chat; },
    get characters() { return state.characters; },
    get this_chid() { return state.this_chid; },
    get chat_metadata() { return state.chat_metadata; },
    confirmChatSwitchGuard: async () => true,
    saveChatConditional: saveConditionalSpy,
    flushPendingSettingsSave: flushSettingsSpy,
    reconcileServerSettingsDelta: reconcileDeltaSpy,
    refreshChatWriteSnapshotsFromServer: refreshSnapshotSpy,
    applyIntegrityFromWritePayloadToTarget: applyIntegritySpy,
    seedChatMetadataSnapshot: seedMetadataSnapshotSpy,
    seedChatMessageSnapshot: seedMessageSnapshotSpy,
    resolveChatStateTarget: resolveChatStateTargetSpy,
    printCharacters: printCharactersSpy,
    getCharacters: getCharactersSpy,
    setActiveGroup: setActiveGroupSpy,
    openCharacterChat: openCharacterChatSpy,
    saveItemizedPrompts: async () => {},
    system_message_types: { SYSTEM: 'system', NARRATOR: 'narrator' },
    eventSource: { emit: emitSpy, on: () => {} },
    event_types: { CHAT_BRANCH_CREATED: 'chat_branch_created' },
    syncSwipeToMes: () => true,
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    getThumbnailUrl: (_type, name) => name,
    getCharacterName: (data) => data?.name ?? '',
    isCharacterFavorite: () => false,
    getCurrentChatDetails: () => ({ sessionName: 'Main Chat' }),
    substituteParams: (s) => s,
    extension_prompt_roles: {},
    extension_prompt_types: {},
    name2: 'You',
    neutralCharacterName: 'Neutral',
    user_avatar: 'avatar.png',
    processDroppedFiles: () => {},
    saveSettingsDebounced: () => {},
    name1: 'You',
    getCharacterCardFieldsLazy: () => ({}),
    getGeneratingModel: () => 'model',
    parseMesExamples: (s) => s,
    main_api: 'openai',
    getMaxPromptTokens: () => 4096,
    getMaxContextTokens: () => 4096,
    getMaxResponseTokens: () => 512,
    extension_prompts: {},
    getCurrentChatId: () => 'chat-main',
}));

jest.unstable_mockModule('../../public/scripts/floor-state.js', () => ({
    settleMessageDeleted: record('settleMessageDeleted'),
    settleMessageSwiped: record('settleMessageSwiped'),
    settleMessageSwipeDeleted: record('settleMessageSwipeDeleted'),
    settleChatChanged: record('settleChatChanged'),
    settleBranchCreated: settleSpy,
    createFloorState: () => ({}),
    createFloorStateWithDeps: () => ({}),
}));

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    ...Object.fromEntries(GROUP_CHATS_EXPORT_NAMES.map((n) => [n, genericStub()])),
    DEFAULT_AUTO_MODE_DELAY: 5,
    group_activation_strategy: { NATURAL: 0 },
    group_generation_mode: {},
    get groups() { return state.groups; },
    get selected_group() { return state.selected_group; },
    openGroupById: openGroupByIdSpy,
    openGroupChat: openGroupChatSpy,
    getGroupChat: async () => state.chat,
    saveGroupChat: record('saveGroupChat'),
    regenerateGroup: async () => {},
    resetSelectedGroup: () => {},
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => {
    class PopupMock {
        constructor() {}
        async show() { return null; }
    }
    PopupMock.show = { input: jest.fn(async () => null), confirm: jest.fn(async () => true) };
    return {
        Popup: PopupMock,
        POPUP_TYPE: { DISPLAY: 0, INPUT: 1, CONFIRM: 2 },
        POPUP_RESULT: { CANCELLED: 0, AFFIRMATIVE: 1 },
    };
});

jest.unstable_mockModule('../../public/scripts/templates.js', () => ({
    renderTemplateAsync: async () => '<div></div>',
    renderTemplate: () => '<div></div>',
}));

jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    RA_CountCharTokens: async () => {},
    favsToHotswap: async () => {},
    initMovingUI: async () => {},
    initRossMods: async () => {},
    autoFitSendTextAreaDebounced: () => {},
    dragElement: () => {},
    getMessageTimeStamp: () => '',
    getParsedUA: () => ({}),
    humanizeGenTime: () => '',
    humanizedDateTime: () => '2026-01-01 00:00',
    initNavPanelPins: () => {},
    initSendTextareaState: () => {},
    isMobile: () => false,
    shouldSendOnEnter: () => false,
}));

jest.unstable_mockModule('../../public/scripts/macros.js', () => ({
    getLastMessageId: () => 0,
}));

jest.unstable_mockModule('../../public/scripts/action-loader.js', () => ({
    loader: {},
}));

jest.unstable_mockModule('../../public/scripts/request-compression.js', () => ({
    compressRequest: async (body) => body,
}));

jest.unstable_mockModule('../../public/scripts/tags.js', () => ({
    createTagMapFromList: (_selector, _list) => ({}),
    getTagsList: () => [],
    searchCharByName: () => undefined,
    tags: [],
    tag_map: {},
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => (Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings ?? '')),
    translate: (s) => String(s ?? ''),
    getCurrentLocale: () => 'en',
    addLocaleData: () => {},
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    getContext: () => ({}),
    extension_settings: {},
}));

jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    power_user: {},
    collapseNewlines: (s) => s,
    registerDebugFunction: () => {},
}));

jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    world_names: [],
    importWorldInfo: () => {},
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: class { static fromProps(props) { return { ...props }; } },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 0, NUMBER: 1, BOOLEAN: 2, LIST: 3, FILE: 4, IMAGE: 5, ENUM: 6, ICON: 7, CHOICE: 8, EXTERNAL: 9 },
    SlashCommandArgument: class {},
    SlashCommandNamedArgument: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: { char: () => async () => [], group: () => async () => [], chat: () => async () => [] },
    enumIcons: {},
    enumTypes: {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: class { static addCommandObject() {} },
}));

function jqStub() {
    const node = {
        attrs: [],
        attr(name, value) {
            if (value === undefined) return undefined;
            node.attrs.push([name, value]);
            return node;
        },
        find() { return node; },
        data() { return undefined; },
    };
    return node;
}
globalThis.$ = () => jqStub();
globalThis.toastr = { warning: jest.fn(), info: jest.fn(), success: jest.fn(), error: jest.fn() };
globalThis.fetch = jest.fn(async (url, init = {}) => {
    calls.push([`fetch:${url}`, init]);
    if (typeof fetchHandler.impl === 'function') {
        return fetchHandler.impl(url, init);
    }
    return { ok: false, status: 500, json: async () => ({}) };
});

export function resetCallsAndFetch(handler = null) {
    calls.length = 0;
    settleSpy.mockClear();
    emitSpy.mockClear();
    saveConditionalSpy.mockClear();
    flushSettingsSpy.mockClear();
    reconcileDeltaSpy.mockClear();
    refreshSnapshotSpy.mockClear();
    applyIntegritySpy.mockClear();
    seedMetadataSnapshotSpy.mockClear();
    seedMessageSnapshotSpy.mockClear();
    resolveChatStateTargetSpy.mockClear();
    printCharactersSpy.mockClear();
    getCharactersSpy.mockClear();
    setActiveGroupSpy.mockClear();
    openGroupByIdSpy.mockClear();
    openGroupChatSpy.mockClear();
    openCharacterChatSpy.mockClear();
    globalThis.fetch.mockClear();
    fetchHandler.impl = handler;
}

export async function loadBookmarks(overrides) {
    Object.assign(state, overrides);
    return import('../../../public/scripts/bookmarks.js');
}
