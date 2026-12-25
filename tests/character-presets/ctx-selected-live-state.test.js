/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// ctx-selected-live-state exercises st-context.js's origin-aware
// getSelected/getLive, plus client-only composite state.* key prefixing.
//
// Mock graph mirrors tests/character-presets/ctx-dispatch.test.js.
// DOM extras: #settings_preset_openai <select>, populated per-test.

import { jest } from '@jest/globals';

// jsdom (Node <17 semantics for this jest version) doesn't expose
// structuredClone on globalThis; st-context.js's safeClone falls back to
// its `{}` fallback and quietly drops the body. Polyfill via JSON clone
// which is sufficient for the preset-body shapes in these tests.
if (typeof globalThis.structuredClone !== 'function') {
    globalThis.structuredClone = (v) => JSON.parse(JSON.stringify(v));
}

const character = { avatar: 'Aqua.png', data: { extensions: {} } };
const charactersArray = [character];
let currentCharacterId = 0;

const mockPresetManager = {
    // Deliberately include a synthesized card-only entry in getPresetList() while
    // keeping getPresetListRaw() strictly global, proving st-context.js never
    // pollutes global preset refs from ghost synthesis.
    getPresetList: () => ({ preset_names: ['GlobalA', 'GlobalB', 'SynthesizedCardOnly'] }),
    getPresetListRaw: () => ({ preset_names: ['GlobalA', 'GlobalB'] }),
    getSelectedPresetName: () => 'GlobalA',
    getStoredPreset: (name) => ({ temperature: 0.5, __from: `global:${name}` }),
    getPresetSettings: (name) => ({ temperature: 0.5, __from: `live:${name}` }),
    getCompletionPresetByName: (name) => name === 'GlobalOnly' ? { temperature: 0.9 } : null,
    readPresetExtensionField: jest.fn(({ name, path, origin }) => ({ __read: `${origin?.kind || 'none'}:${name}:${path}` })),
    writePresetExtensionField: jest.fn(async () => {}),
    updateList: jest.fn(),
    resolvePresetName: (name) => name,
    getAllPresets: () => ['GlobalA', 'GlobalB'],
};
jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    getPresetManager: (apiId) => (apiId === 'openai' || apiId === undefined || apiId === '' ? mockPresetManager : null),
    presetManagerRegistry: { openai: mockPresetManager },
}));

// Under `@jest-environment jsdom`, fflate (transitively pulled by
// tests/util/lib-stub.js → public/lib.js) resolves its `browser` ESM entry,
// which Jest can't parse without a transform. Force it back to the CJS
// entry via a direct mock — st-context.js does not exercise fflate in the
// paths under test.
jest.unstable_mockModule('fflate', () => ({
    gzipSync: () => new Uint8Array(),
    gzip: () => new Uint8Array(),
    unzlibSync: () => new Uint8Array(),
    strFromU8: () => '',
    strToU8: () => new Uint8Array(),
    default: {},
}));

// script.js — same enumeration as ctx-dispatch.test.js; state.* fns are
// jest.fn(async) so we can inspect the target payload the ctx layer passes.
const getPresetState = jest.fn(async () => null);
const getPresetStateBatch = jest.fn(async () => ({}));
const patchPresetState = jest.fn(async () => ({}));
const updatePresetState = jest.fn(async () => ({}));
const deletePresetState = jest.fn(async () => ({}));
const deleteAllPresetState = jest.fn(async () => ({}));
const renamePresetStateTarget = jest.fn(async () => true);

