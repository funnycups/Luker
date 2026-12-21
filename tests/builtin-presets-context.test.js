// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as libStub from './util/lib-stub.js';

const state = {
    openAiSelected: 'ActiveUserPreset',
    userPresetNames: ['ActiveUserPreset', 'SecondaryUserPreset'],
    userPresetBodies: {
        ActiveUserPreset: { temperature: 0.75, stream_openai: true, prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'RP Main' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }] },
        SecondaryUserPreset: { temperature: 0.4, stream_openai: false, prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Secondary Main' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }] },
    },
    oaiSettings: {
        temperature: 0.75,
        stream_openai: true,
        prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Live Main' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    },
    savedPresets: [],
    ensurePresetHydratedCalls: [],
    getStoredPresetCalls: [],
    getPresetSettingsCalls: [],
    mainApi: 'openai',
    resolvedProfileApi: 'openai',
    extensionSettings: { disabledExtensions: ['regex'], regex: [] },
    presetGroups: {},
};

const mockOpenAiPresetManager = {
    getAllPresets: () => [...state.userPresetNames],
    getPresetList: () => ({
        preset_names: Object.fromEntries(state.userPresetNames.map((name, i) => [name, i])),
        presets: state.userPresetNames.map(name => state.userPresetBodies[name]),
    }),
    getPresetListRaw: () => ({
        preset_names: Object.fromEntries(state.userPresetNames.map((name, i) => [name, i])),
        presets: state.userPresetNames.map(name => state.userPresetBodies[name]),
    }),
    getSelectedPresetName: () => state.openAiSelected,
    getStoredPreset: (name) => {
        state.getStoredPresetCalls.push(name);
        return state.userPresetBodies[name] ? structuredClone(state.userPresetBodies[name]) : undefined;
    },
    getPresetSettings: (name) => {
        state.getPresetSettingsCalls.push(name);
        return structuredClone(state.oaiSettings);
    },
    getCompletionPresetByName: (name) => state.userPresetBodies[name] ? structuredClone(state.userPresetBodies[name]) : undefined,
    ensurePresetHydrated: jest.fn(async (name) => {
        state.ensurePresetHydratedCalls.push(name);
        return state.userPresetBodies[name] ?? null;
    }),
    savePreset: jest.fn(async (name, body, opts) => {
        state.savedPresets.push({ name, body, opts });
    }),
    findPreset: (name) => {
        const idx = state.userPresetNames.indexOf(name);
        return idx === -1 ? undefined : String(idx);
    },
};

const mockKoboldPresetManager = {
    getAllPresets: () => ['KoboldDefault'],
    getPresetList: () => ({ preset_names: { KoboldDefault: 0 }, presets: [{ temp: 0.9 }] }),
    getPresetListRaw: () => ({ preset_names: { KoboldDefault: 0 }, presets: [{ temp: 0.9 }] }),
    getSelectedPresetName: () => 'KoboldDefault',
    getStoredPreset: () => ({ temp: 0.9 }),
    getPresetSettings: () => ({ temp: 0.9 }),
    getCompletionPresetByName: () => ({ temp: 0.9 }),
    ensurePresetHydrated: jest.fn(async () => ({ temp: 0.9 })),
};

jest.unstable_mockModule('../public/lib.js', () => libStub);

jest.unstable_mockModule('../public/scripts/preset-manager.js', () => ({
    getPresetManager: (api) => (api === 'kobold' ? mockKoboldPresetManager : mockOpenAiPresetManager),
}));

