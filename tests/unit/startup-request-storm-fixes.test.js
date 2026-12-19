/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function loadRealJQueryWithReadyQueue() {
    const jqSource = fs.readFileSync(
        path.resolve(REPO_ROOT, 'public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    const realJQuery = window.jQuery;
    realJQuery.fn.select2 = function () { return this; };
    realJQuery.fn.pagination = function () { return this; };
    realJQuery.fn.sortable = function () { return this; };

    const readyCallbacks = [];
    const wrappedJQuery = Object.assign(function (arg, ...rest) {
        if (typeof arg === 'function') {
            readyCallbacks.push(arg);
            return realJQuery(document);
        }
        return realJQuery(arg, ...rest);
    }, realJQuery);
    wrappedJQuery.fn = realJQuery.fn;
    wrappedJQuery.prototype = realJQuery.prototype;

    globalThis.jQuery = wrappedJQuery;
    globalThis.$ = wrappedJQuery;
    window.jQuery = wrappedJQuery;
    window.$ = wrappedJQuery;

    return { realJQuery, readyCallbacks };
}

function loadRealToolcoolColorPicker() {
    const pickerSource = fs.readFileSync(
        path.resolve(REPO_ROOT, 'public/lib/toolcool-color-picker.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', 'customElements', 'HTMLElement', 'CustomEvent', pickerSource);
    factory.call(window, window, document, window.customElements, window.HTMLElement, window.CustomEvent);
}

const { readyCallbacks } = loadRealJQueryWithReadyQueue();
loadRealToolcoolColorPicker();
globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

const extensionSettings = {};
const saveSettingsDebouncedMock = jest.fn();
const saveSettingsMock = jest.fn(async () => ({ ok: true, status: 'saved' }));
const mockCharacters = [];
const mockEventSource = {
    on: jest.fn(),
    off: jest.fn(),
    makeFirst: jest.fn(),
    emit: jest.fn(async () => {}),
    events: {},
};
const mockPowerUser = {
    world_import_dialog: false,
    persona_description_lorebook: '',
    personas: {},
    persona_descriptions: {},
    persona_show_notifications: false,
    persona_sort_order: 'asc',
    never_resize_avatars: true,
    default_persona: null,
};

let currentWorldBooks = new Map();
let currentWorldInfoNames = [];
let currentSetGlobalSelection = jest.fn(async () => false);
const mockChatStateStore = new Map();

const eventTypesConst = {
    APP_READY: 'app_ready',
    CHAT_CHANGED: 'chat_id_changed',
    CHARACTER_PAGE_LOADED: 'character_page_loaded',
    CHARACTER_MANAGEMENT_DROPDOWN: 'character_management_dropdown',
    CHARACTER_DELETED: 'character_deleted',
    CHARACTER_RENAMED: 'character_renamed',
    USER_MESSAGE_RENDERED: 'user_message_rendered',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    GROUP_MEMBER_DRAFTED: 'group_member_drafted',
    WORLD_INFO_ACTIVATED: 'world_info_activated',
    CHAT_CREATED: 'chat_created',
    GROUP_CHAT_CREATED: 'group_chat_created',
    GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    GENERATION_AFTER_WORLD_INFO_SCAN: 'generation_after_world_info_scan',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_EDITED: 'message_edited',
    MESSAGE_UPDATED: 'message_updated',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
    WORLDINFO_UPDATED: 'worldinfo_updated',
    WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
    SETTINGS_UPDATED: 'settings_updated',
    PERSONA_CREATED: 'persona_created',
    PERSONA_UPDATED: 'persona_updated',
    PERSONA_DELETED: 'persona_deleted',
    PERSONA_RENAMED: 'persona_renamed',
    PERSONA_CHANGED: 'persona_changed',
};

const {
    STATE_ERROR_REASONS,
    STATE_HINT_MAX_LENGTH,
    isValidReason,
    makeStateError,
    makeStateOk,
} = await import('../../public/scripts/lib/state-errors.js');
const stateErrorFormat = await import('../../public/scripts/lib/state-errors-format.js');

const mockLukerContext = {
    extensionSettings,
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        wiAnchor: { before: 0, after: 1 },
        unset: Symbol('UNSET_VALUE'),
    },
    symbols: { ignore: Symbol('IGNORE_SYMBOL') },
    saveSettings: (...args) => saveSettingsMock(...args),
    saveSettingsDebounced: (...args) => saveSettingsDebouncedMock(...args),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'avatar.png', file_name: 'chat' }),
    getChatState: async (ns) => ({ ok: true, state: mockChatStateStore.get(ns) ?? null }),
    patchChatState: async () => true,
    updateChatState: async () => ({ ok: true, state: null, updated: true }),
    deleteChatState: async () => ({ ok: true }),
    buildObjectPatchOperationsAsync: async () => [],
    createFloorState: async () => ({
        get: async () => null,
        patch: async () => true,
        subscribe: () => () => {},
        destroy: () => {},
    }),
    loadWorldInfo: async (name) => (currentWorldBooks.has(name) ? structuredClone(currentWorldBooks.get(name)) : null),
    saveWorldInfo: async (name, data) => {
        currentWorldBooks.set(name, structuredClone(data));
    },
    getWorldInfoNames: () => [...currentWorldInfoNames],
    worldInfoEntry: {
        template: () => ({ position: 0, depth: 4, role: 0 }),
        setGlobalSelection: (...args) => currentSetGlobalSelection(...args),
    },
    regex: {
        placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
        substituteFindRegex: { NONE: 0 },
        registerManagedRegexProvider: () => ({ setScripts: () => {}, dispose: () => {} }),
    },
    connectionProfiles: {
        list: () => [],
        embedding: { upsert: (p) => ({ id: 'embed-1', ...p }) },
        rerank: { upsert: (p) => ({ id: 'rerank-1', ...p }) },
    },
    skills: { listSkills: () => [], getSkill: () => null },
    download: () => {},
    getFileText: async () => '',
    getStringHash: (s) => String(s ?? '').length,
    escapeHtml: (s) => String(s ?? ''),
    addLocaleData: () => {},
    translate: (k) => String(k ?? ''),
    getCurrentLocale: () => 'en-US',
    registerExtensionApi: () => {},
    getExtensionApi: () => null,
    registerCardBindingSlot: () => {},
    eventSource: mockEventSource,
    eventTypes: eventTypesConst,
    event_types: eventTypesConst,
    setExtensionPrompt: jest.fn(),
    characters: mockCharacters,
    characterId: undefined,
    chat: [],
    chatId: 'chat-1',
    chatMetadata: {},
    chatCompletionSettings: {},
    createMessageEditorHandle: () => null,
    callGenericPopup: async () => null,
    Popup: class {},
    POPUP_TYPE: { TEXT: 0, INPUT: 1, CONFIRM: 2 },
    secrets: { KEYS: {}, state: {} },
    stateErrors: Object.freeze({
        STATE_ERROR_REASONS,
        STATE_HINT_MAX_LENGTH,
        isValidReason,
        makeStateError,
        makeStateOk,
        ...stateErrorFormat,
    }),
    lib: {
        lodash: (await import('lodash')).default,
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
        yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
    },
};