import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((name) => [name, () => {}])),
    characters: charactersArray,
    get this_chid() { return currentCharacterId; },
    activateSendButtons: () => {},
    addOneMessage: () => {},
    appendMediaToMessage: () => {},
    callPopup: () => Promise.resolve(''),
    chat: [],
    chat_metadata: {},
    CONNECT_API_MAP: {},
    create_save: {},
    deactivateSendButtons: () => {},
    event_types: {},
    eventSource: { on: () => {}, off: () => {}, emit: () => {}, once: () => {}, emitAndWait: () => Promise.resolve() },
    extension_prompts: {},
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extractMessageFromData: () => '',
    Generate: () => Promise.resolve(),
    generateQuietPrompt: () => Promise.resolve(''),
    getCharacters: () => Promise.resolve(),
    getCurrentChatId: () => null,
    getRequestHeaders: () => ({}),
    getThumbnailUrl: () => '',
    main_api: 'openai',
    max_context: 4096,
    menu_type: '',
    messageFormatting: (s) => String(s ?? ''),
    name1: 'You',
    name2: 'Char',
    online_status: 'no_connection',
    openCharacterChat: () => Promise.resolve(),
    reloadCurrentChat: () => Promise.resolve(),
    renameChat: () => Promise.resolve(),
    saveChatConditional: () => Promise.resolve(),
    saveChatDebounced: () => {},
    saveMetadata: () => Promise.resolve(),
    saveReply: () => Promise.resolve(),
    saveSettingsDebounced: () => {},
    flushPendingSettingsSave: async () => {},
    reconcileServerSettingsDelta: () => {},
    selectCharacterById: () => Promise.resolve(),
    sendGenerationRequest: () => Promise.resolve(),
    sendStreamingRequest: () => Promise.resolve(),
    sendSystemMessage: () => {},
    setExtensionPrompt: () => {},
    stopGeneration: () => {},
    streamingProcessor: null,
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
    updateChatMetadata: () => {},
    updateMessageBlock: () => {},
    printMessages: () => {},
    clearChat: () => {},
    unshallowCharacter: () => Promise.resolve(),
    deleteLastMessage: () => Promise.resolve(),
    getCharacterCardFields: () => ({}),
    buildWorldInfoChatInput: () => ({}),
    buildWorldInfoGlobalScanData: () => ({}),
    simulateWorldInfoActivation: () => Promise.resolve({}),
    getActiveWorldInfoPromptFields: () => ({}),
    appendChatMessages: () => {},
    patchChatMessages: () => {},
    saveChatMetadata: () => Promise.resolve(),
    getChatState: () => null,
    getChatStateBatch: () => ({}),
    patchChatState: () => Promise.resolve(),
    updateChatState: () => Promise.resolve(),
    setVariable: () => {},
    getPresetState,
    listPresetDocuments: () => Promise.resolve([]),
    readPresetDocument: () => Promise.resolve(null),
    getPresetStateBatch,
    patchPresetState,
    updatePresetState,
    deleteChatState: () => Promise.resolve(),
    deletePresetState,
    deleteAllPresetState,
    renamePresetStateTarget,
    swipe_right: () => {},
    swipe_left: () => {},
    generateRaw: () => Promise.resolve(''),
    generateRawData: () => Promise.resolve({}),
    showSwipeButtons: () => {},
    hideSwipeButtons: () => {},
    deleteMessage: () => Promise.resolve(),
    refreshSwipeButtons: () => {},
    swipe: () => {},
    isSwipingAllowed: () => false,
    swipeState: {},
    ensureMessageMediaIsArray: () => [],
    getMediaDisplay: () => '',
    getMediaIndex: () => -1,
    scrollChatToBottom: () => {},
    scrollOnMediaLoad: () => {},
    getOneCharacter: () => Promise.resolve(),
    getCharacterSource: () => '',
    createRawPrompt: () => '',
    getGenerateUrl: () => '',
    amount_gen: 100,
    closeCurrentChat: () => Promise.resolve(),
    doNewChat: () => Promise.resolve(),
    getPastCharacterChats: () => Promise.resolve([]),
    deleteCharacterChatByName: () => Promise.resolve(),
    renameCharacter: () => Promise.resolve(false),
    deleteCharacter: () => Promise.resolve(false),
    updateCharacterData: () => {},
    persistCharacterData: () => Promise.resolve(),
    persistCharacterDataDebounced: () => {},
    saveSettings: () => Promise.resolve(),
    createModelIcon: () => '',
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'a.png', file_name: 'chat' }),
    converter: { makeHtml: (s) => String(s ?? '') },
    sendTextareaMessage: () => Promise.resolve(),
    buildObjectPatchOperationsAsync: () => Promise.resolve([]),
    settingsReady: false,
    wasFirstRunAtBoot: () => false,
    registerStartupOnboardingPrompt: () => () => {},
    completeOnboardingPrompt: () => Promise.resolve({ ok: true, persisted: true }),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    writeExtensionField: jest.fn(async (id, ns, value) => {
        const c = charactersArray[id];
        if (!c) throw new Error(`test-writeExtensionField: no character at id=${id}`);
        if (!c.data) c.data = {};
        if (!c.data.extensions) c.data.extensions = {};
        if (typeof value === 'function') value = await value(c.data.extensions[ns] === undefined ? undefined : structuredClone(c.data.extensions[ns]));
        c.data.extensions[ns] = value;
        return true;
    }),
    writeExtensionFieldBulk: async () => {},
    extensionNames: [],
    extension_settings: {},
    getExtensionManifest: () => null,
    ModuleWorkerWrapper: class {},
    openThirdPartyExtensionMenu: () => Promise.resolve(),
    registerExtensionApi: () => {},
    getExtensionApi: () => null,
    getCharacterState: () => null,
    setCharacterState: () => Promise.resolve(),
    patchCharacterState: () => Promise.resolve(),
    updateCharacterState: () => Promise.resolve(),
    getCharacterStateBatch: () => ({}),
    deleteCharacterState: () => Promise.resolve(),
    getGlobalState: () => null,
    setGlobalState: () => Promise.resolve(),
    patchGlobalState: () => Promise.resolve(),
    updateGlobalState: () => Promise.resolve(),
    getGlobalStateBatch: () => ({}),
    deleteGlobalState: () => Promise.resolve(),
    renderExtensionTemplate: () => '',
    renderExtensionTemplateAsync: () => Promise.resolve(''),
    saveMetadataDebounced: () => {},
    UNSET_VALUE: Symbol('UNSET_VALUE'),
}));

