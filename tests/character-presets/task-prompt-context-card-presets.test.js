/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as libStub from '../util/lib-stub.js';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';
import { encodeCardBoundOptionValue, getPresetRegexAllowKey } from '../../public/scripts/lib/preset-ref-codec.js';
import { createRegexEngine } from '../../public/scripts/extensions/regex/engine-core.js';

const cardOnlyRegexScript = {
    id: 'card-only-rx',
    scriptName: 'CardOnlyRx',
    findRegex: 'foo',
    replaceString: 'bar',
    placement: [2],
    disabled: false,
    markdownOnly: false,
    promptOnly: false,
    runOnEdit: false,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
    trimStrings: [],
};

const cardSharedRegexScript = {
    id: 'card-shared-rx',
    scriptName: 'CardSharedRx',
    findRegex: 'alpha',
    replaceString: 'beta',
    placement: [2],
    disabled: false,
    markdownOnly: false,
    promptOnly: false,
    runOnEdit: false,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
    trimStrings: [],
};

const globalSharedRegexScript = {
    id: 'global-shared-rx',
    scriptName: 'GlobalSharedRx',
    findRegex: 'x',
    replaceString: 'y',
    placement: [2],
    disabled: false,
    markdownOnly: false,
    promptOnly: false,
    runOnEdit: false,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
    trimStrings: [],
};

const cardOnlyPresetBody = {
    temperature: 0.25,
    prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'CardOnly Prompt' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    extensions: { regex_scripts: [cardOnlyRegexScript] },
};

const cardSharedPresetBody = {
    temperature: 0.35,
    prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Card Shared Prompt' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    extensions: { regex_scripts: [cardSharedRegexScript] },
};

const globalSharedPresetBody = {
    temperature: 0.85,
    prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Global Shared Prompt' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    extensions: { regex_scripts: [globalSharedRegexScript] },
};

const state = {
    characters: [],
    thisChid: 0,
    openAiSelected: 'Shared',
    userPresetNames: ['Shared'],
    userPresetBodies: {
        Shared: structuredClone(globalSharedPresetBody),
    },
    oaiSettings: {
        temperature: 0.99,
        prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Live Main RP Prompt' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        extensions: {},
    },
    extensionSettings: {
        disabledExtensions: [],
        regex: [],
        character_allowed_regex: [],
        preset_allowed_regex: { openai: [] },
    },
    ensurePresetHydratedCalls: [],
};

const mockOpenAiPresetManager = {
    getAllPresets: () => [...state.userPresetNames],
    getPresetList: () => ({
        preset_names: Object.fromEntries(state.userPresetNames.map((name, i) => [name, i])),
        presets: state.userPresetNames.map((name) => state.userPresetBodies[name]),
    }),
    getPresetListRaw: () => ({
        preset_names: Object.fromEntries(state.userPresetNames.map((name, i) => [name, i])),
        presets: state.userPresetNames.map((name) => state.userPresetBodies[name]),
    }),
    getSelectedPresetName: () => state.openAiSelected,
    getStoredPreset: (name) => (state.userPresetBodies[name] ? structuredClone(state.userPresetBodies[name]) : undefined),
    getPresetSettings: () => structuredClone(state.oaiSettings),
    getCompletionPresetByName: (name) => (state.userPresetBodies[name] ? structuredClone(state.userPresetBodies[name]) : undefined),
    ensurePresetHydrated: jest.fn(async (name) => {
        state.ensurePresetHydratedCalls.push(name);
        return state.userPresetBodies[name] ?? null;
    }),
};

const realRegexEngine = createRegexEngine({
    getCharacters: () => state.characters,
    getThisChid: () => state.thisChid,
    getExtensionSettings: () => state.extensionSettings,
    saveSettingsDebounced: jest.fn(),
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
    writeExtensionField: jest.fn(async () => true),
    getPresetManager: () => mockOpenAiPresetManager,
    regexFromString: (s) => new RegExp(s),
    isRegexScriptPaused: () => false,
    recordRegexExecution: jest.fn(),
    resetRegexScriptState: jest.fn(),
});

const captureRegexScriptsSpy = jest.fn((args) => realRegexEngine.captureRegexScripts(args));