globalThis.Luker = Object.freeze({ getContext: () => mockLukerContext });
globalThis.st = globalThis.Luker;
globalThis.SillyTavern = globalThis.Luker;
globalThis.toastr = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};

jest.unstable_mockModule('../../public/lib.js', async () => {
    const { default: lodash } = await import('lodash');
    return {
        default: {},
        lodash,
        Fuse: class {},
        DOMPurify: { sanitize: (s) => String(s ?? '') },
        hljs: {},
        localforage: {},
        Handlebars: {},
        css: {},
        Bowser: { parse: () => ({ browser: {}, os: {}, platform: {} }) },
        DiffMatchPatch: class {},
        SVGInject: () => {},
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        moment: () => ({}),
        seedrandom: () => Math.random,
        Popper: {},
        droll: {},
        morphdom: () => {},
        slideToggle: () => {},
        chalk: {},
        yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        chevrotain: {},
        gzipSync: () => new Uint8Array(),
        gzip: () => {},
        sha256: () => '',
    };
});

jest.unstable_mockModule('../../public/script.js', () => ({
    animation_duration: 0,
    buildAvatarList: jest.fn(),
    buildObjectPatchOperations: jest.fn(() => []),
    buildObjectPatchOperationsAsync: jest.fn(async () => []),
    characterToEntity: (c) => c,
    characters: mockCharacters,
    chat: [],
    chat_metadata: {},
    create_save: jest.fn(),
    eventSource: mockEventSource,
    event_types: eventTypesConst,
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
    flushPendingSettingsSave: jest.fn(async () => {}),
    getCharacterDescription: jest.fn(() => ''),
    getCharacterName: (char) => String(char?.data?.name ?? char?.name ?? ''),
    getCurrentChatId: jest.fn(() => 'chat-1'),
    getExtensionPromptByName: jest.fn(() => ''),
    getOneCharacter: jest.fn(async () => null),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    getThumbnailUrl: (_type, id) => `/thumbnail/${id}`,
    groupToEntity: (g) => g,
    menu_type: '',
    name1: 'User',
    name2: 'Char',
    processDroppedFiles: jest.fn(),
    reconcileServerSettingsDelta: jest.fn(),
    refreshFirstMessageOnEmptyCharacterChat: jest.fn(),
    reloadCurrentChat: jest.fn(async () => {}),
    requestAsyncDiffForNextSettingsSave: jest.fn(),
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'avatar.png', file_name: 'chat' }),
    saveCharacterDebounced: jest.fn(),
    saveChatConditional: jest.fn(async () => {}),
    saveMetadata: jest.fn(async () => {}),
    saveSettings: (...args) => saveSettingsMock(...args),
    saveSettingsDebounced: (...args) => saveSettingsDebouncedMock(...args),
    select_selected_character: jest.fn(),
    setUserName: jest.fn(),
    substituteParams: (s) => s,
    this_chid: 0,
    user_avatar: 'avatar1.png',
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    UNSET_VALUE: Symbol('UNSET_VALUE'),
    extension_settings: extensionSettings,
    getContext: () => mockLukerContext,
    registerExtensionApi: () => {},
    renderExtensionTemplateAsync: async () => '',
    saveMetadataDebounced: jest.fn(),
    writeExtensionField: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
    getContext: () => mockLukerContext,
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    addLocaleData: jest.fn(),
    getCurrentLocale: () => 'en-US',
    t: (strings, ...vals) => (Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings ?? '')),
    translate: (s) => String(s ?? ''),
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: -1, CUSTOM1: 100 },
    POPUP_TYPE: { TEXT: 0, INPUT: 1, CONFIRM: 2, DISPLAY: 3 },
    Popup: class {
        static show = { confirm: jest.fn(async () => 1), input: jest.fn(async () => '') };
        show() { return Promise.resolve(); }
    },
    callGenericPopup: jest.fn(async () => 1),
}));

jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    loadMovingUIState: jest.fn(),
    performFuzzySearch: () => [],
    power_user: mockPowerUser,
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    PAGINATION_TEMPLATE: '',
    addLongPressEvent: jest.fn(),
    areLookupNamesEqual: (a, b) => a === b,
    cancelDebounce: jest.fn(),
    checkOverwriteExistingData: jest.fn(),
    clearInfoBlock: jest.fn(),
    convertValueType: (v) => v,
    debounce: (fn) => Object.assign((...a) => fn(...a), { cancel: () => {} }),
    debounceAsync: (fn) => (...a) => fn(...a),
    delay: async () => {},
    download: jest.fn(),
    dynamicSelect2DataViaAjax: jest.fn(),
    ensureImageFormatSupported: async (f) => f,
    equalsIgnoreCaseAndAccents: (a, b) => a === b,
    escapeHtml: (s) => String(s ?? ''),
    extractDataFromPng: jest.fn(),
    findCanonicalIndexInList: (list, name) => list.indexOf(name),
    findCanonicalNameInList: (list, name) => (list.includes(name) ? name : ''),
    findChar: jest.fn(),
    flashHighlight: jest.fn(),
    getBase64Async: async () => '',
    getCharIndex: () => 0,
    getCharaFilename: jest.fn(),
    getFileBuffer: jest.fn(),
    getFileText: async () => '',
    getSanitizedFilename: (s) => s,
    getSelect2OptionId: jest.fn(),
    getSortableDelay: () => 0,
    getStringHash: () => 0,
    getUniqueName: (x) => x,
    highlightRegex: jest.fn(),
    initScrollHeight: jest.fn(),
    isFalseBoolean: (v) => v === false || v === 'false',
    isTrueBoolean: (v) => v === true || v === 'true',
    localizePagination: jest.fn(),
    logSlashCommandWarn: jest.fn(),
    navigation_option: {},
    normalizeArray: (x) => x,
    onlyUnique: (v, i, arr) => arr.indexOf(v) === i,
    paginationDropdownChangeHandler: jest.fn(),
    parseJsonFile: jest.fn(),
    parseStringArray: () => [],
    renderPaginationDropdown: () => '',
    resetScrollHeight: jest.fn(),
    resolveAvatarData: async () => null,
    findPersona: () => null,
    select2ChoiceClickSubscribe: jest.fn(),
    select2ModifyOptions: jest.fn(),
    setInfoBlock: jest.fn(),
    setValueByPath: jest.fn(),
    showFontAwesomePicker: jest.fn(),
    sortIgnoreCaseAndAccents: (a, b) => String(a).localeCompare(String(b)),
    stringToRange: () => null,
    uuidv4: () => 'uuid',
    waitUntilCondition: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/constants.js', () => ({
    GENERATION_TYPE_TRIGGERS: {},
    debounce_timeout: { quick: 10, relaxed: 10 },
}));
jest.unstable_mockModule('../../public/scripts/filters.js', () => ({
    FILTER_TYPES: { PERSONA_SEARCH: 'persona_search' },
    FilterHelper: class {
        applyFilters(items) { return items; }
        setFilterData() {}
    },
    WORLD_INFO_SEARCH_MODES: { FUZZY: 'fuzzy' },
    keywordSearchWorldInfo: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    getTokenCountAsync: jest.fn(async () => 0),
    getTokenCountFramingOverheadAsync: jest.fn(async () => 0),
}));
jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    groups: [],
    selected_group: null,
}));
jest.unstable_mockModule('../../public/scripts/authors-note.js', () => ({
    NOTE_MODULE_NAME: 'note',
    metadata_keys: {},
    shouldWIAddPrompt: () => false,
}));
jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    dragElement: jest.fn(),
    getParsedUA: () => ({ browser: {}, os: {}, platform: {} }),
    isMobile: () => false,
}));
jest.unstable_mockModule('../../public/scripts/tags.js', () => ({
    getTagKeyForEntity: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s) => s,
    regex_placement: {},
}));
jest.unstable_mockModule('../../public/scripts/templates.js', () => ({
    renderTemplateAsync: jest.fn(async () => ''),
}));
jest.unstable_mockModule('../../public/scripts/named-resource-read.js', () => ({
    loadNamedDocumentCollection: jest.fn(async () => []),
    readWorldInfoDocument: jest.fn(async (name) => (currentWorldBooks.has(name) ? structuredClone(currentWorldBooks.get(name)) : null)),
}));
jest.unstable_mockModule('../../public/scripts/resource-read.js', () => ({
    invalidateResourceReads: jest.fn(),
    invalidateResourceReadsByPrefix: jest.fn(),
    loadResourceBootstrap: jest.fn(async () => ({ account: 'test' })),
    readResourceJson: jest.fn(),
    readResourceText: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/select2-actionable-single.js', () => ({
    initActionableSingleSelect: jest.fn(),
    refreshOpenDropdown: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/select2-multiselect.js', () => ({
    buildBulkDeleteConfirmBody: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/zip-export.js', () => ({
    downloadTextFilesAsZip: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/undo-toast.js', () => ({
    showUndoToast: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/slash-commands.js', () => ({
    executeSlashCommandsOnChatInput: jest.fn(async () => ''),
    executeSlashCommandsWithOptions: jest.fn(async () => ''),
    setSlashCommandAutoComplete: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: class {
        static addCommandObject = jest.fn();
        parse() { return { execute: async () => ({ pipe: '' }) }; }
    },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: () => ({}) },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number' },
    SlashCommandArgument: class {
        static fromProps = () => ({});
    },
    SlashCommandNamedArgument: class {
        static fromProps = () => ({});
    },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumMatchProviders: {},
    commonEnumProviders: {
        boolean: () => () => [],
        characters: () => [],
        worlds: () => [],
    },
    enumIcons: {
        getDataTypeIcon: () => '',
        getRoleIcon: () => '',
        getWiStatusIcon: () => '',
    },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandClosure.js', () => ({
    SlashCommandClosure: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandReturnHelper.js', () => ({
    slashCommandReturnHelper: { makeBool: (v) => v },
}));
jest.unstable_mockModule('../../public/scripts/request-compression.js', () => ({
    compressRequest: async (r) => r,
}));
jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: class {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/embed-rerank.js', () => ({
    getEmbeddingProfileById: () => null,
    getRerankProfileById: () => null,
    renderProfileSelect: () => '',
    upsertEmbeddingProfile: () => {},
    upsertRerankProfile: () => {},
}));