jest.unstable_mockModule('../../public/scripts/preset-persistence.js', () => ({
    persistPreset: jest.fn(async ({ name }) => ({ ok: true, mode: 'update', operations: [], response: null, data: { name } })),
}));

jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    getActiveCustomProviderId: () => '',
    getChatCompletionModel: () => 'test-model',
    selectCustomProvider: async () => false,
    oai_settings: {},
    openai_settings: [],
    openai_setting_names: {},
    sendOpenAIRequest: () => Promise.resolve(''),
    proxies: [],
    ZAI_ENDPOINT: '',
    stripOpenAIConnectionFieldsFromPreset: (p) => (p && typeof p === 'object') ? { ...p } : p,
    saveOpenAIPreset: () => Promise.resolve(),
    hasUnsavedOpenAIPresetChanges: () => false,
    promptManager: {},
    applyPresetByName: () => Promise.resolve(),
    syncSavedCharacterBoundPreset: () => Promise.resolve(false),
    maybeApplyCharacterBoundPreset: () => Promise.resolve(),
    parseExampleIntoIndividual: () => [],
    getChatCompletionPreset: () => null,
    chat_completion_sources: {},
    MINIMAX_ENDPOINT: '',
    SILICONFLOW_ENDPOINT: '',
    model_list: [],
    custom_prompt_post_processing_types: {},
    tryParseStreamingError: () => null,
    createGenerationParameters: () => ({}),
    isOpenAIConnectionPresetField: () => false,
    settingsToUpdate: {},
    Message: class {},
    MessageCollection: class {},
    TokenHandler: class {},
    OpenAITtsProvider: class {},
}));

function nsStub(extra = {}) {
    return Object.assign(Object.create(null), { __esModule: true, ...extra });
}

