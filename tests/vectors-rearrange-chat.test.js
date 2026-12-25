import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const setExtensionPrompt = jest.fn();
const extensionSettings = {
    vectors: {
        enabled_chats: true,
        enabled_files: false,
        enabled_world_info: false,
        embeddingProfileId: 'embed-transformers',
        source: 'transformers',
        insert: 2,
        protect: 3,
        query: 1,
        template: 'Past events:\n{{text}}',
        position: 0,
        depth: 2,
        include_wi: false,
        score_threshold: 0.25,
    },
};

const chain = jest.fn(function () { return this; });
const jqueryElement = { append: chain, find: chain, hide: chain, on: chain, prop: chain, show: chain, toggle: chain, toggleClass: chain, trigger: chain, val: chain };

global.$ = jest.fn(() => jqueryElement);
global.document ??= { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
global.toastr = { error: jest.fn(), info: jest.fn(), success: jest.fn(), warning: jest.fn() };
global.fetch = jest.fn();

const simpleHash = (str) => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
    }
    return hash;
};

import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((name) => [name, () => {}])),
    eventSource: { on: jest.fn(), emit: jest.fn() },
    event_types: {},
    extension_prompt_types: { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    getCurrentChatId: jest.fn(() => 'test-chat-id'),
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    is_send_press: false,
    saveSettingsDebounced: jest.fn(),
    setExtensionPrompt,
    substituteParams: jest.fn((str) => str),
    generateRaw: jest.fn(),
    substituteParamsExtended: jest.fn((template, params) => template.replace('{{text}}', params.text)),
}));
jest.unstable_mockModule('../public/scripts/extensions.js', () => ({
    ...Object.fromEntries(['EMPTY_AUTHOR', 'ModuleWorkerWrapper', 'UNSET_VALUE', 'bootstrapExtensions', 'cancelDebouncedMetadataSave', 'deleteCharacterState', 'deleteExtension', 'deleteGlobalState', 'disableExtension', 'doDailyExtensionUpdatesCheck', 'enableExtension', 'extensionNames', 'extensionTypes', 'extension_settings', 'findExtension', 'getAuthorFromUrl', 'getCharacterState', 'getCharacterStateBatch', 'getContext', 'getExtensionApi', 'getExtensionManifest', 'getGlobalState', 'getGlobalStateBatch', 'initExtensions', 'installExtension', 'isOfficialExtension', 'loadExtensionSettings', 'openThirdPartyExtensionMenu', 'patchCharacterState', 'patchGlobalState', 'primeExtensionSettings', 'registerExtensionApi', 'renderExtensionTemplate', 'renderExtensionTemplateAsync', 'runGenerationInterceptors', 'saveMetadataDebounced', 'setCharacterState', 'setGlobalState', 'updateCharacterState', 'updateGlobalState', 'writeExtensionField', 'writeExtensionFieldBulk'].map((name) => [name, () => {}])), ModuleWorkerWrapper: class { constructor(fn) { this.update = fn; } },
    extension_settings: extensionSettings,
    getContext: jest.fn(() => ({ chat: [] })),
    modules: [],
    renderExtensionTemplateAsync: jest.fn(async () => ''),
    doExtrasFetch: jest.fn(),
    getApiUrl: jest.fn(() => ''),
    openThirdPartyExtensionMenu: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({ ...Object.fromEntries(['MAX_CONTEXT_DEFAULT', 'MAX_RESPONSE_DEFAULT', 'addEphemeralStoppingString', 'applyMessageNotificationPreference', 'applyMobileKeepAliveChoice', 'applyPowerUserSettings', 'applyStylePins', 'chat_styles', 'clearMessageProgressNotification', 'collapseNewlines', 'context_presets', 'deleteUserTheme', 'deleteUserThemes', 'doRandomChat', 'ensureAllContextPresetsHydrated', 'ensureMessageNotificationPermission', 'fixMarkdown', 'flushEphemeralStoppingStrings', 'forceCharacterEditorTokenize', 'fuzzySearchCharacters', 'fuzzySearchGroups', 'fuzzySearchPersonas', 'fuzzySearchTags', 'fuzzySearchWorldInfo', 'generatedTextFiltered', 'getActiveTheme', 'getContextSettings', 'getCustomStoppingStrings', 'getNotificationEnvironment', 'getThemeObject', 'isOnboardingCompleted', 'listThemes', 'loadMovingUIState', 'loadPowerUserSettings', 'markOnboardingCompleted', 'notifyMessageComplete', 'notifyMessageFailure', 'notifyMessageProgressStart', 'performFuzzySearch', 'persona_description_positions', 'playMessageSound', 'power_user', 'registerDebugFunction', 'renameUserTheme', 'renderStoryString', 'resetMovableStyles', 'restoreDeletedThemes', 'scopedKeepAliveShouldHold', 'send_on_enter_options', 'sortEntitiesList', 'syncMessageNotificationUi', 'syncMobileKeepAliveUi', 'syncNativeSystemBarsColor', 'syncPipReopenBanner', 'toastPositionClasses'].map((name) => [name, () => {}])), collapseNewlines: jest.fn((str) => str), fuzzySearchCharacters: jest.fn(() => []), fuzzySearchGroups: jest.fn(() => []), fuzzySearchPersonas: jest.fn(() => []), fuzzySearchTags: jest.fn(() => []), fuzzySearchWorldInfo: jest.fn(() => []), power_user: {}, registerDebugFunction: jest.fn() }));
jest.unstable_mockModule('../public/scripts/secrets.js', () => ({ ...Object.fromEntries(['HOST_SECRET_PREFIX', 'SECRET_KEYS', 'canViewSecrets', 'checkOpenRouterAuth', 'deleteSecret', 'findSecret', 'formatSecretValueForLabel', 'getHostSecretKey', 'getSecretLabelById', 'initSecrets', 'primeSecretStateSnapshot', 'readSecretState', 'renameSecret', 'resolveSecretKey', 'rotateSecret', 'secret_state', 'updateSecretDisplay', 'writeSecret'].map((name) => [name, () => {}])), SECRET_KEYS: {}, secret_state: {} }));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    ...Object.fromEntries(['addLocaleData', 'applyLocale', 'createScopedI18n', 'getCurrentLocale', 'initLocales', 't', 'translate'].map((name) => [name, () => {}])),
    applyLocale: jest.fn(),
    t: (strings, ...values) => strings.reduce((result, string, i) => result + string + (values[i] ?? ''), ''),
    translate: (text) => text,
}));
jest.unstable_mockModule('../public/scripts/chats.js', () => ({ ...Object.fromEntries(['addDOMPurifyHooks', 'appendFileContent', 'attachFiles', 'clearPendingFileAttachments', 'decodeStyleTags', 'deleteAttachment', 'deleteAttachmentsBatch', 'deleteFileFromServer', 'deleteMediaFromServer', 'encodeStyleTags', 'extractBinaryDocumentText', 'formatCreatorNotes', 'getCurrentEntityId', 'getDataBankAttachments', 'getDataBankAttachmentsForSource', 'getFileAttachment', 'getPendingFileAttachments', 'hasExternalCssReference', 'hasPendingFileAttachment', 'hideChatMessage', 'hideChatMessageRange', 'initChatUtilities', 'isExternalMediaAllowed', 'openAttachmentManager', 'openFilePopup', 'patchMessagesByIndex', 'populateFileAttachment', 'preserveNeutralChat', 'registerFileConverter', 'restoreNeutralChat', 'unhideChatMessage', 'uploadFileAttachment', 'uploadFileAttachmentToServer', 'validateFile'].map((name) => [name, () => {}])), getDataBankAttachments: jest.fn(() => []), getDataBankAttachmentsForSource: jest.fn(() => []), getFileAttachment: jest.fn(async () => '') }));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    ...Object.fromEntries(['PAGINATION_TEMPLATE', 'RateLimiter', 'Stopwatch', 'addLongPressEvent', 'areLookupNamesEqual', 'arraysEqual', 'blockProgrammaticFocus', 'bufferToBase64', 'buildPresetNameIndexMap', 'calculateThumbnailSize', 'canUseNegativeLookbehind', 'cancelDebounce', 'checkOverwriteExistingData', 'clamp', 'clearInfoBlock', 'collapseSpaces', 'compareIgnoreCaseAndAccents', 'convertImageFile', 'convertTextToBase64', 'convertValueType', 'copyText', 'countOccurrences', 'createThumbnail', 'createTimeout', 'debounce', 'debounceAsync', 'debouncedThrottle', 'deepMerge', 'delay', 'deleteValueByPath', 'download', 'dynamicSelect2DataViaAjax', 'ensureImageFormatSupported', 'ensurePlainObject', 'equalsIgnoreCaseAndAccents', 'escapeHtml', 'escapeRegex', 'extractAllWords', 'extractDataFromPng', 'extractTextFromEpub', 'extractTextFromHTML', 'extractTextFromMarkdown', 'extractTextFromOffice', 'extractTextFromPDF', 'fetchFa', 'fetchFaFile', 'fetchWithImportApproval', 'findCanonicalIndexInList', 'findCanonicalNameInList', 'findChar', 'findPersona', 'flashHighlight', 'focusWithoutVirtualKeyboard', 'formatTime', 'getAudioDurationFromDataURL', 'getBase64Async', 'getCallingExtensionId', 'getCharIndex', 'getCharaFilename', 'getFileBuffer', 'getFileExtension', 'getFileText', 'getFreeName', 'getImageSizeFromDataURL', 'getOrderedPresetNames', 'getReadableText', 'getSanitizedFilename', 'getSelect2OptionId', 'getSortableDelay', 'getStringHash', 'getUniqueName', 'getVideoDurationFromDataURL', 'getVideoThumbnail', 'hasAnimation', 'highlightRegex', 'humanFileSize', 'importFromExternalUrl', 'includesIgnoreCaseAndAccents', 'incrementString', 'initScrollHeight', 'isDataURL', 'isDigitsOnly', 'isElementInViewport', 'isExternalUrl', 'isFalseBoolean', 'isObject', 'isOdd', 'isSameFile', 'isSelect2ChoiceElement', 'isSubsetOf', 'isTrueBoolean', 'isUuid', 'isValidUrl', 'loadFileToDocument', 'localizePagination', 'logSlashCommandWarn', 'navigation_option', 'normalizeArray', 'normalizeLookupText', 'onlyUnique', 'onlyUniqueJson', 'paginationDropdownChangeHandler', 'parseJsonFile', 'parseStringArray', 'promptForAvatarFile', 'regexFromString', 'removeFromArray', 'renderPaginationDropdown', 'resetScrollHeight', 'resetScrollHeights', 'resolveAvatarData', 'restoreCaretPosition', 'restoreProgrammaticFocus', 'runAfterAnimation', 'sanitizeSelector', 'saveBase64AsFile', 'saveCaretPosition', 'select2ChoiceClickSubscribe', 'select2ModifyOptions', 'setDatasetProperty', 'setInfoBlock', 'setValueByPath', 'setupScrollToTop', 'shakeElement', 'shiftDownByOne', 'shiftUpByOne', 'showFontAwesomePicker', 'shuffle', 'sortByCssOrder', 'sortIgnoreCaseAndAccents', 'sortMoments', 'splitRecursive', 'stringFormat', 'stringToRange', 'supportedImageMimeTypes', 'textValueMatcher', 'throttle', 'timestampToMoment', 'toggleDrawer', 'trimSpaces', 'trimToEndSentence', 'trimToStartSentence', 'urlContentToDataUri', 'uuidv4', 'versionCompare', 'waitUntilCondition'].map((name) => [name, () => {}])),
    debounce: jest.fn((fn) => fn),
    cancelDebounce: jest.fn(),
    download: jest.fn(),
    getFileText: jest.fn(async () => ''),
    getStringHash: jest.fn(simpleHash),
    waitUntilCondition: jest.fn(),
    onlyUnique: (value, index, array) => array.indexOf(value) === index,
    splitRecursive: jest.fn((str) => [str]),
    trimToStartSentence: jest.fn((str) => str),
    trimToEndSentence: jest.fn((str) => str),
    escapeHtml: jest.fn((str) => str),
    escapeRegex: jest.fn((str) => str),
    getCharaFilename: jest.fn(() => ''),
    getUniqueName: jest.fn((n) => n),
    isFalseBoolean: jest.fn((v) => v === 'false' || v === false),
    isTrueBoolean: jest.fn((v) => v === 'true' || v === true),
    isValidUrl: jest.fn(() => true),
    timestampToMoment: jest.fn(() => ({ format: () => '' })),
    uuidv4: jest.fn(() => 'uuid-mock'),
    createThumbnail: jest.fn(async (s) => s),
    delay: jest.fn(async () => {}),
    deepMerge: jest.fn((a, b) => ({ ...a, ...b })),
    collapseSpaces: jest.fn((s) => String(s ?? '').trim()),
    copyText: jest.fn(),
    stringFormat: jest.fn((s) => String(s ?? '')),
    areLookupNamesEqual: jest.fn((a, b) => a === b),
    findCanonicalNameInList: jest.fn(() => ''),
    importFromExternalUrl: jest.fn(),
    getCallingExtensionId: jest.fn(() => ''),
}));
jest.unstable_mockModule('../public/scripts/constants.js', () => ({ ...Object.fromEntries(['GENERATION_TYPE_TRIGGERS', 'IGNORE_SYMBOL', 'IMAGE_OVERSWIPE', 'MEDIA_DISPLAY', 'MEDIA_REQUEST_TYPE', 'MEDIA_SOURCE', 'MEDIA_TYPE', 'OVERSWIPE_BEHAVIOR', 'SCROLL_BEHAVIOR', 'SWIPE_DIRECTION', 'SWIPE_SOURCE', 'SWIPE_STATE', 'VIDEO_EXTENSIONS', 'debounce_timeout', 'extension_prompt_roles', 'extension_prompt_types', 'inject_ids'].map((name) => [name, () => {}])), debounce_timeout: { relaxed: 0 } }));
jest.unstable_mockModule('../public/scripts/world-info.js', () => ({ ...Object.fromEntries(['CHARACTER_FILTER_STATES', 'CHARACTER_FILTER_TYPES', 'DEFAULT_DEPTH', 'DEFAULT_WEIGHT', 'MAX_SCAN_DEPTH', 'METADATA_KEY', 'PRESET_LINKED_LOREBOOK_KEY', 'SEARCH_ADVANCED_KEY', 'SEARCH_MODE_KEY', 'SORT_ORDER_KEY', 'assignLorebookToChat', 'charSetAuxWorlds', 'charUpdateAddAuxWorld', 'charUpdatePrimaryWorld', 'checkEmbeddedWorld', 'checkWorldInfo', 'convertCharacterBook', 'createNewWorldInfo', 'createPresetLinkedLorebookPayload', 'createWorldInfoEntry', 'deleteWIOriginalDataValue', 'deleteWorldInfo', 'deleteWorldInfoEntry', 'deleteWorldInfoWithUndo', 'duplicateWorldInfoEntry', 'flushPendingWorldEntries', 'getActivationTraceSnapshot', 'getCharaAuxWorlds', 'getCharacterEmbeddedWorld', 'getChatWorldInfoNames', 'getFreeWorldEntryUid', 'getFreeWorldName', 'getPresetLinkedLorebookFromExtensions', 'getPrimaryChatWorldInfoName', 'getSortedEntries', 'getWorldEntry', 'getWorldInfoPrompt', 'getWorldInfoSettings', 'hasChatWorldInfoSelection', 'importEmbeddedWorldInfo', 'importPresetLinkedLorebookPayload', 'importWorldInfo', 'initWorldInfo', 'loadWorldInfo', 'loadWorldInfoBatch', 'maybeDeleteLinkedLorebookForPresetDeletion', 'moveWorldInfoEntries', 'moveWorldInfoEntry', 'newWorldInfoEntryDefinition', 'newWorldInfoEntryTemplate', 'onWorldInfoChange', 'openWorldInfoEditor', 'originalWIDataKeyMap', 'parseRegexFromString', 'reloadEditor', 'replaceWorldBookEntries', 'saveWorldInfo', 'scan_state', 'selected_world_info', 'setChatWorldInfoSelection', 'setGlobalWorldInfoSelection', 'setWIOriginalDataValue', 'setWorldInfoButtonClass', 'setWorldInfoSettings', 'showWorldEditor', 'sortWorldInfoEntries', 'splitKeywordsAndRegexes', 'updateWorldInfoList', 'updateWorldInfoSettings', 'wi_anchor_position', 'withSuppressedLegacySelectSync', 'worldInfoCache', 'worldInfoFilter', 'world_info', 'world_info_budget', 'world_info_budget_cap', 'world_info_case_sensitive', 'world_info_character_strategy', 'world_info_depth', 'world_info_include_names', 'world_info_insertion_strategy', 'world_info_logic', 'world_info_match_whole_words', 'world_info_max_recursion_steps', 'world_info_min_activations', 'world_info_min_activations_depth_max', 'world_info_overflow_alert', 'world_info_position', 'world_info_recursive', 'world_info_use_group_scoring', 'world_names'].map((name) => [name, () => {}])), getSortedEntries: jest.fn(async () => []) }));
jest.unstable_mockModule('../public/scripts/textgen-settings.js', () => ({ ...Object.fromEntries(['APHRODITE_DEFAULT_ORDER', 'DREAMGEN_SERVER', 'FEATHERLESS_SERVER', 'INFERMATICAI_SERVER', 'MANCER_SERVER', 'OPENROUTER_SERVER', 'SERVER_INPUTS', 'TOGETHERAI_SERVER', 'createTextGenGenerationData', 'ensureTextGenPresetHydrated', 'formatTextGenURL', 'generateTextGenWithStreaming', 'getLogprobsNumber', 'getTextGenGenerationData', 'getTextGenModel', 'getTextGenServer', 'hydrateTextGenPresetData', 'initTextGenSettings', 'isJsonSchemaSupported', 'loadTextGenSettings', 'parseTabbyLogprobs', 'parseTextgenLogprobs', 'replaceMacrosInList', 'setting_names', 'showTGSamplerControls', 'textgen_types', 'textgenerationwebui_banned_in_macros', 'textgenerationwebui_preset_names', 'textgenerationwebui_presets', 'textgenerationwebui_settings', 'validateTextGenUrl'].map((name) => [name, () => {}])), textgen_types: {}, textgenerationwebui_settings: {} }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({ ...Object.fromEntries(['PARSER_FLAG', 'SlashCommandParser'].map((name) => [name, () => {}])), SlashCommandParser: { addCommandObject: jest.fn() } }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({ ...Object.fromEntries(['SlashCommand'].map((name) => [name, () => {}])), SlashCommand: { fromProps: jest.fn((props) => props) } }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ...Object.fromEntries(['ARGUMENT_TYPE', 'SlashCommandArgument', 'SlashCommandNamedArgument'].map((name) => [name, () => {}])), ARGUMENT_TYPE: { BOOLEAN: 'boolean', NUMBER: 'number', STRING: 'string' },
    SlashCommandArgument: class { static fromProps(props) { return props; } },
    SlashCommandNamedArgument: class { static fromProps(props) { return props; } },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({ ...Object.fromEntries(['SlashCommandEnumValue', 'enumTypes'].map((name) => [name, () => {}])), SlashCommandEnumValue: class {}, enumTypes: {} }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({ ...Object.fromEntries(['commonEnumMatchProviders', 'commonEnumProviders', 'enumIcons'].map((name) => [name, () => {}])), commonEnumProviders: { boolean: () => () => [] } }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandReturnHelper.js', () => ({ ...Object.fromEntries(['slashCommandReturnHelper'].map((name) => [name, () => {}])), slashCommandReturnHelper: { doReturn: jest.fn(), enumList: () => [] } }));
jest.unstable_mockModule('../public/scripts/extensions/shared.js', () => ({ ...Object.fromEntries(['ConnectionManagerRequestService', 'countWebLlmTokens', 'generateWebLlmChatPrompt', 'getMultimodalCaption', 'getWebLlmContextSize', 'isWebLlmSupported'].map((name) => [name, () => {}])), generateWebLlmChatPrompt: jest.fn(), isWebLlmSupported: jest.fn(() => false) }));
jest.unstable_mockModule('../public/scripts/extensions/vectors/webllm.js', () => ({ ...Object.fromEntries(['WebLlmVectorProvider'].map((name) => [name, () => {}])), WebLlmVectorProvider: class {} }));
jest.unstable_mockModule('../public/scripts/reasoning.js', () => ({ ...Object.fromEntries(['DEFAULT_REASONING_TEMPLATE', 'PromptReasoning', 'ReasoningHandler', 'ReasoningState', 'ReasoningType', 'clearNativeReplayBlocks', 'ensureAllReasoningTemplatesHydrated', 'extractNativeTurnFromData', 'extractReasoningBlocksFromData', 'extractReasoningDetailsFromData', 'extractReasoningFromData', 'extractReasoningSignatureFromData', 'formatReasoning', 'getReasoningTemplateByName', 'initReasoning', 'isHiddenReasoningModel', 'loadReasoningTemplates', 'parseReasoningFromString', 'parseReasoningInSwipes', 'reasoning_templates', 'registerReasoningSlashCommands', 'removeReasoningFromString', 'updateReasoningUI'].map((name) => [name, () => {}])), removeReasoningFromString: jest.fn((str) => str) }));
const testEmbedProfile = { id: 'embed-transformers', mode: 'embed', source: 'transformers' };
jest.unstable_mockModule('../public/scripts/extensions/connection-manager/embed-rerank.js', () => ({
    listEmbeddingProfiles: jest.fn(() => [testEmbedProfile]),
    getEmbeddingProfileById: jest.fn((id) => (id === testEmbedProfile.id ? testEmbedProfile : null)),
    listRerankProfiles: jest.fn(() => []),
    getRerankProfileById: jest.fn(() => null),
    upsertEmbeddingProfile: jest.fn(),
    upsertRerankProfile: jest.fn(),
    renderProfileSelect: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/lens-shared/behavior-summary.js', () => ({
    mountBehaviorSummary: jest.fn(() => ({ refresh: jest.fn(), destroy: jest.fn() })),
}));
jest.unstable_mockModule('../public/scripts/extensions/vectors/sync-controller.js', () => ({
    createVectorsSyncController: jest.fn(() => ({
        sync: jest.fn(),
        destroy: jest.fn(),
    })),
}));
jest.unstable_mockModule('../public/scripts/keyboard.js', () => ({ INTERACTABLE_CONTROL_CLASS: 'interactable', initKeyboardNavigation: jest.fn(), registerKeyHandler: jest.fn() }));
jest.unstable_mockModule('../public/scripts/preset-manager.js', () => ({ autoSelectPreset: jest.fn(), getPresetManager: () => null, initPresetManager: jest.fn() }));
jest.unstable_mockModule('../public/scripts/openai.js', () => ({ ...Object.fromEntries(['ADDITIONAL_PARAMETER_FIELDS', 'ChatCompletion', 'IdentifierNotFoundError', 'MINIMAX_ENDPOINT', 'Message', 'MessageCollection', 'POLLINATIONS_ENDPOINT', 'SILICONFLOW_ENDPOINT', 'TokenHandler', 'ZAI_ENDPOINT', 'applyOpenAITokenLimit', 'applyPresetBodyChangesToSettings', 'applyPresetByName', 'applyProxyProfileEntry', 'areComparableOpenAIPresetBodiesEqual', 'beginCustomConnectionTransition', 'bindCurrentChatCompletionPresetToCharacter', 'bindCustomCredential', 'captureCharacterBoundSettingsSave', 'captureCurrentCustomConnection', 'chat_completion_sources', 'clearCharacterBoundChatCompletionPreset', 'commitCustomConnection', 'connectChatCompletion', 'countAdditionalParameters', 'createGenerationParameters', 'custom_prompt_post_processing_types', 'deferSettingsSaveForCustomConnection', 'ensureOpenAIPresetHydrated', 'formatWorldInfo', 'getActiveCardBoundGhostSnapshot', 'getActiveCustomProviderId', 'getAdditionalParameters', 'getChatCompletionModel', 'getChatCompletionPreset', 'getCurrentPresetBodyForBinding', 'getCurrentProxyProfileEntry', 'getLastOpenAIGenerationId', 'getPresetApplicationPromise', 'getPromptPosition', 'getPromptRole', 'getStreamingReply', 'hasUnsavedOpenAIPresetChanges', 'hydrateOpenAIPresetData', 'initOpenAI', 'isAudioInliningSupported', 'isChatCompletionResponseEmpty', 'isCustomConnectionTransition', 'isImageInliningSupported', 'isLastOpenAIReplyPersistedByServer', 'isOpenAIConnectionPresetField', 'isReasoningSignatureSupported', 'isVideoInliningSupported', 'loadOpenAISettings', 'loadProxyPresets', 'maybeApplyCharacterBoundPreset', 'model_list', 'oai_settings', 'openai_messages_count', 'openai_setting_names', 'openai_settings', 'parseExampleIntoIndividual', 'persistCapturedCharacterBoundSettings', 'prepareOpenAIMessages', 'prepareOpenAIPresetSettings', 'promptManager', 'proxies', 'reasoning_effort_types', 'refreshCharacterBoundPresetCache', 'refreshCharacterBoundPresetRuntimeBody', 'refreshCustomConnection', 'renderAdditionalParametersSummary', 'restoreCustomConnection', 'saveOpenAIPreset', 'selectCustomProvider', 'selected_proxy', 'sendOpenAIRequest', 'setAdditionalParameters', 'setOpenAIMessageExamples', 'setOpenAIMessages', 'settingsToUpdate', 'setupChatCompletionPromptManager', 'stripOpenAIConnectionFieldsFromPreset', 'syncSavedCharacterBoundPreset', 'tool_reasoning_modes', 'tryParseStreamingError', 'updateReverseProxyConflictWarning', 'verbosity_levels', 'whenChatCompletionModelListReady'].map((name) => [name, () => {}])), oai_settings: {} }));

function makeChat() {
    return [
        { name: 'User', mes: 'Old memory A' },
        { name: 'Assistant', mes: 'Old memory B' },
        { name: 'User', mes: 'Old memory C' },
        { name: 'Assistant', mes: 'Recent 1' },
        { name: 'User', mes: 'Recent 2' },
        { name: 'Assistant', mes: 'Recent 3' },
    ];
}

function mockQueryHashes(rankedMessages) {
    const rankedHashes = rankedMessages.map(simpleHash);
    global.fetch.mockImplementation(async (_url, options) => {
        const { topK } = JSON.parse(options.body);
        return {
            ok: true,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ hashes: rankedHashes.slice(0, topK), metadata: [] }),
        };
    });
}

beforeAll(async () => {
    const { init } = await import('../public/scripts/extensions/vectors/index.js');
    await init();
});

beforeEach(() => {
    setExtensionPrompt.mockClear();
    global.fetch.mockReset();
    global.toastr.error.mockClear();
});

describe('vectors rearrangeChat with Retain# (settings.protect)', () => {
    test('requests enough candidates to inject insert# non-retained messages when top matches are retained', async () => {
        const chat = makeChat();
        mockQueryHashes(['Recent 3', 'Recent 2', 'Recent 1', 'Old memory B', 'Old memory A']);

        await global.vectors_rearrangeChat(chat, 4096, () => {}, 'normal');

        expect(global.toastr.error).not.toHaveBeenCalled();
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).topK).toBe(5);
        const finalPromptCall = setExtensionPrompt.mock.calls.at(-1);
        expect(finalPromptCall[0]).toBe('3_vectors');
        expect(finalPromptCall[1]).toBe('Past events:\nUser: Old memory A\n\nAssistant: Old memory B');
        expect(chat.map(m => m.mes)).toEqual(['Old memory C', 'Recent 1', 'Recent 2', 'Recent 3']);
    });

    test('trims non-retained matches back to settings.insert keeping the most relevant ones', async () => {
        const chat = makeChat();
        mockQueryHashes(['Old memory C', 'Old memory A', 'Old memory B', 'Recent 3', 'Recent 2']);

        await global.vectors_rearrangeChat(chat, 4096, () => {}, 'normal');

        expect(global.toastr.error).not.toHaveBeenCalled();
        const finalPromptCall = setExtensionPrompt.mock.calls.at(-1);
        expect(finalPromptCall[0]).toBe('3_vectors');
        expect(finalPromptCall[1]).toBe('Past events:\nUser: Old memory A\n\nUser: Old memory C');
        expect(chat.map(m => m.mes)).toEqual(['Old memory B', 'Recent 1', 'Recent 2', 'Recent 3']);
    });
});