jest.unstable_mockModule('../../public/lib.js', () => libStub);
jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    getPresetManager: () => mockOpenAiPresetManager,
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((name) => [name, () => {}])),
    get characters() { return state.characters; },
    get this_chid() { return state.thisChid; },
    chat: [],
    chat_metadata: {},
    CONNECT_API_MAP: {},
    create_save: {},
    event_types: {},
    eventSource: { on: () => {}, off: () => {}, emit: () => {}, once: () => {} },
    extension_prompts: {},
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    getCurrentChatId: () => 'chat-1',
    getRequestHeaders: () => ({}),
    main_api: 'openai',
    max_context: 4096,
    menu_type: '',
    messageFormatting: (s) => String(s ?? ''),
    name1: 'User',
    name2: 'Alice',
    online_status: 'no_connection',
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
    getCharacterCardFields: () => ({}),
    baseChatReplace: (s) => String(s ?? ''),
    getMaxContextTokens: () => 4096,
    getMaxPromptTokens: () => 3072,
    getMaxResponseTokens: () => 512,
    parseMesExamples: () => [],
    converter: { makeHtml: (s) => String(s ?? '') },
    settingsReady: true,
    wasFirstRunAtBoot: () => false,
    registerStartupOnboardingPrompt: () => () => {},
    completeOnboardingPrompt: () => Promise.resolve({ ok: true, persisted: true }),
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    writeExtensionField: async () => true,
    writeExtensionFieldBulk: async () => {},
    extensionNames: [],
    get extension_settings() { return state.extensionSettings; },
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
jest.unstable_mockModule('../../public/scripts/preset-persistence.js', () => ({
    persistPreset: async ({ name }) => ({ ok: true, data: { name } }),
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    getActiveCustomProviderId: () => '',
    getChatCompletionModel: () => 'test-model',
    selectCustomProvider: async () => false,
    get oai_settings() { return state.oaiSettings; },
    get openai_settings() { return state.userPresetNames.map((n) => state.userPresetBodies[n]); },
    get openai_setting_names() { return Object.fromEntries(state.userPresetNames.map((n, i) => [n, i])); },
    sendOpenAIRequest: () => Promise.resolve(''),
    proxies: [],
    ZAI_ENDPOINT: '',
    stripOpenAIConnectionFieldsFromPreset: (p) => (p && typeof p === 'object' ? { ...p } : p),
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
jest.unstable_mockModule('../../public/scripts/lib/edits/index.js', () => nsStub());
jest.unstable_mockModule('../../public/scripts/iteration-library/index.js', () => nsStub());
jest.unstable_mockModule('../../public/scripts/lib/luker-tabs.js', () => nsStub());
jest.unstable_mockModule('../../public/scripts/lib/field-help.js', () => nsStub());
jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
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
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    addLocaleData: () => {},
    createScopedI18n: () => ({ t: (k) => k }),
    getCurrentLocale: () => 'en-US',
    t: (k) => k,
    translate: (k) => k,
}));
jest.unstable_mockModule('../../public/scripts/loader.js', () => ({ hideLoader: () => {}, showLoader: () => {} }));
jest.unstable_mockModule('../../public/scripts/action-loader.js', () => ({ loader: {} }));
jest.unstable_mockModule('../../public/scripts/macros.js', () => ({ MacrosParser: { registerMacro: () => {}, unregisterMacro: () => {} } }));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    callGenericPopup: () => Promise.resolve(''),
    Popup: class {},
    POPUP_RESULT: { CANCELLED: 0, AFFIRMATIVE: 1 },
    POPUP_TYPE: { DISPLAY: 0 },
    PopupUtils: { BuildTextWithHeader: (header, text) => `${header}\n${text ?? ''}` },
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    power_user: {
        instruct: { enabled: false },
        context: {},
        sysprompt: { enabled: false },
        reasoning: {},
        preset_groups: {},
    },
    registerDebugFunction: () => {},
    performFuzzySearch: () => [],
    listThemes: () => [],
    getActiveTheme: () => null,
    deleteUserTheme: async () => ({ deleted: true }),
    renameUserTheme: async () => ({ renamed: true }),
    deleteUserThemes: async () => ({ removed: [], failed: [] }),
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
jest.unstable_mockModule('../../public/scripts/personas.js', () => ({
    getDedicatedPersonaEntriesFromCharacter: () => null,
    setCharacterDedicatedPersonaEntries: async () => {},
}));
jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    humanizedDateTime: () => '',
    isMobile: () => false,
    shouldSendOnEnter: () => true,
}));
jest.unstable_mockModule('../../public/scripts/scrapers.js', () => ({ ScraperManager: { registerDataBankScraper: () => {} } }));
jest.unstable_mockModule('../../public/scripts/slash-commands.js', () => ({
    executeSlashCommands: () => Promise.resolve({}),
    executeSlashCommandsWithOptions: () => Promise.resolve({}),
    registerSlashCommand: () => {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({ SlashCommand: class {} }));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {},
    SlashCommandArgument: class {},
    SlashCommandNamedArgument: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({ SlashCommandEnumValue: class {} }));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({ SlashCommandParser: { addCommandObject: () => {} } }));
jest.unstable_mockModule('../../public/scripts/tags.js', () => ({ tag_map: {}, tags: [], importTags: () => {} }));
jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    getTextGenServer: () => '',
    getTextGenGenerationData: () => ({}),
    textgenerationwebui_settings: {},
    textgen_types: {},
    textgenerationwebui_banned_in_macros: [],
}));
jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    tokenizers: {},
    tokenizer_settings: {},
    getTextTokens: () => [],
    getTokenCount: () => 0,
    getTokenCountAsync: async () => 0,
    getTokenizerModel: () => '',
}));
jest.unstable_mockModule('../../public/scripts/tool-calling.js', () => ({
    ToolManager: { registerFunctionTool: () => {}, unregisterFunctionTool: () => {}, isToolCallingSupported: () => false, canPerformToolCalls: () => false },
}));
jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({ accountStorage: {} }));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    areLookupNamesEqual: (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase(),
    getCallingExtensionId: () => '',
    findCanonicalNameInList: (list, name) => {
        const cleaned = String(name ?? '').trim().toLowerCase();
        if (!cleaned || !Array.isArray(list)) return '';
        return list.find((n) => String(n ?? '').trim().toLowerCase() === cleaned) || '';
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
jest.unstable_mockModule('../../public/scripts/variables.js', () => ({
    addGlobalVariable: () => {},
    addLocalVariable: () => {},
    decrementGlobalVariable: () => {},
    decrementLocalVariable: () => {},
    deleteGlobalVariable: () => {},
    deleteLocalVariable: () => {},
    existsGlobalVariable: () => false,
    existsLocalVariable: () => false,
    getGlobalVariable: () => null,
    getLocalVariable: () => null,
    incrementGlobalVariable: () => {},
    incrementLocalVariable: () => {},
    popLocalVariable: () => null,
    pushLocalVariable: () => {},
    setGlobalVariable: () => {},
    setLocalVariable: () => {},
}));
jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    convertCharacterBook: () => ({}),
    getWorldInfoPrompt: () => Promise.resolve(''),
    loadWorldInfo: () => Promise.resolve({}),
    loadWorldInfoBatch: () => Promise.resolve({}),
    reloadEditor: () => {},
    replaceWorldBookEntries: jest.fn(),
    saveWorldInfo: () => Promise.resolve(),
    updateWorldInfoList: () => Promise.resolve(),
    wi_anchor_position: {},
    world_info_position: {},
    world_names: [],
    getCharaAuxWorlds: () => [],
    createNewWorldInfo: () => Promise.resolve(),
    importEmbeddedWorldInfo: () => Promise.resolve(),
    charUpdatePrimaryWorld: () => Promise.resolve(),
    getCharacterEmbeddedWorld: () => null,
    newWorldInfoEntryTemplate: () => ({}),
    createWorldInfoEntry: () => Promise.resolve(),
    setWorldInfoButtonClass: () => {},
    setGlobalWorldInfoSelection: () => {},
    deleteWorldInfoEntry: () => Promise.resolve(),
    deleteWorldInfo: () => Promise.resolve(),
    deleteWorldInfoWithUndo: () => Promise.resolve(false),
    selected_world_info: [],
    getChatWorldInfoNames: () => [],
    setChatWorldInfoSelection: () => {},
    getSortedEntries: () => Promise.resolve([]),
}));
jest.unstable_mockModule('../../public/scripts/custom-request.js', () => ({ ChatCompletionService: {}, TextCompletionService: {} }));
jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({ ConnectionManagerRequestService: {} }));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
    resolveChatCompletionRequestProfile: () => ({ requestApi: 'openai', apiSettingsOverride: null }),
}));
jest.unstable_mockModule('../../public/scripts/reasoning.js', () => ({
    updateReasoningUI: () => {},
    parseReasoningFromString: () => ({ reasoning: '', content: '' }),
    getReasoningTemplateByName: () => null,
    removeReasoningFromString: (s) => String(s ?? ''),
}));
jest.unstable_mockModule('../../public/scripts/constants.js', () => ({
    IGNORE_SYMBOL: Symbol('IGNORE'),
    inject_ids: { CUSTOM_WI_OUTLET: (n) => `wi_outlet_${n}` },
}));
jest.unstable_mockModule('../../public/scripts/macros/macro-system.js', () => ({
    macros: { register: () => {}, registry: { unregisterMacro: () => {} } },
}));
jest.unstable_mockModule('../../public/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s) => String(s ?? ''),
    regex_placement: { WORLD_INFO: 0 },
    captureRegexScripts: (...args) => captureRegexScriptsSpy(...args),
}));
jest.unstable_mockModule('../../public/scripts/messages.js', () => ({
    addMessages: () => {},
    updateMessages: () => {},
    deleteMessages: () => {},
    getMessage: () => null,
    getMessageCount: () => 0,
}));
jest.unstable_mockModule('../../public/scripts/floor-state.js', () => ({ createFloorState: () => ({}), invalidateFloorStateCache: () => {} }));
jest.unstable_mockModule('../../public/scripts/message-takeover.js', () => ({ createMessageEditorHandle: () => null, TakeoverError: class extends Error {} }));
jest.unstable_mockModule('../../public/scripts/horde.js', () => ({ generateHorde: () => Promise.resolve('') }));
jest.unstable_mockModule('../../public/scripts/kai-settings.js', () => ({
    getKoboldGenerationData: () => ({}),
    kai_settings: {},
    koboldai_settings: {},
    koboldai_setting_names: {},
}));
jest.unstable_mockModule('../../public/scripts/nai-settings.js', () => ({
    getNovelGenerationData: () => ({}),
    nai_settings: {},
    novelai_settings: {},
    novelai_setting_names: {},
}));
jest.unstable_mockModule('../../public/scripts/instruct-mode.js', () => ({ formatInstructModeExamples: () => [] }));
jest.unstable_mockModule('../../public/scripts/skills/api.js', () => ({ skillsApi: {} }));
jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    HOST_SECRET_PREFIX: 'host:',
    SECRET_KEYS: {},
    getHostSecretKey: (h) => `host:${h}`,
    secret_state: {},
}));
jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({ EmbeddingService: class {} }));
jest.unstable_mockModule('../../public/scripts/user.js', () => ({ accountsEnabled: false, currentUser: null }));