jest.unstable_mockModule('../../public/scripts/lib/edits/index.js', () => nsStub());
jest.unstable_mockModule('../../public/scripts/iteration-library/index.js', () => nsStub());
jest.unstable_mockModule('../../public/scripts/lib/luker-tabs.js', () => nsStub());
jest.unstable_mockModule('../../public/scripts/lib/field-help.js', () => nsStub());

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    groups: [],
    openGroupChat: () => Promise.resolve(),
    selected_group: null,
    unshallowGroupMembers: () => Promise.resolve(),
    createNewGroupChat: () => Promise.resolve(),
    getGroupPastChats: () => Promise.resolve([]),
    renameGroupChat: () => Promise.resolve(),
    deleteGroupChat: () => Promise.resolve(),
    deleteGroupChatByName: () => Promise.resolve(),
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    addLocaleData: () => {}, createScopedI18n: () => ({ t: (k) => k, translate: (k) => k, format: (k) => k, has: () => false }), getCurrentLocale: () => 'en-US', t: (k) => k, translate: (k) => k,
}));
jest.unstable_mockModule('../../public/scripts/loader.js', () => ({
    hideLoader: () => {}, showLoader: () => {},
}));
jest.unstable_mockModule('../../public/scripts/action-loader.js', () => ({
    loader: {},
}));
jest.unstable_mockModule('../../public/scripts/macros.js', () => ({
    MacrosParser: { registerMacro: () => {}, unregisterMacro: () => {} },
}));
jest.unstable_mockModule('../../public/scripts/personas.js', () => ({
    getDedicatedPersonaEntriesFromCharacter: () => null,
    setCharacterDedicatedPersonaEntries: async () => {},
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    callGenericPopup: () => Promise.resolve(''), Popup: class {}, POPUP_RESULT: { CANCELLED: 0, AFFIRMATIVE: 1 }, POPUP_TYPE: { DISPLAY: 0 },
    PopupUtils: { BuildTextWithHeader: (header, text) => `${header}\n${text ?? ''}` },
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    power_user: {},
    registerDebugFunction: () => {},
    performFuzzySearch: () => [],
    listThemes: () => [],
    getActiveTheme: () => null,
    deleteUserTheme: async () => ({ deleted: true, name: '', wasActive: false, activeTheme: null, fallbackError: null }),
    renameUserTheme: async () => ({ renamed: true, oldName: '', newName: '' }),
    deleteUserThemes: async () => ({ removed: [], failed: [], undoToken: null, expiresAt: null }),
    restoreDeletedThemes: async () => ({ restored: true }),
}));
jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    humanizedDateTime: () => '', isMobile: () => false, shouldSendOnEnter: () => true,
}));
jest.unstable_mockModule('../../public/scripts/scrapers.js', () => ({
    ScraperManager: { registerDataBankScraper: () => {} },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands.js', () => ({
    executeSlashCommands: () => Promise.resolve({}), executeSlashCommandsWithOptions: () => Promise.resolve({}), registerSlashCommand: () => {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {}, SlashCommandArgument: class {}, SlashCommandNamedArgument: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: () => {} },
}));
jest.unstable_mockModule('../../public/scripts/tags.js', () => ({
    tag_map: {}, tags: [], importTags: () => {},
}));
jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    getTextGenServer: () => '', getTextGenGenerationData: () => ({}), textgenerationwebui_settings: {}, textgen_types: {},
}));
jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    tokenizers: {}, tokenizer_settings: {}, getTextTokens: () => [], getTokenCount: () => 0, getTokenCountAsync: async () => 0, getTokenizerModel: () => '',
}));
jest.unstable_mockModule('../../public/scripts/tool-calling.js', () => ({
    ToolManager: {
        registerFunctionTool: () => {}, unregisterFunctionTool: () => {},
        isToolCallingSupported: () => false, canPerformToolCalls: () => false,
    },
}));
jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {},
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    areLookupNamesEqual: (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase(),
    getCallingExtensionId: () => '',
    findCanonicalNameInList: (list, name) => {
        const cleaned = String(name ?? '').trim().toLowerCase();
        if (!cleaned || !Array.isArray(list)) return '';
        return list.find(n => String(n ?? '').trim().toLowerCase() === cleaned) || '';
    },
    timestampToMoment: () => null,
    uuidv4: () => 'test-uuid',
    getUniqueName: (name) => name,
    importFromExternalUrl: () => Promise.resolve(),
    getCharaFilename: () => '',
    escapeHtml: (s) => String(s ?? ''),
    download: () => {},
    getFileText: () => Promise.resolve(''),
    getStringHash: () => '',
    createThumbnail: () => Promise.resolve(''),
    isValidUrl: () => false,
    equalsIgnoreCaseAndAccents: (a, b) => {
        if (!a || !b) return a === b;
        const normalizeLookupText = (value) => {
            const text = String(value ?? '').trim();
            if (!text) return '';
            return text.normalize('NFC').replace(/[\uFE0E\uFE0F\u{E0100}-\u{E01EF}]/gu, '');
        };
        const normalizedA = normalizeLookupText(a).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const normalizedB = normalizeLookupText(b).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        return normalizedA === normalizedB;
    },
}));
jest.unstable_mockModule('../../public/scripts/variables.js', () => ({
    addGlobalVariable: () => {}, addLocalVariable: () => {},
    decrementGlobalVariable: () => {}, decrementLocalVariable: () => {},
    deleteGlobalVariable: () => {}, deleteLocalVariable: () => {},
    existsGlobalVariable: () => false, existsLocalVariable: () => false,
    getGlobalVariable: () => null, getLocalVariable: () => null,
    incrementGlobalVariable: () => {}, incrementLocalVariable: () => {},
    popLocalVariable: () => null, pushLocalVariable: () => {},
    setGlobalVariable: () => {}, setLocalVariable: () => {},
}));
jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    convertCharacterBook: () => ({}), getWorldInfoPrompt: () => Promise.resolve(''),
    loadWorldInfo: () => Promise.resolve({}), loadWorldInfoBatch: () => Promise.resolve({}),
    reloadEditor: () => {}, replaceWorldBookEntries: jest.fn(), saveWorldInfo: () => Promise.resolve(),
    updateWorldInfoList: () => Promise.resolve(),
    wi_anchor_position: {}, world_info_position: {}, world_names: [],
    getCharaAuxWorlds: () => [], createNewWorldInfo: () => Promise.resolve(),
    importEmbeddedWorldInfo: () => Promise.resolve(),
    charUpdatePrimaryWorld: () => Promise.resolve(),
    getCharacterEmbeddedWorld: () => null,
    newWorldInfoEntryTemplate: () => ({}), createWorldInfoEntry: () => Promise.resolve(),
    setWorldInfoButtonClass: () => {}, setGlobalWorldInfoSelection: () => {},
    deleteWorldInfoEntry: () => Promise.resolve(), deleteWorldInfo: () => Promise.resolve(), deleteWorldInfoWithUndo: () => Promise.resolve(false),
    selected_world_info: [],
    getChatWorldInfoNames: () => [], setChatWorldInfoSelection: () => {},
    getSortedEntries: () => Promise.resolve([]),
}));
jest.unstable_mockModule('../../public/scripts/custom-request.js', () => ({
    ChatCompletionService: {}, TextCompletionService: {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    ConnectionManagerRequestService: {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [], resolveChatCompletionRequestProfile: () => null,
}));
jest.unstable_mockModule('../../public/scripts/reasoning.js', () => ({
    updateReasoningUI: () => {}, parseReasoningFromString: () => ({ reasoning: '', content: '' }),
    getReasoningTemplateByName: () => null, removeReasoningFromString: (s) => String(s ?? ''),
}));
jest.unstable_mockModule('../../public/scripts/constants.js', () => ({
    IGNORE_SYMBOL: Symbol('IGNORE'), inject_ids: {},
}));
jest.unstable_mockModule('../../public/scripts/macros/macro-system.js', () => ({
    macros: { register: () => {}, registry: { unregisterMacro: () => {} } },
}));
jest.unstable_mockModule('../../public/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s) => String(s ?? ''), regex_placement: {},
}));
jest.unstable_mockModule('../../public/scripts/messages.js', () => ({
    addMessages: () => {}, updateMessages: () => {}, deleteMessages: () => {},
    getMessage: () => null, getMessageCount: () => 0,
}));
jest.unstable_mockModule('../../public/scripts/floor-state.js', () => ({
    createFloorState: () => ({}),
    invalidateFloorStateCache: () => {},
}));
jest.unstable_mockModule('../../public/scripts/generate-task.js', () => ({
    generateTask: () => Promise.resolve({}), generateTaskStream: () => Promise.resolve({}),
    GenerateTaskError: class extends Error {}, resolveOpenAiStreamFlag: () => false,
}));
jest.unstable_mockModule('../../public/scripts/message-takeover.js', () => ({
    createMessageEditorHandle: () => null, TakeoverError: class extends Error {},
}));
jest.unstable_mockModule('../../public/scripts/horde.js', () => ({
    generateHorde: () => Promise.resolve(''),
}));
jest.unstable_mockModule('../../public/scripts/kai-settings.js', () => ({
    getKoboldGenerationData: () => ({}), kai_settings: {}, koboldai_settings: {}, koboldai_setting_names: {},
}));
jest.unstable_mockModule('../../public/scripts/nai-settings.js', () => ({
    getNovelGenerationData: () => ({}), nai_settings: {}, novelai_settings: {}, novelai_setting_names: {},
}));
jest.unstable_mockModule('../../public/scripts/skills/api.js', () => ({
    skillsApi: {},
}));
jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    HOST_SECRET_PREFIX: 'host:', SECRET_KEYS: {}, getHostSecretKey: (h) => `host:${h}`, secret_state: {},
}));
jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: class {},
}));
jest.unstable_mockModule('../../public/scripts/user.js', () => ({
    accountsEnabled: false,
    currentUser: null,
}));

