/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { CC_COMMANDS } from '../../public/scripts/extensions/connection-manager/profile-normalization.js';

const settingsHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/settings.html', import.meta.url),
    'utf8',
);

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
const oai_settings = {
    chat_completion_source: 'custom',
    base_url: '',
    custom_url: '',
    custom_include_headers: '',
    reverse_proxy: '',
    proxy_password: '',
    function_calling_plain_text: false,
    function_calling_plain_text_error_retry: false,
    function_calling_plain_text_error_retry_max_attempts: 3,
    claude_enable_system_prompt_cache: false,
    claude_extended_ttl: false,
    claude_caching_at_depth: -1,
    gemini_enable_system_prompt_cache: false,
    gemini_enable_history_cache: false,
    gemini_cache_keep_recent_turns: 2,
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
    moment: () => ({ format: () => '2026-12-20' }),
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
    CONNECT_API_MAP: {
        openai: { selected: 'openai', button: '#api_button_openai', source: 'openai' },
        custom: { selected: 'openai', button: '#api_button_openai', source: 'custom' },
    },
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
        on: jest.fn(),
        once: jest.fn(),
        emit: jest.fn(async () => {}),
    },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    main_api: 'openai',
    online_status: 'connected',
    saveSettings: jest.fn(async () => ({ ok: true })),
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    ...Object.fromEntries(['EMPTY_AUTHOR', 'ModuleWorkerWrapper', 'UNSET_VALUE', 'bootstrapExtensions', 'cancelDebouncedMetadataSave', 'deleteCharacterState', 'deleteExtension', 'deleteGlobalState', 'disableExtension', 'doDailyExtensionUpdatesCheck', 'enableExtension', 'extensionNames', 'extensionTypes', 'extension_settings', 'findExtension', 'getAuthorFromUrl', 'getCharacterState', 'getCharacterStateBatch', 'getContext', 'getExtensionApi', 'getExtensionManifest', 'getGlobalState', 'getGlobalStateBatch', 'initExtensions', 'installExtension', 'isOfficialExtension', 'loadExtensionSettings', 'openThirdPartyExtensionMenu', 'patchCharacterState', 'patchGlobalState', 'primeExtensionSettings', 'registerExtensionApi', 'renderExtensionTemplate', 'renderExtensionTemplateAsync', 'runGenerationInterceptors', 'saveMetadataDebounced', 'setCharacterState', 'setGlobalState', 'updateCharacterState', 'updateGlobalState', 'writeExtensionField', 'writeExtensionFieldBulk'].map((name) => [name, () => {}])), extension_settings,
    getContext: () => ({
        extensionSettings: extension_settings,
        registerExtensionApi: jest.fn(),
        getExtensionApi: () => null,
    }),
    renderExtensionTemplateAsync: jest.fn(async (_mod, tpl) => (tpl === 'settings' ? settingsHtml : '<div></div>')),
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    ...Object.fromEntries(['POPUP_RESULT', 'POPUP_TYPE', 'Popup', 'PopupUtils', 'callGenericPopup', 'fixToastrForDialogs', 'getTopmostModalLayer'].map((name) => [name, () => {}])), callGenericPopup: jest.fn(async () => null),
    Popup: { show: { confirm: jest.fn(async () => true) } },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { INPUT: 2, TEXT: 1 },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    ...Object.fromEntries(['SlashCommand'].map((name) => [name, () => {}])), SlashCommand: class { static fromProps(props) { return props; } },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandAbortController.js', () => ({
    ...Object.fromEntries(['SlashCommandAbortController', 'SlashCommandAbortSignal'].map((name) => [name, () => {}])), SlashCommandAbortController: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ...Object.fromEntries(['ARGUMENT_TYPE', 'SlashCommandArgument', 'SlashCommandNamedArgument'].map((name) => [name, () => {}])), ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number', CLOSURE: 'closure' },
    SlashCommandArgument: class { static fromProps(props) { return props; } },
    SlashCommandNamedArgument: class { static fromProps(props) { return props; } },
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
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    ...Object.fromEntries(['ADDITIONAL_PARAMETER_FIELDS', 'ChatCompletion', 'IdentifierNotFoundError', 'MINIMAX_ENDPOINT', 'Message', 'MessageCollection', 'POLLINATIONS_ENDPOINT', 'SILICONFLOW_ENDPOINT', 'TokenHandler', 'ZAI_ENDPOINT', 'applyOpenAITokenLimit', 'applyPresetBodyChangesToSettings', 'applyPresetByName', 'applyProxyProfileEntry', 'areComparableOpenAIPresetBodiesEqual', 'beginCustomConnectionTransition', 'bindCurrentChatCompletionPresetToCharacter', 'bindCustomCredential', 'captureCharacterBoundSettingsSave', 'captureCurrentCustomConnection', 'chat_completion_sources', 'clearCharacterBoundChatCompletionPreset', 'commitCustomConnection', 'connectChatCompletion', 'countAdditionalParameters', 'createGenerationParameters', 'custom_prompt_post_processing_types', 'deferSettingsSaveForCustomConnection', 'ensureOpenAIPresetHydrated', 'formatWorldInfo', 'getActiveCardBoundGhostSnapshot', 'getActiveCustomProviderId', 'getAdditionalParameters', 'getChatCompletionModel', 'getChatCompletionPreset', 'getCurrentPresetBodyForBinding', 'getCurrentProxyProfileEntry', 'getLastOpenAIGenerationId', 'getPresetApplicationPromise', 'getPromptPosition', 'getPromptRole', 'getStreamingReply', 'hasUnsavedOpenAIPresetChanges', 'hydrateOpenAIPresetData', 'initOpenAI', 'isAudioInliningSupported', 'isChatCompletionResponseEmpty', 'isCustomConnectionTransition', 'isImageInliningSupported', 'isLastOpenAIReplyPersistedByServer', 'isOpenAIConnectionPresetField', 'isReasoningSignatureSupported', 'isVideoInliningSupported', 'loadOpenAISettings', 'loadProxyPresets', 'maybeApplyCharacterBoundPreset', 'model_list', 'oai_settings', 'openai_messages_count', 'openai_setting_names', 'openai_settings', 'parseExampleIntoIndividual', 'persistCapturedCharacterBoundSettings', 'prepareOpenAIMessages', 'prepareOpenAIPresetSettings', 'promptManager', 'proxies', 'reasoning_effort_types', 'refreshCharacterBoundPresetCache', 'refreshCharacterBoundPresetRuntimeBody', 'refreshCustomConnection', 'renderAdditionalParametersSummary', 'restoreCustomConnection', 'saveOpenAIPreset', 'selectCustomProvider', 'selected_proxy', 'sendOpenAIRequest', 'setAdditionalParameters', 'setOpenAIMessageExamples', 'setOpenAIMessages', 'settingsToUpdate', 'setupChatCompletionPromptManager', 'stripOpenAIConnectionFieldsFromPreset', 'syncSavedCharacterBoundPreset', 'tool_reasoning_modes', 'tryParseStreamingError', 'updateReverseProxyConflictWarning', 'verbosity_levels', 'whenChatCompletionModelListReady'].map((name) => [name, () => {}])),
    applyProxyProfileEntry: jest.fn(),
    chat_completion_sources: { OPENAI: 'openai', CUSTOM: 'custom' },
    getCurrentProxyProfileEntry: () => ({ name: '', url: '', password: '' }),
    oai_settings,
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
        length: el ? 1 : 0,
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
        prop(name, value) {
            if (arguments.length === 1) return el?.[name];
            if (el) el[name] = value;
            return this;
        },
        toggle() { return this; },
        data() { return undefined; },
        trigger() { return this; },
        find() {
            return { map() { return { get: () => [] }; } };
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

const { init } = await import('../../public/scripts/extensions/connection-manager/index.js');

describe('connection-manager local mutation sync and real rollback (1.4)', () => {
    beforeEach(async () => {
        document.body.innerHTML = `
            <div id="API-status-top"></div>
            <div id="rm_api_block"></div>
            <button id="api_button_openai"></button>
            <input id="openai_base_url" />
            <input id="custom_api_url_text" />
        `;
        for (const key of Object.keys(slashCommands)) {
            delete slashCommands[key];
        }
        for (const cmd of new Set(CC_COMMANDS)) {
            slashCommands[cmd] = { callback: jest.fn(async () => '') };
        }
        Object.assign(oai_settings, {
            chat_completion_source: 'custom',
            base_url: 'https://unsaved-base-edit.example/v1',
            custom_url: 'https://unsaved-custom-edit.example/v1',
            custom_include_headers: 'X-Unsaved: 1',
            function_calling_plain_text: false,
            function_calling_plain_text_error_retry: false,
            function_calling_plain_text_error_retry_max_attempts: 3,
            claude_enable_system_prompt_cache: false,
            claude_extended_ttl: false,
            claude_caching_at_depth: -1,
            gemini_enable_system_prompt_cache: false,
            gemini_enable_history_cache: false,
            gemini_cache_keep_recent_turns: 2,
        });

        extension_settings.connectionManager = {
            profiles: [
                {
                    id: 'prof-a',
                    name: 'Profile A',
                    mode: 'cc',
                    api: 'custom',
                    'api-url': 'https://host-a.example/v1',
                    'base-url': 'https://base-a.example/v1',
                    model: 'model-a',
                },
                {
                    id: 'prof-b',
                    name: 'Profile B',
                    mode: 'cc',
                    api: 'custom',
                    'api-url': 'https://host-b.example/v1',
                    'base-url': 'https://base-b.example/v1',
                    model: 'broken-model-b',
                },
            ],
            selectedProfile: 'prof-a',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
        };

        await init();
    });

    test('toggling plain-text function calling or cache controls updates only the target runtime setting without clobbering unsaved panel edits', async () => {
        const plainTextToggle = document.getElementById('connection_profile_function_calling_plain_text');
        const claudeCacheToggle = document.getElementById('connection_profile_claude_enable_system_prompt_cache');
        const claudeDepthInput = document.getElementById('connection_profile_claude_caching_at_depth');

        plainTextToggle.checked = true;
        plainTextToggle.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(oai_settings.function_calling_plain_text).toBe(true);
        // Unsaved runtime edits must NOT have been wiped by replaying Profile A's snapshot
        expect(oai_settings.base_url).toBe('https://unsaved-base-edit.example/v1');
        expect(oai_settings.custom_url).toBe('https://unsaved-custom-edit.example/v1');
        expect(oai_settings.custom_include_headers).toBe('X-Unsaved: 1');
        expect(slashCommands.api.callback).not.toHaveBeenCalled();
        expect(slashCommands['api-url'].callback).not.toHaveBeenCalled();
        expect(slashCommands.model.callback).not.toHaveBeenCalled();

        claudeCacheToggle.checked = true;
        claudeCacheToggle.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(oai_settings.claude_enable_system_prompt_cache).toBe(true);
        expect(oai_settings.base_url).toBe('https://unsaved-base-edit.example/v1');

        claudeDepthInput.value = '4';
        claudeDepthInput.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(oai_settings.claude_caching_at_depth).toBe(4);
        expect(oai_settings.base_url).toBe('https://unsaved-base-edit.example/v1');
    });

    test('applySelectedMainProfile re-applies previous stable profile A when switching to profile B fails mid-way', async () => {
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const appliedModels = [];
        const appliedApiUrls = [];
        slashCommands['api-url'].callback = jest.fn(async (_args, val) => {
            appliedApiUrls.push(val);
            oai_settings.custom_url = val;
            return val;
        });
        slashCommands.model.callback = jest.fn(async (_args, val) => {
            if (val === 'broken-model-b') {
                throw new Error('model-b does not exist');
            }
            appliedModels.push(val);
            return val;
        });

        try {
            const selectEl = document.getElementById('connection_profiles');
            selectEl.value = 'prof-b';
            await changeHandlers.get(selectEl).call(selectEl);
        } finally {
            consoleErrorSpy.mockRestore();
        }

        expect(extension_settings.connectionManager.selectedProfile).toBe('prof-a');
        // Switching to B wrote host-b & base-b before failing on model; real rollback must restore host-a, base-a, and model-a!
        expect(oai_settings.base_url).toBe('https://base-a.example/v1');
        expect(oai_settings.custom_url).toBe('https://host-a.example/v1');
        expect(appliedApiUrls).toEqual(['https://host-b.example/v1', 'https://host-a.example/v1']);
        expect(appliedModels).toEqual(['model-a']);
    });
});