// Orchestrator non-settings UI/runtime stubs (mirrors tests/orchestrator/ensure-settings-migration.test.js)
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/agent-resolution.js', () => ({
    buildAgentApiRoutingPromptData: () => ({}),
    buildAgentPromptPresetRoutingPromptData: () => ({}),
    getPresetApiPresetName: () => '',
    getPresetPromptPresetName: () => '',
    renderConnectionProfileOptions: () => '',
    resolveAgentToolFlags: (override) => override || null,
    resolveOrchestrationRuntimeWorldInfo: () => null,
    sanitizeConnectionProfileName: (v) => String(v || ''),
    sanitizePromptPresetName: (v) => String(v || ''),
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/ui-templates.js', () => ({
    buildOrchestrationEditorPopupPanelHtml: () => '',
    buildOrchestratorSettingsHtml: () => '',
    injectWorkspaceIntoTabHost: () => {},
    refreshPresetSelectorBars: () => {},
    renderInheritOrOverridePanel: () => '',
    renderSkillChipsPlaceholder: () => '',
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/styles.js', () => ({
    ensureStyles: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/abort-utils.js', () => ({
    isAbortError: () => false,
    isAbortSignalLike: () => false,
    linkAbortSignals: () => null,
    throwIfAborted: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/tool-calling.js', () => ({
    makeRuntimeToolCallId: () => 'id',
    serializeToolResultContent: (v) => String(v ?? ''),
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/template-vars.js', () => ({
    normalizeTemplateForAiPrompt: (v) => v,
    normalizeTemplateForRuntime: (v) => v,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/output-formatting.js', () => ({
    toReadableYamlText: (v) => String(v ?? ''),
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/pure-preset-body.js', () => ({
    DIRECTOR_PURE_PRESET_BODY: {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/snapshot-cache.js', () => ({
    canReuseLatestOrchestrationSnapshot: () => false,
    clearCacheForChatChange: () => {},
    getActiveSnapshot: () => null,
    getChatKey: () => '',
    getCurrentAvatar: () => '',
    getLatestOrchestrationEntry: () => null,
    getLoadedOrchestrationHistoryAnchors: () => [],
    loadOrchestratorChatState: async () => {},
    persistEditedSnapshotToFloorState: async () => {},
    refreshActiveSnapshotFromCache: () => {},
    refreshOrchestratorStateAfterStructuralEvent: () => {},
    setActiveSnapshot: () => {},
    storeCompletedOrchestrationSnapshot: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/agenda-profile.js', () => ({
    buildAgendaProfileForRuntime: (v) => v,
    cloneAgendaWorkingProfileFromEditor: (v) => v,
    ensureAgendaEditorIntegrity: (v) => v,
    sanitizeAgendaWorkingProfile: (v) => v,
    setAgendaEditorFinalAgent: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/agenda-runtime.js', () => ({
    runAgendaOrchestration: async () => ({}),
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/spec-runtime.js', () => ({
    runSpecOrchestration: async () => ({}),
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/loop-runtime.js', () => ({
    runLoopOrchestration: async () => ({}),
    attachNotesFloorState: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/director-runtime.js', () => ({
    handleDirectorDispatch: async () => null,
    runMainAgentLoop: async () => null,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/director-default-prompt.js', () => ({
    buildDirectorDefaultSystemPrompt: () => '',
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/director-content-payload.js', () => ({
    createContentPayloadCache: () => ({ capture: () => {}, get: () => null, clear: () => {} }),
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/loop-tools.js', () => ({
    executeLoopTool: async () => null,
    beginSimulation: () => {},
    endSimulation: () => {},
    isBuiltinToolName: () => false,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/register-custom-tool.js', () => ({
    registerOrchestrationTool: () => {},
    unregisterOrchestrationTool: () => {},
    listExtensionTools: () => [],
    bridgeSillyTavernTool: () => {},
    unbridgeSillyTavernTool: () => {},
    listAvailableSillyTavernTools: () => [],
    rehydrateBridgedSillyTavernTools: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/skill-orchestration-tools.js', () => ({
    registerSkillOrchestrationTools: () => {},
}));
jest.unstable_mockModule('../../public/scripts/iteration-library/tools/skill-iter-studio.js', () => ({
    SKILL_ITER_STUDIO_TOOL_DEFS: [],
    isSkillIterStudioTool: () => false,
    runSkillIterStudioTool: async () => null,
    commitApprovedSkillProposal: async () => null,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/custom-tool-editor.js', () => ({
    openCustomToolEditor: async () => null,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/bridge-st-tool-picker.js', () => ({
    openBridgeStToolPicker: async () => null,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/studio-prompt-augment.js', () => ({
    augmentStudioPromptWithCustomTools: (v) => v,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/character-import-tools-review.js', () => ({
    reviewIncomingCustomTools: async () => null,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/notes-panel.js', () => ({
    mountNotesPanel: () => {},
}));
jest.unstable_mockModule('../../public/scripts/skills/skill-manager-panel.js', () => ({
    openSkillManagerPanel: async () => null,
}));
jest.unstable_mockModule('../../public/scripts/skills/skill-chips.js', () => ({
    mountSkillChips: () => {},
}));
jest.unstable_mockModule('../../public/scripts/skills/embed-lifecycle.js', () => ({}));
jest.unstable_mockModule('../../public/scripts/skills/embed-export-hook.js', () => ({
    maybeAttachSkillsToOrchPresetExport: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/editor-state.js', () => ({
    copyAgendaAgentsIntoSpecEditor: () => {},
    createNewStage: () => ({}),
    ensureDirectorEditorIntegrity: (v) => v,
    ensureEditorIntegrity: (v) => v,
    ensureLoopEditorIntegrity: (v) => v,
    ensureLorebookFilterOnEditor: (v) => v,
    initializeUiState: () => {},
    loadCharacterAgendaEditorState: () => ({}),
    loadCharacterDirectorEditorState: () => ({}),
    loadCharacterEditorState: () => ({}),
    loadCharacterLoopEditorState: () => ({}),
    pickDefaultPreset: () => '',
    refreshUiStateFromHost: () => {},
    reloadPresetDraft: () => {},
    setDisplayedScopeForMode: () => {},
    setEditorNodePreset: () => {},
    syncCharacterEditorWithActiveAvatar: () => {},
    uiState: {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/editor-display.js', () => ({
    getAgendaEditorByScope: () => ({}),
    getAgendaScopeFromElement: () => 'global',
    getCopyScopeFromElement: () => 'global',
    getDisplayedScope: () => 'global',
    getDisplayedScopeForMode: () => 'global',
    getDisplayedScopeLabel: () => '',
    getEditorByScope: () => ({}),
    getExplicitScopeFromElement: () => 'global',
    getIterationDefaultScope: () => 'global',
    getLoopEditorByScope: () => ({}),
    getPopupEditingLabel: () => '',
    getProfileTitleForScope: () => '',
    getScopeFromElementOrMode: () => 'global',
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/editor-persist.js', () => ({
    createPortableAgendaProfileFromEditor: () => ({}),
    createPortableDirectorProfileFromEditor: () => ({}),
    createPortableLoopProfileFromEditor: () => ({}),
    createPortableProfileFromEditor: () => ({}),
    persistCharacterAgendaEditor: async () => {},
    persistCharacterDirectorEditor: async () => {},
    persistCharacterEditor: async () => {},
    persistCharacterLoopEditor: async () => {},
    persistCustomToolsKeepingDrafts: async () => {},
    persistGlobalAgendaEditorFrom: async () => {},
    persistGlobalDirectorEditorFrom: async () => {},
    persistGlobalEditorFrom: async () => {},
    persistGlobalLoopEditorFrom: async () => {},
    persistGlobalPresetWrite: async () => {},
    persistOrchestratorCharacterExtension: async () => {},
    persistRuntimeLimitsKeepingDrafts: async () => {},
    setCharacterActivePresetForSavedMode: async () => ({ ok: false, mode: '', reason: 'no_saved_mode' }),
    setCharacterAgendaOverrideEnabled: async () => {},
    setCharacterDirectorOverrideEnabled: async () => {},
    setCharacterLoopOverrideEnabled: async () => {},
    setCharacterSpecOverrideEnabled: async () => {},
}));
jest.unstable_mockModule('../../public/scripts/iteration-library/simulation-review/index.js', () => ({
    openSimulationReview: async () => null,
}));
jest.unstable_mockModule('../../public/scripts/iteration-library/simulation-review/i18n/index.js', () => ({
    ensureSimulationReviewLocaleData: () => {},
}));
jest.unstable_mockModule('../../public/scripts/iteration-library/simulation-review/dry-run-capture.js', () => ({
    captureDryRunPayload: () => null,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/simulation-payload-adapter.js', () => ({
    exportSpecPayload: () => null,
    exportAgendaPayload: () => null,
    exportLoopPayload: () => null,
    exportDirectorPayload: () => null,
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/lens/index.js', () => ({
    initOrchestraLens: async () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/settings-def.js', () => ({
    mountOrchestratorSettings: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/memory-graph/lens/index.js', () => ({
    initMemoryLens: async () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/memory-graph/settings-def.js', () => ({
    mountMemorySettings: () => {},
}));

const origFetch = globalThis.fetch;
let worldInfoMod;
let accountStorageMod;
let personasMod;
let SettingsUi;
let QuickReplySettings;
let QuickReplySet;
let QuickReplyConfig;
let hookOrderMod;
let hookOrderBootFn;
let memoryGraphMod;
let memoryGraphBootFn;
let orchestratorMod;
let orchestratorBootFn;
let searchToolsMod;

async function flushMicrotasksAndTurn() {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeAll(async () => {
    document.body.innerHTML = '<select id="world_info"></select><select id="world_editor_select"></select>';
    worldInfoMod = await import('../../public/scripts/world-info.js');
    accountStorageMod = await import('../../public/scripts/util/AccountStorage.js');
    accountStorageMod.accountStorage.init({ __migrated: 'true' });
    personasMod = await import('../../public/scripts/personas.js');
    ({ SettingsUi } = await import('../../public/scripts/extensions/quick-reply/src/ui/SettingsUi.js'));
    ({ QuickReplySettings } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplySettings.js'));
    ({ QuickReplySet } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplySet.js'));
    ({ QuickReplyConfig } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplyConfig.js'));

    const beforeHookOrder = readyCallbacks.length;
    hookOrderMod = await import('../../public/scripts/extensions/hook-order/index.js');
    hookOrderBootFn = readyCallbacks[beforeHookOrder];

    const beforeMg = readyCallbacks.length;
    memoryGraphMod = await import('../../public/scripts/extensions/memory-graph/main.js');
    memoryGraphBootFn = readyCallbacks[beforeMg];

    const beforeOrch = readyCallbacks.length;
    orchestratorMod = await import('../../public/scripts/extensions/orchestrator/main.js');
    orchestratorBootFn = readyCallbacks[beforeOrch];

    searchToolsMod = await import('../../public/scripts/extensions/search-tools/main.js');
});

beforeEach(() => {
    saveSettingsDebouncedMock.mockClear();
    saveSettingsMock.mockClear();
    currentWorldBooks = new Map();
    currentWorldInfoNames = [];
    currentSetGlobalSelection = jest.fn(async () => false);
    for (const key of Object.keys(extensionSettings)) {
        delete extensionSettings[key];
    }
});

afterEach(() => {
    globalThis.fetch = origFetch;
    if (QuickReplySet) {
        QuickReplySet.list = [];
    }
    document.body.innerHTML = '';
});

afterAll(() => {
    globalThis.fetch = origFetch;
});

describe('1. world-info MutationObserver takeRecords() suppression', () => {
    test('withSuppressedLegacySelectSync drains MutationObserver records in finally across nested calls and throws', async () => {
        document.body.innerHTML = `
            <select id="world_info" multiple></select>
            <select id="world_editor_select"></select>
            <div id="world_info_manager_list"></div>
        `;
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/worldinfo/list') {
                return {
                    ok: true,
                    json: async () => [
                        { file_id: 'BookA', extensions: {} },
                        { file_id: 'BookB', extensions: {} },
                        { file_id: 'BookC', extensions: {} },
                        { file_id: 'ExternalBook', extensions: {} },
                    ],
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });
        await worldInfoMod.updateWorldInfoList();
        worldInfoMod.initWorldInfo();
        const select = document.getElementById('world_info');
        saveSettingsDebouncedMock.mockClear();

        expect(typeof worldInfoMod.withSuppressedLegacySelectSync).toBe('function');

        worldInfoMod.withSuppressedLegacySelectSync(() => {
            select.appendChild(new Option('BookA', '0', true, true));
            worldInfoMod.withSuppressedLegacySelectSync(() => {
                select.appendChild(new Option('BookB', '1', false, false));
            });
            select.options[0].selected = false;
        });

        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();

        // When an inner call throws, finally still drains queued records and resets depth.
        expect(() => {
            worldInfoMod.withSuppressedLegacySelectSync(() => {
                select.appendChild(new Option('BookC', '2', true, true));
                throw new Error('boom');
            });
        }).toThrow('boom');

        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();

        // Real external mutation outside suppression still triggers syncFromLegacySelect -> saveSettingsDebounced.
        select.appendChild(new Option('ExternalBook', '3', true, true));
        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).toHaveBeenCalledTimes(1);

        // Internal updateWorldInfoList() mutates #world_info inside withSuppressedLegacySelectSync -> 0 extra saves.
        saveSettingsDebouncedMock.mockClear();
        await worldInfoMod.updateWorldInfoList();
        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();

        // Internal syncGlobalWorldInfoSelectionUi via setGlobalWorldInfoSelection -> 0 extra saves from observer.
        saveSettingsDebouncedMock.mockClear();
        await worldInfoMod.setGlobalWorldInfoSelection('BookA', true, { save: false, refreshList: false });
        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();

        // onWorldInfoChange saves once directly and suppresses any trailing observer re-sync.
        saveSettingsDebouncedMock.mockClear();
        worldInfoMod.onWorldInfoChange('__notSlashCommand__', '');
        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).toHaveBeenCalledTimes(1);
    });
});

describe('2. quick-reply SettingsUi color picker synchronous change guard', () => {
    test('does not save on mount or onQrSetChange, saves once with transparent on clear, and saves once on genuine change', async () => {
        const settingsHtml = fs.readFileSync(
            path.resolve(REPO_ROOT, 'public/scripts/extensions/quick-reply/html/settings.html'),
            'utf8',
        );
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url).includes('/scripts/extensions/quick-reply/html/settings.html')) {
                return { ok: true, text: async () => settingsHtml };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const setA = new QuickReplySet();
        setA.name = 'SetA';
        setA.color = 'rgb(10, 20, 30)';
        setA.save = jest.fn();

        const setB = new QuickReplySet();
        setB.name = 'SetB';
        setB.color = 'rgb(40, 50, 60)';
        setB.save = jest.fn();

        QuickReplySet.list = [setA, setB];

        const qrSettings = QuickReplySettings.from({
            isEnabled: true,
            isCombined: false,
            config: QuickReplyConfig.from({ setList: [] }),
        });

        const ui = new SettingsUi(qrSettings);
        const dom = await ui.render();
        document.body.append(dom);

        expect(setA.save).not.toHaveBeenCalled();
        expect(setB.save).not.toHaveBeenCalled();

        const setSelect = dom.querySelector('#qr--set');
        setSelect.value = 'SetB';
        setSelect.dispatchEvent(new Event('change'));
        expect(setB.save).not.toHaveBeenCalled();

        dom.querySelector('#qr--colorClear').click();
        expect(setB.color).toBe('transparent');
        expect(setB.save).toHaveBeenCalledTimes(1);

        const picker = dom.querySelector('#qr--color');
        picker.dispatchEvent(new CustomEvent('change', { detail: { rgb: 'rgb(12, 34, 56)' } }));
        expect(setB.color).toBe('rgb(12, 34, 56)');
        expect(setB.save).toHaveBeenCalledTimes(2);

        // Repeat with the identical color does not trigger redundant save.
        picker.dispatchEvent(new CustomEvent('change', { detail: { rgb: 'rgb(12, 34, 56)' } }));
        expect(setB.save).toHaveBeenCalledTimes(2);

        // rerender() on already-mounted dom preserves user color updates without spurious mount save.
        ui.rerender();
        expect(setA.save).not.toHaveBeenCalled();
        expect(setB.save).toHaveBeenCalledTimes(2);
        const rerenderedPicker = dom.querySelector('#qr--color');
        rerenderedPicker.dispatchEvent(new CustomEvent('change', { detail: { rgb: 'rgb(77, 88, 99)' } }));
        expect(setA.color).toBe('rgb(77, 88, 99)');
        expect(setA.save).toHaveBeenCalledTimes(1);
    });

    test('mounting with default transparent color does not save on connectedCallback', async () => {
        const settingsHtml = fs.readFileSync(
            path.resolve(REPO_ROOT, 'public/scripts/extensions/quick-reply/html/settings.html'),
            'utf8',
        );
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url).includes('/scripts/extensions/quick-reply/html/settings.html')) {
                return { ok: true, text: async () => settingsHtml };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const defaultSet = new QuickReplySet();
        defaultSet.name = 'DefaultSet';
        defaultSet.color = 'transparent';
        defaultSet.save = jest.fn();
        QuickReplySet.list = [defaultSet];

        const qrSettings = QuickReplySettings.from({
            isEnabled: true,
            isCombined: false,
            config: QuickReplyConfig.from({ setList: [] }),
        });

        const ui = new SettingsUi(qrSettings);
        const dom = await ui.render();
        document.body.append(dom);
        expect(defaultSet.save).not.toHaveBeenCalled();
    });
});