const { getContext, getPresetSnapshot } = await import('../../public/scripts/st-context.js');
const characterPresets = await import('../../public/scripts/character/presets.js');
const { encodeCardBoundOptionValue } = await import('../../public/scripts/lib/preset-ref-codec.js');
const { encodeBoundPresetStateKey } = await import('../../public/scripts/lib/bound-preset-state-key.js');
const { CURRENT_PRESET_SENTINEL } = await import('../../public/scripts/lib/builtin-presets.js');

beforeEach(() => {
    character.data.extensions = {};
    currentCharacterId = 0;
    document.body.innerHTML = '<select id="settings_preset_openai"><option value="GlobalA">GlobalA</option></select>';
    getPresetState.mockClear();
    getPresetStateBatch.mockClear();
    patchPresetState.mockClear();
    updatePresetState.mockClear();
    deletePresetState.mockClear();
    deleteAllPresetState.mockClear();
    renamePresetStateTarget.mockClear();
    mockPresetManager.readPresetExtensionField.mockClear();
    mockPresetManager.writePresetExtensionField.mockClear();
    mockPresetManager.updateList.mockClear();
});

// -------------------- getSelected origin (openai only) --------------------

test('getSelected returns origin:global for normal option value', () => {
    document.querySelector('#settings_preset_openai').value = 'GlobalA';
    const ctx = getContext();
    const ref = ctx.presets.getSelected('openai');
    expect(ref.origin).toEqual({ kind: 'global' });
    expect(ref.name).toBe('GlobalA');
});

