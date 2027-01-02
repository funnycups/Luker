import {
    deleteUserFont,
    importRemoteFont,
    loadUserFonts,
    renameUserFont,
    uploadUserFont,
} from './font-library.js';
import {
    activateSendButtons,
    addOneMessage,
    appendMediaToMessage,
    callPopup,
    characters,
    chat,
    chat_metadata,
    CONNECT_API_MAP,
    create_save,
    deactivateSendButtons,
    event_types,
    eventSource,
    extension_prompts,
    extension_prompt_types,
    extension_prompt_roles,
    extractMessageFromData,
    Generate,
    generateQuietPrompt,
    getCharacters,
    getCurrentChatId,
    getPerformanceWatchdog,
    getRequestHeaders,
    getThumbnailUrl,
    isExtensionPromptSubstituted,
    main_api,
    max_context,
    menu_type,
    messageFormatting,
    name1,
    name2,
    online_status,
    openCharacterChat,
    processDroppedFiles,
    reloadCurrentChat,
    renameCharacter,
    renameChat,
    deleteCharacter,
    saveChatConditional,
    saveChatDebounced,
    saveMetadata,
    saveReply,
    saveSettingsDebounced,
    selectCharacterById,
    sendGenerationRequest,
    sendStreamingRequest,
    sendSystemMessage,
    setExtensionPrompt,
    stopGeneration,
    streamingProcessor,
    substituteParams,
    substituteParamsExtended,
    this_chid,
    updateChatMetadata,
    updateMessageBlock,
    printMessages,
    clearChat,
    unshallowCharacter,
    deleteLastMessage,
    getCharacterCardFields,
    buildWorldInfoChatInput,
    buildWorldInfoGlobalScanData,
    simulateWorldInfoActivation,
    getActiveWorldInfoPromptFields,
    appendChatMessages,
    patchChatMessages,
    saveChatMetadata,
    getChatState,
    getChatStateBatch,
    patchChatState,
    updateChatState,
    setVariable,
    getPresetState,
    listPresetDocuments,
    readPresetDocument,
    getPresetStateBatch,
    patchPresetState,
    updatePresetState,
    deleteChatState,
    invalidateChatStateCache,
    invalidatePresetStateCache,
    deletePresetState,
    deleteAllPresetState,
    renamePresetStateTarget,
    swipe_right,
    swipe_left,
    generateRaw,
    generateRawData,
    showSwipeButtons,
    hideSwipeButtons,
    deleteMessage,
    refreshSwipeButtons,
    swipe,
    isSwipingAllowed,
    swipeState,
    ensureMessageMediaIsArray,
    getMediaDisplay,
    getMediaIndex,
    scrollChatToBottom,
    scrollOnMediaLoad,
    getOneCharacter,
    getCharacterSource,
    createRawPrompt,
    getGenerateUrl,
    amount_gen,
    closeCurrentChat,
    doNewChat,
    getPastCharacterChats,
    deleteCharacterChatByName,
    updateCharacterData,
    persistCharacterData,
    persistCharacterDataDebounced,
    saveSettings,
    flushPendingSettingsSave,
    reconcileServerSettingsDelta,
    createModelIcon,
    resolveChatStateTarget,
    converter,
    sendTextareaMessage,
    buildObjectPatchOperationsAsync,
    settingsReady,
    wasFirstRunAtBoot,
    registerStartupOnboardingPrompt,
    completeOnboardingPrompt,
    sendChatInput,
    isGenerating,
    attachFiles,
    clearPendingFileAttachments,
    getPendingFileAttachments,
} from '../script.js';
import {
    extensionNames,
    extension_settings,
    getExtensionManifest,
    ModuleWorkerWrapper,
    openThirdPartyExtensionMenu,
    registerExtensionApi,
    getExtensionApi,
    getCharacterState,
    setCharacterState,
    patchCharacterState,
    updateCharacterState,
    getCharacterStateBatch,
    deleteCharacterState,
    getGlobalState,
    setGlobalState,
    patchGlobalState,
    updateGlobalState,
    getGlobalStateBatch,
    deleteGlobalState,
    renderExtensionTemplate,
    renderExtensionTemplateAsync,
    saveMetadataDebounced,
    UNSET_VALUE,
    writeExtensionField,
    writeExtensionFieldBulk,
} from './extensions.js';
import * as groupChatsModule from './group-chats.js';
import {
    groups,
    openGroupChat,
    selected_group,
    unshallowGroupMembers,
    createNewGroupChat,
    getGroupPastChats,
    renameGroupChat,
    deleteGroupChat,
    deleteGroupChatByName,
} from './group-chats.js';
import { addLocaleData, createScopedI18n, getCurrentLocale, t, translate } from './i18n.js';
import { hideLoader, showLoader } from './loader.js';
import { loader } from './action-loader.js';
import { MacrosParser } from './macros.js';
import { getActiveCustomProviderId, getChatCompletionModel, oai_settings, openai_settings, openai_setting_names, sendOpenAIRequest, proxies, ZAI_ENDPOINT, stripOpenAIConnectionFieldsFromPreset, saveOpenAIPreset, hasUnsavedOpenAIPresetChanges, promptManager, applyPresetByName, syncSavedCharacterBoundPreset, selectCustomProvider } from './openai.js';
import { PROVIDER_REQUEST_API_VERSION, createProviderKeyButton, getProviderKeyName, hasProviderKey, sendProviderRequest } from './provider-requests.js';
import { CUSTOM_PROVIDER_API_VERSION, CUSTOM_PROVIDER_CONTROLS, registerCustomProvider, getCustomProvider, listCustomProviders } from './custom-providers.js';
import { callGenericPopup, Popup, POPUP_RESULT, POPUP_TYPE } from './popup.js';
import { getFrontendLogsSnapshot } from './frontend-log-manager.js';
import { power_user, registerDebugFunction, performFuzzySearch, listThemes, getActiveTheme, applyUserTheme, saveUserTheme, patchUserTheme, deleteUserTheme, renameUserTheme, deleteUserThemes, restoreDeletedThemes } from './power-user.js';
import { getPresetManager } from './preset-manager.js';
import { persistPreset } from './preset-persistence.js';
import { deletePresetsBatch } from './presets/batch-delete-client.js';
import {
    invalidatePresetListResourceReads,
    invalidatePresetResourceReads,
} from './lib/preset-resource-invalidation.js';
import * as characterPresets from './character/presets.js';
import { updateCharacterFields } from './character/update-fields.js';
import { registerCardBindingSlot, listCardBindingSlots } from './character/card-binding-preservation.js';
import {
    registerPostReplaceAction,
    listPostReplaceActions,
    importEmbeddedBookForCharacter,
    rebindPreviousPrimaryBook,
} from './character/post-replace-actions.js';
import { decodeCardBoundOptionValue, encodeCardBoundOptionValue } from './lib/preset-ref-codec.js';
import { encodeBoundPresetStateKey } from './lib/bound-preset-state-key.js';
import { createIdempotencyHeaders } from './lib/idempotency.js';
import { toolResult } from './lib/tool-result.js';
import { commitTrashToken, restoreTrashToken } from './lib/trash-client.js';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    copyBuiltinPresetToLibrary,
    ensureBuiltinPresetLoaded,
    getBuiltinPresetMeta,
    getBuiltinPresetSync,
    isAnyBuiltinPresetRefSyntax,
    isBuiltinPresetRef,
    isCurrentPresetSentinel,
    listBuiltinPresetMetas,
    loadBuiltinPreset,
    resolvePluginPresetRef,
} from './lib/builtin-presets.js';
import {
    STATE_ERROR_REASONS,
    CONFLICT_CODES,
    STATE_HINT_MAX_LENGTH,
    isValidReason,
    makeStateError,
    makeStateOk,
} from './lib/state-errors.js';
import {
    formatHttpErrorHint,
    formatTransportErrorHint,
    formatConflictHint,
    formatValidationArgsHint,
    formatValidationTargetHint,
} from './lib/state-errors-format.js';
import { humanizedDateTime, isMobile, shouldSendOnEnter } from './RossAscends-mods.js';
import { ScraperManager } from './scrapers.js';
import { executeSlashCommands, executeSlashCommandsWithOptions, registerSlashCommand } from './slash-commands.js';
import { SlashCommand } from './slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from './slash-commands/SlashCommandArgument.js';
import { SlashCommandEnumValue } from './slash-commands/SlashCommandEnumValue.js';
import { SlashCommandParser } from './slash-commands/SlashCommandParser.js';
import { tag_map, tags, importTags } from './tags.js';
import { getTextGenServer, getTextGenGenerationData, textgenerationwebui_settings, textgen_types } from './textgen-settings.js';
import { tokenizers, tokenizer_settings, getTextTokens, getTokenCount, getTokenCountAsync, getTokenizerModel } from './tokenizers.js';
import { ToolManager } from './tool-calling.js';
import { accountStorage } from './util/AccountStorage.js';
import { areLookupNamesEqual, findCanonicalNameInList, timestampToMoment, uuidv4, importFromExternalUrl, getCallingExtensionId, getCharaFilename, escapeHtml, download, getFileText, getStringHash, createThumbnail, isValidUrl } from './utils.js';
import { addGlobalVariable, addLocalVariable, decrementGlobalVariable, decrementLocalVariable, deleteGlobalVariable, deleteLocalVariable, existsGlobalVariable, existsLocalVariable, getGlobalVariable, getLocalVariable, incrementGlobalVariable, incrementLocalVariable, popLocalVariable, pushLocalVariable, setGlobalVariable, setLocalVariable } from './variables.js';
import { convertCharacterBook, getWorldInfoPrompt, loadWorldInfo, loadWorldInfoBatch, reloadEditor, saveWorldInfo, updateWorldInfoList, wi_anchor_position, world_info_position, world_names, getCharaAuxWorlds, createNewWorldInfo, importEmbeddedWorldInfo, charUpdatePrimaryWorld, getCharacterEmbeddedWorld, newWorldInfoEntryTemplate, createWorldInfoEntry, setWorldInfoButtonClass, setGlobalWorldInfoSelection, deleteWorldInfoEntry, deleteWorldInfo, deleteWorldInfoWithUndo, replaceWorldBookEntries, selected_world_info, getChatWorldInfoNames, setChatWorldInfoSelection, getSortedEntries } from './world-info.js';
import { ChatCompletionService, TextCompletionService } from './custom-request.js';
import { ConnectionManagerRequestService } from './extensions/shared.js';
import { getChatCompletionConnectionProfiles, resolveChatCompletionRequestProfile } from './extensions/connection-manager/profile-resolver.js';
import {
    listEmbeddingProfiles,
    listRerankProfiles,
    getEmbeddingProfileById,
    getRerankProfileById,
    upsertEmbeddingProfile,
    upsertRerankProfile,
} from './extensions/connection-manager/embed-rerank.js';
import { updateReasoningUI, parseReasoningFromString, getReasoningTemplateByName, removeReasoningFromString } from './reasoning.js';
import { IGNORE_SYMBOL, inject_ids } from './constants.js';
import { unwrapCharacterApiProxy, getCharacterArrayApiProxy } from './lib/character-api-proxy.js';
export { unwrapCharacterApiProxy };
import { macros } from './macros/macro-system.js';
import { MessageFormatter } from './message-formatter.js';
import { listActions, registerAction } from './actions.js';
import * as regexEngine from './extensions/regex/engine.js';
const { getRegexedString, regex_placement } = regexEngine;
import {
    getTabId as getAiBridgeTabId,
    isConnected as isAiBridgeConnected,
    flushPendingWrites as flushAiBridgePendingWrites,
    connect as connectAiBridge,
} from './ai-bridge/client.js';
import { addMessages, updateMessages, deleteMessages, getMessage, getMessageCount } from './messages.js';
import {
    listCharacterStateNamespaces as listCharacterStateNamespacesClient,
    listChatStateNamespaces as listChatStateNamespacesClient,
    listGlobalStateNamespaces as listGlobalStateNamespacesClient,
    listPresetStateNamespaces as listPresetStateNamespacesClient,
} from './lib/state-list-client.js';
import * as floorStateModule from './floor-state.js';

floorStateModule.registerFloorStateChatCacheInvalidator?.((options) => invalidateChatStateCache(options));

function invalidateFloorStateCache(namespace = null) {
    return floorStateModule.invalidateFloorStateCache(namespace);
}

function listGlobalStateNamespaces() {
    return listGlobalStateNamespacesClient({ getHeaders: getRequestHeaders });
}

function listCharacterStateNamespaces(avatar) {
    return listCharacterStateNamespacesClient(avatar, { getHeaders: getRequestHeaders });
}

function listChatStateNamespaces(options = {}) {
    return listChatStateNamespacesClient(options, {
        resolveTarget: resolveChatStateTarget,
        getHeaders: getRequestHeaders,
    });
}

function listPresetStateNamespaces(options = {}) {
    return listPresetStateNamespacesClient(options, {
        resolvePresetTarget: (opts) => composeStateTarget(normalizePresetRef(opts?.target, { collection: opts?.collection })),
        getHeaders: getRequestHeaders,
    });
}
import { generateTask, generateTaskStream, GenerateTaskError, resolveOpenAiStreamFlag } from './generate-task.js';

let substituteCapturedMacrosImpl = null;
let taskPromptContextLoader = null;

function substituteCapturedMacros(content, snapshot, options) {
    if (typeof substituteCapturedMacrosImpl !== 'function') {
        throw new Error('Captured task macro substitution is not initialized; capture a TaskPromptContext first.');
    }
    return substituteCapturedMacrosImpl(content, snapshot, options);
}

async function loadTaskPromptContextModule() {
    if (!taskPromptContextLoader) {
        // Load sequentially because task-prompt-context.js statically imports macros/snapshot.js;
        // concurrent dynamic imports can race module linking on the shared dependency.
        taskPromptContextLoader = (async () => {
            const taskCtxMod = await import('./task-prompt-context.js');
            const snapshotMod = await import('./macros/snapshot.js');
            substituteCapturedMacrosImpl = snapshotMod.substituteCapturedMacros;
            return taskCtxMod;
        })().catch((error) => {
            taskPromptContextLoader = null;
            throw error;
        });
    }
    return await taskPromptContextLoader;
}

async function captureTaskPromptContext(options) {
    const taskCtxMod = await loadTaskPromptContextModule();
    return await taskCtxMod.captureTaskPromptContext(options);
}
import { createMessageEditorHandle, TakeoverError } from './message-takeover.js';
import { generateHorde } from './horde.js';
import { getKoboldGenerationData, kai_settings, koboldai_settings, koboldai_setting_names } from './kai-settings.js';
import { getNovelGenerationData, nai_settings, novelai_settings, novelai_setting_names } from './nai-settings.js';
import * as EDITS_API from './lib/edits/index.js';
import { applyPluginLaneRegex } from './lib/plugin-prompt-regex.js';
import { normalizePromptMessages } from './lib/prompt-messages.js';
import { readPluginFloors, floorRecordToTaskMessage } from './lib/plugin-floors.js';
import * as ITERATION_LIBRARY_API_NS from './iteration-library/index.js';
import * as LUKER_TABS_API from './lib/luker-tabs.js';
import * as FIELD_HELP_API from './lib/field-help.js';
import { showUndoToast } from './undo-toast.js';
import {
    createLukerSelect,
    enhanceLukerSelect,
    syncLukerSelect,
    destroyLukerSelect,
    isLukerSelectActive,
    closeLukerSelectsIn,
    destroyLukerSelectsIn,
} from './lens-shared/select.js';
import {
    enhanceLukerTagInput,
    syncLukerTagInput,
    destroyLukerTagInput,
} from './lens-shared/tag-input.js';
import { readTaskAiAssignment, writeTaskAiAssignment as writeTaskAiAssignmentImpl } from './lens-shared/model/task-ai-assignment.js';
import * as BEHAVIOR_SUMMARY_API from './lens-shared/behavior-summary.js';
import { skillsApi } from './skills/api.js';
import { imageGenerationApi } from './image-generation/registry.js';
import * as RUN_PANEL_API_NS from './run-panel/index.js';
import {
    acquireActivityLease,
    withActivityLease,
    hasUnloadGuard,
    hasChatSwitchGuard,
    hasKeepAliveHold,
    getActiveActivities,
    subscribeActivityGuard,
} from './activity-guard.js';
import { SECRET_KEYS, openKeyManagerDialog, secret_state } from './secrets.js';
import { EmbeddingService } from './embedding-service.js';
import { accountsEnabled, currentUser } from './user.js';
import * as LIB_BUNDLE from '../lib.js';