import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((name) => [name, () => {}])),
    characters: [],
    get this_chid() { return undefined; },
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
    eventSource: { on: () => {}, off: () => {}, emit: () => {}, once: () => {} },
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
    get main_api() { return state.mainApi; },
    max_context: 4096,
    menu_type: '',
    messageFormatting: (s) => String(s ?? ''),
    name1: 'User',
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
    getPresetState: () => null,
    listPresetDocuments: () => Promise.resolve([]),
    readPresetDocument: () => Promise.resolve(null),
    getPresetStateBatch: () => ({}),
    patchPresetState: () => Promise.resolve(),
    updatePresetState: () => Promise.resolve(),
    deleteChatState: () => Promise.resolve(),
    deletePresetState: () => Promise.resolve(),
    deleteAllPresetState: () => Promise.resolve(),
    renamePresetStateTarget: () => Promise.resolve(true),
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
    baseChatReplace: (s) => String(s ?? ''),
    getMaxContextTokens: () => 4096,
    getMaxPromptTokens: () => 3072,
    getMaxResponseTokens: () => 512,
    parseMesExamples: () => [],
    getCharacterCardFieldsLazy: () => ({}),
    getGeneratingModel: () => 'test-model',
}));

jest.unstable_mockModule('../public/scripts/extensions.js', () => ({
    writeExtensionField: async () => true,
    writeExtensionFieldBulk: async () => {},
    extensionNames: [],
    extension_settings: state.extensionSettings,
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
    findExtension: () => null,
    UNSET_VALUE: Symbol('UNSET_VALUE'),
}));

jest.unstable_mockModule('../public/scripts/preset-persistence.js', () => ({
    persistPreset: async ({ name }) => ({ ok: true, data: { name } }),
}));

