import {
    showdown,
    moment,
    DOMPurify,
    hljs,
    Handlebars,
    SVGInject,
    Popper,
    initLibraryShims,
    default as libs,
    lodash,
} from './lib.js';

import {
    ANIMATION_DURATION_DEFAULT,
    DEFAULT_PRINT_TIMEOUT,
    DEFAULT_SAVE_EDIT_TIMEOUT,
    EXTENSIONS_CLIENT_VERSION,
    abortController,
    abortStatusCheck,
    activeGenerationTypeForStopButton,
    activeWorldInfoPromptSnapshot,
    active_character,
    active_group,
    amount_gen,
    animation_duration,
    animation_easing,
    autoContinueOnTruncatedCount,
    characters,
    chat,
    chatLoadFailed,
    chatSaveTimeout,
    chat_metadata,
    converter,
    currentVersion,
    default_user_name,
    displayVersion,
    extension_prompts,
    firstRunAtBoot,
    firstRunOnboardingPromise,
    generation_started,
    isChatSaving,
    isGenerationInFlight,
    isSendTextareaComposing,
    is_group_generating,
    is_send_press,
    kobold_horde_model,
    latestClientVersionData,
    main_api,
    max_context,
    menu_type,
    name1,
    name2,
    neutralCharacterName,
    online_status,
    popup_type,
    quietAbortController,
    setAbortController,
    setAbortStatusCheck,
    setActiveCharacterValue,
    setActiveGenerationTypeForStopButton,
    setActiveGroupValue,
    setActiveWorldInfoPromptSnapshot as setActiveWorldInfoPromptSnapshotValue,
    setAmountGen,
    setAnimationDurationValue,
    setAutoContinueOnTruncatedCount,
    setChatLoadFailed,
    setChatLoading,
    setChatMetadata,
    setChatSaveTimeout,
    setClientVersion,
    setConverter,
    setCurrentVersion,
    setDeliveryClient,
    setDialogueCloseStop,
    setDialogueResolve,
    setDisplayVersion,
    setExtensionsClientVersion,
    setFirstRun,
    setIsSendPress,
    setLatestClientVersionData,
    setMainApi,
    setMaxContext,
    setMenuTypeValue,
    setName1,
    setName2,
    setOnlineStatusValue,
    setPendingUserInputText,
    setPopupType,
    setStreamingProcessor,
    setThisChid,
    setThisEditMesId,
    setToken,
    setUserControlsReady,
    settings,
    streamingProcessor,
    swipeState,
    systemUserName,
    this_chid,
    this_edit_mes_id,
    token,
    userControlsReady,
} from './scripts/state/index.js';
import {
    buildObjectPatchOperations,
    buildObjectPatchOperationsAsync,
} from './scripts/lib/object-patch-worker.js';
import { createSettingsBootstrapController } from './scripts/settings/bootstrap-hydration.js';
import {
    buildChatMessagePatchOperations,
    buildChatMetadataPatchOperations,
    buildChatMetadataPatchOperationsAsync,
    createChatStateClient,
    getChatMessageMutationMeta as getChatMessageMutationMetaPure,
} from './scripts/chats/state-client.js';
import { createChatPersistenceController, createTargetBoundDebouncedSave } from './scripts/chats/persistence.js';
import { humanizedDateTime, favsToHotswap, getMessageTimeStamp, dragElement, isMobile, initNavPanelPins, initRossMods, initSendTextareaState } from './scripts/RossAscends-mods.js';
import {
    collectClosableOpenDrawersAndIcons,
    syncTopSettingsHolderElevation,
    syncTopSettingsHolderMainApi,
} from './scripts/lib/nav-panel-layout.js';
import {
    abortGenerationControllers,
} from './scripts/message-takeover.js';
import { userStatsHandler, statMesProcess, initStats } from './scripts/stats.js';
import {
    ensureKoboldPresetHydrated,
    generateKoboldWithStreaming,
    hydrateKoboldPresetData,
    kai_settings,
    loadKoboldSettings,
    getKoboldGenerationData,
    kai_flags,
    koboldai_settings,
    koboldai_setting_names,
    initKoboldSettings,
} from './scripts/kai-settings.js';

import {
    ensureTextGenPresetHydrated,
    hydrateTextGenPresetData,
    textgenerationwebui_settings as textgen_settings,
    textgenerationwebui_presets,
    textgenerationwebui_preset_names,
    loadTextGenSettings,
    generateTextGenWithStreaming,
    getTextGenGenerationData,
    textgen_types,
    parseTextgenLogprobs,
    parseTabbyLogprobs,
    initTextGenSettings,
} from './scripts/textgen-settings.js';

import {
    world_info,
    selected_world_info,
    getWorldInfoPrompt,
    getWorldInfoSettings,
    setWorldInfoSettings,
    world_names,
    importEmbeddedWorldInfo,
    checkEmbeddedWorld,
    setWorldInfoButtonClass,
    wi_anchor_position,
    world_info_include_names,
    initWorldInfo,
    charUpdatePrimaryWorld,
    charSetAuxWorlds,
    createNewWorldInfo,
    openWorldInfoEditor,
    flushPendingWorldEntries,
    updateWorldInfoList,
} from './scripts/world-info.js';

import {
    groups,
    selected_group,
    saveGroupChat,
    getGroups,
    primeGroupsSnapshot,
    generateGroupWrapper,
    resetSelectedGroup,
    select_group_chats,
    regenerateGroup,
    group_generation_id,
    getGroupChat,
    loadGroupChat,
    renameGroupMember,
    createNewGroupChat,
    editGroup,
    getGroupAvatar,
    deleteGroupChat,
    renameGroupChat,
    importGroupChat,
    getGroupBlock,
    getGroupCharacterCardsLazy,
    getGroupDepthPrompts,
} from './scripts/group-chats.js';

import {
    collapseNewlines,
    loadPowerUserSettings,
    playMessageSound,
    fixMarkdown,
    power_user,
    persona_description_positions,
    loadMovingUIState,
    getCustomStoppingStrings,
    MAX_CONTEXT_DEFAULT,
    MAX_RESPONSE_DEFAULT,
    renderStoryString,
    sortEntitiesList,
    registerDebugFunction,
    flushEphemeralStoppingStrings,
    resetMovableStyles,
    forceCharacterEditorTokenize,
    applyPowerUserSettings,
    generatedTextFiltered,
    applyStylePins,
    notifyMessageComplete,
    notifyMessageFailure,
    notifyMessageProgressStart,
    clearMessageProgressNotification,
    ensureAllContextPresetsHydrated,
    getNotificationEnvironment,
    ensureMessageNotificationPermission,
    applyMessageNotificationPreference,
    applyMobileKeepAliveChoice,
    syncNativeSystemBarsColor,
} from './scripts/power-user.js';

import { snapshotMessagesForHookReconciliation } from './scripts/chat-message-shape.js';
import {
    setOpenAIMessageExamples,
    setOpenAIMessages,
    setupChatCompletionPromptManager,
    prepareOpenAIPresetSettings,
    prepareOpenAIMessages,
    sendOpenAIRequest,
    isLastOpenAIReplyPersistedByServer,
    getLastOpenAIGenerationId,
    ensureOpenAIPresetHydrated,
    hydrateOpenAIPresetData,
    loadOpenAISettings,
    oai_settings,
    openai_settings,
    openai_setting_names,
    openai_messages_count,
    chat_completion_sources,
    getChatCompletionModel,
    proxies,
    loadProxyPresets,
    selected_proxy,
    bindCurrentChatCompletionPresetToCharacter,
    clearCharacterBoundChatCompletionPreset,
    maybeApplyCharacterBoundPreset,
    initOpenAI,
    captureCharacterBoundSettingsSave,
    isCustomConnectionTransition,
    deferSettingsSaveForCustomConnection,
} from './scripts/openai.js';

import { openManageBoundPresetsDialog } from './scripts/character/manage-bound-presets-dialog.js';
import { handlePostReplaceBindings } from './scripts/character/card-binding-preservation.js';
import { handlePostReplaceWorldBook } from './scripts/character/post-replace-actions.js';
import { createChatIntegrityStore, getChatStateTargetKey } from './scripts/lib/chat-integrity-recovery.js';
import { compactNativePartsWithSavedImages } from './scripts/lib/native-parts-media.js';

import {
    ensureNovelPresetHydrated,
    generateNovelWithStreaming,
    getNovelGenerationData,
    getKayraMaxContextTokens,
    hydrateNovelPresetData,
    loadNovelSettings,
    nai_settings,
    adjustNovelInstructionPrompt,
    parseNovelAILogprobs,
    novelai_settings,
    novelai_setting_names,
    initNovelAISettings,
} from './scripts/nai-settings.js';

import {
    initBookmarks,
    showBookmarksButtons,
    updateBookmarkDisplay,
} from './scripts/bookmarks.js';

import {
    horde_settings,
    loadHordeSettings,
    generateHorde,
    getStatusHorde,
    getHordeModels,
    adjustHordeGenerationParams,
    isHordeGenerationNotAllowed,
    MIN_LENGTH,
    initHorde,
} from './scripts/horde.js';

import {
    debounce,
    cancelDebounce,
    delay,
    trimToEndSentence,
    countOccurrences,
    isOdd,
    sortMoments,
    timestampToMoment,
    isDataURL,
    getCharaFilename,
    PAGINATION_TEMPLATE,
    waitUntilCondition,
    escapeRegex,
    resetScrollHeights,
    onlyUnique,
    getBase64Async,
    humanFileSize,
    Stopwatch,
    isValidUrl,
    ensureImageFormatSupported,
    flashHighlight,
    toggleDrawer,
    isElementInViewport,
    copyText,
    escapeHtml,
    saveBase64AsFile,
    uuidv4,
    equalsIgnoreCaseAndAccents,
    findCanonicalNameInList,
    localizePagination,
    renderPaginationDropdown,
    paginationDropdownChangeHandler,
    importFromExternalUrl,
    shiftUpByOne,
    shiftDownByOne,
    canUseNegativeLookbehind,
    trimSpaces,
    clamp,
    shakeElement,
    createTimeout,
} from './scripts/utils.js';
import { extension_prompt_roles, extension_prompt_types, GENERATION_TYPE_TRIGGERS, IGNORE_SYMBOL, inject_ids, MEDIA_SOURCE, MEDIA_TYPE, SCROLL_BEHAVIOR, SWIPE_STATE } from './scripts/constants.js';
import { downloadFromServer } from './scripts/luker-download.js';

import { bootstrapExtensions, cancelDebouncedMetadataSave, doDailyExtensionUpdatesCheck, extensionNames, extension_settings, initExtensions, primeExtensionSettings, runGenerationInterceptors, saveMetadataDebounced } from './scripts/extensions.js';
import { COMMENT_NAME_DEFAULT, CONNECT_API_MAP, consumeEphemeralScriptInjectsForMainGeneration, executeSlashCommandsOnChatInput, initDefaultSlashCommands, initSlashCommandAutoComplete, isExecutingCommandsFromChatInput, pauseScriptExecution, processChatSlashCommands, stopScriptExecution, UNIQUE_APIS } from './scripts/slash-commands.js';
import {
    tag_map,
    tags,
    filterByTagState,
    isBogusFolder,
    isBogusFolderOpen,
    chooseBogusFolder,
    getTagBlock,
    loadTagsSettings,
    printTagFilters,
    getTagKeyForEntity,
    printTagList,
    createTagMapFromList,
    importTags,
    tag_filter_type,
    compareTagsForSort,
    initTags,
    applyTagsOnCharacterSelect,
    applyTagsOnGroupSelect,
    tag_import_setting,
    applyCharacterTagsToMessageDivs,
} from './scripts/tags.js';
import { checkOpenRouterAuth, initSecrets, primeSecretStateSnapshot, readSecretState } from './scripts/secrets.js';
import { markdownExclusionExt } from './scripts/showdown-exclusion.js';
import { markdownUnderscoreExt } from './scripts/showdown-underscore.js';
import { NOTE_MODULE_NAME, initAuthorsNote, metadata_keys, setFloatingPrompt, shouldWIAddPrompt } from './scripts/authors-note.js';
import { registerPromptManagerMigration } from './scripts/PromptManager.js';
import { getRegexedString, regex_placement } from './scripts/extensions/regex/engine.js';
import { getAutoContinueOnTruncated, isTruncatedFinishReason } from './scripts/extensions/connection-manager/auto-continue-truncated.js';
import { withProfileRetry } from './scripts/extensions/connection-manager/profile-retry.js';
import { getRequestTimeoutMs } from './scripts/extensions/connection-manager/request-timeout.js';
import { initLogprobs, saveLogprobsForActiveMessage } from './scripts/logprobs.js';
import { FILTER_STATES, FILTER_TYPES, FilterHelper, isFilterState } from './scripts/filters.js';
import { getCfgPrompt, getGuidanceScale, initCfg } from './scripts/cfg-scale.js';
import {
    force_output_sequence,
    formatInstructModeChat,
    formatInstructModePrompt,
    formatInstructModeExamples,
    formatInstructModeStoryString,
    getInstructStoppingSequences,
    ensureAllInstructPresetsHydrated,
} from './scripts/instruct-mode.js';
import { getCurrentLocale, initLocales, t, translate } from './scripts/i18n.js';
import { setToastTranslator } from './scripts/luker-toast.js';
import { hasUnloadGuard } from './scripts/activity-guard.js';
import { createBeforeUnloadCoordinator } from './scripts/lib/before-unload-coordinator.js';
import { createChatTransitionCoordinator } from './scripts/lib/chat-transition-coordinator.js';
import { normalizeGenerateRawArgs } from './scripts/lib/request-activity-lease.js';
import { getFriendlyTokenizerName, getTokenCount, getTokenCountAsync, getTokenCountsAsync, initTokenizers, saveTokenCacheDebounced, flushTokenCacheSave } from './scripts/tokenizers.js';
import { consumeLastUsage } from './scripts/last-usage.js';
import {
    user_avatar,
    getUserAvatars,
    getUserAvatar,
    setUserAvatar,
    setUserAvatarValue,
    primeUserAvatarsSnapshot,
    initPersonas,
    setPersonaDescription,
    initUserAvatar,
    updatePersonaConnectionsAvatarList,
    isPersonaPanelOpen,
} from './scripts/personas.js';
import { isKnownActivePersonaAvatar } from './scripts/lib/active-personas.js';
import { initBackgrounds, loadBackgroundSettings, background_settings } from './scripts/backgrounds.js';
import { hideLoader, isLoaderVisible, showLoader } from './scripts/loader.js';
import { loader } from './scripts/action-loader.js';
import { BulkEditOverlay } from './scripts/BulkEditOverlay.js';
import { initTextGenModels, initTextGenModelSelects } from './scripts/textgen-models.js';
import { enhanceContainerSelects, syncLukerSelect } from './scripts/lens-shared/select.js';
import { appendFileContent, attachFiles, clearPendingFileAttachments, getPendingFileAttachments, hasPendingFileAttachment, populateFileAttachment, decodeStyleTags, encodeStyleTags, hideChatMessageRange, isExternalMediaAllowed, preserveNeutralChat, restoreNeutralChat, formatCreatorNotes, initChatUtilities, addDOMPurifyHooks } from './scripts/chats.js';
import { wireEntryPoints as wireChatMergeSplit } from './scripts/chat-merge-split.js';
import { autoSelectPreset, getPresetManager, initPresetManager } from './scripts/preset-manager.js';
import { evaluateMacros, getLastMessageId, initMacros } from './scripts/macros.js';
import { initVariableOpLog, extractMessageById, pushFloorVarOp } from './scripts/variable-op-log/index.js';
import { extractFromText as extractSideEffectMacrosFromText } from './scripts/variable-op-log/extractor.js';
import { initVarOpsPanelHandler } from './scripts/variable-op-log/panel.js';
import { fetchMediaDeletionCandidates, promptMediaDeletion } from './scripts/media-deletion-dialog.js';
import { installFrontendLogCapture, setFrontendConsoleDebugLoggingEnabled } from './scripts/frontend-log-manager.js';
import { initDebugExportButton } from './scripts/debug-export.js';
import { initDebugMenuCapture } from './scripts/debug-menu-capture.js';
import { initAndroidDebugTrail } from './scripts/luker-android-debug-trail.js';
import { startupDiagnostics } from './scripts/lib/startup-diagnostics.js';
import { runStartupTasks } from './scripts/lib/startup-runner.js';
import { currentUser, getConfigValidationMessage, getCurrentUserHandle, isAdmin, setUserControls } from './scripts/user.js';
import './scripts/sync-status.js';
import { POPUP_RESULT, POPUP_TYPE, Popup, callGenericPopup, fixToastrForDialogs } from './scripts/popup.js';
import { renderTemplate, renderTemplateAsync } from './scripts/templates.js';
import { initScrapers } from './scripts/scrapers.js';
import { initCustomSelectedSamplers, validateDisabledSamplers } from './scripts/samplerSelect.js';
import { INTERACTABLE_CONTROL_CLASS, initKeyboard } from './scripts/keyboard.js';
import { initDynamicStyles } from './scripts/dynamic-styles.js';
import { initInputMarkdown } from './scripts/input-md-formatting.js';

import { AbortReason } from './scripts/util/AbortReason.js';
import { ensureAllSystemPromptsHydrated, initSystemPrompts } from './scripts/sysprompt.js';
import { registerExtensionSlashCommands as initExtensionSlashCommands } from './scripts/extensions-slashcommands.js';
import { ToolManager } from './scripts/tool-calling.js';
import { registerSkillEmbedLifecycle } from './scripts/skills/embed-lifecycle.js';
import { openCharacterExportDialog } from './scripts/character/export-dialog.js';
import { describeCharacterExportWarnings } from './scripts/character/export-warnings.js';
import { addShowdownPatch } from './scripts/util/showdown-patch.js';
import { applyBrowserFixes } from './scripts/browser-fixes.js';
import { initServerHistory } from './scripts/server-history.js';
import { initUserSettingsUi } from './scripts/user-settings-ui.js';
import { initSettingsSearch } from './scripts/setting-search.js';
import { initBulkEdit } from './scripts/bulk-edit.js';
import { getContext } from './scripts/st-context.js';
import { openImpersonateSettingsPopup } from './scripts/impersonate.js';
// Publish `globalThis.lukerContext = getContext()` for third-party plugins
// that consume ctx off the global.  Must import AFTER st-context.js so
// getContext() returns a fully-populated object (character.presets et al).
import './scripts/lukerContext.js';
import { connect as connectAiBridge } from './scripts/ai-bridge/client.js';
import { autoParseReasoningForMessage, clearNativeReplayBlocks, ensureAllReasoningTemplatesHydrated, extractNativeTurnFromData, extractReasoningBlocksFromData, extractReasoningDetailsFromData, extractReasoningFromData, extractReasoningSignatureFromData, initReasoning, parseReasoningInSwipes, PromptReasoning, ReasoningHandler, ReasoningType, registerReasoningSlashCommands, removeReasoningFromString, updateReasoningUI } from './scripts/reasoning.js';
import { mergeCitations, renderMessageCitations } from './scripts/lib/citations.js';
import { accountStorage } from './scripts/util/AccountStorage.js';
import { fetchRecentChatsSnapshot, initWelcomeScreen, openPermanentAssistantChat, openPermanentAssistantCard, getPermanentAssistantAvatar, openWelcomeScreen, primeRecentChatsSnapshotPromise } from './scripts/welcome-screen.js';
import { initDataMaid } from './scripts/data-maid.js';
import { clearItemizedPrompts, deleteItemizedPromptForMessage, deleteItemizedPrompts, findItemizedPromptSet, flushItemizedPromptsSave, initItemizedPrompts, itemizedParams, itemizedPrompts, loadItemizedPrompts, promptItemize, replaceItemizedPromptText, saveItemizedPrompts, saveItemizedPromptsDebounced, swapItemizedPrompts } from './scripts/itemized-prompts.js';
import { getSystemMessageByType, initSystemMessages, SAFETY_CHAT, sendSystemMessage, system_message_types, system_messages } from './scripts/system-messages.js';
import { initAnnouncements, whenCriticalAnnouncementsDone } from './scripts/announcements.js';
import { initWhatsNew } from './scripts/whats-new.js';
import { createUpdateCenterController } from './scripts/update-center.js';
import { createSettingsOnboardingController } from './scripts/settings-onboarding.js';
import { persistOnboardingCompleted } from './scripts/lib/settings-onboarding-state.js';
import {
    getAvailableWebModes,
    getKeepAlivePlatform,
    hasNativeKeepAliveBridge,
    isKeepAliveSupported,
    primePipKeepAlive,
    releasePipKeepAlive,
    setKeepAliveMode,
} from './scripts/luker-keep-alive.js';
import { formatLukerDisplayVersion } from './scripts/util/version-display.js';
import { event_types, eventSource } from './scripts/events.js';
import { settleMessageDeleted } from './scripts/floor-state.js';
import { initAccessibility } from './scripts/a11y.js';
import { applyStreamFadeIn } from './scripts/util/stream-fadein.js';
import { morphMessageHtml } from './scripts/lib/message-dom-morph.js';
import { initDomHandlers } from './scripts/dom-handlers.js';
import { SimpleMutex } from './scripts/util/SimpleMutex.js';
import { cloneAsJsonWire } from './scripts/util/json-clone.js';
import { AudioPlayer } from './scripts/audio-player.js';
import { MacroEnvBuilder } from './scripts/macros/engine/MacroEnvBuilder.js';
import { MessageFormatter } from './scripts/message-formatter.js';
import { MacroEngine } from './scripts/macros/engine/MacroEngine.js';
import { addChatBackupsBrowser } from './scripts/chat-backups.js';
import { onboardingExperimentalMacroEngine } from './scripts/macros/engine/MacroDiagnostics.js';
import { compressRequest, setRequestCompressionConfig } from './scripts/request-compression.js';
import { canJumpToSwipeForMessage, canOpenSwipePickerForMessage, initSwipePicker } from './scripts/swipe-picker.js';
import { bootSelfProfilerFromStorage } from './scripts/self-profiler.js';
import { createPerformanceWatchdog } from './scripts/performance/watchdog.js';
import { createLukerDelivery, installFetchProxy, installFetchProxyForAllIframes, installLifecycleHooks } from './scripts/ws-delivery.js';
import { createGenerationOrchestrator } from './scripts/generation/orchestrator.js';
import {
    createGenerationRecoveryController,
    shouldUseLukerServerPersistenceForType,
    supportsLukerServerPersistence,
} from './scripts/generation/recovery-client.js';
import {
    createStreamingProcessorClass,
    createTempResponseLengthController,
} from './scripts/generation/streaming-processor.js';
import { createResponseExtractor } from './scripts/generation/response-extractor.js';
import {
    createNativeMobileShellController,
    isRunningInLukerAndroidApp as isRunningInLukerAndroidAppImpl,
    isRunningInLukerHarmonyApp as isRunningInLukerHarmonyAppImpl,
} from './scripts/shell/native-mobile-shell.js';
import {
    createMessageMediaPipeline,
    ensureMessageMediaIsArray as ensureMessageMediaIsArrayImpl,
    getMediaIndex as getMediaIndexImpl,
} from './scripts/messages/media-pipeline.js';
import {
    createMessageRenderer,
    formatCharacterAvatar as formatCharacterAvatarImpl,
} from './scripts/messages/renderer.js';
import {
    extractMathPlaceholders,
    restoreMathPlaceholders,
} from './scripts/lib/markdown-renderer.js';
import {
    clearPerSwipeExtraFields,
    createSwipeController,
    ensureSwipes as ensureSwipesImpl,
} from './scripts/chats/swipe-controller.js';
import { createMessageEditorController } from './scripts/messages/editor.js';
import { createCurrentChatToolsController } from './scripts/ui/current-chat-tools.js';
import { createChatDomBindings } from './scripts/ui/chat-dom-bindings.js';
import { createCharacterDomBindings } from './scripts/ui/character-dom-bindings.js';
import { createShellDomBindings } from './scripts/ui/shell-dom-bindings.js';
import { createCharacterCatalogController } from './scripts/character/catalog-controller.js';
import { createCharacterEditorController } from './scripts/character/editor-controller.js';
import { createChatSessionController } from './scripts/chats/session-controller.js';
import { createFlushableDebouncedSave } from './scripts/lib/settings-save-coordinator.js';
import { activePresetApiId, loadSettingsEnvelope } from './scripts/settings-resource-read.js';
import { PRESET_API_IDS, listPresetDocuments, loadPresetResources, readPresetDocument } from './scripts/named-resource-read.js';
import { peekPresetSlot } from './scripts/util/lazy-preset-slots.js';

installFrontendLogCapture();
initAndroidDebugTrail();
bootSelfProfilerFromStorage();

const performanceWatchdog = createPerformanceWatchdog({
    eventSource,
    getRequestHeaders,
    getEnvironmentContext: () => ({
        activeCharacter: !selected_group && this_chid !== undefined ? (characters?.[this_chid]?.name || '') : '',
        chatFloors: Array.isArray(chat) ? chat.length : 0,
        enabledExtensions: Array.isArray(extensionNames)
            ? extensionNames.filter((name) => !extension_settings?.disabledExtensions?.includes(name))
            : [],
    }),
});
performanceWatchdog.start();
eventSource.on(event_types.APP_READY, () => performanceWatchdog.onAppReady());

export function getPerformanceWatchdog() {
    return performanceWatchdog;
}

// Server-initiated abort from the request inspector. Only the tab that
// owns the main generation should run the user-stop path; quiet requests
// (memory extraction, agenda planning, …) just propagate the AbortError
// to their caller. Comparing against the tracked generation id keeps a
// quiet-request abort from cancelling the main chat reply.
function handleDeliveryServerAbort(requestId) {
    const mainGenerationId = getLastLukerGenerationIdForApi();
    if (!mainGenerationId || String(requestId) !== String(mainGenerationId)) {
        return;
    }
    stopGeneration();
}

function handleDeliveryReplayPersisted(requestId) {
    if (!queueReplayPersistedRecovery(requestId)) {
        return;
    }
    // If generation is already unlocked, finalize immediately; otherwise
    // Generate() / group-generation-controller drains deterministically
    // right after unlocking send and group generation state (safe under
    // smooth_streaming delays and multi-member group queues).
    if (!isGenerating()) {
        void drainPendingReplayPersistedRecovery();
    }
}

function ensureDeliveryFetchProxyInstalled() {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
        return null;
    }
    if (window.__lukerDelivery) {
        return window.__lukerDelivery;
    }
    const delivery = createLukerDelivery();
    const proxyOptions = {
        getExtraHeaders: () => getRequestHeaders({ omitContentType: true }),
        onServerAbort: handleDeliveryServerAbort,
        onReplayPersisted: handleDeliveryReplayPersisted,
    };
    installFetchProxy(delivery, proxyOptions);
    if (typeof document !== 'undefined') {
        installFetchProxyForAllIframes(delivery, proxyOptions);
    }
    setDeliveryClient(delivery);
    window.__lukerDelivery = delivery;
    return delivery;
}

// Install the WS delivery fetch proxy and synchronous iframe hooks at module
// load (before window.load, /csrf-token, and extensions) so scripts loaded
// early cannot bypass the proxy or capture unproxied iframe fetch instances.
ensureDeliveryFetchProxyInstalled();

// API OBJECT FOR EXTERNAL WIRING
const lukerApi = {
    libs,
    getContext,
};
globalThis.Luker = lukerApi;
globalThis.st = lukerApi;
globalThis.SillyTavern = lukerApi;


export {
    ANIMATION_DURATION_DEFAULT,
    CLIENT_VERSION,
    DEFAULT_PRINT_TIMEOUT,
    DEFAULT_SAVE_EDIT_TIMEOUT,
    EXTENSIONS_CLIENT_VERSION,
    abortStatusCheck,
    active_character,
    active_group,
    amount_gen,
    animation_duration,
    animation_easing,
    charDragDropHandler,
    characters,
    chat,
    chatDragDropHandler,
    chatLoadFailed,
    chat_metadata,
    comment_avatar,
    converter,
    create_save,
    default_avatar,
    default_user_avatar,
    depth_prompt_depth_default,
    depth_prompt_role_default,
    displayVersion,
    extension_prompts,
    isChatLoading,
    isChatSaving,
    is_send_press,
    lastSwipeInfo,
    main_api,
    max_context,
    menu_type,
    mesForShowdownParse,
    name1,
    name2,
    neutralCharacterName,
    online_status,
    recentSwipes,
    selected_button,
    setChatLoading,
    settings,
    settingsReady,
    streamingProcessor,
    swipeState,
    swipesHidden,
    systemUserName,
    system_avatar,
    talkativeness_default,
    this_chid,
    token,
} from './scripts/state/index.js';

export {
    attachFiles,
    clearPendingFileAttachments,
    getPendingFileAttachments,
    user_avatar,
    setUserAvatar,
    setImmersiveMode,
    getUserAvatars,
    getUserAvatar,
    nai_settings,
    isOdd,
    countOccurrences,
    renderTemplate,
    promptItemize,
    itemizedPrompts,
    saveItemizedPrompts,
    loadItemizedPrompts,
    itemizedParams,
    clearItemizedPrompts,
    replaceItemizedPromptText,
    deleteItemizedPrompts,
    findItemizedPromptSet,
    koboldai_settings,
    koboldai_setting_names,
    novelai_settings,
    novelai_setting_names,
    UNIQUE_APIS,
    CONNECT_API_MAP,
    system_messages,
    system_message_types,
    sendSystemMessage,
    getSystemMessageByType,
    event_types,
    eventSource,
    // Settles the card-bound chat-completion preset. Exported for the chat-open
    // paths that render before the CHAT_CHANGED handler applies it.
    maybeApplyCharacterBoundPreset,
    /** @deprecated Use setCharacterSettingsOverrides instead. */
    setCharacterSettingsOverrides as setScenarioOverride,
    /** @deprecated Use appendMediaToMessage instead. */
    appendMediaToMessage as appendImageToMessage,
    /** @deprecated Use getMaxPromptTokens instead. */
    getMaxPromptTokens as getMaxContextSize,
};

/**
 * Wait for page to load before continuing the app initialization.
 * Not a top-level await: modules evaluated after this one in the import cycle
 * (e.g. power-user.js) would wait on it, and WebKit may then run the ready
 * handler below before they initialize, throwing a TDZ ReferenceError.
 * @returns {Promise<void>}
 */
function waitForPageLoad() {
    return new Promise((resolve) => {
        if (document.readyState === 'complete') {
            resolve();
        } else {
            window.addEventListener('load', () => resolve(), { once: true });
        }
    });
}

// Configure toast library:
setToastTranslator(translate);
toastr.options = {
    positionClass: 'toast-top-center',
    closeButton: false,
    progressBar: true,
    showDuration: 250,
    hideDuration: 250,
    timeOut: 4000,
    extendedTimeOut: 10000,
    showEasing: 'linear',
    hideEasing: 'linear',
    showMethod: 'fadeIn',
    hideMethod: 'fadeOut',
    escapeHtml: true,
    onHidden: function () {
        // If we have any dialog still open, the last "hidden" toastr will remove the toastr-container. We need to keep it alive inside the dialog though
        // so the toasts still show up inside there.
        fixToastrForDialogs();
    },
};

export const characterGroupOverlay = new BulkEditOverlay();

const generationRecovery = createGenerationRecoveryController({
    getLastOpenAIGenerationId,
    isLastOpenAIReplyPersistedByServer,
    uuidv4,
    getSelectedGroup: () => selected_group,
    getGroups: () => groups,
    getChatElement: () => chatElement,
    isGenerating: () => isGenerating(),
    getCurrentChatId: () => getCurrentChatId(),
    getChatTransitionEpoch: () => getChatTransitionEpoch(),
    reloadCurrentChat: () => reloadCurrentChat(),
    finalizeAssistantMessageCore: (...args) => finalizeAssistantMessageCore(...args),
    saveChatConditional: () => saveChatConditional(),
    refreshChatWriteSnapshotsFromServer: () => refreshChatWriteSnapshotsFromServer(),
    playMessageSound,
    notifyMessageComplete,
    getThumbnailUrl: (type, file) => getThumbnailUrl(type, file),
    getRequestHeaders: () => getRequestHeaders(),
});
const {
    setLukerResponseMetaDisposer,
    resetLukerGenerationState,
    logLukerPersistenceDebug,
    applyLukerGenerationMetaForApi,
    applyLukerGenerationMetaFromHeaders,
    isLastLukerReplyPersistedByServerForApi,
    buildLukerGenerationRequestOptions,
    queueReplayPersistedRecovery,
    reconcileServerPersistedReply,
    stopLukerGenerationRecovery,
    startLukerGenerationRecovery,
} = generationRecovery;

export function getLastLukerGenerationIdForApi(api = main_api) {
    return generationRecovery.getLastLukerGenerationIdForApi(api);
}

export async function drainPendingReplayPersistedRecovery() {
    return generationRecovery.drainPendingReplayPersistedRecovery();
}

export function whenFirstRunOnboardingDone() {
    return firstRunOnboardingPromise;
}

/**
 * Returns whether the current session booted with `settings.firstRun === true`,
 * even after `doOnboarding` flips `firstRun` to `false`.
 * @returns {boolean}
 */
export function wasFirstRunAtBoot() {
    return firstRunAtBoot;
}
const nativeMobileShell = createNativeMobileShellController({
    getPowerUser: () => power_user,
    saveSettingsDebounced: () => saveSettingsDebounced(),
    syncNativeSystemBarsColor: () => syncNativeSystemBarsColor(),
    getSelectedGroup: () => selected_group,
    closeCurrentChat: () => closeCurrentChat(),
});
const {
    updateImmersiveModeUi,
    onImmersiveFullscreenChanged,
    toggleImmersiveMode,
} = nativeMobileShell;

export function isRunningInLukerAndroidApp() {
    return isRunningInLukerAndroidAppImpl();
}

export function isRunningInLukerHarmonyApp() {
    return isRunningInLukerHarmonyAppImpl();
}

function setImmersiveMode(...args) {
    return nativeMobileShell.setImmersiveMode(...args);
}

nativeMobileShell.installWindowNativeHooks();

// Saved here for performance reasons
const messageTemplate = $('#message_template .mes');
export const chatElement = $('#chat');

const chatIntegrityStore = createChatIntegrityStore({
    getActiveTarget: () => resolveChatStateTarget(),
    getLiveChatMetadata: () => chat_metadata,
    clone: cloneAsJsonWire,
});

export const saveSettingsDebounced = createFlushableDebouncedSave(
    (loopCounter = 0, options = undefined) => saveSettings(loopCounter, options),
    DEFAULT_SAVE_EDIT_TIMEOUT,
);
export const saveCharacterDebounced = debounce(() => $('#create_button').trigger('click'), DEFAULT_SAVE_EDIT_TIMEOUT);

/**
 * Prints the character list in a debounced fashion without blocking, with a delay of 100 milliseconds.
 * Use this function instead of a direct `printCharacters()` whenever the reprinting of the character list is not the primary focus.
 *
 * The printing will also always reprint all filter options of the global list, to keep them up to date.
 */
export const printCharactersDebounced = debounce(() => { printCharacters(false); }, DEFAULT_PRINT_TIMEOUT);

export { extension_prompt_types, extension_prompt_roles };

// downstream-limit(protocol): public extension prompt API sentinel upper depth bound exported for callers and authors-note positioning
export const MAX_INJECTION_DEPTH = 10000;

function syncUpdateCenterControls() {
    const controlsEl = document.getElementById('luker_update_controls');
    const ringSelect = document.getElementById('luker_update_ring');
    const show = userControlsReady
        && Boolean(latestClientVersionData)
        && latestClientVersionData.updateCheckDisabled !== true
        && isAdmin();
    if (controlsEl instanceof HTMLElement) {
        controlsEl.hidden = !show;
        $(controlsEl).toggle(show);
    }
    if (ringSelect instanceof HTMLSelectElement) {
        const ringValue = typeof latestClientVersionData?.updateRing === 'string'
            ? latestClientVersionData.updateRing
            : '';
        const placeholderOption = ringSelect.querySelector('option[value=""]');
        if (placeholderOption instanceof HTMLOptionElement) {
            placeholderOption.hidden = Boolean(ringValue);
        }
        ringSelect.value = ringValue;
        syncLukerSelect(ringSelect);
    }
}

const updateCenter = createUpdateCenterController({
    getRequestHeaders,
    isAdmin,
    getVersionData: async () => latestClientVersionData ?? await getClientVersion(),
    onRingPersisted: (ring) => {
        if (latestClientVersionData) {
            latestClientVersionData.updateRing = ring;
        }
        syncUpdateCenterControls();
    },
    translate,
});