test('getSelected returns origin:character for __luker_card__ option value', async () => {
    const boundChar = getContext().characters[0];
    await characterPresets.addCharacterBoundPreset(boundChar, 'CardOnly', { temperature: 0.7 });
    const select = document.querySelector('#settings_preset_openai');
    const opt = document.createElement('option');
    opt.value = encodeCardBoundOptionValue('Aqua.png', 'CardOnly');
    opt.textContent = 'CardOnly';
    select.appendChild(opt);
    select.value = opt.value;

    const ctx = getContext();
    const ref = ctx.presets.getSelected('openai');
    expect(ref).toEqual({
        collection: 'openai',
        name: 'CardOnly',
        origin: { kind: 'character', avatar: 'Aqua.png' },
    });
});

test('getSelected on non-openai collection unaffected (never decodes)', () => {
    // Non-openai collections have no live manager (textgen mock omitted the
    // preset manager); the call resolves via normalizePresetRef path.
    const ctx = getContext();
    const ref = ctx.presets.getSelected('textgenerationwebui');
    expect(ref).toBeNull();
});

// -------------------- getLive stored:true for card-bound --------------------

test('getLive marks card-bound selected as stored:true source:character', async () => {
    const boundChar = getContext().characters[0];
    await characterPresets.addCharacterBoundPreset(boundChar, 'CardOnly', { temperature: 0.7 });
    const select = document.querySelector('#settings_preset_openai');
    const opt = document.createElement('option');
    opt.value = encodeCardBoundOptionValue('Aqua.png', 'CardOnly');
    opt.textContent = 'CardOnly';
    select.appendChild(opt);
    select.value = opt.value;

    const ctx = getContext();
    const live = ctx.presets.getLive('openai');
    expect(live.stored).toBe(true);
    expect(live.source).toBe('character');
    expect(live.ref.origin).toEqual({ kind: 'character', avatar: 'Aqua.png' });
    expect(live.body.temperature).toBe(0.7);
});

test('getLive global path unchanged (source:live, stored true when name in list)', () => {
    document.querySelector('#settings_preset_openai').value = 'GlobalA';
    const ctx = getContext();
    const live = ctx.presets.getLive('openai');
    expect(live.source).toBe('live');
    expect(live.stored).toBe(true);
    expect(live.ref.origin).toEqual({ kind: 'global' });
});

// -------------------- state.* composite key (client-only) --------------------

test('state.get with character ref encodes storage-safe bound preset state key', async () => {
    const ctx = getContext();
    await ctx.presets.state.get('cpa_session', {
        target: { collection: 'openai', name: 'Same', origin: { kind: 'character', avatar: 'Aqua.png' } },
    });
    const call = getPresetState.mock.calls[0];
    expect(call[1].target.name).toBe(encodeBoundPresetStateKey('Aqua.png', 'Same'));
    expect(call[1].target.name).not.toContain(':');
    expect(call[1].target.apiId).toBe('openai');
});