const UI_PRIMITIVES_API = Object.freeze({
    renderLukerTabs: LUKER_TABS_API.renderLukerTabs,
    renderFieldHelpButton: FIELD_HELP_API.renderFieldHelpButton,
    showUndoToast,
    createLukerSelect,
    enhanceLukerSelect,
    syncLukerSelect,
    destroyLukerSelect,
    isLukerSelectActive,
    closeLukerSelectsIn,
    destroyLukerSelectsIn,
    enhanceLukerTagInput,
    syncLukerTagInput,
    destroyLukerTagInput,
});

/**
 * Layer 2 / Layer 3 export of the iteration-library surface, documented in
 * docs/development/extension-api/iteration-studio.md. Plugin-owned
 * iteration studios import the same modules at Layer 1.
 */
const ITERATION_LIBRARY_API = Object.freeze({
    applyEdits: ITERATION_LIBRARY_API_NS.applyEdits,
    inverseEdit: ITERATION_LIBRARY_API_NS.inverseEdit,
    registerOp: ITERATION_LIBRARY_API_NS.registerOp,
    BUILT_IN_OPS: ITERATION_LIBRARY_API_NS.BUILT_IN_OPS,
    showConflictResolution: ITERATION_LIBRARY_API_NS.showConflictResolution,
    render: ITERATION_LIBRARY_API_NS.render,
    runner: ITERATION_LIBRARY_API_NS.runner,
    textDiff: ITERATION_LIBRARY_API_NS.textDiff,
    zoomOverlay: ITERATION_LIBRARY_API_NS.zoomOverlay,
    ui: ITERATION_LIBRARY_API_NS.ui,
    tools: ITERATION_LIBRARY_API_NS.tools,
    proposalBus: ITERATION_LIBRARY_API_NS.proposalBus,
});

const RUN_PANEL_API = Object.freeze({
    createRunStore: RUN_PANEL_API_NS.createRunStore,
    createRunPanel: RUN_PANEL_API_NS.createRunPanel,
    PanelRenderer: RUN_PANEL_API_NS.PanelRenderer,
    DEFAULT_KIND_ICONS: RUN_PANEL_API_NS.DEFAULT_KIND_ICONS,
    events: RUN_PANEL_API_NS.events,
    withRound: RUN_PANEL_API_NS.withRound,
    withStreamingSection: RUN_PANEL_API_NS.withStreamingSection,
    attachDock: RUN_PANEL_API_NS.attachDock,
    openRunDock: RUN_PANEL_API_NS.openRunDock,
    toggleRunDock: RUN_PANEL_API_NS.toggleRunDock,
    getRunRecorder: RUN_PANEL_API_NS.getRunRecorder,
    getRunDockPrefs: RUN_PANEL_API_NS.getRunDockPrefs,
    setRunDockPrefs: RUN_PANEL_API_NS.setRunDockPrefs,
    resetRunDockPosition: RUN_PANEL_API_NS.resetRunDockPosition,
    subscribeRunDockPrefs: RUN_PANEL_API_NS.subscribeRunDockPrefs,
});

const ACTIVITY_GUARD_API = Object.freeze({
    acquire: acquireActivityLease,
    run: withActivityLease,
    hasUnloadGuard,
    hasChatSwitchGuard,
    hasKeepAliveHold,
    list: getActiveActivities,
    subscribe: subscribeActivityGuard,
});

const BUILTIN_PRESETS_API = Object.freeze({
    IDS: BUILTIN_PRESET_IDS,
    REFS: BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    list: listBuiltinPresetMetas,
    getMeta: getBuiltinPresetMeta,
    isBuiltinRef: isBuiltinPresetRef,
    isCurrentPresetSentinel,
    resolvePluginPreset: resolvePluginPresetRef,
    load: loadBuiltinPreset,
    getSync: getBuiltinPresetSync,
    ensureLoaded: ensureBuiltinPresetLoaded,
    copyToLibrary: (refOrId, targetName, opts = {}) => copyBuiltinPresetToLibrary(
        refOrId,
        targetName,
        { context: getContext(), ...(opts && typeof opts === 'object' ? opts : {}) },
    ),
});

function safeClone(value, fallback = {}) {
    try {
        return structuredClone(value);
    } catch {
        return fallback;
    }
}

function cleanText(value) {
    return String(value ?? '').trim();
}

function normalizePresetApi(api) {
    if (api === 'koboldhorde') {
        return 'kobold';
    }
    return String(api || main_api || 'openai');
}

function findCharacterByAvatar(avatar) {
    const targetAvatar = cleanText(avatar);
    if (!targetAvatar) {
        return null;
    }
    const list = getContext().characters;
    return Array.isArray(list)
        ? list.find((c) => c && typeof c === 'object' && cleanText(c.avatar) === targetAvatar) || null
        : null;
}

function getActiveCharacterForCardBoundPresets() {
    if (selected_group) {
        return null;
    }
    const ctx = getContext();
    const character = ctx.characters?.[ctx.characterId];
    return character && typeof character === 'object' && cleanText(character.avatar)
        ? character
        : null;
}

function findCardBoundPresetOnCharacter(character, name) {
    const targetName = cleanText(name);
    if (!character || typeof character !== 'object' || !targetName) {
        return null;
    }
    const avatar = cleanText(character.avatar);
    if (!avatar) {
        return null;
    }
    let hit = characterPresets.getCharacterBoundPreset(character, targetName);
    if (!hit) {
        const listed = characterPresets.listCharacterBoundPresets(character);
        const canonical = findCanonicalNameInList(listed.map((p) => p.name), targetName);
        if (canonical) {
            hit = characterPresets.getCharacterBoundPreset(character, canonical);
        }
    }
    if (!hit || !isPlainObject(hit.preset)) {
        return null;
    }
    return {
        name: hit.name,
        origin: { kind: 'character', avatar },
        settings: hit.preset,
    };
}

function resolveCardBoundPresetEntry(collection, targetOrName) {
    if (normalizePresetApi(collection) !== 'openai') {
        return null;
    }

    if (targetOrName && typeof targetOrName === 'object') {
        if (targetOrName.origin?.kind !== 'character' || !cleanText(targetOrName.origin.avatar)) {
            return null;
        }
        const character = findCharacterByAvatar(targetOrName.origin.avatar);
        return findCardBoundPresetOnCharacter(character, targetOrName.name);
    }

    const rawName = cleanText(targetOrName);
    if (!rawName) {
        return null;
    }

    const decoded = decodeCardBoundOptionValue(rawName);
    if (decoded) {
        const character = findCharacterByAvatar(decoded.avatar);
        return findCardBoundPresetOnCharacter(character, decoded.name);
    }

    const selectedCard = getSelectedCardBoundPresetRef('openai');
    if (selectedCard && areLookupNamesEqual(selectedCard.name, rawName)) {
        const character = findCharacterByAvatar(selectedCard.origin.avatar);
        const hit = findCardBoundPresetOnCharacter(character, selectedCard.name);
        if (hit) {
            return hit;
        }
    }

    const activeCharacter = getActiveCharacterForCardBoundPresets();
    return findCardBoundPresetOnCharacter(activeCharacter, rawName);
}

function resolveSelectedCardBoundPresetEntry(collection, manager) {
    if (normalizePresetApi(collection) !== 'openai') {
        return null;
    }
    let selectedCard = getSelectedCardBoundPresetRef('openai');
    if (!selectedCard) {
        const managerOrigin = manager?.getSelectedPresetOrigin?.();
        if (managerOrigin?.kind === 'character' && cleanText(managerOrigin.avatar)) {
            const selectedName = cleanText(manager?.getSelectedPresetName?.());
            if (selectedName) {
                selectedCard = {
                    collection: 'openai',
                    name: selectedName,
                    origin: { kind: 'character', avatar: cleanText(managerOrigin.avatar) },
                };
            }
        }
    }
    if (!selectedCard) {
        return null;
    }
    const character = findCharacterByAvatar(selectedCard.origin.avatar);
    const hit = findCardBoundPresetOnCharacter(character, selectedCard.name);
    if (!hit) {
        throw new Error(`Character-bound prompt preset "${selectedCard.name}" was not found on "${selectedCard.origin.avatar}".`);
    }
    return hit;
}

function getGlobalPresetNamesForManager(api, manager) {
    if (!manager) {
        return [];
    }
    if (typeof manager.getPresetListRaw === 'function') {
        const rawNames = manager.getPresetListRaw()?.preset_names;
        if (Array.isArray(rawNames)) {
            return [...rawNames];
        }
        if (isPlainObject(rawNames)) {
            return Object.keys(rawNames);
        }
        return [];
    }
    const fallbackNames = manager.getAllPresets?.();
    return Array.isArray(fallbackNames) ? [...fallbackNames] : [];
}

export function getPresetSnapshot(apiId, presetName = '', { strict = false } = {}) {
    const isObjectRef = Boolean(presetName && typeof presetName === 'object' && !Array.isArray(presetName));
    const api = normalizePresetApi(isObjectRef ? (presetName.collection || apiId) : apiId);
    const rawName = isObjectRef ? presetName.name : presetName;
    const effectiveInputName = isCurrentPresetSentinel(rawName) ? '' : cleanText(rawName);
    const explicitOrigin = isObjectRef && presetName.origin && typeof presetName.origin === 'object'
        ? (presetName.origin.kind === 'character' && cleanText(presetName.origin.avatar)
            ? { kind: 'character', avatar: cleanText(presetName.origin.avatar) }
            : { kind: 'global' })
        : null;

    if (api === 'openai' && !explicitOrigin && isAnyBuiltinPresetRefSyntax(effectiveInputName)) {
        const builtinSettings = getBuiltinPresetSync(effectiveInputName);
        if (!isPlainObject(builtinSettings)) {
            throw new Error(`Built-in preset "${effectiveInputName}" is not loaded.`);
        }
        return {
            apiId: api,
            name: effectiveInputName,
            origin: { kind: 'builtin' },
            settings: JSON.parse(JSON.stringify(builtinSettings)),
        };
    }

    if (explicitOrigin?.kind === 'character') {
        if (api !== 'openai') {
            throw new Error(`Character-bound prompt presets are only supported for "openai", not "${api}".`);
        }
        if (!effectiveInputName) {
            throw new Error(`Prompt preset name is required for character-bound origin "${explicitOrigin.avatar}".`);
        }
        const cardHit = resolveCardBoundPresetEntry('openai', {
            name: effectiveInputName,
            origin: explicitOrigin,
        });
        if (!cardHit) {
            throw new Error(`Character-bound prompt preset "${effectiveInputName}" was not found on "${explicitOrigin.avatar}".`);
        }
        return {
            apiId: 'openai',
            name: cardHit.name,
            origin: cardHit.origin,
            settings: JSON.parse(JSON.stringify(cardHit.settings)),
        };
    }

    const decodedCardRef = api === 'openai' && !explicitOrigin && effectiveInputName
        ? decodeCardBoundOptionValue(effectiveInputName)
        : null;
    if (decodedCardRef) {
        const cardHit = resolveCardBoundPresetEntry('openai', {
            name: decodedCardRef.name,
            origin: { kind: 'character', avatar: decodedCardRef.avatar },
        });
        if (!cardHit) {
            throw new Error(`Character-bound prompt preset "${decodedCardRef.name}" was not found on "${decodedCardRef.avatar}".`);
        }
        return {
            apiId: 'openai',
            name: cardHit.name,
            origin: cardHit.origin,
            settings: JSON.parse(JSON.stringify(cardHit.settings)),
        };
    }

    const manager = getPresetManager(api);

    // No explicit preset requested (empty or CURRENT_PRESET_SENTINEL): resolve active preset.
    if (!effectiveInputName) {
        if (api === 'openai' && !explicitOrigin) {
            const activeCard = resolveSelectedCardBoundPresetEntry('openai', manager);
            if (activeCard) {
                return {
                    apiId: 'openai',
                    name: activeCard.name,
                    origin: activeCard.origin,
                    settings: JSON.parse(JSON.stringify(activeCard.settings)),
                };
            }
        }
        const selectedName = cleanText(manager?.getSelectedPresetName?.());
        if (strict) {
            if (!manager) {
                throw new Error(`Prompt preset manager "${api}" is not initialized.`);
            }
            const settings = manager.getPresetSettings(selectedName);
            if (!isPlainObject(settings)) {
                throw new Error(`Prompt preset "${selectedName}" has invalid settings.`);
            }
            return {
                apiId: api,
                name: selectedName,
                origin: { kind: 'global' },
                settings: JSON.parse(JSON.stringify(settings)),
            };
        }
        const rawSettings = manager?.getPresetSettings?.(selectedName);
        const settings = isPlainObject(rawSettings) ? safeClone(rawSettings, {}) : {};
        return {
            apiId: api,
            name: selectedName,
            origin: { kind: 'global' },
            settings,
        };
    }

    // Explicit preset name without explicit global origin: check card-bound presets first for OpenAI.
    if (api === 'openai' && !explicitOrigin) {
        const cardHit = resolveCardBoundPresetEntry('openai', effectiveInputName);
        if (cardHit) {
            return {
                apiId: 'openai',
                name: cardHit.name,
                origin: cardHit.origin,
                settings: JSON.parse(JSON.stringify(cardHit.settings)),
            };
        }
    }

    if (!manager) {
        throw new Error(`Prompt preset manager "${api}" is not initialized.`);
    }

    const globalNames = getGlobalPresetNamesForManager(api, manager);
    const canonicalGlobalName = findCanonicalNameInList(globalNames, effectiveInputName);
    if (!canonicalGlobalName) {
        throw new Error(`Prompt preset "${effectiveInputName}" was not found for "${api}".`);
    }

    const storedSettings = typeof manager.getStoredPreset === 'function'
        ? manager.getStoredPreset(canonicalGlobalName)
        : manager.getCompletionPresetByName?.(canonicalGlobalName);
    if (!isPlainObject(storedSettings) || storedSettings._summary === true) {
        throw new Error(`Prompt preset "${canonicalGlobalName}" has invalid settings.`);
    }

    return {
        apiId: api,
        name: canonicalGlobalName,
        origin: { kind: 'global' },
        settings: JSON.parse(JSON.stringify(storedSettings)),
    };
}

function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function getStoredPresetNames(collection = '') {
    const normalizedCollection = normalizePresetApi(collection);
    const manager = getPresetManager(normalizedCollection);
    const presetNames = manager?.getPresetListRaw?.()?.preset_names;

    if (Array.isArray(presetNames)) {
        return [...presetNames];
    }

    return isPlainObject(presetNames) ? Object.keys(presetNames) : [];
}

function getSelectedGlobalPresetRef(collection = '') {
    const normalizedCollection = normalizePresetApi(collection);
    const manager = getPresetManager(normalizedCollection);
    const selectedName = cleanText(manager?.getSelectedPresetName?.());
    const selectedStoredName = findCanonicalNameInList(getStoredPresetNames(normalizedCollection), selectedName) || '';
    return normalizedCollection && selectedStoredName
        ? { collection: normalizedCollection, name: selectedStoredName, origin: { kind: 'global' } }
        : null;
}

function getSelectedCardBoundPresetRef(collection = '') {
    const normalizedCollection = normalizePresetApi(collection);
    if (normalizedCollection !== 'openai') {
        return null;
    }
    const el = typeof document !== 'undefined'
        ? /** @type {HTMLSelectElement | null} */ (document.getElementById('settings_preset_openai'))
        : null;
    const rawValue = el && 'value' in el ? String(el.value || '').trim() : '';
    const decoded = decodeCardBoundOptionValue(rawValue);
    if (!decoded) {
        return null;
    }
    return {
        collection: 'openai',
        name: decoded.name,
        origin: { kind: 'character', avatar: decoded.avatar },
    };
}

