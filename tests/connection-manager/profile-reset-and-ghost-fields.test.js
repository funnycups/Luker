/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import {
    CC_COMMANDS,
    CC_PROFILE_DEFAULTS,
    normalizeConnectionProfile,
    resolveProfileCommandExecution,
} from '../../public/scripts/extensions/connection-manager/profile-normalization.js';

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
    chat_completion_source: 'openai',
    custom_url: 'https://stale-custom.example/v1',
    responses_url: 'https://stale-responses.example/v1',
    zai_endpoint: 'coding',
    siliconflow_endpoint: 'cn',
    minimax_endpoint: 'cn',
    vertexai_region: 'asia-east1',
    pollinations_endpoint: 'anonymous',
    reverse_proxy: '',
    base_url: '',
    proxy_password: '',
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
        openai_responses: { selected: 'openai', button: '#api_button_openai', source: 'openai_responses' },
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
    chat_completion_sources: { OPENAI: 'openai', CUSTOM: 'custom', OPENAI_RESPONSES: 'openai_responses' },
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

describe('ghost api-url cleanup and default resets on profile switch (1.3)', () => {
    beforeEach(async () => {
        document.body.innerHTML = `
            <div id="API-status-top"></div>
            <div id="rm_api_block"></div>
            <button id="api_button_openai"></button>
            <input id="custom_api_url_text" />
            <input id="responses_url_text" />
            <input id="zai_endpoint" />
            <input id="siliconflow_endpoint" />
            <input id="minimax_endpoint" />
            <input id="vertexai_region" />
            <input id="pollinations_endpoint" />
        `;
        for (const key of Object.keys(slashCommands)) {
            delete slashCommands[key];
        }
        for (const cmd of new Set(CC_COMMANDS)) {
            slashCommands[cmd] = { callback: jest.fn(async () => '') };
        }
        oai_settings.chat_completion_source = 'openai';
        oai_settings.custom_url = 'https://stale-custom.example/v1';
        oai_settings.responses_url = 'https://stale-responses.example/v1';
        oai_settings.zai_endpoint = 'coding';
        oai_settings.siliconflow_endpoint = 'cn';
        oai_settings.minimax_endpoint = 'cn';
        oai_settings.vertexai_region = 'asia-east1';
        oai_settings.pollinations_endpoint = 'anonymous';
        oai_settings.base_url = '';

        extension_settings.connectionManager = {
            profiles: [
                {
                    id: 'prof-custom-to-openai',
                    name: 'Migrated Profile',
                    mode: 'cc',
                    api: 'custom',
                    'api-url': 'https://old-custom-relay.example/v1',
                    'secret-id': 'sec-old',
                    model: 'old-model',
                },
                {
                    id: 'prof-clean-responses',
                    name: 'Clean Official Responses',
                    mode: 'cc',
                    api: 'openai_responses',
                    model: 'gpt-5',
                },
            ],
            selectedProfile: 'prof-custom-to-openai',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
        };

        await init();
    });

    test('CC_PROFILE_DEFAULTS provides reset defaults for stop-strings, start-reply-with, reasoning-template, and api-url', () => {
        expect(CC_PROFILE_DEFAULTS['stop-strings']).toBe('[]');
        expect(CC_PROFILE_DEFAULTS['start-reply-with']).toBe('');
        expect(CC_PROFILE_DEFAULTS['reasoning-template']).toBe('');
        expect(CC_PROFILE_DEFAULTS['api-url']).toBe('');

        const bareProfile = {
            id: 'bare',
            mode: 'cc',
            api: 'openai_responses',
            model: 'gpt-5',
        };
        normalizeConnectionProfile(bareProfile);

        expect(resolveProfileCommandExecution(bareProfile, 'stop-strings')).toEqual({
            skip: false,
            argument: '[]',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(bareProfile, 'start-reply-with')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(bareProfile, 'reasoning-template')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(bareProfile, 'api-url')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
    });

    test('normalizeConnectionProfile deletes ghost api-url on cc sources that do not support api-url', () => {
        const ghostProfile = {
            id: 'ghost-openai',
            mode: 'cc',
            api: 'openai',
            'api-url': 'https://ghost-custom.example/v1',
            model: 'gpt-5',
        };
        const mutated = normalizeConnectionProfile(ghostProfile);
        expect(mutated).toBe(true);
        expect(ghostProfile['api-url']).toBeUndefined();
    });

    test('updating a custom profile after switching to openai deletes stale api-url and empty non-allow-empty fields', async () => {
        oai_settings.chat_completion_source = 'openai';
        slashCommands.api.callback = jest.fn(async () => 'openai');
        slashCommands['api-url'].callback = jest.fn(async () => '');
        slashCommands['secret-id'].callback = jest.fn(async () => '');
        slashCommands.model.callback = jest.fn(async () => 'gpt-5');

        document.getElementById('update_connection_profile').click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const updated = extension_settings.connectionManager.profiles.find(p => p.id === 'prof-custom-to-openai');
        expect(updated.api).toBe('openai');
        expect(updated.model).toBe('gpt-5');
        expect(updated['api-url']).toBeUndefined();
        expect(updated['secret-id']).toBeUndefined();
    });

    test('switching to a bare profile explicitly resets stop-strings, start-reply-with, reasoning-template, and api-url fields', async () => {
        const calls = new Map();
        for (const cmd of new Set(CC_COMMANDS)) {
            slashCommands[cmd] = {
                callback: jest.fn(async (args, val) => {
                    calls.set(cmd, { args: { force: args?.force, connect: args?.connect }, val });
                    return '';
                }),
            };
        }

        const selectEl = document.getElementById('connection_profiles');
        selectEl.value = 'prof-clean-responses';
        await changeHandlers.get(selectEl).call(selectEl);

        expect(calls.get('stop-strings')).toEqual({ args: { force: 'true', connect: undefined }, val: '[]' });
        expect(calls.get('start-reply-with')).toEqual({ args: { force: 'true', connect: undefined }, val: '' });
        expect(calls.get('reasoning-template')).toEqual({ args: { force: 'true', connect: undefined }, val: '' });
        expect(calls.get('api-url')).toEqual({ args: { force: 'true', connect: 'false' }, val: '' });
        expect(oai_settings.custom_url).toBe('');
        expect(oai_settings.responses_url).toBe('');
        expect(oai_settings.zai_endpoint).toBe('common');
        expect(oai_settings.vertexai_region).toBe('us-central1');
    });

    test('switching to legacy or Workbench-created profiles without additional-parameters clears previous additional_parameters and migrates legacy custom-include-*', async () => {
        const calls = [];
        slashCommands['additional-parameters'] = {
            callback: jest.fn(async (args, val) => {
                calls.push({ force: args?.force, val });
                const src = oai_settings.chat_completion_source;
                if (!oai_settings.additional_parameters) oai_settings.additional_parameters = {};
                if (val && String(val).trim()) {
                    oai_settings.additional_parameters[src] = JSON.parse(val);
                } else if (args?.force === 'true') {
                    delete oai_settings.additional_parameters[src];
                }
                return '';
            }),
        };
        slashCommands.api.callback = jest.fn(async (_args, val) => {
            if (val) {
                oai_settings.chat_completion_source = val;
            }
            return oai_settings.chat_completion_source;
        });

        oai_settings.additional_parameters = {
            openai: { include_body: 'stale_openai: 1', exclude_body: '', include_headers: '' },
            openai_responses: { include_body: 'stale_responses: 1', exclude_body: '', include_headers: '' },
        };

        // 1. Switch to bare/Workbench profile lacking `additional-parameters` -> must clear stale additional_parameters
        const selectEl = document.getElementById('connection_profiles');
        selectEl.value = 'prof-clean-responses';
        await changeHandlers.get(selectEl).call(selectEl);

        expect(calls).toEqual([{ force: 'true', val: '' }]);
        expect(oai_settings.additional_parameters).toEqual({});

        // 2. Switch to a legacy non-custom profile carrying only `custom-include-*` -> migrates into additional_parameters
        const legacyResponses = {
            id: 'prof-legacy-responses-params',
            name: 'Legacy Responses Params',
            mode: 'cc',
            api: 'openai_responses',
            model: 'gpt-5',
            'custom-include-body': 'service_tier: flex',
            'custom-exclude-body': '- temperature',
            'custom-include-headers': 'X-Legacy: 1',
        };
        extension_settings.connectionManager.profiles.push(legacyResponses);
        selectEl.appendChild(new Option('Legacy Responses Params', 'prof-legacy-responses-params'));
        calls.length = 0;

        selectEl.value = 'prof-legacy-responses-params';
        await changeHandlers.get(selectEl).call(selectEl);

        expect(calls).toHaveLength(1);
        expect(calls[0].force).toBe('true');
        expect(JSON.parse(calls[0].val)).toEqual({
            include_body: 'service_tier: flex',
            exclude_body: '- temperature',
            include_headers: 'X-Legacy: 1',
        });
        expect(oai_settings.additional_parameters.openai_responses).toEqual({
            include_body: 'service_tier: flex',
            exclude_body: '- temperature',
            include_headers: 'X-Legacy: 1',
        });
    });

    test('switching to a partial cc profile without api or api-url preserves active oai_settings.custom_url', async () => {
        oai_settings.chat_completion_source = 'custom';
        oai_settings.custom_url = 'https://active-custom.example/v1';

        const partialProfile = {
            id: 'prof-partial-cc',
            name: 'Partial CC Model Only',
            mode: 'cc',
            model: 'gpt-5-mini',
        };
        extension_settings.connectionManager.profiles.push(partialProfile);
        const selectEl = document.getElementById('connection_profiles');
        selectEl.appendChild(new Option('Partial CC Model Only', 'prof-partial-cc'));

        selectEl.value = 'prof-partial-cc';
        await changeHandlers.get(selectEl).call(selectEl);

        expect(oai_settings.custom_url).toBe('https://active-custom.example/v1');
        expect(Object.hasOwn(partialProfile, 'api-url')).toBe(false);
        expect(slashCommands['api-url'].callback).not.toHaveBeenCalled();
    });
});