const settingsOnboarding = createSettingsOnboardingController({
    getPowerUser: () => power_user,
    getNotificationEnvironment: (...args) => getNotificationEnvironment(...args),
    ensureMessageNotificationPermission: (...args) => ensureMessageNotificationPermission(...args),
    applyMessageNotificationPreference: (...args) => applyMessageNotificationPreference(...args),
    applyMobileKeepAliveChoice: (...args) => applyMobileKeepAliveChoice(...args),
    isMobile: (...args) => isMobile(...args),
    hasNativeKeepAliveBridge: (...args) => hasNativeKeepAliveBridge(...args),
    isKeepAliveSupported: (...args) => isKeepAliveSupported(...args),
    getKeepAlivePlatform: (...args) => getKeepAlivePlatform(...args),
    getAvailableWebModes: (...args) => getAvailableWebModes(...args),
    primePipKeepAlive: (...args) => primePipKeepAlive(...args),
    releasePipKeepAlive: (...args) => releasePipKeepAlive(...args),
    setKeepAliveMode: (...args) => setKeepAliveMode(...args),
    translate: (...args) => translate(...args),
});

/**
 * Registers an extension startup onboarding prompt to run sequentially after core prompts.
 * @param {{ id: string, shouldPrompt: () => boolean, run: () => Promise<void> }} promptDef
 * @returns {() => void} Unregister callback
 */
export function registerStartupOnboardingPrompt(promptDef) {
    return settingsOnboarding.registerPrompt(promptDef);
}

/**
 * Marks an onboarding prompt ID completed and persists settings, rolling back on failure.
 * @param {string} id
 * @returns {Promise<{ ok: boolean, persisted: boolean }>}
 */
export async function completeOnboardingPrompt(id) {
    return persistOnboardingCompleted({
        getPowerUser: () => power_user,
        id,
        saveSettings,
    });
}

async function getClientVersion() {
    try {
        const response = await fetch('/version');
        const data = await response.json();
        setLatestClientVersionData(data);
        setClientVersion(data.agent);
        setExtensionsClientVersion(data.compatAgent || data.agent || EXTENSIONS_CLIENT_VERSION);
        const lukerVersion = data.lukerVersion || data.pkgVersion;
        setDisplayVersion(formatLukerDisplayVersion(lukerVersion, {
            gitBranch: data.gitBranch,
            gitRevision: data.gitRevision,
            gitTag: data.gitTag,
        }));
        setCurrentVersion(lukerVersion);

        const stCompatVersion = data.stCompatVersion || '1.20.1';
        $('#version_display').text(`${displayVersion} · SillyTavern ${stCompatVersion}`);
        $('#version_display_welcome').text(displayVersion);
        syncUpdateCenterControls();

        return data;
    } catch (err) {
        console.error('Couldn\'t get client version', err);
        return null;
    }
}

export function reloadMarkdownProcessor() {
    setConverter(new showdown.Converter({
        emoji: true,
        literalMidWordUnderscores: true,
        parseImgDimensions: true,
        tables: true,
        underline: true,
        simpleLineBreaks: true,
        strikethrough: true,
        disableForced4SpacesIndentedSublists: true,
        extensions: [markdownUnderscoreExt()],
    }));

    // Inject the dinkus extension after creating the converter
    // Maybe move this into power_user init?
    converter.addExtension(markdownExclusionExt(), 'exclusion');

    return converter;
}

export function getCurrentChatId() {
    if (selected_group) {
        return groups.find(x => x.id == selected_group)?.chat_id;
    } else if (this_chid !== undefined) {
        return characters[this_chid]?.chat;
    }
}

export const isGenerating = () => isGenerationInFlight();

export const entitiesFilter = new FilterHelper(printCharactersDebounced);

export function getRequestHeaders({ omitContentType = false } = {}) {
    const headers = {
        'Content-Type': 'application/json',
        'X-CSRF-Token': token,
    };

    if (omitContentType) {
        delete headers['Content-Type'];
    }

    return headers;
}

/**
 * @typedef {object} UploadProgress
 * @property {number} loaded Bytes uploaded so far (1 once upload completes)
 * @property {number} total  Total bytes to upload (1 once upload completes)
 * @property {boolean} [done] True once the upload portion of the request has finished
 */

/**
 * @typedef {object} UploadResponse
 * @property {boolean} ok      True if the HTTP status is in 200-299
 * @property {number} status   HTTP status code
 * @property {string} text     Raw response body
 * @property {() => any} json  Lazily parse the body as JSON ({} on parse failure)
 */

/**
 * Posts FormData via XMLHttpRequest so the caller can observe upload progress.
 * Fetch in browsers cannot report request body upload progress today, which made
 * large user-data restore requests look "stuck" with no feedback.
 *
 * @param {string} url
 * @param {FormData} formData
 * @param {object} [options]
 * @param {(progress: UploadProgress) => void} [options.onProgress] Called as bytes are sent, then once with done=true after the upload finishes
 * @param {(chunk: string) => void} [options.onResponseChunk] Called with each newly-appended slice of response text while the server streams data
 * @param {Record<string,string>} [options.headers] Overrides the default getRequestHeaders({ omitContentType: true })
 * @returns {Promise<UploadResponse>}
 */
export function uploadWithProgress(url, formData, { onProgress = null, onResponseChunk = null, headers = null } = {}) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);

        const effectiveHeaders = headers || getRequestHeaders({ omitContentType: true });
        for (const [name, value] of Object.entries(effectiveHeaders)) {
            if (value !== undefined && value !== null) {
                xhr.setRequestHeader(name, String(value));
            }
        }

        if (typeof onProgress === 'function' && xhr.upload) {
            xhr.upload.addEventListener('progress', (event) => {
                if (event.lengthComputable) {
                    onProgress({ loaded: event.loaded, total: event.total });
                }
            });
            xhr.upload.addEventListener('load', () => {
                onProgress({ loaded: 1, total: 1, done: true });
            });
        }

        if (typeof onResponseChunk === 'function') {
            let deliveredLength = 0;
            xhr.addEventListener('progress', () => {
                const text = xhr.responseText || '';
                if (text.length > deliveredLength) {
                    const slice = text.slice(deliveredLength);
                    deliveredLength = text.length;
                    try { onResponseChunk(slice); } catch { /* observer errors must not abort the upload */ }
                }
            });
        }

        xhr.addEventListener('load', () => {
            const text = xhr.responseText || '';
            resolve({
                ok: xhr.status >= 200 && xhr.status < 300,
                status: xhr.status,
                text,
                json() {
                    try { return text ? JSON.parse(text) : {}; } catch { return {}; }
                },
            });
        });
        xhr.addEventListener('error', () => reject(new Error(t`Network error during upload`)));
        xhr.addEventListener('abort', () => reject(new Error(t`Upload aborted`)));

        xhr.send(formData);
    });
}

export function getSlideToggleOptions() {
    return {
        miliseconds: animation_duration * 1.5,
        transitionFunction: animation_duration > 0 ? 'ease-in-out' : 'step-start',
    };
}

$.ajaxPrefilter((options, originalOptions, xhr) => {
    xhr.setRequestHeader('X-CSRF-Token', token);
});

/**
 * Pings the STserver to check if it is reachable.
 * @returns {Promise<boolean>} True if the server is reachable, false otherwise.
 */
export async function pingServer() {
    try {
        const result = await fetch('api/ping', {
            method: 'POST',
            headers: getRequestHeaders({ omitContentType: true }),
        });

        if (!result.ok) {
            return false;
        }

        return true;
    } catch (error) {
        console.error('Error pinging server', error);
        return false;
    }
}

//MARK: firstLoadInit
async function firstLoadInit() {
    startupDiagnostics.begin();
    startupDiagnostics.enterStage('csrf-and-ws');
    console.debug('[init] firstLoadInit start');
    performance.mark('[init] start');
    installSettingsGetRequestInterceptor();

    try {
        const tokenResponse = await fetch('/csrf-token');
        const tokenData = await tokenResponse.json();
        setToken(tokenData.token);
    } catch {
        toastr.error(t`Couldn't get CSRF token. Please refresh the page.`, t`Error`, { timeOut: 0, extendedTimeOut: 0, preventDuplicates: true });
        throw new Error('Initialization failed');
    }

    // Connect the WebSocket delivery channel whose fetch proxy was installed
    // synchronously at module boot. Ticket minting reuses the just-set CSRF
    // token via getRequestHeaders(). Any /generate request issued before
    // connect resolves is queued by the proxy and flushed as soon as the
    // socket opens. If connect fails outright we still surface a loud error —
    // the server requires x-luker-request-id and /generate cannot fall back to
    // plain HTTP under the new architecture.
    try {
        const delivery = ensureDeliveryFetchProxyInstalled() || createLukerDelivery();
        try {
            await delivery.connect(async () => {
                const resp = await fetch('/api/ws-ticket', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                });
                if (!resp.ok) throw new Error(`ws-ticket HTTP ${resp.status}`);
                const data = await resp.json();
                if (!data || typeof data.ticket !== 'string' || !data.ticket) {
                    throw new Error('ws-ticket: malformed response');
                }
                return data.ticket;
            });
        } finally {
            // Page-lifecycle hooks: force a reconnect on tab-becomes-visible and
            // on network-back-online. Installed in `finally` after initial connect
            // settles so we don't fight the initial connect race while still
            // ensuring recovery if the initial connect times out or fails.
            installLifecycleHooks(delivery);
        }
    } catch (err) {
        console.error('[ws-delivery] Boot failed — /generate requests will hang or 400:', err?.message || err);
        try {
            toastr.error(
                t`WebSocket delivery failed to start. Chat and plugin generation will not work. Check console for details.`,
                t`Connection error`,
                { timeOut: 0, extendedTimeOut: 0, preventDuplicates: true },
            );
        } catch { /* toastr may not be ready yet */ }
    }

    startupDiagnostics.completeStage('csrf-and-ws');
    startupDiagnostics.enterStage('settings');
    console.debug('[init] csrf-token done, showing loader');
    showLoader();
    const clientVersionPromise = getClientVersion();
    const bootstrapPromise = fetchBootstrapSnapshot();
    const settingsBootstrapPublication = getSettingsReadPublication();
    const settingsPayloadPromise = loadSettingsEnvelopeOnFreshSnapshot({ bootstrap: true }).then(
        value => ({ ok: true, value }),
        error => ({ ok: false, error }),
    );
    registerPromptManagerMigration();
    initDomHandlers();
    initStandaloneMode();
    initLibraryShims();
    addShowdownPatch(showdown);
    addDOMPurifyHooks();
    reloadMarkdownProcessor();
    applyBrowserFixes();
    await clientVersionPromise;
    await initSecrets();
    console.debug('[init] fetching bootstrap snapshot...');
    const bootstrapSnapshot = await bootstrapPromise;
    console.debug('[init] bootstrap snapshot received');
    if (bootstrapSnapshot?.secret_state) {
        primeSecretStateSnapshot(bootstrapSnapshot.secret_state);
    }
    await readSecretState();
    await initLocales();
    initChatUtilities();
    initDefaultSlashCommands();
    registerReasoningSlashCommands();
    initTextGenModels();
    initOpenAI();
    initTextGenSettings();
    initKoboldSettings();
    initNovelAISettings();
    initSystemPrompts();
    console.debug('[init] calling getSettings...');
    let settingsPayload;
    try {
        const settingsPayloadResult = await settingsPayloadPromise;
        if (!settingsPayloadResult.ok) {
            throw settingsPayloadResult.error;
        }
        settingsPayload = settingsPayloadResult.value;
    } catch (error) {
        console.error('Failed to load settings resources', error);
        if (isLoaderVisible()) {
            await hideLoader();
        }
        toastr.error(t`Failed to load settings resources.`, t`Error`, { timeOut: 0, extendedTimeOut: 0, preventDuplicates: true });
        throw error;
    }
    await getSettings({
        bootstrap: true,
        payload: settingsPayload,
        snapshotBaseline: settingsBootstrapPublication === getSettingsReadPublication() && !settingsSaveCoordinator.getInFlightPromise(),
    });
    setUserControlsReady(true);
    syncUpdateCenterControls();
    console.debug('[init] getSettings done');
    performance.mark('[init] getSettings done');
    await checkOpenRouterAuth();
    const shouldAutoloadCurrentChat = Boolean(power_user.auto_load_chat && (active_character || active_group));
    if (!shouldAutoloadCurrentChat) {
        primeRecentChatsSnapshotPromise(fetchRecentChatsSnapshot());
    }
    initWelcomeScreen();
    initKeyboard();
    initDynamicStyles();
    initNavPanelPins();
    initSendTextareaState();
    restoreCharacterSearchVisibility();

    if (isLoaderVisible()) {
        console.debug('[init] hiding loader');
        await hideLoader();
        console.debug('[init] loader hidden');
        performance.mark('[init] loader hidden');
    }
    startupDiagnostics.completeStage('settings');
    const startupTaskFailures = [];
    const onStartupTaskError = (failure) => startupTaskFailures.push(failure);

    startupDiagnostics.enterStage('batch-1');
    await fixViewport();
    await yieldToBrowser();
    console.debug('[init] initPresetManager start');
    await initPresetManager();
    console.debug('[init] initPresetManager done');

    if (bootstrapSnapshot) {
        primeUserAvatarsSnapshot(bootstrapSnapshot.avatars);
        primeGroupsSnapshot(bootstrapSnapshot.groups);
        primeCharactersSnapshot(bootstrapSnapshot.characters);
    }

    console.debug('[init] startup tasks batch 1 start');
    await runStartupTasks('batch-1', [
        { name: 'initTags', run: () => initTags() },
        { name: 'initBookmarks', run: () => initBookmarks() },
        { name: 'initBackgrounds', run: () => initBackgrounds() },
        { name: 'initAuthorsNote', run: () => initAuthorsNote() },
        { name: 'getUserAvatars', run: () => getUserAvatars(true, user_avatar) },
        { name: 'getCharacters', run: () => getCharacters() },
    ], { diagnostics: startupDiagnostics, onTaskError: onStartupTaskError });
    console.debug('[init] startup tasks batch 1 done');
    performance.mark('[init] batch1 done');
    startupDiagnostics.completeStage('batch-1');
    await yieldToBrowser();

    if (!shouldAutoloadCurrentChat) {
        startupDiagnostics.enterStage('welcome-screen');
        console.debug('[init] openWelcomeScreen start');
        await openWelcomeScreen({ force: true });
        console.debug('[init] openWelcomeScreen done');
        startupDiagnostics.completeStage('welcome-screen');
        await yieldToBrowser();
    }

    // Bind pure-sync, zero-network core UI handlers after first paint and
    // before third-party extension activation so a slow or broken extension
    // cannot leave core panels (such as World Info) unresponsive.
    startupDiagnostics.enterStage('core-ui');
    console.debug('[init] startup tasks core-ui start');
    await runStartupTasks('core-ui', [
        { name: 'initTextGenModelSelects', run: () => initTextGenModelSelects() },
        { name: 'initWorldInfo', run: () => initWorldInfo() },
        { name: 'initHorde', run: () => initHorde() },
        { name: 'initStats', run: () => initStats() },
        { name: 'initCfg', run: () => initCfg() },
        { name: 'initLogprobs', run: () => initLogprobs() },
        { name: 'initInputMarkdown', run: () => initInputMarkdown() },
        { name: 'initServerHistory', run: () => initServerHistory() },
        { name: 'initUserSettingsUi', run: () => initUserSettingsUi() },
        {
            name: 'enhanceHighFrequencyPanelSelects',
            run: () => {
                registerDeferredDrawerSelects('user-settings-block', {
                    options: { translate },
                });
                registerDeferredDrawerSelects('rm_api_block', {
                    excludeSelector: '#featherless_model',
                    options: { translate },
                });
            },
        },
        { name: 'initSettingsSearch', run: () => initSettingsSearch() },
        { name: 'initBulkEdit', run: () => initBulkEdit() },
        { name: 'initReasoning', run: () => initReasoning() },
        { name: 'initDataMaid', run: () => initDataMaid() },
        { name: 'initItemizedPrompts', run: () => initItemizedPrompts() },
        { name: 'initAccessibility', run: () => initAccessibility() },
        { name: 'initSwipePicker', run: () => initSwipePicker() },
        { name: 'addDebugFunctions', run: () => addDebugFunctions() },
        {
            name: 'registerSkillEmbedLifecycle',
            run: () => {
                // Hook the skills embed lifecycle (import dialogs, preset export
                // bundling, delete cascades) into the core boot sequence so it
                // works whether or not the orchestrator extension is enabled.
                registerSkillEmbedLifecycle({ context: getContext(), t: translate });
            },
        },
        {
            name: 'bindPresetDeleteCacheInvalidation',
            run: () => {
                // Drop the batched preset-state read cache for a preset the
                // moment PRESET_DELETED fires. The server-side PresetRepo.delete
                // is now atomic (main doc + every sidecar in one transaction),
                // so this is purely local cleanup so subsequent
                // getPresetStateBatch calls don't return stale rows for a name
                // that has just been deleted (or reused for a new preset).
                eventSource.on(event_types.PRESET_DELETED, async ({ apiId, name } = {}) => {
                    if (!apiId || !name) return;
                    await invalidateAllPresetStateRequestCache({ apiId, name });
                });
            },
        },
        {
            name: 'bootAiBridgeClient',
            run: () => {
                void connectAiBridge();
            },
        },
    ], { diagnostics: startupDiagnostics, onTaskError: onStartupTaskError });
    console.debug('[init] startup tasks core-ui done');
    performance.mark('[init] core-ui done');
    startupDiagnostics.completeStage('core-ui');

    startupDiagnostics.enterStage('extensions');
    console.debug('[init] startup tasks batch 2 start (extensions)');
    await runStartupTasks('extensions', [
        { name: 'initSystemMessages', run: () => initSystemMessages() },
        { name: 'initAnnouncements', run: () => initAnnouncements() },
        {
            name: 'initWhatsNew',
            run: () => {
                const whatsNewPromise = initWhatsNew({
                    getRequestHeaders,
                    getLocale: getCurrentLocale,
                    translate,
                    waitForAnnouncements: whenCriticalAnnouncementsDone,
                });
                const updateCheckPromise = updateCenter.runStartupCheck({
                    waitForPrerequisites: async () => {
                        await whenFirstRunOnboardingDone();
                        await whenCriticalAnnouncementsDone();
                        await whatsNewPromise;
                    },
                });
                void settingsOnboarding.runStartupOnboarding({
                    waitForPrerequisites: async () => {
                        await whenFirstRunOnboardingDone();
                        await whenCriticalAnnouncementsDone();
                        await whatsNewPromise;
                        await updateCheckPromise;
                    },
                });
            },
        },
        { name: 'initExtensions', run: () => initExtensions() },
        { name: 'bootstrapExtensions', run: () => bootstrapExtensions() },
        { name: 'initExtensionSlashCommands', run: () => initExtensionSlashCommands() },
        { name: 'ToolManager.initToolSlashCommands', run: () => ToolManager.initToolSlashCommands() },
        { name: 'initTokenizers', run: () => initTokenizers() },
        { name: 'initPersonas', run: () => initPersonas() },
        { name: 'initSlashCommandAutoComplete', run: () => initSlashCommandAutoComplete() },
        { name: 'initMacroAutoComplete', run: () => loadMacroAutoCompleteModule().then(({ initMacroAutoComplete }) => initMacroAutoComplete()) },
    ], { diagnostics: startupDiagnostics, onTaskError: onStartupTaskError });
    console.debug('[init] startup tasks batch 2 done');
    performance.mark('[init] batch2 done');
    startupDiagnostics.completeStage('extensions');
    await yieldToBrowser();

    startupDiagnostics.enterStage('post-extensions');
    console.debug('[init] startup tasks batch 3 start');
    await runStartupTasks('post-extensions', [
        { name: 'initRossMods', run: () => initRossMods() },
        { name: 'initScrapers', run: () => initScrapers() },
        { name: 'initCustomSelectedSamplers', run: () => initCustomSelectedSamplers() },
        { name: 'doDailyExtensionUpdatesCheck', run: () => doDailyExtensionUpdatesCheck() },
    ], { diagnostics: startupDiagnostics, onTaskError: onStartupTaskError });
    console.debug('[init] startup tasks batch 3 done');
    performance.mark('[init] batch3 done');
    startupDiagnostics.completeStage('post-extensions');

    startupDiagnostics.enterStage('app-ready');
    await runStartupTasks('app-ready', [
        {
            name: 'APP_INITIALIZED',
            run: async () => {
                await eventSource.emit(event_types.APP_INITIALIZED);
                startupDiagnostics.markAppInitialized();
            },
        },
        {
            name: 'APP_READY',
            run: async () => {
                await eventSource.emit(event_types.APP_READY);
                startupDiagnostics.markAppReady();
            },
        },
    ], { diagnostics: startupDiagnostics, onTaskError: onStartupTaskError });
    startupDiagnostics.completeStage('app-ready');

    markInitialStartupReady();
    startupDiagnostics.complete();
    if (startupTaskFailures.length > 0) {
        const failedNames = startupTaskFailures.map((failure) => failure.name).join(', ');
        try {
            toastr.error(
                t`Startup initialization failed for: ${failedNames}`,
                t`Error`,
                { timeOut: 0, extendedTimeOut: 0, preventDuplicates: true },
            );
        } catch { /* toastr may be unavailable in non-UI environments */ }
    }
    console.debug('[init] firstLoadInit complete');
    performance.mark('[init] complete');
    initDebugExportButton();
}

async function fixViewport() {
    document.body.style.position = 'absolute';
    await delay(1);
    document.body.style.position = '';
}

async function yieldToBrowser() {
    await new Promise(resolve => requestAnimationFrame(resolve));
    await delay(0);
}

let macroAutoCompleteModulePromise;

function loadMacroAutoCompleteModule() {
    return macroAutoCompleteModulePromise ??= import('./scripts/autocomplete/MacroAutoComplete.js');
}

function initStandaloneMode() {
    const isPwaMode = window.matchMedia('(display-mode: standalone)').matches;
    if (isPwaMode) {
        $('body').addClass('PWA');
    }
}

export function cancelStatusCheck(reason = 'Manually cancelled status check') {
    if (isCustomConnectionTransition()) return;
    abortStatusCheck?.abort(new AbortReason(reason));
    setAbortStatusCheck(new AbortController());
    setOnlineStatus('no_connection');
}

export function displayOnlineStatus() {
    if (online_status == 'no_connection') {
        $('.online_status_indicator').removeClass('success');
        $('.online_status_text').text($('#API-status-top').attr('no_connection_text'));
    } else {
        $('.online_status_indicator').addClass('success');
        $('.online_status_text').text(online_status);
    }
}

/**
 * Sets the duration of JS animations.
 * @param {number} ms Duration in milliseconds. Resets to default if null.
 */
export function setAnimationDuration(ms = null) {
    setAnimationDurationValue(ms ?? ANIMATION_DURATION_DEFAULT);
    // Set CSS variable to document
    document.documentElement.style.setProperty('--animation-duration', `${animation_duration}ms`);
}

/**
 * Sets the currently active character
 * @param {object|number|string} [entityOrKey] - An entity with id property (character, group, tag), or directly an id or tag key. If not provided, the active character is reset to `null`.
 */
export function setActiveCharacter(entityOrKey) {
    const hasKey = entityOrKey !== null && entityOrKey !== undefined && entityOrKey !== '';
    setActiveCharacterValue(hasKey ? getTagKeyForEntity(entityOrKey) : null);
    if (active_character) setActiveGroupValue(null);
}

/**
 * Sets the currently active group.
 * @param {object|number|string} [entityOrKey] - An entity with id property (character, group, tag), or directly an id or tag key. If not provided, the active group is reset to `null`.
 */
export function setActiveGroup(entityOrKey) {
    const hasKey = entityOrKey !== null && entityOrKey !== undefined && entityOrKey !== '';
    setActiveGroupValue(hasKey ? getTagKeyForEntity(entityOrKey) : null);
    if (active_group) setActiveCharacterValue(null);
}

export function startStatusLoading() {
    $('.api_loading').show();
    $('.api_button').addClass('disabled');
}

export function stopStatusLoading() {
    $('.api_loading').hide();
    $('.api_button').removeClass('disabled');
}

export function resultCheckStatus() {
    displayOnlineStatus();
    stopStatusLoading();
}

const characterCatalog = createCharacterCatalogController({
    get DOMPurify() { return DOMPurify; },
    get Popup() { return Popup; },
    get POPUP_TYPE() { return POPUP_TYPE; },
    get POPUP_RESULT() { return POPUP_RESULT; },
    get FILTER_TYPES() { return FILTER_TYPES; },
    get FILTER_STATES() { return FILTER_STATES; },
    get tag_filter_type() { return tag_filter_type; },
    get tag_import_setting() { return tag_import_setting; },
    get PAGINATION_TEMPLATE() { return PAGINATION_TEMPLATE; },
    get INTERACTABLE_CONTROL_CLASS() { return INTERACTABLE_CONTROL_CLASS; },
    getGroups: () => groups,
    getTags: () => tags,
    setCharacterId,
    setCharacterName,
    setActiveCharacter,
    resetSelectedGroup,
    getSelectedGroup: () => selected_group,
    getSafetyChat: () => SAFETY_CHAT,
    setMenuType,
    getPowerUser: () => power_user,
    getEntitiesFilter: () => entitiesFilter,
    getAccountStorage: () => accountStorage,
    getSaveCharacterDebounced: () => saveCharacterDebounced,
    getRequestHeaders,
    consumePrimedCharactersSnapshot: (...args) => consumePrimedCharactersSnapshot(...args),
    loadGroups: (...args) => getGroups(...args),
    humanizedDateTime,
    getCharacterName: (...args) => getCharacterName(...args),
    isCharacterFavorite: (...args) => isCharacterFavorite(...args),
    getCharacterCreatorNotes: (...args) => getCharacterCreatorNotes(...args),
    getCharacterDescription: (...args) => getCharacterDescription(...args),
    getCharacterWorld: (...args) => getCharacterWorld(...args),
    getCharacterVersion: (...args) => getCharacterVersion(...args),
    getCharacterSystemPrompt: (...args) => getCharacterSystemPrompt(...args),
    getCharacterPostHistoryInstructions: (...args) => getCharacterPostHistoryInstructions(...args),
    getCharacterTags: (...args) => getCharacterTags(...args),
    getCharacterCreator: (...args) => getCharacterCreator(...args),
    getCharacterPersonality: (...args) => getCharacterPersonality(...args),
    getCharacterFirstMessage: (...args) => getCharacterFirstMessage(...args),
    getCharacterScenario: (...args) => getCharacterScenario(...args),
    getCharacterDepthPromptPrompt: (...args) => getCharacterDepthPromptPrompt(...args),
    getCharacterDepthPromptDepth: (...args) => getCharacterDepthPromptDepth(...args),
    getCharacterDepthPromptRole: (...args) => getCharacterDepthPromptRole(...args),
    getCharacterTalkativeness: (...args) => getCharacterTalkativeness(...args),
    getCharacterMesExample: (...args) => getCharacterMesExample(...args),
    getThumbnailUrl: (...args) => getThumbnailUrl(...args),
    bumpThumbnailVersion: (...args) => bumpThumbnailVersion(...args),
    getPermanentAssistantAvatar,
    filterByTagState,
    isBogusFolder,
    isBogusFolderOpen,
    compareTagsForSort,
    isFilterState,
    sortEntitiesList,
    printTagList,
    printTagFilters,
    applyTagsOnCharacterSelect,
    applyTagsOnGroupSelect,
    getGroupBlock,
    getGroupAvatar,
    getTagBlock,
    importTags,
    renderTemplateAsync,
    callGenericPopup,
    favsToHotswap,
    updatePersonaConnectionsAvatarList,
    get localizePagination() { return localizePagination; },
    get renderPaginationDropdown() { return renderPaginationDropdown; },
    get paginationDropdownChangeHandler() { return paginationDropdownChangeHandler; },
    flashHighlight,
    waitUntilCondition,
    delay,
    escapeHtml,
    cancelDebounce,
    shouldBlockChatSwitchWhileSaving: (...args) => shouldBlockChatSwitchWhileSaving(...args),
    confirmChatSwitchGuard: (...args) => confirmChatSwitchGuard(...args),
    waitForChatSwitchAvailability: (...args) => waitForChatSwitchAvailability(...args),
    clearChat: (...args) => clearChat(...args),
    getChatTransitionEpoch: (...args) => getChatTransitionEpoch(...args),
    beginChatTransition: (...args) => beginChatTransition(...args),
    endChatTransition: (...args) => endChatTransition(...args),
    startChatOpen,
    watchChatOpens,
    isChatLoadFailed: () => chatLoadFailed,
    cancelTtsPlay: (...args) => cancelTtsPlay(...args),
    loadChat: (...args) => getChat(...args),
    selectRightMenuWithAnimation: (...args) => selectRightMenuWithAnimation(...args),
    formatCreatorNotes,
    timestampToMoment,
    setWorldInfoButtonClass,
    checkEmbeddedWorld,
    isExternalMediaAllowed,
    saveSettingsDebounced,
    saveMetadata: (...args) => saveMetadata(...args),
    flushPendingSettingsSave: (...args) => flushPendingSettingsSave(...args),
    reconcileServerSettingsDelta: (...args) => reconcileServerSettingsDelta(...args),
    invalidatePresetStateCache: (...args) => invalidatePresetStateCache(...args),
    renameGroupMember,
    fetchMediaDeletionCandidates,
    promptMediaDeletion,
    syncAfterBatchLorebooksMutated: (...args) => syncAfterBatchLorebooksMutated(...args),
    maybeApplyCharacterBoundPreset,
    printMessages: (...args) => printMessages(...args),
    refreshActiveGroupMembers: (groupId) => {
        if (menu_type === 'group_edit') {
            select_group_chats(groupId, true);
        }
    },
    selectGroupMenu: (groupId) => select_group_chats(groupId, false),
    getCurrentChatId: (...args) => getCurrentChatId(...args),
    read_avatar_load: (...args) => read_avatar_load(...args),
});

const {
    sanitizeDefaultChatPrefix,
    select_rm_characters,
    performCharacterRename,
} = characterCatalog;

export async function selectCharacterById(id, options = {}) {
    return characterCatalog.selectCharacterById(id, options);
}

export async function printCharacters(fullRefresh = false) {
    return characterCatalog.printCharacters(fullRefresh);
}

export function characterToEntity(character, id) {
    return characterCatalog.characterToEntity(character, id);
}

export function groupToEntity(group) {
    return characterCatalog.groupToEntity(group);
}

export function tagToEntity(tag) {
    return characterCatalog.tagToEntity(tag);
}

export function getEntitiesList(options = {}) {
    return characterCatalog.getEntitiesList(options);
}

export async function getOneCharacter(avatarUrl, options = {}) {
    return characterCatalog.getOneCharacter(avatarUrl, options);
}

export function getCharacterSource(chId) {
    return characterCatalog.getCharacterSource(chId);
}

export async function getCharacters(options = {}) {
    return characterCatalog.getCharacters(options);
}

export async function duplicateCharacter(options = {}) {
    return characterCatalog.duplicateCharacter(options);
}

export async function renameCharacter(name = null, options = {}) {
    return characterCatalog.renameCharacter(name, options);
}

export function buildAvatarList(block, entities, options = {}) {
    return characterCatalog.buildAvatarList(block, entities, options);
}

export async function unshallowCharacter(characterId) {
    return characterCatalog.unshallowCharacter(characterId);
}

export function select_rm_info(type, charId, previousCharId = null) {
    return characterCatalog.select_rm_info(type, charId, previousCharId);
}

export function select_selected_character(chid, options = {}) {
    return characterCatalog.select_selected_character(chid, options);
}

export async function setCharacterSettingsOverrides() {
    return characterCatalog.setCharacterSettingsOverrides();
}

export async function processDroppedFiles(files, data = new Map(), options = {}) {
    return characterCatalog.processDroppedFiles(files, data, options);
}

export async function handleDeleteCharacter(characterId, deleteChats) {
    return characterCatalog.handleDeleteCharacter(characterId, deleteChats);
}

export async function deleteCharacter(characterKey, options = {}) {
    return characterCatalog.deleteCharacter(characterKey, options);
}

const chatSessionController = createChatSessionController({
    get DOMPurify() { return DOMPurify; },
    get POPUP_TYPE() { return POPUP_TYPE; },
    get POPUP_RESULT() { return POPUP_RESULT; },
    get loader() { return loader; },
    get regex_placement() { return regex_placement; },
    get system_message_types() { return system_message_types; },
    startChatLoad,
    startChatOpen,
    watchChatOpens,
    reloadAfterChatLoadError,
    isChatLoadFailed: () => chatLoadFailed,
    getGroups: () => groups,
    getSelectedGroup: () => selected_group,
    getChatElement: () => chatElement,
    getItemizedPrompts: () => itemizedPrompts,
    getSaveCharacterDebounced: () => saveCharacterDebounced,
    getChatTransitionCoordinator: () => chatTransitionCoordinator,
    beginChatTransition: (...args) => beginChatTransition(...args),
    ensureChatTransition: (...args) => ensureChatTransition(...args),
    endChatTransition: (...args) => endChatTransition(...args),
    getChatTransitionEpoch: (...args) => getChatTransitionEpoch(...args),
    confirmChatSwitchGuard: (...args) => confirmChatSwitchGuard(...args),
    waitForChatSwitchAvailability: (...args) => waitForChatSwitchAvailability(...args),
    getRequestHeaders,
    getCurrentChatId: (...args) => getCurrentChatId(...args),
    getCharacterName: (...args) => getCharacterName(...args),
    getCharacterFirstMessage: (...args) => getCharacterFirstMessage(...args),
    getCharacterAlternateGreetings: (...args) => getCharacterAlternateGreetings(...args),
    getMessageTimeStamp,
    getRegexedString: (...args) => getRegexedString(...args),
    getThumbnailUrl: (...args) => getThumbnailUrl(...args),
    getContext,
    unshallowCharacter: (...args) => unshallowCharacter(...args),
    fetchMediaDeletionCandidates,
    promptMediaDeletion,
    callGenericPopup,
    flushPendingSettingsSave: (...args) => flushPendingSettingsSave(...args),
    reconcileServerSettingsDelta: (...args) => reconcileServerSettingsDelta(...args),
    syncAfterBatchLorebooksMutated: (...args) => syncAfterBatchLorebooksMutated(...args),
    sanitizeDefaultChatPrefix: (...args) => sanitizeDefaultChatPrefix(...args),
    humanizedDateTime,
    openWelcomeScreen,
    sortMoments,
    timestampToMoment,
    saveItemizedPrompts,
    loadItemizedPrompts,
    deleteItemizedPromptForMessage,
    stopLukerGenerationRecovery: (...args) => stopLukerGenerationRecovery(...args),
    cancelDebouncedChatSave: (...args) => cancelDebouncedChatSave(...args),
    cancelDebouncedMetadataSave,
    closeMessageEditor: (...args) => closeMessageEditor(...args),
    getFirstDisplayedMessageId: (...args) => getFirstDisplayedMessageId(...args),
    deleteSwipe: (...args) => deleteSwipe(...args),
    updateViewMessageIds: (...args) => updateViewMessageIds(...args),
    patchChatMessages: (...args) => patchChatMessages(...args),
    saveChatConditional: (...args) => saveChatConditional(...args),
    refreshSwipeButtons: (...args) => refreshSwipeButtons(...args),
    preserveNeutralChat,
    restoreNeutralChat,
    getGroupChat,
    resetChatState: (...args) => resetChatState(...args),
    loadCharacters: (...args) => getCharacters(...args),
    maybeApplyCharacterBoundPreset,
    autoSelectPreset,
    printMessages: (...args) => printMessages(...args),
    select_selected_character: (...args) => select_selected_character(...args),
    extractMessageById,
    ensureMessageMediaIsArray: (...args) => ensureMessageMediaIsArray(...args),
    uuidv4,
    consumePendingForceOverwrite: (...args) => consumePendingForceOverwrite(...args),
    resolveChatStateTarget: (...args) => resolveChatStateTarget(...args),
    invalidateChatWriteSnapshot: (...args) => invalidateChatWriteSnapshot(...args),
    rememberChatMetadataSnapshot: (...args) => rememberChatMetadataSnapshot(...args),
    rememberChatMessageSnapshot: (...args) => rememberChatMessageSnapshot(...args),
    delay,
    debounce,
    flashHighlight,
    addChatBackupsBrowser,
    createNewGroupChat,
    editGroup,
    deleteGroupChat,
    renameGroupChat,
    buildActiveChatSaveContext: (...args) => buildActiveChatSaveContext(...args),
    saveCapturedChatContext: (...args) => saveCapturedChatContext(...args),
    equalsIgnoreCaseAndAccents,
    reloadCurrentChat: (...args) => reloadCurrentChat(...args),
    escapeHtml,
    cancelDebounce,
    resetSelectedGroup,
    setCharacterId: (...args) => setCharacterId(...args),
    setCharacterName: (...args) => setCharacterName(...args),
    setActiveCharacter: (...args) => setActiveCharacter(...args),
    setActiveGroup: (...args) => setActiveGroup(...args),
    select_rm_characters: (...args) => select_rm_characters(...args),
    openPermanentAssistantChat,
    sendSystemMessage,
});