function normalizePresetRef(target = null, options = {}) {
    const fallbackCollection = options?.collection || options?.defaultCollection || '';
    const allowMissingName = options?.allowMissingName === true;

    if (target && typeof target === 'object') {
        const collection = normalizePresetApi(target.collection || fallbackCollection);
        const hasExplicitOrigin = Boolean(target.origin && typeof target.origin === 'object');

        if (hasExplicitOrigin) {
            const origin = target.origin.kind === 'character' && target.origin.avatar
                ? { kind: 'character', avatar: String(target.origin.avatar) }
                : { kind: 'global' };

            if (origin.kind === 'character') {
                const name = cleanText(target.name);
                return collection && name
                    ? { collection, name, origin }
                    : null;
            }

            const presetNames = getStoredPresetNames(collection);
            const requestedName = cleanText(target.name);
            const selectedGlobal = getSelectedCardBoundPresetRef(collection)
                ? null
                : getSelectedGlobalPresetRef(collection);
            const resolvedName = requestedName
                ? (findCanonicalNameInList(presetNames, requestedName) || (allowMissingName ? requestedName : ''))
                : (selectedGlobal?.name || '');

            return collection && resolvedName
                ? { collection, name: resolvedName, origin }
                : null;
        }

        const requestedName = isCurrentPresetSentinel(target.name) ? '' : cleanText(target.name);
        const selectedRef = getSelectedPresetRef(collection);
        if (!requestedName) {
            return selectedRef;
        }
        if (collection === 'openai') {
            const decoded = decodeCardBoundOptionValue(requestedName);
            if (decoded && cleanText(decoded.avatar) && cleanText(decoded.name)) {
                return {
                    collection: 'openai',
                    name: cleanText(decoded.name),
                    origin: { kind: 'character', avatar: cleanText(decoded.avatar) },
                };
            }
        }
        if (selectedRef?.origin?.kind === 'character' && areLookupNamesEqual(selectedRef.name, requestedName)) {
            return selectedRef;
        }
        if (!allowMissingName && collection === 'openai') {
            const cardHit = resolveCardBoundPresetEntry('openai', requestedName);
            if (cardHit) {
                return {
                    collection: 'openai',
                    name: cardHit.name,
                    origin: cardHit.origin,
                };
            }
        }

        const presetNames = getStoredPresetNames(collection);
        const resolvedName = findCanonicalNameInList(presetNames, requestedName)
            || (allowMissingName ? requestedName : '');
        return collection && resolvedName
            ? { collection, name: resolvedName, origin: { kind: 'global' } }
            : null;
    }

    if (typeof target === 'string') {
        const collection = normalizePresetApi(target || fallbackCollection);
        return getSelectedPresetRef(collection);
    }

    const collection = normalizePresetApi(fallbackCollection);
    return getSelectedPresetRef(collection);
}

function buildPresetBodySnapshot(collection, name, body, source, { stored = true, selected = false } = {}) {
    const ref = { collection, name: cleanText(name) };
    return {
        ref,
        body: safeClone(isPlainObject(body) ? body : {}, {}),
        source,
        selected,
        stored,
    };
}

function listPresetGroups(collection = '') {
    const normalizedCollection = normalizePresetApi(collection);
    const raw = power_user?.preset_groups?.[normalizedCollection];
    if (!Array.isArray(raw)) {
        return [];
    }
    const out = [];
    for (const group of raw) {
        if (!group || typeof group !== 'object') {
            continue;
        }
        const id = typeof group.id === 'string' ? group.id.trim() : '';
        const name = typeof group.name === 'string' ? group.name.trim() : '';
        if (!id || !name) {
            continue;
        }
        const parentId = typeof group.parentId === 'string' && group.parentId.trim().length > 0
            ? group.parentId.trim()
            : null;
        const presets = Array.isArray(group.presets)
            ? group.presets.map((p) => String(p ?? '').trim()).filter(Boolean)
            : [];
        out.push({ id, name, parentId, presets });
    }
    return out;
}

function listPresetRefs(collection = '') {
    const normalizedCollection = normalizePresetApi(collection);
    const out = [];

    // Card-bound refs only apply to chat completion (OpenAI-compatible
    // collection).  TC, kobold, novel and horde collections use the manager
    // list only.  We look up the active character via getContext() to avoid
    // a static `characters[this_chid]` capture — the accessor tracks
    // whichever slot the UI has selected.
    if (normalizedCollection === 'openai') {
        const ctx = getContext();
        const character = ctx.characters?.[ctx.characterId];
        if (character && typeof character === 'object' && character.avatar) {
            const cardRefs = characterPresets.listCharacterBoundPresets(character);
            for (const p of cardRefs) {
                out.push({
                    collection: normalizedCollection,
                    name: p.name,
                    origin: { kind: 'character', avatar: character.avatar },
                });
            }
        }
    }

    const names = getStoredPresetNames(normalizedCollection);
    for (const name of names) {
        out.push({
            collection: normalizedCollection,
            name,
            origin: { kind: 'global' },
        });
    }
    return out;
}

function getSelectedPresetRef(collection = '') {
    const normalizedCollection = normalizePresetApi(collection);
    const cardBoundRef = getSelectedCardBoundPresetRef(normalizedCollection);
    if (cardBoundRef) {
        return cardBoundRef;
    }
    return getSelectedGlobalPresetRef(normalizedCollection);
}

function getLivePresetBody(collection = '') {
    const normalizedCollection = normalizePresetApi(collection);
    const selectedRef = getSelectedPresetRef(normalizedCollection);

    // Character-origin: body comes from Layer 1, not PresetManager.
    // Card-bound presets are always considered `stored: true` because they
    // persist on the character card itself; `source: 'character'` lets
    // callers distinguish this from a global stored/live snapshot.
    if (selectedRef?.origin?.kind === 'character') {
        const character = getContext().characters.find(c => c?.avatar === selectedRef.origin.avatar);
        if (!character) return null;
        const hit = characterPresets.getCharacterBoundPreset(character, selectedRef.name);
        if (!hit) return null;
        const snap = buildPresetBodySnapshot(normalizedCollection, selectedRef.name, hit.preset, 'character', {
            stored: true,
            selected: true,
        });
        snap.ref = { collection: normalizedCollection, name: selectedRef.name, origin: selectedRef.origin };
        return snap;
    }

    // Global-origin path (behaviour unchanged from pre-Task-3, plus origin
    // stamp on the returned ref for API-layer consistency).
    const manager = getPresetManager(normalizedCollection);
    const selectedName = cleanText(manager?.getSelectedPresetName?.());
    const body = safeClone(manager?.getPresetSettings?.(selectedName) || {}, {});
    const storedRef = normalizePresetRef(normalizedCollection);
    const snapshotName = storedRef?.name || selectedName;

    if (!snapshotName && !Object.keys(body).length) {
        return null;
    }

    const snap = buildPresetBodySnapshot(normalizedCollection, snapshotName, body, 'live', {
        stored: Boolean(storedRef),
        selected: true,
    });
    snap.ref = { collection: normalizedCollection, name: snapshotName, origin: { kind: 'global' } };
    return snap;
}

function composeStateTarget(ref) {
    if (!ref || !ref.collection) return null;
    if (ref.origin?.kind === 'character') {
        const avatar = String(ref.origin.avatar || '').trim();
        const name = String(ref.name || '').trim();
        if (!avatar || !name) return null;
        return {
            apiId: ref.collection,
            name: encodeBoundPresetStateKey(avatar, name),
        };
    }
    return { apiId: ref.collection, name: ref.name };
}

function getStoredPresetBody(target = null) {
    const ref = normalizePresetRef(target);
    if (!ref) {
        return null;
    }

    if (ref.origin?.kind === 'character') {
        const character = getContext().characters.find(c => c?.avatar === ref.origin.avatar);
        if (!character) return null;
        const hit = characterPresets.getCharacterBoundPreset(character, ref.name);
        if (!hit) return null;
        const selectedRef = getSelectedPresetRef(ref.collection);
        const isSelected = Boolean(
            selectedRef?.origin?.kind === 'character'
            && selectedRef.origin.avatar === ref.origin.avatar
            && areLookupNamesEqual(selectedRef.name, ref.name),
        );
        const snap = buildPresetBodySnapshot(ref.collection, ref.name, hit.preset, 'character', {
            stored: true,
            selected: isSelected,
        });
        snap.ref = { collection: ref.collection, name: ref.name, origin: ref.origin };
        return snap;
    }

    const manager = getPresetManager(ref.collection);
    const body = manager?.getStoredPreset?.(ref.name);
    if (!isPlainObject(body)) {
        return null;
    }

    const selectedRef = getSelectedPresetRef(ref.collection);
    const snap = buildPresetBodySnapshot(ref.collection, ref.name, body, 'stored', {
        stored: true,
        selected: Boolean(
            selectedRef
            && selectedRef.origin?.kind !== 'character'
            && areLookupNamesEqual(selectedRef.name, ref.name),
        ),
    });
    snap.ref = { collection: ref.collection, name: ref.name, origin: { kind: 'global' } };
    return snap;
}

/**
 * Resolve a preset name against the global chat completion library only,
 * never the current character's card-bound set.  This is the slash-command
 * / generic-code lookup semantic: callers writing `/preset name=Foo`
 * expect Foo to bind to the global library entry even when a same-named
 * card-bound preset exists on the active character.
 */
function resolvePresetGlobalOnly(name) {
    const collection = 'openai';
    const cleanedName = cleanText(name);
    if (!cleanedName) return null;
    const canonical = findCanonicalNameInList(getStoredPresetNames(collection), cleanedName);
    if (!canonical) return null;
    return { collection, name: canonical, origin: { kind: 'global' } };
}

async function savePresetBody(target, body, options = {}) {
    const ref = normalizePresetRef(target, { collection: options?.collection, allowMissingName: true });
    const presetBody = safeClone(isPlainObject(body) ? body : {}, {});
    if (!ref) {
        return { ok: false, ref: null, mode: 'noop', operations: [] };
    }

    if (ref.origin?.kind === 'character') {
        const character = getContext().characters.find(c => c?.avatar === ref.origin.avatar);
        if (!character) {
            return { ok: false, ref, mode: 'character', operations: [] };
        }
        // Layer 1 strips OpenAI connection fields, applies read-spread-overlay
        // to preserve sibling luker.* subkeys, and persists via writeExtensionField.
        // Errors bubble up per the no-fallback rule; the caller sees the throw.
        const previousBody = safeClone(characterPresets.getCharacterBoundPreset(character, ref.name)?.preset || {}, {});
        await characterPresets.updateCharacterBoundPreset(character, ref.name, presetBody);
        // Persisting the card slot does not touch the runtime option cache,
        // oai_settings, or the rendered controls. Without this the saved body
        // only appears after a reload.
        const selectedRef = getSelectedPresetRef(ref.collection);
        const isSelected = selectedRef?.origin?.kind === 'character'
            && selectedRef.origin.avatar === ref.origin.avatar
            && areLookupNamesEqual(selectedRef.name, ref.name);
        if (isSelected) {
            await syncSavedCharacterBoundPreset({
                name: ref.name,
                previousBody,
                body: presetBody,
            });
        }
        const savedRef = { collection: ref.collection, name: ref.name, origin: ref.origin };
        return {
            ok: true,
            ref: savedRef,
            mode: 'character',
            operations: [],
            response: null,
            body: safeClone(presetBody, {}),
            snapshot: getStoredPresetBody(savedRef),
        };
    }

    const manager = getPresetManager(ref.collection);
    const selectedRef = getSelectedPresetRef(ref.collection);
    const shouldSelect = typeof options?.select === 'boolean'
        ? options.select
        : Boolean(
            selectedRef
            && selectedRef.origin?.kind !== 'character'
            && areLookupNamesEqual(selectedRef.name, ref.name),
        );
    const isNewPreset = !manager || manager.findPreset?.(ref.name, { origin: 'global' }) === undefined;
    const saveResult = await persistPreset({
        apiId: ref.collection,
        name: ref.name,
        preset: presetBody,
        invalidateList: isNewPreset,
    });

    if (!saveResult.ok) {
        return {
            ok: false,
            ref,
            mode: saveResult.mode,
            operations: safeClone(saveResult.operations || [], []),
            response: saveResult.response || null,
            body: null,
        };
    }

    const savedName = cleanText(saveResult?.data?.name || ref.name);
    manager?.updateList?.(savedName, presetBody, { select: shouldSelect });
    return {
        ok: true,
        ref: { collection: ref.collection, name: savedName, origin: { kind: 'global' } },
        mode: saveResult.mode,
        operations: safeClone(saveResult.operations || [], []),
        response: saveResult.response || null,
        body: safeClone(presetBody, {}),
        snapshot: getStoredPresetBody({ collection: ref.collection, name: savedName, origin: { kind: 'global' } }),
    };
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function parseExtensionPathSegments(path) {
    if (Array.isArray(path)) {
        return path.map(seg => String(seg)).filter(Boolean);
    }
    const cleanPath = cleanText(path);
    return cleanPath ? cleanPath.split('.').filter(Boolean) : [];
}

function getExtensionPathValue(extensions, path) {
    const root = isPlainObject(extensions) ? extensions : {};
    const segments = parseExtensionPathSegments(path);
    if (segments.length === 0) {
        return root;
    }
    let current = root;
    for (const seg of segments) {
        if (FORBIDDEN_PATH_SEGMENTS.has(seg) || current == null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, seg)) {
            return null;
        }
        current = current[seg];
    }
    return current === undefined ? null : current;
}

function setExtensionPathValue(extensions, path, value) {
    const segments = parseExtensionPathSegments(path);
    if (segments.length === 0) {
        return safeClone(value, value);
    }
    const root = isPlainObject(extensions) ? safeClone(extensions, {}) : {};
    let current = root;
    for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i];
        if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
            throw new Error(`Invalid preset extension path segment: ${seg}`);
        }
        if (!isPlainObject(current[seg])) {
            current[seg] = {};
        }
        current = current[seg];
    }
    const leaf = segments[segments.length - 1];
    if (FORBIDDEN_PATH_SEGMENTS.has(leaf)) {
        throw new Error(`Invalid preset extension path segment: ${leaf}`);
    }
    current[leaf] = safeClone(value, value);
    return root;
}

function readPresetExtensions(target = null, path = '') {
    const ref = normalizePresetRef(target);
    if (!ref) {
        return null;
    }

    if (ref.origin?.kind === 'character') {
        const character = getContext().characters.find(c => c?.avatar === ref.origin.avatar);
        if (!character) {
            return null;
        }
        const hit = characterPresets.getCharacterBoundPreset(character, ref.name);
        if (!hit) {
            return null;
        }
        const selectedRef = getSelectedPresetRef(ref.collection);
        const isSelected = Boolean(
            selectedRef?.origin?.kind === 'character'
            && selectedRef.origin.avatar === ref.origin.avatar
            && areLookupNamesEqual(selectedRef.name, ref.name),
        );
        const sourceExtensions = isSelected && ref.collection === 'openai' && isPlainObject(oai_settings?.extensions)
            ? oai_settings.extensions
            : hit.preset?.extensions;
        const value = getExtensionPathValue(sourceExtensions, path);
        return value === null || value === undefined
            ? null
            : safeClone(value, value);
    }

    const manager = getPresetManager(ref.collection);
    const value = manager?.readPresetExtensionField?.({
        name: ref.name,
        path: Array.isArray(path) ? path.slice() : cleanText(path),
        origin: ref.origin,
    });
    return value === null || value === undefined
        ? null
        : safeClone(value, value);
}

async function writePresetExtensions(target = null, path = '', value = null) {
    const ref = normalizePresetRef(target);
    if (!ref) {
        return false;
    }

    if (ref.origin?.kind === 'character') {
        const character = getContext().characters.find(c => c?.avatar === ref.origin.avatar);
        if (!character) {
            throw new Error(`Character not found for bound preset "${ref.name}" (${ref.origin.avatar})`);
        }
        const hit = characterPresets.getCharacterBoundPreset(character, ref.name);
        if (!hit) {
            throw new Error(`Character-bound preset "${ref.name}" not found on "${ref.origin.avatar}"`);
        }
        const previousBody = safeClone(hit.preset, {});
        const nextBody = safeClone(hit.preset, {});
        nextBody.extensions = setExtensionPathValue(nextBody.extensions, path, value);
        await characterPresets.updateCharacterBoundPreset(character, ref.name, nextBody);

        const selectedRef = getSelectedPresetRef(ref.collection);
        const isSelected = Boolean(
            selectedRef?.origin?.kind === 'character'
            && selectedRef.origin.avatar === ref.origin.avatar
            && areLookupNamesEqual(selectedRef.name, ref.name),
        );
        if (isSelected) {
            await syncSavedCharacterBoundPreset({
                name: ref.name,
                previousBody,
                body: nextBody,
            });
        }
        return true;
    }

    const manager = getPresetManager(ref.collection);
    if (!manager?.writePresetExtensionField) {
        return false;
    }

    await manager.writePresetExtensionField({
        name: ref.name,
        path: Array.isArray(path) ? path.slice() : cleanText(path),
        value: safeClone(value, value),
        origin: ref.origin,
    });
    return true;
}