test('state.get with global ref sends plain name (unchanged)', async () => {
    const ctx = getContext();
    await ctx.presets.state.get('cpa_session', {
        target: { collection: 'openai', name: 'GlobalA', origin: { kind: 'global' } },
    });
    const call = getPresetState.mock.calls[0];
    expect(call[1].target.name).toBe('GlobalA');
});

test('state.update with character ref uses the same storage-safe key', async () => {
    const ctx = getContext();
    await ctx.presets.state.update('cpa_session', () => ({ v: 1 }), {
        target: { collection: 'openai', name: 'Same', origin: { kind: 'character', avatar: 'Aqua.png' } },
    });
    const call = updatePresetState.mock.calls[0];
    expect(call[2].target.name).toBe(encodeBoundPresetStateKey('Aqua.png', 'Same'));
});

test('state key round-trips: same character + name always maps to same composite key', async () => {
    const ctx = getContext();
    await ctx.presets.state.get('cpa_session', {
        target: { collection: 'openai', name: 'Same', origin: { kind: 'character', avatar: 'Aqua.png' } },
    });
    await ctx.presets.state.get('cpa_session', {
        target: { collection: 'openai', name: 'Same', origin: { kind: 'character', avatar: 'Aqua.png' } },
    });
    const call1 = getPresetState.mock.calls[0][1].target.name;
    const call2 = getPresetState.mock.calls[1][1].target.name;
    expect(call1).toBe(call2);
});

test('state.get decodes active card-bound DOM option when target or origin is omitted, while honoring explicit global origin', async () => {
    const ctx = getContext();
    const select = document.querySelector('#settings_preset_openai');
    const opt = document.createElement('option');
    opt.value = encodeCardBoundOptionValue('Aqua.png', 'GlobalA');
    opt.textContent = 'GlobalA';
    select.appendChild(opt);
    select.value = opt.value;

    const expectedCardKey = encodeBoundPresetStateKey('Aqua.png', 'GlobalA');

    // Omitting target resolves to the active card-bound preset.
    await ctx.presets.state.get('cpa_session');
    expect(getPresetState.mock.calls[0][1].target).toEqual({ apiId: 'openai', name: expectedCardKey });

    // Omitting origin while naming the active card-bound preset also resolves to the card-bound preset.
    await ctx.presets.state.get('cpa_session', { target: { collection: 'openai', name: 'GlobalA' } });
    expect(getPresetState.mock.calls[1][1].target).toEqual({ apiId: 'openai', name: expectedCardKey });

    // Explicit global origin stays on bare global name even when same-name card-bound preset is active.
    await ctx.presets.state.get('cpa_session', { target: { collection: 'openai', name: 'GlobalA', origin: { kind: 'global' } } });
    expect(getPresetState.mock.calls[2][1].target).toEqual({ apiId: 'openai', name: 'GlobalA' });

    // state.rename forwards encoded source and destination keys.
    await ctx.presets.state.rename(
        { collection: 'openai', name: 'GlobalA', origin: { kind: 'character', avatar: 'Aqua.png' } },
        { collection: 'openai', name: 'Renamed', origin: { kind: 'character', avatar: 'Aqua.png' } },
    );
    expect(renamePresetStateTarget).toHaveBeenCalledWith(
        { apiId: 'openai', name: expectedCardKey },
        { apiId: 'openai', name: encodeBoundPresetStateKey('Aqua.png', 'Renamed') },
    );
});

// -------------------- 2.1 origin isolation in st-context.js --------------------

test('ctx.presets.list reads raw global preset names and ignores ghost-synthesized entries', async () => {
    const ctx = getContext();
    const boundChar = ctx.characters[0];
    await characterPresets.addCharacterBoundPreset(boundChar, 'SynthesizedCardOnly', { temperature: 0.4 });

    const refs = ctx.presets.list('openai');
    expect(refs.filter(r => r.origin.kind === 'global').map(r => r.name)).toEqual(['GlobalA', 'GlobalB']);
    expect(refs.filter(r => r.origin.kind === 'character').map(r => r.name)).toEqual(['SynthesizedCardOnly']);
});

