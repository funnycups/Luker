/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { CC_COMMANDS } from '../../public/scripts/extensions/connection-manager/profile-normalization.js';
import { chatGPTPreferenceKey, getChatGPTPlan, readProfilePlan, restoreProfilePlan } from '../../public/scripts/chatgpt-plan.js';
import { readFileSync } from 'node:fs';

const settingsHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/settings.html', import.meta.url),
    'utf8',
);
const eventListeners = new Map();
const emittedEvents = [];
let saveSettingsResult = { ok: true };
let popupInputResult = null;
let registeredExtensionApi = null;
const slashCommands = {};

const extension_settings = {
    connectionManager: {
        profiles: [],
        selectedProfile: null,
        auxiliaryProfile: '',
        auxiliaryPreset: '',
    },
    disabledExtensions: [],
};

jest.unstable_mockModule('../../public/lib.js', () => ({
    default: {},
    lodash: {},
    Fuse: class {},
    DOMPurify: { sanitize: (val) => String(val ?? '') },
    hljs: { highlightElement: () => {}, highlightAuto: () => ({ language: 'plaintext', value: '' }) },
    localforage: {},
    Handlebars: {},
    css: {},
    Bowser: { parse: () => ({}) },
    DiffMatchPatch: class {},
    SVGInject: () => {},
    showdown: {},
    moment: () => ({ format: () => '2026-12-10' }),
    seedrandom: () => () => 0,
    Popper: {},
    droll: {},
    morphdom: () => {},
    slideToggle: () => {},
    chalk: {},
    yaml: {},
    chevrotain: {},
    gzipSync: (x) => x,
    gzip: (x, cb) => cb?.(null, x),
    sha256: () => '00',
}));