async function renamePresetEntry(target, newName, options = {}) {
    const nextName = cleanText(newName);
    if (!nextName) {
        throw new Error('presets.rename: newName must be a non-empty string');
    }

    const ref = normalizePresetRef(target, { collection: options?.collection });
    if (!ref || !ref.name) {
        throw new Error('presets.rename: target preset could not be resolved');
    }

    if (ref.origin?.kind === 'character') {
        const character = getContext().characters.find(c => c?.avatar === ref.origin.avatar);
        if (!character) {
            throw new Error(`presets.rename: character not found for bound preset "${ref.name}" (${ref.origin.avatar})`);
        }
        const selectedCard = getSelectedCardBoundPresetRef(ref.collection);
        const wasSelected = Boolean(
            selectedCard
            && selectedCard.origin?.avatar === ref.origin.avatar
            && areLookupNamesEqual(selectedCard.name, ref.name),
        );
        await characterPresets.renameCharacterBoundPreset(character, ref.name, nextName);
        if (ref.collection === 'openai' && String(characters[this_chid]?.avatar || '') === ref.origin.avatar) {
            const openaiMod = await import('./openai.js');
            await openaiMod.maybeApplyCharacterBoundPreset({
                preserveSelectionForSameContext: true,
                reselectOptionValue: wasSelected ? encodeCardBoundOptionValue(ref.origin.avatar, nextName) : '',
            });
        }
        return {
            ok: true,
            oldName: ref.name,
            newName: nextName,
            ref: { collection: ref.collection, name: nextName, origin: ref.origin },
        };
    }

    const manager = getPresetManager(ref.collection);
    if (!manager?.renamePreset) {
        throw new Error(`presets.rename: preset manager unavailable for collection "${ref.collection}"`);
    }

    const renamed = await manager.renamePreset(nextName, { oldName: ref.name });
    const canonicalOldName = cleanText(renamed?.oldName || ref.name);
    const canonicalNewName = cleanText(renamed?.newName || nextName);
    return {
        ok: true,
        oldName: canonicalOldName,
        newName: canonicalNewName,
        ref: { collection: ref.collection, name: canonicalNewName, origin: { kind: 'global' } },
    };
}

async function deletePresetBatch(names, options = {}) {
    const collection = normalizePresetApi(options?.collection);
    const manager = getPresetManager(collection);
    const rawItems = Array.isArray(names) ? names : [names];
    const resolvedNames = Array.from(new Set(
        rawItems
            .map((item) => {
                if (typeof item === 'string') return cleanText(item);
                if (item && typeof item === 'object') return cleanText(item.name);
                return '';
            })
            .filter(Boolean)
            .map((name) => cleanText(manager?.resolvePresetName?.(name) || name))
            .filter((name) => Boolean(name) && name !== 'gui'),
    ));

    if (!resolvedNames.length) {
        return {
            ok: true,
            status: 200,
            isReadOnly: false,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: null,
        };
    }

    const selectedName = cleanText(manager?.getSelectedPresetName?.());
    const isCharBoundSelected = manager?.getSelectedPresetOrigin?.()?.kind === 'character';
    const outcome = await deletePresetsBatch({
        apiId: collection,
        names: resolvedNames,
        undoable: options?.undoable !== false,
        getHeaders: getRequestHeaders,
        flushPendingSettingsSave,
        reconcileServerSettingsDelta,
        invalidatePresetStateCache,
        idempotencyKey: options?.idempotencyKey,
    });

    if (outcome.ok && outcome.deleted.length > 0) {
        const switchPresets = !isCharBoundSelected
            && Boolean(selectedName)
            && outcome.deleted.some((name) => areLookupNamesEqual(name, selectedName));
        manager?._removeDeletedPresetsFromLocalState?.(outcome.deleted, { switchPresets });
        if (options?.undoable === false || !outcome.undoToken) {
            for (const deletedName of outcome.deleted) {
                await eventSource.emit(event_types.PRESET_DELETED, { apiId: collection, name: deletedName });
            }
        }
    }

    return outcome;
}

async function restoreDefaultPresetEntry(target = null, options = {}) {
    const ref = normalizePresetRef(target, { collection: options?.collection, allowMissingName: true });
    if (!ref || !ref.name) {
        throw new Error('presets.restoreDefault: target preset could not be resolved');
    }
    if (ref.origin?.kind === 'character') {
        throw new Error('presets.restoreDefault: character-bound presets do not have a server default');
    }
    if (ref.name === 'gui') {
        throw new Error('presets.restoreDefault: cannot restore GUI preset');
    }

    const manager = getPresetManager(ref.collection);
    const selectedRef = getSelectedPresetRef(ref.collection);
    const shouldSelect = typeof options?.select === 'boolean'
        ? options.select
        : Boolean(
            selectedRef
            && selectedRef.origin?.kind !== 'character'
            && areLookupNamesEqual(selectedRef.name, ref.name),
        );

    await flushPendingSettingsSave();
    const headers = createIdempotencyHeaders(getRequestHeaders(), options?.idempotencyKey);
    const response = await fetch('/api/presets/restore-default', {
        method: 'POST',
        headers,
        body: JSON.stringify({ apiId: ref.collection, name: ref.name }),
    });

    if (!response.ok) {
        const errPayload = await response.json().catch(() => null);
        const error = new Error(errPayload?.error || `Failed to restore default preset (${response.status})`);
        error.status = response.status;
        if (errPayload?.code) error.code = errPayload.code;
        throw error;
    }

    const restored = await response.json();
    const restoredName = cleanText(restored?.name);
    const restoredPreset = restored?.preset;
    if (!restoredName || !isPlainObject(restoredPreset)) {
        throw new Error('Invalid response from /api/presets/restore-default');
    }

    invalidatePresetResourceReads(
        ref.collection,
        restoredName === ref.name ? [restoredName] : [ref.name, restoredName],
    );
    if (!manager || manager.findPreset?.(restoredName, { origin: 'global' }) === undefined) {
        invalidatePresetListResourceReads(ref.collection);
    }
    manager?.updateList?.(restoredName, restoredPreset, { select: false });
    if (shouldSelect) {
        const option = manager?.findPreset?.(restoredName, { origin: 'global' });
        if (option !== undefined) {
            await manager?.selectPreset?.(option);
        }
    }

    return {
        ok: true,
        ref: { collection: ref.collection, name: restoredName, origin: { kind: 'global' } },
        name: restoredName,
        preset: safeClone(restoredPreset, {}),
    };
}

function getTaskAiAssignment(taskId, ctxOverride = null) {
    return readTaskAiAssignment(taskId, ctxOverride ?? getContext());
}

function writeTaskAiAssignment(taskId, patch = {}, ctxOverride = null) {
    return writeTaskAiAssignmentImpl(taskId, patch, ctxOverride ?? getContext());
}

function pickPromptLikeFields(settings) {
    const result = {};
    const source = settings && typeof settings === 'object' ? settings : {};
    const promptLikeRegex = /(prompt|story|sequence|suffix|prefix|format|separator|jailbreak|chat_start|example|system|scenario|personality|wi_|anchor)/i;

    for (const [key, value] of Object.entries(source)) {
        if (!promptLikeRegex.test(key)) {
            continue;
        }
        if (typeof value === 'string') {
            const trimmed = cleanText(value);
            if (trimmed) {
                result[key] = trimmed;
            }
        } else if (Array.isArray(value) || (value && typeof value === 'object')) {
            result[key] = safeClone(value, {});
        } else if (typeof value === 'boolean' || typeof value === 'number') {
            result[key] = value;
        }
    }

    return result;
}

function getCompletionPromptCore(api, settings) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const apiId = normalizePresetApi(api);

    if (apiId === 'openai') {
        const keys = [
            'use_sysprompt',
            'new_chat_prompt',
            'new_group_chat_prompt',
            'new_example_chat_prompt',
            'continue_nudge_prompt',
            'impersonation_prompt',
            'assistant_prefill',
            'continue_prefill',
            'continue_postfix',
            'scenario_format',
            'personality_format',
            'wi_format',
            'group_nudge_prompt',
            'squash_system_messages',
            'prompts',
            'prompt_order',
        ];
        const core = {};
        for (const key of keys) {
            if (!Object.hasOwn(source, key)) {
                continue;
            }
            const value = source[key];
            if (typeof value === 'string') {
                core[key] = cleanText(value);
            } else if (Array.isArray(value) || (value && typeof value === 'object')) {
                core[key] = safeClone(value, {});
            } else {
                core[key] = value;
            }
        }
        return core;
    }

    return pickPromptLikeFields(source);
}

function getContextPromptCore(settings) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const keys = [
        'story_string',
        'chat_start',
        'example_separator',
        'chat_end',
        'name',
    ];
    const core = {};
    for (const key of keys) {
        if (!Object.hasOwn(source, key)) {
            continue;
        }
        core[key] = typeof source[key] === 'string'
            ? cleanText(source[key])
            : safeClone(source[key], source[key]);
    }
    return core;
}

function getInstructPromptCore(settings) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const keys = [
        'input_sequence',
        'output_sequence',
        'system_sequence',
        'system_suffix',
        'input_suffix',
        'output_suffix',
        'last_input_sequence',
        'last_output_sequence',
        'first_input_sequence',
        'first_output_sequence',
        'last_system_sequence',
        'user_alignment_message',
        'stop_sequence',
        'name',
        'enabled',
    ];
    const core = {};
    for (const key of keys) {
        if (!Object.hasOwn(source, key)) {
            continue;
        }
        core[key] = typeof source[key] === 'string'
            ? cleanText(source[key])
            : safeClone(source[key], source[key]);
    }
    return core;
}

function getReasoningPromptCore(settings) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const keys = ['prefix', 'suffix', 'separator', 'max_additions', 'name', 'enabled'];
    const core = {};
    for (const key of keys) {
        if (!Object.hasOwn(source, key)) {
            continue;
        }
        core[key] = typeof source[key] === 'string'
            ? cleanText(source[key])
            : safeClone(source[key], source[key]);
    }
    return core;
}

function normalizeLayoutRole(role) {
    const value = String(role || 'system').trim().toLowerCase();
    if (['system', 'user', 'assistant'].includes(value)) {
        return value;
    }
    return 'system';
}

function normalizeLayoutPhase(phase) {
    const value = String(phase || 'any').trim().toLowerCase();
    if (['before', 'after', 'any', '*'].includes(value)) {
        return value === '*' ? 'any' : value;
    }
    return 'any';
}

function normalizePromptLayout(layout) {
    const list = Array.isArray(layout) ? layout : [];
    return list
        .filter(item => item && typeof item === 'object')
        .map((item, index) => ({
            id: String(item.id || `entry_${index + 1}`).trim(),
            enabled: item.enabled !== false,
            order: Number.isFinite(Number(item.order)) ? Number(item.order) : index,
            role: normalizeLayoutRole(item.role),
            phase: normalizeLayoutPhase(item.phase),
            source: String(item.source || 'literal').trim().toLowerCase(),
            content: String(item.content || '').trim(),
            path: String(item.path || '').trim(),
            promptIdentifier: String(item.promptIdentifier || item.prompt_identifier || '').trim(),
            tags: Array.isArray(item.tags)
                ? item.tags.map(tag => String(tag || '').trim().toLowerCase()).filter(Boolean)
                : [],
        }))
        .sort((a, b) => a.order - b.order);
}

function getPresetPromptLayout(completionPresetSettings) {
    const source = completionPresetSettings && typeof completionPresetSettings === 'object'
        ? completionPresetSettings
        : {};
    return normalizePromptLayout(source?.extensions?.luker?.prompt_layout);
}

function getPromptCatalog(completionPresetSettings) {
    const source = completionPresetSettings && typeof completionPresetSettings === 'object'
        ? completionPresetSettings
        : {};
    const prompts = Array.isArray(source.prompts) ? source.prompts : [];
    const result = {};

    for (const prompt of prompts) {
        if (!prompt || typeof prompt !== 'object' || !prompt.identifier) {
            continue;
        }
        const identifier = String(prompt.identifier);
        result[identifier] = {
            identifier,
            name: String(prompt.name || ''),
            role: normalizeLayoutRole(prompt.role || 'system'),
            content: cleanText(prompt.content || ''),
            marker: Boolean(prompt.marker),
            systemPrompt: Boolean(prompt.system_prompt),
        };
    }

    return result;
}

function getActivePromptPresetEnvelope({
    includeCharacterCard = true,
    api = main_api,
    promptPresetName = '',
    completionPresetName = '',
    contextPresetName = '',
    instructPresetName = '',
    syspromptPresetName = '',
    reasoningPresetName = '',
    capturedContext = null,
} = {}) {
    const completionApi = normalizePresetApi(api);
    const requestedCompletionPreset = isCurrentPresetSentinel(promptPresetName)
        ? ''
        : (promptPresetName && typeof promptPresetName === 'object'
            ? promptPresetName
            : (String(promptPresetName || '').trim()
                || (isCurrentPresetSentinel(completionPresetName)
                    ? ''
                    : (completionPresetName && typeof completionPresetName === 'object'
                        ? completionPresetName
                        : String(completionPresetName || '').trim()))));
    const snapshotOptions = { strict: Boolean(capturedContext) };
    const completionPreset = getPresetSnapshot(completionApi, requestedCompletionPreset, snapshotOptions);
    const contextPreset = getPresetSnapshot('context', contextPresetName, snapshotOptions);
    const instructPreset = getPresetSnapshot('instruct', instructPresetName, snapshotOptions);
    const syspromptPreset = getPresetSnapshot('sysprompt', syspromptPresetName, snapshotOptions);
    const reasoningPreset = getPresetSnapshot('reasoning', reasoningPresetName, snapshotOptions);

    const fields = capturedContext ? capturedContext.fields : getCharacterCardFields({ chid: this_chid }) || {};
    const character = capturedContext ? capturedContext.character : characters?.[this_chid];
    const substitute = capturedContext
        ? text => substituteCapturedMacros(text, capturedContext.macroEnv)
        : substituteParams;
    const syspromptRaw = cleanText(substitute(power_user?.sysprompt?.content || ''));
    const postHistoryRaw = cleanText(substitute(power_user?.sysprompt?.post_history || ''));
    const cardSystem = cleanText(fields?.system || '');
    const cardPostHistory = cleanText(fields?.jailbreak || '');

    const syspromptEnabled = Boolean(power_user?.sysprompt?.enabled);
    const activeSystemPrompt = syspromptEnabled ? (cardSystem || syspromptRaw) : '';
    const activePostHistory = syspromptEnabled ? (cardPostHistory || postHistoryRaw) : '';
    const promptLayout = getPresetPromptLayout(completionPreset.settings);

    const envelope = {
        version: 1,
        generatedAt: Date.now(),
        mainApi: normalizePresetApi(main_api),
        completionApi,
        presetRefs: {
            completion: completionPreset.name || '',
            context: contextPreset.name || '',
            instruct: instructPreset.name || '',
            sysprompt: syspromptPreset.name || '',
            reasoning: reasoningPreset.name || '',
        },
        presetOrigins: {
            completion: completionPreset.origin ?? { kind: 'global' },
        },
        promptCore: {
            sysprompt: {
                enabled: syspromptEnabled,
                activeSystemPrompt,
                activePostHistory,
                defaultSystemPrompt: syspromptRaw,
                defaultPostHistory: postHistoryRaw,
                cardSystemPrompt: cardSystem,
                cardPostHistory,
            },
            context: getContextPromptCore(contextPreset.settings),
            instruct: getInstructPromptCore(instructPreset.settings),
            reasoning: getReasoningPromptCore(reasoningPreset.settings),
            completion: getCompletionPromptCore(completionApi, completionPreset.settings),
        },
        promptLayout,
        promptCatalog: getPromptCatalog(completionPreset.settings),
    };

    if (includeCharacterCard) {
        envelope.characterCard = {
            name: String(character?.name || ''),
            description: cleanText(fields?.description || ''),
            personality: cleanText(fields?.personality || ''),
            persona: cleanText(fields?.persona || ''),
            scenario: cleanText(fields?.scenario || ''),
            mesExamples: cleanText(fields?.mesExamples || ''),
            creatorNotes: cleanText(fields?.creatorNotes || ''),
            charDepthPrompt: cleanText(fields?.charDepthPrompt || ''),
        };
    }

    return envelope;
}

// Plugin-lane regex cooking for prompt-message arrays lives in
// lib/plugin-prompt-regex.js (applyPluginLaneRegex). The previous local
// implementation derived depth from the array position of plugin
// messages — not real chat depth — and had no way to skip messages whose
// text was already regexed upstream (chat-floor conversions). The
// dispatcher fixes both: unmarked user/assistant messages are cooked
// once with { isPluginInput: true } and no depth, marked messages pass
// through untouched, and the internal sourceFloorIndex marker is
// stripped from every returned message.