test('ctx.presets.save for global same-name preset does not hijack active card-bound selection', async () => {
    const ctx = getContext();
    const boundChar = ctx.characters[0];
    await characterPresets.addCharacterBoundPreset(boundChar, 'GlobalA', { temperature: 0.2 });

    const select = document.querySelector('#settings_preset_openai');
    const opt = document.createElement('option');
    opt.value = encodeCardBoundOptionValue('Aqua.png', 'GlobalA');
    opt.textContent = 'GlobalA';
    select.appendChild(opt);
    select.value = opt.value;

    const result = await ctx.presets.save(
        { collection: 'openai', name: 'GlobalA', origin: { kind: 'global' } },
        { temperature: 0.9 },
    );
    expect(result.ok).toBe(true);
    expect(mockPresetManager.updateList).toHaveBeenCalledWith('GlobalA', { temperature: 0.9 }, { select: false });
});

test('ctx.presets.readExtensions and writeExtensions dispatch strictly by ref.origin', async () => {
    const ctx = getContext();
    const boundChar = ctx.characters[0];
    await characterPresets.addCharacterBoundPreset(boundChar, 'GlobalA', {
        temperature: 0.3,
        extensions: { demo: { val: 'card-initial' } },
    });

    // Select card-bound GlobalA in DOM.
    const select = document.querySelector('#settings_preset_openai');
    const opt = document.createElement('option');
    opt.value = encodeCardBoundOptionValue('Aqua.png', 'GlobalA');
    opt.textContent = 'GlobalA';
    select.appendChild(opt);
    select.value = opt.value;

    // Reading/writing explicit global origin forwards origin:{kind:'global'} to PresetManager.
    const globalExt = ctx.presets.readExtensions({ collection: 'openai', name: 'GlobalA', origin: { kind: 'global' } }, 'demo.val');
    expect(globalExt).toEqual({ __read: 'global:GlobalA:demo.val' });
    await ctx.presets.writeExtensions({ collection: 'openai', name: 'GlobalA', origin: { kind: 'global' } }, 'demo.val', 'global-next');
    expect(mockPresetManager.writePresetExtensionField).toHaveBeenCalledWith({
        name: 'GlobalA',
        path: 'demo.val',
        value: 'global-next',
        origin: { kind: 'global' },
    });
    // Card slot remains untouched.
    expect(characterPresets.getCharacterBoundPreset(boundChar, 'GlobalA').preset.extensions.demo.val).toBe('card-initial');

    // Reading/writing character origin reads/mutates the character card directly without touching global PresetManager.
    mockPresetManager.writePresetExtensionField.mockClear();
    const cardExt = ctx.presets.readExtensions({ collection: 'openai', name: 'GlobalA', origin: { kind: 'character', avatar: 'Aqua.png' } }, 'demo.val');
    expect(cardExt).toBe('card-initial');
    await ctx.presets.writeExtensions({ collection: 'openai', name: 'GlobalA', origin: { kind: 'character', avatar: 'Aqua.png' } }, 'demo.val', 'card-next');
    expect(mockPresetManager.writePresetExtensionField).not.toHaveBeenCalled();
    expect(characterPresets.getCharacterBoundPreset(boundChar, 'GlobalA').preset.extensions.demo.val).toBe('card-next');
});

test('getPresetSnapshot and getActivePromptPresetEnvelope resolve active card-bound preset when input is empty or CURRENT_PRESET_SENTINEL', async () => {
    const ctx = getContext();
    const boundChar = ctx.characters[0];
    await characterPresets.addCharacterBoundPreset(boundChar, 'CardOnly', {
        temperature: 0.44,
        prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Selected Card Prompt' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    });

    const select = document.querySelector('#settings_preset_openai');
    const opt = document.createElement('option');
    opt.value = encodeCardBoundOptionValue('Aqua.png', 'CardOnly');
    opt.textContent = 'CardOnly';
    select.appendChild(opt);
    select.value = opt.value;

    for (const input of ['', CURRENT_PRESET_SENTINEL]) {
        const snap = getPresetSnapshot('openai', input, { strict: true });
        expect(snap.name).toBe('CardOnly');
        expect(snap.origin).toEqual({ kind: 'character', avatar: 'Aqua.png' });
        expect(snap.settings.temperature).toBe(0.44);

        const env = ctx.getActivePromptPresetEnvelope({
            api: 'openai',
            promptPresetName: input,
        });
        expect(env.presetRefs.completion).toBe('CardOnly');
        expect(env.presetOrigins.completion).toEqual({ kind: 'character', avatar: 'Aqua.png' });
        expect(env.promptCore.completion.prompts[0].content).toBe('Selected Card Prompt');
    }
});