describe('3. personas.js user avatars cache and in-flight coalescing', () => {
    test('retains primed snapshot across calls, coalesces concurrent fetches, and invalidates on explicit call / force / mutation', async () => {
        let serverAvatars = ['a.png', 'b.png'];
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/avatars/get') {
                return { ok: true, json: async () => [...serverAvatars] };
            }
            if (url === '/api/avatars/copy') {
                serverAvatars = ['a.png', 'b.png', 'copied.png'];
                return { ok: true, json: async () => ({ ok: true, fileName: 'copied.png' }) };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });
        globalThis.fetch = fetchMock;

        personasMod.primeUserAvatarsSnapshot(['primed1.png', 'primed2.png']);
        const first = await personasMod.getUserAvatars(false);
        first.push('mutated-by-caller.png');
        const second = await personasMod.getUserAvatars(false);
        const third = await personasMod.getUserAvatars(false);

        expect(first.slice(0, 2)).toEqual(['primed1.png', 'primed2.png']);
        expect(second).toEqual(['primed1.png', 'primed2.png']);
        expect(third).toEqual(['primed1.png', 'primed2.png']);
        expect(fetchMock).not.toHaveBeenCalled();

        expect(typeof personasMod.invalidateUserAvatarsCache).toBe('function');
        personasMod.invalidateUserAvatarsCache();

        let releaseBarrier;
        const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/avatars/get') {
                await barrier;
                return { ok: true, json: async () => [...serverAvatars] };
            }
            if (url === '/api/avatars/copy') {
                serverAvatars = ['a.png', 'b.png', 'copied.png'];
                return { ok: true, json: async () => ({ ok: true, fileName: 'copied.png' }) };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const concurrentP = Promise.all([
            personasMod.fetchUserAvatarsPayload(),
            personasMod.fetchUserAvatarsPayload(),
            personasMod.getUserAvatars(false),
        ]);
        releaseBarrier();
        const [r1, r2, r3] = await concurrentP;
        expect(r1).toEqual(['a.png', 'b.png']);
        expect(r2).toEqual(['a.png', 'b.png']);
        expect(r3).toEqual(['a.png', 'b.png']);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);

        // Cached after completion
        await personasMod.getUserAvatars(false);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);

        // force: true bypasses cache
        serverAvatars = ['a.png', 'b.png', 'forced.png'];
        const forced = await personasMod.fetchUserAvatarsPayload({ force: true });
        expect(forced).toEqual(['a.png', 'b.png', 'forced.png']);
        expect(globalThis.fetch).toHaveBeenCalledTimes(2);

        // Mutation via copyServerAvatar invalidates cache
        const copied = await personasMod.ensureGlobalPersonaAvatarExists('copied.png', new Set());
        expect(copied).toBe(true);
        const afterCopy = await personasMod.getUserAvatars(false);
        expect(afterCopy).toEqual(['a.png', 'b.png', 'copied.png']);

        // primeUserAvatarsSnapshot(null) clears cache
        personasMod.primeUserAvatarsSnapshot(null);
        await personasMod.getUserAvatars(false);
        expect(globalThis.fetch.mock.calls.filter(([u]) => u === '/api/avatars/get').length).toBeGreaterThanOrEqual(4);

        // Failed force refresh preserves existing cached avatars instead of wiping with null
        personasMod.primeUserAvatarsSnapshot(['keep-me.png']);
        globalThis.fetch = jest.fn(async () => ({ ok: false, status: 500 }));
        const failedForce = await personasMod.fetchUserAvatarsPayload({ force: true });
        expect(failedForce).toBeNull();
        expect(await personasMod.getUserAvatars(false)).toEqual(['keep-me.png']);

        // Rejected fetch clears inFlightUserAvatarsPromise so subsequent call recovers
        personasMod.invalidateUserAvatarsCache();
        globalThis.fetch = jest.fn(async () => { throw new Error('network down'); });
        await expect(personasMod.fetchUserAvatarsPayload()).rejects.toThrow('network down');
        globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ['recovered.png'] }));
        expect(await personasMod.getUserAvatars(false)).toEqual(['recovered.png']);
    });
});