function applyPluginRegexToRuntimeWorldInfo(runtimeWorldInfo = null, applyRegex = getRegexedString) {
    if (!runtimeWorldInfo || typeof runtimeWorldInfo !== 'object') {
        return runtimeWorldInfo;
    }

    const normalized = normalizeRuntimeWorldInfo(runtimeWorldInfo);
    const applyWorldInfoRegex = (value, options = {}) => {
        const text = String(value ?? '');
        if (!text) {
            return '';
        }
        return applyRegex(text, regex_placement.WORLD_INFO, {
            isPluginInput: true,
            ...options,
        });
    };

    return normalizeRuntimeWorldInfo({
        ...normalized,
        worldInfoBeforeEntries: normalizeRuntimeWorldInfoEntries(normalized.worldInfoBeforeEntries)
            .map(item => applyWorldInfoRegex(item))
            .filter(Boolean),
        worldInfoAfterEntries: normalizeRuntimeWorldInfoEntries(normalized.worldInfoAfterEntries)
            .map(item => applyWorldInfoRegex(item))
            .filter(Boolean),
        worldInfoDepth: normalized.worldInfoDepth.map(entry => ({
            ...entry,
            entries: Array.isArray(entry?.entries)
                ? entry.entries.map(item => applyWorldInfoRegex(item, { depth: entry.depth })).filter(Boolean)
                : [],
        })),
        outletEntries: Object.fromEntries(
            Object.entries(normalized.outletEntries).map(([key, value]) => [
                key,
                Array.isArray(value) ? value.map(item => applyWorldInfoRegex(item)).filter(Boolean) : [],
            ]),
        ),
        worldInfoExamples: normalized.worldInfoExamples
            .map(example => ({
                ...example,
                content: applyWorldInfoRegex(example?.content),
            }))
            .filter(example => example.content),
        anBefore: normalized.anBefore.map(item => applyWorldInfoRegex(item)).filter(Boolean),
        anAfter: normalized.anAfter.map(item => applyWorldInfoRegex(item)).filter(Boolean),
    });
}

function invalidatePresetStateCacheForRef(options = {}) {
    return invalidatePresetStateCache({
        ...options,
        ...(options?.target !== undefined && options?.target !== null
            ? { target: composeStateTarget(normalizePresetRef(options.target, { collection: options?.collection })) }
            : {}),
    });
}

export function getPluginPromptOrderPreferredCharacterIds({ includeCharacter = true } = {}) {
    const ids = [];
    const activeId = includeCharacter ? promptManager?.activeCharacter?.id : undefined;
    const normalizedActive = String(activeId ?? '').trim();
    if (normalizedActive) {
        ids.push(normalizedActive);
    }

    // Fallbacks for migrated/legacy prompt_order snapshots.
    for (const fallbackId of ['100001', '100000']) {
        if (!ids.includes(fallbackId)) {
            ids.push(fallbackId);
        }
    }

    return ids;
}

function resolvePluginPromptOrderEntries(completionCore, { preferredCharacterIds = [] } = {}) {
    const promptOrder = Array.isArray(completionCore?.prompt_order) ? completionCore.prompt_order : [];
    const isEntry = entry => entry && typeof entry === 'object' && typeof entry.identifier === 'string';

    if (promptOrder.length === 0) {
        return [];
    }
    if (promptOrder.every(isEntry)) {
        return promptOrder;
    }

    const grouped = promptOrder
        .filter(item => item && typeof item === 'object' && Array.isArray(item.order))
        .map(item => ({
            characterId: String(item.character_id ?? '').trim(),
            order: item.order.filter(isEntry),
        }))
        .filter(item => item.order.length > 0);

    if (grouped.length === 0) {
        return [];
    }

    for (const preferredId of preferredCharacterIds.map(id => String(id ?? '').trim()).filter(Boolean)) {
        const matched = grouped.find(item => item.characterId === preferredId);
        if (matched) {
            return matched.order;
        }
    }

    const unnamed = grouped.find(item => !item.characterId);
    if (unnamed) {
        return unnamed.order;
    }

    return grouped[0].order;
}

function normalizeRuntimeWorldInfoExamples(rawExamples) {
    if (!Array.isArray(rawExamples)) {
        return [];
    }
    const normalized = [];
    for (const item of rawExamples) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const content = String(item.content ?? '').trim();
        if (!content) {
            continue;
        }
        let position = Number(wi_anchor_position.after);
        const numericPosition = Number(item.position);
        if (Number.isFinite(numericPosition)) {
            if (numericPosition === Number(wi_anchor_position.before)) {
                position = Number(wi_anchor_position.before);
            } else if (numericPosition === Number(wi_anchor_position.after)) {
                position = Number(wi_anchor_position.after);
            }
        } else {
            const textPosition = String(item.position || '').trim().toLowerCase();
            if (textPosition === 'before') {
                position = Number(wi_anchor_position.before);
            } else if (textPosition === 'after') {
                position = Number(wi_anchor_position.after);
            }
        }
        normalized.push({ position, content });
    }
    return normalized;
}

function normalizeRuntimeWorldInfoNoteEntries(rawEntries) {
    if (!Array.isArray(rawEntries)) {
        return [];
    }
    return rawEntries
        .map(entry => String(entry ?? '').trim())
        .filter(Boolean);
}

function normalizeRuntimeWorldInfoOutlets(rawOutlets) {
    if (!rawOutlets || typeof rawOutlets !== 'object') {
        return {};
    }
    const normalized = {};
    for (const [key, value] of Object.entries(rawOutlets)) {
        const outletName = String(key || '').trim();
        if (!outletName) {
            continue;
        }
        const entries = Array.isArray(value)
            ? value.map(entry => String(entry ?? '').trim()).filter(Boolean)
            : [];
        if (entries.length > 0) {
            normalized[outletName] = entries;
        }
    }
    return normalized;
}

function composeDialogueExamplesWithWorldInfo(baseExamples = '', worldInfoExamples = []) {
    const before = [];
    const after = [];
    for (const example of worldInfoExamples) {
        if (!example || typeof example !== 'object') {
            continue;
        }
        const content = String(example.content ?? '').trim();
        if (!content) {
            continue;
        }
        if (Number(example.position) === Number(wi_anchor_position.before)) {
            before.push(content);
        } else {
            after.push(content);
        }
    }
    return [before.join('\n').trim(), String(baseExamples || '').trim(), after.join('\n').trim()]
        .filter(Boolean)
        .join('\n')
        .trim();
}

function composeAuthorsNoteWithWorldInfo(authorsNote = '', anBefore = [], anAfter = []) {
    const before = normalizeRuntimeWorldInfoNoteEntries(anBefore);
    const after = normalizeRuntimeWorldInfoNoteEntries(anAfter);
    const note = String(authorsNote || '').trim();
    return [...before, note, ...after]
        .filter(Boolean)
        .join('\n')
        .trim();
}

function resolveRuntimeWorldInfoOutletPromptContent(identifier, outletEntries = {}) {
    const promptIdentifier = String(identifier || '').trim();
    if (!promptIdentifier || !outletEntries || typeof outletEntries !== 'object') {
        return '';
    }
    for (const [outletName, entries] of Object.entries(outletEntries)) {
        const generatedIdentifier = String(inject_ids.CUSTOM_WI_OUTLET(outletName) || '').replace(/\W/g, '_');
        if (generatedIdentifier !== promptIdentifier) {
            continue;
        }
        const content = Array.isArray(entries)
            ? entries.map(entry => String(entry ?? '').trim()).filter(Boolean).join('\n').trim()
            : '';
        if (content) {
            return content;
        }
    }
    return '';
}

function resolvePluginMarkerPromptContent(promptIdentifier, envelope, runtimeWorldInfo = null) {
    const marker = String(promptIdentifier || '').trim();
    switch (marker) {
        case 'charDescription':
            return String(envelope?.characterCard?.description || '').trim();
        case 'charPersonality':
            return String(envelope?.characterCard?.personality || '').trim();
        case 'scenario':
            return String(envelope?.characterCard?.scenario || '').trim();
        case 'personaDescription':
            return String(envelope?.characterCard?.persona || '').trim();
        case 'dialogueExamples':
            return composeDialogueExamplesWithWorldInfo(
                String(envelope?.characterCard?.mesExamples || ''),
                Array.isArray(runtimeWorldInfo?.worldInfoExamples) ? runtimeWorldInfo.worldInfoExamples : [],
            );
        default:
            return '';
    }
}

function normalizeRuntimeWorldInfoEntries(rawEntries) {
    return Array.isArray(rawEntries)
        ? rawEntries.map(entry => String(entry ?? '').trim()).filter(Boolean)
        : [];
}

function formatSplitPluginWorldInfoEntries(entries, completionCore) {
    const wiFormat = cleanText(completionCore?.wi_format || '');
    if (!wiFormat) {
        return [...entries];
    }

    const placeholder = wiFormat.includes('{{0}}') ? '{{0}}' : (wiFormat.includes('{0}') ? '{0}' : '');
    if (!placeholder) {
        return [wiFormat];
    }

    const placeholderCount = wiFormat.split(placeholder).length - 1;
    if (placeholderCount !== 1) {
        return [wiFormat.replaceAll(placeholder, entries.join('\n'))];
    }

    const [prefix, suffix] = wiFormat.split(placeholder);
    const lastIndex = entries.length - 1;
    return entries.map((entry, index) => `${index === 0 ? prefix : ''}${entry}${index === lastIndex ? suffix : ''}`);
}

function getPluginWorldInfoMessageContents(entries, completionCore) {
    const normalizedEntries = normalizeRuntimeWorldInfoEntries(entries);
    if (normalizedEntries.length === 0) {
        return [];
    }

    return formatSplitPluginWorldInfoEntries(normalizedEntries, completionCore).filter(Boolean);
}

function getWorldInfoRoleOrder(role) {
    switch (normalizeLayoutRole(role)) {
        case 'user':
            return 1;
        case 'assistant':
            return 2;
        case 'system':
        default:
            return 0;
    }
}

function normalizeRuntimeWorldInfoDepth(rawDepthEntries) {
    if (!Array.isArray(rawDepthEntries)) {
        return [];
    }
    const grouped = new Map();
    for (const item of rawDepthEntries) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const depth = Math.max(0, Math.floor(Number(item.depth) || 0));
        const numericRole = Number(item.role);
        let role = 'system';
        if (Number.isFinite(numericRole)) {
            if (numericRole === Number(extension_prompt_roles.USER)) {
                role = 'user';
            } else if (numericRole === Number(extension_prompt_roles.ASSISTANT)) {
                role = 'assistant';
            }
        } else {
            role = normalizeLayoutRole(item.role);
        }
        const entries = Array.isArray(item.entries)
            ? item.entries.map(entry => String(entry ?? '').trim()).filter(Boolean)
            : [];
        if (entries.length === 0) {
            continue;
        }
        const key = `${depth}:${role}`;
        const existing = grouped.get(key);
        if (existing) {
            existing.entries.push(...entries);
            continue;
        }
        grouped.set(key, { depth, role, entries: [...entries] });
    }

    return Array.from(grouped.values())
        .sort((a, b) => {
            if (a.depth !== b.depth) {
                return a.depth - b.depth;
            }
            return getWorldInfoRoleOrder(a.role) - getWorldInfoRoleOrder(b.role);
        });
}

function normalizeRuntimeWorldInfoActivatedEntries(rawEntries) {
    if (!Array.isArray(rawEntries)) return [];
    const result = [];
    for (const entry of rawEntries) {
        if (!entry || typeof entry !== 'object') continue;
        const normalized = {
            world: String(entry.world ?? '').trim(),
            comment: String(entry.comment ?? '').trim(),
            uid: entry.uid ?? null,
            position: Number.isFinite(Number(entry.position)) ? Number(entry.position) : null,
        };
        // Depth + role are only meaningful for atDepth (position=4); copy them
        // unconditionally so downstream renderers can still inspect them if
        // they want, but don't fabricate values when missing.
        if (entry.depth !== undefined && entry.depth !== null) {
            normalized.depth = Math.max(0, Math.floor(Number(entry.depth) || 0));
        }
        if (entry.role !== undefined && entry.role !== null) {
            normalized.role = entry.role;
        }
        // Outlet name for position=7 — keep so the popup can label outlets.
        if (typeof entry.outletName === 'string' && entry.outletName.trim()) {
            normalized.outletName = entry.outletName.trim();
        }
        result.push(normalized);
    }
    return result;
}

function normalizeRuntimeWorldInfo(runtimeWorldInfo = null) {
    const source = runtimeWorldInfo && typeof runtimeWorldInfo === 'object' ? runtimeWorldInfo : {};
    return {
        worldInfoBeforeEntries: normalizeRuntimeWorldInfoEntries(source.worldInfoBeforeEntries),
        worldInfoAfterEntries: normalizeRuntimeWorldInfoEntries(source.worldInfoAfterEntries),
        worldInfoDepth: normalizeRuntimeWorldInfoDepth(source.worldInfoDepth),
        outletEntries: normalizeRuntimeWorldInfoOutlets(source.outletEntries),
        worldInfoExamples: normalizeRuntimeWorldInfoExamples(source.worldInfoExamples),
        anBefore: normalizeRuntimeWorldInfoNoteEntries(source.anBefore),
        anAfter: normalizeRuntimeWorldInfoNoteEntries(source.anAfter),
        // Per-entry attribution (lorebook + comment + position) preserved
        // alongside the existing pre-formatted text buckets. Consumers that
        // need book/comment names read this; existing consumers ignore it.
        activatedEntries: normalizeRuntimeWorldInfoActivatedEntries(source.activatedEntries),
    };
}

function applyWorldInfoPostActivationHook(runtimeWorldInfo = null, postActivationHook = null) {
    const normalized = normalizeRuntimeWorldInfo(runtimeWorldInfo);
    if (typeof postActivationHook !== 'function') {
        return normalized;
    }

    const payload = {
        worldInfoBeforeEntries: [...normalized.worldInfoBeforeEntries],
        worldInfoAfterEntries: [...normalized.worldInfoAfterEntries],
        worldInfoDepth: normalized.worldInfoDepth.map(entry => ({
            depth: Math.max(0, Math.floor(Number(entry?.depth) || 0)),
            role: normalizeLayoutRole(entry?.role),
            entries: Array.isArray(entry?.entries) ? entry.entries.map(item => String(item ?? '').trim()).filter(Boolean) : [],
        })),
        outletEntries: Object.fromEntries(
            Object.entries(normalized.outletEntries).map(([key, value]) => [key, Array.isArray(value) ? [...value] : []]),
        ),
        worldInfoExamples: normalized.worldInfoExamples.map(example => ({
            position: Number(example?.position),
            content: String(example?.content ?? '').trim(),
        })),
        anBefore: [...normalized.anBefore],
        anAfter: [...normalized.anAfter],
        // Pass the activated-entry attribution through so post-hooks that
        // re-shape the payload (e.g. rewriteDepthWorldInfoToAfter) don't
        // drop the per-entry book / comment data.
        activatedEntries: normalized.activatedEntries.map(entry => ({ ...entry })),
    };

    try {
        const hookResult = postActivationHook(payload);
        if (hookResult && typeof hookResult === 'object') {
            return normalizeRuntimeWorldInfo({ ...payload, ...hookResult });
        }
        return normalizeRuntimeWorldInfo(payload);
    } catch (error) {
        console.warn('[LUKER] world-info postActivationHook failed', error);
        return normalized;
    }
}