const origLuker = globalThis.Luker;
const { CURRENT_PRESET_SENTINEL } = await import('../../public/scripts/lib/builtin-presets.js');
const { getContext } = await import('../../public/scripts/st-context.js');
globalThis.Luker = { getContext };

describe('captureTaskPromptContext card-bound preset resolution and regex origin authorization', () => {
    beforeEach(() => {
        state.characters.splice(0, state.characters.length, {
            avatar: 'Alice.png',
            name: 'Alice',
            data: {
                extensions: {
                    luker: {
                        chat_completion_preset: {
                            presets: [
                                { name: 'CardOnly', preset: structuredClone(cardOnlyPresetBody) },
                                { name: 'Shared', preset: structuredClone(cardSharedPresetBody) },
                            ],
                            defaultPresetName: 'CardOnly',
                        },
                    },
                },
            },
        });
        state.thisChid = 0;
        state.openAiSelected = 'Shared';
        state.userPresetNames = ['Shared'];
        state.userPresetBodies = { Shared: structuredClone(globalSharedPresetBody) };
        state.extensionSettings.preset_allowed_regex = { openai: [] };
        state.ensurePresetHydratedCalls = [];
        captureRegexScriptsSpy.mockClear();
        document.body.innerHTML = '<select id="settings_preset_openai"><option value="Shared" selected>Shared</option></select>';
    });

    afterAll(() => {
        globalThis.Luker = origLuker;
    });

    test('resolves explicit card-bound preset by name and encoded option value, forwards real character origin to captureRegexScripts, and enforces origin-isolated allowlist', async () => {
        const ctx = getContext();

        // Global 'Shared' allowlist entry must NOT authorize Alice's card-bound 'Shared' preset.
        state.extensionSettings.preset_allowed_regex = { openai: ['Shared'] };
        const unauthorizedShared = await ctx.captureTaskPromptContext({
            scope: 'preset',
            llmPresetName: 'Shared',
        });
        expect(unauthorizedShared.envelope.presetRefs.completion).toBe('Shared');
        expect(unauthorizedShared.envelope.presetOrigins.completion).toEqual({ kind: 'character', avatar: 'Alice.png' });
        expect(unauthorizedShared.envelope.promptCore.completion.prompts[0].content).toBe('Card Shared Prompt');
        expect(unauthorizedShared.regexScripts).toEqual([]);
        expect(state.ensurePresetHydratedCalls).toEqual([]);
        expect(captureRegexScriptsSpy.mock.calls[0][0].preset.origin).toEqual({ kind: 'character', avatar: 'Alice.png' });

        // Authorizing Alice's card-bound 'CardOnly' collects its regex scripts via both plain name and encoded value.
        const cardOnlyAllowKey = getPresetRegexAllowKey('CardOnly', { kind: 'character', avatar: 'Alice.png' });
        state.extensionSettings.preset_allowed_regex = { openai: [cardOnlyAllowKey] };

        for (const refInput of ['CardOnly', encodeCardBoundOptionValue('Alice.png', 'CardOnly')]) {
            const captured = await ctx.captureTaskPromptContext({
                scope: 'preset',
                llmPresetName: refInput,
            });
            expect(captured.envelope.presetRefs.completion).toBe('CardOnly');
            expect(captured.envelope.presetOrigins.completion).toEqual({ kind: 'character', avatar: 'Alice.png' });
            expect(captured.envelope.promptCore.completion.prompts[0].content).toBe('CardOnly Prompt');
            expect(captured.regexScripts.map((s) => s.id)).toEqual(['card-only-rx']);
        }
    });

    test('resolves currently selected card-bound preset when llmPresetName is empty or CURRENT_PRESET_SENTINEL', async () => {
        const ctx = getContext();
        const select = document.querySelector('#settings_preset_openai');
        const cardOpt = document.createElement('option');
        cardOpt.value = encodeCardBoundOptionValue('Alice.png', 'CardOnly');
        cardOpt.textContent = 'CardOnly';
        select.appendChild(cardOpt);
        select.value = cardOpt.value;

        const cardOnlyAllowKey = getPresetRegexAllowKey('CardOnly', { kind: 'character', avatar: 'Alice.png' });
        state.extensionSettings.preset_allowed_regex = { openai: [cardOnlyAllowKey] };

        for (const input of ['', CURRENT_PRESET_SENTINEL]) {
            const captured = await ctx.captureTaskPromptContext({
                scope: 'preset',
                llmPresetName: input,
            });
            expect(captured.envelope.presetRefs.completion).toBe('CardOnly');
            expect(captured.envelope.presetOrigins.completion).toEqual({ kind: 'character', avatar: 'Alice.png' });
            expect(captured.envelope.promptCore.completion.prompts[0].content).toBe('CardOnly Prompt');
            expect(captured.regexScripts.map((s) => s.id)).toEqual(['card-only-rx']);
        }
    });

    test('throws when an explicit preset name is missing instead of silently falling back to live RP settings', async () => {
        const ctx = getContext();
        await expect(ctx.captureTaskPromptContext({
            scope: 'preset',
            llmPresetName: 'DeletedPreset',
        })).rejects.toThrow('Prompt preset "DeletedPreset" was not found for "openai".');
    });
});