/**
 * Deletes a character chat by its name.
 * @param {string} characterId Character ID to delete chat for
 * @param {string} fileName Name of the chat file to delete (without .jsonl extension)
 * @param {object} [options={}] Options for the deletion.
 * @param {boolean} [options.mediaPrompt=true] Whether to offer associated media for deletion.
 * @returns {Promise<void>} A promise that resolves when the chat is deleted.
 */
export async function deleteCharacterChatByName(characterId, fileName, options = {}) {
    return chatSessionController.deleteCharacterChatByName(characterId, fileName, options);
}

export async function replaceCurrentChat() {
    return chatSessionController.replaceCurrentChat();
}

export async function showMoreMessages(messagesToLoad = null) {
    return messageRenderer.showMoreMessages(messagesToLoad);
}

export async function printMessages() {
    return messageRenderer.printMessages();
}

/**
 * Visually updates all chat messages including and after index by removing them, then adding them.
 * @param {object} [options] Options
 * @param {ChatMessage[]} [options.targetChat=chat] All messages in chat before startIndex will remain unchanged.
 * @param {Number} [options.startIndex=0] Everything including and after startIndex will be replaced.
 * @param {Boolean} [options.fade=true] When false, the swipe chevrons will not fade in.
 */
export async function redisplayChat({ targetChat = chat, startIndex = 0, fade = true } = {}) {
    return messageRenderer.redisplayChat({ targetChat, startIndex, fade });
}

export function scrollOnMediaLoad() {
    return messageRenderer.scrollOnMediaLoad();
}

/**
 * Cancels the debounced chat save if it is currently pending.
 */
export function cancelDebouncedChatSave() {
    if (chatSaveTimeout) {
        console.debug('Debounced chat save cancelled');
        clearTimeout(chatSaveTimeout);
        setChatSaveTimeout(null);
    }
}

let chatLoadCount = 0;
/**
 * Set while another character is selected for a moment, as /ask does. The chat in memory still belongs to the
 * character selected before, so a save in that time would write it into the other character's chat file.
 */
let areChatSavesPaused = false;
let chatOpenCount = 0;
/** Whether a reply is waiting for its tools */
let isRunningTools = false;

/**
 * Starts a character or group chat load.
 * @returns {() => boolean} Tells whether another chat load has started, or the chat has been cleared, since.
 */
export function startChatLoad() {
    chatLoadCount++;
    return watchChatLoads();
}

/**
 * @returns {() => boolean} Tells whether a character or group chat load has started, or the chat has been cleared, since.
 */
export function watchChatLoads() {
    const loadNumber = chatLoadCount;
    return () => loadNumber !== chatLoadCount;
}

/**
 * @returns {() => boolean} Tells whether another chat has been opened since.
 */
export function watchChatOpens() {
    const openNumber = chatOpenCount;
    return () => openNumber !== chatOpenCount;
}

/**
 * Starts opening a chat. Code that opens a chat calls this first, and after each wait it stops if another chat has been opened since.
 * @returns {() => boolean} Tells whether another chat has been opened since.
 */
export function startChatOpen() {
    chatOpenCount++;
    return watchChatOpens();
}

/**
 * Pauses or resumes chat saves while another character is selected for a moment. See {@link areChatSavesPaused}.
 * @param {boolean} value
 */
export function setChatSavesPaused(value) {
    areChatSavesPaused = Boolean(value);
}

/**
 * Reports whether chat writes are temporarily paused (e.g. during `/ask`).
 * @returns {boolean}
 */
export function isChatSavesPaused() {
    return areChatSavesPaused;
}

/**
 * Reports whether the active chat failed to load and writes must remain blocked.
 * @returns {boolean}
 */
export function isChatLoadFailed() {
    return chatLoadFailed;
}

/**
 * Sets whether a reply is currently waiting for function tools to finish.
 * @param {boolean} value
 */
export function setIsRunningTools(value) {
    isRunningTools = Boolean(value);
}

/**
 * Tells the user that a chat could not be loaded, then reloads the page.
 * Showing a fresh chat instead would save it over the real chat file.
 * @param {Error} error The load error
 * @returns {Promise<never>} Never settles, so that the caller doesn't go on with the chat that was not loaded.
 */
export async function reloadAfterChatLoadError(error) {
    console.error('Chat could not be loaded:', error);
    // The popup for an earlier load error is already open.
    if (chatLoadFailed) {
        return new Promise(() => { });
    }
    setChatLoadFailed(true);
    try {
        await Popup.show.text(t`ERROR: Chat could not be loaded.`, t`<p>After you click OK, the page will be reloaded to prevent data corruption.</p>`);
        // Block input until the reload. Don't auto-load the same chat after it, or a chat that can't be read would show this on every page load.
        document.body.inert = true;
        setActiveCharacter(null);
        setActiveGroup(null);
        await Promise.race([saveSettings(), delay(DEFAULT_SAVE_EDIT_TIMEOUT)]);
    } catch (reloadError) {
        console.error('Error before reloading the page:', reloadError);
    }
    window.location.reload();
    return new Promise(() => { });
}

/**
 * Visually removes all chat message elements.
 * @param {object} [options] Options
 * @param {boolean} [options.clearData=false] Optionally clear the chat array's contents.
 * @param {function(): boolean} [options.isCurrent] Whether the originating chat entry still owns the clear.
 */
export async function clearChat({ clearData = false, isCurrent = undefined } = {}) {
    if (clearData) {
        chatLoadCount++;
    }
    chatElement.removeClass('chat_opened');
    return chatSessionController.clearChat({ clearData, isCurrent });
}

export async function deleteLastMessage() {
    return chatSessionController.deleteLastMessage();
}

function hasWorldInfoFile(lorebookName) {
    const safeName = String(lorebookName || '').trim();
    if (!safeName) {
        return false;
    }
    // /api/worldinfo/get synthesises `{entries:{}}` + 200 for missing files,
    // so a network probe can't tell "missing" from "empty but present". Use
    // the in-memory `world_names` (kept in sync via updateWorldInfoList) and
    // match through the canonical resolver to handle case/whitespace quirks.
    return Boolean(findCanonicalNameInList(Array.isArray(world_names) ? world_names : [], safeName));
}

export async function syncAfterBatchLorebooksMutated() {
    await updateWorldInfoList({ evictCache: true });
    $('#persona_lore_button').toggleClass('world_set', Boolean(power_user.persona_description_lorebook));
    if (menu_type !== 'create' && this_chid !== undefined && characters[this_chid]) {
        const bound = String(characters[this_chid]?.data?.extensions?.world || '').trim();
        if (bound) {
            setWorldInfoButtonClass(this_chid, hasWorldInfoFile(bound));
        }
    }
    await eventSource.emit(event_types.WORLDINFO_SETTINGS_UPDATED);
}

/**
 * Deletes a message from the chat by its ID, optionally asking for confirmation.
 * @param {number} id The ID of the message to delete.
 * @param {number} [swipeDeletionIndex] Deletes the swipe with that index.
 * @param {boolean} [askConfirmation=false] Whether to ask for confirmation before deleting.
 * @param {boolean} [deleteToolCalls=true] Whether to delete preceding tool-call messages.
 */
export async function deleteMessage(id, swipeDeletionIndex = undefined, askConfirmation = false, deleteToolCalls = true) {
    return chatSessionController.deleteMessage(id, swipeDeletionIndex, askConfirmation, deleteToolCalls);
}

export const reloadChatMutex = new SimpleMutex(reloadCurrentChatUnsafe);
export const reloadCurrentChat = reloadChatMutex.update.bind(reloadChatMutex);

/**
 * Reloads the current chat unsafely, without mutex protection.
 * Use `reloadCurrentChat` instead to ensure thread safety.
 * @returns {Promise<void>} A promise that resolves when the chat is reloaded.
 */
export async function reloadCurrentChatUnsafe() {
    return chatSessionController.reloadCurrentChatUnsafe();
}

async function getSettledSendTextareaState(maxWaitMs = 700) {
    const startedAt = Date.now();

    while (isSendTextareaComposing && (Date.now() - startedAt) < maxWaitMs) {
        await delay(16);
    }

    // Let potential trailing input events flush after compositionend.
    await delay(0);

    return {
        text: String($('#send_textarea').val()),
        composing: isSendTextareaComposing,
    };
}

/**
 * Send the message currently typed into the chat box.
 * @param {object} [options] Send options
 * @param {number} [options.forceChId] In a group chat, the character ID of the member who replies, instead of the group's reply order. Ignored if that character is not a member
 */
export async function sendTextareaMessage({ forceChId } = {}) {
    // don't proceed during swipeGenerate()
    if (swipeState == SWIPE_STATE.EDITING) {
        toastr.warning(t`Confirm the edit to start a generation.`, t`You cannot send a message during a swipe-edit.`);
        return;
    }
    if (swipeState !== SWIPE_STATE.NONE) return; // don't proceed if mid-swipe.
    if (is_send_press) return;
    if (isExecutingCommandsFromChatInput) return;

    hideSwipeButtons(); //Swipe buttons must be hidden now, otherwise concurrent generations are possible.

    let generateType = 'normal';
    // "Continue on send" is activated when the user hits "send" (or presses enter) on an empty chat box, and the last
    // message was sent from a character (not the user or the system).
    const textareaState = await getSettledSendTextareaState();
    if (textareaState.composing) {
        toastr.warning(t`Finish current input composition before sending.`);
        showSwipeButtons();
        return;
    }
    const textareaText = textareaState.text;
    const lastMessage = chat[chat.length - 1];
    if (power_user.continue_on_send &&
        !hasPendingFileAttachment() &&
        !textareaText &&
        !selected_group &&
        chat.length &&
        !lastMessage.is_user &&
        !lastMessage.is_system
    ) {
        generateType = 'continue';
    }

    if (textareaText && !selected_group && this_chid === undefined && name2 !== neutralCharacterName) {
        await newAssistantChat({ temporary: false });
    }

    // Generation trusts this ID, so only a member of the open group may get through.
    let force_chid = undefined;
    if (selected_group && forceChId !== undefined) {
        const group = groups.find(x => x.id === selected_group);
        if (Number.isInteger(forceChId) && group?.members?.includes(characters[forceChId]?.avatar)) {
            force_chid = forceChId;
        } else {
            console.warn(`WARN: Character ${forceChId} is not a member of this group. Using the group's reply order.`);
        }
    }

    try {
        setPendingUserInputText(textareaText);
        let generation = await Generate(generateType, { force_chid });
        return generation;
    } finally {
        setPendingUserInputText(null);
        showSwipeButtons();
    }
}

const userInputGenerateMutex = new SimpleMutex(sendTextareaMessage);

/**
 * Sends from the chat box exactly like the send button: slash commands run, attachments go along,
 * and a generation starts. A send that is already running wins, so concurrent calls are ignored.
 * @param {string} [text] Text to put into the chat box first. Leave it out to send what is already typed.
 * @param {object} [options] Send options
 * @param {number} [options.forceChId] In a group chat, the character ID of the member who replies, instead of the group's reply order. Ignored if that character is not a member
 * @returns {Promise<void>}
 */