describe('4. hook-order, memory-graph, and orchestrator conditional boot saveSettingsDebounced', () => {
    test('hook-order ensureSettings and migrateAutoDiscoveredOrders return boolean and boot saves only when mutated', () => {
        expect(typeof hookOrderMod.ensureSettings).toBe('function');
        expect(typeof hookOrderMod.migrateAutoDiscoveredOrders).toBe('function');

        // Fresh boot
        delete extensionSettings.hook_order;
        saveSettingsDebouncedMock.mockClear();
        hookOrderBootFn();
        expect(saveSettingsDebouncedMock).toHaveBeenCalledTimes(1);

        // Second boot on already-initialized settings
        saveSettingsDebouncedMock.mockClear();
        expect(hookOrderMod.ensureSettings()).toBe(false);
        expect(hookOrderMod.migrateAutoDiscoveredOrders()).toBe(false);
        hookOrderBootFn();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();
    });

    test('memory-graph ensureSettings returns boolean without inner save and boot saves once only when changed', async () => {
        expect(typeof memoryGraphMod.ensureSettings).toBe('function');

        extensionSettings.memory_graph = {};
        saveSettingsDebouncedMock.mockClear();
        expect(memoryGraphMod.ensureSettings()).toBe(true);
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();
        expect(memoryGraphMod.ensureSettings()).toBe(false);

        // Boot from fresh settings -> 1 save
        extensionSettings.memory_graph = {};
        saveSettingsDebouncedMock.mockClear();
        await memoryGraphBootFn();
        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).toHaveBeenCalledTimes(1);

        // Boot on already-initialized settings -> 0 saves
        saveSettingsDebouncedMock.mockClear();
        await memoryGraphBootFn();
        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();
    });

    test('orchestrator ensureSettings returns boolean without inner save and boot saves once only when changed', async () => {
        extensionSettings.orchestrator = {};
        saveSettingsDebouncedMock.mockClear();
        expect(orchestratorMod.ensureSettings()).toBe(true);
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();
        expect(orchestratorMod.ensureSettings()).toBe(false);

        // Boot from fresh settings -> 1 save
        extensionSettings.orchestrator = {};
        saveSettingsDebouncedMock.mockClear();
        orchestratorBootFn();
        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).toHaveBeenCalledTimes(1);

        // Boot on already-initialized settings -> 0 saves
        saveSettingsDebouncedMock.mockClear();
        orchestratorBootFn();
        await flushMicrotasksAndTurn();
        expect(saveSettingsDebouncedMock).not.toHaveBeenCalled();
    });
});