import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((name) => [name, () => {}])),
    activateSendButtons: jest.fn(),
    CONNECT_API_MAP: { openai: { selected: 'openai' }, openai_responses: { selected: 'openai', source: 'openai_responses' } },
    deactivateSendButtons: jest.fn(),
    event_types: {
        APP_READY: 'app_ready',
        SETTINGS_UPDATED: 'settings_updated',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
        PRESET_CHANGED: 'preset_changed',
        CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
        CONNECTION_PROFILE_CREATED: 'connection_profile_created',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
        CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
        MAIN_API_CHANGED: 'main_api_changed',
    },
    eventSource: {
        on: jest.fn((evt, cb) => {
            if (!eventListeners.has(evt)) eventListeners.set(evt, []);
            eventListeners.get(evt).push(cb);
        }),
        once: jest.fn(),
        emit: jest.fn(async (evt, ...args) => {
            emittedEvents.push([evt, ...args]);
        }),
    },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    main_api: 'openai',
    online_status: 'connected',
    saveSettings: jest.fn(async () => saveSettingsResult),
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    ...Object.fromEntries(['EMPTY_AUTHOR', 'ModuleWorkerWrapper', 'UNSET_VALUE', 'bootstrapExtensions', 'cancelDebouncedMetadataSave', 'deleteCharacterState', 'deleteExtension', 'deleteGlobalState', 'disableExtension', 'doDailyExtensionUpdatesCheck', 'enableExtension', 'extensionNames', 'extensionTypes', 'extension_settings', 'findExtension', 'getAuthorFromUrl', 'getCharacterState', 'getCharacterStateBatch', 'getContext', 'getExtensionApi', 'getExtensionManifest', 'getGlobalState', 'getGlobalStateBatch', 'initExtensions', 'installExtension', 'isOfficialExtension', 'loadExtensionSettings', 'openThirdPartyExtensionMenu', 'patchCharacterState', 'patchGlobalState', 'primeExtensionSettings', 'registerExtensionApi', 'renderExtensionTemplate', 'renderExtensionTemplateAsync', 'runGenerationInterceptors', 'saveMetadataDebounced', 'setCharacterState', 'setGlobalState', 'updateCharacterState', 'updateGlobalState', 'writeExtensionField', 'writeExtensionFieldBulk'].map((name) => [name, () => {}])), extension_settings,
    getContext: () => ({
        extensionSettings: extension_settings,
        registerExtensionApi: jest.fn((name, api) => {
            if (name === 'connection-manager') {
                registeredExtensionApi = api;
            }
        }),
        getExtensionApi: () => null,
    }),
    renderExtensionTemplateAsync: jest.fn(async (_mod, tpl) => {
        if (tpl === 'settings') return settingsHtml;
        return '<div></div>';
    }),
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    ...Object.fromEntries(['POPUP_RESULT', 'POPUP_TYPE', 'Popup', 'PopupUtils', 'callGenericPopup', 'fixToastrForDialogs', 'getTopmostModalLayer'].map((name) => [name, () => {}])), callGenericPopup: jest.fn(async () => popupInputResult),
    Popup: { show: { confirm: jest.fn(async () => true) } },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { INPUT: 2, TEXT: 1 },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    ...Object.fromEntries(['SlashCommand'].map((name) => [name, () => {}])), SlashCommand: class {
        static fromProps(props) { return props; }
    },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandAbortController.js', () => ({
    ...Object.fromEntries(['SlashCommandAbortController', 'SlashCommandAbortSignal'].map((name) => [name, () => {}])), SlashCommandAbortController: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ...Object.fromEntries(['ARGUMENT_TYPE', 'SlashCommandArgument', 'SlashCommandNamedArgument'].map((name) => [name, () => {}])), ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number', CLOSURE: 'closure' },
    SlashCommandArgument: class {
        static fromProps(props) { return props; }
    },
    SlashCommandNamedArgument: class {
        static fromProps(props) { return props; }
    },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    ...Object.fromEntries(['commonEnumMatchProviders', 'commonEnumProviders', 'enumIcons'].map((name) => [name, () => {}])), commonEnumProviders: new Proxy({}, { get: () => () => () => [] }),
    enumIcons: {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandDebugController.js', () => ({
    ...Object.fromEntries(['SlashCommandDebugController'].map((name) => [name, () => {}])), SlashCommandDebugController: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    ...Object.fromEntries(['SlashCommandEnumValue', 'enumTypes'].map((name) => [name, () => {}])), enumTypes: {},
    SlashCommandEnumValue: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandClosure.js', () => ({
    ...Object.fromEntries(['SlashCommandClosure'].map((name) => [name, () => {}])), SlashCommandClosure: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    ...Object.fromEntries(['PARSER_FLAG', 'SlashCommandParser'].map((name) => [name, () => {}])), SlashCommandParser: {
        commands: slashCommands,
        addCommandObject: jest.fn((cmd) => {
            slashCommands[cmd.name] = cmd;
        }),
    },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandScope.js', () => ({
    ...Object.fromEntries(['SlashCommandScope', 'SlashCommandScopeVariableExistsError', 'SlashCommandScopeVariableNotFoundError'].map((name) => [name, () => {}])), SlashCommandScope: class {},
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    ...Object.fromEntries(['PAGINATION_TEMPLATE', 'RateLimiter', 'Stopwatch', 'addLongPressEvent', 'areLookupNamesEqual', 'arraysEqual', 'blockProgrammaticFocus', 'bufferToBase64', 'buildPresetNameIndexMap', 'calculateThumbnailSize', 'canUseNegativeLookbehind', 'cancelDebounce', 'checkOverwriteExistingData', 'clamp', 'clearInfoBlock', 'collapseSpaces', 'compareIgnoreCaseAndAccents', 'convertImageFile', 'convertTextToBase64', 'convertValueType', 'copyText', 'countOccurrences', 'createThumbnail', 'createTimeout', 'debounce', 'debounceAsync', 'debouncedThrottle', 'deepMerge', 'delay', 'deleteValueByPath', 'download', 'dynamicSelect2DataViaAjax', 'ensureImageFormatSupported', 'ensurePlainObject', 'equalsIgnoreCaseAndAccents', 'escapeHtml', 'escapeRegex', 'extractAllWords', 'extractDataFromPng', 'extractTextFromEpub', 'extractTextFromHTML', 'extractTextFromMarkdown', 'extractTextFromOffice', 'extractTextFromPDF', 'fetchFa', 'fetchFaFile', 'fetchWithImportApproval', 'findCanonicalIndexInList', 'findCanonicalNameInList', 'findChar', 'findPersona', 'flashHighlight', 'focusWithoutVirtualKeyboard', 'formatTime', 'getAudioDurationFromDataURL', 'getBase64Async', 'getCallingExtensionId', 'getCharIndex', 'getCharaFilename', 'getFileBuffer', 'getFileExtension', 'getFileText', 'getFreeName', 'getImageSizeFromDataURL', 'getOrderedPresetNames', 'getReadableText', 'getSanitizedFilename', 'getSelect2OptionId', 'getSortableDelay', 'getStringHash', 'getUniqueName', 'getVideoDurationFromDataURL', 'getVideoThumbnail', 'hasAnimation', 'highlightRegex', 'humanFileSize', 'importFromExternalUrl', 'includesIgnoreCaseAndAccents', 'incrementString', 'initScrollHeight', 'isDataURL', 'isDigitsOnly', 'isElementInViewport', 'isExternalUrl', 'isFalseBoolean', 'isObject', 'isOdd', 'isSameFile', 'isSelect2ChoiceElement', 'isSubsetOf', 'isTrueBoolean', 'isUuid', 'isValidUrl', 'loadFileToDocument', 'localizePagination', 'logSlashCommandWarn', 'navigation_option', 'normalizeArray', 'normalizeLookupText', 'onlyUnique', 'onlyUniqueJson', 'paginationDropdownChangeHandler', 'parseJsonFile', 'parseStringArray', 'promptForAvatarFile', 'regexFromString', 'removeFromArray', 'renderPaginationDropdown', 'resetScrollHeight', 'resetScrollHeights', 'resolveAvatarData', 'restoreCaretPosition', 'restoreProgrammaticFocus', 'runAfterAnimation', 'sanitizeSelector', 'saveBase64AsFile', 'saveCaretPosition', 'select2ChoiceClickSubscribe', 'select2ModifyOptions', 'setDatasetProperty', 'setInfoBlock', 'setValueByPath', 'setupScrollToTop', 'shakeElement', 'shiftDownByOne', 'shiftUpByOne', 'showFontAwesomePicker', 'shuffle', 'sortByCssOrder', 'sortIgnoreCaseAndAccents', 'sortMoments', 'splitRecursive', 'stringFormat', 'stringToRange', 'supportedImageMimeTypes', 'textValueMatcher', 'throttle', 'timestampToMoment', 'toggleDrawer', 'trimSpaces', 'trimToEndSentence', 'trimToStartSentence', 'urlContentToDataUri', 'uuidv4', 'versionCompare', 'waitUntilCondition'].map((name) => [name, () => {}])),
    cancelDebounce: () => {},
    collapseSpaces: (s) => String(s ?? '').trim(),
    copyText: () => {},
    createThumbnail: async (s) => s,
    debounce: (fn) => fn,
    deepMerge: (a, b) => ({ ...a, ...b }),
    delay: async () => {},
    download: () => {},
    escapeHtml: (s) => String(s ?? ''),
    escapeRegex: (s) => String(s ?? ''),
    getCallingExtensionId: () => '',
    getCharaFilename: () => '',
    getFileText: async () => '',
    getStringHash: () => 0,
    getUniqueName: (name) => name,
    isFalseBoolean: (v) => v === 'false',
    isTrueBoolean: (v) => v === 'true',
    isValidUrl: () => true,
    onlyUnique: (v, i, a) => a.indexOf(v) === i,
    stringFormat: (s) => String(s ?? ''),
    timestampToMoment: () => ({ format: () => '' }),
    uuidv4: () => 'uuid-mock',
    waitUntilCondition: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/embed-rerank.js', () => ({
    ...Object.fromEntries(['EMBEDDING_MODE_NAME', 'RERANK_MODE_NAME', 'createEmbeddingProfileStub', 'createRerankProfileStub', 'deleteEmbeddingProfile', 'deleteRerankProfile', 'getEmbeddingProfileById', 'getEmbeddingSourceDef', 'getRerankProfileById', 'getRerankSourceDef', 'listEmbeddingProfiles', 'listEmbeddingSourceDefs', 'listRerankProfiles', 'listRerankSourceDefs', 'mountInlineProfileEditor', 'renderProfileSelect', 'upsertEmbeddingProfile', 'upsertRerankProfile'].map((name) => [name, () => {}])), createEmbeddingProfileStub: jest.fn(),
    deleteEmbeddingProfile: jest.fn(),
    createRerankProfileStub: jest.fn(),
    deleteRerankProfile: jest.fn(),
    listEmbeddingProfiles: () => [],
    listRerankProfiles: () => [],
    mountInlineProfileEditor: jest.fn(),
    renderProfileSelect: jest.fn(),
    EMBEDDING_MODE_NAME: 'embed',
    RERANK_MODE_NAME: 'rerank',
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    ...Object.fromEntries(['addLocaleData', 'applyLocale', 'createScopedI18n', 'getCurrentLocale', 'initLocales', 't', 'translate'].map((name) => [name, () => {}])),
    applyLocale: () => {},
    t: (strings, ...values) => String.raw({ raw: strings }, ...values),
    translate: (s) => s,
}));

jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    ...Object.fromEntries(['HOST_SECRET_PREFIX', 'SECRET_KEYS', 'canViewSecrets', 'checkOpenRouterAuth', 'deleteSecret', 'findSecret', 'formatSecretValueForLabel', 'getHostSecretKey', 'getSecretLabelById', 'initSecrets', 'primeSecretStateSnapshot', 'readSecretState', 'renameSecret', 'resolveSecretKey', 'rotateSecret', 'secret_state', 'updateSecretDisplay', 'writeSecret'].map((name) => [name, () => {}])),
    getSecretLabelById: () => '',
    SECRET_KEYS: { OPENAI: 'api_key_openai', CUSTOM: 'api_key_custom' },
    writeSecret: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({ getPresetManager: () => null }));
jest.unstable_mockModule('../../public/scripts/user.js', () => ({ getCurrentUserHandle: () => 'test' }));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    ...Object.fromEntries(['ADDITIONAL_PARAMETER_FIELDS', 'ChatCompletion', 'IdentifierNotFoundError', 'MINIMAX_ENDPOINT', 'Message', 'MessageCollection', 'POLLINATIONS_ENDPOINT', 'SILICONFLOW_ENDPOINT', 'TokenHandler', 'ZAI_ENDPOINT', 'applyOpenAITokenLimit', 'applyPresetBodyChangesToSettings', 'applyPresetByName', 'applyProxyProfileEntry', 'areComparableOpenAIPresetBodiesEqual', 'beginCustomConnectionTransition', 'bindCurrentChatCompletionPresetToCharacter', 'bindCustomCredential', 'captureCharacterBoundSettingsSave', 'captureCurrentCustomConnection', 'chat_completion_sources', 'clearCharacterBoundChatCompletionPreset', 'commitCustomConnection', 'connectChatCompletion', 'countAdditionalParameters', 'createGenerationParameters', 'custom_prompt_post_processing_types', 'deferSettingsSaveForCustomConnection', 'ensureOpenAIPresetHydrated', 'formatWorldInfo', 'getActiveCardBoundGhostSnapshot', 'getActiveCustomProviderId', 'getAdditionalParameters', 'getChatCompletionModel', 'getChatCompletionPreset', 'getCurrentPresetBodyForBinding', 'getCurrentProxyProfileEntry', 'getLastOpenAIGenerationId', 'getPresetApplicationPromise', 'getPromptPosition', 'getPromptRole', 'getStreamingReply', 'hasUnsavedOpenAIPresetChanges', 'hydrateOpenAIPresetData', 'initOpenAI', 'isAudioInliningSupported', 'isChatCompletionResponseEmpty', 'isCustomConnectionTransition', 'isImageInliningSupported', 'isLastOpenAIReplyPersistedByServer', 'isOpenAIConnectionPresetField', 'isReasoningSignatureSupported', 'isVideoInliningSupported', 'loadOpenAISettings', 'loadProxyPresets', 'maybeApplyCharacterBoundPreset', 'model_list', 'oai_settings', 'openai_messages_count', 'openai_setting_names', 'openai_settings', 'parseExampleIntoIndividual', 'persistCapturedCharacterBoundSettings', 'prepareOpenAIMessages', 'prepareOpenAIPresetSettings', 'promptManager', 'proxies', 'reasoning_effort_types', 'refreshCharacterBoundPresetCache', 'refreshCharacterBoundPresetRuntimeBody', 'refreshCustomConnection', 'renderAdditionalParametersSummary', 'restoreCustomConnection', 'saveOpenAIPreset', 'selectCustomProvider', 'selected_proxy', 'sendOpenAIRequest', 'setAdditionalParameters', 'setOpenAIMessageExamples', 'setOpenAIMessages', 'settingsToUpdate', 'setupChatCompletionPromptManager', 'stripOpenAIConnectionFieldsFromPreset', 'syncSavedCharacterBoundPreset', 'tool_reasoning_modes', 'tryParseStreamingError', 'updateReverseProxyConflictWarning', 'verbosity_levels', 'whenChatCompletionModelListReady'].map((name) => [name, () => {}])),
    applyProxyProfileEntry: jest.fn(),
    chat_completion_sources: { OPENAI: 'openai', OPENAI_RESPONSES: 'openai_responses', CUSTOM: 'custom', CLAUDE: 'claude', OPENROUTER: 'openrouter' },
    getCurrentProxyProfileEntry: () => ({ name: '', url: '', password: '' }),
    oai_settings: { chat_completion_source: 'openai', reverse_proxy: '', base_url: '', proxy_password: '' },
    proxies: [],
    updateReverseProxyConflictWarning: jest.fn(),
    whenChatCompletionModelListReady: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../../public/scripts/undo-toast.js', () => ({
    ...Object.fromEntries(['DEFAULT_UNDO_TOAST_WINDOW_MS', 'showUndoToast'].map((name) => [name, () => {}])), showUndoToast: jest.fn(),
}));
jest.unstable_mockModule('/scripts/power-user.js', () => ({
    ...Object.fromEntries(['MAX_CONTEXT_DEFAULT', 'MAX_RESPONSE_DEFAULT', 'addEphemeralStoppingString', 'applyMessageNotificationPreference', 'applyMobileKeepAliveChoice', 'applyPowerUserSettings', 'applyStylePins', 'chat_styles', 'clearMessageProgressNotification', 'collapseNewlines', 'context_presets', 'deleteUserTheme', 'deleteUserThemes', 'doRandomChat', 'ensureAllContextPresetsHydrated', 'ensureMessageNotificationPermission', 'fixMarkdown', 'flushEphemeralStoppingStrings', 'forceCharacterEditorTokenize', 'fuzzySearchCharacters', 'fuzzySearchGroups', 'fuzzySearchPersonas', 'fuzzySearchTags', 'fuzzySearchWorldInfo', 'generatedTextFiltered', 'getActiveTheme', 'getContextSettings', 'getCustomStoppingStrings', 'getNotificationEnvironment', 'getThemeObject', 'isOnboardingCompleted', 'listThemes', 'loadMovingUIState', 'loadPowerUserSettings', 'markOnboardingCompleted', 'notifyMessageComplete', 'notifyMessageFailure', 'notifyMessageProgressStart', 'performFuzzySearch', 'persona_description_positions', 'playMessageSound', 'power_user', 'registerDebugFunction', 'renameUserTheme', 'renderStoryString', 'resetMovableStyles', 'restoreDeletedThemes', 'scopedKeepAliveShouldHold', 'send_on_enter_options', 'sortEntitiesList', 'syncMessageNotificationUi', 'syncMobileKeepAliveUi', 'syncNativeSystemBarsColor', 'syncPipReopenBanner', 'toastPositionClasses'].map((name) => [name, () => {}])),
    fuzzySearchCharacters: () => [],
    fuzzySearchGroups: () => [],
    fuzzySearchPersonas: () => [],
    fuzzySearchTags: () => [],
    fuzzySearchWorldInfo: () => [],
    performFuzzySearch: () => [],
    power_user: {},
}));
jest.unstable_mockModule('/scripts/streaming-display.js', () => ({
    ...Object.fromEntries(['StreamingDisplay'].map((name) => [name, () => {}])), StreamingDisplay: class {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    ...Object.fromEntries(['ConnectionManagerRequestService', 'countWebLlmTokens', 'generateWebLlmChatPrompt', 'getMultimodalCaption', 'getWebLlmContextSize', 'isWebLlmSupported'].map((name) => [name, () => {}])), ConnectionManagerRequestService: {},
}));
jest.unstable_mockModule('/scripts/reasoning.js', () => ({
    ...Object.fromEntries(['DEFAULT_REASONING_TEMPLATE', 'PromptReasoning', 'ReasoningHandler', 'ReasoningState', 'ReasoningType', 'clearNativeReplayBlocks', 'ensureAllReasoningTemplatesHydrated', 'extractNativeTurnFromData', 'extractReasoningBlocksFromData', 'extractReasoningDetailsFromData', 'extractReasoningFromData', 'extractReasoningSignatureFromData', 'formatReasoning', 'getReasoningTemplateByName', 'initReasoning', 'isHiddenReasoningModel', 'loadReasoningTemplates', 'parseReasoningFromString', 'parseReasoningInSwipes', 'reasoning_templates', 'registerReasoningSlashCommands', 'removeReasoningFromString', 'updateReasoningUI'].map((name) => [name, () => {}])), formatReasoning: (v) => v,
}));
jest.unstable_mockModule('../../public/scripts/lens-shared/behavior-summary.js', () => ({
    ...Object.fromEntries(['createBehaviorSummary', 'createExternalFieldFocuser', 'mountBehaviorSummary', 'renderTemplateParts', 'summaryModelToLines'].map((name) => [name, () => {}])), createExternalFieldFocuser: () => () => {},
    mountBehaviorSummary: () => ({ refresh: () => {}, destroy: () => {} }),
}));

const changeHandlers = new WeakMap();
function makeJQueryWrapper(target) {
    if (typeof target === 'string' && target.trim().startsWith('<')) {
        const tpl = document.createElement('template');
        tpl.innerHTML = target.trim();
        const root = tpl.content.firstElementChild || document.createElement('div');
        return makeJQueryWrapper(root);
    }
    const el = typeof target === 'string' ? document.querySelector(target) : target;
    return {
        on(evt, handler) {
            if (el && evt === 'change') {
                changeHandlers.set(el, handler);
            }
            return this;
        },
        val(v) {
            if (arguments.length === 0) return el?.value ?? '';
            if (el) el.value = v;
            return this;
        },
        toggle() {
            return this;
        },
        data() {
            return undefined;
        },
        trigger() {
            return this;
        },
        find() {
            return {
                map() {
                    return { get: () => [] };
                },
            };
        },
    };
}
globalThis.$ = makeJQueryWrapper;
globalThis.jQuery = makeJQueryWrapper;
globalThis.toastr = {
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
};

const { oai_settings } = await import('../../public/scripts/openai.js');
const { init } = await import('../../public/scripts/extensions/connection-manager/index.js');

describe('ChatGPT connection profile lifecycle', () => {
    beforeEach(async () => {
        oai_settings.chat_completion_source = 'openai';
        localStorage.clear();
        document.body.innerHTML = '<div id="API-status-top"></div><div id="rm_api_block"></div>';
        emittedEvents.length = 0;
        eventListeners.clear();
        registeredExtensionApi = null;
        saveSettingsResult = { ok: true };
        popupInputResult = null;

        for (const key of Object.keys(slashCommands)) {
            delete slashCommands[key];
        }
        for (const cmd of new Set(CC_COMMANDS)) {
            slashCommands[cmd] = { callback: jest.fn(async () => '') };
        }

        extension_settings.connectionManager = {
            _proxyToBaseUrlMigrated: true,
            profiles: [
                {
                    id: 'prof-main',
                    name: 'Main Profile',
                    mode: 'cc',
                    api: 'openai',
                    model: 'gpt-5',
                },
                {
                    id: 'prof-aux',
                    name: 'Aux Worker',
                    mode: 'cc',
                    api: 'openai',
                    model: 'gpt-5-mini',
                },
                {
                    id: 'prof-third',
                    name: 'Third Profile',
                    mode: 'cc',
                    api: 'openai',
                    model: 'gpt-4.1',
                },
            ],
            selectedProfile: 'prof-aux',
            auxiliaryProfile: 'Aux Worker',
            auxiliaryPreset: '',
        };

        await init();
    });

    test('creating, switching, reloading and updating Responses profiles keeps plans separate from API keys', async () => {
        oai_settings.chat_completion_source = 'openai_responses';
        const cm = extension_settings.connectionManager;
        const initialKey = chatGPTPreferenceKey('test', cm.selectedProfile);
        localStorage.setItem(initialKey, 'enabled');
        localStorage.setItem(initialKey + '.model', 'gpt-plan');
        slashCommands['secret-id'].callback.mockResolvedValue('manual-key');
        slashCommands['api-url'].callback.mockResolvedValue('https://other.invalid');
        slashCommands.model.callback.mockResolvedValue('manual-model');
        expect(await slashCommands['profile-create'].callback({}, 'Plan')).toBe('Plan');
        const saved = cm.profiles.find(p => p.name === 'Plan');
        const key = chatGPTPreferenceKey('test', saved.id);
        expect(saved).toMatchObject({ api: 'openai_responses', 'responses-auth': 'chatgpt', model: 'gpt-plan' });
        expect(saved).not.toHaveProperty('secret-id');
        expect(saved).not.toHaveProperty('api-url');
        expect(getChatGPTPlan(key)).toEqual({ model: 'gpt-plan' });
        expect(emittedEvents).toContainEqual(['connection_profile_loaded', 'Plan']);
        const manual = cm.profiles[0];
        Object.assign(manual, { api: 'openai_responses', 'responses-auth': 'api_key', model: 'manual-model' });
        const manualKey = chatGPTPreferenceKey('test', manual.id);
        localStorage.setItem(manualKey, 'enabled');
        await registeredExtensionApi.selectMainProfile(manual.id);
        expect(getChatGPTPlan(manualKey)).toBeNull();
        localStorage.clear();
        expect(readProfilePlan(key, saved)).toEqual({ model: 'gpt-plan' });
        await registeredExtensionApi.selectMainProfile(saved.id);
        expect(getChatGPTPlan(key)).toEqual({ model: 'gpt-plan' });
        localStorage.setItem(key, 'disabled');
        await slashCommands['profile-update'].callback({});
        expect(saved).toMatchObject({ 'responses-auth': 'api_key', model: 'manual-model', 'secret-id': 'manual-key' });
        localStorage.setItem(key, 'enabled');
        expect(readProfilePlan(key, saved)).toBeNull();
        await slashCommands['profile-update'].callback({});
        expect(saved['responses-auth']).toBe('chatgpt');
        expect(saved).not.toHaveProperty('secret-id');
        localStorage.clear();
        restoreProfilePlan(key, JSON.parse(JSON.stringify(saved)));
        expect(getChatGPTPlan(key)).toEqual({ model: 'gpt-plan' });
        expect(registeredExtensionApi.getState().profiles.find(p => p.id === saved.id).responsesAuth).toBe('chatgpt');
        expect(registeredExtensionApi.getQuickProviderCatalog('chat').find(p => p.id === 'openai_responses').supportsChatGPTPlan).toBe(true);
    });
});