function mergeWorldInfoDepthIntoMessages(messages, worldInfoDepthEntries) {
    const base = Array.isArray(messages)
        ? messages.map(message => ({ ...message }))
        : [];
    const depthEntries = Array.isArray(worldInfoDepthEntries) ? worldInfoDepthEntries : [];
    if (depthEntries.length === 0) {
        return base;
    }

    const depthGroups = new Map();
    for (const entry of depthEntries) {
        const depth = Math.max(0, Math.floor(Number(entry?.depth) || 0));
        const role = normalizeLayoutRole(entry?.role);
        const content = Array.isArray(entry?.entries)
            ? entry.entries.map(line => String(line ?? '').trim()).filter(Boolean).join('\n').trim()
            : '';
        if (!content) {
            continue;
        }
        const group = depthGroups.get(depth) || { system: '', user: '', assistant: '' };
        const existing = String(group[role] || '').trim();
        group[role] = existing ? `${existing}\n${content}` : content;
        depthGroups.set(depth, group);
    }

    let totalInserted = 0;
    const orderedDepths = Array.from(depthGroups.keys()).sort((a, b) => a - b);
    for (const depth of orderedDepths) {
        const group = depthGroups.get(depth);
        const roleMessages = ['system', 'user', 'assistant']
            .map(role => ({ role, content: String(group?.[role] || '').trim() }))
            .filter(item => item.content)
            .map(item => ({ role: item.role, content: item.content }));
        if (roleMessages.length === 0) {
            continue;
        }
        const reverseInsertionIndex = Math.min(depth + totalInserted, base.length);
        const insertionIndex = Math.max(0, base.length - reverseInsertionIndex);
        base.splice(insertionIndex, 0, ...roleMessages);
        totalInserted += roleMessages.length;
    }

    return base;
}

function normalizeScriptInjectRole(role) {
    const value = Number(role);
    if (value === extension_prompt_roles.USER) {
        return 'user';
    }
    if (value === extension_prompt_roles.ASSISTANT) {
        return 'assistant';
    }
    return 'system';
}

function canUseScriptInjectPrompt(prompt) {
    if (!prompt || typeof prompt !== 'object') {
        return false;
    }
    const value = String(prompt.value ?? '').trim();
    if (!value) {
        return false;
    }
    if (typeof prompt.filter !== 'function') {
        return true;
    }
    try {
        const passed = prompt.filter();
        if (passed && typeof passed.then === 'function') {
            return true;
        }
        return Boolean(passed);
    } catch {
        return false;
    }
}

export function collectScriptInjectPromptFields({ substitute = substituteParams } = {}) {
    const injectEntries = Object.entries(extension_prompts || {})
        .filter(([key]) => String(key || '').startsWith('script_inject_'))
        .sort(([a], [b]) => String(a).localeCompare(String(b)))
        .map(([, prompt]) => prompt)
        .filter(canUseScriptInjectPrompt);
    if (injectEntries.length === 0) {
        return {
            before: '',
            after: '',
            depthEntries: [],
        };
    }

    const resolveScriptInjectText = (prompt) => {
        const trimmed = String(prompt?.value ?? '').trim();
        if (!trimmed) {
            return '';
        }
        return isExtensionPromptSubstituted(prompt) ? trimmed : substitute(trimmed);
    };

    const before = injectEntries
        .filter(prompt => Number(prompt?.position) === extension_prompt_types.BEFORE_PROMPT)
        .map(resolveScriptInjectText)
        .filter(Boolean)
        .join('\n')
        .trim();
    const after = injectEntries
        .filter(prompt => Number(prompt?.position) === extension_prompt_types.IN_PROMPT)
        .map(resolveScriptInjectText)
        .filter(Boolean)
        .join('\n')
        .trim();

    const depthGroups = new Map();
    for (const prompt of injectEntries) {
        if (Number(prompt?.position) !== extension_prompt_types.IN_CHAT) {
            continue;
        }
        const content = resolveScriptInjectText(prompt);
        if (!content) {
            continue;
        }
        const depth = Math.max(0, Math.floor(Number(prompt?.depth) || 0));
        const role = normalizeScriptInjectRole(prompt?.role);
        const key = `${depth}:${role}`;
        const group = depthGroups.get(key) || { depth, role, entries: [] };
        group.entries.push(content);
        depthGroups.set(key, group);
    }

    return {
        before,
        after,
        depthEntries: Array.from(depthGroups.values())
            .map(group => ({
                depth: group.depth,
                role: group.role,
                entries: group.entries,
            }))
            .filter(group => Array.isArray(group.entries) && group.entries.length > 0),
    };
}

function resolveRuntimeWorldInfoForPromptAssembly(runtimeWorldInfo = null, {
    applyPluginRegex = false, applyRegex = getRegexedString,
} = {}) {
    const normalized = runtimeWorldInfo && typeof runtimeWorldInfo === 'object'
        ? normalizeRuntimeWorldInfo(runtimeWorldInfo)
        : normalizeRuntimeWorldInfo({
            ...getActiveWorldInfoPromptFields(),
            worldInfoDepth: [],
        });
    if (!applyPluginRegex) {
        return normalized;
    }
    return applyPluginRegexToRuntimeWorldInfo(normalized, applyRegex);
}

function normalizeWorldInfoSourceMessages(messages) {
    if (!Array.isArray(messages)) {
        return [];
    }
    const normalized = [];
    for (const message of messages) {
        if (!message || typeof message !== 'object') {
            continue;
        }
        const hasChatShape = Object.hasOwn(message, 'mes') || Object.hasOwn(message, 'is_user') || Object.hasOwn(message, 'is_system');
        // Chat-shaped messages carry their role in `is_user` / `is_system`;
        // an absent `role` must not default to 'system', or every real chat
        // message gets filtered out below as a system message.
        const hasRole = Object.hasOwn(message, 'role') && String(message.role ?? '').trim() !== '';
        const role = hasRole ? normalizeLayoutRole(message.role) : (hasChatShape ? '' : 'system');
        const text = hasChatShape
            ? String(message.mes ?? message.content ?? message.text ?? '').trim()
            : String(message.content ?? message.text ?? '').trim();
        if (!text) {
            continue;
        }
        const isUser = hasChatShape
            ? Boolean(message.is_user) || role === 'user'
            : role === 'user';
        const isSystem = hasChatShape
            ? Boolean(message.is_system) || role === 'system'
            : role === 'system';
        let speaker = String(message.name || '').trim();
        if (!speaker) {
            if (isUser) {
                speaker = String(name1 || 'User');
            } else if (!isSystem) {
                speaker = String(name2 || 'Assistant');
            }
        }
        normalized.push({
            name: speaker,
            is_user: isUser,
            is_system: isSystem,
            mes: text,
        });
    }
    return normalized;
}

async function resolveWorldInfoForMessages(messages = [], {
    type = 'quiet',
    maxContext = undefined,
    includeNames = true,
    globalScanData = undefined,
    fallbackToCurrentChat = true,
    postActivationHook = null,
    dryRun = false,
    isolated = false,
    substitute = substituteParams,
    applyRegex = getRegexedString,
    throwOnError = false,
} = {}) {
    const sourceMessages = Array.isArray(messages) && messages.length > 0
        ? messages
        : (fallbackToCurrentChat ? (Array.isArray(chat) ? chat : []) : []);
    const coreChat = normalizeWorldInfoSourceMessages(sourceMessages)
        .filter(item => !item.is_system);
    if (coreChat.length === 0) {
        return normalizeRuntimeWorldInfo();
    }

    const request = {
        coreChat,
        type: String(type || 'quiet'),
        includeNames: includeNames !== false,
        dryRun,
        isolated,
        substitute,
        applyRegex,
    };
    const maxContextValue = Number(maxContext);
    if (Number.isFinite(maxContextValue) && maxContextValue > 0) {
        request.maxContext = Math.floor(maxContextValue);
    }
    if (globalScanData && typeof globalScanData === 'object') {
        request.globalScanData = globalScanData;
    }

    try {
        const resolution = await simulateWorldInfoActivation(request);
        return applyWorldInfoPostActivationHook({
            worldInfoBeforeEntries: Array.isArray(resolution?.worldInfoBeforeEntries) ? resolution.worldInfoBeforeEntries : [],
            worldInfoAfterEntries: Array.isArray(resolution?.worldInfoAfterEntries) ? resolution.worldInfoAfterEntries : [],
            worldInfoDepth: Array.isArray(resolution?.worldInfoDepth) ? resolution.worldInfoDepth : [],
            outletEntries: resolution?.outletEntries && typeof resolution.outletEntries === 'object' ? resolution.outletEntries : {},
            worldInfoExamples: Array.isArray(resolution?.worldInfoExamples) ? resolution.worldInfoExamples : [],
            anBefore: Array.isArray(resolution?.anBefore) ? resolution.anBefore : [],
            anAfter: Array.isArray(resolution?.anAfter) ? resolution.anAfter : [],
            // Pass raw activated entries through so the popup can show
            // per-entry lorebook + comment attribution. See
            // public/scripts/iteration-library/simulation-review/wi-hits.js
            // for the consumer.
            activatedEntries: Array.isArray(resolution?.activatedEntries) ? resolution.activatedEntries : [],
        }, postActivationHook);
    } catch (error) {
        if (throwOnError) throw error;
        console.warn('[LUKER] resolveWorldInfoForMessages failed', error);
        return normalizeRuntimeWorldInfo();
    }
}

function buildPluginMessagesFromPromptOrder(completionCore, envelope, normalizedMessages, runtimeWorldInfo = null, promptContext = null) {
    const substitute = promptContext
        ? text => substituteCapturedMacros(text, promptContext.macroEnv)
        : substituteParams;
    const applyRegex = promptContext
        ? (text, placement, options) => getRegexedString(text, placement, {
            ...options, scripts: promptContext.regexScripts, substitute, isolated: true,
        })
        : getRegexedString;
    const prompts = Array.isArray(completionCore?.prompts) ? completionCore.prompts : [];
    const promptMap = new Map(prompts
        .filter(prompt => prompt && typeof prompt === 'object' && typeof prompt.identifier === 'string')
        .map(prompt => [String(prompt.identifier), prompt]));
    const orderEntries = resolvePluginPromptOrderEntries(completionCore, {
        preferredCharacterIds: promptContext?.preferredCharacterIds ?? getPluginPromptOrderPreferredCharacterIds(),
    });
    if (orderEntries.length === 0) {
        return null;
    }

    const result = [];
    let historyInjected = false;
    const runtimePromptFields = resolveRuntimeWorldInfoForPromptAssembly(runtimeWorldInfo, { applyPluginRegex: true, applyRegex });
    const scriptInjectFields = promptContext?.scriptInjectFields ?? collectScriptInjectPromptFields();
    const mergedWorldInfoDepth = [
        ...(Array.isArray(runtimePromptFields.worldInfoDepth) ? runtimePromptFields.worldInfoDepth : []),
        ...scriptInjectFields.depthEntries,
    ];
    const historyMessages = mergeWorldInfoDepthIntoMessages(normalizedMessages, mergedWorldInfoDepth);
    const worldInfoBeforeEntries = [
        ...normalizeRuntimeWorldInfoEntries(scriptInjectFields.before ? [scriptInjectFields.before] : []),
        ...normalizeRuntimeWorldInfoEntries(runtimePromptFields.worldInfoBeforeEntries),
    ];
    const worldInfoAfterEntries = [
        ...normalizeRuntimeWorldInfoEntries(runtimePromptFields.worldInfoAfterEntries),
        ...normalizeRuntimeWorldInfoEntries(scriptInjectFields.after ? [scriptInjectFields.after] : []),
    ];

    for (const entry of orderEntries) {
        if (!entry || entry.enabled === false) {
            continue;
        }

        const identifier = String(entry.identifier || '').trim();
        if (!identifier) {
            continue;
        }

        const prompt = promptMap.get(identifier);
        if (!prompt || prompt.plugin_extra === true) {
            continue;
        }

        if (identifier === 'worldInfoBefore' || identifier === 'worldInfoAfter') {
            const messageContents = getPluginWorldInfoMessageContents(
                identifier === 'worldInfoBefore' ? worldInfoBeforeEntries : worldInfoAfterEntries,
                completionCore,
            );
            if (messageContents.length > 0) {
                result.push(...messageContents.map(content => ({ role: 'system', content })));
            }
            continue;
        }

        if (identifier === 'chatHistory') {
            historyInjected = true;
            result.push(...historyMessages);
            continue;
        }

        let content = '';
        if (prompt.marker === true) {
            content = resolvePluginMarkerPromptContent(identifier, envelope, runtimePromptFields);
        } else {
            content = String(substitute(prompt.content || '')).trim();
        }

        if (identifier === 'authorsNote') {
            content = composeAuthorsNoteWithWorldInfo(
                content,
                runtimePromptFields.anBefore,
                runtimePromptFields.anAfter,
            );
        }

        if (!content) {
            content = resolveRuntimeWorldInfoOutletPromptContent(identifier, runtimePromptFields.outletEntries);
        }

        if (!content) {
            continue;
        }

        const role = normalizeLayoutRole(prompt.role || (prompt.system_prompt ? 'system' : 'user'));
        result.push({ role, content });
    }

    if (!historyInjected && historyMessages.length > 0) {
        result.push(...historyMessages);
    }

    return result;
}

function formatPromptPresetEnvelope(envelope, { label = 'LUKER_PRESET_ENVELOPE' } = {}) {
    const resolved = envelope && typeof envelope === 'object'
        ? envelope
        : getActivePromptPresetEnvelope();
    return `[[${label}]]\n${JSON.stringify(resolved)}`;
}

function getActivePromptLayout(options = {}) {
    const envelope = getActivePromptPresetEnvelope(options);
    return normalizePromptLayout(envelope?.promptLayout);
}

function buildPresetAwarePromptMessages({
    taskSystem = '',
    taskUser = '',
    messages = [],
    envelope = null,
    envelopeOptions = {},
    promptPresetName = '',
    runtimeWorldInfo = null,
    promptContext = null,
} = {}) {
    const normalizedMessages = normalizePromptMessages(messages);
    const resolvedEnvelopeOptions = envelopeOptions && typeof envelopeOptions === 'object'
        ? { ...envelopeOptions }
        : {};
    const selectedPromptPresetName = promptPresetName && typeof promptPresetName === 'object'
        ? promptPresetName
        : String(promptPresetName || '').trim();
    if (selectedPromptPresetName && !resolvedEnvelopeOptions.promptPresetName && !resolvedEnvelopeOptions.completionPresetName) {
        resolvedEnvelopeOptions.promptPresetName = selectedPromptPresetName;
    }
    const resolvedEnvelope = envelope && typeof envelope === 'object'
        ? envelope
        : getActivePromptPresetEnvelope(resolvedEnvelopeOptions);

    // Backward compatibility: convert taskSystem/taskUser to messages if caller still uses legacy fields.
    const taskSystemText = String(taskSystem || '').trim();
    const taskUserText = String(taskUser || '').trim();
    if (normalizedMessages.length === 0) {
        if (taskSystemText) {
            normalizedMessages.push({ role: 'system', content: taskSystemText });
        }
        if (taskUserText) {
            normalizedMessages.push({ role: 'user', content: taskUserText });
        }
    }

    const applyRegex = promptContext
        ? (text, placement, options) => getRegexedString(text, placement, {
            ...options,
            scripts: promptContext.regexScripts,
            substitute: (value, args) => substituteCapturedMacros(value, promptContext.macroEnv, args),
            isolated: true,
        })
        : getRegexedString;
    const pluginRegexMessages = applyPluginLaneRegex(normalizedMessages, { applyRegex });

    const orderedMessages = buildPluginMessagesFromPromptOrder(
        resolvedEnvelope?.promptCore?.completion,
        resolvedEnvelope,
        pluginRegexMessages,
        runtimeWorldInfo,
        promptContext,
    );
    if (Array.isArray(orderedMessages)) {
        return orderedMessages;
    }

    throw new Error('Prompt preset assembly failed: no valid prompt_order for plugin message construction.');
}

function buildGenerateTaskSenders() {
    return {
        sendOpenAIRequest,
        generateHorde,
        getKoboldGenerationData,
        getNovelGenerationData,
        getTextGenGenerationData,
        getGenerateUrl,
        getRequestHeaders,
        fetchImpl: globalThis.fetch.bind(globalThis),
        getKoboldRuntime: () => ({
            kai_settings,
            koboldai_settings,
            koboldai_setting_names,
            amount_gen,
            max_context,
        }),
        getNovelRuntime: () => ({
            nai_settings,
            novelai_settings,
            novelai_setting_names,
            amount_gen,
        }),
        // Snapshot the OpenAI preset registry so generate-task can decide
        // streaming transport from the preset the caller named (or the
        // currently selected chat-completion preset if `llmPresetName` is
        // empty). Generation params are read off the named preset here;
        // unnamed callers fall through to `oai_settings.stream_openai`.
        getOpenAiRuntime: () => ({
            oai_settings,
            openai_settings,
            openai_setting_names,
        }),
        ensurePresetHydrated: async (apiId, presetName, options) => {
            const pm = getPresetManager(apiId);
            return pm ? await pm.ensurePresetHydrated(presetName, options) : null;
        },
    };
}