describe('5. search-tools & memory-graph refreshList: false when lorebook exists or extension disabled', () => {
    test('search-tools passes refreshList: false when disabled or when __SEARCH_TOOLS__ exists in world_names, and true only when newly created or missing', async () => {
        expect(typeof searchToolsMod.syncSharedLorebookForCurrentChat).toBe('function');

        // Disabled -> refreshList: false
        extensionSettings.search_tools = { enabled: false, preRequestEnabled: false };
        currentWorldInfoNames = [];
        currentSetGlobalSelection.mockClear();
        await searchToolsMod.syncSharedLorebookForCurrentChat(mockLukerContext);
        expect(currentSetGlobalSelection).toHaveBeenCalledWith('__SEARCH_TOOLS__', false, expect.objectContaining({ refreshList: false }));

        // Enabled + already exists + listed in world_names -> refreshList: false
        extensionSettings.search_tools = { enabled: true, preRequestEnabled: false };
        currentWorldBooks.set('__SEARCH_TOOLS__', { entries: {} });
        currentWorldInfoNames = ['__SEARCH_TOOLS__'];
        currentSetGlobalSelection.mockClear();
        await searchToolsMod.syncSharedLorebookForCurrentChat(mockLukerContext);
        expect(currentSetGlobalSelection).toHaveBeenCalledWith('__SEARCH_TOOLS__', true, expect.objectContaining({ refreshList: false }));

        // Enabled + already exists on disk but missing from world_names -> refreshList: true
        currentWorldInfoNames = ['OtherBook'];
        currentSetGlobalSelection.mockClear();
        await searchToolsMod.syncSharedLorebookForCurrentChat(mockLukerContext);
        expect(currentSetGlobalSelection).toHaveBeenCalledWith('__SEARCH_TOOLS__', true, expect.objectContaining({ refreshList: true }));

        // Enabled + newly created -> refreshList: true
        currentWorldBooks.delete('__SEARCH_TOOLS__');
        currentWorldInfoNames = [];
        currentSetGlobalSelection.mockClear();
        await searchToolsMod.syncSharedLorebookForCurrentChat(mockLukerContext);
        expect(currentSetGlobalSelection).toHaveBeenCalledWith('__SEARCH_TOOLS__', true, expect.objectContaining({ refreshList: true }));
    });

    test('memory-graph passes refreshList: false when disabled or when __MEMORY_GRAPH__ exists in world_names, and true only when newly created or missing', async () => {
        expect(typeof memoryGraphMod.syncMemoryLorebookActivation).toBe('function');

        // Disabled -> refreshList: false
        currentWorldInfoNames = [];
        currentSetGlobalSelection.mockClear();
        await memoryGraphMod.syncMemoryLorebookActivation(mockLukerContext, { enabled: false });
        expect(currentSetGlobalSelection).toHaveBeenCalledWith('__MEMORY_GRAPH__', false, expect.objectContaining({ refreshList: false }));

        // Enabled + already exists + listed in world_names -> refreshList: false
        currentWorldBooks.set('__MEMORY_GRAPH__', { entries: {} });
        currentWorldInfoNames = ['__MEMORY_GRAPH__'];
        currentSetGlobalSelection.mockClear();
        await memoryGraphMod.syncMemoryLorebookActivation(mockLukerContext, { enabled: true });
        expect(currentSetGlobalSelection).toHaveBeenCalledWith('__MEMORY_GRAPH__', true, expect.objectContaining({ refreshList: false }));

        // Enabled + exists on disk but missing from world_names -> refreshList: true
        currentWorldInfoNames = ['OtherBook'];
        currentSetGlobalSelection.mockClear();
        await memoryGraphMod.syncMemoryLorebookActivation(mockLukerContext, { enabled: true });
        expect(currentSetGlobalSelection).toHaveBeenCalledWith('__MEMORY_GRAPH__', true, expect.objectContaining({ refreshList: true }));

        // Enabled + newly created -> refreshList: true
        currentWorldBooks.delete('__MEMORY_GRAPH__');
        currentWorldInfoNames = [];
        currentSetGlobalSelection.mockClear();
        await memoryGraphMod.syncMemoryLorebookActivation(mockLukerContext, { enabled: true });
        expect(currentSetGlobalSelection).toHaveBeenCalledWith('__MEMORY_GRAPH__', true, expect.objectContaining({ refreshList: true }));
    });
});