export async function sendChatInput(text, { forceChId } = {}) {
    if (typeof text === 'string') {
        const textarea = /** @type {HTMLTextAreaElement} */ (document.getElementById('send_textarea'));
        textarea.value = text;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await userInputGenerateMutex.update({ forceChId });
}

export function messageFormatting(mes, ch_name, isSystem, isUser, messageId, sanitizerOverrides = {}, isReasoning = false) {
    return messageRenderer.messageFormatting(mes, ch_name, isSystem, isUser, messageId, sanitizerOverrides, isReasoning);
}

export function createModelIcon(apiName, modelName = '') {
    return messageRenderer.createModelIcon(apiName, modelName);
}

export function updateMessageBlock(messageId, message, { rerenderMessage = true } = {}) {
    return messageRenderer.updateMessageBlock(messageId, message, { rerenderMessage });
}

const messageMediaPipeline = createMessageMediaPipeline({
    hljs,
    get AudioPlayer() { return AudioPlayer; },
    copyText,
    delay,
    humanFileSize,
    getPowerUser: () => power_user,
    getChatElement: () => chatElement,
});

/**
 * Ensures that the message media properties are arrays, adding getters/setters for single media items.
 * @param {ChatMessage} mes Message object
 */
export function ensureMessageMediaIsArray(mes) {
    return ensureMessageMediaIsArrayImpl(mes);
}

/**
 * Gets the media display setting for a message.
 * @param {ChatMessage} mes Message object
 * @returns {import('./scripts/constants.js').MEDIA_DISPLAY} Media display setting
 */
export function getMediaDisplay(mes) {
    return messageMediaPipeline.getMediaDisplay(mes);
}

/**
 * Gets the media index for a message.
 * @param {ChatMessage} mes Message object
 * @returns {number} Media index
 */
export function getMediaIndex(mes) {
    return getMediaIndexImpl(mes);
}

/**
 * Appends image or file to the message element.
 * @param {ChatMessage} mes Message object
 * @param {JQuery<HTMLElement>} messageElement Message element
 * @param {string} [scrollBehavior] Scroll behavior when adjusting scroll position
 */
export function appendMediaToMessage(mes, messageElement, scrollBehavior = SCROLL_BEHAVIOR.ADJUST) {
    return messageMediaPipeline.appendMediaToMessage(mes, messageElement, scrollBehavior);
}

export function addCopyToCodeBlocks(messageElement) {
    return messageMediaPipeline.addCopyToCodeBlocks(messageElement);
}

const messageRenderer = createMessageRenderer({
    lodash,
    DOMPurify,
    SVGInject,
    moment,
    get COMMENT_NAME_DEFAULT() { return COMMENT_NAME_DEFAULT; },
    get MessageFormatter() { return MessageFormatter; },
    get ToolManager() { return ToolManager; },
    get regex_placement() { return regex_placement; },
    get getRegexedString() { return getRegexedString; },
    fixMarkdown,
    extractMathPlaceholders,
    restoreMathPlaceholders,
    canUseNegativeLookbehind,
    escapeHtml,
    escapeRegex,
    encodeStyleTags,
    decodeStyleTags,
    getChatElement: () => chatElement,
    getMessageTemplate: () => messageTemplate,
    getPowerUser: () => power_user,
    getUserAvatar: () => user_avatar,
    getItemizedPrompts: () => itemizedPrompts,
    substituteParams: (...args) => substituteParams(...args),
    getThumbnailUrl: (...args) => getThumbnailUrl(...args),
    timestampToMoment,
    getLastMessageId,
    isElementInViewport,
    get clamp() { return clamp; },
    delay,
    watchChatLoads,
    applyCharacterTagsToMessageDivs,
    applyStylePins,
    updateBookmarkDisplay,
    updateReasoningUI,
    renderMessageCitations,
    refreshSwipeButtons: (...args) => refreshSwipeButtons(...args),
    updateSwipeCounter: (...args) => updateSwipeCounter(...args),
    updateEditArrowClasses: (...args) => updateEditArrowClasses(...args),
    appendMediaToMessage: (...args) => appendMediaToMessage(...args),
    addCopyToCodeBlocks: (...args) => addCopyToCodeBlocks(...args),
});
const { formatGenerationTimer } = messageRenderer;

export function addOneMessage(mes, { type = 'normal', insertAfter = null, scroll = true, insertBefore = null, forceId = null, showSwipes = true, insert = true } = {}) {
    return messageRenderer.addOneMessage(mes, { type, insertAfter, scroll, insertBefore, forceId, showSwipes, insert });
}

export function updateMessageElement(mes, { messageId = chat.length - 1, messageElement = messageTemplate.clone(), adjustMediaScroll = SCROLL_BEHAVIOR.NONE } = {}) {
    return messageRenderer.updateMessageElement(mes, { messageId, messageElement, adjustMediaScroll });
}

export function getCharacterAvatar(characterId) {
    return messageRenderer.getCharacterAvatar(characterId);
}

export function formatCharacterAvatar(characterAvatar) {
    return formatCharacterAvatarImpl(characterAvatar);
}

export function scrollChatToBottom({ waitForFrame } = {}) {
    return messageRenderer.scrollChatToBottom({ waitForFrame });
}

/**
 * @deprecated Function is not needed anymore, as the new signature of substituteParams is more flexible.
 *
 * Substitutes {{macro}} parameters in a string.
 * @returns {string} The string with substituted parameters.
 */
export function substituteParamsExtended(content, additionalMacro = {}, postProcessFn = (x) => x) {
    return substituteParams(content, { dynamicMacros: additionalMacro, postProcessFn });
}

/**
 * Substitutes {{macro}} parameters in a string.
 * @param {string} content - The string to substitute parameters in.
 * @param {string} [_name1] - The name of the user. Uses global name1 if not provided.
 * @param {string} [_name2] - The name of the character. Uses global name2 if not provided.
 * @param {string} [_original] - The original message for {{original}} substitution.
 * @param {string} [_group] - The group members list for {{group}} substitution.
 * @param {boolean} [_replaceCharacterCard] - Whether to replace character card macros.
 * @param {Record<string,any>} [additionalMacro] - Additional environment variables for substitution.
 * @param {(x: string) => string} [postProcessFn] - Post-processing function for each substituted macro.
 * @returns {string} The string with substituted parameters.
 */
export function substituteParamsLegacy(content, _name1, _name2, _original, _group, _replaceCharacterCard = true, additionalMacro = {}, postProcessFn = (x) => x) {
    if (!content) {
        return '';
    }

    // If experimental macro engine is enabled, use it. This code will be cleaned up in the future.
    if (power_user?.experimental_macro_engine) {
        return substituteParams(content, {
            name1Override: _name1,
            name2Override: _name2,
            original: _original,
            groupOverride: _group,
            replaceCharacterCard: _replaceCharacterCard ?? true,
            dynamicMacros: additionalMacro ?? {},
            postProcessFn: postProcessFn ?? ((x) => x),
        });
    }

    if (!content.includes('{{') && (!content.includes('<') || !/<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/i.test(content))) {
        return content;
    }

    // Try to roughly detect experimental macro features to show the onboarding if needed.
    // This does not have to be 100% accurate, only best effort what we can quickly check.
    // Only do this if the warning wasn't shown yet, to prevent needless regex checks.
    if (accountStorage.getItem('slash_command_experimental_engine_warning_shown') !== 'true') {
        let feature = /** @type {string|null} */ (null);
        if (/{{\s*if/.test(content)) feature = '{{if}} macro';
        else if (/{{\s*\//.test(content)) feature = 'scoped macro';
        else if (/{{\s*[!?~#/]/.test(content)) feature = 'macro flags';
        else if (/{{\s*[.$]/.test(content)) feature = 'variable shorthands';
        else if (/\{\{(?:(?!\}\}).)*\{\{(?=[\s\S]*?\}\}[\s\S]*?\}\})/.test(content)) feature = 'nested macro';
        else if (/{{(?:greeting|charFirstMessage)(?:::\d+)?}}/i.test(content)) feature = 'greeting macro';

        if (feature) void onboardingExperimentalMacroEngine(feature);
    }

    const environment = {};

    if (typeof _original === 'string') {
        let originalSubstituted = false;
        environment.original = () => {
            if (originalSubstituted) {
                return '';
            }

            originalSubstituted = true;
            return _original;
        };
    }

    const getGroupValue = (includeMuted) => {
        if (typeof _group === 'string') {
            return _group;
        }

        if (selected_group) {
            const members = groups.find(x => x.id === selected_group)?.members;
            /** @type {string[]} */
            const disabledMembers = groups.find(x => x.id === selected_group)?.disabled_members ?? [];
            const isMuted = x => includeMuted ? true : !disabledMembers.includes(x);
            const names = Array.isArray(members)
                ? members.filter(isMuted).map(m => getCharacterName(characters.find(c => c.avatar === m))).filter(Boolean).join(', ')
                : '';
            return names;
        } else {
            return _name2 ?? name2;
        }
    };

    const getNotCharValue = () => {
        const currentUser = _name1 ?? name1;
        const currentSpeaker = _name2 ?? name2;

        // Single character chat
        if (!selected_group) {
            return currentUser;
        }

        // Group chat
        const members = groups.find(x => x.id === selected_group)?.members;

        if (!Array.isArray(members)) {
            return currentUser;
        }

        const memberNames = members
            .map(m => getCharacterName(characters.find(c => c.avatar === m)))
            .filter(Boolean); // Filter out any null/undefined names

        // Filter out the current speaker and add the user
        const otherMembers = memberNames.filter(name => name !== currentSpeaker);
        otherMembers.push(currentUser);

        return otherMembers.join(', ');
    };

    if (_replaceCharacterCard) {
        const fields = getCharacterCardFields();
        environment.charPrompt = fields.system || '';
        environment.charInstruction = environment.charJailbreak = fields.jailbreak || '';
        environment.description = fields.description || '';
        environment.personality = fields.personality || '';
        environment.scenario = fields.scenario || '';
        environment.persona = fields.persona || '';
        environment.mesExamples = () => {
            const isInstruct = power_user.instruct.enabled && main_api !== 'openai';
            const mesExamplesArray = parseMesExamples(fields.mesExamples, isInstruct);
            if (isInstruct) {
                const instructExamples = formatInstructModeExamples(mesExamplesArray, name1, name2);
                return instructExamples.join('');
            }
            return mesExamplesArray.join('');
        };
        environment.mesExamplesRaw = fields.mesExamples || '';
        environment.charVersion = fields.version || '';
        environment.char_version = fields.version || '';
        environment.charDepthPrompt = fields.charDepthPrompt || '';
        environment.creatorNotes = fields.creatorNotes || '';
    }

    // Must be substituted last so that they're replaced inside {{description}}
    environment.user = _name1 ?? name1;
    environment.char = _name2 ?? name2;
    environment.group = environment.charIfNotGroup = getGroupValue(true);
    environment.groupNotMuted = getGroupValue(false);
    environment.notChar = getNotCharValue();
    environment.model = getGeneratingModel();

    if (additionalMacro && typeof additionalMacro === 'object') {
        Object.assign(environment, additionalMacro);
    }

    return evaluateMacros(content, environment, postProcessFn);
}

/** @typedef {import('./scripts/macros/engine/MacroRegistry.js').MacroHandler} MacroHandler */

function createSideEffectFreeVariables(liveVariables) {
    const noopScope = (scope) => ({
        get: (name, args) => scope.get(name, args),
        has: (name) => scope.has(name),
        set: () => {},
        add: () => {},
        push: () => {},
        pop: () => {},
        inc: (name) => scope.get(name),
        dec: (name) => scope.get(name),
        del: () => {},
    });
    return {
        local: noopScope(liveVariables.local),
        global: noopScope(liveVariables.global),
    };
}

/**
 * Substitutes {{macros}} in a string using the new macro engine.
 *
 * This will replace all registered macros and dynamic additional macros as environment context.
 *
 * @param {string} content - The string to substitute parameters in.
 * @param {Object} [options={}] - Options for the substitution.
 * @param {string} [options.name1Override] - The name of the user. Uses global name1 if not provided.
 * @param {string} [options.name2Override] - The name of the character. Uses global name2 if not provided.
 * @param {string} [options.original] - The original message for {{original}} substitution.
 * @param {string} [options.groupOverride] - The group members list for {{group}} substitution.
 * @param {boolean} [options.replaceCharacterCard=true] - Whether to replace character card macros.
 * @param {Record<string, import('./scripts/macros/engine/MacroEnv.types.js').DynamicMacroValue>} [options.dynamicMacros={}] - Additional environment variables as dynamic macros for substitution. Registered as macro functions.
 * @param {(x: string) => string} [options.postProcessFn=(x) => x] - Post-processing function for each substituted macro.
 * @returns {string} The string with substituted parameters.
 */
export function substituteParams(content, options = {}) {
    if (!content) return '';

    if (typeof content !== 'string') {
        console.warn('substituteParams: content will be coerced to string', content);
        content = String(content);
    }

    // Handle legacy signature calls to substituteParams
    // We'll simply re-route them to a temporary legacy function. In the future, we'll remove this and cleanly build the options object ourselves.
    const isOptionsObject = options && typeof options === 'object' && !Array.isArray(options);
    if (!isOptionsObject) {
        return substituteParamsLegacy.call(this, ...arguments);
    }

    // Keep the new macro engine behind a feature switch for now
    if (!power_user?.experimental_macro_engine) {
        return substituteParamsLegacy(content, options.name1Override, options.name2Override, options.original, options.groupOverride, options.replaceCharacterCard, options.dynamicMacros, options.postProcessFn);
    }

    if (MacroEngine.canSkipEvaluation(content)) {
        return content;
    }

    if (options.skipSideEffects) {
        // Strip setvar/addvar/incvar/decvar/deletevar literals before the macro
        // engine evaluates them, so prompt-formatting passes (e.g. baseChatReplace
        // on character.first_mes / alternate_greetings) don't keep re-firing the
        // bootstrap macros and resetting chat_metadata.variables on every
        // assembly. The dummy state is discarded — we only want the cleaned text.
        const { mes } = extractSideEffectMacrosFromText(content, {}, () => ({}));
        content = mes;
    }

    const ctx = /** @type {import('./scripts/macros/engine/MacroEnvBuilder.js').MacroEnvRawContext} */ ({
        content,
        name1Override: options.name1Override,
        name2Override: options.name2Override,
        original: options.original,
        groupOverride: options.groupOverride,
        replaceCharacterCard: options.replaceCharacterCard ?? true,
        dynamicMacros: options.dynamicMacros ?? {},
        postProcessFn: options.postProcessFn ?? ((x) => x),
    });

    const env = MacroEnvBuilder.buildFromRawEnv(ctx);
    if (options.skipSideEffects) {
        const liveVariables = globalThis.Luker?.getContext?.()?.variables;
        if (liveVariables) {
            env.variables = createSideEffectFreeVariables(liveVariables);
        }
    }
    const result = MacroEngine.evaluate(content, env);
    return result;
}


/**
 * Gets stopping sequences for the prompt.
 * @param {boolean} isImpersonate A request is made to impersonate a user
 * @param {boolean} isContinue A request is made to continue the message
 * @param {string} [api] Optional API name to get API-specific stopping sequences for
 * @returns {string[]} Array of stopping strings
 */
export function getStoppingStrings(isImpersonate, isContinue, api = main_api) {
    // Only custom stop strings apply to Chat Completion
    if (api === 'openai') {
        return getCustomStoppingStrings();
    }

    const result = [];

    if (power_user.context.names_as_stop_strings) {
        const charString = `\n${name2}:`;
        const userString = `\n${name1}:`;
        result.push(isImpersonate ? charString : userString);

        result.push(userString);

        if (isContinue && Array.isArray(chat) && chat[chat.length - 1]?.is_user) {
            result.push(charString);
        }

        // Add group members as stopping strings if generating for a specific group member or user. (Allow slash commands to work around name stopping string restrictions)
        if (selected_group && (name2 || isImpersonate)) {
            const group = groups.find(x => x.id === selected_group);

            if (group && Array.isArray(group.members)) {
                const names = group.members
                    .map(x => characters.find(y => y.avatar == x))
                    .filter(x => x && x.name && x.name !== name2)
                    .map(x => `\n${x.name}:`);
                result.push(...names);
            }
        }
    }

    result.push(...getInstructStoppingSequences());
    result.push(...getCustomStoppingStrings());

    if (power_user.single_line) {
        result.unshift('\n');
    }

    return result.filter(x => x).filter(onlyUnique);
}

/**
 * Background generation based on the provided prompt.
 * @typedef {object} GenerateQuietPromptParams
 * @prop {string} [quietPrompt] Instruction prompt for the AI
 * @prop {boolean} [quietToLoud] Whether the message should be sent in a foreground (loud) or background (quiet) mode
 * @prop {boolean} [skipWIAN] Whether to skip addition of World Info and Author's Note into the prompt
 * @prop {string} [quietImage] Image to use for the quiet prompt
 * @prop {string} [quietName] Name to use for the quiet prompt (defaults to "System:")
 * @prop {number} [responseLength] Maximum response length. If unset, the global default value is used.
 * @prop {number} [forceChId] Character ID to use for this generation run. Works in groups only.
 * @prop {object} [jsonSchema] JSON schema to use for the structured generation. Usually requires a special instruction.
 * @prop {boolean} [removeReasoning] Parses and removes the reasoning block according to reasoning format preferences
 * @prop {boolean} [trimToSentence] Whether to trim the response to the last complete sentence
 * @param {GenerateQuietPromptParams} params Parameters for the quiet prompt generation
 * @returns {Promise<string>} Generated text. If using structured output, will contain a serialized JSON object.
 */
export async function generateQuietPrompt({ quietPrompt = '', quietToLoud = false, skipWIAN = false, quietImage = null, quietName = null, responseLength = null, forceChId = null, jsonSchema = null, removeReasoning = true, trimToSentence = false, llmPresetName = '', llmPresetOverride = null } = {}) {
    if (arguments.length > 0 && typeof arguments[0] !== 'object') {
        console.trace('generateQuietPrompt called with positional arguments. Please use an object instead.');
        [quietPrompt, quietToLoud, skipWIAN, quietImage, quietName, responseLength, forceChId, jsonSchema] = arguments;
    }

    const responseLengthCustomized = typeof responseLength === 'number' && responseLength > 0;
    let eventHook = () => { };
    try {
        /** @type {GenerateOptions} */
        const generateOptions = {
            quiet_prompt: quietPrompt ?? '',
            quietToLoud: quietToLoud ?? false,
            skipWIAN: skipWIAN ?? false,
            force_name2: true,
            quietImage: quietImage ?? null,
            quietName: quietName ?? null,
            force_chid: forceChId ?? null,
            jsonSchema: jsonSchema ?? null,
            ...(llmPresetName ? { llmPresetName } : {}),
            ...(llmPresetOverride && typeof llmPresetOverride === 'object' ? { llmPresetOverride } : {}),
        };
        if (responseLengthCustomized) {
            TempResponseLength.save(main_api, responseLength);
            eventHook = TempResponseLength.setupEventHook(main_api);
        }
        let result = await Generate('quiet', generateOptions);
        result = trimToSentence ? trimToEndSentence(result) : result;
        result = removeReasoning ? removeReasoningFromString(result) : result;
        return result;
    } finally {
        if (responseLengthCustomized && TempResponseLength.isCustomized()) {
            TempResponseLength.restore(main_api);
            TempResponseLength.removeEventHook(main_api, eventHook);
        }
    }
}

/**
 * Executes slash commands and returns the new text and whether the generation was interrupted.
 * @param {string} message Text to be sent
 * @returns {Promise<boolean>} Whether the message sending was interrupted
 */
export async function processCommands(message) {
    if (!message || !message.trim().startsWith('/')) {
        return false;
    }
    await executeSlashCommandsOnChatInput(message, {
        clearChatInput: true,
    });
    return true;
}

/**
 * Extracts the contents of bias macros from a message.
 * @param {string} message Message text
 * @returns {string} Message bias extracted from the message (or an empty string if not found)
 */
export function extractMessageBias(message) {
    if (!message) {
        return '';
    }

    try {
        const biasHandlebars = Handlebars.create();
        const biasMatches = [];
        biasHandlebars.registerHelper('bias', function (text) {
            biasMatches.push(text);
            return '';
        });
        const template = biasHandlebars.compile(message);
        template({});

        if (biasMatches && biasMatches.length > 0) {
            return ` ${biasMatches.join(' ')}`;
        }

        return '';
    } catch {
        return '';
    }
}

/**
 * Removes impersonated group member lines from the group member messages.
 * Doesn't do anything if group reply trimming is disabled.
 * @param {string} getMessage Group message
 * @returns Cleaned-up group message
 */
function cleanGroupMessage(getMessage) {
    if (power_user.disable_group_trimming) {
        return getMessage;
    }

    const group = groups.find((x) => x.id == selected_group);

    if (group && Array.isArray(group.members) && group.members) {
        for (let member of group.members) {
            const character = characters.find(x => x.avatar == member);

            if (!character) {
                continue;
            }

            const name = getCharacterName(character);

            // Skip current speaker.
            if (name === name2) {
                continue;
            }

            const regex = new RegExp(`(^|\n)${escapeRegex(name)}:`);
            const nameMatch = getMessage.match(regex);
            if (nameMatch) {
                getMessage = getMessage.substring(0, nameMatch.index);
            }
        }
    }
    return getMessage;
}

function addPersonaDescriptionExtensionPrompt() {
    const INJECT_TAG = 'PERSONA_DESCRIPTION';
    setExtensionPrompt(INJECT_TAG, '', extension_prompt_types.IN_PROMPT, 0);

    if (!power_user.persona_description || power_user.persona_description_position === persona_description_positions.NONE) {
        return;
    }

    const promptPositions = [persona_description_positions.BOTTOM_AN, persona_description_positions.TOP_AN];

    if (promptPositions.includes(power_user.persona_description_position) && shouldWIAddPrompt) {
        const noteEntry = extension_prompts[NOTE_MODULE_NAME];
        const originalAN = noteEntry?.value ?? '';
        const noteAlreadySubstituted = isExtensionPromptSubstituted(noteEntry);
        const personaSegment = noteAlreadySubstituted
            ? baseChatReplace(power_user.persona_description)
            : power_user.persona_description;
        const ANWithDesc = power_user.persona_description_position === persona_description_positions.TOP_AN
            ? `${personaSegment}\n${originalAN}`
            : `${originalAN}\n${personaSegment}`;

        setExtensionPrompt(
            NOTE_MODULE_NAME,
            ANWithDesc,
            chat_metadata[metadata_keys.position],
            chat_metadata[metadata_keys.depth],
            extension_settings.note.allowWIScan,
            chat_metadata[metadata_keys.role],
            null,
            { substituted: noteAlreadySubstituted },
        );
    }

    if (power_user.persona_description_position === persona_description_positions.AT_DEPTH) {
        setExtensionPrompt(INJECT_TAG, power_user.persona_description, extension_prompt_types.IN_CHAT, power_user.persona_description_depth, true, power_user.persona_description_role);
    }
}

/**
 * Returns all extension prompts combined.
 * @returns {Promise<string>} Combined extension prompts
 */
async function getAllExtensionPrompts() {
    const values = [];

    for (const prompt of Object.values(extension_prompts)) {
        const value = prompt?.value?.trim();

        if (!value) {
            continue;
        }

        const hasFilter = typeof prompt.filter === 'function';
        if (hasFilter && !await prompt.filter()) {
            continue;
        }

        values.push(isExtensionPromptSubstituted(prompt) ? value : substituteParams(value));
    }

    return values.join('\n');
}

/**
 * Wrapper to fetch extension prompts by module name
 * @param {string} moduleName Module name
 * @returns {Promise<string>} Extension prompt
 */
export async function getExtensionPromptByName(moduleName) {
    if (!moduleName) {
        return '';
    }

    const prompt = extension_prompts[moduleName];

    if (!prompt) {
        return '';
    }

    const hasFilter = typeof prompt.filter === 'function';

    if (hasFilter && !await prompt.filter()) {
        return '';
    }

    return isExtensionPromptSubstituted(prompt) ? prompt.value : substituteParams(prompt.value);
}

/**
 * Gets the maximum depth of extension prompts.
 * @returns {number} Maximum depth of extension prompts
 */
export function getExtensionPromptMaxDepth() {
    return MAX_INJECTION_DEPTH;
    /*
    const prompts = Object.values(extension_prompts);
    const maxDepth = Math.max(...prompts.map(x => x.depth ?? 0));
    // Clamp to 1 <= depth <= MAX_INJECTION_DEPTH
    return Math.max(Math.min(maxDepth, MAX_INJECTION_DEPTH), 1);
    */
}

/**
 * Returns the extension prompt for the given position, depth, and role.
 * If multiple prompts are found, they are joined with a separator.
 * @param {number} [position] Position of the prompt
 * @param {number} [depth] Depth of the prompt
 * @param {string} [separator] Separator for joining multiple prompts
 * @param {number} [role] Role of the prompt
 * @param {boolean} [wrap] Wrap start and end with a separator
 * @returns {Promise<string>} Extension prompt
 */
export async function getExtensionPrompt(position = extension_prompt_types.IN_PROMPT, depth = undefined, separator = '\n', role = undefined, wrap = true) {
    const filterByFunction = async (prompt) => {
        const hasFilter = typeof prompt.filter === 'function';
        if (hasFilter && !await prompt.filter()) {
            return false;
        }
        return true;
    };
    const candidates = Object.keys(extension_prompts)
        .sort()
        .map((x) => extension_prompts[x])
        .filter(x => x.position == position && x.value)
        .filter(x => depth === undefined || x.depth === undefined || x.depth === depth)
        .filter(x => role === undefined || x.role === undefined || x.role === role);
    // The filter function may be async, so it cannot be passed to Array.filter directly
    const passes = await Promise.all(candidates.map(filterByFunction));
    const prompts = candidates.filter((_, index) => passes[index]);

    let values = prompts
        .map((x) => {
            const trimmed = x.value.trim();
            return isExtensionPromptSubstituted(x) ? trimmed : substituteParams(trimmed);
        })
        .join(separator);
    if (wrap && values.length && !values.startsWith(separator)) {
        values = separator + values;
    }
    if (wrap && values.length && !values.endsWith(separator)) {
        values = values + separator;
    }
    return values;
}

/**
 * Apply character-card whitespace normalization (newline collapse + CR strip)
 * without invoking macro substitution.
 * @param {string} value
 * @returns {string}
 */
export function formatCardWhitespace(value) {
    if (typeof value !== 'string' || value.length === 0) {
        return value;
    }
    let out = value;
    if (power_user.collapse_newlines) {
        out = collapseNewlines(out);
    }
    return out.replace(/\r/g, '');
}

/**
 * Base chat replacement function for character card fields.
 * 1. Substitutes macros using substituteParams.
 * 2. Collapses newlines if enabled in power user settings.
 * 3. Removes carriage return characters.
 * @param {string} value Input string
 * @param {string?} name1Override Override for name1
 * @param {string?} name2Override Override for name2
 * @param {Object} [options] Macro substitution options
 * @param {typeof substituteParams} [options.substitute]
 * @param {boolean} [options.deferOriginal=false] Preserve {{original}} for the prompt override pass
 * @returns {string} Processed string
 */
export function baseChatReplace(value, name1Override = null, name2Override = null, { substitute = substituteParams, deferOriginal = false } = {}) {
    if (typeof value === 'string' && value.length > 0) {
        // skipSideEffects:true — character card fields (first_mes, alternate
        // greetings, persona blocks) get rendered into prompt templates on every
        // assembly. Their setvar / addvar / etc. literals are meant to fire ONCE
        // when first_mes lands in chat[0] and op-log scans it, not every time
        // the prompt is rebuilt. Without this flag, every generation would reset
        // chat_metadata.variables back to the first_mes initial values.
        // The experimental engine needs an explicit placeholder until the base prompt is available.
        const dynamicMacros = deferOriginal && power_user.experimental_macro_engine ? { original: '{{original}}' } : undefined;
        value = substitute(value, { name1Override, name2Override, replaceCharacterCard: false, skipSideEffects: true, dynamicMacros });
        value = formatCardWhitespace(value);
    }
    return value;
}

/**
 * @typedef {Object} CharacterCardFields
 * @property {string} system System prompt
 * @property {string} mesExamples Message examples
 * @property {string} description Description
 * @property {string} personality Personality
 * @property {string} persona Persona
 * @property {string} scenario Scenario
 * @property {string} jailbreak Jailbreak instructions
 * @property {string} version Character version
 * @property {string} charDepthPrompt Character depth note
 * @property {string} creatorNotes Character creator notes
 * @property {string} firstMessage Character first message / greeting
 * @property {string[]} alternateGreetings Character alternate greetings
 */

/**
 * Helper to create an object with lazy, memoized getters from a map of field resolvers.
 * @param {Record<string, () => string|string[]>} resolvers Map of field names to resolver functions
 * @returns {CharacterCardFields} Object with lazy getters
 */
export function createLazyFields(resolvers) {
    const result = /** @type {CharacterCardFields} */ ({});
    for (const [key, resolver] of Object.entries(resolvers)) {
        let cached;
        let resolved = false;
        Object.defineProperty(result, key, {
            get() {
                if (!resolved) {
                    cached = resolver();
                    resolved = true;
                }
                return cached;
            },
            enumerable: true,
            configurable: true,
        });
    }
    return result;
}

/**
 * @param {Character|any} character
 * @returns {Record<string, any>|undefined}
 */
function getCharacterData(character) {
    return character && typeof character === 'object' && character.data && typeof character.data === 'object'
        ? character.data
        : undefined;
}

/**
 * @param {Character|any} character
 * @returns {Record<string, any>|undefined}
 */
function getCharacterExtensions(character) {
    const data = getCharacterData(character);
    return data && typeof data.extensions === 'object' ? data.extensions : undefined;
}

export function getCharacterName(character) {
    return getCharacterData(character)?.name ?? character?.name ?? '';
}

export function getCharacterDescription(character) {
    return getCharacterData(character)?.description ?? character?.description ?? '';
}

export function getCharacterPersonality(character) {
    return getCharacterData(character)?.personality ?? character?.personality ?? '';
}

export function getCharacterScenario(character) {
    return getCharacterData(character)?.scenario ?? character?.scenario ?? '';
}

export function getCharacterFirstMessage(character) {
    return getCharacterData(character)?.first_mes ?? character?.first_mes ?? '';
}

export function getCharacterMesExample(character) {
    return getCharacterData(character)?.mes_example ?? character?.mes_example ?? '';
}

export function getCharacterCreatorNotes(character) {
    return getCharacterData(character)?.creator_notes ?? character?.creator_notes ?? character?.creatorcomment ?? '';
}

export function getCharacterTags(character) {
    const tags = getCharacterData(character)?.tags ?? character?.tags;
    return Array.isArray(tags) ? tags : [];
}

export function getCharacterSystemPrompt(character) {
    return getCharacterData(character)?.system_prompt ?? character?.system_prompt ?? '';
}

export function getCharacterPostHistoryInstructions(character) {
    return getCharacterData(character)?.post_history_instructions ?? character?.post_history_instructions ?? '';
}

export function getCharacterVersion(character) {
    return getCharacterData(character)?.character_version ?? character?.character_version ?? '';
}

export function getCharacterCreator(character) {
    return getCharacterData(character)?.creator ?? character?.creator ?? '';
}

export function getCharacterAlternateGreetings(character) {
    const alternateGreetings = getCharacterData(character)?.alternate_greetings ?? character?.alternate_greetings;
    return Array.isArray(alternateGreetings) ? alternateGreetings : [];
}

export function getCharacterWorld(character) {
    return getCharacterExtensions(character)?.world ?? character?.world ?? '';
}

export function getCharacterDepthPromptPrompt(character) {
    return getCharacterExtensions(character)?.depth_prompt?.prompt ?? character?.depth_prompt_prompt ?? '';
}

export function getCharacterDepthPromptDepth(character) {
    return getCharacterExtensions(character)?.depth_prompt?.depth ?? character?.depth_prompt_depth;
}

export function getCharacterDepthPromptRole(character) {
    return getCharacterExtensions(character)?.depth_prompt?.role ?? character?.depth_prompt_role;
}

export function getCharacterTalkativeness(character) {
    return getCharacterExtensions(character)?.talkativeness ?? character?.talkativeness;
}

export function isCharacterFavorite(character) {
    const favorite = getCharacterExtensions(character)?.fav ?? character?.fav;
    return favorite === true || favorite === 'true';
}

/**
 * Returns the character card fields for the current character as lazy getters.
 * Each field is only processed (baseChatReplace) when first accessed.
 * @param {Object} [options={}]
 * @param {number} [options.chid] Optional character index
 * @param {typeof baseChatReplace} [options.replace] Field text substitution
 * @returns {CharacterCardFields} Character card fields with lazy evaluation
 */
export function getCharacterCardFieldsLazy({ chid = undefined, replace = baseChatReplace } = {}) {
    const currentChid = chid ?? this_chid;
    const character = characters[currentChid];

    // For group chats, we need to check if group cards should be used
    const useGroupCards = selected_group && character;
    const groupCardsLazy = useGroupCards ? getGroupCharacterCardsLazy(selected_group, Number(currentChid), { replace }) : null;

    /** @type {Record<string, () => string|string[]>} */
    const resolvers = {
        persona: () => replace(power_user.persona_description?.trim()),
        system: () => {
            if (!character) return '';
            const systemPrompt = chat_metadata.system_prompt || getCharacterSystemPrompt(character) || '';
            return power_user.prefer_character_prompt ? replace(systemPrompt.trim(), null, null, { deferOriginal: true }) : '';
        },
        jailbreak: () => {
            if (!character) return '';
            return power_user.prefer_character_jailbreak ? replace(getCharacterPostHistoryInstructions(character)?.trim(), null, null, { deferOriginal: true }) : '';
        },
        version: () => getCharacterVersion(character),
        charDepthPrompt: () => {
            if (!character) return '';
            return replace(getCharacterDepthPromptPrompt(character)?.trim());
        },
        creatorNotes: () => {
            if (!character) return '';
            return replace(getCharacterCreatorNotes(character)?.trim());
        },
        // These four fields may be overridden by group cards
        description: () => {
            if (groupCardsLazy) return groupCardsLazy.description;
            if (!character) return '';
            return replace(getCharacterDescription(character)?.trim());
        },
        personality: () => {
            if (groupCardsLazy) return groupCardsLazy.personality;
            if (!character) return '';
            return replace(getCharacterPersonality(character)?.trim());
        },
        scenario: () => {
            if (groupCardsLazy) return groupCardsLazy.scenario;
            if (!character) return '';
            const scenarioText = chat_metadata.scenario || getCharacterScenario(character) || '';
            return replace(scenarioText.trim());
        },
        mesExamples: () => {
            if (groupCardsLazy) return groupCardsLazy.mesExamples;
            if (!character) return '';
            const exampleDialog = chat_metadata.mes_example || getCharacterMesExample(character) || '';
            return replace(exampleDialog.trim());
        },
        firstMessage: () => {
            if (!character) return '';
            const firstMes = getCharacterFirstMessage(character)?.trim() || '';
            return replace(firstMes);
        },
        alternateGreetings: () => {
            if (!character) return [];
            const altGreetings = character.data?.alternate_greetings;
            if (!Array.isArray(altGreetings)) return [];
            return altGreetings.map(greeting => replace(greeting?.trim()));
        },
    };

    return createLazyFields(resolvers);
}

/**
 * Returns raw (unsubstituted) character card system/jailbreak override strings
 * so generation pipelines can resolve macros together with `{{original}}` in a
 * single substitution pass.
 * @param {number} [chid] Optional character index
 * @returns {{ system: string, jailbreak: string }}
 */
export function getRawCharacterPromptOverrides(chid = undefined) {
    const currentChid = chid ?? this_chid;
    const character = characters[currentChid];
    if (!character) {
        return { system: '', jailbreak: '' };
    }
    const rawSystem = chat_metadata.system_prompt || getCharacterSystemPrompt(character) || '';
    const rawJailbreak = getCharacterPostHistoryInstructions(character) || '';
    return {
        system: power_user.prefer_character_prompt ? String(rawSystem).trim() : '',
        jailbreak: power_user.prefer_character_jailbreak ? String(rawJailbreak).trim() : '',
    };
}

/**
 * Returns the character card fields for the current character.
 * @param {Object} [options={}]
 * @param {number} [options.chid] Optional character index
 * @param {typeof baseChatReplace} [options.replace] Field text substitution
 * @returns {CharacterCardFields} Character card fields
 */
export function getCharacterCardFields({ chid = undefined, replace = baseChatReplace } = {}) {
    const lazy = getCharacterCardFieldsLazy({ chid, replace });

    // Resolve all lazy fields into a plain object
    return {
        system: lazy.system,
        mesExamples: lazy.mesExamples,
        description: lazy.description,
        personality: lazy.personality,
        persona: lazy.persona,
        scenario: lazy.scenario,
        jailbreak: lazy.jailbreak,
        version: lazy.version,
        charDepthPrompt: lazy.charDepthPrompt,
        creatorNotes: lazy.creatorNotes,
        firstMessage: lazy.firstMessage,
        alternateGreetings: lazy.alternateGreetings,
    };
}

/**
 * Parses an examples string.
 * @param {string} examplesStr
 * @param {boolean} isInstruct
 * @param {Object} [options]
 * @param {typeof substituteParams} [options.substitute]
 * @returns {string[]} Examples array with block heading
 */
export function parseMesExamples(examplesStr, isInstruct, { substitute = substituteParams, api = main_api } = {}) {
    if (!examplesStr || examplesStr.length === 0 || examplesStr === '<START>') {
        return [];
    }

    if (!examplesStr.startsWith('<START>')) {
        examplesStr = '<START>\n' + examplesStr.trim();
    }

    const exampleSeparator = power_user.context.example_separator ? `${substitute(power_user.context.example_separator)}\n` : '';
    const blockHeading = (api === 'openai' || isInstruct) ? '<START>\n' : exampleSeparator;
    const splitExamples = examplesStr.split(/<START>/gi).slice(1).map(block => `${blockHeading}${block.trim()}\n`);

    return splitExamples;
}

export function isStreamingEnabled(openAiSettings = oai_settings) {
    const activeOai = openAiSettings || oai_settings;
    return (
        (main_api == 'openai' &&
            activeOai.stream_openai &&
            !(activeOai.chat_completion_source == chat_completion_sources.OPENAI && ['o1-2024-12-17', 'o1'].includes(activeOai.openai_model))
        )
        || (main_api == 'kobold' && kai_settings.streaming_kobold && kai_flags.can_use_streaming)
        || (main_api == 'novel' && nai_settings.streaming_novel)
        || (main_api == 'textgenerationwebui' && textgen_settings.streaming));
}

function showStopButton(generationType = '') {
    if (typeof generationType === 'string' && generationType.length > 0) {
        setActiveGenerationTypeForStopButton(generationType);
    }
    $('#mes_stop').css({ 'display': 'flex' });
}

function hideStopButton() {
    // prevent NOOP, because hideStopButton() gets called multiple times
    if ($('#mes_stop').css('display') !== 'none') {
        if (activeGenerationTypeForStopButton && activeGenerationTypeForStopButton !== 'quiet' && activeGenerationTypeForStopButton !== 'impersonate') {
            consumeEphemeralScriptInjectsForMainGeneration();
        }
        setActiveGenerationTypeForStopButton('');
        $('#mes_stop').css({ 'display': 'none' });
        eventSource.emit(event_types.GENERATION_ENDED, chat.length);
    }
}

/**
 * Compute the assistant message token count for the just-finished generation,
 * preferring the provider's real `completion_tokens` (set by the chat-completion
 * request layer) and falling back to the local tokenizer for paths that didn't
 * surface a usage object (textgen / kobold / horde / aborted streams).
 * The real value includes reasoning/thinking tokens, matching what the provider
 * bills — so `t/s` derived from this number is the true throughput, not just
 * the visible-text throughput.
 * @param {string} tokenCountText Fallback text for local-tokenizer estimation
 * @returns {Promise<number>}
 */
async function resolveAssistantTokenCount(tokenCountText) {
    const usage = consumeLastUsage();
    const realTokens = Number(usage?.completion_tokens);
    if (Number.isFinite(realTokens)) {
        return realTokens;
    }
    return await getTokenCountAsync(tokenCountText, 0);
}

const StreamingProcessor = createStreamingProcessorClass({
    eventSource,
    event_types,
    get ReasoningHandler() { return ReasoningHandler; },
    get Stopwatch() { return Stopwatch; },
    getChatTransitionEpoch: () => getChatTransitionEpoch(),
    getChatElement: () => chatElement,
    getPowerUser: () => power_user,
    deactivateSendButtons,
    unblockGeneration,
    saveReply,
    hideSwipeButtons,
    scrollChatToBottom,
    cleanUpMessage,
    isOdd,
    countOccurrences,
    resolveAssistantTokenCount,
    messageFormatting,
    applyStreamFadeIn,
    morphMessageHtml,
    formatGenerationTimer,
    addCopyToCodeBlocks,
    parseReasoningInSwipes,
    clearPerSwipeExtraFields,
    syncMesToSwipe,
    saveLogprobsForActiveMessage,
    processImageAttachment,
    appendMediaToMessage,
    finalizeAssistantMessageCore: (...args) => finalizeAssistantMessageCore(...args),
    updateSwipeCounter,
    generatedTextFiltered,
    swipe,
    shouldUseLukerServerPersistenceForType,
    isLastLukerReplyPersistedByServerForApi,
    getLastLukerGenerationIdForApi,
    logLukerPersistenceDebug,
    reconcileServerPersistedReply,
    appendChatMessages,
    saveChatConditional,
    playMessageSound,
    notifyMessageComplete,
    delay,
    getStoppingStrings,
    queueReplayPersistedRecovery,
});

/**
 * Constructs a prompt to be used for either Text Completion or Chat Completion. Input is format-agnostic.
 * @param {string | object[]} prompt Input prompt. Can be a string or an array of chat-style messages, i.e. [{role: '', content: ''}, ...]
 * @param {string} api API to use.
 * @param {boolean} instructOverride true to override instruct mode, false to use the default value
 * @param {boolean} quietToLoud true to generate a message in system mode, false to generate a message in character mode
 * @param {string} [systemPrompt] System prompt to use.
 * @param {string} [prefill] Prefill for the prompt.
 * @returns {string | object[]} Prompt ready for use in generation. If using TC, this will be a string. If using CC, this will be an array of chat-style messages.
 */
export function createRawPrompt(prompt, api, instructOverride, quietToLoud, systemPrompt, prefill) {
    const isInstruct = power_user.instruct.enabled && api !== 'openai' && api !== 'novel' && !instructOverride;

    // If the prompt was given as a string, convert to a message-style object assuming user role
    if (typeof prompt === 'string') {
        const message = { role: 'user', content: prompt.trim() };
        prompt = [message];
    } else {  // checks for message-style object
        if (prompt.length === 0 && !systemPrompt) throw Error('No messages provided');
    }

    // Substitute the prefill if provided
    prefill = substituteParams(prefill ?? '');

    // Format each message in the prompt, accounting for the provided roles
    for (const message of prompt) {
        let name = '';
        if (message.role === 'user') name = message.name ?? name1;
        if (message.role === 'assistant') name = message.name ?? name2;
        if (message.role === 'system') name = message.name ?? '';
        const prefix = isInstruct || api === 'openai' ? '' : (name ? `${name}: ` : '');
        message.content = prefix + substituteParams(message.content ?? '');
        if (isInstruct) {  // instruct formatting for text completion
            const isUser = message.role === 'user';
            const isNarrator = message.role === 'system';
            message.content = formatInstructModeChat(name, message.content, isUser, isNarrator, '', name1, name2, false);
        }
    }

    // prepend system prompt, if provided
    if (systemPrompt) {
        systemPrompt = substituteParams(systemPrompt);
        systemPrompt = isInstruct ? formatInstructModeStoryString(systemPrompt) : systemPrompt.trim();
        if (isInstruct && systemPrompt.length > 0 && !systemPrompt.endsWith('\n')) {
            if (power_user.instruct.wrap && !power_user.instruct.story_string_suffix) {
                systemPrompt += '\n';
            }
        }
        prompt.unshift({ role: 'system', content: systemPrompt });
    }

    // with Chat Completion, the prefill is an additional assistant message at the end.
    if (api === 'openai' && prefill) {
        prompt.push({ role: 'assistant', content: prefill });
    }

    // if text completion, convert to text prompt by concatenating all message contents and adding the prefill as a promptBias.
    if (api !== 'openai') {
        const joiner = isInstruct ? '' : '\n';
        prompt = prompt.map(message => message.content).join(joiner);
        prompt = api === 'novel' ? adjustNovelInstructionPrompt(prompt) : prompt;
        prompt = prompt + (isInstruct ? formatInstructModePrompt(name2, false, prefill, name1, name2, true, quietToLoud) : `\n${prefill}`);  // add last line
    }

    return prompt;
}

/**
 * @typedef {object} GenerateRawParams
 * @prop {string | object[]} [prompt] Prompt to generate a message from. Can be a string or an array of chat-style messages, i.e. [{role: '', content: ''}, ...]
 * @prop {string} [api] API to use. Main API is used if not specified.
 * @prop {boolean} [instructOverride] true to override instruct mode, false to use the default value
 * @prop {boolean} [quietToLoud] true to generate a message in system mode, false to generate a message in character mode
 * @prop {string} [systemPrompt] System prompt to use.
 * @prop {number} [responseLength] Maximum response length. If unset, the global default value is used.
 * @prop {boolean} [trimNames] Whether to allow trimming "{{user}}:" and "{{char}}:" from the response.
 * @prop {string} [prefill] An optional prefill for the prompt.
 * @prop {JsonSchema} [jsonSchema] JSON schema to use for the structured generation. Usually requires a special instruction.
 * @prop {string} [llmPresetName] Optional OpenAI chat-completion preset name for this request only.
 * @prop {string} [apiPresetName] Optional connection profile name; resolved internally to the corresponding connection settings override for this request only.
 * @prop {object} [apiSettingsOverride] Optional OpenAI connection settings override object for this request only.
 * @prop {boolean|object} [activity] Optional activity guard lease overrides or `false` to opt out.
 * @prop {AbortSignal|null} [signal] Optional external abort signal for cancelling this raw generation request.
 * @param {GenerateRawParams} params Parameters for generating a message
 * @returns {Promise<string>} Generated message
 */
export async function generateRaw(...args) {
    const normalized = normalizeGenerateRawArgs(args);
    if (normalized.positional) {
        console.trace('generateRaw called with positional arguments. Please use an object instead.');
    }
    const { api, trimNames, jsonSchema } = normalized.params;
    const data = await generateRawData(normalized.params);

    // JSON string (matching the provided schema) will already be extracted.
    if (jsonSchema) {
        return data;
    }

    // format result, exclude user prompt bias
    const message = cleanUpMessage({
        getMessage: extractMessageFromData(data, api),
        isImpersonate: false,
        isContinue: false,
        displayIncompleteSentences: true,
        includeUserPromptBias: false,
        trimNames: trimNames,
        trimWrongNames: trimNames,
    });

    if (!message) {
        throw new Error('No message generated');
    }

    return message;
}

/**
 * Generates a raw data object using the provided prompt.
 * This used to be part of `generateRaw`, but separating it out allows extensions to access other data such as reasoning message.
 * @param {GenerateRawParams} params Parameters for generating a message
 * @returns {Promise<object | string>} Raw API response data, or a JSON string extracted from the response when `jsonSchema` is provided.
 */
export async function generateRawData({ prompt = '', api = null, instructOverride = false, quietToLoud = false, systemPrompt = '', responseLength = null, prefill = '', jsonSchema = null, llmPresetName = '', apiPresetName = '', apiSettingsOverride = null, activity = true, signal = null } = {}) {
    if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const run = async () => {
        if (!api) {
            api = main_api;
        }

        const abortController = new AbortController();
        const responseLengthCustomized = typeof responseLength === 'number' && responseLength > 0;
        const effectiveAmountGen = responseLengthCustomized ? responseLength : amount_gen;

        // construct final prompt from the input. Can either be a string or an array of chat-style messages.
        prompt = createRawPrompt(prompt, api, instructOverride, quietToLoud, systemPrompt, prefill);

        // Allow extensions and external AbortSignal to stop generation before or during the request
        const eventAbortController = new AbortController();
        const abortHook = () => {
            abortController.abort(new Error('Cancelled by stop event'));
            eventAbortController.abort(new Error('Cancelled by extension'));
        };
        const externalAbortHook = () => {
            const reason = signal?.reason ?? new DOMException('Aborted', 'AbortError');
            abortController.abort(reason);
            eventAbortController.abort(reason);
        };
        eventSource.on(event_types.GENERATION_STOPPED, abortHook);
        if (signal) {
            if (signal.aborted) {
                externalAbortHook();
            } else {
                signal.addEventListener('abort', externalAbortHook, { once: true });
            }
        }

        try {
            /** @type {object|any[]} */
            let generateData = {};

            // Allow extensions to modify the prompt before generation
            // 1. for text completion
            if (typeof prompt === 'string') {
                const eventData = { prompt: prompt, dryRun: false };
                await eventSource.emit(event_types.GENERATE_AFTER_COMBINE_PROMPTS, eventData);
                prompt = eventData.prompt;
            }
            // 2. for chat completion
            if (Array.isArray(prompt)) {
                snapshotMessagesForHookReconciliation(prompt);
                const eventData = { chat: prompt, dryRun: false };
                await eventSource.emit(event_types.CHAT_COMPLETION_PROMPT_READY, eventData);
                prompt = eventData.chat;
            }

            // Check if the generation was aborted during the event
            eventAbortController.signal.throwIfAborted();

            switch (api) {
                case 'kobold':
                case 'koboldhorde': {
                    const isHorde = api === 'koboldhorde';
                    let maxLength = Number(effectiveAmountGen);
                    let maxContext = max_context;

                    if (isHorde && (horde_settings.auto_adjust_context_length || horde_settings.auto_adjust_response_length)) {
                        const adjustedParams = await adjustHordeGenerationParams(max_context, effectiveAmountGen);
                        if (horde_settings.auto_adjust_response_length) {
                            maxLength = Math.min(maxLength, adjustedParams.maxLength);
                            maxLength = Math.max(maxLength, MIN_LENGTH); // prevent validation errors
                        }
                        if (horde_settings.auto_adjust_context_length) {
                            maxContext = adjustedParams.maxContextLength;
                        }
                    }

                    if (kai_settings.preset_settings === 'gui') {
                        generateData = { prompt: prompt, gui_settings: true, max_length: maxLength, max_context_length: maxContext, api_server: kai_settings.api_server };
                    } else {
                        const koboldSettings = peekPresetSlot(koboldai_settings, koboldai_setting_names[kai_settings.preset_settings])
                            || await ensureKoboldPresetHydrated(kai_settings.preset_settings, { signal: eventAbortController.signal });
                        generateData = getKoboldGenerationData(prompt.toString(), koboldSettings, maxLength, maxContext, isHorde, 'quiet');
                    }
                    break;
                }
                case 'novel': {
                    const novelSettings = peekPresetSlot(novelai_settings, novelai_setting_names[nai_settings.preset_settings_novel])
                        || await ensureNovelPresetHydrated(nai_settings.preset_settings_novel, { signal: eventAbortController.signal });
                    generateData = getNovelGenerationData(prompt, novelSettings, effectiveAmountGen, false, false, null, 'quiet');
                    break;
                }
                case 'textgenerationwebui':
                    generateData = await getTextGenGenerationData(prompt, effectiveAmountGen, false, false, null, 'quiet');
                    break;
                case 'openai': {
                    generateData = prompt;  // generateData is just the chat message object
                } break;
            }

            let data = {};

            if (api === 'koboldhorde') {
                data = await generateHorde(prompt.toString(), generateData, abortController.signal, false);
            } else if (api === 'openai') {
                data = await sendOpenAIRequest('quiet', generateData, abortController.signal, {
                    jsonSchema,
                    responseLength: responseLengthCustomized ? responseLength : null,
                    llmPresetName: String(llmPresetName || '').trim(),
                    apiPresetName: String(apiPresetName || '').trim(),
                    apiSettingsOverride: apiSettingsOverride && typeof apiSettingsOverride === 'object' ? apiSettingsOverride : null,
                });
            } else {
                const generateUrl = getGenerateUrl(api);
                const response = await fetch(generateUrl, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    cache: 'no-cache',
                    body: JSON.stringify(generateData),
                    signal: abortController.signal,
                });

                if (!response.ok) {
                    throw await response.json();
                }

                data = await response.json();
            }

            // should only happen for text completions
            // other frontend paths do not return data if calling the backend fails,
            // they throw things instead
            if (data.error) {
                throw new Error(data.response);
            }

            if (jsonSchema) {
                return extractJsonFromData(data, { mainApi: api, returnInvalidJson: jsonSchema.returnInvalid });
            }

            return data;
        } finally {
            eventSource.removeListener(event_types.GENERATION_STOPPED, abortHook);
            if (signal) {
                signal.removeEventListener('abort', externalAbortHook);
            }
        }
    };
    return await chatTransitionCoordinator.runWithGenerateRawLease(activity, run);
}

const TempResponseLength = createTempResponseLengthController({
    getOaiSettings: () => oai_settings,
    eventSource,
    event_types,
});

/**
 * Removes last message from the chat DOM.
 * @returns {Promise<void>} Resolves when the message is removed.
 */
function removeLastMessage() {
    return new Promise((resolve) => {
        const lastMes = chatElement.children('.mes').last();
        if (lastMes.length === 0) {
            return resolve();
        }
        lastMes.hide(animation_duration, function () {
            $(this).remove();
            resolve();
        });
    });
}

/**
 * @typedef {object} JsonSchema
 * @property {string} name Name of the schema.
 * @property {object} value JSON schema value.
 * @property {string} [description] Description of the schema.
 * @property {boolean} [strict] If true, the schema will be used in strict mode, meaning that only the fields defined in the schema will be allowed.
 * @property {boolean} [returnInvalid] If true, a string that can't be parsed as a JSON will be returned as is, instead of an empty object.
 *
 * @typedef {object} GenerateOptions
 * @property {boolean} [automatic_trigger] If the generation was triggered automatically (e.g. group auto mode).
 * @property {boolean} [force_name2] If a char name should be forced to add to the prompt's last line (Text Completion, non-Instruct only).
 * @property {string} [quiet_prompt] A system instruction to use for the quiet prompt.
 * @property {boolean} [quietToLoud] Whether the system instruction should be sent in background (quiet) or a foreground (loud) mode.
 * @property {boolean} [skipWIAN] Skip adding World Info and Author's Note to the prompt.
 * @property {number} [force_chid] Force character ID to use for the generation. Only works in groups.
 * @property {AbortSignal} [signal] Abort signal to cancel the generation. If not provided, will create a new AbortController.
 * @property {string} [quietImage] Image URL to use for the quiet prompt (defaults to empty string)
 * @property {string} [quietName] Name to use for the quiet prompt (defaults to "System:")
 * @property {number} [depth] Recursion depth for the generation. Used to prevent infinite loops in tool calls.
 * @property {JsonSchema} [jsonSchema] JSON schema to use for the structured generation. Usually requires a special instruction.
 * @property {string} [llmPresetName] Optional per-generation Chat Completion preset name (or built-in ref) applied read-only without mutating global settings.
 * @property {object | null} [llmPresetOverride] Optional per-generation inline Chat Completion preset body applied read-only without mutating global settings.
 */

function normalizeGenerationTrigger(type) {
    return GENERATION_TYPE_TRIGGERS.includes(type) ? type : 'normal';
}

/**
 * Builds the chat text array used by world info scanning.
 * @param {ChatMessage[]} messages Chat messages in chronological order.
 * @param {boolean} [includeNames=world_info_include_names] Whether to include speaker names.
 * @returns {string[]} Reversed array expected by WI scanner.
 */
export function buildWorldInfoChatInput(messages, includeNames = world_info_include_names) {
    const source = Array.isArray(messages) ? messages : [];
    return source
        .map(message => includeNames ? `${message?.name}: ${message?.mes}` : String(message?.mes ?? ''))
        .reverse();
}

function setActiveWorldInfoPromptSnapshot({ worldInfoBeforeEntries = [], worldInfoAfterEntries = [] } = {}) {
    setActiveWorldInfoPromptSnapshotValue({
        chatId: String(getCurrentChatId() || ''),
        worldInfoBeforeEntries: Array.isArray(worldInfoBeforeEntries) ? worldInfoBeforeEntries : [],
        worldInfoAfterEntries: Array.isArray(worldInfoAfterEntries) ? worldInfoAfterEntries : [],
    });
}

/**
 * Returns cached WI prompt fields for plugin preset assembly.
 * Snapshot is scoped by chat and refreshed during generation WI pipeline.
 * @returns {{ worldInfoBeforeEntries: string[], worldInfoAfterEntries: string[] }}
 */
export function getActiveWorldInfoPromptFields() {
    const currentChatId = String(getCurrentChatId() || '');
    if (!currentChatId || activeWorldInfoPromptSnapshot.chatId !== currentChatId) {
        return { worldInfoBeforeEntries: [], worldInfoAfterEntries: [] };
    }
    return {
        worldInfoBeforeEntries: Array.isArray(activeWorldInfoPromptSnapshot.worldInfoBeforeEntries) ? activeWorldInfoPromptSnapshot.worldInfoBeforeEntries : [],
        worldInfoAfterEntries: Array.isArray(activeWorldInfoPromptSnapshot.worldInfoAfterEntries) ? activeWorldInfoPromptSnapshot.worldInfoAfterEntries : [],
    };
}

/**
 * Builds default WI global scan data for the current character context.
 * @param {string} type Generation type.
 * @param {Partial<import('./scripts/world-info.js').WIGlobalScanData>} [overrides={}] Additional fields to override.
 * @returns {import('./scripts/world-info.js').WIGlobalScanData}
 */
export function buildWorldInfoGlobalScanData(type, overrides = {}) {
    const {
        description,
        personality,
        persona,
        scenario,
        charDepthPrompt,
        creatorNotes,
    } = getCharacterCardFields();

    return {
        personaDescription: persona,
        characterDescription: description,
        characterPersonality: personality,
        characterDepthPrompt: charDepthPrompt,
        scenario: scenario,
        creatorNotes: creatorNotes,
        trigger: normalizeGenerationTrigger(type),
        ...(overrides || {}),
    };
}

/**
 * Simulates world info activation for a provided chat snapshot.
 * Useful for extensions that need hypothetical WI activation before final prompt assembly.
 * @param {object} params Parameters.
 * @param {ChatMessage[]} [params.coreChat=[]] Chat snapshot to scan.
 * @param {number} [params.maxContext] Max context for WI scan.
 * @param {boolean} [params.dryRun=false] Dry run flag.
 * @param {string} [params.type='normal'] Generation type.
 * @param {string[]} [params.chatForWI] Optional prebuilt WI chat array.
 * @param {boolean} [params.includeNames=world_info_include_names] Include speaker names when building WI chat.
 * @param {import('./scripts/world-info.js').WIGlobalScanData} [params.globalScanData] Optional custom global scan data.
 * @returns {Promise<import('./scripts/world-info.js').WIResults & { chatForWI: string[], maxContext: number, globalScanData: import('./scripts/world-info.js').WIGlobalScanData }>}
 */
export async function simulateWorldInfoActivation({
    coreChat = [],
    maxContext: maxContextOverride = undefined,
    dryRun = false,
    type = 'normal',
    chatForWI = undefined,
    includeNames = world_info_include_names,
    globalScanData = undefined,
    isolated = false,
    substitute = substituteParams,
    applyRegex = undefined,
} = {}) {
    const resolvedCoreChat = Array.isArray(coreChat) ? coreChat : [];
    const resolvedMaxContext = Number.isFinite(maxContextOverride) && Number(maxContextOverride) > 0
        ? Number(maxContextOverride)
        : getMaxPromptTokens();
    const resolvedChatForWI = Array.isArray(chatForWI)
        ? chatForWI
        : buildWorldInfoChatInput(resolvedCoreChat, includeNames);
    const resolvedGlobalScanData = globalScanData && typeof globalScanData === 'object'
        ? { ...globalScanData, trigger: normalizeGenerationTrigger(globalScanData.trigger || type) }
        : buildWorldInfoGlobalScanData(type);

    const worldInfoResolution = await getWorldInfoPrompt(
        resolvedChatForWI,
        resolvedMaxContext,
        dryRun,
        resolvedGlobalScanData,
        { isolated, substitute, applyRegex },
    );
    return {
        ...worldInfoResolution,
        chatForWI: resolvedChatForWI,
        maxContext: resolvedMaxContext,
        globalScanData: resolvedGlobalScanData,
    };
}

function normalizeWorldInfoEntries(entries) {
    return Array.isArray(entries)
        ? entries.map(entry => String(entry ?? '').trim()).filter(Boolean)
        : [];
}

function joinWorldInfoEntries(entries) {
    return normalizeWorldInfoEntries(entries).join('\n');
}

function normalizeWorldInfoResolutionData(worldInfoResolution) {
    const safeResolution = worldInfoResolution && typeof worldInfoResolution === 'object' ? worldInfoResolution : {};
    const worldInfoBeforeEntries = normalizeWorldInfoEntries(safeResolution.worldInfoBeforeEntries);
    const worldInfoAfterEntries = normalizeWorldInfoEntries(safeResolution.worldInfoAfterEntries);
    return {
        worldInfoString: String(safeResolution.worldInfoString || '') || [...worldInfoBeforeEntries, ...worldInfoAfterEntries].join('\n'),
        worldInfoBeforeEntries,
        worldInfoAfterEntries,
        worldInfoExamples: Array.isArray(safeResolution.worldInfoExamples) ? safeResolution.worldInfoExamples : [],
        worldInfoDepth: Array.isArray(safeResolution.worldInfoDepth) ? safeResolution.worldInfoDepth : [],
        outletEntries: safeResolution.outletEntries && typeof safeResolution.outletEntries === 'object' ? safeResolution.outletEntries : {},
        anBefore: Array.isArray(safeResolution.anBefore) ? safeResolution.anBefore : [],
        anAfter: Array.isArray(safeResolution.anAfter) ? safeResolution.anAfter : [],
    };
}

function applyFinalizedAuthorsNoteInjections(anBefore = [], anAfter = []) {
    setFloatingPrompt();
    if (!shouldWIAddPrompt) {
        return;
    }

    const beforeEntries = Array.isArray(anBefore)
        ? anBefore.map(entry => String(entry ?? '').trim()).filter(Boolean)
        : [];
    const afterEntries = Array.isArray(anAfter)
        ? anAfter.map(entry => String(entry ?? '').trim()).filter(Boolean)
        : [];

    if (beforeEntries.length === 0 && afterEntries.length === 0) {
        return;
    }

    const noteEntry = extension_prompts[NOTE_MODULE_NAME];
    const rawOriginalAN = String(noteEntry?.value || '').trim();
    const originalAN = rawOriginalAN
        ? (isExtensionPromptSubstituted(noteEntry) ? rawOriginalAN : substituteParams(rawOriginalAN).trim())
        : '';
    const mergedAuthorsNote = [...beforeEntries, originalAN, ...afterEntries]
        .filter(Boolean)
        .join('\n')
        .trim();

    setExtensionPrompt(
        NOTE_MODULE_NAME,
        mergedAuthorsNote,
        chat_metadata[metadata_keys.position],
        chat_metadata[metadata_keys.depth],
        extension_settings.note.allowWIScan,
        chat_metadata[metadata_keys.role],
        null,
        { substituted: true },
    );
}

const generationOrchestrator = createGenerationOrchestrator({
    get power_user() { return power_user; },
    get oai_settings() { return oai_settings; },
    get openai_messages_count() { return openai_messages_count; },
    get kai_settings() { return kai_settings; },
    get kai_flags() { return kai_flags; },
    get koboldai_settings() { return koboldai_settings; },
    get koboldai_setting_names() { return koboldai_setting_names; },
    get nai_settings() { return nai_settings; },
    get novelai_settings() { return novelai_settings; },
    get novelai_setting_names() { return novelai_setting_names; },
    get horde_settings() { return horde_settings; },
    get MIN_LENGTH() { return MIN_LENGTH; },
    get groups() { return groups; },
    get selected_group() { return selected_group; },
    get extension_settings() { return extension_settings; },
    get isExecutingCommandsFromChatInput() { return isExecutingCommandsFromChatInput; },
    get regex_placement() { return regex_placement; },
    get persona_description_positions() { return persona_description_positions; },
    get wi_anchor_position() { return wi_anchor_position; },
    get force_output_sequence() { return force_output_sequence; },
    get system_message_types() { return system_message_types; },
    get itemizedPrompts() { return itemizedPrompts; },
    get ToolManager() { return ToolManager; },
    get PromptReasoning() { return PromptReasoning; },
    get ReasoningType() { return ReasoningType; },
    get StreamingProcessor() { return StreamingProcessor; },

    getChatTransitionCoordinator: () => chatTransitionCoordinator,
    isGenerating: () => isGenerating(),

    Generate: (...args) => Generate(...args),
    getChatTransitionEpoch: (...args) => getChatTransitionEpoch(...args),
    setGenerationProgress: (...args) => setGenerationProgress(...args),
    setActiveWorldInfoPromptSnapshot: (...args) => setActiveWorldInfoPromptSnapshot(...args),
    unshallowCharacter: (...args) => unshallowCharacter(...args),
    unblockGeneration: (...args) => unblockGeneration(...args),
    setExtensionPrompt: (...args) => setExtensionPrompt(...args),
    processCommands: (...args) => processCommands(...args),
    processChatSlashCommands: (...args) => processChatSlashCommands(...args),
    getContext,
    cleanUpMessage: (...args) => cleanUpMessage(...args),
    getStoppingStrings: (...args) => getStoppingStrings(...args),
    substituteParams: (...args) => substituteParams(...args),
    hideSwipeButtons: (...args) => hideSwipeButtons(...args),
    showSwipeButtons: (...args) => showSwipeButtons(...args),
    deactivateSendButtons: (...args) => deactivateSendButtons(...args),
    showStopButton: (...args) => showStopButton(...args),
    sendTextareaMessage: (...args) => sendTextareaMessage(...args),
    pingServer: (...args) => pingServer(...args),
    setCharacterId: (...args) => setCharacterId(...args),
    setCharacterName: (...args) => setCharacterName(...args),
    getSettledSendTextareaState: (...args) => getSettledSendTextareaState(...args),
    deleteLastMessage: (...args) => deleteLastMessage(...args),
    removeLastMessage: (...args) => removeLastMessage(...args),
    patchChatMessages: (...args) => patchChatMessages(...args),
    saveChatConditional: (...args) => saveChatConditional(...args),
    getBiasStrings: (...args) => getBiasStrings(...args),
    sendMessageAsUser: (...args) => sendMessageAsUser(...args),
    getCharacterCardFields: (...args) => getCharacterCardFields(...args),
    getRawCharacterPromptOverrides: (...args) => getRawCharacterPromptOverrides(...args),
    formatCardWhitespace: (...args) => formatCardWhitespace(...args),
    removeDepthPrompts: (...args) => removeDepthPrompts(...args),
    getExtensionPromptRoleByName: (...args) => getExtensionPromptRoleByName(...args),
    getMaxPromptTokens: (...args) => getMaxPromptTokens(...args),
    parseMesExamples: (...args) => parseMesExamples(...args),
    buildWorldInfoChatInput: (...args) => buildWorldInfoChatInput(...args),
    buildWorldInfoGlobalScanData: (...args) => buildWorldInfoGlobalScanData(...args),
    simulateWorldInfoActivation: (...args) => simulateWorldInfoActivation(...args),
    normalizeWorldInfoResolutionData: (...args) => normalizeWorldInfoResolutionData(...args),
    applyFinalizedAuthorsNoteInjections: (...args) => applyFinalizedAuthorsNoteInjections(...args),
    joinWorldInfoEntries: (...args) => joinWorldInfoEntries(...args),
    baseChatReplace: (...args) => baseChatReplace(...args),
    flushWIInjections: (...args) => flushWIInjections(...args),
    addPersonaDescriptionExtensionPrompt: (...args) => addPersonaDescriptionExtensionPrompt(...args),
    getExtensionPrompt: (...args) => getExtensionPrompt(...args),
    doChatInject: (...args) => doChatInject(...args),
    formatMessageHistoryItem: (...args) => formatMessageHistoryItem(...args),
    addChatsPreamble: (...args) => addChatsPreamble(...args),
    addChatsSeparator: (...args) => addChatsSeparator(...args),
    setInContextMessages: (...args) => setInContextMessages(...args),
    getNextMessageId: (...args) => getNextMessageId(...args),
    getAllExtensionPrompts: (...args) => getAllExtensionPrompts(...args),
    isStreamingEnabled: (...args) => isStreamingEnabled(...args),
    sendStreamingRequest: (...args) => sendStreamingRequest(...args),
    sendGenerationRequest: (...args) => sendGenerationRequest(...args),
    drainPendingReplayPersistedRecovery: (...args) => drainPendingReplayPersistedRecovery(...args),
    shouldAutoContinueOnTruncated: (...args) => shouldAutoContinueOnTruncated(...args),
    triggerAutoContinue: (...args) => triggerAutoContinue(...args),
    reconcileServerPersistedReply: (...args) => reconcileServerPersistedReply(...args),
    isLastLukerReplyPersistedByServerForApi: (...args) => isLastLukerReplyPersistedByServerForApi(...args),
    getLastLukerGenerationIdForApi: (...args) => getLastLukerGenerationIdForApi(...args),
    logLukerPersistenceDebug: (...args) => logLukerPersistenceDebug(...args),
    queueReplayPersistedRecovery: (...args) => queueReplayPersistedRecovery(...args),
    appendChatMessages: (...args) => appendChatMessages(...args),
    saveReply: (...args) => saveReply(...args),
    extractJsonFromData: (...args) => extractJsonFromData(...args),
    extractMessageFromData: (...args) => extractMessageFromData(...args),
    extractTitleFromData: (...args) => extractTitleFromData(...args),
    extractReasoningFromData: (...args) => extractReasoningFromData(...args),
    extractImagesFromData: (...args) => extractImagesFromData(...args),
    extractReasoningSignatureFromData: (...args) => extractReasoningSignatureFromData(...args),
    extractReasoningBlocksFromData: (...args) => extractReasoningBlocksFromData(...args),
    extractReasoningDetailsFromData: (...args) => extractReasoningDetailsFromData(...args),
    extractNativeTurnFromData: (...args) => extractNativeTurnFromData(...args),
    extractMultiSwipes: (...args) => extractMultiSwipes(...args),
    parseAndSaveLogprobs: (...args) => parseAndSaveLogprobs(...args),
    swipe: (...args) => swipe(...args),
    acquireTakeoverPlaceholder: (...args) => acquireTakeoverPlaceholder(...args),
    rollbackTakeoverPlaceholder: (...args) => rollbackTakeoverPlaceholder(...args),
    applyPostGenerationText: (...args) => applyPostGenerationText(...args),
    resolveAssistantTokenCount: (...args) => resolveAssistantTokenCount(...args),
    redrawMessageBubble: (...args) => redrawMessageBubble(...args),
    parseTokenCounts: (...args) => parseTokenCounts(...args),
    getTokenCountAsync: (...args) => getTokenCountAsync(...args),
    getTokenCountsAsync: (...args) => getTokenCountsAsync(...args),
    getFriendlyTokenizerName: (...args) => getFriendlyTokenizerName(...args),
    getPresetManager: (...args) => getPresetManager(...args),
    notifyMessageFailure: (...args) => notifyMessageFailure(...args),
    notifyMessageProgressStart: (...args) => notifyMessageProgressStart(...args),
    notifyMessageComplete: (...args) => notifyMessageComplete(...args),
    clearMessageProgressNotification: (...args) => clearMessageProgressNotification(...args),
    playMessageSound: (...args) => playMessageSound(...args),
    generatedTextFiltered: (...args) => generatedTextFiltered(...args),
    collapseNewlines: (...args) => collapseNewlines(...args),
    renderStoryString: (...args) => renderStoryString(...args),
    prepareOpenAIPresetSettings: (...args) => prepareOpenAIPresetSettings(...args),
    setOpenAIMessages: (...args) => setOpenAIMessages(...args),
    setOpenAIMessageExamples: (...args) => setOpenAIMessageExamples(...args),
    prepareOpenAIMessages: (...args) => prepareOpenAIMessages(...args),
    isHordeGenerationNotAllowed: (...args) => isHordeGenerationNotAllowed(...args),
    adjustHordeGenerationParams: (...args) => adjustHordeGenerationParams(...args),
    generateGroupWrapper: (...args) => generateGroupWrapper(...args),
    getGroupDepthPrompts: (...args) => getGroupDepthPrompts(...args),
    adjustNovelInstructionPrompt: (...args) => adjustNovelInstructionPrompt(...args),
    ensureNovelPresetHydrated: (...args) => ensureNovelPresetHydrated(...args),
    getNovelGenerationData: (...args) => getNovelGenerationData(...args),
    ensureKoboldPresetHydrated: (...args) => ensureKoboldPresetHydrated(...args),
    getKoboldGenerationData: (...args) => getKoboldGenerationData(...args),
    getTextGenGenerationData: (...args) => getTextGenGenerationData(...args),
    deleteItemizedPromptForMessage: (...args) => deleteItemizedPromptForMessage(...args),
    hasPendingFileAttachment: (...args) => hasPendingFileAttachment(...args),
    appendFileContent: (...args) => appendFileContent(...args),
    sendSystemMessage: (...args) => sendSystemMessage(...args),
    removeMacros: (...args) => removeMacros(...args),
    getRegexedString: (...args) => getRegexedString(...args),
    runGenerationInterceptors: (...args) => runGenerationInterceptors(...args),
    getGuidanceScale: (...args) => getGuidanceScale(...args),
    getCfgPrompt: (...args) => getCfgPrompt(...args),
    setFloatingPrompt: (...args) => setFloatingPrompt(...args),
    formatInstructModeExamples: (...args) => formatInstructModeExamples(...args),
    formatInstructModeStoryString: (...args) => formatInstructModeStoryString(...args),
    formatInstructModeChat: (...args) => formatInstructModeChat(...args),
    formatInstructModePrompt: (...args) => formatInstructModePrompt(...args),
    getMessageTimeStamp: (...args) => getMessageTimeStamp(...args),
    finalizeAssistantMessageCore: (...args) => finalizeAssistantMessageCore(...args),
    getGeneratingApi: (...args) => getGeneratingApi(...args),
    getGeneratingModel: (...args) => getGeneratingModel(...args),
    setIsRunningTools,
    syncMesToSwipe: (...args) => syncMesToSwipe(...args),
    shiftUpByOne: (e, i, a) => shiftUpByOne(e, i, a),
    shiftDownByOne: (e, i, a) => shiftDownByOne(e, i, a),
});

function canContinueMessage() {
    if (chat.length && chat.length - 1 === this_edit_mes_id) {
        toastr.warning(t`Finish the edit before starting a generation.`, t`You cannot continue the message you are editing.`);
        return false;
    }
    return true;
}

/**
 * MARK:Generate()
 * Runs a generation using the current chat context.
 * @param {string} type Generation type
 * @param {GenerateOptions} options Generation options
 * @param {boolean} dryRun Whether to actually generate a message or just assemble the prompt
 * @returns {Promise<any>} Returns a promise that resolves when the text is done generating.
 */
export async function Generate(type, options = {}, dryRun = false) {
    if (type === 'continue' && !dryRun && !canContinueMessage()) {
        unblockGeneration(type);
        return;
    }
    return await generationOrchestrator.generateInternal(type, options, dryRun);
}
//MARK: Generate() ends

/**
 * Stops the generation and any streaming if it is currently running.
 */
export function stopGeneration() {
    clearMessageProgressNotification();

    let stopped = false;
    const generationId = getLastLukerGenerationIdForApi();
    if (generationId) {
        fetch('/api/backends/chat-completions/jobs/cancel', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ id: generationId }),
            cache: 'no-cache',
            keepalive: true,
        }).catch(error => {
            console.warn('Failed to cancel generation job on server', error);
        });
    }

    if (streamingProcessor) {
        streamingProcessor.onStopStreaming();
        stopped = true;
    }
    if (abortGenerationControllers({ abortController, quietAbortController })) {
        stopped = true;
    }
    if (stopped) {
        // Release the UI lock immediately after a user-driven stop. If the aborted request never
        // settles cleanly, waiting for Generate() cleanup leaves both send and stop controls hidden.
        forceUnblockGenerationUi();
    }
    eventSource.emit(event_types.GENERATION_STOPPED);
    return stopped;
}

/**
 * Injects extension prompts into chat messages.
 * @param {object[]} messages Array of chat messages
 * @param {boolean} isContinue Whether the generation is a continuation. If true, the extension prompts of depth 0 are injected at position 1.
 * @returns {Promise<number[]>} Array of indices where the extension prompts were injected
 */
async function doChatInject(messages, isContinue) {
    const injectedMessages = [];
    let totalInsertedMessages = 0;
    messages.reverse();

    const maxDepth = getExtensionPromptMaxDepth();
    for (let i = 0; i <= maxDepth; i++) {
        // Order of priority (most important go lower)
        const roles = [extension_prompt_roles.SYSTEM, extension_prompt_roles.USER, extension_prompt_roles.ASSISTANT];
        const names = {
            [extension_prompt_roles.SYSTEM]: '',
            [extension_prompt_roles.USER]: name1,
            [extension_prompt_roles.ASSISTANT]: name2,
        };
        const roleMessages = [];
        const separator = '\n';
        const wrap = false;

        for (const role of roles) {
            const extensionPrompt = String(await getExtensionPrompt(extension_prompt_types.IN_CHAT, i, separator, role, wrap)).trimStart();
            const isNarrator = role === extension_prompt_roles.SYSTEM;
            const isUser = role === extension_prompt_roles.USER;
            const name = names[role];

            if (extensionPrompt) {
                roleMessages.push({
                    name: name,
                    is_user: isUser,
                    mes: extensionPrompt,
                    extra: {
                        type: isNarrator ? system_message_types.NARRATOR : null,
                    },
                });
            }
        }

        if (roleMessages.length) {
            const depth = isContinue && i === 0 ? 1 : i;
            const injectIdx = Math.min(depth + totalInsertedMessages, messages.length);
            messages.splice(injectIdx, 0, ...roleMessages);
            totalInsertedMessages += roleMessages.length;
            injectedMessages.push(...roleMessages);
        }
    }

    const injectedIndices = injectedMessages.map(msg => messages.indexOf(msg));
    messages.reverse();
    return injectedIndices;
}

function flushWIInjections() {
    const depthPrefix = inject_ids.CUSTOM_WI_DEPTH;
    const outletPrefix = inject_ids.CUSTOM_WI_OUTLET('');

    for (const key of Object.keys(extension_prompts)) {
        if (key.startsWith(depthPrefix) || key.startsWith(outletPrefix)) {
            delete extension_prompts[key];
        }
    }
}

/**
 * Unblocks the UI after a generation is complete.
 * @param {string} [type] Generation type (optional)
 */
function unblockGeneration(type, { suppress = false } = {}) {
    // Auto-continue-on-truncated: intermediate rounds of a chain must keep
    // is_send_press = true and NOT emit GENERATION_ENDED, otherwise the UI
    // flashes send-enabled and extensions see one "ended" per round instead
    // of one for the whole merged reply.
    // Quiet generations sharing an outer turn also leave its UI and end
    // event ownership unchanged.
    if (suppress) {
        return;
    }

    // Don't unblock if a parallel stream is still running, or if a tool of a reply generated this
    if (type === 'quiet' && (isRunningTools || (streamingProcessor && !streamingProcessor.isFinished))) {
        return;
    }

    setIsSendPress(false);
    activateSendButtons();
    setGenerationProgress(0);
    flushEphemeralStoppingStrings();
    flushWIInjections();
    // Clear the "reply being generated" desktop / Android notification
    // flag. Most generation paths reach a `notifyMessageComplete` or
    // `notifyMessageFailure` call (each of which already clears the
    // flag internally) before they get here, but plugin-takeover paths
    // (e.g. orchestrator director mode) bypass those notify entry
    // points and would otherwise leave the flag set — the in-page
    // "X: reply being generated" notification kept firing on every
    // focus loss until the next generate cycle. Idempotent for paths
    // that already cleared.
    clearMessageProgressNotification();
}

function forceUnblockGenerationUi() {
    // Mirror `unblockGeneration`'s `is_send_press = false`. The user-driven
    // stop path (`stopGeneration`) aborts the in-flight request and calls
    // this immediately so the send button reactivates, but if we don't
    // also clear `is_send_press` the takeover-discard cleanup can race
    // with the next user click — the click sees the still-true flag and
    // gets swallowed.
    setIsSendPress(false);
    activateSendButtons();
    setGenerationProgress(0);
    flushEphemeralStoppingStrings();
    flushWIInjections();
}

export function getNextMessageId(type) {
    return type == 'swipe' ? chat.length - 1 : chat.length;
}

/**
 * Determines if the message should be auto-continued.
 * @param {string} messageChunk Current message chunk
 * @param {boolean} isImpersonate Is the user impersonation
 * @returns {boolean} Whether the message should be auto-continued
 */
export function shouldAutoContinue(messageChunk, isImpersonate) {
    if (!power_user.auto_continue.enabled) {
        console.debug('Auto-continue is disabled by user.');
        return false;
    }

    if (typeof messageChunk !== 'string') {
        console.debug('Not triggering auto-continue because message chunk is not a string');
        return false;
    }

    if (isImpersonate) {
        console.log('Continue for impersonation is not implemented yet');
        return false;
    }

    if (is_send_press) {
        console.debug('Auto-continue is disabled because a message is currently being sent.');
        return false;
    }

    if (abortController && abortController.signal.aborted) {
        console.debug('Auto-continue is not triggered because the generation was stopped.');
        return false;
    }

    if (power_user.auto_continue.target_length <= 0) {
        console.log('Auto-continue target length is 0, not triggering auto-continue');
        return false;
    }

    if (main_api === 'openai' && !power_user.auto_continue.allow_chat_completions) {
        console.log('Auto-continue for OpenAI is disabled by user.');
        return false;
    }

    const textareaText = String($('#send_textarea').val());
    const USABLE_LENGTH = 5;

    if (textareaText.length > 0) {
        console.log('Not triggering auto-continue because user input is not empty');
        return false;
    }

    if (messageChunk.trim().length > USABLE_LENGTH && chat.length) {
        const lastMessage = chat[chat.length - 1];
        const messageLength = getTokenCount(lastMessage.mes);
        const shouldAutoContinue = messageLength < power_user.auto_continue.target_length;

        if (shouldAutoContinue) {
            console.log(`Triggering auto-continue. Message tokens: ${messageLength}. Target tokens: ${power_user.auto_continue.target_length}. Message chunk: ${messageChunk}`);
            return true;
        } else {
            console.log(`Not triggering auto-continue. Message tokens: ${messageLength}. Target tokens: ${power_user.auto_continue.target_length}`);
            return false;
        }
    } else {
        console.log('Last generated chunk was empty, not triggering auto-continue');
        return false;
    }
}

/**
 * Triggers auto-continue if the message meets the criteria.
 * @param {string} messageChunk Current message chunk
 * @param {boolean} isImpersonate Is the user impersonation
 */
export function triggerAutoContinue(messageChunk, isImpersonate) {
    if (selected_group) {
        console.debug('Auto-continue is disabled for group chat');
        return;
    }

    if (shouldAutoContinue(messageChunk, isImpersonate)) {
        $('#option_continue').trigger('click');
    }
}

// Per-connection-profile "auto-continue when finish_reason indicates
// truncation (length or content_filter)" support.
//
// Design: unlike the length-heuristic auto-continue (which fires a UI
// #option_continue click AFTER the reply is persisted), truncation-driven
// continue runs INSIDE Generate() itself as a recursive tail call with a
// `continuationChain` marker. That marker suppresses the middle-round
// MESSAGE_RECEIVED / CHARACTER_MESSAGE_RENDERED / GENERATION_ENDED emits +
// persistence + UI unlock, so downstream extensions see exactly one finished
// message spanning the whole chain — no "assistant sent, wait, actually
// they're still typing, wait, another chunk" event thrash and no partial
// snapshots written to disk mid-chain.
//
// Counter is runtime-only, per-tab, and reset on:
//   - CHAT_CHANGED (loading a different chat)
//   - MESSAGE_SENT (user sent a new message; fresh generation cycle)
//   - a normal-finish reply (finish_reason !== truncated) via
//     `noteNormalFinishForAutoContinueOnTruncated`
// Ceiling comes from the active connection profile; when the counter reaches
// the ceiling further truncations do NOT auto-continue until reset.
function resetAutoContinueOnTruncatedCounter() {
    setAutoContinueOnTruncatedCount(0);
}

export function noteNormalFinishForAutoContinueOnTruncated(finishReason) {
    // Any known finish_reason that isn't a truncation signal counts as a
    // clean landing and clears the streak. Unknown/null → don't touch it
    // (backend didn't tell us; don't assume).
    const v = String(finishReason || '');
    if (v && !isTruncatedFinishReason(v)) {
        setAutoContinueOnTruncatedCount(0);
    }
}

/**
 * Decide whether the just-finished generation round should trigger another
 * automatic continue in the same chain.
 *
 * Does NOT dispatch anything — the caller (inside Generate()) handles the
 * actual recursive call so it can honor the middle-round emit/persist
 * suppression contract. This function is pure judgment + counter bookkeeping.
 *
 * @param {string|null|undefined} finishReason Normalized OAI finish_reason
 *   from the last completed generation.
 * @param {boolean} isImpersonate
 * @returns {boolean} true if the caller should recursively invoke
 *   Generate('continue', { continuationChain: true }); false otherwise.
 */
export function shouldAutoContinueOnTruncated(finishReason, isImpersonate) {
    if (selected_group) return false;
    if (isImpersonate) return false;

    if (!isTruncatedFinishReason(finishReason)) {
        noteNormalFinishForAutoContinueOnTruncated(finishReason);
        return false;
    }

    // User is composing another turn -> don't hijack their input.
    const textareaText = String($('#send_textarea').val() || '');
    if (textareaText.length > 0) {
        console.debug('[auto-continue-on-truncated] user has pending input; not triggering');
        return false;
    }

    // User clicked stop mid-generation.
    if (abortController && abortController.signal.aborted) {
        console.debug('[auto-continue-on-truncated] generation was aborted; not triggering');
        return false;
    }

    const { enabled, maxAttempts } = getAutoContinueOnTruncated();
    if (!enabled) return false;

    if (autoContinueOnTruncatedCount >= maxAttempts) {
        console.info(`[auto-continue-on-truncated] attempt cap reached (${autoContinueOnTruncatedCount}/${maxAttempts}); not triggering`);
        setAutoContinueOnTruncatedCount(0);
        return false;
    }

    if (chat.length === 0) return false;
    const lastMessage = chat[chat.length - 1];
    if (!lastMessage || lastMessage.is_user) return false;

    setAutoContinueOnTruncatedCount(autoContinueOnTruncatedCount + 1);
    console.info(`[auto-continue-on-truncated] finish_reason=${finishReason}; recursively continuing (${autoContinueOnTruncatedCount}/${maxAttempts})`);
    return true;
}

export function getBiasStrings(textareaText, type) {
    if (type == 'impersonate' || type == 'continue') {
        return { messageBias: '', promptBias: '', isUserPromptBias: false };
    }

    let promptBias = '';
    let messageBias = extractMessageBias(textareaText);

    // If user input is not provided, retrieve the bias of the most recent relevant message
    if (!textareaText) {
        for (let i = chat.length - 1; i >= 0; i--) {
            const mes = chat[i];
            if (type === 'swipe' && chat.length - 1 === i) {
                continue;
            }
            if (mes && (mes.is_user || mes.is_system || mes.extra?.type === system_message_types.NARRATOR)) {
                if (mes.extra?.bias?.trim()?.length > 0) {
                    promptBias = mes.extra.bias;
                }
                break;
            }
        }
    }

    promptBias = messageBias || promptBias || power_user.user_prompt_bias || '';
    const isUserPromptBias = promptBias === power_user.user_prompt_bias;

    // Substitute params for everything
    messageBias = substituteParams(messageBias);
    promptBias = substituteParams(promptBias);

    return { messageBias, promptBias, isUserPromptBias };
}

/**
 * @param {Object} chatItem Message history item.
 * @param {boolean} isInstruct Whether instruct mode is enabled.
 * @param {boolean|number} forceOutputSequence Whether to force the first/last output sequence for instruct mode.
 */
function formatMessageHistoryItem(chatItem, isInstruct, forceOutputSequence) {
    const isNarratorType = chatItem?.extra?.type === system_message_types.NARRATOR;
    const characterName = chatItem?.name ? chatItem.name : name2;
    const itemName = chatItem.is_user ? chatItem.name : characterName;
    const shouldPrependName = !isNarratorType;

    // If this symbol flag is set, completely ignore the message.
    // This can be used to hide messages without affecting the number of messages in the chat.
    if (chatItem.extra?.[IGNORE_SYMBOL]) {
        return '';
    }

    // Don't include a name if it's empty
    let textResult = chatItem?.name && shouldPrependName ? `${itemName}: ${chatItem.mes}\n` : `${chatItem.mes}\n`;

    if (isInstruct) {
        textResult = formatInstructModeChat(itemName, chatItem.mes, chatItem.is_user, isNarratorType, chatItem.force_avatar, name1, name2, forceOutputSequence);
    }

    return textResult;
}

/**
 * Removes all {{macros}} from a string.
 * @param {string} str String to remove macros from.
 * @returns {string} String with macros removed.
 */
export function removeMacros(str) {
    return (str ?? '').replace(/\{\{[\s\S]*?\}\}/gm, '').trim();
}

/**
 * Inserts a user message into the chat history.
 * @param {string} messageText Message text.
 * @param {string} messageBias Message bias.
 * @param {number} [insertAt] Optional index to insert the message at.
 * @param {boolean} [compact] Send as a compact display message.
 * @param {string} [name] Name of the user sending the message. Defaults to name1.
 * @param {string} [avatar] Avatar of the user sending the message. Defaults to user_avatar.
 * @returns {Promise<any>} A promise that resolves to the message when it is inserted.
 */
export async function sendMessageAsUser(messageText, messageBias, insertAt = null, compact = false, name = name1, avatar = user_avatar) {
    messageText = getRegexedString(messageText, regex_placement.USER_INPUT);

    const message = {
        name: name,
        is_user: true,
        is_system: false,
        send_date: getMessageTimeStamp(),
        mes: substituteParams(messageText),
        extra: {
            isSmallSys: compact,
        },
    };

    if (power_user.message_token_count_enabled) {
        message.extra.token_count = await getTokenCountAsync(message.mes, 0);
    }

    // Lock user avatar to a persona (global or active character's dedicated persona).
    if (isKnownActivePersonaAvatar(avatar, { powerUser: power_user, characters, thisChid: this_chid, selectedGroup: selected_group })) {
        message.force_avatar = getThumbnailUrl('persona', avatar);
    }

    if (messageBias) {
        message.extra.bias = messageBias;
        message.mes = removeMacros(message.mes);
    }

    await populateFileAttachment(message);
    statMesProcess(message, 'user', characters, this_chid, '');

    const wasTainted = Boolean(chat_metadata.tainted);
    chat_metadata.tainted = true;

    if (typeof insertAt === 'number' && insertAt >= 0 && insertAt <= chat.length) {
        const isOpenOutdated = watchChatOpens();
        const expectedEpoch = getChatTransitionEpoch();
        const expectedTargetKey = getChatStateTargetKey(resolveChatStateTarget());
        const isStillSameChat = () => !isOpenOutdated()
            && getChatTransitionEpoch() === expectedEpoch
            && !isChatTransitionInProgress()
            && getChatStateTargetKey(resolveChatStateTarget()) === expectedTargetKey;

        chat.splice(insertAt, 0, message);
        const patched = await patchChatMessages([{ op: 'add', path: `/${insertAt}`, value: message }]);
        if (!patched) {
            const saved = await saveChatConditional();
            if (saved === false) {
                const idx = chat.indexOf(message);
                if (idx !== -1) {
                    chat.splice(idx, 1);
                }
                if (isStillSameChat() && !wasTainted) {
                    delete chat_metadata.tainted;
                }
                return;
            }
        }
        if (!isStillSameChat()) {
            return;
        }
        extractMessageById(insertAt);
        await settleMessageDeleted(insertAt);
        await eventSource.emit(event_types.MESSAGE_SENT, insertAt);
        await reloadCurrentChat();
        await eventSource.emit(event_types.USER_MESSAGE_RENDERED, insertAt);
    } else {
        chat.push(message);
        const chat_id = (chat.length - 1);
        extractMessageById(chat_id);
        addOneMessage(message);
        // Persist to BE BEFORE emitting MESSAGE_SENT, so any extension listener
        // calling saveChatConditional in its handler doesn't race us — it'll
        // diff against a snapshot that already matches BE (no ops to send)
        // instead of producing a phantom duplicate via the BE content-dedup
        // path. See commit 6c99b32d0 (HAR analysis) for the race details.
        const appended = chat[chat_id] === message
            ? await appendChatMessages([message], 0, { atIndex: chat_id })
            : false;
        if (!appended) {
            await saveChatConditional();
        }
        await eventSource.emit(event_types.MESSAGE_SENT, chat_id);
        await eventSource.emit(event_types.USER_MESSAGE_RENDERED, chat_id);
    }

    return message;
}

/**
 * Gets the maximum context token limit (the full context window size before subtracting response length).
 * @returns {number} The maximum context token limit for the current API.
 */
export function getMaxContextTokens() {
    if (main_api == 'kobold' || main_api == 'koboldhorde' || main_api == 'textgenerationwebui') {
        return max_context;
    }
    if (main_api == 'novel') {
        let this_max_context = Number(max_context);
        if (nai_settings.model_novel.includes('clio')) {
            // downstream-limit(protocol): NovelAI Clio API enforces an 8192-token context window ceiling
            this_max_context = Math.min(max_context, 8192);
        }
        if (nai_settings.model_novel.includes('kayra')) {
            // downstream-limit(protocol): NovelAI Kayra API enforces an 8192-token context window ceiling
            this_max_context = Math.min(max_context, 8192);

            const subscriptionLimit = getKayraMaxContextTokens();
            if (typeof subscriptionLimit === 'number' && this_max_context > subscriptionLimit) {
                this_max_context = subscriptionLimit;
                console.log(`NovelAI subscription limit reached. Max context size is now ${this_max_context}`);
            }
        }
        if (nai_settings.model_novel.includes('erato')) {
            // downstream-limit(protocol): NovelAI Erato API enforces an 8192-token context window ceiling
            this_max_context = Math.min(max_context, 8192);

            // Added special tokens and whatnot
            this_max_context -= 10;
        }
        return this_max_context;
    }
    if (main_api == 'openai') {
        return oai_settings.openai_max_context;
    }
    return 1487;
}

/**
 * Gets the maximum response token limit (the max generation/reply length).
 * @returns {number} The maximum response token limit for the current API.
 */
export function getMaxResponseTokens() {
    if (main_api == 'kobold' || main_api == 'koboldhorde' || main_api == 'textgenerationwebui' || main_api == 'novel') {
        return amount_gen;
    }
    if (main_api == 'openai') {
        return oai_settings.openai_max_tokens;
    }
    return 0;
}

/**
 * Gets the maximum usable prompt size for the current API.
 * @param {number|null} overrideResponseLength Optional override for the response length.
 * @returns {number} Maximum usable prompt size.
 */
export function getMaxPromptTokens(overrideResponseLength = null) {
    if (typeof overrideResponseLength !== 'number' || overrideResponseLength <= 0 || isNaN(overrideResponseLength)) {
        overrideResponseLength = null;
    }

    return getMaxContextTokens() - (overrideResponseLength || getMaxResponseTokens());
}

function parseTokenCounts(counts, thisPromptBits) {
    /**
     * @param {any[]} numbers
     */
    function getSum(...numbers) {
        return numbers.map(x => Number(x)).filter(x => !Number.isNaN(x)).reduce((acc, val) => acc + val, 0);
    }
    const total = getSum(Object.values(counts));

    thisPromptBits.push({
        oaiStartTokens: (counts?.start + counts?.controlPrompts) || 0,
        oaiPromptTokens: getSum(counts?.prompt, counts?.charDescription, counts?.charPersonality, counts?.scenario) || 0,
        oaiBiasTokens: counts?.bias || 0,
        oaiNudgeTokens: counts?.nudge || 0,
        oaiJailbreakTokens: counts?.jailbreak || 0,
        oaiImpersonateTokens: counts?.impersonate || 0,
        oaiExamplesTokens: (counts?.dialogueExamples + counts?.examples) || 0,
        oaiConversationTokens: (counts?.conversation + counts?.chatHistory) || 0,
        oaiNsfwTokens: counts?.nsfw || 0,
        oaiMainTokens: counts?.main || 0,
        oaiTotalTokens: total,
    });
}

function addChatsPreamble(mesSendString) {
    return main_api === 'novel'
        ? substituteParams(nai_settings.preamble) + '\n' + mesSendString
        : mesSendString;
}

function addChatsSeparator(mesSendString) {
    if (power_user.context.chat_start) {
        return substituteParams(power_user.context.chat_start + '\n') + mesSendString;
    } else {
        return mesSendString;
    }
}

function setInContextMessages(msgInContextCount, type) {
    chatElement.find('.mes').removeClass('lastInContext');

    if (type === 'swipe' || type === 'regenerate' || type === 'continue') {
        msgInContextCount++;
    }

    const lastMessageBlock = chatElement.find('.mes:not([is_system="true"]), .mes.toolCall').eq(-msgInContextCount);
    lastMessageBlock.addClass('lastInContext');

    if (lastMessageBlock.length === 0) {
        const firstMessageId = getFirstDisplayedMessageId();
        chatElement.find(`.mes[mesid="${firstMessageId}"]`).addClass('lastInContext');
    }

    // Update last id to chat. No metadata save on purpose, gets hopefully saved via another call
    const lastMessageId = Math.max(0, chat.length - msgInContextCount);
    chat_metadata.lastInContextMessageId = lastMessageId;
}

/**
 * @typedef {object} AdditionalRequestOptions
 * @property {JsonSchema} [jsonSchema]
 * @property {string} [llmPresetName]
 * @property {object | null} [llmPresetOverride]
 * @property {string} [apiPresetName] Connection profile name; resolved internally to the corresponding connection settings override.
 * @property {object} [apiSettingsOverride]
 */

/**
 * Sends a non-streaming request to the API.
 * @param {string} type Generation type
 * @param {object} data Generation data
 * @param {AdditionalRequestOptions} [options] Additional options for the generation request
 * @param {AbortSignal} [signal] Request abort signal. Defaults to the active foreground controller.
 * @returns {Promise<object>} Response data from the API
 * @throws {Error|object}
 */
export async function sendGenerationRequest(type, data, options = {}, signal = abortController.signal) {
    const requestPayload = { type, data, options, mainApi: main_api, stream: false };
    await eventSource.emit(event_types.GENERATION_BEFORE_API_REQUEST, requestPayload);
    data = requestPayload.data;
    options = requestPayload.options || options;

    if (main_api === 'openai') {
        return await sendOpenAIRequest(type, data.prompt, signal, options);
    }

    if (main_api === 'koboldhorde') {
        return await generateHorde(data.prompt, data, signal, true);
    }

    const requestApi = main_api;
    const shouldTrackLukerGenerationState = shouldUseLukerServerPersistenceForType(type) && supportsLukerServerPersistence(requestApi);
    if (shouldTrackLukerGenerationState) {
        resetLukerGenerationState(requestApi);
    }
    const generationEpoch = generationRecovery.getEpoch();
    const lukerGenerationOptions = shouldTrackLukerGenerationState
        ? buildLukerGenerationRequestOptions(type, requestApi)
        : null;
    const expectedGenerationId = String(lukerGenerationOptions?.job_id || '');
    const requestTimeoutMs = requestApi === 'textgenerationwebui' ? getRequestTimeoutMs() : 0;
    let requestData = lukerGenerationOptions
        ? { ...data, luker_generation: lukerGenerationOptions }
        : data;
    if (requestTimeoutMs > 0) {
        requestData = {
            ...requestData,
            luker_generation: {
                ...(requestData.luker_generation || {}),
                request_timeout_ms: requestTimeoutMs,
            },
        };
    }

    // Non-streaming fallback for text-completion backends (textgenerationwebui /
    // kobold / novel). Openai / koboldhorde branch off above through their own
    // retry-wrapped transports; every other main-chat + auto-continue round
    // funnels through this fetch, so it must respect the same per-profile
    // retry policy (max-request-retries + retry-status-whitelist) as the rest.
    const response = await withProfileRetry(async () => {
        return await fetch(getGenerateUrl(requestApi), {
            method: 'POST',
            headers: getRequestHeaders(),
            cache: 'no-cache',
            body: JSON.stringify(requestData),
            signal,
        });
    }, {
        signal,
        label: `generic-non-stream:${requestApi}`,
        onAttempt: (attempt, _err, _delay, maxRetries) => {
            toastr.info(
                t`Retrying request… (${attempt}/${maxRetries})`,
                t`Request failed`,
                { timeOut: 3000 },
            );
        },
    });

    const disposeGenerationMeta = shouldTrackLukerGenerationState
        ? applyLukerGenerationMetaFromHeaders(requestApi, response, {
            expectedEpoch: generationEpoch,
            expectedGenerationId,
            signal,
        })
        : null;

    try {
        if (!response.ok) {
            throw await response.json();
        }

        return await response.json();
    } finally {
        disposeGenerationMeta?.();
    }
}

/**
 * Sends a streaming request to the API.
 * @param {string} type Generation type
 * @param {object} data Generation data
 * @param {AdditionalRequestOptions} [options] Additional options for the generation request
 * @returns {Promise<any>} Streaming generator
 */
export async function sendStreamingRequest(type, data, options = {}) {
    if (abortController?.signal?.aborted) {
        throw new Error('Generation was aborted.');
    }

    const processor = streamingProcessor;
    const signal = processor?.abortController?.signal;
    const requestPayload = { type, data, options, mainApi: main_api, stream: true };
    await eventSource.emit(event_types.GENERATION_BEFORE_API_REQUEST, requestPayload);
    if (!processor || streamingProcessor !== processor || processor.isStaleEpoch() || signal?.aborted || abortController?.signal?.aborted) {
        throw new DOMException('Generation was aborted.', 'AbortError');
    }
    data = requestPayload.data;
    options = requestPayload.options || options;

    const requestApi = main_api;
    const shouldTrackLukerGenerationState = shouldUseLukerServerPersistenceForType(type) && supportsLukerServerPersistence(requestApi);
    let trackedGenerationId = '';
    if (requestApi !== 'openai') {
        if (shouldTrackLukerGenerationState) {
            resetLukerGenerationState(requestApi);
        }
        const lukerGenerationOptions = shouldTrackLukerGenerationState
            ? buildLukerGenerationRequestOptions(type, requestApi)
            : null;
        if (lukerGenerationOptions) {
            trackedGenerationId = String(lukerGenerationOptions.job_id || '');
            data = { ...data, luker_generation: lukerGenerationOptions };
        }
    }
    const generationEpoch = generationRecovery.getEpoch();
    const onLukerMeta = shouldTrackLukerGenerationState
        ? (meta) => {
            if (main_api !== requestApi || generationEpoch !== generationRecovery.getEpoch()) {
                return;
            }
            const incomingGenerationId = typeof meta?.generationId === 'string' ? meta.generationId : '';
            const currentGenerationId = generationRecovery.getLastGenerationId();
            if (trackedGenerationId && currentGenerationId && currentGenerationId !== trackedGenerationId) {
                return;
            }
            if (incomingGenerationId && trackedGenerationId && incomingGenerationId !== trackedGenerationId) {
                return;
            }
            if (incomingGenerationId && !trackedGenerationId) {
                trackedGenerationId = incomingGenerationId;
            }
            applyLukerGenerationMetaForApi(requestApi, meta);
            if (incomingGenerationId || typeof meta?.persisted === 'boolean') {
                logLukerPersistenceDebug(requestApi, 'stream_meta', {
                    ...(incomingGenerationId ? { generation_id: incomingGenerationId } : {}),
                    ...(typeof meta?.persisted === 'boolean' ? { persisted: meta.persisted } : {}),
                });
            }
        }
        : null;
    const onLukerMetaDisposer = shouldTrackLukerGenerationState
        ? (dispose) => {
            if (main_api !== requestApi || generationEpoch !== generationRecovery.getEpoch()) {
                dispose?.();
                return;
            }
            setLukerResponseMetaDisposer(dispose);
        }
        : null;

    switch (requestApi) {
        case 'openai':
            return await sendOpenAIRequest(type, data.prompt, signal, options);
        case 'textgenerationwebui':
            return await generateTextGenWithStreaming(data, signal, { onLukerMeta, onLukerMetaDisposer });
        case 'novel':
            return await generateNovelWithStreaming(data, signal, { onLukerMeta, onLukerMetaDisposer });
        case 'kobold':
            return await generateKoboldWithStreaming(data, signal, { onLukerMeta, onLukerMetaDisposer });
        default:
            throw new Error('Streaming is enabled, but the current API does not support streaming.');
    }
}

const responseExtractor = createResponseExtractor({
    getOaiSettings: () => oai_settings,
    getTextgenSettings: () => textgen_settings,
    getPowerUser: () => power_user,
    getSelectedGroup: () => selected_group,
    get chat_completion_sources() { return chat_completion_sources; },
    get textgen_types() { return textgen_types; },
    get regex_placement() { return regex_placement; },
    get PromptReasoning() { return PromptReasoning; },
    isDataURL,
    parseNovelAILogprobs,
    parseTextgenLogprobs,
    parseTabbyLogprobs,
    saveLogprobsForActiveMessage,
    removeReasoningFromString,
    substituteParams,
    getStoppingStrings,
    get getRegexedString() { return getRegexedString; },
    collapseNewlines,
    cleanGroupMessage,
    escapeRegex,
    fixMarkdown,
    trimToEndSentence,
});

const {
    extractTitleFromData,
    extractImagesFromData,
    parseAndSaveLogprobs,
    extractMultiSwipes,
} = responseExtractor;

/**
 * Gets the generation endpoint URL for the specified API.
 * @param {string} api API name
 * @returns {string} Generation URL
 * @throws {Error} If the API is unknown
 */
export function getGenerateUrl(api) {
    return responseExtractor.getGenerateUrl(api);
}

/**
 * Extracts the message from the response data.
 * @param {object} data Response data
 * @param {string} [activeApi=null] If it's set, ignores active API
 * @returns {string} Extracted message
 */
export function extractMessageFromData(data, activeApi = null) {
    return responseExtractor.extractMessageFromData(data, activeApi);
}

/**
 * Extracts JSON from the response data.
 * @param {object} data Response data
 * @param {object} [options] Extraction options
 * @param {string} [options.mainApi] Main API to use
 * @param {string} [options.chatCompletionSource] Chat completion source
 * @param {boolean} [options.returnInvalidJson=false] Whether to return the raw JSON string even if it fails to parse
 * @returns {string} Extracted JSON string from the response data
 */
export function extractJsonFromData(data, options = {}) {
    return responseExtractor.extractJsonFromData(data, options);
}

/**
 * Formats a message according to user settings
 * @param {object|string} [options] - Options object (or legacy positional arguments).
 * @returns {string} The formatted message
 */
export function cleanUpMessage() {
    return responseExtractor.cleanUpMessage.apply(this, arguments);
}

/**
 * Adds an image to the message.
 * @param {object} message Message object
 * @param {object} sources Image sources
 * @param {string[]} [sources.imageUrls] Image URLs
 *
 * @returns {Promise<void>}
 */
async function processImageAttachment(message, { imageUrls }) {
    if (!Array.isArray(imageUrls) || imageUrls.length === 0) {
        return;
    }

    const savedImages = [];
    for (const [index, imageUrl] of imageUrls.filter(onlyUnique).entries()) {
        if (!imageUrl) {
            continue;
        }

        let url = imageUrl;
        if (isDataURL(url)) {
            const fileName = `inline_image_${Date.now().toString()}_${index}`;
            const [mime, base64] = /^data:(.*?);base64,(.*)$/.exec(imageUrl).slice(1);
            url = await saveBase64AsFile(base64, message.name, fileName, mime.split('/')[1]);
            if (url) {
                savedImages.push({ mimeType: mime, data: base64, url });
            }
        }
        saveImageToMessage({ image: url, inline: true }, message);
    }

    if (savedImages.length > 0) {
        if (Array.isArray(message?.extra?.native_parts)) {
            message.extra.native_parts = compactNativePartsWithSavedImages(message.extra.native_parts, savedImages);
        }
        const activeSwipeExtra = Number.isInteger(message?.swipe_id)
            ? message?.swipe_info?.[message.swipe_id]?.extra
            : null;
        if (Array.isArray(activeSwipeExtra?.native_parts)) {
            activeSwipeExtra.native_parts = compactNativePartsWithSavedImages(activeSwipeExtra.native_parts, savedImages);
        }
    }
}

/**
 * Saves a resulting message to the chat.
 * @param {SaveReplyParams} params
 * @returns {Promise<SaveReplyResult>} Promise when the message is saved
 *
 * @typedef {object} SaveReplyParams
 * @property {string} type Type of generation
 * @property {string} getMessage Generated message
 * @property {boolean} [fromStreaming] If the message is from streaming
 * @property {string} [title] Message tooltip
 * @property {string[]} [swipes] Extra swipes
 * @property {string} [reasoning] Message reasoning
 * @property {string[]} [imageUrls] Links to images
 * @property {string?} [reasoningSignature] Encrypted signature of the reasoning text
 * @property {object[]?} [reasoningBlocks] Ordered Anthropic reasoning blocks (thinking / redacted_thinking) preserved for multi-turn replay
 * @property {object[]?} [reasoningDetails] Ordered OpenRouter reasoning_details entries (opaque encrypted payloads) preserved for multi-turn replay
 *
 * @typedef {object} SaveReplyResult
 * @property {string} type Type of generation
 * @property {string} getMessage Generated message
 */

// ── Takeover-branch helpers ──────────────────────────────────────────────
// These are owned by the kernel takeover branch in Generate(). They live
// next to saveReply because the commit path delegates persistence to it.

/**
 * Acquire (or reuse) the chat slot that the takeover handle will drive.
 *
 * - For `normal` / `regenerate`: delegate the push to `saveReply` with
 *   `fromStreaming: true` (mirroring how `StreamingProcessor.onStartStreaming`
 *   sets up its placeholder). That gives us swipe/swipe_info init, token
 *   counting, group avatar handling, and incremental persistence for free,
 *   while suppressing the `MESSAGE_RECEIVED` / `CHARACTER_MESSAGE_RENDERED`
 *   emits we don't want yet. (For `regenerate`, Generate() has already
 *   removed the previous assistant message before this point.)
 * - For `swipe` / `continue`: the previous Generate() bookkeeping has
 *   already left the canonical slot at `chat.length - 1`. We return that
 *   index unchanged so the live-redraw mutates the existing slot.
 *
 * @param {string} type Generation type ('normal' | 'regenerate' | 'swipe' | 'continue')
 * @returns {Promise<number>} The id of the placeholder slot in `chat[]`.
 */
async function acquireTakeoverPlaceholder(type) {
    if (type === 'continue' || type === 'swipe') {
        return chat.length - 1;
    }
    // normal / regenerate: have saveReply push an empty placeholder for us.
    await saveReply({ type, getMessage: '', fromStreaming: true });
    return chat.length - 1;
}

/**
 * Roll back the placeholder slot when the takeover handle is discarded or
 * watchdog-aborted.
 *
 * - For `normal` / `regenerate`: splice the placeholder out of `chat[]`,
 *   patch-remove it on the server, and `reloadCurrentChat()` to repaint.
 *   (`regenerate` already lost its prior assistant message in Generate()
 *   pre-emission; the rollback here removes only the takeover placeholder
 *   we pushed, leaving the chat shorter than before the regenerate.)
 * - For `swipe` / `continue`: restore the original `mes` / `reasoning`
 *   on the existing slot and patch-replace those fields. (We don't blow
 *   the slot away because pre-takeover bookkeeping created it.)
 *
 * @param {number} messageId Index of the placeholder slot.
 * @param {string} type Generation type.
 * @param {string} origText Original `mes` value (pre-takeover snapshot).
 * @param {string} origReasoning Original `extra.reasoning` value.
 */
async function rollbackTakeoverPlaceholder(messageId, type, origText, origReasoning) {
    if (type === 'normal' || type === 'regenerate') {
        chat.splice(messageId, 1);
        const patched = await patchChatMessages([{ op: 'remove', path: `/${messageId}` }]);
        if (!patched) await saveChatConditional();
        await settleMessageDeleted(messageId);
        await reloadCurrentChat();
        return;
    }
    // swipe / continue — restore original content on the slot.
    if (chat[messageId]) {
        chat[messageId].mes = origText;
        if (!chat[messageId].extra) chat[messageId].extra = {};
        chat[messageId].extra.reasoning = origReasoning;
    }
    const ops = [{ op: 'replace', path: `/${messageId}/mes`, value: origText }];
    if (chat[messageId]?.extra) {
        ops.push({ op: 'replace', path: `/${messageId}/extra/reasoning`, value: origReasoning });
    }
    const patched = await patchChatMessages(ops);
    if (!patched) await saveChatConditional();
    redrawMessageBubble(messageId);
}

/**
 * Run core client-side assistant message finalization BEFORE persistence:
 *   1. Auto-parse custom reasoning tags (if enabled and not already parsed).
 *   2. Clear transient `extra.luker_pending_client_finalize` marker if present.
 *   3. Extract side-effect variable macros (`extractMessageById`) from the clean body.
 *   4. Sync mutated `mes` / `extra` into `swipes[swipe_id]` / `swipe_info[swipe_id]`.
 *   5. Optionally refresh the rendered DOM bubble.
 *
 * @param {number} messageId
 * @param {object} [options]
 * @param {boolean} [options.useLatestPrefix=false]
 * @param {boolean} [options.redrawDom=false]
 * @param {'block'|'bubble'} [options.redrawMode='block']
 * @param {boolean} [options.forceRedraw=false]
 * @returns {{ mutated: boolean, reasoningParsed: boolean }}
 */
function finalizeAssistantMessageCore(messageId, {
    useLatestPrefix = false,
    redrawDom = false,
    redrawMode = 'block',
    forceRedraw = false,
} = {}) {
    const message = chat[messageId];
    if (!message) {
        return { mutated: false, reasoningParsed: false };
    }

    const mesBefore = message.mes;
    const reasoningParsed = autoParseReasoningForMessage(messageId, {
        useLatestPrefix,
        persist: false,
        updateDom: false,
    });

    let pendingFlagCleared = false;
    if (message.extra && Object.hasOwn(message.extra, 'luker_pending_client_finalize')) {
        delete message.extra.luker_pending_client_finalize;
        pendingFlagCleared = true;
    }

    extractMessageById(messageId);
    const mesChanged = message.mes !== mesBefore;

    if (reasoningParsed || pendingFlagCleared || mesChanged) {
        syncMesToSwipe(messageId);
    }

    const mutated = reasoningParsed || pendingFlagCleared || mesChanged;
    if (redrawDom && (forceRedraw || reasoningParsed || mesChanged)) {
        if (redrawMode === 'bubble') {
            redrawMessageBubble(messageId);
        } else {
            updateMessageBlock(messageId, message);
        }
    }

    return { mutated, reasoningParsed };
}

/**
 * Re-render the message bubble for `messageId` from the current `chat[i]`
 * state. Used by both the live-update onUpdate path and the rollback path.
 *
 * @param {number} messageId
 */
function redrawMessageBubble(messageId) {
    const msg = chat[messageId];
    if (!msg) return;
    const messageElement = $(`#chat .mes[mesid="${messageId}"]`);
    if (!messageElement.length) return;
    const block = messageElement.find('.mes_text').get(0);
    if (block instanceof HTMLElement) {
        const formattedHtml = messageFormatting(
            String(msg.mes ?? ''),
            msg.name ?? '',
            msg.is_system,
            msg.is_user,
            Number(messageId),
            {},
            false,
        );
        morphMessageHtml(block, formattedHtml);
    }
    // Resync timer + token counter from the current slot. Takeover commit
    // mutates these fields after the placeholder DOM was rendered with
    // empty data, and nothing else touches these two nodes on that path
    // — streaming owns them via StreamingProcessor's cached refs, and
    // non-streaming saveReply renders them once with final data.
    const tokenCount = msg.extra?.token_count;
    const { timerValue, timerTitle } = formatGenerationTimer(
        msg.gen_started,
        msg.gen_finished,
        tokenCount,
        msg.extra?.reasoning_duration,
        msg.extra?.time_to_first_token,
    );
    const tokenEl = messageElement.find('.tokenCounterDisplay');
    if (tokenCount) {
        tokenEl.text(`${tokenCount}t`);
    } else {
        tokenEl.empty();
    }
    const timerEl = messageElement.find('.mes_timer');
    if (timerValue) {
        timerEl.attr('title', timerTitle).text(timerValue);
    } else {
        timerEl.empty().removeAttr('title');
    }
    try {
        const mesEl = messageElement.get(0);
        if (mesEl && typeof updateReasoningUI === 'function') updateReasoningUI(mesEl);
    } catch { /* tolerate missing DOM in edge transitions */ }
}

/**
 * Apply the same post-generation text pipeline that `onSuccess` runs for
 * non-streaming responses (regex, stopping strings, cleanup, trim). The
 * takeover handle hands us a "raw" final string from the plugin; this
 * normalises it before it lands in `chat[]`.
 *
 * @param {string} text Raw takeover output.
 * @param {boolean} isImpersonate Whether the parent generate is an impersonation.
 * @param {boolean} isContinue Whether the parent generate is a continuation.
 * @returns {string} Cleaned text ready for persistence.
 */
function applyPostGenerationText(text, isImpersonate, isContinue) {
    let out = String(text ?? '');
    out = cleanUpMessage({
        getMessage: out,
        isImpersonate,
        isContinue,
        displayIncompleteSentences: false,
    });
    if (power_user.trim_spaces) {
        out = out.trim();
    }
    return out;
}

function applyAssistantTurnMetadata(extra, {
    reasoning = '',
    reasoningSignature = null,
    reasoningBlocks = null,
    reasoningDetails = null,
    nativeParts = null,
    nativeContentBlocks = null,
    responsesOutputItems = null,
    citations = null,
    finishReason = null,
}, {
    appendReasoning = false,
    resetReasoningDuration = false,
    preservePauseTurn = false,
    mergeExistingCitations = false,
    clearNativeReplay = false,
} = {}) {
    extra.api = getGeneratingApi();
    extra.model = getGeneratingModel();
    if (appendReasoning) {
        extra.reasoning = String(extra.reasoning || '') + reasoning;
    } else if (preservePauseTurn) {
        if (reasoning) {
            extra.reasoning = extra.reasoning ? `${extra.reasoning}\n${reasoning}` : reasoning;
        }
    } else {
        extra.reasoning = reasoning;
    }
    if (resetReasoningDuration) {
        extra.reasoning_duration = null;
    }
    if (reasoningSignature) {
        extra.reasoning_signature = reasoningSignature;
    } else if (!preservePauseTurn) {
        extra.reasoning_signature = reasoningSignature;
    }

    if (Array.isArray(reasoningBlocks) && reasoningBlocks.length > 0) {
        extra.reasoning_blocks = preservePauseTurn && Array.isArray(extra.reasoning_blocks)
            ? [...extra.reasoning_blocks, ...reasoningBlocks]
            : reasoningBlocks;
    } else if (!preservePauseTurn) {
        delete extra.reasoning_blocks;
    }

    if (Array.isArray(reasoningDetails) && reasoningDetails.length > 0) {
        extra.reasoning_details = preservePauseTurn && Array.isArray(extra.reasoning_details)
            ? [...extra.reasoning_details, ...reasoningDetails]
            : reasoningDetails;
    } else if (!preservePauseTurn) {
        delete extra.reasoning_details;
    }

    if (clearNativeReplay) {
        delete extra.native_parts;
        delete extra.native_content_blocks;
        delete extra.responses_output_items;
    } else {
        if (Array.isArray(nativeParts) && nativeParts.length > 0) {
            extra.native_parts = preservePauseTurn && Array.isArray(extra.native_parts)
                ? [...extra.native_parts, ...nativeParts]
                : nativeParts;
        } else if (!preservePauseTurn) {
            delete extra.native_parts;
        }

        if (Array.isArray(nativeContentBlocks) && nativeContentBlocks.length > 0) {
            extra.native_content_blocks = preservePauseTurn && Array.isArray(extra.native_content_blocks)
                ? [...extra.native_content_blocks, ...nativeContentBlocks]
                : nativeContentBlocks;
        } else if (!preservePauseTurn) {
            delete extra.native_content_blocks;
        }

        if (Array.isArray(responsesOutputItems) && responsesOutputItems.length > 0) {
            extra.responses_output_items = preservePauseTurn && Array.isArray(extra.responses_output_items)
                ? [...extra.responses_output_items, ...responsesOutputItems]
                : responsesOutputItems;
        } else if (!preservePauseTurn) {
            delete extra.responses_output_items;
        }
    }

    if (mergeExistingCitations) {
        const merged = mergeCitations(extra.citations, citations);
        if (merged) {
            extra.citations = merged;
        }
    } else if (Array.isArray(citations) && citations.length > 0) {
        extra.citations = citations;
    } else if (!preservePauseTurn) {
        delete extra.citations;
    }

    if (finishReason) {
        extra.finish_reason = String(finishReason);
    } else if (!preservePauseTurn) {
        delete extra.finish_reason;
    }
}

export async function saveReply({ type, getMessage, fromStreaming = false, title = '', swipes = [], reasoning = '', imageUrls = [], reasoningSignature = null, reasoningBlocks = null, reasoningDetails = null, nativeParts = null, nativeContentBlocks = null, responsesOutputItems = null, citations = null, suppressEmit = false, finishReason = null }) {
    // Backward compatibility
    if (arguments.length > 1 && typeof arguments[0] !== 'object') {
        console.trace('saveReply called with positional arguments. Please use an object instead.');
        [type, getMessage, fromStreaming, title, swipes, reasoning, imageUrls, reasoningSignature, reasoningBlocks, reasoningDetails] = arguments;
    }

    // suppressEmit: auto-continue-on-truncated intermediate rounds still need
    // saveReply's chat[i] mutation, DOM update, and stat bookkeeping, but the
    // MESSAGE_RECEIVED / CHARACTER_MESSAGE_RENDERED emits belong to the
    // chain-final round only. Combines with fromStreaming for the same net
    // effect the streaming path already relies on.
    const shouldEmit = !fromStreaming && !suppressEmit;
    const saveEpoch = getChatTransitionEpoch();
    const isStaleEpoch = () => getChatTransitionEpoch() !== saveEpoch;

    const lastMessage = chat[chat.length - 1];
    const prevFinishReason = lastMessage?.extra?.finish_reason ?? null;
    const isPauseTurnContinue = prevFinishReason === 'pause_turn';

    if (type != 'append' && type != 'continue' && type != 'appendFinal' && chat.length && (lastMessage.swipe_id === undefined ||
        lastMessage.is_user)) {
        type = 'normal';
    }

    if (chat.length && (!lastMessage.extra || typeof lastMessage.extra !== 'object')) {
        lastMessage.extra = {};
    }

    // Coerce null/undefined to empty string
    if (chat.length && !lastMessage.extra.reasoning) {
        lastMessage.extra.reasoning = '';
    }

    if (!reasoning) {
        reasoning = '';
    }

    const turnMetadata = {
        reasoning,
        reasoningSignature,
        reasoningBlocks,
        reasoningDetails,
        nativeParts,
        nativeContentBlocks,
        responsesOutputItems,
        citations,
        finishReason,
    };

    let oldMessage = '';
    const generationFinished = new Date();
    if (type === 'swipe') {
        oldMessage = lastMessage.mes;
        if (lastMessage.swipe_id >= lastMessage.swipes.length - 1) {
            lastMessage.title = title;
            lastMessage.mes = getMessage;
            lastMessage.gen_started = generation_started;
            lastMessage.gen_finished = generationFinished;
            lastMessage.send_date = getMessageTimeStamp();
            applyAssistantTurnMetadata(lastMessage.extra, turnMetadata, {
                resetReasoningDuration: true,
            });
            await processImageAttachment(lastMessage, { imageUrls });
            if (power_user.message_token_count_enabled) {
                const tokenCountText = (reasoning || '') + lastMessage.mes;
                lastMessage.extra.token_count = await resolveAssistantTokenCount(tokenCountText);
            }
            const chat_id = (chat.length - 1);
            finalizeAssistantMessageCore(chat_id, {
                useLatestPrefix: shouldEmit,
                redrawDom: false,
            });
            if (shouldEmit) {
                await eventSource.emit(event_types.MESSAGE_RECEIVED, chat_id, type);
                if (isStaleEpoch()) {
                    return { type, getMessage };
                }
            }
            addOneMessage(chat[chat_id], { type: 'swipe' });
            shouldEmit && await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, chat_id, type);
        } else {
            lastMessage.mes = getMessage;
        }
    } else if (type === 'append' || type === 'continue') {
        console.debug('Trying to append.');
        oldMessage = lastMessage.mes;
        lastMessage.title = title;
        lastMessage.mes += getMessage;
        lastMessage.gen_started = generation_started;
        lastMessage.gen_finished = generationFinished;
        lastMessage.send_date = getMessageTimeStamp();
        applyAssistantTurnMetadata(lastMessage.extra, turnMetadata, {
            resetReasoningDuration: !isPauseTurnContinue,
            preservePauseTurn: isPauseTurnContinue,
            mergeExistingCitations: true,
            clearNativeReplay: !isPauseTurnContinue,
        });
        await processImageAttachment(lastMessage, { imageUrls });
        if (power_user.message_token_count_enabled) {
            const tokenCountText = (lastMessage.extra.reasoning || '') + lastMessage.mes;
            lastMessage.extra.token_count = await resolveAssistantTokenCount(tokenCountText);
        }
        const chat_id = (chat.length - 1);
        finalizeAssistantMessageCore(chat_id, {
            useLatestPrefix: shouldEmit,
            redrawDom: false,
        });
        if (shouldEmit) {
            await eventSource.emit(event_types.MESSAGE_RECEIVED, chat_id, type);
            if (isStaleEpoch()) {
                return { type, getMessage };
            }
        }
        addOneMessage(chat[chat_id], { type: 'swipe' });
        shouldEmit && await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, chat_id, type);
    } else if (type === 'appendFinal') {
        oldMessage = lastMessage.mes;
        console.debug('Trying to appendFinal.');
        lastMessage.title = title;
        lastMessage.mes = getMessage;
        lastMessage.gen_started = generation_started;
        lastMessage.gen_finished = generationFinished;
        lastMessage.send_date = getMessageTimeStamp();
        applyAssistantTurnMetadata(lastMessage.extra, turnMetadata, {
            appendReasoning: true,
            preservePauseTurn: isPauseTurnContinue,
            clearNativeReplay: !isPauseTurnContinue,
            mergeExistingCitations: true,
        });
        await processImageAttachment(lastMessage, { imageUrls });
        // We don't know if the reasoning duration extended, so we don't update it here on purpose.
        if (power_user.message_token_count_enabled) {
            const tokenCountText = (lastMessage.extra.reasoning || '') + lastMessage.mes;
            lastMessage.extra.token_count = await resolveAssistantTokenCount(tokenCountText);
        }
        const chat_id = (chat.length - 1);
        finalizeAssistantMessageCore(chat_id, {
            useLatestPrefix: shouldEmit,
            redrawDom: false,
        });
        if (shouldEmit) {
            await eventSource.emit(event_types.MESSAGE_RECEIVED, chat_id, type);
            if (isStaleEpoch()) {
                return { type, getMessage };
            }
        }
        addOneMessage(chat[chat_id], { type: 'swipe' });
        shouldEmit && await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, chat_id, type);
    } else {
        console.debug('entering chat update routine for non-swipe post');
        const newMessage = {};
        chat.push(newMessage);
        newMessage.extra = {};
        newMessage.name = name2;
        newMessage.is_user = false;
        newMessage.send_date = getMessageTimeStamp();
        applyAssistantTurnMetadata(newMessage.extra, turnMetadata, {
            resetReasoningDuration: true,
        });
        if (power_user.trim_spaces) {
            getMessage = getMessage.trim();
        }
        newMessage.mes = getMessage;
        newMessage.title = title;
        newMessage.gen_started = generation_started;
        newMessage.gen_finished = generationFinished;

        if (power_user.message_token_count_enabled) {
            const tokenCountText = (reasoning || '') + newMessage.mes;
            newMessage.extra.token_count = await resolveAssistantTokenCount(tokenCountText);
        }

        if (selected_group) {
            console.debug('entering chat update for groups');
            let avatarImg = 'img/ai4.png';
            if (characters[this_chid].avatar != 'none') {
                avatarImg = getThumbnailUrl('avatar', characters[this_chid].avatar);
            }
            newMessage.force_avatar = avatarImg;
            newMessage.original_avatar = characters[this_chid].avatar;
            newMessage.extra.gen_id = group_generation_id;
        }

        await processImageAttachment(newMessage, { imageUrls });
        const chat_id = (chat.length - 1);

        finalizeAssistantMessageCore(chat_id, {
            useLatestPrefix: shouldEmit,
            redrawDom: false,
        });
        if (shouldEmit) {
            await eventSource.emit(event_types.MESSAGE_RECEIVED, chat_id, type);
            if (isStaleEpoch()) {
                return { type, getMessage };
            }
        }
        addOneMessage(chat[chat_id]);
        shouldEmit && await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, chat_id, type);
    }

    const item = chat[chat.length - 1];
    if (finishReason && item && !item.is_user) {
        item.extra = item.extra || {};
        item.extra.finish_reason = String(finishReason);
    }
    if (item.swipe_info === undefined) {
        item.swipe_info = [];
    }
    if (item.swipe_id !== undefined) {
        const swipeId = item.swipe_id;
        item.swipes[swipeId] = item.mes;
        item.swipe_info[swipeId] = {
            send_date: item.send_date,
            gen_started: item.gen_started,
            gen_finished: item.gen_finished,
            extra: structuredClone(item.extra),
        };
    } else {
        item.swipe_id = 0;
        item.swipes = [];
        item.swipes[0] = item.mes;
        item.swipe_info[0] = {
            send_date: item.send_date,
            gen_started: item.gen_started,
            gen_finished: item.gen_finished,
            extra: structuredClone(item.extra),
        };
    }

    if (Array.isArray(swipes) && swipes.length > 0) {
        const swipeInfoExtra = structuredClone(item.extra ?? {});
        clearPerSwipeExtraFields(swipeInfoExtra);
        delete swipeInfoExtra.swipe_tool_calls;
        /** @type {SwipeInfo} */
        const swipeInfo = {
            send_date: item.send_date,
            extra: swipeInfoExtra,
        };
        if (item.gen_started !== undefined) {
            swipeInfo.gen_started = item.gen_started;
        }
        if (item.gen_finished !== undefined) {
            swipeInfo.gen_finished = item.gen_finished;
        }
        const swipeInfoArray = Array(swipes.length).fill().map(() => structuredClone(swipeInfo));
        parseReasoningInSwipes(swipes, swipeInfoArray, item.extra?.reasoning_duration);
        item.swipes.push(...swipes);
        item.swipe_info.push(...swipeInfoArray);
    }

    statMesProcess(item, type, characters, this_chid, oldMessage);
    return { type, getMessage };
}

/**
 * Saves the image to the message object.
 * @param {ParsedImage} img Image object
 * @param {ChatMessage} mes Chat message object
 * @typedef {{ image?: string, title?: string, inline?: boolean }} ParsedImage
 */
function saveImageToMessage(img, mes) {
    if (mes && img.image) {
        if (!mes.extra || typeof mes.extra !== 'object') {
            mes.extra = {};
        }
        if (!Array.isArray(mes.extra.media)) {
            mes.extra.media = [];
        }
        mes.extra.media.push({ url: img.image, type: MEDIA_TYPE.IMAGE, title: img.title, source: MEDIA_SOURCE.API });
        mes.extra.inline_image = img.inline;
    }
}

export function getGeneratingApi() {
    switch (main_api) {
        case 'openai':
            return oai_settings.chat_completion_source || 'openai';
        case 'textgenerationwebui':
            return textgen_settings.type === textgen_types.OOBA ? 'textgenerationwebui' : textgen_settings.type;
        default:
            return main_api;
    }
}

export function getGeneratingModel(mes) {
    let model = '';
    switch (main_api) {
        case 'kobold':
            model = online_status;
            break;
        case 'novel':
            model = nai_settings.model_novel;
            break;
        case 'openai':
            model = getChatCompletionModel();
            break;
        case 'textgenerationwebui':
            model = online_status;
            break;
        case 'koboldhorde':
            model = kobold_horde_model;
            break;
    }
    return model;
}

/**
 * A function mainly used to switch 'generating' state - setting it to false and activating the buttons again
 */
export function activateSendButtons() {
    setIsSendPress(false);
    hideStopButton();
    showSwipeButtons();
    delete document.body.dataset.generating;
}

/**
 * A function mainly used to switch 'generating' state - setting it to true and deactivating the buttons
 */
export function deactivateSendButtons() {
    showStopButton();
    hideSwipeButtons();
    document.body.dataset.generating = 'true';
}

export function resetChatState() {
    // replaces deleted charcter name with system user since it will be displayed next.
    setName2((this_chid === undefined && neutralCharacterName) ? neutralCharacterName : systemUserName);
    //unsets expected chid before reloading (related to getCharacters/printCharacters from using old arrays)
    setCharacterId(undefined);
    // sets up system user to tell user about having deleted a character
    chat.splice(0, chat.length, ...SAFETY_CHAT);
    // resets chat metadata
    beginChatTransition();
    setChatMetadata({});
    // resets the characters array, forcing getcharacters to reset
    characters.length = 0;
}

/**
 *
 * @param {'characters' | 'character_edit' | 'create' | 'group_edit' | 'group_create'} value
 */
export function setMenuType(value) {
    setMenuTypeValue(value);
    // Allow custom CSS to see which menu type is active
    document.getElementById('right-nav-panel').dataset.menuType = menu_type;
}

export function setExternalAbortController(controller) {
    setAbortController(controller);
}

/**
 * Sets a character array index.
 * @param {number|string|undefined} value
 */
export function setCharacterId(value) {
    switch (typeof value) {
        case 'bigint':
        case 'number':
            setThisChid(String(value));
            break;
        case 'string':
            setThisChid(!isNaN(parseInt(value)) ? value : undefined);
            break;
        case 'object':
            setThisChid(characters.indexOf(value) !== -1 ? String(characters.indexOf(value)) : undefined);
            break;
        case 'undefined':
            setThisChid(undefined);
            break;
        default:
            console.error('Invalid character ID type:', value);
            break;
    }
}

export function setCharacterName(value) {
    setName2(value);
}

/**
 * Sets the API connection status of the application
 * @param {string|'no_connection'} value Connection status value
 */
export function setOnlineStatus(value) {
    if (isCustomConnectionTransition()) return;
    const previousStatus = online_status;
    setOnlineStatusValue(value);
    displayOnlineStatus();
    if (previousStatus !== online_status) {
        eventSource.emitAndWait(event_types.ONLINE_STATUS_CHANGED, online_status);
    }
}

export function setEditedMessageId(value) {
    setThisEditMesId(value);
}

export function setSendButtonState(value) {
    setIsSendPress(value);
}

/**
 * Renames the character that was just overwritten by the Replace / Update
 * flow. The incoming card already carries its new display name, so the
 * name-equality guard used by the manual rename action must be bypassed.
 *
 * @param {string} oldAvatar Avatar key before the replacement.
 * @param {string} newValue Display name carried by the incoming card.
 * @param {string} previousDisplayName Display name before the replacement.
 * @returns {Promise<string|null>} New avatar file name, or null when the rename failed.
 */
async function renameReplacedCharacter(oldAvatar, newValue, previousDisplayName) {
    const characterId = characters.findIndex(character => String(character?.avatar || '') === String(oldAvatar || ''));
    if (characterId === -1) {
        console.warn('Could not find the replaced character to rename', oldAvatar);
        return null;
    }

    try {
        return await performCharacterRename(characterId, newValue, {
            silent: true,
            renameChats: true,
            previousDisplayName,
            renameChatFiles: true,
            deferSelection: true,
        });
    } catch (error) {
        console.error('Renaming replaced character error:', error);
        toastr.error(String(error?.message || error || ''), t`Rename Character`);
        return null;
    }
}

const debouncedChatSaver = createTargetBoundDebouncedSave({
    delayMs: DEFAULT_SAVE_EDIT_TIMEOUT,
    getTargetKey: () => getChatStateTargetKey(resolveChatStateTarget()),
    watchChatOpens: () => watchChatOpens(),
    isChatTransitionInProgress: () => isChatTransitionInProgress(),
    isWriteSuspended: () => chatLoadFailed || areChatSavesPaused,
    getTimerHandle: () => chatSaveTimeout,
    setTimerHandle: (handle) => setChatSaveTimeout(handle),
    onAbort: (reason) => {
        if (reason === 'no_active_target') {
            console.debug('Chat save debounce skipped (no active target).');
            return;
        }
        console.warn(`Chat save timeout triggered, but aborted (${reason}).`);
    },
    onFire: async () => {
        console.debug('Chat save timeout triggered');
        await saveChatConditional();
        console.debug('Chat saved');
    },
});

export function saveChatDebounced() {
    debouncedChatSaver.schedule();
}

const chatStateClient = createChatStateClient({
    chatIntegrityStore,
    getSelectedGroup: () => selected_group,
    getGroups: () => groups,
    getCharacterName,
    getPresetManager,
    getRequestHeaders,
    loadGroupChat,
    ensureMessageMediaIsArray,
    saveMetadataDebounced,
    pushFloorVarOp,
    saveChatConditional,
    eventSource,
    event_types,
    toastr,
    t,
});

const {
    invalidateAllPresetStateRequestCache,
    rememberChatMetadataSnapshot,
    rememberChatMessageSnapshot,
    applyServerChatSnapshot,
    applyOrRefreshConflictSnapshot,
} = chatStateClient;

const chatPersistenceController = createChatPersistenceController({
    chatIntegrityStore,
    getSelectedGroup: () => selected_group,
    getGroups: () => groups,
    getCurrentChatId,
    getCharacterName,
    getRequestHeaders,
    cancelDebouncedChatSave,
    isChatTransitionInProgress,
    isChatLoadFailed: () => chatLoadFailed,
    isChatSavesPaused: () => areChatSavesPaused,
    resolveChatStateTarget,
    rememberChatMessageSnapshot,
    rememberChatMetadataSnapshot,
    getChatMessageSnapshot,
    refreshSnapshotIntegrityFromActiveLive,
    refreshChatWriteSnapshotsFromServer,
    applyIntegrityFromWritePayloadToTarget,
    invalidateChatWriteSnapshot,
    resolveChatWriteConflictForTarget,
    consumePendingForceOverwrite,
    applyOrRefreshConflictSnapshot,
    applyServerChatSnapshot,
    runSerializedChatWrite,
    saveGroupChat,
    saveTokenCacheDebounced,
    saveItemizedPromptsDebounced,
    compressRequest,
    waitUntilCondition,
    isEqual: lodash.isEqual,
    toastr,
    t,
});

const {
    buildActiveChatSaveContext,
    saveCapturedChatContext,
} = chatPersistenceController;

export {
    cloneAsJsonWire,
    listPresetDocuments,
    readPresetDocument,
    buildObjectPatchOperations,
    buildObjectPatchOperationsAsync,
    buildChatMessagePatchOperations,
    buildChatMetadataPatchOperations,
    buildChatMetadataPatchOperationsAsync,
};

/**
 * Builds chat-state target payload for state/get|patch|delete endpoints.
 * @param {object|null} [target] Explicit target override.
 * @returns {object|null} Request target payload or null when no active chat target is available.
 */
export function resolveChatStateTarget(target = null) {
    return chatStateClient.resolveChatStateTarget(target);
}

export function seedChatMetadataSnapshot(target = null, metadata = chat_metadata) {
    chatStateClient.seedChatMetadataSnapshot(target, metadata);
}

export function getChatMetadataSnapshot(target = null) {
    return chatStateClient.getChatMetadataSnapshot(target);
}

export function seedChatMessageSnapshot(target = null, messages = chat, options = undefined) {
    chatStateClient.seedChatMessageSnapshot(target, messages, options);
}

export function getChatMessageSnapshot(target = null) {
    return chatStateClient.getChatMessageSnapshot(target);
}

export function markTargetForForceOverwriteOnNextSave(target, reason) {
    chatStateClient.markTargetForForceOverwriteOnNextSave(target, reason);
}

export function consumePendingForceOverwrite(target) {
    return chatStateClient.consumePendingForceOverwrite(target);
}

export function runSerializedChatWrite(task) {
    return chatStateClient.runSerializedChatWrite(task);
}

export function applyIntegrityFromWritePayloadToTarget(payload, target = null, metadata = null) {
    chatStateClient.applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
}

export function refreshSnapshotIntegrityFromActiveLive(target, metadata) {
    chatStateClient.refreshSnapshotIntegrityFromActiveLive(target, metadata);
}

export async function refreshChatWriteSnapshotsFromServer(target = resolveChatStateTarget()) {
    return chatStateClient.refreshChatWriteSnapshotsFromServer(target);
}

/**
 * Builds lightweight mutation metadata for a chat message index.
 * @param {number} messageId Message index in current chat array.
 * @param {object[]} [messages=chat] Source messages.
 * @returns {{messageId:number, playableSeq:number|null, assistantSeq:number|null, isUser:boolean, isAssistant:boolean, isSystem:boolean}|null}
 */
export function getChatMessageMutationMeta(messageId, messages = chat) {
    return getChatMessageMutationMetaPure(messageId, messages);
}

export async function setVariable(name, value, options = {}) {
    return chatStateClient.setVariable(name, value, options);
}

export async function getChatStateBatch(namespaces, options = {}) {
    return chatStateClient.getChatStateBatch(namespaces, options);
}

export async function getChatState(namespace, options = {}) {
    return chatStateClient.getChatState(namespace, options);
}

export async function patchChatState(namespace, operations, options = {}) {
    return chatStateClient.patchChatState(namespace, operations, options);
}

export async function updateChatState(namespace, updater, options = {}) {
    return chatStateClient.updateChatState(namespace, updater, options);
}

export async function deleteChatState(namespace, options = {}) {
    return chatStateClient.deleteChatState(namespace, options);
}

export async function invalidateChatStateCache(options = {}) {
    return chatStateClient.invalidateChatStateCache(options);
}

export async function invalidatePresetStateCache(options = {}) {
    return chatStateClient.invalidatePresetStateCache(options);
}

export async function getPresetStateBatch(namespaces, options = {}) {
    return chatStateClient.getPresetStateBatch(namespaces, options);
}

export async function getPresetState(namespace, options = {}) {
    return chatStateClient.getPresetState(namespace, options);
}

export async function patchPresetState(namespace, operations, options = {}) {
    return chatStateClient.patchPresetState(namespace, operations, options);
}

export async function updatePresetState(namespace, updater, options = {}) {
    return chatStateClient.updatePresetState(namespace, updater, options);
}

export async function deletePresetState(namespace, options = {}) {
    return chatStateClient.deletePresetState(namespace, options);
}

export async function deleteAllPresetState(target = null) {
    return chatStateClient.deleteAllPresetState(target);
}

export async function renamePresetStateTarget(sourceTarget = null, targetTarget = null) {
    return chatStateClient.renamePresetStateTarget(sourceTarget, targetTarget);
}

export function invalidateChatWriteSnapshot(target = resolveChatStateTarget()) {
    chatStateClient.invalidateChatWriteSnapshot(target);
}

export async function resolveChatWriteConflictForTarget(response, target = null, metadata = null, retryCount = 0, requestContext = null) {
    return chatStateClient.resolveChatWriteConflictForTarget(response, target, metadata, retryCount, requestContext);
}

/**
 * Appends new chat messages to server-side chat storage.
 * Falls back to legacy full-save callers when this returns false.
 * @param {ChatMessage[]} messages Messages to append.
 * @returns {Promise<boolean>} True on successful append.
 */
export async function appendChatMessages(messages, retryCount = 0, options = {}) {
    return await chatPersistenceController.appendChatMessages(messages, retryCount, options);
}

/**
 * Applies incremental patch operations to chat messages on server-side chat storage.
 * Falls back to legacy full-save callers when this returns false.
 * @param {object[]|object} operations Patch operations (single op or op array).
 * @returns {Promise<boolean>} True on successful patch.
 */
export async function patchChatMessages(operations, retryCount = 0, options = {}) {
    return await chatPersistenceController.patchChatMessages(operations, retryCount, options);
}

export function shouldBlockChatSwitchWhileSaving() {
    return chatPersistenceController.shouldBlockChatSwitchWhileSaving();
}

export async function trackChatSaving(task, options = {}) {
    return await chatPersistenceController.trackChatSaving(task, options);
}

export async function waitForChatSwitchAvailability({ requireCompletedSave = false } = {}) {
    return await chatPersistenceController.waitForChatSwitchAvailability({ requireCompletedSave });
}

/**
 * Updates only chat metadata on server-side chat storage.
 * Falls back to legacy full-save callers when this returns false.
 * @param {object} [withMetadata] Optional metadata patch to merge before save.
 * @returns {Promise<boolean>} True on successful metadata save.
 */
export async function saveChatMetadata(withMetadata = undefined, retryCount = 0) {
    return await chatPersistenceController.saveChatMetadata(withMetadata, retryCount);
}

/**
 * Saves the chat to the server.
 * @param {object} [options] - Additional options.
 * @param {string} [options.chatName] The name of the chat file to save to
 * @param {object} [options.withMetadata] Additional metadata to save with the chat
 * @param {number} [options.mesId] The message ID to save the chat up to
 * @param {boolean} [options.force] Force the saving despite the integrity check result
 * @param {ChatMessage[]} [options.chatData] Chat snapshot to save instead of the current in-memory chat
 *
 * @returns {Promise<boolean>}
 */
export async function saveChat() {
    if (chatLoadFailed) {
        return false;
    }
    if (areChatSavesPaused) {
        console.warn('saveChat skipped: another character is selected for a moment');
        return false;
    }
    return await chatPersistenceController.saveChat(...arguments);
}

const thumbnailCacheBusters = new Map();

export function bumpThumbnailVersion(type, file) {
    if (!type || !file) return '';
    const key = `${type}:${file}`;
    const prev = thumbnailCacheBusters.get(key) ?? 0;
    const now = Date.now();
    const version = now > prev ? now : prev + 1;
    thumbnailCacheBusters.set(key, version);
    return getThumbnailUrl(type, file);
}

export function getThumbnailUrl(type, file, t = false) {
    const base = `/thumbnail?type=${type}&file=${encodeURIComponent(file)}`;
    if (t) {
        return `${base}&t=${Date.now()}`;
    }
    const version = thumbnailCacheBusters.get(`${type}:${file}`);
    return version ? `${base}&t=${version}` : base;
}

function hasActiveMessageEdit() {
    return (typeof this_edit_mes_id === 'number' || (typeof this_edit_mes_id === 'string' && this_edit_mes_id.trim() !== ''))
        && Number.isFinite(Number(this_edit_mes_id))
        && Number(this_edit_mes_id) >= 0;
}

const chatTransitionCoordinator = createChatTransitionCoordinator({
    isGenerating: () => isGenerationInFlight() || Boolean(streamingProcessor),
    hasActiveMessageEdit,
    getStreamingProcessor: () => streamingProcessor,
    clearStreamingProcessorIfSame: (proc) => {
        if (streamingProcessor === proc) {
            setStreamingProcessor(null);
        }
    },
    stopGeneration: (...args) => stopGeneration(...args),
    confirmPopup: (...args) => Popup.show.confirm(...args),
    escapeHtml: (...args) => escapeHtml(...args),
    t: (...args) => t(...args),
    translate: (...args) => translate(...args),
    negativePopupResult: 0,
    watchChatOpens: () => watchChatOpens(),
    setChatLoading: (value) => setChatLoading(value),
});

export function getChatTransitionEpoch() {
    return chatTransitionCoordinator.getChatTransitionEpoch();
}

export function bumpChatTransitionEpoch() {
    return chatTransitionCoordinator.bumpChatTransitionEpoch();
}

/**
 * Prompts for confirmation before switching chats when active chat-scoped work,
 * generation, or an unsaved message edit is in progress.
 *
 * @param {object} [options]
 * @param {boolean} [options.skipConfirmation=false] Skip modal dialog while still cancelling/fencing active work
 * @returns {Promise<boolean>} True if safe to proceed, false if cancelled
 */
export function confirmChatSwitchGuard({ skipConfirmation = false } = {}) {
    return chatTransitionCoordinator.confirmChatSwitchGuard({ skipConfirmation });
}

/**
 * Marks a deliberate chat transition (delete / switch / new / close) whose
 * chat_metadata window has no integrity until getChat completes. The write
 * guards drop late writes silently while this is set instead of reporting
 * them as load failures. Cleared by getChat.
 */
function beginChatTransition() {
    chatTransitionCoordinator.beginChatTransition();
}

export function ensureChatTransition() {
    return chatTransitionCoordinator.ensureChatTransition();
}

export function endChatTransition(expectedEpoch = undefined) {
    return chatTransitionCoordinator.endChatTransition(expectedEpoch);
}

export function isChatTransitionInProgress() {
    return chatTransitionCoordinator.isChatTransitionInProgress();
}

export async function getChat() {
    return chatSessionController.getChat();
}

export async function refreshFirstMessageOnEmptyCharacterChat() {
    return chatSessionController.refreshFirstMessageOnEmptyCharacterChat();
}

export async function openCharacterChat(file_name, { skipSwitchGuard = false } = {}) {
    return chatSessionController.openCharacterChat(file_name, { skipSwitchGuard });
}

////////// OPTIMZED MAIN API CHANGE FUNCTION ////////////

export function changeMainAPI(api = null) {
    const selectedVal = api ?? $('#main_api').val();
    //console.log(selectedVal);
    const apiElements = {
        'koboldhorde': {
            apiStreaming: $('#NULL_SELECTOR'),
            apiSettings: $('#kobold_api-settings'),
            apiConnector: $('#kobold_horde'),
            apiPresets: $('#kobold_api-presets'),
            apiRanges: $('#range_block'),
            maxContextElem: $('#max_context_block'),
            amountGenElem: $('#amount_gen_block'),
        },
        'kobold': {
            apiStreaming: $('#streaming_kobold_block'),
            apiSettings: $('#kobold_api-settings'),
            apiConnector: $('#kobold_api'),
            apiPresets: $('#kobold_api-presets'),
            apiRanges: $('#range_block'),
            maxContextElem: $('#max_context_block'),
            amountGenElem: $('#amount_gen_block'),
        },
        'textgenerationwebui': {
            apiStreaming: $('#streaming_textgenerationwebui_block'),
            apiSettings: $('#textgenerationwebui_api-settings'),
            apiConnector: $('#textgenerationwebui_api'),
            apiPresets: $('#textgenerationwebui_api-presets'),
            apiRanges: $('#range_block_textgenerationwebui'),
            maxContextElem: $('#max_context_block'),
            amountGenElem: $('#amount_gen_block'),
        },
        'novel': {
            apiStreaming: $('#streaming_novel_block'),
            apiSettings: $('#novel_api-settings'),
            apiConnector: $('#novel_api'),
            apiPresets: $('#novel_api-presets'),
            apiRanges: $('#range_block_novel'),
            maxContextElem: $('#max_context_block'),
            amountGenElem: $('#amount_gen_block'),
        },
        'openai': {
            apiStreaming: $('#NULL_SELECTOR'),
            apiSettings: $('#openai_settings'),
            apiConnector: $('#openai_api'),
            apiPresets: $('#openai_api-presets'),
            apiRanges: $('#range_block_openai'),
            maxContextElem: $('#max_context_block'),
            amountGenElem: $('#amount_gen_block'),
        },
    };
    //console.log('--- apiElements--- ');
    //console.log(apiElements);

    //first, disable everything so the old elements stop showing
    for (const apiName in apiElements) {
        const apiObj = apiElements[apiName];
        //do not hide items to then proceed to immediately show them.
        if (selectedVal === apiName) {
            continue;
        }
        apiObj.apiSettings.css('display', 'none');
        apiObj.apiConnector.css('display', 'none');
        apiObj.apiRanges.css('display', 'none');
        apiObj.apiPresets.css('display', 'none');
        apiObj.apiStreaming.css('display', 'none');
    }

    //then, find and enable the active item.
    //This is split out of the loop so that different apis can share settings divs
    let activeItem = apiElements[selectedVal];

    activeItem.apiStreaming.css('display', 'block');
    activeItem.apiSettings.css('display', 'block');
    activeItem.apiConnector.css('display', 'block');
    activeItem.apiRanges.css('display', 'block');
    activeItem.apiPresets.css('display', 'block');

    if (selectedVal === 'openai') {
        activeItem.apiPresets.css('display', 'flex');
    }

    if (selectedVal === 'textgenerationwebui' || selectedVal === 'novel') {
        console.debug('enabling amount_gen for ooba/novel');
        activeItem.amountGenElem.find('input').prop('disabled', false);
        activeItem.amountGenElem.css('opacity', 1.0);
    }

    //custom because streaming has been moved up under response tokens, which exists inside common settings block
    if (selectedVal === 'novel') {
        $('#ai_module_block_novel').css('display', 'block');
    } else {
        $('#ai_module_block_novel').css('display', 'none');
    }

    $('#prompt_cost_block').toggle(selectedVal === 'textgenerationwebui' && textgen_settings.type === textgen_types.OPENROUTER);

    // Hide common settings for OpenAI
    console.debug('value?', selectedVal);
    if (selectedVal == 'openai') {
        console.debug('hiding settings?');
        $('#common-gen-settings-block').css('display', 'none');
    } else {
        $('#common-gen-settings-block').css('display', 'block');
    }

    setMainApi(selectedVal);
    syncTopSettingsHolderMainApi(selectedVal);
    setOnlineStatus('no_connection');

    if (main_api == 'koboldhorde') {
        getStatusHorde();
        getHordeModels(true);
    }
    validateDisabledSamplers();
    setupChatCompletionPromptManager(oai_settings);
    forceCharacterEditorTokenize();
    void ensureActivePresetHydratedForApi(activePresetApiId({ main_api }));
}

export function setUserName(value, { toastPersonaNameChange = true } = {}) {
    setName1(value);
    if (name1 === undefined || name1 == '')
        setName1(default_user_name);
    console.log(`User name changed to ${name1}`);
    $('#your_name').text(name1);
    if (toastPersonaNameChange && power_user.persona_show_notifications && !isPersonaPanelOpen()) {
        toastr.success(t`Your messages will now be sent as ${name1}`, t`Persona Changed`);
    }
    saveSettingsDebounced();
}

async function doOnboarding(avatarId) {
    const template = $('#onboarding_template .onboarding').clone();
    const importState = { busy: false, dataImported: false };
    bindOnboardingImportActions(template, importState);
    let userName = await callGenericPopup(template, POPUP_TYPE.INPUT, currentUser?.name || name1, {
        wider: true,
        cancelButton: false,
        onClosing: () => !importState.busy,
    });

    if (importState.dataImported) {
        // The archive replaced settings on disk. Reload before any browser
        // defaults or onboarding persona changes can be saved over them.
        location.reload();
        return false;
    }

    if (userName) {
        userName = String(userName).replace('\n', ' ');
        setUserName(userName);
        console.log(`Binding persona ${avatarId} to name ${userName}`);
        power_user.personas[avatarId] = userName;
        power_user.persona_descriptions[avatarId] = {
            description: '',
            position: persona_description_positions.IN_PROMPT,
        };
    }
    return true;
}

async function uploadOnboardingImport(url, file, { onProgress = null } = {}) {
    const formData = new FormData();
    formData.append('avatar', file);

    const response = await uploadWithProgress(url, formData, { onProgress });
    const data = response.json();
    if (!response.ok) {
        const codes = Array.isArray(data?.codes) ? data.codes : [];
        const localized = codes.map(getConfigValidationMessage).filter(Boolean).join('\n');
        throw new Error(localized || data?.error || t`Import failed`);
    }

    return data;
}

function bindOnboardingImportActions(template, importState) {
    const status = template.find('.onboardingMigrationStatus');
    const dataButton = template.find('.onboardingImportDataZipButton');
    const configButton = template.find('.onboardingImportConfigButton');
    const globalExtensionsButton = template.find('.onboardingImportGlobalExtensionsButton');
    const dataInput = template.find('.onboardingImportDataZipInput');
    const configInput = template.find('.onboardingImportConfigInput');
    const globalExtensionsInput = template.find('.onboardingImportGlobalExtensionsInput');
    let serverLevelLocked = false;

    const setStatus = (text = '') => {
        status.text(String(text || ''));
    };

    const setBusy = (busy) => {
        importState.busy = busy;
        dataButton.toggleClass('disabled', Boolean(busy));
        if (!serverLevelLocked) {
            configButton.toggleClass('disabled', Boolean(busy));
            globalExtensionsButton.toggleClass('disabled', Boolean(busy));
        }
    };

    const runImport = async (label, input, endpoint, successTextFactory, importsData = false) => {
        const file = input[0] instanceof HTMLInputElement ? input[0].files?.[0] : null;
        if (!file || importState.busy) {
            return;
        }

        const formatUploadingStatus = (loaded, total) => {
            const pct = total > 0 ? Math.round((loaded / total) * 100) : 0;
            return t`Uploading ${label}: ${pct}% (${humanFileSize(loaded, true, 1)} / ${humanFileSize(total, true, 1)})`;
        };

        setBusy(true);
        setStatus(formatUploadingStatus(0, file.size));
        try {
            if (importsData) {
                // Drain an existing write before extraction starts and prevent
                // queued or boot-time saves from writing stale browser state.
                setSettingsSaveBlockedForImport(true);
                saveSettingsDebounced.cancel();
                await settingsSaveCoordinator.getInFlightPromise();
            }
            const result = await uploadOnboardingImport(endpoint, file, {
                onProgress: ({ loaded, total, done }) => {
                    if (done) {
                        setStatus(t`Processing ${label}...`);
                        return;
                    }
                    setStatus(formatUploadingStatus(loaded, total));
                },
            });
            if (importsData) {
                importState.dataImported = true;
            }
            const message = typeof successTextFactory === 'function' ? successTextFactory(result) : t`Import completed`;
            setStatus(message);
            toastr.success(message, t`Import completed`);
        } catch (error) {
            const message = String(error?.message || error || t`Import failed`);
            setStatus(message);
            toastr.error(message, t`Import failed`);
        } finally {
            if (importsData && !importState.dataImported) {
                setSettingsSaveBlockedForImport(false);
            }
            if (input[0] instanceof HTMLInputElement) {
                input[0].value = '';
            }
            setBusy(false);
        }
    };

    dataButton.on('click', () => {
        if (dataButton.hasClass('disabled')) {
            return;
        }
        dataInput.trigger('click');
    });
    dataInput.on('change', () => runImport(
        t`Data ZIP`,
        dataInput,
        '/api/users/import/data-zip',
        (result) => t`Data ZIP imported: restored ${result?.restoredCount ?? 0}, skipped ${result?.skippedCount ?? 0}, rejected ${result?.rejectedCount ?? 0}.`,
        true,
    ));

    const canImportServerLevel = isAdmin();
    if (!canImportServerLevel) {
        serverLevelLocked = true;
        const hint = t`Only administrators can import config.yaml and global extensions.`;
        configButton.addClass('disabled').attr('title', hint);
        globalExtensionsButton.addClass('disabled').attr('title', hint);
        setStatus(hint);
        return;
    }

    configButton.on('click', () => {
        if (configButton.hasClass('disabled')) {
            return;
        }
        configInput.trigger('click');
    });
    configInput.on('change', () => runImport(
        t`config.yaml`,
        configInput,
        '/api/users/import/config',
        () => t`config.yaml imported. Some settings may require backend restart to fully apply.`,
    ));

    globalExtensionsButton.on('click', () => {
        if (globalExtensionsButton.hasClass('disabled')) {
            return;
        }
        globalExtensionsInput.trigger('click');
    });
    globalExtensionsInput.on('change', () => runImport(
        t`Global Extensions ZIP`,
        globalExtensionsInput,
        '/api/users/import/global-extensions',
        (result) => t`Global extensions imported: ${result?.importedCount ?? 0} files.`,
    ));
}

//MARK: getSettings()
///////////////////////////////////////////
const settingsBootstrapController = createSettingsBootstrapController({
    loadSettingsEnvelope, loadPresetResources, presetApiIds: PRESET_API_IDS,
    hydrateKoboldPresetData, hydrateNovelPresetData, hydrateTextGenPresetData, hydrateOpenAIPresetData,
    getPresetCollections: () => ({
        novelai_setting_names, novelai_settings, openai_setting_names, openai_settings,
        textgenerationwebui_preset_names, textgenerationwebui_presets, koboldai_setting_names, koboldai_settings,
    }),
    ensureAllContextPresetsHydrated, ensureAllInstructPresetsHydrated,
    ensureAllSystemPromptsHydrated, ensureAllReasoningTemplatesHydrated,
    ensureOpenAIPresetHydrated, ensureKoboldPresetHydrated, ensureNovelPresetHydrated, ensureTextGenPresetHydrated,
    getMirrors: () => ({
        tag_map, tags, world_info, extension_settings, power_user,
        oai_settings, nai_settings, kai_settings, textgenerationwebui_settings: textgen_settings,
        horde_settings, background: background_settings, proxies, selected_proxy,
    }),
    getPrefixMirrors: () => [['/world_info_settings/world_info', world_info]],
    getExtraRawSettingsFields: () => ({
        accountStorage: accountStorage.getState(),
        currentVersion, user_avatar,
        world_info_settings: getWorldInfoSettings(),
    }),
    getUserAvatarValue: () => user_avatar,
    setUserAvatarValue,
    getSelectedWorldInfo: () => selected_world_info,
    getWorldInfo: () => world_info,
    getRequestHeaders, saveSettingsDebounced,
    isTempResponseLengthCustomized: () => TempResponseLength.isCustomized(),
    restoreTempResponseLength: () => TempResponseLength.restore(null),
    captureCharacterBoundSettingsSave, compressRequest, eventSource, event_types, toastr, t,
    setFrontendConsoleDebugLoggingEnabled,
    get accountStorage() { return accountStorage; },
    setUserControls, getCurrentUserHandle, syncUpdateCenterControls,
    setRequestCompressionConfig, refreshSwipeButtons, loadKoboldSettings, loadNovelSettings,
    loadTextGenSettings, loadOpenAISettings, loadHordeSettings, loadPowerUserSettings, applyPowerUserSettings,
    loadTagsSettings, loadBackgroundSettings, loadProxyPresets, changeMainAPI, initUserAvatar,
    setPersonaDescription, setWorldInfoSettings, initMacros, initVariableOpLog, initVarOpsPanelHandler,
    primeExtensionSettings, isLoaderVisible, hideLoader, doOnboarding, validateDisabledSamplers,
});

const {
    installSettingsGetRequestInterceptor, loadSettingsEnvelopeOnFreshSnapshot, fetchBootstrapSnapshot,
    ensureActivePresetHydratedForApi, primeCharactersSnapshot, consumePrimedCharactersSnapshot,
    getSettingsReadPublication, setSettingsSaveBlockedForImport, markInitialStartupReady, settingsSaveCoordinator,
} = settingsBootstrapController;

export async function ensureFullSettingsLoaded() {
    return settingsBootstrapController.ensureFullSettingsLoaded();
}

export async function getSettings(options = {}) {
    return settingsBootstrapController.getSettings(options);
}

export function requestAsyncDiffForNextSettingsSave() {
    settingsBootstrapController.requestAsyncDiffForNextSettingsSave();
}

//MARK: saveSettings()
/**
 * Persist a snapshot captured at invocation, after preceding persistence attempts.
 * A failed or deferred attempt resolves with ok:false and never emits SETTINGS_UPDATED.
 * Event listeners run after releasing the persistence lock and may await another save.
 * The returned payload belongs to this attempt, not subsequent queued changes.
 */
export async function saveSettings(loopCounter = 0, options = null) {
    if (deferSettingsSaveForCustomConnection()) {
        return { ok: false, deferred: true };
    }
    return settingsBootstrapController.saveSettings(loopCounter, options);
}

/**
 * Flushes any pending debounced settings save and awaits all in-flight
 * settings writes before resolving so subsequent atomic server mutations
 * never race behind stale browser writes.
 *
 * @returns {Promise<void>}
 */
export async function flushPendingSettingsSave() {
    return settingsBootstrapController.flushPendingSettingsSave();
}

/**
 * Applies server-returned RFC 6902 settings delta operations to live in-memory
 * settings mirrors in-place without scheduling `saveSettingsDebounced`.
 *
 * @param {Array<object> | null | undefined} operations
 * @returns {boolean}
 */
export function applyServerSettingsDeltaToMemory(operations) {
    return settingsBootstrapController.applyServerSettingsDeltaToMemory(operations);
}

/**
 * Reconciles server-returned RFC 6902 settings delta operations into the
 * coordinator snapshot, diff worker snapshot, live in-memory mirrors, and
 * persisted settings view without calling `saveSettingsDebounced`.
 *
 * @param {Array<object> | null | undefined} operations
 * @returns {void}
 */
export function reconcileServerSettingsDelta(operations) {
    settingsBootstrapController.reconcileServerSettingsDelta(operations);
}


/**
 * Sets the generation parameters from a preset object.
 * @param {{ genamt?: number, max_length?: number }} preset Preset object
 */
export function setGenerationParamsFromPreset(preset) {
    const needsUnlock = (preset.max_length ?? max_context) > MAX_CONTEXT_DEFAULT || (preset.genamt ?? amount_gen) > MAX_RESPONSE_DEFAULT;
    $('#max_context_unlocked').prop('checked', needsUnlock).trigger('change');

    if (preset.genamt !== undefined) {
        setAmountGen(preset.genamt);
        $('#amount_gen').val(amount_gen);
        $('#amount_gen_counter').val(amount_gen);
    }

    if (preset.max_length !== undefined) {
        setMaxContext(preset.max_length);
        $('#max_context').val(max_context);
        $('#max_context_counter').val(max_context);
    }
}

const messageEditor = createMessageEditorController({
    getChatElement: () => chatElement,
    get regex_placement() { return regex_placement; },
    get getRegexedString() { return getRegexedString; },
    get power_user() { return power_user; },
    get system_message_types() { return system_message_types; },
    substituteParams,
    extractMessageBias,
    removeMacros,
    ensureSwipes,
    clearNativeReplayBlocks,
    messageFormatting,
    updateReasoningUI,
    appendMediaToMessage,
    addCopyToCodeBlocks,
    saveChatDebounced,
    refreshSwipeButtons,
    trimSpaces,
    showSwipeButtons,
    swapItemizedPrompts,
    updateViewMessageIds,
    patchChatMessages,
    saveChatConditional,
    getChatMessageMutationMeta,
});

/**
 * Create the message edit UI.
 * @param {number} editMessageId The ID of the message to edit
 */
export async function messageEdit(editMessageId) {
    return messageEditor.messageEdit(editMessageId);
}

/**
 * Fetches the chat content for each chat file from the server and compiles them into a dictionary.
 * The function iterates over a provided list of chat metadata and requests the actual chat content
 * for each chat, either as an individual chat or a group chat based on the context.
 *
 * @param {Array} data - An array containing metadata about each chat such as file_name.
 * @param {boolean} isGroupChat - A flag indicating if the chat is a group chat.
 * @returns {Promise<Object>} chat_dict - A dictionary where each key is a file_name and the value is the
 * corresponding chat content fetched from the server.
 */
export async function getChatsFromFiles(data, isGroupChat) {
    return chatSessionController.getChatsFromFiles(data, isGroupChat);
}

/**
 * Fetches the metadata of all past chats related to a specific character based on its avatar URL.
 * The function sends a POST request to the server to retrieve all chats for the character. It then
 * processes the received data, sorts it by the file name, and returns the sorted data.
 *
 * @param {null|number} [characterId=null] - When set, the function will use this character id instead of this_chid.
 *
 * @returns {Promise<Array>} - An array containing metadata of all past chats of the character, sorted
 * in descending order by file name. Returns an empty array if the fetch request is unsuccessful or the
 * response is an object with an `error` property set to `true`.
 */
export async function getPastCharacterChats(characterId = null) {
    return chatSessionController.getPastCharacterChats(characterId);
}

/**
 * Helper for `displayPastChats`, to make the same info consistently available for other functions
 */
export function getCurrentChatDetails() {
    return chatSessionController.getCurrentChatDetails();
}

/**
 * Displays the past chats for a character or a group based on the selected context.
 * The function first fetches the chats, processes them, and then displays them in
 * the HTML. It also has a built-in search functionality that allows filtering the
 * displayed chats based on a search query.
 * @param {string[]} hightlightNames - An array of chat names to highlight
 */
export async function displayPastChats(hightlightNames = []) {
    return chatSessionController.displayPastChats(hightlightNames);
}

export function selectRightMenuWithAnimation(selectedMenuId) {
    if (selectedMenuId) {
        ensureDrawerSelectsEnhanced(selectedMenuId);
    }
    const displayModes = {
        'rm_group_chats_block': 'flex',
        'rm_api_block': 'grid',
        'rm_characters_block': 'flex',
    };
    $('#result_info').toggle(selectedMenuId === 'rm_ch_create_block');
    document.querySelectorAll('#right-nav-panel .right_menu').forEach((menu) => {
        $(menu).css('display', 'none');

        if (selectedMenuId && selectedMenuId.replace('#', '') === menu.id) {
            const mode = displayModes[menu.id] ?? 'block';
            $(menu).css('display', mode);
            $(menu).css('opacity', 0.0);
            $(menu).transition({
                opacity: 1.0,
                duration: animation_duration,
                easing: animation_easing,
                complete: function () { },
            });
        }
    });
}

/**
 * Check whether an extension prompt entry still carries the exact string
 * reference marked as already macro-substituted. Direct `.value` mutations by
 * third-party code automatically invalidate the reference match.
 * @param {object} prompt
 * @returns {boolean}
 */
export function isExtensionPromptSubstituted(prompt) {
    return Boolean(prompt && typeof prompt === 'object' && prompt.substitutedValue !== null && prompt.substitutedValue === prompt.value);
}

/**
 * Sets a prompt injection to insert custom text into any outgoing prompt. For use in UI extensions.
 * @param {string} key Prompt injection id.
 * @param {string} value Prompt injection value.
 * @param {number} position Insertion position. 0 is after story string, 1 is in-chat with custom depth.
 * @param {number} depth Insertion depth. 0 represets the last message in context. Expected values up to MAX_INJECTION_DEPTH.
 * @param {number} role Extension prompt role. Defaults to SYSTEM.
 * @param {boolean} scan Should the prompt be included in the world info scan.
 * @param {(function(): Promise<boolean>|boolean)} filter Filter function to determine if the prompt should be injected.
 * @param {{ substituted?: boolean }} [options] Optional metadata flags.
 */
export function setExtensionPrompt(key, value, position, depth, scan = false, role = extension_prompt_roles.SYSTEM, filter = null, options = undefined) {
    const normalizedValue = String(value);
    extension_prompts[key] = {
        value: normalizedValue,
        position: Number(position),
        depth: Number(depth),
        scan: !!scan,
        role: Number(role ?? extension_prompt_roles.SYSTEM),
        filter: filter,
        substitutedValue: options?.substituted ? normalizedValue : null,
    };
}

/**
 * Gets a enum value of the extension prompt role by its name.
 * @param {string} roleName The name of the extension prompt role.
 * @returns {number} The role id of the extension prompt.
 */
export function getExtensionPromptRoleByName(roleName) {
    // If the role is already a valid number, return it
    if (typeof roleName === 'number' && Object.values(extension_prompt_roles).includes(roleName)) {
        return roleName;
    }

    switch (roleName) {
        case 'system':
            return extension_prompt_roles.SYSTEM;
        case 'user':
            return extension_prompt_roles.USER;
        case 'assistant':
            return extension_prompt_roles.ASSISTANT;
    }

    // Skill issue?
    return extension_prompt_roles.SYSTEM;
}

/**
 * Removes all char A/N prompt injections from the chat.
 * To clean up when switching from groups to solo and vice versa.
 */
export function removeDepthPrompts() {
    for (const key of Object.keys(extension_prompts)) {
        if (key.startsWith(inject_ids.DEPTH_PROMPT)) {
            delete extension_prompts[key];
        }
    }
}

/**
 * Adds or updates the metadata for the currently active chat.
 * @param {Object} newValues An object with collection of new values to be added into the metadata.
 * @param {boolean} reset Should a metadata be reset by this call.
 */
export function updateChatMetadata(newValues, reset) {
    setChatMetadata(reset ? { ...newValues } : { ...chat_metadata, ...newValues });
}


/**
 * Displays a blocking popup with a given text and type.
 * @param {JQuery<HTMLElement>|string|Element} text - Text to display in the popup.
 * @param {string} type
 * @param {string} inputValue - Value to set the input to.
 * @param {PopupOptions} options - Options for the popup.
 * @typedef {{okButton?: string, rows?: number, wide?: boolean, wider?: boolean, large?: boolean, allowHorizontalScrolling?: boolean, allowVerticalScrolling?: boolean, cropAspect?: number }} PopupOptions - Options for the popup.
 * @returns {Promise<any>} A promise that resolves when the popup is closed.
 * @deprecated Use `callGenericPopup` instead.
 */
export function callPopup(text, type, inputValue = '', { okButton, rows, wide, wider, large, allowHorizontalScrolling, allowVerticalScrolling, cropAspect } = {}) {
    function getOkButtonText() {
        if (['text', 'char_not_selected'].includes(popup_type)) {
            $dialoguePopupCancel.css('display', 'none');
            return okButton ?? t`Ok`;
        } else if (['delete_extension'].includes(popup_type)) {
            return okButton ?? t`Ok`;
        } else if (['new_chat', 'confirm'].includes(popup_type)) {
            return okButton ?? t`Yes`;
        } else if (['input'].includes(popup_type)) {
            return okButton ?? t`Save`;
        }
        return okButton ?? t`Delete`;
    }

    setDialogueCloseStop(true);
    if (type) {
        setPopupType(type);
    }

    const $dialoguePopup = $('#dialogue_popup');
    const $dialoguePopupCancel = $('#dialogue_popup_cancel');
    const $dialoguePopupOk = $('#dialogue_popup_ok');
    const $dialoguePopupInput = $('#dialogue_popup_input');
    const $dialoguePopupText = $('#dialogue_popup_text');
    const $shadowPopup = $('#shadow_popup');

    $dialoguePopup.toggleClass('wide_dialogue_popup', !!wide)
        .toggleClass('wider_dialogue_popup', !!wider)
        .toggleClass('large_dialogue_popup', !!large)
        .toggleClass('horizontal_scrolling_dialogue_popup', !!allowHorizontalScrolling)
        .toggleClass('vertical_scrolling_dialogue_popup', !!allowVerticalScrolling);

    $dialoguePopupCancel.css('display', 'inline-block');
    $dialoguePopupOk.text(getOkButtonText());
    $dialoguePopupInput.toggle(popup_type === 'input').val(inputValue).attr('rows', rows ?? 1);
    $dialoguePopupText.empty().append(text);
    $shadowPopup.css('display', 'block');

    if (popup_type == 'input') {
        $dialoguePopupInput.trigger('focus');
    }

    $shadowPopup.transition({
        opacity: 1,
        duration: animation_duration,
        easing: animation_easing,
    });

    return new Promise((resolve) => {
        setDialogueResolve(resolve);
    });
}

export async function saveMetadata(options = {}) {
    return await chatPersistenceController.saveMetadata(options);
}

export async function saveChatConditional(options = {}) {
    if (chatLoadFailed) {
        return new Promise(() => { });
    }
    if (areChatSavesPaused) {
        console.warn('saveChatConditional skipped: another character is selected for a moment');
        return false;
    }
    return await chatPersistenceController.saveChatConditional(options);
}

/**
 * Saves the chat to the server.
 * @param {FormData} formData Form data to send to the server.
 * @param {object} [options={}] Options for the import
 * @param {boolean} [options.refresh] Whether to refresh the group chat list after import
 * @returns {Promise<string[]>} List of imported file names.
 */
export async function importCharacterChat(formData, { refresh = true } = {}) {
    const fetchResult = await fetch('/api/chats/import', {
        method: 'POST',
        body: formData,
        headers: getRequestHeaders({ omitContentType: true }),
        cache: 'no-cache',
    });

    if (fetchResult.ok) {
        const data = await fetchResult.json();
        if (data.res && refresh) {
            await displayPastChats();
        }
        return data?.fileNames || [];
    }

    return [];
}

export function updateViewMessageIds(startIndex = null) {
    const minId = startIndex ?? getFirstDisplayedMessageId();

    chatElement.find('.mes').each(function (index, element) {
        $(element).attr('mesid', minId + index);
        $(element).find('.mesIDDisplay').text(`#${minId + index}`);
    });

    chatElement.find('.mes').removeClass('last_mes');
    chatElement.find('.mes').last().addClass('last_mes');

    updateEditArrowClasses();
}

export function getFirstDisplayedMessageId() {
    const allIds = Array.from(document.querySelectorAll('#chat .mes')).map(el => Number(el.getAttribute('mesid'))).filter(x => !isNaN(x));
    const minId = Math.min(...allIds);
    return minId;
}

export function updateEditArrowClasses() {
    return messageEditor.updateEditArrowClasses();
}

/**
 * Closes the message editor.
 * @param {'message'|'reasoning'|'all'} what What to close. Default is 'all'.
 */
export function closeMessageEditor(what = 'all') {
    return messageEditor.closeMessageEditor(what);
}

export function setGenerationProgress(progress) {
    if (!progress) {
        $('#send_textarea').css({ 'background': '', 'transition': '' });
    } else {
        $('#send_textarea').css({
            'background': `linear-gradient(90deg, #008000d6 ${progress}%, transparent ${progress}%)`,
            'transition': '0.25s ease-in-out',
        });
    }
}

export function cancelTtsPlay() {
    if ('speechSynthesis' in window) {
        speechSynthesis.cancel();
    }
}

const characterEditor = createCharacterEditorController({
    get Popup() { return Popup; },
    get POPUP_TYPE() { return POPUP_TYPE; },
    get POPUP_RESULT() { return POPUP_RESULT; },
    get lodash() { return lodash; },
    getSelectedGroup: () => selected_group,
    getPowerUser: () => power_user,
    getWorldInfo: () => world_info,
    getWorldNames: () => world_names,
    debounce,
    getRequestHeaders,
    getCharacterName: (...args) => getCharacterName(...args),
    getBase64Async,
    getThumbnailUrl: (...args) => getThumbnailUrl(...args),
    bumpThumbnailVersion: (...args) => bumpThumbnailVersion(...args),
    ensureImageFormatSupported,
    getCharaFilename,
    charUpdatePrimaryWorld,
    charSetAuxWorlds,
    createNewWorldInfo,
    openWorldInfoEditor,
    setWorldInfoButtonClass,
    translate,
    saveSettingsDebounced,
    favsToHotswap,
    createTagMapFromList,
    callGenericPopup,
    getCharactersList: (...args) => getCharacters(...args),
    getOneCharacter: (...args) => getOneCharacter(...args),
    unshallowCharacter: (...args) => unshallowCharacter(...args),
    select_rm_info: (...args) => select_rm_info(...args),
    regenerateFirstCharacterMessageIfNeeded: (...args) => chatSessionController.regenerateFirstCharacterMessageIfNeeded(...args),
});

const {
    read_avatar_load,
} = characterEditor;

export async function updateCharacterData(charId, patch, options = {}) {
    return characterEditor.updateCharacterData(charId, patch, options);
}

export async function persistCharacterData(charId, options = {}) {
    return characterEditor.persistCharacterData(charId, options);
}

export function persistCharacterDataDebounced(charId) {
    return characterEditor.persistCharacterDataDebounced(charId);
}

export async function createOrEditCharacter(e) {
    return characterEditor.createOrEditCharacter(e);
}

const swipeController = createSwipeController({
    INTERACTABLE_CONTROL_CLASS,
    get Popup() { return Popup; },
    getChatElement: () => chatElement,
    getPowerUser: () => power_user,
    watchChatLoads,
    renderSwipeToolCalls: (...args) => messageRenderer.renderSwipeToolCalls(...args),
    isGenerating,
    isStreamingEnabled,
    isHordeGenerationNotAllowed,
    canOpenSwipePickerForMessage,
    canJumpToSwipeForMessage,
    get clamp() { return clamp; },
    createTimeout,
    shakeElement,
    saveChatDebounced,
    cancelDebouncedChatSave,
    patchChatMessages,
    saveChatConditional,
    redisplayChat,
    reloadCurrentChat,
    scrollChatToBottom,
    updateReasoningUI,
    addOneMessage,
    getTokenCountAsync,
    appendMediaToMessage,
    Generate,
    closeMessageEditor,
    unblockGeneration,
});

export function ensureSwipes(message) {
    return ensureSwipesImpl(message);
}

export function syncMesToSwipe(messageId = null) {
    return swipeController.syncMesToSwipe(messageId);
}

export function syncSwipeToMes(messageId = null, swipeId = null, targetMessage = null) {
    return swipeController.syncSwipeToMes(messageId, swipeId, targetMessage);
}

export async function updateSwipeCounter(mesId, options = {}) {
    return swipeController.updateSwipeCounter(mesId, options);
}

export function isSwipingAllowed() {
    return swipeController.isSwipingAllowed();
}

export function isMessageSwipeable(messageId, message = undefined) {
    return swipeController.isMessageSwipeable(messageId, message);
}

export function getOverswipeBehavior(messageId, message = undefined) {
    return swipeController.getOverswipeBehavior(messageId, message);
}

export function refreshSwipeButtons(updateCounters = false, fade = true) {
    return swipeController.refreshSwipeButtons(updateCounters, fade);
}

export function showSwipeButtons() {
    return swipeController.showSwipeButtons();
}

export function hideSwipeButtons(options = {}) {
    return swipeController.hideSwipeButtons(options);
}

export async function deleteSwipe(swipeId = null, messageId = chat.length - 1) {
    return swipeController.deleteSwipe(swipeId, messageId);
}

export async function swipe(event, direction, options = {}) {
    return swipeController.swipe.call(this, event, direction, options);
}

export async function swipe_left(event, options = {}) {
    return swipeController.swipe_left.call(this, event, options);
}

export async function swipe_right(event = null, options = {}) {
    return swipeController.swipe_right.call(this, event, options);
}

export async function doNewChat({ deleteCurrentChat = false, skipSwitchGuard = false } = {}) {
    return chatSessionController.doNewChat({ deleteCurrentChat, skipSwitchGuard });
}

/**
 * Renames a group or character chat.
 * @param {object} param Parameters for renaming chat
 * @param {string} [param.characterId] Character ID to rename chat for
 * @param {string} [param.groupId] Group ID to rename chat for
 * @param {string} param.oldFileName Old name of the chat (no JSONL extension)
 * @param {string} param.newFileName New name for the chat (no JSONL extension)
 * @param {boolean} [param.loader=true] Whether to show loader during the operation
 * @returns {Promise<{ok: boolean, error?: string}>} Outcome; `error` carries the server reason code or `unchanged`.
 */
export async function renameGroupOrCharacterChat({ characterId, groupId, oldFileName, newFileName, loader: showLoader }) {
    return chatSessionController.renameGroupOrCharacterChat({ characterId, groupId, oldFileName, newFileName, loader: showLoader });
}

/**
 * Renames the currently selected chat.
 * @param {string} oldFileName Old name of the chat (no JSONL extension)
 * @param {string} newName New name for the chat (no JSONL extension)
 * @returns {Promise<{ok: boolean, error?: string}>} Outcome reported by {@link renameGroupOrCharacterChat}.
 */
export async function renameChat(oldFileName, newName) {
    return chatSessionController.renameChat(oldFileName, newName);
}

/**
 * Closes the current chat, clearing all associated data and resetting the UI.
 * Prompts for confirmation if active chat-scoped work, generation, or edits are in progress.
 * @param {object} [options]
 * @param {boolean} [options.skipSwitchGuard=false] Skip modal confirmation while cancelling/fencing active work
 * @returns {Promise<boolean>} True if the chat was successfully closed, false otherwise.
 */
export async function closeCurrentChat({ skipSwitchGuard = false } = {}) {
    return chatSessionController.closeCurrentChat({ skipSwitchGuard });
}

/**
 * Forces the update of the chat name for a remote character.
 * @param {string|number} characterId Character ID to update chat name for
 * @param {string} newName New name for the chat
 * @returns {Promise<void>}
 */
export async function updateRemoteChatName(characterId, newName) {
    return chatSessionController.updateRemoteChatName(characterId, newName);
}

/**
 * Creates a new assistant chat.
 * @param {object} params - Parameters for the new assistant chat
 * @param {boolean} [params.temporary=false] Create a temporary assistant chat
 * @param {boolean} [params.skipSwitchGuard=false] Skip modal confirmation while cancelling/fencing active work
 * @returns {Promise<boolean>} - True when the assistant chat was opened, false if cancelled
 */
export async function newAssistantChat({ temporary = false, skipSwitchGuard = false } = {}) {
    return chatSessionController.newAssistantChat({ temporary, skipSwitchGuard });
}

/**
 * Event handler to open a navbar drawer when a drawer open button is clicked.
 * Handles click events on .drawer-opener elements.
 * Opens the drawer associated with the clicked button according to the data-target attribute.
 * @returns {void}
 */
function doDrawerOpenClick() {
    const targetDrawerID = $(this).attr('data-target');
    const drawer = $(`#${targetDrawerID}`);
    const drawerToggle = drawer.find('.drawer-toggle');
    const drawerWasOpenAlready = drawerToggle.parent().find('.drawer-content').hasClass('openDrawer');
    if (drawerWasOpenAlready || drawer.hasClass('resizing')) { return; }
    doNavbarIconClick.call(drawerToggle);
}

/**
 * Deferred select-enhancement registry for top-level settings drawers that start collapsed.
 * Each drawer is enhanced once on its first reveal (synchronously on click/programmatic open,
 * or via a one-shot class observer if revealed by direct DOM class mutation).
 * @type {Map<string, { config: object, observer: MutationObserver | null }>}
 */
const deferredDrawerSelectRegistry = new Map();

function isDrawerRevealed(drawerEl) {
    if (!(drawerEl instanceof HTMLElement)) {
        return false;
    }
    return drawerEl.classList.contains('openDrawer') || !drawerEl.classList.contains('closedDrawer');
}

function ensureDrawerSelectsEnhanced(drawerOrId) {
    const id = typeof drawerOrId === 'string'
        ? drawerOrId.replace(/^#/, '')
        : drawerOrId?.id;
    if (!id) {
        return false;
    }
    const entry = deferredDrawerSelectRegistry.get(id);
    if (!entry) {
        return false;
    }
    deferredDrawerSelectRegistry.delete(id);
    entry.observer?.disconnect();
    const targetEl = (drawerOrId instanceof HTMLElement && drawerOrId.id === id)
        ? drawerOrId
        : document.getElementById(id);
    if (!targetEl) {
        return false;
    }
    enhanceContainerSelects(targetEl, entry.config);
    return true;
}

function registerDeferredDrawerSelects(id, config) {
    const drawerEl = document.getElementById(id);
    if (!drawerEl) {
        return;
    }
    const existing = deferredDrawerSelectRegistry.get(id);
    if (existing) {
        existing.observer?.disconnect();
        deferredDrawerSelectRegistry.delete(id);
    }
    if (isDrawerRevealed(drawerEl)) {
        enhanceContainerSelects(drawerEl, config);
        return;
    }
    const entry = { config, observer: null };
    if (typeof MutationObserver === 'function') {
        const observer = new MutationObserver(() => {
            if (isDrawerRevealed(drawerEl)) {
                ensureDrawerSelectsEnhanced(drawerEl);
            }
        });
        observer.observe(drawerEl, { attributes: true, attributeFilter: ['class'] });
        entry.observer = observer;
    }
    deferredDrawerSelectRegistry.set(id, entry);
}

const NAV_DRAWER_OPEN_STORAGE_KEYS = Object.freeze({
    leftNavDrawerIcon: 'LNavOpened',
    rightNavDrawerIcon: 'NavOpened',
    WIDrawerIcon: 'WINavOpened',
});

function syncClosedDrawerOpenStorage(icons) {
    for (const iconEl of icons) {
        const storageKey = NAV_DRAWER_OPEN_STORAGE_KEYS[iconEl?.id];
        if (storageKey) {
            accountStorage.setItem(storageKey, 'false');
        }
    }
}

/**
 * Event handler to open or close a navbar drawer when a navbar icon is clicked.
 * Handles click events on .drawer-toggle elements.
 * @returns {Promise<void>}
 */
export async function doNavbarIconClick() {
    const icon = $(this).find('.drawer-icon');
    const drawer = $(this).parent().find('.drawer-content');
    const drawerWasOpenAlready = $(this).parent().find('.drawer-content').hasClass('openDrawer');
    const targetDrawerID = $(this).parent().find('.drawer-content').attr('id');

    if (!drawerWasOpenAlready) {
        ensureDrawerSelectsEnhanced(targetDrawerID);
        const { drawers: openDrawers, icons: openIcons } = collectClosableOpenDrawersAndIcons({ isMobileDevice: isMobile() });
        for (const iconEl of openIcons) {
            $(iconEl).toggleClass('closedIcon openIcon');
        }
        for (const el of openDrawers) {
            $(el).toggleClass('closedDrawer openDrawer');
        }
        syncTopSettingsHolderElevation();
        syncClosedDrawerOpenStorage(openIcons);
        if (openDrawers.length && animation_duration) {
            await delay(animation_duration);
        }
        icon.toggleClass('openIcon closedIcon');
        drawer.toggleClass('openDrawer closedDrawer');
        syncTopSettingsHolderElevation();

        if (targetDrawerID === 'right-nav-panel') {
            favsToHotswap();
        }

        // Set the height of "autoSetHeight" textareas within the drawer to their scroll height
        if (!CSS.supports('field-sizing', 'content')) {
            const textareas = $(this).closest('.drawer').find('.drawer-content textarea.autoSetHeight');
            resetScrollHeights(textareas);
        }
    } else if (drawerWasOpenAlready) {
        icon.toggleClass('closedIcon openIcon');
        drawer.toggleClass('closedDrawer openDrawer');
        syncTopSettingsHolderElevation();
    }
}

function addDebugFunctions() {
    const doBackfill = async () => {
        for (const message of chat) {
            // System messages are not counted
            if (message.is_system) {
                continue;
            }

            if (!message.extra) {
                message.extra = {};
            }

            const tokenCountText = (message?.extra?.reasoning || '') + message.mes;
            message.extra.token_count = await getTokenCountAsync(tokenCountText, 0);
        }

        const saved = await saveChatConditional();
        if (saved === false) {
            return;
        }
        await reloadCurrentChat();
    };

    registerDebugFunction('forceOnboarding', 'Force onboarding', 'Forces the onboarding process to restart.', async () => {
        setFirstRun(true);
        if (!(await saveSettings()).ok) return;
        location.reload();
    });

    registerDebugFunction('backfillTokenCounts', 'Backfill token counters',
        `Recalculates token counts of all messages in the current chat to refresh the counters.
        Useful when you switch between models that have different tokenizers.
        This is a visual change only. Your chat will be reloaded.`, doBackfill);

    registerDebugFunction('generationTest', 'Send a generation request', 'Generates text using the currently selected API.', async () => {
        const text = prompt('Input text:', 'Hello');
        toastr.info('Working on it...');
        const message = await generateRaw({ prompt: text });
        alert(message);
    });
    registerDebugFunction('toggleEventTracing', 'Toggle event tracing', 'Useful to see what triggered a certain event.', () => {
        localStorage.setItem('eventTracing', localStorage.getItem('eventTracing') === 'true' ? 'false' : 'true');
        toastr.info('Event tracing is now ' + (localStorage.getItem('eventTracing') === 'true' ? 'enabled' : 'disabled'));
    });

    registerDebugFunction('toggleRegenerateWarning', 'Toggle Ctrl+Enter regeneration confirmation', 'Toggle the warning when regenerating a message with a Ctrl+Enter hotkey.', () => {
        accountStorage.setItem('RegenerateWithCtrlEnter', accountStorage.getItem('RegenerateWithCtrlEnter') === 'true' ? 'false' : 'true');
        toastr.info('Regenerate warning is now ' + (accountStorage.getItem('RegenerateWithCtrlEnter') === 'true' ? 'disabled' : 'enabled'));
    });

    registerDebugFunction('copySetup', 'Copy ST setup to clipboard [WIP]', 'Useful data when reporting bugs', async () => {
        const getContextContents = getContext();
        const getSettingsContents = settings;
        //console.log(getSettingsContents);
        const logMessage = `
\`\`\`
API: ${getSettingsContents.main_api}
API Type: ${getSettingsContents[getSettingsContents.main_api + '_settings'].type}
API server: ${getSettingsContents.api_server}
Model: ${getContextContents.onlineStatus}
Context Template: ${power_user.context.preset}
Instruct Template: ${power_user.instruct.preset}
API Settings: ${JSON.stringify(getSettingsContents[getSettingsContents.main_api + '_settings'], null, 2)}
\`\`\`
    `;

        //console.log(getSettingsContents)
        //console.log(logMessage);

        try {
            await copyText(logMessage);
            toastr.info('Your ST API setup data has been copied to the clipboard.');
        } catch (error) {
            toastr.error('Failed to copy ST Setup to clipboard:', error);
        }
    });
}

function initCharacterSearch() {
    const debouncedCharacterSearch = debounce((searchQuery) => {
        entitiesFilter.setFilterData(FILTER_TYPES.SEARCH, searchQuery);
    });

    const searchForm = $('#form_character_search_form');
    const searchInput = $('#character_search_bar');
    const searchButton = $('#rm_button_search');

    searchInput.on('input', function () {
        const searchQuery = String($(this).val());
        debouncedCharacterSearch(searchQuery);
    });

    searchButton.on('click', function () {
        const newVisibility = !searchForm.is(':visible');
        searchForm.toggle(newVisibility);
        searchButton.toggleClass('active', newVisibility);
        accountStorage.setItem(CHARACTER_SEARCH_VISIBILITY_STORAGE_KEY, String(newVisibility));
        if (newVisibility) {
            searchInput.trigger('focus');
        }
    });
}

const CHARACTER_SEARCH_VISIBILITY_STORAGE_KEY = 'characterSearchFormVisible';

function restoreCharacterSearchVisibility() {
    const searchForm = $('#form_character_search_form');
    const searchButton = $('#rm_button_search');
    const isVisible = accountStorage.getItem(CHARACTER_SEARCH_VISIBILITY_STORAGE_KEY) === 'true';
    searchForm.toggle(isVisible);
    searchButton.toggleClass('active', isVisible);
}

const beforeUnloadCoordinator = createBeforeUnloadCoordinator({
    hasUnloadGuard: () => hasUnloadGuard(),
    isGenerationActive: () => isGenerationInFlight() || Boolean(streamingProcessor),
    hasActiveMessageEdit,
    getSendTextareaValue: () => $('#send_textarea').val(),
    isChatSaving: () => isChatSaving,
    hasPendingChatSaveTimeout: () => chatSaveTimeout !== null && chatSaveTimeout !== undefined,
    cancelTtsPlay: (...args) => cancelTtsPlay(...args),
    getStreamingProcessor: () => streamingProcessor,
    isStreamingRecoverable: (proc) => shouldUseLukerServerPersistenceForType(proc.type) && supportsLukerServerPersistence(main_api),
    flushTokenCacheSave: (...args) => flushTokenCacheSave(...args),
    flushItemizedPromptsSave: (...args) => flushItemizedPromptsSave(...args),
    saveChatConditional: (...args) => saveChatConditional(...args),
});

/**
 * Evaluates whether leaving or reloading the page would lose active work.
 * @param {boolean} [debouncePending=false] Whether a debounced chat save was pending prior to flush
 * @returns {boolean}
 */
export function shouldWarnBeforeUnload(debouncePending = false) {
    return beforeUnloadCoordinator.shouldWarnBeforeUnload(debouncePending);
}

/**
 * Handles window beforeunload: flushes synchronous state, preserves recoverable
 * streams, and prompts only when active work or unsaved input would be lost.
 * @param {BeforeUnloadEvent} e
 */
export function handleBeforeUnload(e) {
    return beforeUnloadCoordinator.handleBeforeUnload(e);
}

const currentChatTools = createCurrentChatToolsController({
    getChatElement: () => chatElement,
    getPowerUser: () => power_user,
    get system_message_types() { return system_message_types; },
    get POPUP_TYPE() { return POPUP_TYPE; },
    get POPUP_RESULT() { return POPUP_RESULT; },
    resolveChatStateTarget,
    showMoreMessages,
    flashHighlight,
    hideChatMessageRange,
    callGenericPopup,
    deleteMessage,
    getMessageTimeStamp,
    patchChatMessages,
    saveChatConditional,
    reloadCurrentChat: (...args) => reloadCurrentChat(...args),
    openMessageDelete: (...args) => chatDomBindings.openMessageDelete(...args),
});

const chatDomBindings = createChatDomBindings({
    get Popper() { return Popper; },
    get loader() { return loader; },
    get Popup() { return Popup; },
    get POPUP_TYPE() { return POPUP_TYPE; },
    get POPUP_RESULT() { return POPUP_RESULT; },
    sendChatInput,
    canContinueMessage,
    getSelectedGroup: () => selected_group,
    getGroups: () => groups,
    getChatElement: () => chatElement,
    getIsGroupGenerating: () => is_group_generating,
    getPowerUser: () => power_user,
    closeMessageEditor,
    hideSwipeButtons,
    showSwipeButtons,
    saveSettingsDebounced: (...args) => saveSettingsDebounced(...args),
    swipe,
    sendTextareaMessage,
    debounce,
    getMessageDeletionStartId: (...args) => chatSessionController.getMessageDeletionStartId(...args),
    confirmChatSwitchGuard,
    deleteGroupChat,
    delChat: (...args) => chatSessionController.delChat(...args),
    callGenericPopup,
    renderTemplateAsync,
    renameChat,
    delay,
    saveChatConditional,
    getCurrentChatId,
    isChatTransitionInProgress,
    downloadFromServer,
    getRequestHeaders,
    showBookmarksButtons,
    toggleImmersiveMode: (...args) => toggleImmersiveMode(...args),
    setImmersiveMode,
    onImmersiveFullscreenChanged: (...args) => onImmersiveFullscreenChanged(...args),
    updateImmersiveModeUi: (...args) => updateImmersiveModeUi(...args),
    openPermanentAssistantCard,
    displayPastChats,
    doNewChat,
    newAssistantChat,
    regenerateGroup,
    Generate,
    openImpersonateSettingsPopup,
    getContext,
    toggleCurrentChatToolsPanel: (...args) => currentChatTools.toggleCurrentChatToolsPanel(...args),
    closeCurrentChat,
    copyText,
    messageEdit,
    messageEditAuto: (...args) => messageEditor.messageEditAuto(...args),
    messageEditCancel(...args) { return messageEditor.messageEditCancel.apply(this, args); },
    messageEditDone: (...args) => messageEditor.messageEditDone(...args),
    messageEditMove: (...args) => messageEditor.messageEditMove(...args),
    updateMessageElement,
    updateViewMessageIds,
    deleteMessage,
    wireChatMergeSplit,
    importGroupChat,
    importCharacterChat,
    stopGeneration,
    pauseScriptExecution,
    stopScriptExecution,
    isDataURL,
    getUserAvatar,
    loadMovingUIState,
    dragElement,
    showMoreMessages,
});

const characterDomBindings = createCharacterDomBindings({
    get Popup() { return Popup; },
    get POPUP_TYPE() { return POPUP_TYPE; },
    get POPUP_RESULT() { return POPUP_RESULT; },
    get DOMPurify() { return DOMPurify; },
    get accountStorage() { return accountStorage; },
    get tag_import_setting() { return tag_import_setting; },
    setCharacterId,
    getSelectedGroup: () => selected_group,
    getPowerUser: () => power_user,
    selectRightMenuWithAnimation,
    select_rm_characters: (...args) => select_rm_characters(...args),
    select_rm_create: (...args) => characterCatalog.select_rm_create(...args),
    select_group_chats,
    select_selected_character,
    selectCharacterById,
    chooseBogusFolder,
    read_avatar_load: (...args) => read_avatar_load(...args),
    createOrEditCharacter,
    renderTemplateAsync,
    deleteCharacter,
    saveCharacterDebounced: (...args) => saveCharacterDebounced(...args),
    cancelSaveCharacterDebounced: () => cancelDebounce(saveCharacterDebounced),
    formatCreatorNotes,
    updateFavButtonState: (...args) => characterCatalog.updateFavButtonState(...args),
    importCharacter: (...args) => characterCatalog.importCharacter(...args),
    importCharactersTags: (...args) => characterCatalog.importCharactersTags(...args),
    selectImportedChar: (...args) => characterCatalog.selectImportedChar(...args),
    openCharacterExportDialog: (options) => openCharacterExportDialog({
        Popup,
        POPUP_TYPE,
        POPUP_RESULT,
        ...options,
    }),
    describeCharacterExportWarnings,
    getContext,
    getRequestHeaders,
    duplicateCharacter,
    openAlternateGreetings(...args) { return characterEditor.openAlternateGreetings.apply(this, args); },
    openCharacterWorldPopup: (...args) => characterEditor.openCharacterWorldPopup(...args),
    setCharacterSettingsOverrides,
    renameCharacter,
    importEmbeddedWorldInfo,
    getCharacterSource,
    isValidUrl,
    getCharacterName,
    getOneCharacter,
    loadCharacters: (...args) => getCharacters(...args),
    renameReplacedCharacter,
    printCharacters,
    importTags,
    handlePostReplaceBindings,
    openCharacterChat,
    handlePostReplaceWorldBook,
    processDroppedFiles,
    importFromExternalUrl,
    importFromURL: (...args) => characterCatalog.importFromURL(...args),
    bindCurrentChatCompletionPresetToCharacter,
    openManageBoundPresetsDialog,
    clearCharacterBoundChatCompletionPreset,
    callGenericPopup,
    doCharListDisplaySwitch: (...args) => characterCatalog.doCharListDisplaySwitch(...args),
});

const shellDomBindings = createShellDomBindings({
    cancelStatusCheck,
    changeMainAPI,
    isCustomConnectionTransition,
    isMobile: (...args) => isMobile(...args),
    saveSettingsDebounced: (...args) => saveSettingsDebounced(...args),
    doDrawerOpenClick(...args) { return doDrawerOpenClick.apply(this, args); },
    doNavbarIconClick(...args) { return doNavbarIconClick.apply(this, args); },
    onDrawersAutoClosed: syncClosedDrawerOpenStorage,
    resetScrollHeights,
    resetMovableStyles,
    flushPendingWorldEntries,
    delay,
    toggleDrawer,
    userStatsHandler,
});

// MARK: DOM Handlers Start
jQuery(async function () {
    eventSource.on(event_types.CHAT_CHANGED, chatId => chatElement.toggleClass('chat_opened', !!chatId));

    await waitForPageLoad();

    // Wire the diagnostics menu before startup work begins. The preloader
    // clears while firstLoadInit is still running, so binding it at the end of
    // startup would leave the control dead for a window after the app looks
    // ready.
    initDebugExportButton();
    initDebugMenuCapture();

    setTimeout(function () {
        $('#groupControlsToggle').trigger('click');
        $('#groupCurrentMemberListToggle .inline-drawer-icon').trigger('click');
    }, 200);

    $(document).on('click', '.api_loading', () => cancelStatusCheck('Canceled because connecting was manually canceled'));

    initCharacterSearch();
    eventSource.on(event_types.CHAT_CHANGED, () => {
        chatIntegrityStore.pruneInactiveSnapshots();
        void startLukerGenerationRecovery();
    });
    eventSource.on(event_types.GENERATION_STARTED, (type, _params, isDryRun) => {
        // PromptManager's token-count dry run (openai.js tryGenerate →
        // Generate('normal', {}, true)) emits this event on every chat open,
        // right after the recovery session below has attached. Treating a
        // dry run as a real generation tore down the freshly-started
        // recovery SSE, freezing the preview and hiding the server-persisted
        // reply until a manual refresh.
        if (isDryRun) {
            return;
        }
        stopLukerGenerationRecovery();
    });

    currentChatTools.bindCurrentChatToolsHandlers();
    chatDomBindings.bindChatDomHandlers();
    characterDomBindings.bindCharacterDomHandlers();
    shellDomBindings.bindShellDomHandlers();

    // Reset the auto-continue-on-truncated attempt counter on user-initiated
    // boundaries so a fresh conversational turn always gets full credit.
    eventSource.on(event_types.CHAT_CHANGED, resetAutoContinueOnTruncatedCounter);
    eventSource.on(event_types.MESSAGE_SENT, resetAutoContinueOnTruncatedCounter);

    window.addEventListener('beforeunload', handleBeforeUnload);

    $('#luker_update_ring').on('change', async function () {
        const nextRing = String($(this).val() || '').trim();
        if (!nextRing) {
            return;
        }
        try {
            await updateCenter.changeRingFromSettings(nextRing);
        } catch {
            syncUpdateCenterControls();
        }
    });

    $('#luker_check_update_button').on('click', () => {
        void updateCenter.openManualCheck();
    });

    $(document).on('click', '.luker_welcome_update_trigger, .custom-luker_welcome_update_trigger', (event) => {
        if (isAdmin() && latestClientVersionData?.updateCheckDisabled !== true) {
            event.preventDefault();
            void updateCenter.openManualCheck();
        }
    });

    // Added here to prevent execution before script.js is loaded and get rid of quirky timeouts
    try {
        await firstLoadInit();
    } catch (error) {
        startupDiagnostics.failFatal(error);
        console.error('[init] firstLoadInit failed:', error);
    }
});