function buildOpenAIContextNamespace() {
    const namespace = {
        get proxies() { return proxies; },
        ZAI_ENDPOINT,
        stripPresetConnectionFields: stripOpenAIConnectionFieldsFromPreset,
        savePreset: saveOpenAIPreset,
        applyByName: applyPresetByName,
        hasUnsavedChanges: hasUnsavedOpenAIPresetChanges,
        get settingNames() { return openai_setting_names; },
        get promptManager() { return promptManager; },
    };
    // Keep `settings` non-enumerable so generic context enumeration or
    // serialization does not walk lazy-hydrated OpenAI preset slots.
    Object.defineProperty(namespace, 'settings', {
        get() { return openai_settings; },
        enumerable: false,
        configurable: true,
    });
    return namespace;
}

/**
 * 统一解析后台辅助任务（auxiliary）与主笔任务（main）的模型连接与提示词预设。
 *
 * - role === 'auxiliary'：按「单任务覆写 → 插件默认 → 回退项 → 全局后台辅助模型 → 当前主对话」解析连接；
 *   预设按「单任务覆写 → 插件默认 → 回退项 → 全局后台预设覆写 → 官方内置预设（默认 plugin-only）」解析，彻底避免留空误吃主 RP 预设。
 * - role === 'main'：按「单任务覆写 → 插件默认 → 当前主对话（或指定的 defaultBuiltin）」解析，不吃全局后台辅助模型。
 *
 * @param {object} [options]
 * @param {'auxiliary'|'main'} [options.role='auxiliary']
 * @param {string} [options.ownConnection='']
 * @param {string} [options.ownPreset='']
 * @param {string} [options.pluginConnection='']
 * @param {string} [options.pluginPreset='']
 * @param {string} [options.fallbackConnection='']
 * @param {string} [options.fallbackPreset='']
 * @param {string} [options.defaultBuiltin]
 * @returns {{ apiPresetName: string, llmPresetName: string, connectionSource: string, presetSource: string }}
 */
export function resolveTaskAi({
    role = 'auxiliary',
    ownConnection = '',
    ownPreset = '',
    pluginConnection = '',
    pluginPreset = '',
    fallbackConnection = '',
    fallbackPreset = '',
    defaultBuiltin,
} = {}) {
    const ownConn = cleanText(ownConnection);
    const pluginConn = cleanText(pluginConnection);
    const fbConn = cleanText(fallbackConnection);
    const ownPre = cleanText(ownPreset);
    const pluginPre = cleanText(pluginPreset);
    const fbPre = cleanText(fallbackPreset);
    const resolveExplicitPreset = (raw, fallbackId = BUILTIN_PRESET_IDS.pluginOnly) => (
        isCurrentPresetSentinel(raw)
            ? ''
            : resolvePluginPresetRef(raw, { defaultBuiltin: fallbackId })
    );

    if (role === 'main') {
        const mainDefaultBuiltin = cleanText(defaultBuiltin);
        const mainFallbackId = mainDefaultBuiltin || BUILTIN_PRESET_IDS.agentDirector;
        let apiPresetName = '';
        let connectionSource = 'main';
        if (ownConn) {
            apiPresetName = ownConn;
            connectionSource = 'own';
        } else if (pluginConn) {
            apiPresetName = pluginConn;
            connectionSource = 'plugin';
        }

        let llmPresetName = mainDefaultBuiltin
            ? resolvePluginPresetRef('', { defaultBuiltin: mainDefaultBuiltin })
            : '';
        let presetSource = mainDefaultBuiltin ? 'builtin' : 'main';
        if (ownPre) {
            llmPresetName = resolveExplicitPreset(ownPre, mainFallbackId);
            presetSource = 'own';
        } else if (pluginPre) {
            llmPresetName = resolveExplicitPreset(pluginPre, mainFallbackId);
            presetSource = 'plugin';
        }

        return { apiPresetName, llmPresetName, connectionSource, presetSource };
    }

    const cm = extension_settings?.connectionManager;
    const globalConn = cleanText(cm?.auxiliaryProfile);
    const globalPre = cleanText(cm?.auxiliaryPreset);
    const auxDefaultBuiltin = cleanText(defaultBuiltin) || BUILTIN_PRESET_IDS.pluginOnly;

    let apiPresetName = '';
    let connectionSource = 'main';
    if (ownConn) {
        apiPresetName = ownConn;
        connectionSource = 'own';
    } else if (pluginConn) {
        apiPresetName = pluginConn;
        connectionSource = 'plugin';
    } else if (fbConn) {
        apiPresetName = fbConn;
        connectionSource = 'fallback';
    } else if (globalConn) {
        apiPresetName = globalConn;
        connectionSource = 'global';
    }

    let llmPresetName = resolvePluginPresetRef('', { defaultBuiltin: auxDefaultBuiltin });
    let presetSource = 'builtin';
    if (ownPre) {
        llmPresetName = resolveExplicitPreset(ownPre, auxDefaultBuiltin);
        presetSource = 'own';
    } else if (pluginPre) {
        llmPresetName = resolveExplicitPreset(pluginPre, auxDefaultBuiltin);
        presetSource = 'plugin';
    } else if (fbPre) {
        llmPresetName = resolveExplicitPreset(fbPre, auxDefaultBuiltin);
        presetSource = 'fallback';
    } else if (globalPre) {
        llmPresetName = resolveExplicitPreset(globalPre, auxDefaultBuiltin);
        presetSource = 'global';
    }

    return { apiPresetName, llmPresetName, connectionSource, presetSource };
}

/**
 * Registers a Custom provider for the extension the call comes from.
 * The owner is always read from the call stack and cannot be supplied: it is what the interface shows as the
 * provider's origin, and what removes the provider when the extension is disabled.
 * @param {string} providerId Short stable slug of the provider
 * @param {import('./custom-providers.js').CustomProviderDefinition} definition Provider definition
 * @returns {import('./custom-providers.js').Registration} Registration handle
 */
function registerCustomProviderFromContext(providerId, definition, ...rest) {
    if (rest.length) {
        throw new Error('register() takes a provider ID and a definition. The owning extension is detected, not passed.');
    }
    const owner = getCallingExtensionId();
    if (!owner) {
        throw new Error('A Custom provider can only be registered from an extension.');
    }
    return registerCustomProvider(owner, providerId, definition);
}