describe('6. setWorldInfoSettings world_info_items hydration', () => {
    test('hydrates manager metadata from data.world_info_items without firing POST /api/worldinfo/list, and falls back to POST when absent', async () => {
        const origStructuredClone = globalThis.structuredClone;
        // Node's global structuredClone returns root-realm objects, whereas jsdom's
        // Object.prototype check in world-info.js expects same-realm plain objects.
        globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
        document.body.innerHTML = `
            <select id="world_info" multiple></select>
            <select id="world_editor_select"></select>
            <div id="world_info_manager">
                <div id="world_info_manager_active_panel"></div>
                <div id="world_info_manager_active_list"></div>
                <div id="world_info_manager_list"></div>
                <div id="world_info_manager_drawer_summary"></div>
            </div>
        `;
        const fetchMock = jest.fn(async (url, init) => {
            if (url === '/api/worldinfo/list' && init?.method === 'POST') {
                return {
                    ok: true,
                    json: async () => [
                        { file_id: 'LegacyBook', name: 'LegacyBook', extensions: { luker: { tags: ['from-post'] } } },
                    ],
                };
            }
            throw new Error(`Unexpected fetch: ${init?.method || 'GET'} ${url}`);
        });
        globalThis.fetch = fetchMock;

        try {
            worldInfoMod.setWorldInfoSettings(
                { world_info_settings: { world_info_depth: 4 } },
                {
                    world_names: ['AlphaBook'],
                    world_info_items: [
                        { file_id: 'AlphaBook', name: 'Alpha Display', extensions: { luker: { tags: ['hydrated-tag'] } } },
                    ],
                },
            );
            await flushMicrotasksAndTurn();

            expect(fetchMock).not.toHaveBeenCalled();
            expect(document.getElementById('world_info_manager_list').textContent).toContain('hydrated-tag');

            // Explicit empty array also skips POST /api/worldinfo/list and clears prior metadata.
            fetchMock.mockClear();
            worldInfoMod.setWorldInfoSettings(
                { world_info_settings: { world_info_depth: 4 } },
                {
                    world_names: ['AlphaBook'],
                    world_info_items: [],
                },
            );
            await flushMicrotasksAndTurn();

            expect(fetchMock).not.toHaveBeenCalled();
            expect(document.getElementById('world_info_manager_list').textContent).not.toContain('hydrated-tag');

            // Absent world_info_items preserves POST /api/worldinfo/list refresh.
            fetchMock.mockClear();
            worldInfoMod.setWorldInfoSettings(
                { world_info_settings: { world_info_depth: 4 } },
                { world_names: ['LegacyBook'] },
            );
            await flushMicrotasksAndTurn();

            expect(fetchMock).toHaveBeenCalledWith('/api/worldinfo/list', expect.objectContaining({ method: 'POST' }));
            expect(document.getElementById('world_info_manager_list').textContent).toContain('from-post');
        } finally {
            globalThis.structuredClone = origStructuredClone;
        }
    });
});