jest.unstable_mockModule('../public/scripts/openai.js', () => ({
    getActiveCustomProviderId: () => '',
    getChatCompletionModel: () => 'test-model',
    selectCustomProvider: async () => false,
    get oai_settings() { return state.oaiSettings; },
    get openai_settings() { return state.userPresetNames.map(n => state.userPresetBodies[n]); },
    get openai_setting_names() { return Object.fromEntries(state.userPresetNames.map((n, i) => [n, i])); },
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

const nsStub = (extra = {}) => Object.assign(Object.create(null), { __esModule: true, ...extra });
jest.unstable_mockModule('../public/scripts/lib/edits/index.js', () => nsStub());
jest.unstable_mockModule('../public/scripts/iteration-library/index.js', () => nsStub());
jest.unstable_mockModule('../public/scripts/lib/luker-tabs.js', () => nsStub());
jest.unstable_mockModule('../public/scripts/lib/field-help.js', () => nsStub());
jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({
    groups: [],
    getGroupNames: () => [],
    openGroupChat: () => Promise.resolve(),
    selected_group: null,
    unshallowGroupMembers: () => Promise.resolve(),
    createNewGroupChat: () => Promise.resolve(),
    getGroupPastChats: () => Promise.resolve([]),
    renameGroupChat: () => Promise.resolve(),
    deleteGroupChat: () => Promise.resolve(),
    deleteGroupChatByName: () => Promise.resolve(),
}));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    addLocaleData: () => {}, createScopedI18n: () => ({ t: (k) => k }), getCurrentLocale: () => 'en-US', t: (k) => k, translate: (k) => k,
}));
jest.unstable_mockModule('../public/scripts/loader.js', () => ({ hideLoader: () => {}, showLoader: () => {} }));
jest.unstable_mockModule('../public/scripts/action-loader.js', () => ({ loader: {} }));
jest.unstable_mockModule('../public/scripts/macros.js', () => ({ MacrosParser: { registerMacro: () => {}, unregisterMacro: () => {} } }));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    callGenericPopup: () => Promise.resolve(''),
    Popup: class {},
    POPUP_RESULT: { CANCELLED: 0, AFFIRMATIVE: 1 },
    POPUP_TYPE: { DISPLAY: 0 },
    PopupUtils: { BuildTextWithHeader: (header, text) => `${header}\n${text ?? ''}` },
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    power_user: {
        instruct: { enabled: false },
        context: {},
        sysprompt: { enabled: false },
        reasoning: {},
        get preset_groups() { return state.presetGroups; },
        set preset_groups(v) { state.presetGroups = v; },
    },
    registerDebugFunction: () => {},
    performFuzzySearch: () => [],
    listThemes: () => [],
    getActiveTheme: () => null,
    deleteUserTheme: async () => ({ deleted: true, name: '', wasActive: false, activeTheme: null, fallbackError: null }),
    renameUserTheme: async () => ({ renamed: true, oldName: '', newName: '' }),
    deleteUserThemes: async () => ({ removed: [], failed: [], undoToken: null, expiresAt: null }),
    restoreDeletedThemes: async () => ({ restored: true }),
    fuzzySearchCharacters: () => [],
    fuzzySearchWorldInfo: () => [],
    fuzzySearchPersonas: () => [],
    fuzzySearchTags: () => [],
    fuzzySearchGroups: () => [],
    context_presets: [],
    getContextSettings: () => ({}),
    renderStoryString: () => '',
    sortEntitiesList: (x) => x,
    collapseNewlines: (x) => x,
    fixMarkdown: (x) => x,
}));
jest.unstable_mockModule('../public/scripts/personas.js', () => ({
    getDedicatedPersonaEntriesFromCharacter: () => null,
    setCharacterDedicatedPersonaEntries: async () => {},
}));
jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({
    humanizedDateTime: () => '', isMobile: () => false, shouldSendOnEnter: () => true,
}));
jest.unstable_mockModule('../public/scripts/scrapers.js', () => ({ ScraperManager: { registerDataBankScraper: () => {} } }));
jest.unstable_mockModule('../public/scripts/slash-commands.js', () => ({
    executeSlashCommands: () => Promise.resolve({}), executeSlashCommandsWithOptions: () => Promise.resolve({}), registerSlashCommand: () => {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({ SlashCommand: class {} }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {}, SlashCommandArgument: class {}, SlashCommandNamedArgument: class {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({ SlashCommandEnumValue: class {} }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({ SlashCommandParser: { addCommandObject: () => {} } }));
jest.unstable_mockModule('../public/scripts/tags.js', () => ({ tag_map: {}, tags: [], importTags: () => {} }));
jest.unstable_mockModule('../public/scripts/textgen-settings.js', () => ({
    getTextGenServer: () => '',
    getTextGenGenerationData: () => ({}),
    textgenerationwebui_settings: {},
    textgen_types: {},
    textgenerationwebui_banned_in_macros: [],
}));
jest.unstable_mockModule('../public/scripts/tokenizers.js', () => ({
    tokenizers: {}, tokenizer_settings: {}, getTextTokens: () => [], getTokenCount: () => 0, getTokenCountAsync: async () => 0, getTokenizerModel: () => '',
}));
jest.unstable_mockModule('../public/scripts/tool-calling.js', () => ({
    ToolManager: { registerFunctionTool: () => {}, unregisterFunctionTool: () => {}, isToolCallingSupported: () => false, canPerformToolCalls: () => false },
}));
jest.unstable_mockModule('../public/scripts/util/AccountStorage.js', () => ({ accountStorage: {} }));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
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
    getStringHash: () => 0,
    createThumbnail: () => Promise.resolve(''),
    isValidUrl: () => false,
    isFalseBoolean: (v) => v === false || v === 'false',
    isTrueBoolean: (v) => v === true || v === 'true',
    escapeRegex: (s) => String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    equalsIgnoreCaseAndAccents: (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase(),
}));
jest.unstable_mockModule('../public/scripts/variables.js', () => ({
    addGlobalVariable: () => {}, addLocalVariable: () => {}, decrementGlobalVariable: () => {}, decrementLocalVariable: () => {},
    deleteGlobalVariable: () => {}, deleteLocalVariable: () => {}, existsGlobalVariable: () => false, existsLocalVariable: () => false,
    getGlobalVariable: () => null, getLocalVariable: () => null, incrementGlobalVariable: () => {}, incrementLocalVariable: () => {},
    popLocalVariable: () => null, pushLocalVariable: () => {}, setGlobalVariable: () => {}, setLocalVariable: () => {},
}));
jest.unstable_mockModule('../public/scripts/world-info.js', () => ({
    convertCharacterBook: () => ({}), getWorldInfoPrompt: () => Promise.resolve(''),
    loadWorldInfo: () => Promise.resolve({}), loadWorldInfoBatch: () => Promise.resolve({}),
    reloadEditor: () => {}, replaceWorldBookEntries: jest.fn(), saveWorldInfo: () => Promise.resolve(),
    updateWorldInfoList: () => Promise.resolve(), wi_anchor_position: {}, world_info_position: {}, world_names: [],
    getCharaAuxWorlds: () => [], createNewWorldInfo: () => Promise.resolve(), importEmbeddedWorldInfo: () => Promise.resolve(),
    charUpdatePrimaryWorld: () => Promise.resolve(), getCharacterEmbeddedWorld: () => null,
    newWorldInfoEntryTemplate: () => ({}), createWorldInfoEntry: () => Promise.resolve(),
    setWorldInfoButtonClass: () => {}, setGlobalWorldInfoSelection: () => {},
    deleteWorldInfoEntry: () => Promise.resolve(), deleteWorldInfo: () => Promise.resolve(), deleteWorldInfoWithUndo: () => Promise.resolve(false),
    selected_world_info: [], getChatWorldInfoNames: () => [], setChatWorldInfoSelection: () => {},
    getSortedEntries: () => Promise.resolve([]),
}));
jest.unstable_mockModule('../public/scripts/custom-request.js', () => ({ ChatCompletionService: {}, TextCompletionService: {} }));
jest.unstable_mockModule('../public/scripts/extensions/shared.js', () => ({ ConnectionManagerRequestService: {} }));
jest.unstable_mockModule('../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
    resolveChatCompletionRequestProfile: () => ({ requestApi: state.resolvedProfileApi, apiSettingsOverride: null }),
}));
jest.unstable_mockModule('../public/scripts/reasoning.js', () => ({
    updateReasoningUI: () => {}, parseReasoningFromString: () => ({ reasoning: '', content: '' }),
    getReasoningTemplateByName: () => null, removeReasoningFromString: (s) => String(s ?? ''),
}));
jest.unstable_mockModule('../public/scripts/constants.js', () => ({
    IGNORE_SYMBOL: Symbol('IGNORE'),
    inject_ids: { CUSTOM_WI_OUTLET: (n) => `wi_outlet_${n}` },
}));
jest.unstable_mockModule('../public/scripts/macros/macro-system.js', () => ({
    macros: { register: () => {}, registry: { unregisterMacro: () => {} } },
}));
jest.unstable_mockModule('../public/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s) => String(s ?? ''),
    regex_placement: { WORLD_INFO: 0 },
    captureRegexScripts: () => [],
}));
jest.unstable_mockModule('../public/scripts/messages.js', () => ({
    addMessages: () => {}, updateMessages: () => {}, deleteMessages: () => {}, getMessage: () => null, getMessageCount: () => 0,
}));
jest.unstable_mockModule('../public/scripts/floor-state.js', () => ({ createFloorState: () => ({}), invalidateFloorStateCache: () => {} }));
jest.unstable_mockModule('../public/scripts/message-takeover.js', () => ({ createMessageEditorHandle: () => null, TakeoverError: class extends Error {} }));
jest.unstable_mockModule('../public/scripts/horde.js', () => ({ generateHorde: () => Promise.resolve('') }));
jest.unstable_mockModule('../public/scripts/kai-settings.js', () => ({
    getKoboldGenerationData: () => ({}), kai_settings: {}, koboldai_settings: {}, koboldai_setting_names: {},
}));
jest.unstable_mockModule('../public/scripts/nai-settings.js', () => ({
    getNovelGenerationData: () => ({}), nai_settings: {}, novelai_settings: {}, novelai_setting_names: {},
}));
jest.unstable_mockModule('../public/scripts/instruct-mode.js', () => ({
    formatInstructModeExamples: () => [],
}));
jest.unstable_mockModule('../public/scripts/skills/api.js', () => ({ skillsApi: {} }));
jest.unstable_mockModule('../public/scripts/secrets.js', () => ({ HOST_SECRET_PREFIX: 'host:', SECRET_KEYS: {}, getHostSecretKey: (h) => `host:${h}`, secret_state: {} }));
jest.unstable_mockModule('../public/scripts/embedding-service.js', () => ({ EmbeddingService: class {} }));
jest.unstable_mockModule('../public/scripts/user.js', () => ({ accountsEnabled: false, currentUser: null }));