export function getContext() {
    return {
        /**
         * Custom providers: lets an extension add a named provider on top of the Custom (OpenAI-compatible) connection.
         * @type {import('./custom-providers.js').CustomProvidersApi}
         */
        customProviders: { apiVersion: CUSTOM_PROVIDER_API_VERSION, register: registerCustomProviderFromContext, get: getCustomProvider, list: listCustomProviders, select: selectCustomProvider, active: getActiveCustomProviderId, controls: CUSTOM_PROVIDER_CONTROLS },
        /**
         * Keyed provider requests: lets an extension call the API of a provider with a key the user saved for its host.
         * The key stays on the server.
         */
        providerRequests: { apiVersion: PROVIDER_REQUEST_API_VERSION, send: sendProviderRequest, hasKey: hasProviderKey, getKeyName: getProviderKeyName, createKeyButton: createProviderKeyButton },
        accountStorage,
        get chat() { return chat; },
        get characters() { return getCharacterArrayApiProxy(characters); },
        get groups() { return groups; },
        get name1() { return name1; },
        get name2() { return name2; },
        get characterId() { return this_chid; },
        get groupId() { return selected_group; },
        get chatId() {
            return selected_group
                ? groups.find(x => x.id == selected_group)?.chat_id
                : (characters[this_chid]?.chat);
        },
        getCurrentChatId,
        getRequestHeaders,
        reloadCurrentChat,
        renameChat,
        closeCurrentChat,
        doNewChat,
        getPastCharacterChats,
        deleteCharacterChat: deleteCharacterChatByName,
        saveSettingsDebounced,
        // Regex runtime & script API. Extensions and CardApp helpers consume
        // regex capabilities exclusively through `getContext().regex` rather
        // than importing `extensions/regex/engine.js` directly (which would
        // pull `public/script.js` and its DOM bootstrap chain into isolated
        // environments and couple plugins to internal engine paths).
        //
        //For READING chat floors as cooked prompt-ready records, prefer
        // `readPluginFloors` below over hand-rolling a chat walk — it
        // already routes every floor through the plugin regex lane with real depths.
        regex: {
            applyRegex: regexEngine.getRegexedString,
            runRegexScript: regexEngine.runRegexScript,
            placement: regexEngine.regex_placement,
            substituteFindRegex: regexEngine.substitute_find_regex,
            SCRIPT_TYPES: regexEngine.SCRIPT_TYPES,
            registerRegexProvider: regexEngine.registerRegexProvider,
            registerManagedRegexProvider: regexEngine.registerManagedRegexProvider,
            unregisterRegexProvider: regexEngine.unregisterRegexProvider,
            getScripts: regexEngine.getRegexScripts,
            getScriptsByType: regexEngine.getScriptsByType,
            saveScriptsByType: regexEngine.saveScriptsByType,
            isScopedAllowed: regexEngine.isScopedAllowed,
            setScopedAllowed: regexEngine.setScopedAllowed,
            isPresetAllowed: regexEngine.isPresetAllowed,
            setPresetAllowed: regexEngine.setPresetAllowed,
            isScriptPaused: regexEngine.isScriptPaused,
            refreshPanel: regexEngine.refreshPanel,
            testScript: regexEngine.testScript,
            getPluginLanes: regexEngine.getPluginLanes,
            omitLegacyPluginScope: regexEngine.omitLegacyPluginScope,
            normalizePluginScriptRecord: regexEngine.normalizePluginScriptRecord,
        },
        aiBridge: {
            getTabId: getAiBridgeTabId,
            isConnected: isAiBridgeConnected,
            flushPendingWrites: flushAiBridgePendingWrites,
            connect: connectAiBridge,
        },
        // Chat floor accessor for plugin LLM requests (lib/plugin-floors.js):
        // walks the current chat once, cooks each floor through the plugin
        // regex lane above with real depth-from-end, and returns records
        // with 1-based `seq` / `sourceIndex` / `depth`. Options:
        // { fromSeq, toSeq, fromDepth, toDepth, roles } (default roles
        // ['user','assistant'] also excludes is_system floors).
        // `floorRecordToTaskMessage` converts a record into a task message
        // stamped so the dispatch layer skips its own regex pass.
        readPluginFloors: (options = {}) => readPluginFloors(getContext(), options),
        floorRecordToTaskMessage,
        iterationLibrary: ITERATION_LIBRARY_API,
        runPanel: RUN_PANEL_API,
        edits: EDITS_API,
        renderLukerTabs: LUKER_TABS_API.renderLukerTabs,
        renderFieldHelpButton: FIELD_HELP_API.renderFieldHelpButton,
        showUndoToast,
        createLukerSelect,
        enhanceLukerSelect,
        syncLukerSelect,
        destroyLukerSelect,
        isLukerSelectActive,
        closeLukerSelectsIn,
        destroyLukerSelectsIn,
        enhanceLukerTagInput,
        syncLukerTagInput,
        destroyLukerTagInput,
        ui: UI_PRIMITIVES_API,
        getTaskAiAssignment,
        writeTaskAiAssignment,
        behaviorSummary: BEHAVIOR_SUMMARY_API,
        skills: skillsApi,
        imageGeneration: imageGenerationApi,
        activityGuard: ACTIVITY_GUARD_API,
        get onlineStatus() { return online_status; },
        get maxContext() { return Number(max_context); },
        get chatMetadata() { return chat_metadata; },
        // Back-compat: some third-party extensions assign `ctx.chatMetadata = obj`
        // to replace the whole metadata. The getter above made that throw
        // (TypeError: only has a getter). Route the assignment through
        // updateChatMetadata so it actually replaces module-scope `chat_metadata`.
        set chatMetadata(value) { updateChatMetadata(value, true); },
        saveMetadataDebounced,
        get streamingProcessor() { return streamingProcessor; },
        eventSource,
        eventTypes: event_types,
        generateTask,
        generateTaskStream,
        GenerateTaskError,
        resolveTaskAi,
        // Read `stream_openai` from the named chat-completion preset
        // (fallback: the currently selected preset). Plugins use this to
        // decide whether to consume chunk deltas — i.e. pick between
        // `generateTaskStream` (chunks) and `generateTask` (terminal only)
        // for the same caller-supplied `llmPresetName`. Transport
        // selection inside `generateTask` is already driven off the same
        // signal; this exposure exists so callers that *do* want to render
        // tokens live (orchestrator's run-panel, etc.) can mirror the
        // user's preset choice instead of inventing a parallel toggle.
        isStreamingPresetEnabled: (llmPresetName = '') => {
            const trimmed = isCurrentPresetSentinel(llmPresetName) ? '' : cleanText(llmPresetName);
            if (trimmed && !isAnyBuiltinPresetRefSyntax(trimmed)) {
                const cardHit = resolveCardBoundPresetEntry('openai', trimmed);
                if (cardHit && Object.hasOwn(cardHit.settings, 'stream_openai')) {
                    return Boolean(cardHit.settings.stream_openai);
                }
            }
            return resolveOpenAiStreamFlag(
                buildGenerateTaskSenders().getOpenAiRuntime?.() ?? null,
                llmPresetName,
            );
        },
        createMessageEditorHandle,
        TakeoverError,
        /** @deprecated Use addMessages() instead */
        addOneMessage,
        /** @deprecated Use deleteMessages(chat.length - 1) instead */
        deleteLastMessage,
        /** @deprecated Use deleteMessages() instead */
        deleteMessage,
        addMessages,
        updateMessages,
        deleteMessages,
        getMessage,
        getMessageCount,
        generate: Generate,
        isGenerating,
        sendStreamingRequest,
        sendGenerationRequest,
        stopGeneration,
        tokenizers,
        tokenizer_settings,
        getTextTokens,
        /** @deprecated Use getTokenCountAsync instead */
        getTokenCount,
        getTokenCountAsync,
        get extensionPrompts() { return extension_prompts; },
        setExtensionPrompt,
        updateChatMetadata,
        saveChat: saveChatConditional,
        saveChatDebounced,
        /** @deprecated Internal, use addMessages() instead */
        appendChatMessages,
        /** @deprecated Internal, use updateMessages()/deleteMessages() instead */
        patchChatMessages,
        saveChatMetadata,
        getChatState,
        getChatStateBatch,
        listChatStateNamespaces,
        patchChatState,
        updateChatState,
        deleteChatState,
        invalidateChatStateCache,
        invalidatePresetStateCache,
        createFloorState: floorStateModule.createFloorState,
        invalidateFloorStateCache,
        readFloorStateSnapshot: async (opts) => {
            const mod = await import('./floor-state.js');
            return mod.readFloorStateSnapshot(opts);
        },
        presets: {
            builtins: BUILTIN_PRESETS_API,
            list: listPresetRefs,
            getGroups: listPresetGroups,
            listDocuments: listPresetDocuments,
            readDocument: readPresetDocument,
            resolve: normalizePresetRef,
            resolveGlobalOnly: resolvePresetGlobalOnly,
            getSelected: getSelectedPresetRef,
            getLive: getLivePresetBody,
            getStored: getStoredPresetBody,
            save: savePresetBody,
            rename: renamePresetEntry,
            deleteBatch: deletePresetBatch,
            restoreDefault: restoreDefaultPresetEntry,
            readExtensions: readPresetExtensions,
            writeExtensions: writePresetExtensions,
            state: {
                get: (namespace, options = {}) => getPresetState(namespace, {
                    ...options,
                    target: composeStateTarget(normalizePresetRef(options?.target, { collection: options?.collection })),
                }),
                getBatch: (namespaces, options = {}) => getPresetStateBatch(namespaces, {
                    ...options,
                    target: composeStateTarget(normalizePresetRef(options?.target, { collection: options?.collection })),
                }),
                list: listPresetStateNamespaces,
                patch: (namespace, operations, options = {}) => patchPresetState(namespace, operations, {
                    ...options,
                    target: composeStateTarget(normalizePresetRef(options?.target, { collection: options?.collection })),
                }),
                update: (namespace, updater, options = {}) => updatePresetState(namespace, updater, {
                    ...options,
                    target: composeStateTarget(normalizePresetRef(options?.target, { collection: options?.collection })),
                }),
                delete: (namespace, options = {}) => deletePresetState(namespace, {
                    ...options,
                    target: composeStateTarget(normalizePresetRef(options?.target, { collection: options?.collection })),
                }),
                deleteAll: (target = null) => deleteAllPresetState(composeStateTarget(normalizePresetRef(target))),
                rename: (sourceTarget, targetTarget) => renamePresetStateTarget(
                    composeStateTarget(normalizePresetRef(sourceTarget)),
                    composeStateTarget(normalizePresetRef(targetTarget)),
                ),
                invalidateCache: invalidatePresetStateCacheForRef,
            },
        },
        character: {
            rename: (name = null, options = {}) => renameCharacter(name, options),
            delete: (characterKey, options = {}) => deleteCharacter(characterKey, options),
            updateFields: updateCharacterFields,
            presets: {
                list: characterPresets.listCharacterBoundPresets,
                get: characterPresets.getCharacterBoundPreset,
                add: characterPresets.addCharacterBoundPreset,
                update: characterPresets.updateCharacterBoundPreset,
                remove: characterPresets.removeCharacterBoundPreset,
                setDefault: characterPresets.setCharacterBoundDefault,
                resolveByName: characterPresets.resolveCharacterBoundPresetByName,
                rename: characterPresets.renameCharacterBoundPreset,
                clearAll: characterPresets.clearAllCharacterBoundPresets,
            },
        },
        connectionProfiles: {
            list: getChatCompletionConnectionProfiles,
            /** @deprecated Use generateTask({ apiPresetName }) instead. Will be removed in a future release. */
            resolve: resolveChatCompletionRequestProfile,
            embedding: {
                list: listEmbeddingProfiles,
                getById: getEmbeddingProfileById,
                upsert: upsertEmbeddingProfile,
            },
            rerank: {
                list: listRerankProfiles,
                getById: getRerankProfileById,
                upsert: upsertRerankProfile,
            },
        },
        createRawPrompt,
        get generateTaskSenders() { return buildGenerateTaskSenders(); },
        openCharacterChat,
        openGroupChat,
        get openGroupById() { return groupChatsModule.openGroupById; },
        get getGroups() { return groupChatsModule.getGroups; },
        get deleteGroup() { return groupChatsModule.deleteGroup; },
        get editGroup() { return groupChatsModule.editGroup; },
        chats: {
            rename: renameChat,
            openCharacter: openCharacterChat,
            openGroup: openGroupChat,
            close: closeCurrentChat,
            createNew: doNewChat,
            createNewGroup: createNewGroupChat,
            getPastCharacter: getPastCharacterChats,
            getPastGroup: getGroupPastChats,
            deleteCharacter: deleteCharacterChatByName,
            renameGroup: renameGroupChat,
            deleteGroup: deleteGroupChat,
            deleteGroupByName: deleteGroupChatByName,
            branch: async (mesId, options = {}) => {
                const mod = await import('./bookmarks.js');
                return await mod.branchChat(mesId, options);
            },
            convertSoloToGroup: async () => {
                const mod = await import('./bookmarks.js');
                return await mod.convertSoloToGroupChat();
            },
            merge: async (params) => {
                const mod = await import('./chat-merge-split.js');
                return await mod.postMergeChats({ ...params, emitEvent: true });
            },
            split: async (params) => {
                const mod = await import('./chat-merge-split.js');
                return await mod.postSplitChat({ ...params, emitEvent: true });
            },
        },
        saveMetadata,
        sendSystemMessage,
        activateSendButtons,
        deactivateSendButtons,
        saveReply,
        substituteParams,
        substituteParamsExtended,
        SlashCommandParser,
        SlashCommand,
        SlashCommandArgument,
        SlashCommandNamedArgument,
        SlashCommandEnumValue,
        ARGUMENT_TYPE,
        executeSlashCommandsWithOptions,
        /** @deprecated Use SlashCommandParser.addCommandObject() instead */
        registerSlashCommand,
        /** @deprecated Use executeSlashCommandWithOptions instead */
        executeSlashCommands,
        timestampToMoment,
        /** @deprecated Handlebars for extensions are no longer supported. */
        registerHelper: () => { },
        /** @deprecated Use `macros.register(name, { handler, description })` from scripts/macros/macro-system.js instead. */
        registerMacro: MacrosParser.registerMacro.bind(MacrosParser),
        /** @deprecated Use `macros.registry.unregisterMacro(name)` from scripts/macros/macro-system.js instead. */
        unregisterMacro: MacrosParser.unregisterMacro.bind(MacrosParser),
        registerFunctionTool: ToolManager.registerFunctionTool.bind(ToolManager),
        unregisterFunctionTool: ToolManager.unregisterFunctionTool.bind(ToolManager),
        toolResult,
        isToolCallingSupported: ToolManager.isToolCallingSupported.bind(ToolManager),
        canPerformToolCalls: ToolManager.canPerformToolCalls.bind(ToolManager),
        ToolManager,
        registerDebugFunction,
        /** @deprecated Use renderExtensionTemplateAsync instead. */
        renderExtensionTemplate,
        renderExtensionTemplateAsync,
        registerDataBankScraper: ScraperManager.registerDataBankScraper.bind(ScraperManager),
        /** @deprecated Use callGenericPopup or Popup instead. */
        callPopup,
        callGenericPopup,
        /** @deprecated Use loader.show instead. */
        showLoader,
        /** @deprecated Use loader.hide instead. */
        hideLoader,
        get mainApi() { return main_api; },
        extensionSettings: extension_settings,
        ModuleWorkerWrapper,
        getTokenizerModel,
        generateQuietPrompt,
        generateRaw,
        generateRawData,
        writeExtensionField,
        writeExtensionFieldBulk,
        getThumbnailUrl,
        selectCharacterById,
        messageFormatting,
        shouldSendOnEnter,
        isMobile,
        t,
        translate,
        getCurrentLocale,
        addLocaleData,
        createScopedI18n,
        get tags() { return tags; },
        get tagMap() { return tag_map; },
        get menuType() { return menu_type; },
        get createCharacterData() { return create_save; },
        /** @deprecated Legacy snake-case naming, compatibility with old extensions */
        event_types: event_types,
        Popup,
        POPUP_TYPE,
        POPUP_RESULT,
        chatCompletionSettings: oai_settings,
        textCompletionSettings: textgenerationwebui_settings,
        powerUserSettings: power_user,
        themes: {
            list: () => listThemes(),
            getActive: () => getActiveTheme(),
            apply: (name, options) => applyUserTheme(name, options),
            save: (name, theme, options) => saveUserTheme(name, theme, options),
            patch: (name, patch, options) => patchUserTheme(name, patch, options),
            delete: (name) => deleteUserTheme(name),
            rename: (oldName, newName) => renameUserTheme(oldName, newName),
            deleteBatch: (names, options) => deleteUserThemes(names, options),
            restore: (tokenId, context) => restoreDeletedThemes(tokenId, context),
        },
        fonts: {
            list: (options) => loadUserFonts(options),
            upload: (file, options) => uploadUserFont(file, options),
            importUrl: (url, options) => importRemoteFont(url, options),
            rename: (id, name) => renameUserFont(id, name),
            delete: (id) => deleteUserFont(id),
        },
        getCharacters,
        getOneCharacter,
        getCharacterCardFields,
        getCharacterSource,
        importFromExternalUrl,
        importTags,
        buildWorldInfoChatInput,
        buildWorldInfoGlobalScanData,
        simulateWorldInfoActivation,
        resolveWorldInfoForMessages,
        uuidv4,
        humanizedDateTime,
        updateMessageBlock,
        appendMediaToMessage,
        ensureMessageMediaIsArray,
        getMediaDisplay,
        getMediaIndex,
        scrollChatToBottom,
        scrollOnMediaLoad,
        macros,
        messageFormatter: MessageFormatter,
        loader,
        /** The chat box: send a message and manage the files that go out with it. */
        chatInput: {
            send: sendChatInput,
            attachFiles,
            getFiles: getPendingFileAttachments,
            clearFiles: clearPendingFileAttachments,
        },
        /** Character cards as files: import them like files dropped on the page, and get the new avatar file names. */
        characterCards: {
            /** @param {File[]} files Card files: PNG, JSON, YAML, CHARX or BYAF */
            import: (files) => processDroppedFiles(files),
        },
        /** Actions in the wand menu, on a message and beside the chat input: add your own, or list what is there. */
        actions: {
            register: registerAction,
            list: listActions,
        },
        swipe: {
            left: swipe_left,
            right: swipe_right,
            to: swipe,
            show: showSwipeButtons,
            hide: hideSwipeButtons,
            refresh: refreshSwipeButtons,
            isAllowed: isSwipingAllowed,
            state: () => swipeState,
        },
        variables: {
            local: {
                get: getLocalVariable,
                set: setLocalVariable,
                del: deleteLocalVariable,
                add: addLocalVariable,
                inc: incrementLocalVariable,
                dec: decrementLocalVariable,
                has: existsLocalVariable,
                push: pushLocalVariable,
                pop: popLocalVariable,
            },
            global: {
                get: getGlobalVariable,
                set: setGlobalVariable,
                del: deleteGlobalVariable,
                add: addGlobalVariable,
                inc: incrementGlobalVariable,
                dec: decrementGlobalVariable,
                has: existsGlobalVariable,
            },
        },
        setVariable,
        loadWorldInfo,
        loadWorldInfoBatch,
        saveWorldInfo,
        reloadWorldInfoEditor: reloadEditor,
        updateWorldInfoList,
        convertCharacterBook,
        getWorldInfoPrompt,
        getWorldInfoNames: () => Array.isArray(world_names) ? [...world_names] : [],
        getCharaAuxWorlds,
        createWorldBook: createNewWorldInfo,
        // File-level delete for a world book by name. Used by CEA's
        // post-replace OPEN_EDITOR rollback when the user closes the
        // popup without applying any edits — the newly-materialized
        // book (which didn't exist before OPEN_EDITOR was picked) is
        // removed so the character's disk state matches the pre-replace
        // baseline. Entry-level delete stays on `worldInfoEntry.delete`.
        deleteWorldBook: deleteWorldInfo,
        deleteWorldBookWithUndo: deleteWorldInfoWithUndo,
        replaceWorldBookEntries,
        importEmbeddedWorldInfo,
        charUpdatePrimaryWorld,
        getCharacterEmbeddedWorld,
        getCharaFilename,
        CONNECT_API_MAP,
        getTextGenServer,
        extractMessageFromData,
        getPresetManager,
        // Preset ↔ lorebook embed pipeline (Luker symmetry with the skills
        // and character-card embed paths). Lazy-loaded to keep the heavy
        // world-info.js import out of the context module's load chain.
        presetLorebook: {
            extractFromPresetBody: (presetBody) => import('./preset-lorebook-embed.js')
                .then((m) => m.extractEmbeddedLorebookPayload(presetBody)),
            bind: (opts) => import('./preset-lorebook-embed.js')
                .then((m) => m.bindLorebookToPreset(opts)),
            unbind: (opts) => import('./preset-lorebook-embed.js')
                .then((m) => m.unbindLorebookFromPreset(opts)),
            applyFromPresetBody: (opts) => import('./preset-lorebook-embed.js')
                .then((m) => m.applyEmbeddedLorebookFromPreset(opts)),
        },
        getActivePromptPresetEnvelope,
        captureTaskPromptContext,
        substituteCapturedMacros,
        getActivePromptLayout,
        formatPromptPresetEnvelope,
        buildPresetAwarePromptMessages,
        getChatCompletionModel,
        printMessages,
        clearChat,
        ChatCompletionService,
        TextCompletionService,
        ConnectionManagerRequestService,
        updateReasoningUI,
        parseReasoningFromString,
        getReasoningTemplateByName,
        unshallowCharacter,
        unshallowGroupMembers,
        getExtensionManifest,
        openThirdPartyExtensionMenu,
        registerExtensionApi,
        getExtensionApi,
        registerCardBindingSlot,
        listCardBindingSlots,
        registerPostReplaceAction,
        listPostReplaceActions,
        wasFirstRunAtBoot,
        registerStartupOnboardingPrompt,
        completeOnboardingPrompt,
        importEmbeddedBookForCharacter,
        rebindPreviousPrimaryBook,
        decodeCardBoundOptionValue,
        stateErrors: Object.freeze({
            STATE_ERROR_REASONS,
            CONFLICT_CODES,
            STATE_HINT_MAX_LENGTH,
            isValidReason,
            makeStateError,
            makeStateOk,
            formatHttpErrorHint,
            formatTransportErrorHint,
            formatConflictHint,
            formatValidationArgsHint,
            formatValidationTargetHint,
        }),
        getCharacterState,
        setCharacterState,
        patchCharacterState,
        updateCharacterState,
        getCharacterStateBatch,
        listCharacterStateNamespaces,
        deleteCharacterState,
        getGlobalState,
        setGlobalState,
        patchGlobalState,
        updateGlobalState,
        getGlobalStateBatch,
        listGlobalStateNamespaces,
        deleteGlobalState,
        updateCharacterData,
        persistCharacterData,
        persistCharacterDataDebounced,
        flushPendingSettingsSave,
        reconcileServerSettingsDelta,
        createIdempotencyHeaders,
        restoreTrashToken: (tokenId, options = {}) => restoreTrashToken(tokenId, {
            getRequestHeaders,
            ...options,
        }),
        commitTrashToken: (tokenId, options = {}) => commitTrashToken(tokenId, {
            getRequestHeaders,
            ...options,
        }),
        symbols: {
            ignore: IGNORE_SYMBOL,
        },
        constants: {
            unset: UNSET_VALUE,
            promptRoles: extension_prompt_roles,
            promptTypes: extension_prompt_types,
            wiAnchor: wi_anchor_position,
            wiPosition: world_info_position,
        },
        secrets: {
            KEYS: SECRET_KEYS,
            get state() { return secret_state; },
            openManager: (key = null) => openKeyManagerDialog(key),
        },
        lib: {
            DOMPurify: LIB_BUNDLE.DOMPurify,
            lodash: LIB_BUNDLE.lodash,
            DiffMatchPatch: LIB_BUNDLE.DiffMatchPatch,
            showdown: LIB_BUNDLE.showdown,
            MarkdownIt: LIB_BUNDLE.MarkdownIt,
            get katex() { return LIB_BUNDLE.katex; },
            getKatex: LIB_BUNDLE.getKatex,
            yaml: LIB_BUNDLE.yaml,
        },
        embeddingService: EmbeddingService,
        get markdownConverter() { return converter; },
        sendTextareaMessage,
        buildObjectPatchOperationsAsync,
        performFuzzySearch,
        removeReasoningFromString,
        resolveChatStateTarget,
        createModelIcon,
        saveSettings,
        escapeHtml,
        download,
        getFileText,
        getStringHash,
        createThumbnail,
        isValidUrl,
        worldInfoEntry: {
            template: newWorldInfoEntryTemplate,
            create: createWorldInfoEntry,
            delete: deleteWorldInfoEntry,
            setButtonClass: setWorldInfoButtonClass,
            setGlobalSelection: setGlobalWorldInfoSelection,
            getSorted: getSortedEntries,
        },
        chatWorldInfo: {
            getNames: getChatWorldInfoNames,
            setSelection: setChatWorldInfoSelection,
            get globalSelection() { return Array.isArray(selected_world_info) ? [...selected_world_info] : []; },
            getActivationTrace: async (scopeKey, opts) => {
                const mod = await import('./world-info.js');
                return mod.getActivationTraceSnapshot(scopeKey, opts);
            },
        },
        openRequestInspector: async (requestId = '') => {
            const mod = await import('./request-inspector.js');
            return mod.openRequestInspector(requestId);
        },
        /** Snapshot of the captured browser console (same shape as the debug export). */
        getFrontendLogsSnapshot: (options = {}) => getFrontendLogsSnapshot(options),
        /** Coordinator for frontend performance monitoring and on-demand profiling. */
        getPerformanceWatchdog: () => getPerformanceWatchdog(),
        /** Prompt itemization parameters of the latest generation, or null when none was recorded. */
        getLastItemizedPromptParams: async () => {
            const { itemizedParams, itemizedPrompts } = await import('./itemized-prompts.js');
            if (!Array.isArray(itemizedPrompts) || !itemizedPrompts.length) return null;
            const idx = itemizedPrompts.length - 1;
            return itemizedParams(itemizedPrompts, idx, itemizedPrompts[idx]?.mesId);
        },
        openai: buildOpenAIContextNamespace(),
        textCompletion: {
            types: textgen_types,
        },
        get accountsEnabled() { return Boolean(accountsEnabled); },
        get currentUser() { return currentUser ? Object.freeze({ ...currentUser }) : null; },
        get settingsReady() { return Boolean(settingsReady); },
        listExtensionNames: () => Array.isArray(extensionNames) ? [...extensionNames] : [],
    };
}

export default getContext;