const origFetch = globalThis.fetch;
const origLuker = globalThis.Luker;

const builtinMod = await import('../public/scripts/lib/builtin-presets.js');
const { getContext } = await import('../public/scripts/st-context.js');

globalThis.Luker = { getContext };
const { buildContext } = await import('../public/scripts/extensions/card-app/context.js');

describe('st-context, task-prompt-context, and card-app built-in preset wiring', () => {
    beforeEach(() => {
        builtinMod.clearBuiltinPresetCache();
        state.mainApi = 'openai';
        state.resolvedProfileApi = 'openai';
        state.userPresetNames = ['ActiveUserPreset', 'SecondaryUserPreset'];
        state.savedPresets = [];
        state.ensurePresetHydratedCalls = [];
        state.getStoredPresetCalls = [];
        state.getPresetSettingsCalls = [];
        state.presetGroups = {};
        mockOpenAiPresetManager.ensurePresetHydrated.mockClear();
        mockOpenAiPresetManager.savePreset.mockClear();
        globalThis.fetch = jest.fn(async (url) => ({
            ok: true,
            json: async () => ({
                stream_openai: false,
                temperature: url.includes('agent-director') ? 0.85 : 1,
                prompts: [{
                    identifier: 'main',
                    name: 'Main Prompt',
                    role: 'system',
                    system_prompt: true,
                    content: url.includes('agent-director') ? 'Director Main' : 'Assistant Main',
                }],
                prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
            }),
        }));
    });

    afterAll(() => {
        globalThis.fetch = origFetch;
        globalThis.Luker = origLuker;
    });

    test('exposes frozen getContext().presets.builtins surface and delegates copyToLibrary cleanly', async () => {
        const ctx = getContext();
        const builtins = ctx.presets.builtins;
        expect(builtins).toBeDefined();
        expect(Object.isFrozen(builtins)).toBe(true);
        expect(Object.keys(builtins).sort()).toEqual([
            'CURRENT_PRESET_SENTINEL',
            'IDS',
            'REFS',
            'copyToLibrary',
            'ensureLoaded',
            'getMeta',
            'getSync',
            'isBuiltinRef',
            'isCurrentPresetSentinel',
            'list',
            'load',
            'resolvePluginPreset',
        ]);

        const copyResult = await builtins.copyToLibrary(builtins.REFS.pluginOnly, 'My Plugin Copy');
        expect(copyResult).toEqual({ saved: true, name: 'My Plugin Copy' });
        expect(mockOpenAiPresetManager.savePreset).toHaveBeenCalledWith(
            'My Plugin Copy',
            expect.objectContaining({ name: 'My Plugin Copy', temperature: 1 }),
            { select: false },
        );

        const cardCtx = buildContext({}, 'char-1', {});
        expect(Object.isFrozen(cardCtx.builtinPresets)).toBe(true);
        expect('copyToLibrary' in cardCtx.builtinPresets).toBe(false);
        expect(cardCtx.builtinPresets.REFS).toEqual(builtins.REFS);
        cardCtx._dispose?.();
    });

    test('getActivePromptPresetEnvelope resolves built-in preset after hydration and throws loudly if unhydrated or unknown in both strict and non-strict modes', async () => {
        const ctx = getContext();
        const seeded = await ctx.captureTaskPromptContext({ scope: 'preset', llmPresetName: '' });
        const capturedContext = { fields: {}, character: null, macroEnv: seeded.macroEnv };

        // Unhydrated built-in must throw in BOTH non-strict and strict paths, never falling back to selected preset
        expect(() => ctx.getActivePromptPresetEnvelope({
            api: 'openai',
            promptPresetName: builtinMod.BUILTIN_PRESET_REFS.pluginOnly,
        })).toThrow(/not loaded/i);
        expect(() => ctx.getActivePromptPresetEnvelope({
            api: 'openai',
            promptPresetName: builtinMod.BUILTIN_PRESET_REFS.pluginOnly,
            capturedContext,
        })).toThrow(/not loaded/i);
        expect(() => ctx.getActivePromptPresetEnvelope({
            api: 'openai',
            promptPresetName: 'luker:builtin:unknown',
        })).toThrow(/Unknown built-in preset/);

        await ctx.presets.builtins.ensureLoaded(builtinMod.BUILTIN_PRESET_REFS.pluginOnly);

        const nonStrictEnv = ctx.getActivePromptPresetEnvelope({
            api: 'openai',
            promptPresetName: builtinMod.BUILTIN_PRESET_REFS.pluginOnly,
        });
        expect(nonStrictEnv.presetRefs.completion).toBe(builtinMod.BUILTIN_PRESET_REFS.pluginOnly);
        expect(nonStrictEnv.promptCore.completion.prompts[0].content).toBe('Assistant Main');

        const strictEnv = ctx.getActivePromptPresetEnvelope({
            api: 'openai',
            promptPresetName: builtinMod.BUILTIN_PRESET_REFS.pluginOnly,
            capturedContext,
        });
        expect(strictEnv.presetRefs.completion).toBe(builtinMod.BUILTIN_PRESET_REFS.pluginOnly);
        expect(strictEnv.promptCore.completion.prompts[0].content).toBe('Assistant Main');

        // Sentinel normalizes to '' (active selected preset) in both strict and non-strict modes
        const sentinelEnv = ctx.getActivePromptPresetEnvelope({
            api: 'openai',
            promptPresetName: builtinMod.CURRENT_PRESET_SENTINEL,
            capturedContext,
        });
        expect(sentinelEnv.presetRefs.completion).toBe('ActiveUserPreset');
        expect(sentinelEnv.promptCore.completion.prompts[0].content).toBe('Live Main');

        // Literal 'plugin-only' stays user-library-only when present, never shadowed by built-in
        state.userPresetNames.push('plugin-only');
        state.userPresetBodies['plugin-only'] = {
            temperature: 0.2,
            prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'User Literal Plugin Only' }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        const literalEnv = ctx.getActivePromptPresetEnvelope({
            api: 'openai',
            promptPresetName: 'plugin-only',
            capturedContext,
        });
        expect(literalEnv.presetRefs.completion).toBe('plugin-only');
        expect(literalEnv.promptCore.completion.prompts[0].content).toBe('User Literal Plugin Only');
    });

    test('isStreamingPresetEnabled reads hydrated built-in stream_openai and honors CURRENT_PRESET_SENTINEL', async () => {
        const ctx = getContext();
        expect(ctx.isStreamingPresetEnabled(builtinMod.BUILTIN_PRESET_REFS.pluginOnly)).toBe(false);
        expect(ctx.isStreamingPresetEnabled(builtinMod.CURRENT_PRESET_SENTINEL)).toBe(true);

        await ctx.presets.builtins.ensureLoaded(builtinMod.BUILTIN_PRESET_REFS.pluginOnly);
        expect(ctx.isStreamingPresetEnabled(builtinMod.BUILTIN_PRESET_REFS.pluginOnly)).toBe(false);
    });

    test('captureTaskPromptContext handles built-in ref, CURRENT_PRESET_SENTINEL, and literal user name', async () => {
        const ctx = getContext();
        // 1. Built-in ref: hydrates via built-in loader, forces completionApi='openai', skips user preset manager
        state.resolvedProfileApi = 'kobold';
        const builtinCtx = await ctx.captureTaskPromptContext({
            scope: 'preset',
            llmPresetName: builtinMod.BUILTIN_PRESET_REFS.agentDirector,
        });
        expect(builtinCtx.envelope.completionApi).toBe('openai');
        expect(builtinCtx.envelope.presetRefs.completion).toBe(builtinMod.BUILTIN_PRESET_REFS.agentDirector);
        expect(builtinCtx.envelope.promptCore.completion.prompts[0].content).toBe('Director Main');
        expect(state.ensurePresetHydratedCalls).toEqual([]);
        expect(state.getStoredPresetCalls).toEqual([]);

        // 2. CURRENT_PRESET_SENTINEL: normalizes to '' and follows profile.requestApi
        state.resolvedProfileApi = 'openai';
        const sentinelCtx = await ctx.captureTaskPromptContext({
            scope: 'preset',
            llmPresetName: builtinMod.CURRENT_PRESET_SENTINEL,
        });
        expect(sentinelCtx.envelope.completionApi).toBe('openai');
        expect(sentinelCtx.envelope.presetRefs.completion).toBe('ActiveUserPreset');
        expect(state.ensurePresetHydratedCalls).toEqual([]);
        expect(state.getPresetSettingsCalls).toContain('ActiveUserPreset');

        // 3. Literal 'plugin-only': resolves through user preset manager
        state.userPresetNames.push('plugin-only');
        state.userPresetBodies['plugin-only'] = {
            temperature: 0.3,
            prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'User Literal' }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        const literalCtx = await ctx.captureTaskPromptContext({
            scope: 'preset',
            llmPresetName: 'plugin-only',
        });
        expect(literalCtx.envelope.presetRefs.completion).toBe('plugin-only');
        expect(literalCtx.envelope.promptCore.completion.prompts[0].content).toBe('User Literal');
        expect(state.ensurePresetHydratedCalls).toContain('plugin-only');
        expect(state.getStoredPresetCalls).toContain('plugin-only');
    });

    test('exposes read-only presets.getGroups on st-context and mirrors listPresetGroups on card-app ctx', () => {
        state.presetGroups = {
            openai: [
                { id: ' g1 ', name: ' RP ', parentId: null, presets: [' ActiveUserPreset ', '   ', ''] },
                { id: 'g2', name: 'Fantasy', parentId: ' g1 ', presets: ['SecondaryUserPreset'] },
                { id: 'g-empty-name', name: '   ', parentId: null, presets: ['Ignored'] },
                { id: '   ', name: 'NoId', parentId: null, presets: ['Ignored'] },
            ],
            kobold: [
                { id: 'k1', name: 'Kobold Folder', presets: ['KoboldDefault'] },
            ],
        };

        const ctx = getContext();
        const openaiGroups = ctx.presets.getGroups('openai');
        expect(openaiGroups).toEqual([
            { id: 'g1', name: 'RP', parentId: null, presets: ['ActiveUserPreset'] },
            { id: 'g2', name: 'Fantasy', parentId: 'g1', presets: ['SecondaryUserPreset'] },
        ]);

        // Default collection follows main_api ('openai')
        expect(ctx.presets.getGroups()).toEqual(openaiGroups);

        // Normalizes koboldhorde -> kobold and parentId defaults to null
        expect(ctx.presets.getGroups('koboldhorde')).toEqual([
            { id: 'k1', name: 'Kobold Folder', parentId: null, presets: ['KoboldDefault'] },
        ]);

        // Missing collection returns empty array
        expect(ctx.presets.getGroups('novel')).toEqual([]);

        // Clone safety: mutating returned objects does not mutate power_user.preset_groups
        openaiGroups[0].name = 'Mutated';
        openaiGroups[0].presets.push('Injected');
        openaiGroups.push({ id: 'extra', name: 'Extra', parentId: null, presets: [] });
        expect(state.presetGroups.openai[0].name).toBe(' RP ');
        expect(state.presetGroups.openai[0].presets).toEqual([' ActiveUserPreset ', '   ', '']);
        expect(state.presetGroups.openai).toHaveLength(4);

        // CardApp ctx mirror
        const cardCtx = buildContext({}, 'char-1', {});
        expect(cardCtx.listPresetGroups('openai')).toEqual([
            { id: 'g1', name: 'RP', parentId: null, presets: ['ActiveUserPreset'] },
            { id: 'g2', name: 'Fantasy', parentId: 'g1', presets: ['SecondaryUserPreset'] },
        ]);
        expect(cardCtx.listPresetGroups('koboldhorde')).toEqual([
            { id: 'k1', name: 'Kobold Folder', parentId: null, presets: ['KoboldDefault'] },
        ]);
        cardCtx._dispose?.();
    });
});
