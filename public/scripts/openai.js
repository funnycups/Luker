/*
* CODE FOR OPENAI SUPPORT
* By CncAnon (@CncAnon1)
* https://github.com/CncAnon1/TavernAITurbo
*/
import { Fuse, DOMPurify, lodash, yaml } from '../lib.js';
import { createPresetLineage, preparePresetMutation } from './character/preset-mutation.js';

import {
    abortStatusCheck,
    cancelStatusCheck,
    chat_metadata,
    characters,
    cloneAsJsonWire,
    doNavbarIconClick,
    event_types,
    eventSource,
    extension_prompt_roles,
    extension_prompt_types,
    formatCardWhitespace,
    Generate,
    getCharacterName,
    getCurrentChatId,
    getExtensionPrompt,
    getExtensionPromptMaxDepth,
    getMediaDisplay,
    getMediaIndex,
    getRequestHeaders,
    invalidatePresetStateCache,
    is_send_press,
    isExtensionPromptSubstituted,
    main_api,
    name1,
    name2,
    resultCheckStatus,
    reconcileServerSettingsDelta,
    flushPendingSettingsSave,
    saveSettingsDebounced,
    setOnlineStatus,
    startStatusLoading,
    substituteParams,
    system_message_types,
    this_chid,
} from '../script.js';
import { getGroupNames, groups, selected_group } from './group-chats.js';

import {
    chatCompletionDefaultPrompts,
    INJECTION_POSITION,
    Prompt,
    PromptManager,
    promptManagerDefaultPromptOrders,
} from './PromptManager.js';
import {
    applyAttachedPromptsToMessages,
    applyPromptManagerOverrides,
    getPromptInjectionGroups,
    getRelativePromptById,
    isPromptInjectionPosition,
} from './prompt-injections.js';

import { forceCharacterEditorTokenize, getCustomStoppingStrings, persona_description_positions, power_user } from './power-user.js';
import { SECRET_KEYS, secret_state, writeSecret, updateSecretDisplay } from './secrets.js';
import { CUSTOM_CONNECTION_FIELDS, CUSTOM_CREDENTIAL_KEYS, CUSTOM_PROVIDER_CONTROLS, applyCustomSnapshot, captureCustomConnection, ensureCustomProviderState, getCustomAuth, getCustomProvider, listCustomProviders, normalizeCustomEndpoint, reconcileCustomCredential, reconcilePersistedCustomProviderState, resolveLegacyCustomConnection, settingsForCustomRequest, switchCustomProvider, validateCustomSnapshot } from './custom-providers.js';
import { extension_settings } from './extensions.js';
import { acquire as acquireRequestSlot } from './extensions/connection-manager/request-throttler.js';
import { getMaxRequestRetries, resolveProfile } from './extensions/connection-manager/max-retries.js';
import { getRequestTimeoutMs } from './extensions/connection-manager/request-timeout.js';
import { getNetworkProxy } from './extensions/connection-manager/network-proxy.js';
import { withProfileRetry } from './extensions/connection-manager/profile-retry.js';

import { getEventSourceStream } from './sse-stream.js';
import { bindLukerResponseMeta, getLukerResponseMeta, onLukerResponseMeta } from './ws-delivery.js';
import { createGenerationMetaTracker } from './lib/response-meta-subscription.js';
import { chat_completion_sources, extractStreamingReply } from './lib/openai-streaming-reply.js';
export { chat_completion_sources };
import { requestSourceHeaders } from './lib/request-attribution.js';
import { transientSessionHeaders } from './lib/transient-session.js';
import {
    DIRECT_SOURCES,
    resolveModelCapabilities,
    resolveModelContextWindow,
} from './lib/provider-capabilities.js';
import { reconcileGeminiStickyToggles } from './lib/capabilities/index.js';
import {
    ProtocolParseError,
    createProtocolStreamParser,
    extractChatCompletionErrorMessage,
    getSseEventName,
    isParsedTurnEmpty,
    parseCompatChatCompletionResponse,
    parsedTurnToChatCompletion,
    resolveWireProtocol,
    syncParsedTurnIntoStreamState,
} from './lib/protocol-parser/index.js';
import { resolveStreamingToolReplyTarget } from './lib/streaming-tool-reply.js';
import { prepareContentForTokenCount } from './lib/tool-result.js';
import { hasNativePartsInlineImage, matchesNativePartsImageRef } from './lib/native-parts-media.js';
import {
    encodeRelativeMediaUrl,
    isAudioInliningAllowed,
    isImageInliningAllowed,
    isVideoInliningAllowed,
} from './lib/media-inlining.js';
import {
    isOpenAIFileInliningEnabled,
    processMessageFileAttachments,
    resolveInlineFilePart,
} from './lib/openai-file-inlining.js';
import {
    ensureAllBuiltinPresetsLoaded,
    ensureBuiltinPresetLoaded,
    getBuiltinPresetSync,
    isAnyBuiltinPresetRefSyntax,
    isCurrentPresetSentinel,
} from './lib/builtin-presets.js';
import { readPresetDocument } from './named-resource-read.js';
import {
    invalidatePresetListResourceReads,
    invalidatePresetResourceReads,
} from './lib/preset-resource-invalidation.js';
import { deletePresetsBatch } from './presets/batch-delete-client.js';
import { commitTrashToken, restoreTrashToken } from './lib/trash-client.js';
import {
    buildCompactSortableDragHelper,
    ensureSortableHandleClassBatching,
    formatLogitBiasDragTitle,
    resolveSortableAppendTarget,
    styleCompactSortablePlaceholder,
} from './lib/sortable-helpers.js';
import { peekPresetSlot, readPresetDocumentSync, setPresetSlotHydrated } from './util/lazy-preset-slots.js';
import { clearPresetDeleted, hydrateIndexedPresetEntries } from './util/preset-hydration.js';
import { enhanceLukerSelect, refreshOpenLukerSelect, syncLukerSelect, syncLukerSelectsIn } from './lens-shared/select.js';
import { createExternalFieldFocuser } from './lens-shared/behavior-summary.js';
import { isElementInHiddenContainer, setElementVisible } from './lens-shared/deferred-ui-refresh.js';
import {
    areLookupNamesEqual,
    compareIgnoreCaseAndAccents,
    findCanonicalNameInList,
    createThumbnail,
    delay,
    download,
    escapeHtml,
    getAudioDurationFromDataURL,
    getBase64Async,
    getFileText,
    getImageSizeFromDataURL,
    getSortableDelay,
    getOrderedPresetNames,
    getStringHash,
    getVideoDurationFromDataURL,
    isDataURL,
    isUuid,
    isValidUrl,
    parseJsonFile,
    resetScrollHeight,
    resetScrollHeights,
    stringFormat,
    toggleDrawer,
    uuidv4,
} from './utils.js';
import { countTokensOpenAIAsync, countTokensOpenAIItemsAsync, getEncodingTokenizerType, getTokenizerModel, tokenizers } from './tokenizers.js';
import { setLastUsage } from './last-usage.js';
import { saveLogprobsForActiveMessage } from './logprobs.js';
import { persistPreset } from './preset-persistence.js';
import { SlashCommandParser } from './slash-commands/SlashCommandParser.js';
import { SlashCommand } from './slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from './slash-commands/SlashCommandArgument.js';
import { renderTemplateAsync } from './templates.js';
import { SlashCommandEnumValue } from './slash-commands/SlashCommandEnumValue.js';
import { commonEnumProviders } from './slash-commands/SlashCommandCommonEnumsProvider.js';
import { callGenericPopup, Popup, POPUP_RESULT, POPUP_TYPE } from './popup.js';
import { t, translate } from './i18n.js';
import {
    DEFAULT_RESPONSES_AUTH_MODE,
    applyChatGPTPlanRequestIsolation,
    isChatGPTPlanSettings,
    normalizeResponsesAuthMode,
    reconcileResponsesAuthSettings,
} from './lib/chatgpt-plan.js';
import { initChatGPTPlanControls } from './chatgpt-plan-ui.js';
import { ToolManager } from './tool-calling.js';
import { accountStorage } from './util/AccountStorage.js';
import { AbortReason } from './util/AbortReason.js';
import { resolveChatCompletionRequestProfile, resolveChatSourceFromApiAlias } from './extensions/connection-manager/profile-resolver.js';
import { IGNORE_SYMBOL, MEDIA_DISPLAY, MEDIA_TYPE } from './constants.js';
import { PRESET_LINKED_LOREBOOK_KEY, maybeDeleteLinkedLorebookForPresetDeletion } from './world-info.js';
import { showUndoToast } from './undo-toast.js';
import {
    PlainTextFunctionCallStreamDetector,
    TOOL_PROTOCOL_STYLE,
    resolveFunctionCallMode,
} from './lib/function-call-runtime.js';
import { syncNanoGptProvidersForModel, syncOpenRouterProvidersForModel, updateNanoGptProvidersWarning, updateOpenRouterProvidersWarning } from './textgen-models.js';
import {
    getReasoningOptions,
    getReasoningHint,
    supportsReasoningOutput,
    normalizeReasoningToken,
    buildReasoningEffortBySource,
    REASONING_EFFORT_LABEL_KEYS,
    REASONING_EFFORT_LABELS,
} from './reasoning-effort.js';
import { encodeCardBoundOptionValue, decodeCardBoundOptionValue } from './lib/preset-ref-codec.js';
import { readSelectedPresetRef, decideSavePresetDispatch } from './character/save-dispatch.js';
import { hasUnsavedOpenAIPresetChanges as hasUnsavedOpenAIPresetChangesImpl } from './character/has-unsaved-openai-preset-changes.js';
import {
    updateCharacterBoundPresetActiveState,
    clearCharacterBoundActiveAfterRemoval,
    resolveCharacterBoundCaptureTarget,
    flushPreviousCardBoundPresetBeforeSwitch,
} from './character/character-bound-preset-state-sync.js';
import {
    listCharacterBoundPresets,
    readCharacterBoundState,
    readCharacterBoundStateRaw,
    getCharacterBoundPreset,
    addCharacterBoundPreset,
    updateCharacterBoundPreset,
    setCharacterBoundDefault,
    clearAllCharacterBoundPresets,
} from './character/presets.js';
import { getContext } from './st-context.js';
import { reconcileHookMutatedMessages, shapeChatMessagePayload, snapshotMessagesForHookReconciliation } from './chat-message-shape.js';
import {
    applyToolCallReplayFields,
    formatOpenAIChatMessages,
    isReasoningSignatureSupportedForSettings,
    resolveToolCallMessageReasoning,
} from './lib/tool-turn-replay.js';
import { mergeMultimodalContent } from './lib/multimodal-messages.js';
import {
    applyConnectionFieldsToSettingsSnapshot,
    applyPresetFieldsToSettingsSnapshot,
    buildScopedOpenAISettings,
    extractConnectionSecretId,
    isActiveConnectionProfileKeylessCustom,
    normalizeGenerationPresetOverrideOptions,
    resolveActiveConnectionProfileSecretId,
    resolveRequestStoppingStrings,
} from './lib/openai-prompt-override.js';

export {
    openai_messages_count,
    oai_settings,
    loadOpenAISettings,
    syncOpenAiSettingsControlsFromMemory,
    setOpenAIMessages,
    setOpenAIMessageExamples,
    setupChatCompletionPromptManager,
    prepareOpenAIPresetSettings,
    sendOpenAIRequest,
    isLastOpenAIReplyPersistedByServer,
    getLastOpenAIGenerationId,
    bindCurrentChatCompletionPresetToCharacter,
    clearCharacterBoundChatCompletionPreset,
    maybeApplyCharacterBoundPreset,
    getCurrentPresetBodyForBinding,
    saveOpenAIPreset,
    hasUnsavedOpenAIPresetChanges,
    TokenHandler,
    IdentifierNotFoundError,
    Message,
    MessageCollection,
};

let openai_messages_count = 0;

const default_main_prompt = 'Write {{char}}\'s next reply in a fictional chat between {{charIfNotGroup}} and {{user}}.';
const default_nsfw_prompt = '';
const default_jailbreak_prompt = '';
const default_impersonation_prompt = '[Write your next reply from the point of view of {{user}}, using the chat history so far as a guideline for the writing style of {{user}}. Don\'t write as {{char}} or system. Don\'t describe actions of {{char}}.]';
const default_enhance_definitions_prompt = 'If you have more knowledge of {{char}}, add to the character\'s lore and personality to enhance them but keep the Character Sheet\'s definitions absolute.';
const default_wi_format = '{0}';
const default_new_chat_prompt = '[Start a new Chat]';
const default_new_group_chat_prompt = '[Start a new group chat. Group members: {{group}}]';
const default_new_example_chat_prompt = '[Example Chat]';
const default_continue_nudge_prompt = '[Continue your last message without repeating its original content.]';
const default_bias = 'Default (none)';
const default_personality_format = '{{personality}}';
const default_scenario_format = '{{scenario}}';
const default_group_nudge_prompt = '[Write the next reply only as {{char}}.]';
const default_bias_presets = {
    [default_bias]: [],
    'Anti-bond': [
        { id: '22154f79-dd98-41bc-8e34-87015d6a0eaf', text: ' bond', value: -50 },
        { id: '8ad2d5c4-d8ef-49e4-bc5e-13e7f4690e0f', text: ' future', value: -50 },
        { id: '52a4b280-0956-4940-ac52-4111f83e4046', text: ' bonding', value: -50 },
        { id: 'e63037c7-c9d1-4724-ab2d-7756008b433b', text: ' connection', value: -25 },
    ],
};

const max_4k = 4095;
const max_8k = 8191;
const max_32k = 32767;
const max_64k = 65535;
const max_128k = 128 * 1000;
const max_200k = 200 * 1000;
const max_256k = 256 * 1000;
const max_2mil = 2000 * 1000;
const unlocked_max = max_2mil;
const oai_max_temp = 2.0;
const claude_max_temp = 1.0;
const mistral_max_temp = 1.5;
const openrouter_website_model = 'OR_Website';
const openai_max_stop_strings = 4;

const textCompletionModels = [
    'gpt-3.5-turbo-instruct',
    'gpt-3.5-turbo-instruct-0914',
    'text-davinci-003',
    'text-davinci-002',
    'text-davinci-001',
    'text-curie-001',
    'text-babbage-001',
    'text-ada-001',
    'code-davinci-002',
    'code-davinci-001',
    'code-cushman-002',
    'code-cushman-001',
    'text-davinci-edit-001',
    'code-davinci-edit-001',
    'text-embedding-ada-002',
    'text-similarity-davinci-001',
    'text-similarity-curie-001',
    'text-similarity-babbage-001',
    'text-similarity-ada-001',
    'text-search-davinci-doc-001',
    'text-search-curie-doc-001',
    'text-search-babbage-doc-001',
    'text-search-ada-doc-001',
    'code-search-babbage-code-001',
    'code-search-ada-code-001',
];

let biasCache = undefined;
export let model_list = [];
const openAiLukerMetaTracker = createGenerationMetaTracker({
    onLukerResponseMeta,
    onLog: (eventName, details) => logOpenAILukerPersistenceDebug(eventName, details),
});

// Tracks the in-flight remote status check for the current chat-completion
// source. Consumers that must observe a truly-populated model dropdown
// (connection profile apply, iter-studio, /model slash command from scripts)
// should `await whenChatCompletionModelListReady()` — which resolves as soon
// as the current fetch settles (or immediately, when nothing is in flight).
// Anything that starts a status check MUST call beginChatCompletionModelListLoad()
// so the promise is armed; saveModelList() and the getStatusOpen() error path
// both settle it. Without this, /model would race the fetch and Fuse-fallback
// to the first datalist option (e.g. claude-opus-4-7). See modelCallback().
let pendingChatCompletionModelListPromise = null;
let pendingChatCompletionModelListResolve = null;

function beginChatCompletionModelListLoad() {
    // Replace any previous unresolved promise — cancelStatusCheck() will have
    // aborted the corresponding fetch, so nothing will ever resolve it.
    if (pendingChatCompletionModelListResolve) {
        try { pendingChatCompletionModelListResolve(); } catch { /* noop */ }
    }
    pendingChatCompletionModelListPromise = new Promise((resolve) => {
        pendingChatCompletionModelListResolve = resolve;
    });
    return pendingChatCompletionModelListPromise;
}

function settleChatCompletionModelListLoad() {
    const resolve = pendingChatCompletionModelListResolve;
    pendingChatCompletionModelListResolve = null;
    pendingChatCompletionModelListPromise = null;
    if (resolve) {
        try { resolve(); } catch { /* noop */ }
    }
}

/**
 * Resolves when the current chat-completion source has a fully populated
 * model dropdown — i.e. either no /status fetch is in flight, or the one
 * that is in flight has finished calling saveModelList().
 * @returns {Promise<void>}
 */
export async function whenChatCompletionModelListReady() {
    if (pendingChatCompletionModelListPromise) {
        await pendingChatCompletionModelListPromise;
    }
}

function summarizeLukerPersistTargetForDebug(persistTarget) {
    if (!persistTarget || typeof persistTarget !== 'object') {
        return null;
    }

    if (persistTarget.kind === 'group') {
        return {
            kind: 'group',
            id: String(persistTarget.id || ''),
        };
    }

    if (persistTarget.kind === 'character') {
        return {
            kind: 'character',
            avatar_url: String(persistTarget.avatar_url || ''),
            file_name: String(persistTarget.file_name || ''),
        };
    }

    return {
        kind: String(persistTarget.kind || ''),
    };
}

function logOpenAILukerPersistenceDebug(phase, details = {}) {
    console.debug('[LukerPersist]', {
        api: 'openai',
        phase: String(phase || ''),
        ...details,
    });
}

const characterBoundPresetState = {
    active: false,
    legacyDefaultApplied: false,
    previousPreset: '',
    appliedContextKey: '',
    // Multi-slot: maps encoded option value (see preset-ref-codec.js) to the
    // preset body cached for onSettingsPresetChange lookup. Populated on
    // maybeApplyCharacterBoundPreset; cleared on removeCharacterBoundRuntimeOptions.
    // (Task 3 replaces single runtimeOptionValue/runtimePresetName/runtimePresetBody.)
    runtimeOptions: new Map(),
};

// Test observability hook. Exposed as read-only reference so e2e specs can
// assert invariants I / III (characterBoundPresetState.active ≡ ghost DOM-
// selected; previousPreset preserved across ghost ↔ global toggles) against
// the live in-memory field the refactor is defined against. The `__` prefix
// signals "internal, don't consume from third-party extensions" — Luker's
// other preset e2es (39/40/41/42/45/46/49) assert on the DOM signal
// (`option[data-luker-char-bound="1"]`); this hook only exists because
// Invariant III cannot be observed from the DOM alone.
if (typeof window !== 'undefined') {
    Object.defineProperty(window, '__characterBoundPresetState', {
        get() { return characterBoundPresetState; },
        configurable: true,
    });
}

/**
 * Live accessor for the currently-active card-bound ghost option's
 * body cache. Returns `null` when no ghost option is selected on
 * `#settings_preset_openai`.
 *
 * Exposed so `preset-manager.getPresetList()` can expose the ghost preset
 * through the upstream SillyTavern contract: `getPresetList().presets[...]`
 * is a mutable preset body for global presets, so the card-bound row must
 * be mutable too. Returning a copy here would make `presets[i].x = y`
 * silently write to a throwaway object instead of the active preset.
 *
 * The returned `body` is the same object stored in `runtimeOptions`; it is
 * the source body applied to `oai_settings` when the ghost is selected.
 * Callers may mutate it; persistence goes through
 * `PresetManager.savePreset()` (or `saveOpenAIPreset()`), which writes the
 * card slot and refreshes this cache in place.
 *
 * @returns {{ name: string, ghostValue: string, body: object } | null}
 */
export function getActiveCardBoundGhostSnapshot() {
    if (typeof document === 'undefined') return null;
    const selectedOption = document.querySelector('#settings_preset_openai option:checked');
    if (!selectedOption || selectedOption.getAttribute('data-luker-char-bound') !== '1') {
        return null;
    }
    const ghostValue = String(selectedOption.value ?? '');
    const cached = characterBoundPresetState?.runtimeOptions?.get?.(ghostValue);
    if (!cached || !cached.body || typeof cached.body !== 'object') {
        return null;
    }
    return {
        name: String(cached.name ?? selectedOption.textContent ?? '').trim(),
        ghostValue,
        body: cached.body,
    };
}

/**
 * Update a card-bound preset's runtime body in place after a save. Keeping
 * the same object identity mirrors the global preset list: a consumer that
 * already holds `presets[i]` must observe the saved values.
 *
 * @param {{ghostValue: string, body: object}|string} snapshot Invocation-time runtime slot or preset name.
 * @param {object} body
 * @returns {boolean} true when a matching runtime slot was refreshed
 */
export function refreshCharacterBoundPresetRuntimeBody(snapshot, body) {
    if (!snapshot) return false;
    let cached = null;
    if (typeof snapshot === 'string') {
        for (const entry of characterBoundPresetState.runtimeOptions.values()) {
            if (entry?.name === snapshot) {
                cached = entry;
                break;
            }
        }
        if (!cached?.body) return false;
    } else if (typeof snapshot === 'object' && snapshot.ghostValue) {
        cached = characterBoundPresetState.runtimeOptions.get(snapshot.ghostValue);
        if (!cached || cached.body !== snapshot.body) return false;
    } else {
        return false;
    }
    const stripped = stripOpenAIConnectionFieldsFromPreset(body);
    const target = cached.body;
    for (const key of Object.keys(target)) {
        delete target[key];
    }
    Object.assign(target, stripped);
    return true;
}

function applyChangedPresetObject(target, previous, next) {
    const keys = new Set([...Object.keys(previous || {}), ...Object.keys(next || {})]);
    for (const key of keys) {
        const previousValue = previous?.[key];
        const nextValue = next?.[key];
        if (lodash.isEqual(previousValue, nextValue)) continue;
        if (lodash.isPlainObject(previousValue) && lodash.isPlainObject(nextValue)) {
            if (!lodash.isPlainObject(target[key])) {
                target[key] = {};
            }
            applyChangedPresetObject(target[key], previousValue, nextValue);
            continue;
        }
        if (nextValue === undefined) {
            delete target[key];
        } else {
            target[key] = structuredClone(nextValue);
        }
    }
}

/**
 * Apply only the values that changed between two saved card-bound preset
 * bodies to the live settings. Saving a preset must behave like editing a
 * global preset: the change takes effect for the next generation, while
 * unrelated unsaved fields in `oai_settings` survive.
 *
 * @param {object} previousBody
 * @param {object} nextBody
 */
export function applyPresetBodyChangesToSettings(previousBody, nextBody) {
    if (!previousBody || typeof previousBody !== 'object' || !nextBody || typeof nextBody !== 'object') {
        return;
    }
    for (const [presetKey, [, settingsKey]] of Object.entries(settingsToUpdate)) {
        if (isOpenAIConnectionPresetField(presetKey) || isConnectionProfileOnlyPresetField(presetKey)) {
            continue;
        }
        if (!Object.hasOwn(nextBody, presetKey)) {
            continue;
        }
        const previousValue = previousBody[presetKey];
        const nextValue = nextBody[presetKey];
        if (lodash.isEqual(previousValue, nextValue)) {
            continue;
        }
        if (lodash.isPlainObject(previousValue) && lodash.isPlainObject(nextValue) && lodash.isPlainObject(oai_settings[settingsKey])) {
            applyChangedPresetObject(oai_settings[settingsKey], previousValue, nextValue);
            continue;
        }
        if (nextValue === undefined) {
            delete oai_settings[settingsKey];
        } else {
            oai_settings[settingsKey] = structuredClone(nextValue);
        }
    }
    if (Object.hasOwn(nextBody, 'reasoning_effort') || Object.hasOwn(nextBody, 'reasoning_effort_by_source')) {
        syncLiveReasoningEffortFromPreset(nextBody);
    }
}

/**
 * Push the current `oai_settings` values into the preset editor controls.
 * Used after an external save applies a preset body to settings: the save
 * path does not run the selector-change handler that normally performs this
 * synchronization.
 */
function syncOpenAIPresetControlsFromSettings() {
    for (const [presetKey, [selector, settingsKey, isCheckbox, isConnection]] of Object.entries(settingsToUpdate)) {
        if (isConnection || isConnectionProfileOnlyPresetField(presetKey)) {
            continue;
        }
        if (!selector || selector === '#NULL_SELECTOR') {
            continue;
        }
        const value = oai_settings[settingsKey];
        if (value === undefined) {
            continue;
        }
        if (isCheckbox) {
            $(selector).prop('checked', Boolean(value));
        } else {
            $(selector).val(value);
        }
    }
}

/**
 * Bring the live runtime in line with the active card-bound preset after it
 * was saved through the public preset API. Persisting the card slot alone
 * leaves the runtime option cache, `oai_settings`, and the rendered controls
 * on the previous body, so the edit only becomes visible after a reload.
 *
 * Callers invoke this only when the saved ref is the currently selected
 * preset, which makes the name-based runtime-cache refresh unambiguous.
 *
 * @param {object} options
 * @param {string} options.name Saved preset name.
 * @param {object} options.previousBody Card body before the save.
 * @param {object} options.body Card body after the save.
 * @returns {Promise<boolean>} false when the name is empty
 */
export async function syncSavedCharacterBoundPreset({ name, previousBody, body }) {
    const targetName = String(name || '').trim();
    if (!targetName) {
        return false;
    }

    const snapshot = getActiveCardBoundGhostSnapshot();
    if (!snapshot || !areLookupNamesEqual(snapshot.name, targetName)
        || !refreshCharacterBoundPresetRuntimeBody(snapshot, body)) return false;
    applyPresetBodyChangesToSettings(previousBody, body);
    syncOpenAIPresetControlsFromSettings();
    await syncOpenAIPresetUiAfterApply();
    const activeEntry = snapshot.ghostValue
        ? characterBoundPresetState.runtimeOptions.get(snapshot.ghostValue)
        : null;
    if (activeEntry) {
        activeEntry.appliedBody = cloneAsJsonWire(
            stripOpenAIConnectionFieldsFromPreset(getChatCompletionPreset(oai_settings, { includeConnectionFields: false })),
        );
    }
    saveSettingsDebounced(0, { directSave: true });
    await eventSource.emit(event_types.OAI_PRESET_CHANGED_AFTER);
    await eventSource.emit(event_types.PRESET_CHANGED, { apiId: 'openai', name: targetName });
    return true;
}
let lastOpenAIPresetSelectValue = '';

const lukerServerPersistenceUnsupportedSources = new Set();

function isLukerServerPersistenceSupported(source) {
    return !lukerServerPersistenceUnsupportedSources.has(String(source || '').trim().toLowerCase());
}

function buildLukerPersistTarget() {
    if (selected_group) {
        const group = groups.find(x => x.id == selected_group);
        const groupChatId = group?.chat_id;
        if (!groupChatId) {
            return null;
        }

        return {
            kind: 'group',
            id: groupChatId,
            char_name: name2,
            chat_metadata: { ...chat_metadata },
            integrity: chat_metadata?.integrity,
        };
    }

    const character = characters[this_chid];
    const avatar = character?.avatar;
    const fileName = character?.chat;

    if (!avatar || !fileName) {
        return null;
    }

    return {
        kind: 'character',
        avatar_url: avatar,
        file_name: fileName,
        char_name: name2,
        chat_metadata: { ...chat_metadata },
        integrity: chat_metadata?.integrity,
    };
}

function shouldUseLukerServerPersistence(type, source = oai_settings.chat_completion_source) {
    return (type === 'normal' || type === 'regenerate') && isLukerServerPersistenceSupported(source);
}

function isLastOpenAIReplyPersistedByServer() {
    return openAiLukerMetaTracker.isLastReplyPersisted();
}

function getLastOpenAIGenerationId() {
    return openAiLukerMetaTracker.getLastGenerationId();
}

const character_names_behavior = {
    NONE: -1,
    DEFAULT: 0,
    COMPLETION: 1,
    CONTENT: 2,
};

const continue_postfix_types = {
    NONE: '',
    SPACE: ' ',
    NEWLINE: '\n',
    DOUBLE_NEWLINE: '\n\n',
};

export const custom_prompt_post_processing_types = {
    NONE: '',
    /** @deprecated Use MERGE instead. */
    CLAUDE: 'claude',
    MERGE: 'merge',
    SEMI: 'semi',
    STRICT: 'strict',
    SINGLE: 'single',
};

const openrouter_middleout_types = {
    AUTO: 'auto',
    ON: 'on',
    OFF: 'off',
};

export const reasoning_effort_types = {
    auto: 'auto',
    low: 'low',
    medium: 'medium',
    high: 'high',
    min: 'min',
    max: 'max',
};

export const verbosity_levels = {
    auto: 'auto',
    low: 'low',
    medium: 'medium',
    high: 'high',
};

export const tool_reasoning_modes = {
    DISABLED: 'disabled',
    SINCE_LAST_USER: 'since_last_user',
    ACTIVE_CHAIN: 'active_chain',
};

// Providers that support interleaved reasoning forwarding in tool-call chains.
const interleaved_reasoning_providers = Object.values(chat_completion_sources)
    .filter((source) => source !== chat_completion_sources.AI21);

import {
    ZAI_ENDPOINT,
    POLLINATIONS_ENDPOINT,
    SILICONFLOW_ENDPOINT,
    MINIMAX_ENDPOINT,
    hasCustomChatEndpoint,
    supportsBaseUrlOverride,
} from './lib/connection-field-registry.js';
export {
    ZAI_ENDPOINT,
    POLLINATIONS_ENDPOINT,
    SILICONFLOW_ENDPOINT,
    MINIMAX_ENDPOINT,
};

import {
    settingsToUpdate,
    isOpenAIConnectionPresetField,
    stripOpenAIConnectionFieldsFromPreset,
} from './lib/openai-preset-fields.js';
export {
    settingsToUpdate,
    isOpenAIConnectionPresetField,
    stripOpenAIConnectionFieldsFromPreset,
};

const connectionProfileOnlyPresetKeys = new Set([
    'custom_include_body',
    'custom_exclude_body',
    'custom_include_headers',
]);

async function ensureOpenAIPresetReady(llmPresetName, { signal } = {}) {
    const requestedName = isCurrentPresetSentinel(llmPresetName)
        ? ''
        : String(llmPresetName || '').trim();
    if (!requestedName) {
        return '';
    }
    if (isAnyBuiltinPresetRefSyntax(requestedName)) {
        await ensureBuiltinPresetLoaded(requestedName, { signal });
        return requestedName;
    }
    const canonicalName = resolveExistingOpenAIPresetName(requestedName);
    if (canonicalName) {
        const presetIndex = openai_setting_names?.[canonicalName];
        const presetBody = Number.isInteger(presetIndex) ? peekPresetSlot(openai_settings, presetIndex) : null;
        if (!presetBody || typeof presetBody !== 'object') {
            await ensureOpenAIPresetHydrated(canonicalName, { signal });
        }
    }
    return requestedName;
}

function getOpenAIPresetByName(presetName) {
    if (isCurrentPresetSentinel(presetName)) {
        return null;
    }
    if (isAnyBuiltinPresetRefSyntax(presetName)) {
        const builtinPreset = getBuiltinPresetSync(presetName);
        if (!builtinPreset) {
            throw new Error(`Built-in preset "${String(presetName).trim()}" is not loaded.`);
        }
        return builtinPreset;
    }
    const targetName = resolveExistingOpenAIPresetName(presetName) || String(presetName || '').trim();
    if (!targetName) {
        return null;
    }

    const presetIndex = openai_setting_names?.[targetName];
    const presetSource = Number.isInteger(presetIndex) ? openai_settings?.[presetIndex] : null;
    if (!presetSource || typeof presetSource !== 'object') {
        console.warn(`[openai] Preset '${targetName}' not found, using current settings.`);
        return null;
    }

    return presetSource;
}

function isConnectionProfileOnlyPresetField(presetKey) {
    return connectionProfileOnlyPresetKeys.has(String(presetKey || '').trim());
}

/** @type {ReturnType<typeof initChatGPTPlanControls>} */
let planControls = null;
/** @type {Map<'api_key' | 'chatgpt', string>} */
const responsesModeModels = new Map();

function resetResponsesPlanModels() {
    cancelStatusCheck('Responses connection changed');
    model_list = [];
    $('#model_responses_select').empty();
    resultCheckStatus();
}

/**
 * Prepare an isolated read-only OpenAI settings snapshot for a single prompt
 * assembly / generation pass without mutating global `oai_settings`, UI state,
 * or emitting preset change events.
 *
 * @param {object} [options]
 * @param {string} [options.llmPresetName] Named or built-in preset reference
 * @param {object|null} [options.llmPresetOverride] Inline preset body (takes precedence over `llmPresetName`)
 * @param {AbortSignal} [options.signal] Optional abort signal for lazy preset hydration
 * @returns {Promise<{ settings: object, hasOverride: boolean, presetName: string }>}
 */
async function prepareOpenAIPresetSettings({
    llmPresetName = '',
    llmPresetOverride = null,
    signal = undefined,
} = {}) {
    const normalized = normalizeGenerationPresetOverrideOptions({ llmPresetName, llmPresetOverride });
    if (!normalized.hasOverride) {
        return { settings: oai_settings, hasOverride: false, presetName: '' };
    }

    if (normalized.llmPresetOverride) {
        const scoped = buildScopedOpenAISettings({
            baseSettings: oai_settings,
            llmPresetOverride: normalized.llmPresetOverride,
            migratePreset: migrateChatCompletionSettings,
        });
        return {
            settings: scoped.settings,
            hasOverride: scoped.hasOverride,
            presetName: '',
        };
    }

    const requestedName = await ensureOpenAIPresetReady(normalized.llmPresetName, { signal });
    const resolvedNamedPreset = getOpenAIPresetByName(requestedName);
    const scoped = buildScopedOpenAISettings({
        baseSettings: oai_settings,
        resolvedNamedPreset,
        migratePreset: migrateChatCompletionSettings,
    });
    return {
        settings: scoped.settings,
        hasOverride: scoped.hasOverride,
        presetName: scoped.hasOverride ? requestedName : '',
    };
}

/**
 * Build the per-request settings, layering chat-completion preset (generation params),
 * a connection profile resolved from `apiPresetName`, and a direct `apiSettingsOverride`
 * on top of the live `oai_settings`. Both `apiPresetName` and `apiSettingsOverride`
 * are connection-side; if both are passed, `apiSettingsOverride` wins (applied last).
 * When `llmPresetOverride` is passed, it takes precedence over `llmPresetName`.
 *
 * @param {object} [options]
 * @param {string} [options.llmPresetName] Chat completion preset name — generation parameters only.
 * @param {object|null} [options.llmPresetOverride] Inline chat completion preset body — generation parameters only.
 * @param {string} [options.apiPresetName] Connection profile name. Resolved internally via `resolveChatCompletionRequestProfile`; the resulting connection-field override is applied to the request.
 * @param {object|null} [options.apiSettingsOverride] Connection fields override, typically pre-resolved from `connectionProfiles.resolve(...).apiSettingsOverride`. Takes precedence over `apiPresetName` when both are provided.
 * @returns {object} The merged settings used to build a single request.
 */
function getSettingsForRequest({ llmPresetName = '', llmPresetOverride = null, apiPresetName = '', apiSettingsOverride = null } = {}) {
    const settings = structuredClone(oai_settings);
    const normalized = normalizeGenerationPresetOverrideOptions({ llmPresetName, llmPresetOverride });

    if (normalized.llmPresetOverride) {
        const presetClone = structuredClone(normalized.llmPresetOverride);
        migrateChatCompletionSettings(presetClone);
        applyPresetFieldsToSettingsSnapshot(settings, presetClone, {
            includeConnectionFields: false,
            includeGenerationFields: true,
        });
    } else if (normalized.llmPresetName) {
        const llmPreset = getOpenAIPresetByName(normalized.llmPresetName);
        if (llmPreset) {
            const presetClone = structuredClone(llmPreset);
            migrateChatCompletionSettings(presetClone);
            applyPresetFieldsToSettingsSnapshot(settings, presetClone, {
                includeConnectionFields: false,
                includeGenerationFields: true,
            });
        }
    }

    delete settings.secret_id;

    let resolvedProfileAuth = null;
    if (apiPresetName) {
        const trimmedProfileName = String(apiPresetName).trim();
        const resolved = resolveChatCompletionRequestProfile({
            profileName: trimmedProfileName,
            defaultSource: settings.chat_completion_source,
        });
        if (resolved?.notFoundReason || !resolved?.profile) {
            if (resolved?.notFoundReason === 'unsupported_mode') {
                throw new Error(`Connection profile "${trimmedProfileName}" uses unsupported mode "${resolved.matchedMode || 'unknown'}" for chat completions.`);
            }
            throw new Error(`Connection profile "${trimmedProfileName}" not found.`);
        }
        applyConnectionFieldsToSettingsSnapshot(settings, resolved?.apiSettingsOverride);
        resolvedProfileAuth = resolved?.profile?.['responses-auth'] ?? DEFAULT_RESPONSES_AUTH_MODE;
    }

    applyConnectionFieldsToSettingsSnapshot(settings, apiSettingsOverride);
    reconcileResponsesAuthSettings(settings, {
        hasApiPresetName: Boolean(String(apiPresetName || '').trim()),
        resolvedProfileAuth,
        apiSettingsOverride,
    });

    const hasExplicitCustomConnection = Object.hasOwn(settings, 'custom_connection');
    const explicitCustomConnection = settings.custom_connection;
    const legacyCustomProfile = settings.custom_connection_legacy_profile;
    delete settings.custom_connection;
    delete settings.custom_connection_legacy_profile;

    if (settings.chat_completion_source === chat_completion_sources.CUSTOM) {
        if (hasExplicitCustomConnection && explicitCustomConnection === null) {
            throw new Error('This profile excludes its Custom connection. Supply a complete custom_connection override.');
        }
        const customOverrides = {};
        if (apiSettingsOverride && typeof apiSettingsOverride === 'object') {
            for (const field of CUSTOM_CONNECTION_FIELDS) {
                if (apiSettingsOverride[field] !== undefined) {
                    customOverrides[field] = apiSettingsOverride[field];
                }
            }
            if (apiSettingsOverride.model !== undefined) {
                customOverrides.model = apiSettingsOverride.model;
            }
            if (apiSettingsOverride.custom_auth !== undefined) {
                customOverrides.custom_auth = apiSettingsOverride.custom_auth;
            }
            if (apiSettingsOverride.chat_completion_source !== undefined) {
                customOverrides.chat_completion_source = apiSettingsOverride.chat_completion_source;
            }
        }
        if (explicitCustomConnection && typeof explicitCustomConnection === 'object') {
            return settingsForCustomRequest(settings, explicitCustomConnection, customOverrides);
        }
        if (legacyCustomProfile) {
            const customSecrets = Array.isArray(secret_state[SECRET_KEYS.CUSTOM]) ? secret_state[SECRET_KEYS.CUSTOM] : [];
            const hasBoundProfileSecret = Boolean(String(legacyCustomProfile['secret-id'] || '').trim());
            const activeCustomSecretId = hasBoundProfileSecret
                ? (customSecrets.find(item => item.active)?.id ?? null)
                : null;
            const resolvedLegacy = resolveLegacyCustomConnection(oai_settings, legacyCustomProfile, {}, activeCustomSecretId);
            if (resolvedLegacy) {
                return settingsForCustomRequest(settings, resolvedLegacy, customOverrides);
            }
            delete settings.custom_provider_state;
        } else if (
            apiSettingsOverride
            && typeof apiSettingsOverride === 'object'
            && !Object.hasOwn(apiSettingsOverride, 'custom_provider_state')
            && !Object.hasOwn(apiSettingsOverride, 'custom_connection')
            && (
                Object.hasOwn(apiSettingsOverride, 'custom_url')
                || Object.hasOwn(apiSettingsOverride, 'secret_id')
                || Object.hasOwn(apiSettingsOverride, 'secret-id')
                || Object.hasOwn(apiSettingsOverride, 'secretId')
            )
        ) {
            delete settings.custom_provider_state;
        }
    } else {
        delete settings.custom_provider_state;
    }

    return settings;
}

const default_settings = {
    preset_settings_openai: 'Default',
    global_preset_settings_openai: 'Default',
    character_bound_preset_active: false,
    temp_openai: 1.0,
    freq_pen_openai: 0,
    pres_pen_openai: 0,
    top_p_openai: 1.0,
    top_k_openai: 0,
    min_p_openai: 0,
    top_a_openai: 0,
    repetition_penalty_openai: 1,
    stream_openai: false,
    openai_max_context: max_4k,
    openai_max_tokens: 300,
    ...chatCompletionDefaultPrompts,
    ...promptManagerDefaultPromptOrders,
    send_if_empty: '',
    impersonation_prompt: default_impersonation_prompt,
    new_chat_prompt: default_new_chat_prompt,
    new_group_chat_prompt: default_new_group_chat_prompt,
    new_example_chat_prompt: default_new_example_chat_prompt,
    continue_nudge_prompt: default_continue_nudge_prompt,
    bias_preset_selected: default_bias,
    bias_presets: default_bias_presets,
    wi_format: default_wi_format,
    group_nudge_prompt: default_group_nudge_prompt,
    scenario_format: default_scenario_format,
    personality_format: default_personality_format,
    sort_models: 'alphabetically',
    group_models: false,
    openai_model: 'gpt-6-sol',
    openai_token_limit_parameter: 'auto',
    claude_model: 'claude-sonnet-5-5',
    google_model: 'gemini-3.8-flash',
    vertexai_model: 'gemini-3.8-flash',
    ai21_model: 'jamba-large',
    mistralai_model: 'mistral-large-latest',
    cohere_model: 'command-r-plus',
    perplexity_model: 'sonar-pro',
    groq_model: 'llama-3.3-70b-versatile',
    chutes_model: 'deepseek-ai/DeepSeek-V3-0324',
    siliconflow_model: 'deepseek-ai/DeepSeek-V3',
    siliconflow_endpoint: SILICONFLOW_ENDPOINT.GLOBAL,
    minimax_model: 'MiniMax-M2.7',
    minimax_endpoint: MINIMAX_ENDPOINT.GLOBAL,
    electronhub_model: 'gpt-4o-mini',
    nanogpt_model: 'gpt-4o-mini',
    nanogpt_provider: '',
    nanogpt_payg_override: false,
    deepseek_model: 'deepseek-flash',
    aimlapi_model: 'chatgpt-4o-latest',
    xai_model: 'grok-3-beta',
    pollinations_model: 'openai',
    pollinations_endpoint: POLLINATIONS_ENDPOINT.AUTHENTICATED,
    moonshot_model: 'kimi-latest',
    fireworks_model: 'accounts/fireworks/models/kimi-k2-instruct',
    zai_model: 'glm-4.6',
    zai_endpoint: ZAI_ENDPOINT.COMMON,
    workers_ai_model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    workers_ai_account_id: '',
    azure_base_url: '',
    azure_deployment_name: '',
    azure_api_version: '2024-02-15-preview',
    azure_openai_model: '',
    custom_model: '',
    custom_url: '',
    custom_include_body: '',
    custom_exclude_body: '',
    custom_include_headers: '',
    additional_parameters: {},
    responses_url: '',
    responses_auth: DEFAULT_RESPONSES_AUTH_MODE,
    openai_responses_model: '',
    openrouter_model: openrouter_website_model,
    openrouter_use_fallback: false,
    openrouter_providers: [],
    openrouter_quantizations: [],
    openrouter_allow_fallbacks: true,
    openrouter_middleout: openrouter_middleout_types.ON,
    tool_reasoning_mode: tool_reasoning_modes.DISABLED,
    reverse_proxy: '',
    base_url: '',
    base_urls_by_source: {},
    chat_completion_source: chat_completion_sources.CUSTOM,
    max_context_unlocked: false,
    chat_completion_custom_models: [],
    proxy_password: '',
    assistant_prefill: '',
    assistant_impersonation: '',
    kimi_partial_mode: false,
    kimi_partial_content: '',
    kimi_partial_name_source: '',
    kimi_partial_name: '',
    use_sysprompt: false,
    vertexai_auth_mode: 'express',
    vertexai_region: 'us-central1',
    vertexai_express_project_id: '',
    squash_system_messages: false,
    media_inlining: true,
    inline_image_quality: 'auto',
    bypass_status_check: false,
    continue_prefill: false,
    function_calling: false,
    function_calling_plain_text: false,
    function_calling_plain_text_error_retry: false,
    function_calling_plain_text_error_retry_max_attempts: 3,
    claude_enable_system_prompt_cache: false,
    claude_caching_at_depth: -1,
    claude_extended_ttl: false,
    gemini_enable_system_prompt_cache: false,
    gemini_enable_history_cache: false,
    gemini_cache_keep_recent_turns: 2,
    tool_call_recurse_limit: 5,
    names_behavior: character_names_behavior.DEFAULT,
    continue_postfix: continue_postfix_types.SPACE,
    custom_prompt_post_processing: custom_prompt_post_processing_types.NONE,
    show_thoughts: true,
    reasoning_effort: reasoning_effort_types.auto,
    reasoning_effort_by_source: {},
    verbosity: verbosity_levels.auto,
    enable_web_search: false,
    request_images: false,
    request_image_aspect_ratio: '',
    request_image_resolution: '',
    seed: -1,
    n: 1,
    extensions: {},
};

const oai_settings = structuredClone(default_settings);

export let proxies = [
    {
        name: 'None',
        url: '',
        password: '',
    },
];
export let selected_proxy = proxies[0];

export let openai_setting_names;
export let openai_settings;

/** @type {import('./PromptManager.js').PromptManager} */
export let promptManager = null;

async function validateReverseProxy(proxyUrl = oai_settings.reverse_proxy, { updateGlobalStatus = true } = {}) {
    if (!proxyUrl) {
        return;
    }

    try {
        new URL(proxyUrl);
    } catch (err) {
        toastr.error(t`Entered reverse proxy address is not a valid URL`);
        if (updateGlobalStatus) {
            setOnlineStatus('no_connection');
            resultCheckStatus();
        }
        throw err;
    }
    const rememberKey = `Proxy_SkipConfirm_${getStringHash(proxyUrl)}`;
    const skipConfirm = accountStorage.getItem(rememberKey) === 'true';

    const confirmation = skipConfirm || await Popup.show.confirm(t`Connecting To Proxy`, await renderTemplateAsync('proxyConnectionWarning', { proxyURL: DOMPurify.sanitize(proxyUrl) }));

    if (!confirmation) {
        toastr.error(t`Update or remove your reverse proxy settings.`);
        if (updateGlobalStatus) {
            setOnlineStatus('no_connection');
            resultCheckStatus();
        }
        throw new Error('Proxy connection denied.');
    }

    accountStorage.setItem(rememberKey, String(true));
}

/**
 * Formats chat messages into chat completion messages.
 * @param {ChatMessage[]} chat - Array containing all messages.
 * @param {object} [options]
 * @param {object} [options.settings=oai_settings] Scoped OpenAI settings snapshot to read formatting flags from.
 * @returns {object[]} - Array containing all messages formatted for chat completion.
 */
function setOpenAIMessages(chat, { settings = oai_settings } = {}) {
    return formatOpenAIChatMessages(chat, {
        currentApi: settings.chat_completion_source,
        currentModel: getChatCompletionModel(settings),
        namesBehavior: settings.names_behavior,
        selectedGroup: selected_group,
        name1,
        name2,
        characterNamesBehavior: character_names_behavior,
        systemMessageTypes: system_message_types,
        ignoreSymbol: IGNORE_SYMBOL,
        getMediaDisplay,
        getMediaIndex,
    });
}

function hasNativeReplayPayload(message) {
    if (!message || typeof message !== 'object') return false;
    return (Array.isArray(message.native_content_blocks) && message.native_content_blocks.length > 0)
        || (Array.isArray(message.native_parts) && message.native_parts.length > 0)
        || (Array.isArray(message.responses_output_items) && message.responses_output_items.length > 0);
}

function isClaudePauseTurnMessage(message) {
    if (!message || message.role !== 'assistant') return false;
    if (message.finish_reason !== 'pause_turn') return false;
    const blocks = message.native_content_blocks;
    return Array.isArray(blocks) && blocks.length > 0;
}

/**
 * Formats chat examples into chat completion messages.
 * @param {string[]} mesExamplesArray - Array containing all examples.
 * @returns {object[]} - Array containing all examples formatted for chat completion.
 */
function setOpenAIMessageExamples(mesExamplesArray) {
    // get a nice array of all blocks of all example messages = array of arrays (important!)
    const examples = [];
    for (let item of mesExamplesArray) {
        // remove <START> {Example Dialogue:} and replace \r\n with just \n
        let replaced = item.replace(/<START>/i, '{Example Dialogue:}').replace(/\r/gm, '');
        let parsed = parseExampleIntoIndividual(replaced, true);
        // add to the example message blocks array
        examples.push(parsed);
    }
    return examples;
}

/**
 * One-time setup for prompt manager module.
 *
 * @param openAiSettings
 * @returns {PromptManager|null}
 */
function setupChatCompletionPromptManager(openAiSettings) {
    // Do not set up prompt manager more than once
    if (promptManager) {
        promptManager.render(false);
        return promptManager;
    }

    promptManager = new PromptManager();

    const configuration = {
        prefix: 'completion_',
        containerIdentifier: 'completion_prompt_manager',
        listIdentifier: 'completion_prompt_manager_list',
        toggleDisabled: [],
        sortableDelay: getSortableDelay(),
        defaultPrompts: {
            main: default_main_prompt,
            nsfw: default_nsfw_prompt,
            jailbreak: default_jailbreak_prompt,
            enhanceDefinitions: default_enhance_definitions_prompt,
        },
        promptOrder: {
            strategy: 'global',
            dummyId: 100001,
        },
    };

    promptManager.saveServiceSettings = () => {
        saveSettingsDebounced();
        return saveSettingsDebounced.whenSettled();
    };

    promptManager.tryGenerate = () => {
        if (characters[this_chid]) {
            return Generate('normal', {}, true);
        } else {
            return Promise.resolve();
        }
    };

    promptManager.tokenHandler = tokenHandler;

    promptManager.init(configuration, openAiSettings);
    promptManager.render(false);

    return promptManager;
}

/**
 * Parses the example messages into individual messages.
 * @param {string} messageExampleString - The string containing the example messages
 * @param {boolean} appendNamesForGroup - Whether to append the character name for group chats
 * @returns {Message[]} Array of message objects
 */
export function parseExampleIntoIndividual(messageExampleString, appendNamesForGroup = true) {
    const groupBotNames = getGroupNames().map(name => `${name}:`);

    let result = []; // array of msgs
    let tmp = messageExampleString.split('\n');
    let cur_msg_lines = [];
    let in_user = false;
    let in_bot = false;
    let botName = name2;

    // DRY my cock and balls :)
    function add_msg(name, role, system_name) {
        // join different newlines (we split them by \n and join by \n)
        // remove char name
        // strip to remove extra spaces
        let parsed_msg = cur_msg_lines.join('\n').replace(name + ':', '').trim();

        if (appendNamesForGroup && selected_group && ['example_user', 'example_assistant'].includes(system_name)) {
            parsed_msg = `${name}: ${parsed_msg}`;
        }

        result.push({ 'role': role, 'content': parsed_msg, 'name': system_name });
        cur_msg_lines = [];
    }
    // skip first line as it'll always be "This is how {bot name} should talk"
    for (let i = 1; i < tmp.length; i++) {
        let cur_str = tmp[i];
        // if it's the user message, switch into user mode and out of bot mode
        // yes, repeated code, but I don't care
        if (cur_str.startsWith(name1 + ':')) {
            in_user = true;
            // we were in the bot mode previously, add the message
            if (in_bot) {
                add_msg(botName, 'system', 'example_assistant');
            }
            in_bot = false;
        } else if (cur_str.startsWith(name2 + ':') || groupBotNames.some(n => cur_str.startsWith(n))) {
            if (!cur_str.startsWith(name2 + ':') && groupBotNames.length) {
                botName = cur_str.split(':')[0];
            }

            in_bot = true;
            // we were in the user mode previously, add the message
            if (in_user) {
                add_msg(name1, 'system', 'example_user');
            }
            in_user = false;
        }
        // push the current line into the current message array only after checking for presence of user/bot
        cur_msg_lines.push(cur_str);
    }
    // Special case for last message in a block because we don't have a new message to trigger the switch
    if (in_user) {
        add_msg(name1, 'system', 'example_user');
    } else if (in_bot) {
        add_msg(botName, 'system', 'example_assistant');
    }
    return result;
}

export function formatWorldInfo(value, { wiFormat = null } = {}) {
    if (!value) {
        return '';
    }

    const format = wiFormat ?? oai_settings.wi_format;

    if (!format.trim()) {
        return value;
    }

    return stringFormat(format, value);
}

function normalizeWorldInfoEntries(entries) {
    return Array.isArray(entries)
        ? entries
            .map(entry => typeof entry === 'string' ? entry : String(entry ?? ''))
            .filter(entry => entry.length > 0)
        : [];
}

function formatSplitWorldInfoEntries(entries, { wiFormat = null } = {}) {
    const format = String(wiFormat ?? oai_settings.wi_format ?? '');

    if (!format.trim() || format === default_wi_format) {
        return [...entries];
    }

    const placeholderCount = (format.match(/\{0\}/g) || []).length;
    if (placeholderCount !== 1) {
        return [formatWorldInfo(entries.join('\n'), { wiFormat: format })];
    }

    const [prefix, suffix] = format.split('{0}');
    const lastIndex = entries.length - 1;

    return entries.map((entry, index) => `${index === 0 ? prefix : ''}${entry}${index === lastIndex ? suffix : ''}`);
}

function getWorldInfoMessageContents(entries, { wiFormat = null } = {}) {
    const normalizedEntries = normalizeWorldInfoEntries(entries);
    if (normalizedEntries.length === 0) {
        return [];
    }

    return formatSplitWorldInfoEntries(normalizedEntries, { wiFormat });
}

/**
 * This function populates the injections in the conversation.
 *
 * @param {Prompt[]} prompts - Array containing injection prompts.
 * @param {Object[]} messages - Array containing all messages.
 * @returns {Promise<Object[]>} - Array containing all messages with injections.
 */
async function populationInjectionPrompts(prompts, messages) {
    let totalInsertedMessages = 0;

    const roleTypes = {
        'system': extension_prompt_roles.SYSTEM,
        'user': extension_prompt_roles.USER,
        'assistant': extension_prompt_roles.ASSISTANT,
    };

    const maxDepth = getExtensionPromptMaxDepth();
    for (let i = 0; i <= maxDepth; i++) {
        // Get prompts for current depth
        const depthPrompts = prompts.filter(prompt => prompt.injection_depth === i && prompt.content);

        const roleMessages = [];
        const separator = '\n';
        const wrap = false;

        // Group prompts by priority
        const extensionPromptsOrder = '100';
        const orderGroups = {
            [extensionPromptsOrder]: [],
        };
        for (const prompt of depthPrompts) {
            const order = prompt.injection_order ?? 100;
            if (!orderGroups[order]) {
                orderGroups[order] = [];
            }
            orderGroups[order].push(prompt);
        }

        // Process each order group in order (b - a = low to high ; a - b = high to low)
        const orders = Object.keys(orderGroups).sort((a, b) => +b - +a);
        for (const order of orders) {
            const orderPrompts = orderGroups[order];

            // Order of priority for roles (most important go lower)
            const roles = ['system', 'user', 'assistant'];
            for (const role of roles) {
                const rolePrompts = orderPrompts
                    .filter(prompt => prompt.role === role)
                    .map(x => x.content)
                    .join(separator);

                // Get extension prompt
                const extensionPrompt = order === extensionPromptsOrder
                    ? await getExtensionPrompt(extension_prompt_types.IN_CHAT, i, separator, roleTypes[role], wrap)
                    : '';
                const jointPrompt = [rolePrompts, extensionPrompt].filter(x => x).map(x => x.trim()).join(separator);

                if (jointPrompt && jointPrompt.length) {
                    roleMessages.push({ 'role': role, 'content': jointPrompt, injected: true });
                }
            }
        }

        if (roleMessages.length) {
            const injectIdx = i + totalInsertedMessages;
            messages.splice(injectIdx, 0, ...roleMessages);
            totalInsertedMessages += roleMessages.length;
        }
    }

    messages = messages.reverse();
    return messages;
}

/**
 * Populates the chat history of the conversation.
 * @param {object[]} messages - Array containing all messages.
 * @param {import('./PromptManager').PromptCollection} prompts - Map object containing all prompts where the key is the prompt identifier and the value is the prompt object.
 * @param {ChatCompletion} chatCompletion - An instance of ChatCompletion class that will be populated with the prompts.
 * @param type
 * @param cyclePrompt
 */
async function populateChatHistory(messages, prompts, chatCompletion, type = null, cyclePrompt = null, pauseTurnResume = false, dryRun = false, { settings = oai_settings, pm = promptManager } = {}) {
    if (!prompts.has('chatHistory')) {
        return;
    }

    chatCompletion.add(new MessageCollection('chatHistory'), prompts.index('chatHistory'));

    // Reserve budget for new chat message
    const newChat = selected_group ? settings.new_group_chat_prompt : settings.new_chat_prompt;
    const newChatMessage = await Message.createAsync('system', substituteParams(newChat), 'newMainChat');
    chatCompletion.reserveBudget(newChatMessage);

    // Reserve budget for group nudge
    let groupNudgeMessage = null;
    const noGroupNudgeTypes = ['impersonate'];
    if (selected_group && prompts.has('groupNudge') && !noGroupNudgeTypes.includes(type)) {
        groupNudgeMessage = await Message.fromPromptAsync(prompts.get('groupNudge'));
        chatCompletion.reserveBudget(groupNudgeMessage);
    }

    // Reserve budget for continue nudge
    const lastNonInjectedMessage = messages.findLast(x => !x.injected);
    const isClaudePauseTurnResume = Boolean(pauseTurnResume)
        || (type === 'continue'
            && settings.chat_completion_source === chat_completion_sources.CLAUDE
            && isClaudePauseTurnMessage(lastNonInjectedMessage));
    let continueMessageCollection = null;
    if (type === 'continue' && cyclePrompt && !settings.continue_prefill && !isClaudePauseTurnResume) {
        const groupMembers = pm.getActiveGroupCharacters();
        const continueNudgeContent = substituteParams(settings.continue_nudge_prompt, {
            dynamicMacros: { lastChatMessage: String(cyclePrompt).trim() },
            ...(groupMembers.length > 0 ? { groupOverride: groupMembers.join(', ') } : {}),
        });
        const promptObject = {
            identifier: 'continueNudge',
            role: 'system',
            content: continueNudgeContent,
            system_prompt: true,
        };
        continueMessageCollection = new MessageCollection('continueNudge');
        const continueMessageIndex = messages.findLastIndex(x => !x.injected);
        if (continueMessageIndex >= 0) {
            const continueMessage = messages.splice(continueMessageIndex, 1)[0];
            const prompt = new Prompt(continueMessage);
            const chatMessage = await Message.fromPromptAsync(pm.preparePrompt(prompt));
            if (typeof continueMessage.reasoning === 'string' && continueMessage.reasoning.length > 0) {
                chatMessage.reasoning = continueMessage.reasoning;
            }
            if (Array.isArray(continueMessage.reasoning_blocks) && continueMessage.reasoning_blocks.length > 0) {
                chatMessage.reasoning_blocks = continueMessage.reasoning_blocks;
            }
            if (Array.isArray(continueMessage.reasoning_details) && continueMessage.reasoning_details.length > 0) {
                chatMessage.reasoning_details = continueMessage.reasoning_details;
            }
            if (Array.isArray(continueMessage.native_parts) && continueMessage.native_parts.length > 0) {
                chatMessage.native_parts = continueMessage.native_parts;
            }
            if (Array.isArray(continueMessage.native_content_blocks) && continueMessage.native_content_blocks.length > 0) {
                chatMessage.native_content_blocks = continueMessage.native_content_blocks;
            }
            if (Array.isArray(continueMessage.responses_output_items) && continueMessage.responses_output_items.length > 0) {
                chatMessage.responses_output_items = continueMessage.responses_output_items;
            }
            continueMessageCollection.add(chatMessage);
        }
        const continueNudgePrompt = new Prompt(promptObject);
        const continueNudgeMessage = await Message.fromPromptAsync(continueNudgePrompt);
        continueMessageCollection.add(continueNudgeMessage);
        chatCompletion.reserveBudget(continueMessageCollection);
    }

    const lastChatPrompt = messages[messages.length - 1];
    const message = await Message.createAsync('user', settings.send_if_empty, 'emptyUserMessageReplacement');
    if (!isClaudePauseTurnResume && lastChatPrompt && lastChatPrompt.role === 'assistant' && settings.send_if_empty && chatCompletion.canAfford(message)) {
        chatCompletion.insert(message, 'chatHistory');
    }

    const imageInlining = isImageInliningSupported(settings);
    const videoInlining = isVideoInliningSupported(settings);
    const audioInlining = isAudioInliningSupported(settings);
    const fileInlining = getFileInlining(settings);
    const canUseTools = ToolManager.isToolCallingSupported(settings, getChatCompletionModel(settings));
    const includeSignature = isReasoningSignatureSupported(settings);
    const isToolReasoningProvider = interleaved_reasoning_providers.includes(settings.chat_completion_source);
    const toolReasoningMode = isToolReasoningProvider
        ? getEffectiveToolReasoningMode(settings)
        : tool_reasoning_modes.DISABLED;
    const includeToolReasoning = toolReasoningMode !== tool_reasoning_modes.DISABLED;
    const lastUserIdx = messages.findLastIndex(x => x.role === 'user');

    // Insert chat messages as long as there is budget available
    const chatPool = [...messages].reverse();
    const chatEntries = [];
    const batchedMessageDefinitions = [];

    for (let index = 0; index < chatPool.length; index++) {
        const chatPrompt = chatPool[index];
        const prompt = new Prompt(chatPrompt);
        prompt.identifier = `chatHistory-${messages.length - index}`;
        // Injected depth prompts (PromptManager absolute prompts & in-chat
        // extension prompts) were already macro-evaluated before insertion.
        const preparedPrompt = chatPrompt.injected ? prompt : pm.preparePrompt(prompt);
        const messageName = pm.serviceSettings.names_behavior === character_names_behavior.COMPLETION && prompt.name
            ? (pm.isValidName(prompt.name) ? prompt.name : pm.sanitizeName(prompt.name))
            : undefined;
        const invocations = canUseTools && Array.isArray(chatPrompt.invocations)
            ? chatPrompt.invocations
            : [];
        const shouldCountSignature = invocations.length > 0 && includeSignature && Boolean(chatPrompt.signature);
        const reasoning = typeof chatPrompt.reasoning === 'string' && chatPrompt.reasoning.length > 0
            ? chatPrompt.reasoning
            : null;
        const reasoningBlocks = Array.isArray(chatPrompt.reasoning_blocks) && chatPrompt.reasoning_blocks.length > 0
            ? chatPrompt.reasoning_blocks
            : null;
        const reasoningDetails = Array.isArray(chatPrompt.reasoning_details) && chatPrompt.reasoning_details.length > 0
            ? chatPrompt.reasoning_details
            : null;
        const nativeParts = Array.isArray(chatPrompt.native_parts) && chatPrompt.native_parts.length > 0
            ? chatPrompt.native_parts
            : null;
        const nativeContentBlocks = Array.isArray(chatPrompt.native_content_blocks) && chatPrompt.native_content_blocks.length > 0
            ? chatPrompt.native_content_blocks
            : null;
        const responsesOutputItems = Array.isArray(chatPrompt.responses_output_items) && chatPrompt.responses_output_items.length > 0
            ? chatPrompt.responses_output_items
            : null;
        const chatMessageDefinition = {
            role: preparedPrompt.role,
            content: preparedPrompt.content,
            identifier: preparedPrompt.identifier || prompt.identifier,
            ...(messageName ? { name: messageName } : {}),
            ...(invocations.length > 0 ? { tool_calls: Message.formatToolCalls(invocations, includeSignature) } : {}),
            ...(shouldCountSignature ? { signature: chatPrompt.signature } : {}),
            ...(reasoning ? { reasoning } : {}),
            ...(reasoningBlocks ? { reasoning_blocks: reasoningBlocks } : {}),
            ...(reasoningDetails ? { reasoning_details: reasoningDetails } : {}),
            ...(nativeParts ? { native_parts: nativeParts } : {}),
            ...(nativeContentBlocks ? { native_content_blocks: nativeContentBlocks } : {}),
            ...(responsesOutputItems ? { responses_output_items: responsesOutputItems } : {}),
        };
        const chatMessageIndex = batchedMessageDefinitions.length;
        batchedMessageDefinitions.push(chatMessageDefinition);

        const toolResultStartIndex = batchedMessageDefinitions.length;
        if (invocations.length > 0) {
            batchedMessageDefinitions.push(...invocations.slice().reverse().map((invocation) => ({
                role: 'tool',
                content: invocation.result || '[No content]',
                identifier: invocation.id,
            })));
        }

        chatEntries.push({
            chatPrompt,
            chatMessageIndex,
            toolResultStartIndex,
            toolResultCount: invocations.length,
            postCountSignature: !shouldCountSignature && includeSignature ? chatPrompt.signature : null,
        });
    }

    const batchedMessages = await Message.createManyAsync(batchedMessageDefinitions);
    let skippedLatestUserMedia = false;
    for (const entry of chatEntries) {
        const chatMessage = batchedMessages[entry.chatMessageIndex];
        const isLatestUserMessage = entry.chatPrompt === lastNonInjectedMessage && entry.chatPrompt.role === 'user';

        if (entry.postCountSignature) {
            chatMessage.signature = entry.postCountSignature;
        }

        /**
         * Inline a media attachment into the chat message.
         * @param {MediaAttachment} media - The media attachment to inline.
         */
        async function inlineMediaAttachment(media) {
            if (!media || !media.url) {
                return;
            }
            if (!media.type) {
                media.type = MEDIA_TYPE.IMAGE;
            }
            let attached = false;
            if (media.type === MEDIA_TYPE.IMAGE) {
                if (imageInlining) {
                    attached = await chatMessage.addImage(media.url, { dryRun, inlineImageQuality: settings.inline_image_quality, chatCompletionSource: settings.chat_completion_source });
                } else if (isLatestUserMessage) {
                    skippedLatestUserMedia = true;
                }
            } else if (media.type === MEDIA_TYPE.VIDEO) {
                if (videoInlining) {
                    attached = await chatMessage.addVideo(media.url, { dryRun, inlineImageQuality: settings.inline_image_quality });
                } else if (isLatestUserMessage) {
                    skippedLatestUserMedia = true;
                }
            } else if (media.type === MEDIA_TYPE.AUDIO) {
                if (audioInlining) {
                    attached = await chatMessage.addAudio(media.url, { dryRun });
                } else if (isLatestUserMessage) {
                    skippedLatestUserMedia = true;
                }
            }
            if (attached) {
                const keepGeminiNativeForImage = media.type === MEDIA_TYPE.IMAGE
                    && chatMessage.role === 'assistant'
                    && hasNativePartsInlineImage(chatMessage.native_parts);
                if (!keepGeminiNativeForImage) {
                    chatMessage.native_parts = null;
                }
                chatMessage.native_content_blocks = null;
                chatMessage.responses_output_items = null;
            }
        }

        const activeMedia = [];
        if (Array.isArray(entry.chatPrompt.media) && entry.chatPrompt.media.length) {
            if (entry.chatPrompt.mediaDisplay === MEDIA_DISPLAY.LIST) {
                for (const media of entry.chatPrompt.media) {
                    if (media?.url) activeMedia.push(media);
                }
            }
            if (entry.chatPrompt.mediaDisplay === MEDIA_DISPLAY.GALLERY) {
                const media = entry.chatPrompt.media[entry.chatPrompt.mediaIndex];
                if (media?.url) activeMedia.push(media);
            }
        }

        if (hasNativePartsInlineImage(chatMessage.native_parts, { includeThought: true })) {
            const hasNonThoughtInlineImage = hasNativePartsInlineImage(chatMessage.native_parts);
            if (!imageInlining) {
                chatMessage.native_parts = null;
            } else if (hasNonThoughtInlineImage && activeMedia.length === 0) {
                chatMessage.native_parts = null;
            }
        }

        for (const media of activeMedia) {
            await inlineMediaAttachment(media);
        }

        const fileAttachOutcome = await processMessageFileAttachments({
            files: entry.chatPrompt.files,
            fileInlining,
            mediaInlining: Boolean(settings.media_inlining),
            isLatestUserMessage,
            dryRun,
            attachFile: async (file) => {
                const attached = await chatMessage.addFile(file, { dryRun });
                if (attached) {
                    chatMessage.native_parts = null;
                    chatMessage.native_content_blocks = null;
                    chatMessage.responses_output_items = null;
                }
                return attached;
            },
        });

        if (isLatestUserMessage && skippedLatestUserMedia && !dryRun) {
            const warning = !settings.media_inlining
                ? t`Attached media was not sent because "Send inline media" is disabled in the current preset.`
                : t`Attached media was not sent because the current API source does not support inline media for this attachment type.`;
            toastr.warning(warning, '', { preventDuplicates: true });
            skippedLatestUserMedia = false;
        }

        if (fileAttachOutcome.warningReason) {
            const warning = fileAttachOutcome.warningReason === 'media_inlining_disabled'
                ? t`Attached document was not sent because "Send inline media" is disabled in the current preset.`
                : t`Attached document was not sent because the current API source does not support native file attachments for this file type.`;
            toastr.warning(warning, '', { preventDuplicates: true });
        }

        if (canUseTools && Array.isArray(entry.chatPrompt.invocations) && entry.chatPrompt.invocations.length > 0) {
            const promptIdx = messages.indexOf(entry.chatPrompt);
            const reasoningIsEligible = toolReasoningMode !== tool_reasoning_modes.DISABLED
                && promptIdx > lastUserIdx;
            let previousAssistantReasoning = '';
            if (reasoningIsEligible) {
                if (toolReasoningMode === tool_reasoning_modes.ACTIVE_CHAIN) {
                    // Strict chain mode: skip tool/tool-call messages, then use only the first assistant text boundary.
                    for (let idx = promptIdx - 1; idx > lastUserIdx; idx--) {
                        const candidate = messages[idx];
                        if (candidate?.role === 'tool') {
                            continue;
                        }
                        if (candidate?.role === 'assistant' && Array.isArray(candidate.invocations)) {
                            continue;
                        }
                        const hasAssistantText = candidate?.role === 'assistant'
                            && !Array.isArray(candidate.invocations)
                            && typeof candidate.content === 'string'
                            && candidate.content.trim().length > 0;
                        if (hasAssistantText) {
                            previousAssistantReasoning = String(candidate.reasoning ?? '');
                        }
                        break;
                    }
                } else if (toolReasoningMode === tool_reasoning_modes.SINCE_LAST_USER) {
                    // Broad mode: use the latest assistant text reasoning anywhere since the last user.
                    for (let idx = promptIdx - 1; idx > lastUserIdx; idx--) {
                        const candidate = messages[idx];
                        const hasAssistantText = candidate?.role === 'assistant'
                            && !Array.isArray(candidate.invocations)
                            && typeof candidate.content === 'string'
                            && candidate.content.trim().length > 0;
                        if (!hasAssistantText) {
                            continue;
                        }
                        const candidateReasoning = String(candidate.reasoning ?? '');
                        if (candidateReasoning) {
                            previousAssistantReasoning = candidateReasoning;
                            break;
                        }
                    }
                }
            }
            /** @type {import('./tool-calling.js').ToolInvocation[]} */
            const invocations = entry.chatPrompt.invocations.map(invocation => {
                const clone = structuredClone(invocation);
                if (!reasoningIsEligible) {
                    delete clone.reasoning;
                } else if (previousAssistantReasoning && !clone.reasoning) {
                    // Fall back to adjacent assistant-text reasoning only when the invocation has none of its own.
                    clone.reasoning = previousAssistantReasoning;
                }
                return clone;
            });
            const toolCallMessage = await Message.createAsync(chatMessage.role, undefined, 'toolCall-' + chatMessage.identifier);
            toolCallMessage.content = chatMessage.content;
            applyToolCallReplayFields(toolCallMessage, chatMessage, { includeSignature });
            const resolvedReasoning = resolveToolCallMessageReasoning({
                chatMessage,
                invocations,
                isToolReasoningProvider,
                reasoningIsEligible,
                includeToolReasoning,
            });
            const toolResultMessages = await Promise.all(invocations.slice().reverse().map((invocation) => Message.createAsync('tool', invocation.result || '[No content]', invocation.id)));
            await toolCallMessage.setToolCalls(invocations, includeSignature, includeToolReasoning, {
                reasoningOverride: resolvedReasoning,
            });
            if (chatCompletion.canAffordAll([toolCallMessage, ...toolResultMessages])) {
                for (const resultMessage of toolResultMessages) {
                    chatCompletion.insertAtStart(resultMessage, 'chatHistory');
                }
                chatCompletion.insertAtStart(toolCallMessage, 'chatHistory');
            } else {
                break;
            }

            continue;
        }

        if (chatCompletion.canAfford(chatMessage)) {
            chatCompletion.insertAtStart(chatMessage, 'chatHistory');
        } else {
            break;
        }
    }

    // Insert and free new chat
    chatCompletion.freeBudget(newChatMessage);
    chatCompletion.insertAtStart(newChatMessage, 'chatHistory');

    // Reserve budget for group nudge
    if (selected_group && groupNudgeMessage) {
        chatCompletion.freeBudget(groupNudgeMessage);
        chatCompletion.insertAtEnd(groupNudgeMessage, 'chatHistory');
    }

    // Insert and free continue nudge
    if (type === 'continue' && continueMessageCollection) {
        chatCompletion.freeBudget(continueMessageCollection);
        chatCompletion.add(continueMessageCollection, -1);
    }
}

/**
 * This function populates the dialogue examples in the conversation.
 *
 * @param {import('./PromptManager').PromptCollection} prompts - Map object containing all prompts where the key is the prompt identifier and the value is the prompt object.
 * @param {ChatCompletion} chatCompletion - An instance of ChatCompletion class that will be populated with the prompts.
 * @param {Object[]} messageExamples - Array containing all message examples.
 */
async function populateDialogueExamples(prompts, chatCompletion, messageExamples, { settings = oai_settings } = {}) {
    if (!prompts.has('dialogueExamples')) {
        return;
    }

    chatCompletion.add(new MessageCollection('dialogueExamples'), prompts.index('dialogueExamples'));
    if (Array.isArray(messageExamples) && messageExamples.length) {
        const newExampleChat = await Message.createAsync('system', substituteParams(settings.new_example_chat_prompt), 'newChat');
        for (const dialogue of [...messageExamples]) {
            const dialogueIndex = messageExamples.indexOf(dialogue);
            const chatMessages = await Message.createManyAsync(dialogue.map((prompt, promptIndex) => ({
                role: 'system',
                content: prompt.content || '',
                identifier: `dialogueExamples ${dialogueIndex}-${promptIndex}`,
                name: prompt.name,
            })));

            if (!chatCompletion.canAffordAll([newExampleChat, ...chatMessages])) {
                break;
            }

            chatCompletion.insert(newExampleChat, 'dialogueExamples');
            for (const chatMessage of chatMessages) {
                chatCompletion.insert(chatMessage, 'dialogueExamples');
            }
        }
    }
}

/**
 * @param {number} position - Prompt position in the extensions object.
 * @returns {string|false} - The prompt position for prompt collection.
 */
export function getPromptPosition(position) {
    if (position == extension_prompt_types.BEFORE_PROMPT) {
        return 'start';
    }

    if (position == extension_prompt_types.IN_PROMPT) {
        return 'end';
    }

    return false;
}

/**
 * Gets a Chat Completion role based on the prompt role.
 * @param {number} role Role of the prompt.
 * @returns {string} Mapped role.
 */
export function getPromptRole(role) {
    switch (role) {
        case extension_prompt_roles.SYSTEM:
            return 'system';
        case extension_prompt_roles.USER:
            return 'user';
        case extension_prompt_roles.ASSISTANT:
            return 'assistant';
        default:
            return 'system';
    }
}

/**
 * Populate a chat conversation by adding prompts to the conversation and managing system and user prompts.
 *
 * @param {import('./PromptManager.js').PromptCollection} prompts - PromptCollection containing all prompts where the key is the prompt identifier and the value is the prompt object.
 * @param {ChatCompletion} chatCompletion - An instance of ChatCompletion class that will be populated with the prompts.
 * @param {Object} options - An object with optional settings.
 * @param {string} options.bias - A bias to be added in the conversation.
 * @param {string} options.quietPrompt - Instruction prompt for extras
 * @param {string} options.quietImage - Image prompt for extras
 * @param {string} options.type - The type of the chat, can be 'impersonate'.
 * @param {string} options.cyclePrompt - The last prompt in the conversation.
 * @param {string[]} [options.worldInfoBeforeEntries] - Raw world info entries before the main conversation.
 * @param {string[]} [options.worldInfoAfterEntries] - Raw world info entries after the main conversation.
 * @param {object[]} options.messages - Array containing all messages.
 * @param {object[]} options.messageExamples - Array containing all message examples.
 * @returns {Promise<void>}
 */
async function populateChatCompletion(prompts, chatCompletion, { bias, quietPrompt, quietImage, type, cyclePrompt, worldInfoBeforeEntries, worldInfoAfterEntries, messages, messageExamples, dryRun = false, settings = oai_settings, pm = promptManager }) {
    // Helper function for preparing a prompt, that already exists within the prompt collection, for completion
    const addToChatCompletion = async (source, target = null) => {
        // We need the prompts array to determine a position for the source.
        if (false === prompts.has(source)) return;

        if (pm.isPromptDisabledForActiveCharacter(source) && source !== 'main') {
            pm.log(`Skipping prompt ${source} because it is disabled`);
            return;
        }

        const prompt = prompts.get(source);

        if (!isPromptInjectionPosition(prompt, INJECTION_POSITION.RELATIVE)) {
            pm.log(`Skipping prompt ${source} because it is not a relative prompt`);
            return;
        }

        const index = target ? prompts.index(target) : prompts.index(source);
        const collection = new MessageCollection(source);
        if (source === 'worldInfoBefore' || source === 'worldInfoAfter') {
            const messageContents = getWorldInfoMessageContents(
                source === 'worldInfoBefore' ? worldInfoBeforeEntries : worldInfoAfterEntries,
                { wiFormat: settings.wi_format },
            );

            if (messageContents.length === 0) {
                return;
            }

            const batchedMessages = await Message.createManyAsync(messageContents.map((content, entryIndex) => ({
                role: prompt.role,
                content,
                identifier: `${source}-${entryIndex + 1}`,
            })));

            for (const message of batchedMessages) {
                collection.add(message);
            }
        } else {
            const message = await Message.fromPromptAsync(prompt);
            collection.add(message);
        }

        chatCompletion.add(collection, index);
    };

    chatCompletion.reserveBudget(3); // every reply is primed with <|start|>assistant<|message|>
    // Character and world information
    await addToChatCompletion('worldInfoBefore');
    await addToChatCompletion('main');
    await addToChatCompletion('worldInfoAfter');
    await addToChatCompletion('charDescription');
    await addToChatCompletion('charPersonality');
    await addToChatCompletion('scenario');
    await addToChatCompletion('personaDescription');

    // Collection of control prompts that will always be positioned last
    chatCompletion.setOverriddenPrompts(prompts.overriddenPrompts);
    const controlPrompts = new MessageCollection('controlPrompts');

    // Add quiet prompt to control prompts
    // This should always be last, even in control prompts. Add all further control prompts BEFORE this prompt
    const quietPromptEntry = getRelativePromptById(prompts, 'quietPrompt');
    const quietPromptMessage = quietPromptEntry ? await Message.fromPromptAsync(quietPromptEntry) : null;
    if (quietPromptMessage && quietPromptMessage.content) {
        if (isImageInliningSupported(settings) && quietImage) {
            await quietPromptMessage.addImage(quietImage, { dryRun, inlineImageQuality: settings.inline_image_quality, chatCompletionSource: settings.chat_completion_source });
        }

        controlPrompts.add(quietPromptMessage);
    }

    chatCompletion.reserveBudget(controlPrompts);

    // Add ordered system and user prompts
    const systemPrompts = ['nsfw', 'jailbreak'];
    const { userRelativePromptIds: userRelativePrompts, absolutePrompts, attachedPrompts } = getPromptInjectionGroups(prompts);

    for (const identifier of [...systemPrompts, ...userRelativePrompts]) {
        await addToChatCompletion(identifier);
    }

    // Add enhance definition instruction
    if (prompts.has('enhanceDefinitions')) await addToChatCompletion('enhanceDefinitions');

    // Bias
    if (bias && bias.trim().length) await addToChatCompletion('bias');

    const injectToMain = async (/** @type {Prompt} */ prompt, /** @type {string|number} */ position) => {
        if (!isPromptInjectionPosition(prompt, INJECTION_POSITION.RELATIVE)) {
            return;
        }
        if (chatCompletion.has('main')) {
            const message = await Message.fromPromptAsync(prompt);
            chatCompletion.insert(message, 'main', position);
        } else {
            // Convert the relative prompt to an injection and place it relative to main prompt
            // Keeping prompts in the same order bucket will squash them together during in-chat injection
            const indexOfMain = absolutePrompts.findIndex(p => p.identifier === 'main');
            if (indexOfMain >= 0) {
                const main = absolutePrompts[indexOfMain];
                const promptCopy = new Prompt(prompt);
                promptCopy.role = main.role;
                promptCopy.injection_position = main.injection_position;
                promptCopy.injection_depth = main.injection_depth;
                promptCopy.injection_order = main.injection_order;
                const newIndex = position === 'end' ? indexOfMain + 1 : indexOfMain;
                absolutePrompts.splice(newIndex, 0, promptCopy);
            }
        }
    };

    const knownPrompts = [
        'authorsNote',
        'vectorsMemory',
        'vectorsDataBank',
        'smartContext',
    ];

    // Known relative extension prompts
    for (const key of knownPrompts) {
        if (prompts.has(key)) {
            const prompt = prompts.get(key);
            if (prompt.position) {
                await injectToMain(prompt, prompt.position);
            }
        }
    }

    // Other relative extension prompts
    for (const prompt of prompts.collection.filter(p => p.extension && p.position)) {
        await injectToMain(prompt, prompt.position);
    }

    // Pre-allocation of tokens for tool data
    if (ToolManager.canPerformToolCalls(type, settings, getChatCompletionModel(settings))) {
        const toolData = {};
        await ToolManager.registerFunctionToolsOpenAI(toolData);
        const toolMessage = [{ role: 'user', content: JSON.stringify(toolData) }];
        const toolTokens = await tokenHandler.countAsync(toolMessage);
        chatCompletion.reserveBudget(toolTokens);
    }

    // Apply attach-existing prompts before later prompt assembly mutates the history.
    // This keeps indexing anchored to real chat turns instead of synthetic completion rows.
    if (attachedPrompts.length > 0) {
        applyAttachedPromptsToMessages(attachedPrompts, messages, {
            warn: (msg) => {
                console.warn(msg);
                toastr.warning(msg);
            },
        });
    }

    // Displace the message to be continued from its original position before performing in-chat injections.
    // On Claude pause_turn continuation, keep the paused assistant turn verbatim as the trailing
    // control prompt so depth-0 injections and post-history prompts preserve Round 1's exact prefix
    // without flipping or following the paused assistant content blocks.
    const isClaudePauseTurnResume = type === 'continue'
        && settings.chat_completion_source === chat_completion_sources.CLAUDE
        && isClaudePauseTurnMessage(messages[0]);
    if (isClaudePauseTurnResume) {
        const pausedMessage = messages.shift();
        const namesInCompletion = settings.names_behavior === character_names_behavior.COMPLETION;
        const pauseTurnMessage = await Message.createAsync(pausedMessage.role, pausedMessage.content ?? '', 'claudePauseTurn');
        if (pausedMessage.name && namesInCompletion) {
            await pauseTurnMessage.setName(pm.sanitizeName(pausedMessage.name));
        }
        if (typeof pausedMessage.reasoning === 'string' && pausedMessage.reasoning.length > 0) {
            pauseTurnMessage.reasoning = pausedMessage.reasoning;
        }
        if (Array.isArray(pausedMessage.reasoning_blocks) && pausedMessage.reasoning_blocks.length > 0) {
            pauseTurnMessage.reasoning_blocks = pausedMessage.reasoning_blocks;
        }
        if (Array.isArray(pausedMessage.reasoning_details) && pausedMessage.reasoning_details.length > 0) {
            pauseTurnMessage.reasoning_details = pausedMessage.reasoning_details;
        }
        if (Array.isArray(pausedMessage.native_parts) && pausedMessage.native_parts.length > 0) {
            pauseTurnMessage.native_parts = pausedMessage.native_parts;
        }
        if (Array.isArray(pausedMessage.native_content_blocks) && pausedMessage.native_content_blocks.length > 0) {
            pauseTurnMessage.native_content_blocks = pausedMessage.native_content_blocks;
        }
        if (Array.isArray(pausedMessage.responses_output_items) && pausedMessage.responses_output_items.length > 0) {
            pauseTurnMessage.responses_output_items = pausedMessage.responses_output_items;
        }
        controlPrompts.add(pauseTurnMessage);
        chatCompletion.reserveBudget(pauseTurnMessage);
    } else if (type === 'continue' && settings.continue_prefill && messages.length) {
        const chatMessage = messages.shift();
        const isAssistantRole = chatMessage.role === 'assistant';
        const supportsAssistantPrefill = settings.chat_completion_source === chat_completion_sources.CLAUDE;
        const namesInCompletion = settings.names_behavior === character_names_behavior.COMPLETION;
        const assistantPrefill = isAssistantRole && supportsAssistantPrefill ? substituteParams(settings.assistant_prefill) : '';
        const messageContent = [assistantPrefill, chatMessage.content].filter(x => x).join('\n\n');
        const continueMessage = await Message.createAsync(chatMessage.role, messageContent, 'continuePrefill');
        chatMessage.name && namesInCompletion && await continueMessage.setName(pm.sanitizeName(chatMessage.name));
        controlPrompts.add(continueMessage);
        chatCompletion.reserveBudget(continueMessage);
    }

    // Add in-chat injections
    messages = await populationInjectionPrompts(absolutePrompts, messages);

    // Decide whether dialogue examples should always be added
    if (power_user.pin_examples) {
        await populateDialogueExamples(prompts, chatCompletion, messageExamples, { settings });
        await populateChatHistory(messages, prompts, chatCompletion, type, cyclePrompt, isClaudePauseTurnResume, dryRun, { settings, pm });
    } else {
        await populateChatHistory(messages, prompts, chatCompletion, type, cyclePrompt, isClaudePauseTurnResume, dryRun, { settings, pm });
        await populateDialogueExamples(prompts, chatCompletion, messageExamples, { settings });
    }

    chatCompletion.freeBudget(controlPrompts);
    if (controlPrompts.collection.length) chatCompletion.add(controlPrompts);
}

/**
 * Combines system prompts with prompt manager prompts
 *
 * @param {Object} options - An object with optional settings.
 * @param {string} options.scenario - The scenario or context of the dialogue.
 * @param {string} options.charPersonality - Description of the character's personality.
 * @param {string} options.name2 - The second name to be used in the messages.
 * @param {string} options.charDescription - Description of the character.
 * @param {string} options.quietPrompt - The quiet prompt to be used in the conversation.
 * @param {string} options.bias - The bias to be added in the conversation.
 * @param {Object} options.extensionPrompts - An object containing additional prompts.
 * @param {string} options.systemPromptOverride - Character card override of the main prompt
 * @param {string} options.jailbreakPromptOverride - Character card override of the PHI
 * @param {string} options.type - The type of generation that triggered the prompt
 * @returns {Promise<Object>} prompts - The prepared and merged system and user-defined prompts.
 */
async function preparePromptsForChatCompletion({ scenario, charPersonality, name2, charDescription, quietPrompt, bias, extensionPrompts, systemPromptOverride, jailbreakPromptOverride, type, settings = oai_settings, pm = promptManager }) {
    const scenarioText = scenario && settings.scenario_format ? substituteParams(settings.scenario_format) : (scenario || '');
    const charPersonalityText = charPersonality && settings.personality_format ? substituteParams(settings.personality_format) : (charPersonality || '');
    const groupNudge = substituteParams(settings.group_nudge_prompt);

    // Create entries for system prompts
    const systemPrompts = [
        // Ordered prompts for which a marker should exist
        { role: 'system', content: '', identifier: 'worldInfoBefore', substituted: true },
        { role: 'system', content: '', identifier: 'worldInfoAfter', substituted: true },
        { role: 'system', content: charDescription, identifier: 'charDescription', substituted: true },
        { role: 'system', content: charPersonalityText, identifier: 'charPersonality', substituted: true },
        { role: 'system', content: scenarioText, identifier: 'scenario', substituted: true },
        // Unordered prompts without marker
        { role: 'system', content: quietPrompt, identifier: 'quietPrompt', substituted: true },
        { role: 'system', content: groupNudge, identifier: 'groupNudge', substituted: true },
        { role: 'assistant', content: bias, identifier: 'bias', substituted: true },
    ];

    // Authors Note
    const authorsNote = extensionPrompts['2_floating_prompt'];
    if (authorsNote && authorsNote.value) systemPrompts.push({
        role: getPromptRole(authorsNote.role),
        content: authorsNote.value,
        identifier: 'authorsNote',
        position: getPromptPosition(authorsNote.position),
        substituted: isExtensionPromptSubstituted(authorsNote),
    });

    // Vectors Memory
    const vectorsMemory = extensionPrompts['3_vectors'];
    if (vectorsMemory && vectorsMemory.value) systemPrompts.push({
        role: 'system',
        content: vectorsMemory.value,
        identifier: 'vectorsMemory',
        position: getPromptPosition(vectorsMemory.position),
        substituted: isExtensionPromptSubstituted(vectorsMemory),
    });

    const vectorsDataBank = extensionPrompts['4_vectors_data_bank'];
    if (vectorsDataBank && vectorsDataBank.value) systemPrompts.push({
        role: getPromptRole(vectorsDataBank.role),
        content: vectorsDataBank.value,
        identifier: 'vectorsDataBank',
        position: getPromptPosition(vectorsDataBank.position),
        substituted: isExtensionPromptSubstituted(vectorsDataBank),
    });

    // Smart Context (ChromaDB)
    const smartContext = extensionPrompts.chromadb;
    if (smartContext && smartContext.value) systemPrompts.push({
        role: 'system',
        content: smartContext.value,
        identifier: 'smartContext',
        position: getPromptPosition(smartContext.position),
        substituted: isExtensionPromptSubstituted(smartContext),
    });

    // Persona Description
    if (power_user.persona_description && power_user.persona_description_position === persona_description_positions.IN_PROMPT) {
        systemPrompts.push({ role: 'system', content: power_user.persona_description, identifier: 'personaDescription' });
    }

    const knownExtensionPrompts = [
        '2_floating_prompt',
        '3_vectors',
        '4_vectors_data_bank',
        'chromadb',
        'PERSONA_DESCRIPTION',
        'QUIET_PROMPT',
        'DEPTH_PROMPT',
    ];

    // Anything that is not a known extension prompt
    for (const key in extensionPrompts) {
        if (Object.hasOwn(extensionPrompts, key)) {
            const prompt = extensionPrompts[key];
            if (knownExtensionPrompts.includes(key)) continue;
            if (!extensionPrompts[key].value) continue;
            if (![extension_prompt_types.BEFORE_PROMPT, extension_prompt_types.IN_PROMPT].includes(prompt.position)) continue;

            const hasFilter = typeof prompt.filter === 'function';
            if (hasFilter && !await prompt.filter()) continue;

            systemPrompts.push({
                identifier: key.replace(/\W/g, '_'),
                position: getPromptPosition(prompt.position),
                role: getPromptRole(prompt.role),
                content: prompt.value,
                extension: true,
                substituted: isExtensionPromptSubstituted(prompt),
            });
        }
    }

    // This is the prompt order defined by the user
    const prompts = pm.getPromptCollection(type);

    // Merge system prompts with prompt manager prompts
    systemPrompts.forEach(prompt => {
        const collectionPrompt = prompts.get(prompt.identifier);

        // Apply system prompt overrides (position/depth/order/role/attach_*) from the prompt manager
        applyPromptManagerOverrides(prompt, collectionPrompt);

        const newPrompt = prompt.substituted ? new Prompt(prompt) : pm.preparePrompt(prompt);
        const markerIndex = prompts.index(prompt.identifier);

        if (-1 !== markerIndex) prompts.collection[markerIndex] = newPrompt;
        else prompts.add(newPrompt);
    });

    // Apply character-specific main prompt
    const systemPrompt = prompts.get('main') ?? null;
    const isSystemPromptDisabled = pm.isPromptDisabledForActiveCharacter('main');
    if (systemPromptOverride && systemPrompt && systemPrompt.forbid_overrides !== true && !isSystemPromptDisabled) {
        const mainOriginalContent = systemPrompt.content;
        systemPrompt.content = formatCardWhitespace(systemPromptOverride);
        const mainReplacement = pm.preparePrompt(systemPrompt, mainOriginalContent);
        prompts.override(mainReplacement, prompts.index('main'));
    }

    // Apply character-specific jailbreak
    const jailbreakPrompt = prompts.get('jailbreak') ?? null;
    const isJailbreakPromptDisabled = pm.isPromptDisabledForActiveCharacter('jailbreak');
    if (jailbreakPromptOverride && jailbreakPrompt && jailbreakPrompt.forbid_overrides !== true && !isJailbreakPromptDisabled) {
        const jbOriginalContent = jailbreakPrompt.content;
        jailbreakPrompt.content = formatCardWhitespace(jailbreakPromptOverride);
        const jbReplacement = pm.preparePrompt(jailbreakPrompt, jbOriginalContent);
        prompts.override(jbReplacement, prompts.index('jailbreak'));
    }

    return prompts;
}

/**
 * Extracts a readable message from an exception thrown while assembling prompts,
 * including cross-realm errors from sandboxed iframes and XHR rejections.
 * @param {any} error Thrown error value
 * @returns {string} Human-readable error message
 */
function formatPromptPreparationError(error) {
    if (typeof error === 'string') {
        return error.trim() || t`Unknown error`;
    }

    if (error && typeof error === 'object') {
        const name = typeof error.name === 'string' ? error.name.trim() : '';
        const message = typeof error.message === 'string'
            ? error.message.trim()
            : (typeof error.error?.message === 'string'
                ? error.error.message.trim()
                : (typeof error.responseJSON?.error?.message === 'string'
                    ? error.responseJSON.error.message.trim()
                    : (typeof error.responseJSON?.message === 'string' ? error.responseJSON.message.trim() : '')));

        if (message) {
            if (name && name !== 'Error' && !message.startsWith(`${name}:`)) {
                return `${name}: ${message}`;
            }
            return message;
        }

        if (typeof error.status === 'number' && error.status > 0) {
            const statusText = typeof error.statusText === 'string' ? error.statusText.trim() : '';
            return statusText ? `HTTP ${error.status} ${statusText}` : `HTTP ${error.status}`;
        }

        if (name) {
            return name;
        }
    }

    return t`Unknown error`;
}

/**
 * Take a configuration object and prepares messages for a chat with OpenAI's chat completion API.
 * Handles prompts, prepares chat history, manages token budget, and processes various user settings.
 *
 * @param {Object} content - System prompts provided by SillyTavern
 * @param {string} content.name2 - The second name to be used in the messages.
 * @param {string} content.charDescription - Description of the character.
 * @param {string} content.charPersonality - Description of the character's personality.
 * @param {string} content.scenario - The scenario or context of the dialogue.
 * @param {string[]} [content.worldInfoBeforeEntries] - Raw world info entries before the main conversation.
 * @param {string[]} [content.worldInfoAfterEntries] - Raw world info entries after the main conversation.
 * @param {string} content.bias - The bias to be added in the conversation.
 * @param {string} content.type - The type of the chat, can be 'impersonate'.
 * @param {string} content.quietPrompt - The quiet prompt to be used in the conversation.
 * @param {string} content.quietImage - Image prompt for extras
 * @param {string} content.cyclePrompt - The last prompt used for chat message continuation.
 * @param {string} content.systemPromptOverride - The system prompt override.
 * @param {string} content.jailbreakPromptOverride - The jailbreak prompt override.
 * @param {object} content.extensionPrompts - An array of additional prompts.
 * @param {object[]} content.messages - An array of messages to be used as chat history.
 * @param {string[]} content.messageExamples - An array of messages to be used as dialogue examples.
 * @param dryRun - Whether this is a live call or not.
 * @returns {Promise<(any[]|boolean)[]>} An array where the first element is the prepared chat and the second element is a boolean flag.
 */
export async function prepareOpenAIMessages({
    name2,
    charDescription,
    charPersonality,
    scenario,
    worldInfoBeforeEntries,
    worldInfoAfterEntries,
    bias,
    type,
    quietPrompt,
    quietImage,
    extensionPrompts,
    cyclePrompt,
    systemPromptOverride,
    jailbreakPromptOverride,
    messages,
    messageExamples,
    llmPresetName = '',
    llmPresetOverride = null,
    presetSettings = null,
}, dryRun) {
    // Without a character selected, there is no way to accurately calculate tokens
    if (!promptManager.activeCharacter && dryRun) return [null, false];

    let effectiveSettings = oai_settings;
    let isIsolatedOverride = false;
    if (presetSettings && typeof presetSettings === 'object' && presetSettings !== oai_settings) {
        effectiveSettings = presetSettings;
        isIsolatedOverride = true;
    } else if (normalizeGenerationPresetOverrideOptions({ llmPresetName, llmPresetOverride }).hasOverride) {
        const prepared = await prepareOpenAIPresetSettings({ llmPresetName, llmPresetOverride });
        effectiveSettings = prepared.settings;
        isIsolatedOverride = prepared.hasOverride;
    }

    const activePromptManager = isIsolatedOverride
        ? promptManager.createEphemeralForSettings(effectiveSettings, {
            tokenHandler: new TokenHandler(countTokensOpenAIAsync, countTokensOpenAIItemsAsync),
        })
        : promptManager;

    const chatCompletion = new ChatCompletion();
    if (power_user.console_log_prompts) chatCompletion.enableLogging();

    const userSettings = activePromptManager.serviceSettings;
    chatCompletion.setTokenBudget(userSettings.openai_max_context, userSettings.openai_max_tokens);
    activePromptManager.error = null;
    let promptError = null;

    try {
        // Merge markers and ordered user prompts with system prompts
        const prompts = await preparePromptsForChatCompletion({
            scenario,
            charPersonality,
            name2,
            charDescription,
            quietPrompt,
            bias,
            extensionPrompts,
            systemPromptOverride,
            jailbreakPromptOverride,
            type,
            settings: effectiveSettings,
            pm: activePromptManager,
        });

        // Fill the chat completion with as much context as the budget allows
        await populateChatCompletion(prompts, chatCompletion, {
            bias,
            quietPrompt,
            quietImage,
            type,
            cyclePrompt,
            worldInfoBeforeEntries,
            worldInfoAfterEntries,
            messages,
            messageExamples,
            dryRun,
            settings: effectiveSettings,
            pm: activePromptManager,
        });
    } catch (error) {
        if (error instanceof TokenBudgetExceededError) {
            toastr.error(t`Mandatory prompts exceed the context size.`);
            chatCompletion.log('Mandatory prompts exceed the context size.');
            activePromptManager.error = t`Not enough free tokens for mandatory prompts. Raise your token limit or disable custom prompts.`;
        } else if (error instanceof InvalidCharacterNameError) {
            toastr.warning(t`An error occurred while counting tokens: Invalid character name`);
            chatCompletion.log('Invalid character name');
            activePromptManager.error = t`The name of at least one character contained whitespaces or special characters. Please check your user and character name.`;
        } else {
            const detail = formatPromptPreparationError(error);
            toastr.error(detail, t`Failed to prepare prompts`, { preventDuplicates: true });
            activePromptManager.error = detail;
            console.error('Unexpected error while preparing prompts', error);
            chatCompletion.log('----- Unexpected error while preparing prompts -----');
            chatCompletion.log(error);
            chatCompletion.log(error?.stack);
            chatCompletion.log('----------------------------------------------------');
            if (!dryRun) {
                promptError = error;
            }
        }
    } finally {
        // Pass chat completion to prompt manager for inspection
        activePromptManager.setChatCompletion(chatCompletion);

        if (effectiveSettings.squash_system_messages && dryRun == false && !promptError) {
            await chatCompletion.squashSystemMessages();
        }

        // All information is up-to-date, render (skip UI render for isolated overrides).
        if (false === dryRun && !isIsolatedOverride) activePromptManager.render(false);
    }

    if (promptError) {
        throw promptError;
    }

    const chat = chatCompletion.getChat(effectiveSettings.chat_completion_source);

    snapshotMessagesForHookReconciliation(chat);
    const eventData = { chat, dryRun };
    await eventSource.emit(event_types.CHAT_COMPLETION_PROMPT_READY, eventData);

    if (!isIsolatedOverride) {
        openai_messages_count = chat.filter(x => !x?.tool_calls && ['user', 'assistant', 'tool'].includes(x?.role)).length || 0;
    }

    return [chat, activePromptManager.tokenHandler.counts];
}

/**
 * Extracts a human-readable message from a Chat Completion error response.
 * Providers can return an error object without a message field, or the error as
 * a plain string. statusText is only used for non-2xx responses, since for an
 * HTTP 200 carrying an error payload it is just "OK" (#5647).
 * @param {object} data Parsed response body
 * @param {Response} response Fetch response
 * @returns {string} Error message to display and throw
 */
function getChatCompletionErrorMessage(data, response) {
    return extractChatCompletionErrorMessage(data, response, t`Unknown error`);
}

/**
 * Handles errors during streaming requests.
 * @param {Response} response
 * @param {string} decoded - response text or decoded stream data
 * @param {object} [options]
 * @param {boolean?} [options.quiet=false] Suppress toast messages
 */
export function tryParseStreamingError(response, decoded, { quiet = false } = {}) {
    let data;
    try {
        data = JSON.parse(decoded);
    } catch {
        // Non-JSON payload; not a structured error frame.
        return;
    }

    if (!data || typeof data !== 'object') {
        return;
    }

    checkQuotaError(data, { quiet });
    checkModerationError(data, { quiet });

    if (data.type === 'error' || data.error) {
        const message = getChatCompletionErrorMessage(data, response);
        !quiet && toastr.error(message, 'Chat Completion API');
        const err = /** @type {any} */ (new Error(message));
        if (response?.status) err.status = response.status;
        if (data.error?.non_retryable === true || data.error?.type === 'capability_conflict') {
            err.nonRetryable = true;
            err.code = data.error.type === 'capability_conflict' ? 'capability_conflict' : (data.error.code || 'non_retryable');
            if (data.error.code) err.conflictCode = data.error.code;
        }
        err.cause = data;
        throw err;
    }

    if (typeof data.message === 'string' && data.message.length > 0) {
        !quiet && toastr.error(data.message, 'Chat Completion API');
        const err = /** @type {any} */ (new Error(data.message));
        if (response?.status) err.status = response.status;
        err.cause = data;
        throw err;
    }

    if (data.detail) {
        const message = getChatCompletionErrorMessage(data, response);
        !quiet && toastr.error(message, 'Chat Completion API');
        const err = /** @type {any} */ (new Error(message));
        if (response?.status) err.status = response.status;
        err.cause = data;
        throw err;
    }
}

/**
 * Checks if the response contains a quota error and displays a popup if it does.
 * @param data
 * @param {object} [options]
 * @param {boolean?} [options.quiet=false] Suppress toast messages
 * @returns {void}
 * @throws {Error}
 */
function checkQuotaError(data, { quiet = false } = {}) {
    if (!data) {
        return;
    }

    if (data.quota_error) {
        !quiet && renderTemplateAsync('quotaError').then((html) => Popup.show.text('Quota Error', html));
        const err = /** @type {any} */ (new Error(typeof data.quota_error === 'string' ? data.quota_error : 'Quota error'));
        err.cause = data;
        throw err;
    }
}

/**
 * @param {any} data
 * @param {object} [options]
 * @param {boolean?} [options.quiet=false] Suppress toast messages
 */
function checkModerationError(data, { quiet = false } = {}) {
    const moderationError = data?.error?.message?.includes('requires moderation');
    if (moderationError && !quiet) {
        const moderationReason = `Reasons: ${data?.error?.metadata?.reasons?.join(', ') ?? '(N/A)'}`;
        const flaggedText = data?.error?.metadata?.flagged_input ?? '(N/A)';
        toastr.info(flaggedText, moderationReason, { timeOut: 10000 });
    }
}

/**
 * Gets the API model for the selected chat completion source.
 * @param {ChatCompletionSettings} settings Chat completion settings
 * @returns {string} API model
 */
export function getChatCompletionModel(settings = null) {
    settings = settings ?? oai_settings;
    const source = settings.chat_completion_source;
    switch (source) {
        case chat_completion_sources.CLAUDE:
            return settings.claude_model;
        case chat_completion_sources.OPENAI:
            return settings.openai_model;
        case chat_completion_sources.MAKERSUITE:
            return settings.google_model;
        case chat_completion_sources.VERTEXAI:
            return settings.vertexai_model;
        case chat_completion_sources.OPENROUTER:
            return settings.openrouter_model !== openrouter_website_model ? settings.openrouter_model : null;
        case chat_completion_sources.AI21:
            return settings.ai21_model;
        case chat_completion_sources.MISTRALAI:
            return settings.mistralai_model;
        case chat_completion_sources.CUSTOM:
            return settings.custom_model;
        case chat_completion_sources.OPENAI_RESPONSES:
            return settings.openai_responses_model;
        case chat_completion_sources.COHERE:
            return settings.cohere_model;
        case chat_completion_sources.PERPLEXITY:
            return settings.perplexity_model;
        case chat_completion_sources.GROQ:
            return settings.groq_model;
        case chat_completion_sources.SILICONFLOW:
            return settings.siliconflow_model;
        case chat_completion_sources.MINIMAX:
            return settings.minimax_model;
        case chat_completion_sources.ELECTRONHUB:
            return settings.electronhub_model;
        case chat_completion_sources.CHUTES:
            return settings.chutes_model;
        case chat_completion_sources.NANOGPT:
            return settings.nanogpt_model;
        case chat_completion_sources.DEEPSEEK:
            return settings.deepseek_model;
        case chat_completion_sources.AIMLAPI:
            return settings.aimlapi_model;
        case chat_completion_sources.XAI:
            return settings.xai_model;
        case chat_completion_sources.POLLINATIONS:
            return settings.pollinations_model;
        case chat_completion_sources.MOONSHOT:
            return settings.moonshot_model;
        case chat_completion_sources.FIREWORKS:
            return settings.fireworks_model;
        case chat_completion_sources.AZURE_OPENAI:
            return settings.azure_openai_model;
        case chat_completion_sources.ZAI:
            return settings.zai_model;
        case chat_completion_sources.WORKERS_AI:
            return settings.workers_ai_model;
        default:
            console.error(`Unknown chat completion source: ${source}`);
            return '';
    }
}

function getOpenRouterModelTemplate(option) {
    const model = model_list.find(x => x.id === option?.element?.value);

    if (!option.id || !model) {
        return option.text;
    }

    const promptPrice = Number(model.pricing?.prompt);
    let price = 'Unknown';
    if (Number.isFinite(promptPrice)) {
        if (promptPrice === 0) {
            price = 'Free';
        } else {
            const tokens_rounded = Math.round(1 / promptPrice / 1000).toFixed(0);
            price = `${tokens_rounded}k t/$ `;
        }
    }

    const contextLength = Number(model.context_length);
    const ctxSegment = Number.isFinite(contextLength) && contextLength > 0
        ? `${contextLength} ctx | `
        : '';

    return $((`
        <div class="flex-container flexFlowColumn" title="${DOMPurify.sanitize(model.id)}">
            <div><strong>${DOMPurify.sanitize(model.name || model.id)}</strong> | ${ctxSegment}<small>${price}</small></div>
        </div>
    `));
}

function calculateOpenRouterCost() {
    if (oai_settings.chat_completion_source !== chat_completion_sources.OPENROUTER) {
        return;
    }

    let cost = 'Unknown';
    const model = model_list.find(x => x.id === oai_settings.openrouter_model);

    if (model?.pricing) {
        const completionCost = Number(model.pricing.completion);
        const promptCost = Number(model.pricing.prompt);
        const completionTokens = oai_settings.openai_max_tokens;
        const promptTokens = (oai_settings.openai_max_context - completionTokens);
        const totalCost = (completionCost * completionTokens) + (promptCost * promptTokens);
        if (!isNaN(totalCost)) {
            cost = '$' + totalCost.toFixed(3);
        }
    }

    if (oai_settings.enable_web_search) {
        const webSearchCost = (0.02).toFixed(2);
        cost = t`${cost} + $${webSearchCost}`;
    }

    $('#openrouter_max_prompt_cost').text(cost);
}

function getElectronHubModelTemplate(option) {
    const model = model_list.find(x => x.id === option?.element?.value);

    if (!option.id || !model) {
        return option.text;
    }

    const inputPrice = model.pricing?.input;
    const outputPrice = model.pricing?.output;
    const price = inputPrice && outputPrice ? `$${inputPrice}/$${outputPrice} in/out Mtoken` : 'Unknown';

    const visionIcon = model.metadata?.vision ? '<i class="fa-solid fa-eye fa-sm" title="This model supports vision"></i>' : '';
    const reasoningIcon = model.metadata?.reasoning ? '<i class="fa-solid fa-brain fa-sm" title="This model supports reasoning"></i>' : '';
    const toolCallsIcon = model.metadata?.function_call ? '<i class="fa-solid fa-wrench fa-sm" title="This model supports function tools"></i>' : '';
    const premiumIcon = model?.premium_model ? '<i class="fa-solid fa-crown fa-sm" title="This model requires a subscription"></i>' : '';

    const iconsContainer = document.createElement('span');
    iconsContainer.insertAdjacentHTML('beforeend', visionIcon);
    iconsContainer.insertAdjacentHTML('beforeend', reasoningIcon);
    iconsContainer.insertAdjacentHTML('beforeend', toolCallsIcon);
    iconsContainer.insertAdjacentHTML('beforeend', premiumIcon);

    const capabilities = (iconsContainer.children.length) ? ` | ${iconsContainer.innerHTML}` : '';

    return $((`
        <div class="flex-container alignItemsBaseline" title="${DOMPurify.sanitize(model.id)}">
            <strong>${DOMPurify.sanitize(model.name)}</strong> | ${model.tokens} ctx | <small>${price}</small>${capabilities}
        </div>
    `));
}

function calculateElectronHubCost() {
    if (oai_settings.chat_completion_source !== chat_completion_sources.ELECTRONHUB) {
        return;
    }

    let cost = 'Unknown';
    const model = model_list.find(x => x.id === oai_settings.electronhub_model);

    if (model?.pricing) {
        const outputCost = Number(model.pricing.output / 1000000);
        const inputCost = Number(model.pricing.input / 1000000);
        const outputTokens = oai_settings.openai_max_tokens;
        const inputTokens = (oai_settings.openai_max_context - outputTokens);
        const totalCost = (outputCost * outputTokens) + (inputCost * inputTokens);
        if (!isNaN(totalCost)) {
            cost = '$' + totalCost.toFixed(4);
        }
    }

    $('#electronhub_max_prompt_cost').text(cost);
}

function getChutesModelTemplate(option) {
    const model = model_list.find(x => x.id === option?.element?.value);

    if (!option.id || !model) {
        return option.text;
    }

    const inputPrice = model.pricing?.input;
    const outputPrice = model.pricing?.output;

    let price = 'Unknown';
    if (inputPrice !== undefined && outputPrice !== undefined) {
        // Check if both prices are 0 (free model)
        if (inputPrice === 0 && outputPrice === 0) {
            price = 'Free';
        } else {
            price = `$${inputPrice}/$${outputPrice} in/out Mtoken`;
        }
    }

    const contextLength = model.context_length || model.max_model_len || 'Unknown';
    const visionIcon = model.input_modalities?.includes('image') ? '<i class="fa-solid fa-eye fa-sm" title="This model supports vision"></i>' : '';
    const reasoningIcon = model.supported_features?.includes('reasoning') ? '<i class="fa-solid fa-brain fa-sm" title="This model supports reasoning"></i>' : '';
    const toolCallsIcon = model.supported_features?.includes('structured_outputs') ? '<i class="fa-solid fa-wrench fa-sm" title="This model supports function tools"></i>' : '';

    const iconsContainer = document.createElement('span');
    iconsContainer.insertAdjacentHTML('beforeend', visionIcon);
    iconsContainer.insertAdjacentHTML('beforeend', reasoningIcon);
    iconsContainer.insertAdjacentHTML('beforeend', toolCallsIcon);

    const capabilities = (iconsContainer.children.length) ? ` | ${iconsContainer.innerHTML}` : '';

    return $((`
        <div class="flex-container alignItemsBaseline" title="${DOMPurify.sanitize(model.id)}">
            <strong>${DOMPurify.sanitize(model.id)}</strong> | ${contextLength} ctx | <small>${price}</small>${capabilities}
        </div>
    `));
}

function calculateChutesCost() {
    if (oai_settings.chat_completion_source !== chat_completion_sources.CHUTES) {
        return;
    }

    let cost = 'Unknown';
    const model = model_list.find(x => x.id === oai_settings.chutes_model);

    if (model?.pricing) {
        const outputPrice = model.pricing?.output;
        const inputPrice = model.pricing?.input;

        if (outputPrice !== undefined && inputPrice !== undefined) {
            const outputCost = Number(outputPrice / 1000000);
            const inputCost = Number(inputPrice / 1000000);
            const outputTokens = oai_settings.openai_max_tokens;
            const inputTokens = (oai_settings.openai_max_context - outputTokens);
            const totalCost = (outputCost * outputTokens) + (inputCost * inputTokens);
            if (!isNaN(totalCost)) {
                cost = '$' + totalCost.toFixed(4);
            }
        }
    }

    $('#chutes_max_prompt_cost').text(cost);
}

const sourceModelBindings = {
    [chat_completion_sources.OPENAI]: { settingKey: 'openai_model', selector: '#openai_model_id', extraSelectors: ['#model_openai_select_fill', '#model_openai_select'] },
    // Claude binds the text input as its source-of-truth; the `Available Models`
    // select is a separate one-shot picker.
    [chat_completion_sources.CLAUDE]: { settingKey: 'claude_model', selector: '#claude_model_id', extraSelectors: ['#model_claude_select_fill', '#model_claude_select'] },
    [chat_completion_sources.MAKERSUITE]: { settingKey: 'google_model', selector: '#google_model_id', extraSelectors: ['#model_google_select_fill', '#model_google_select'] },
    [chat_completion_sources.VERTEXAI]: { settingKey: 'vertexai_model', selector: '#vertexai_model_id', extraSelectors: ['#model_vertexai_select_fill', '#model_vertexai_select'] },
    [chat_completion_sources.OPENROUTER]: { settingKey: 'openrouter_model', selector: '#model_openrouter_select' },
    [chat_completion_sources.AI21]: { settingKey: 'ai21_model', selector: '#model_ai21_select' },
    [chat_completion_sources.MISTRALAI]: { settingKey: 'mistralai_model', selector: '#mistralai_model_id', extraSelectors: ['#model_mistralai_select_fill', '#model_mistralai_select'] },
    [chat_completion_sources.COHERE]: { settingKey: 'cohere_model', selector: '#model_cohere_select' },
    [chat_completion_sources.PERPLEXITY]: { settingKey: 'perplexity_model', selector: '#model_perplexity_select' },
    [chat_completion_sources.GROQ]: { settingKey: 'groq_model', selector: '#model_groq_select' },
    [chat_completion_sources.CHUTES]: { settingKey: 'chutes_model', selector: '#model_chutes_select' },
    [chat_completion_sources.SILICONFLOW]: { settingKey: 'siliconflow_model', selector: '#model_siliconflow_select' },
    [chat_completion_sources.ELECTRONHUB]: { settingKey: 'electronhub_model', selector: '#model_electronhub_select' },
    [chat_completion_sources.NANOGPT]: { settingKey: 'nanogpt_model', selector: '#model_nanogpt_select' },
    [chat_completion_sources.DEEPSEEK]: { settingKey: 'deepseek_model', selector: '#deepseek_model_id', extraSelectors: ['#model_deepseek_select_fill', '#model_deepseek_select'] },
    [chat_completion_sources.AIMLAPI]: { settingKey: 'aimlapi_model', selector: '#model_aimlapi_select' },
    [chat_completion_sources.CUSTOM]: { settingKey: 'custom_model', selector: '#model_custom_select', extraSelectors: ['#model_custom_select_fill'] },
    [chat_completion_sources.OPENAI_RESPONSES]: { settingKey: 'openai_responses_model', selector: '#model_responses_select' },
    [chat_completion_sources.XAI]: { settingKey: 'xai_model', selector: '#xai_model_id', extraSelectors: ['#model_xai_select_fill', '#model_xai_select'] },
    [chat_completion_sources.POLLINATIONS]: { settingKey: 'pollinations_model', selector: '#model_pollinations_select' },
    [chat_completion_sources.MOONSHOT]: { settingKey: 'moonshot_model', selector: '#moonshot_model_id', extraSelectors: ['#model_moonshot_select_fill', '#model_moonshot_select'] },
    [chat_completion_sources.FIREWORKS]: { settingKey: 'fireworks_model', selector: '#model_fireworks_select' },
    [chat_completion_sources.AZURE_OPENAI]: { settingKey: 'azure_openai_model', selector: '#azure_openai_model' },
    [chat_completion_sources.ZAI]: { settingKey: 'zai_model', selector: '#zai_model_id', extraSelectors: ['#model_zai_select_fill', '#model_zai_select'] },
};

function getModelBindingForSource(source = oai_settings.chat_completion_source) {
    return sourceModelBindings[source] ?? null;
}

function parseCustomModelList(text) {
    if (typeof text !== 'string' || !text.trim()) {
        return [];
    }

    const result = [];
    const seen = new Set();
    const normalizedInput = text.replace(/,/g, '\n');
    const lines = normalizedInput.split('\n');
    for (const line of lines) {
        const modelId = String(line || '').trim();
        if (!modelId || seen.has(modelId)) {
            continue;
        }
        seen.add(modelId);
        result.push(modelId);
    }

    return result;
}

function normalizeCustomModels(value) {
    if (!Array.isArray(value)) {
        return [];
    }
    const seen = new Set();
    const result = [];
    for (const raw of value) {
        const id = String(raw || '').trim();
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        result.push(id);
    }
    return result;
}

function getCustomModels() {
    const normalized = normalizeCustomModels(oai_settings.chat_completion_custom_models);
    oai_settings.chat_completion_custom_models = normalized;
    return normalized;
}

function setCustomModels(modelIds) {
    oai_settings.chat_completion_custom_models = normalizeCustomModels(modelIds);
}

function mergeModelRecordsWithCustom(models) {
    const merged = Array.isArray(models) ? models.map(model => ({ ...model })) : [];
    const customModels = getCustomModels();
    if (!customModels.length) {
        return merged;
    }

    const existing = new Set(merged.map(model => String(model?.id || '').trim()).filter(Boolean));
    for (const modelId of customModels) {
        if (!existing.has(modelId)) {
            merged.push({ id: modelId, name: modelId, isCustom: true });
            existing.add(modelId);
        }
    }

    return merged;
}

function appendMissingModelOptions($select, modelIds) {
    if (!$select?.length || !Array.isArray(modelIds) || modelIds.length === 0) {
        return;
    }

    const existing = new Set($select.find('option').map((_, option) => String(option.value || '').trim()).get().filter(Boolean));
    for (const modelId of modelIds) {
        if (!modelId || existing.has(modelId)) {
            continue;
        }
        const option = new Option(modelId, modelId);
        option.dataset.customModel = '1';
        $select.append(option);
        existing.add(modelId);
    }
}

function removeStaleCustomModelOptions($select, keepIds) {
    if (!$select?.length) {
        return;
    }
    $select.find('option[data-custom-model="1"]').each(function () {
        const value = String(this.value || '').trim();
        if (!keepIds.has(value)) {
            $(this).remove();
        }
    });
}

function syncCustomModelsToModelPicker({ triggerModelChange = false } = {}) {
    if (isChatGPTPlanSettings(oai_settings)) {
        return;
    }
    const source = oai_settings.chat_completion_source;
    const binding = getModelBindingForSource(source);
    if (!binding) {
        return;
    }

    // Only sync the user-declared custom-models list to the picker's
    // option set for the currently-active source. The list itself is
    // profile-scoped (owned by the active connection profile via
    // oai_settings.chat_completion_custom_models buffer + profile
    // snapshot), not per-source; sources without a picker binding
    // simply skip the sync.
    //
    // Historically this function ALSO appended `oai_settings.<src>_model`
    // and forced `.val()` on it, which was wrong: it fabricated evidence
    // that a model exists in the source when it may not (typo, stale value
    // from a different source, a name the provider dropped). That silently
    // masked real 4xx errors and, on boot, tripped an HTML spec chain:
    // append into a selectedIndex=-1 <select> flips selectedIndex to 0,
    // and then the delayed remove of the same option (from a subsequent
    // call with an empty keepIds set) collapsed the picker back to
    // options[0] — surfacing as "picker always shows the first entry
    // after auto-connect".
    //
    // The picker's selection is now owned exclusively by
    // syncSourceModelInputs (which .val(saved) only if saved is actually
    // in the fetched/declared option list, else selectedIndex=-1). The
    // text input remains the source of truth for the request; if the
    // provider doesn't recognize it, that surfaces on the actual request
    // — no UI fiction here.
    const customModels = getCustomModels();
    const keepIds = new Set(customModels);

    const targets = [binding.selector, ...(binding.extraSelectors || [])];
    for (const selector of targets) {
        const $select = $(selector);
        removeStaleCustomModelOptions($select, keepIds);
        appendMissingModelOptions($select, customModels);
        syncLukerSelect(/** @type {HTMLSelectElement | undefined} */ ($select[0]));
    }

    if (triggerModelChange) {
        // Kept for callers that want the source-change downstream chain
        // to fire (e.g. token counter updates that key off model picks).
        // We DON'T inject a value — the picker's current .val() (whatever
        // syncSourceModelInputs / user interaction last set) is what
        // propagates.
        $(binding.selector).trigger('change', [{ sourceSync: true }]);
    }
}

function refreshCustomModelsEditor() {
    const $textarea = $('#chat_completion_custom_models_text');
    const $applyButton = $('#chat_completion_custom_models_apply');

    const customModels = getCustomModels();
    $textarea.val(customModels.join('\n')).prop('disabled', false);
    $applyButton.removeClass('disabled').removeAttr('aria-disabled');
}

function getNanoGptModelTemplate(option) {
    const model = model_list.find(x => x.id === option?.element?.value);

    if (!option.id || !model) {
        return option.text;
    }

    const inputPrice = model.pricing?.prompt;
    const outputPrice = model.pricing?.completion;
    let price = 'Unknown';

    if (inputPrice !== undefined && outputPrice !== undefined) {
        if (inputPrice === 0 && outputPrice === 0) {
            price = 'Free';
        } else {
            price = `$${Math.round(inputPrice * 100) / 100}/$${Math.round(outputPrice * 100) / 100} in/out Mtoken`;
        }
    }

    const visionIcon = model.capabilities?.vision ? '<i class="fa-solid fa-eye fa-sm" title="This model supports vision"></i>' : '';
    const reasoningIcon = model.capabilities?.reasoning ? '<i class="fa-solid fa-brain fa-sm" title="This model supports reasoning"></i>' : '';
    const toolCallsIcon = model.capabilities?.tool_calling ? '<i class="fa-solid fa-wrench fa-sm" title="This model supports tool calling"></i>' : '';

    let subHtml = '';
    const sub = model.subscription;

    if (sub) {
        if (sub.included) {
            let titleText = 'Included in subscription';
            let multiplierText = '';

            if (sub.inputTokenMultiplier && sub.inputTokenMultiplier !== 1) {
                multiplierText = ` (${sub.inputTokenMultiplier}x)`;
                titleText += ` - Input Multiplier: ${sub.inputTokenMultiplier}x`;
            }
            subHtml = ` <small title="${titleText}"><i class="fa-solid fa-crown fa-sm"></i> Sub${multiplierText}</small>`;
        } else if (sub.note) {
            const safeNote = DOMPurify.sanitize(sub.note);
            subHtml = ` <small title="${safeNote}"><i class="fa-solid fa-circle-info fa-sm"></i> Not in Sub</small>`;
        }
    }

    const iconsContainer = document.createElement('span');
    iconsContainer.insertAdjacentHTML('beforeend', visionIcon);
    iconsContainer.insertAdjacentHTML('beforeend', reasoningIcon);
    iconsContainer.insertAdjacentHTML('beforeend', toolCallsIcon);
    iconsContainer.insertAdjacentHTML('beforeend', subHtml);

    const capabilities = (iconsContainer.children.length) ? ` | ${iconsContainer.innerHTML}` : '';

    const contextLength = model.context_length || 'Unknown';
    const modelName = model.name || model.id;

    return $((`
        <div class="flex-container alignItemsBaseline" title="${DOMPurify.sanitize(model.id)}">
            <strong>${DOMPurify.sanitize(modelName)}</strong> | ${contextLength} ctx | <small>${price}</small>${capabilities}
        </div>
    `));
}

function getAimlapiModelTemplate(option) {
    const model = model_list.find(x => x.id === option?.element?.value);

    if (!option.id || !model) {
        return option.text;
    }

    const vendor = model.id.split('/')[0];

    return $((`
        <div class="flex-container flexFlowColumn" title="${DOMPurify.sanitize(model.id)}">
            <div><strong>${DOMPurify.sanitize(model.info?.name || model.name || model.id)}</strong> | ${vendor}</div>
        </div>
    `));
}

/**
 * Reconcile a saved model id against a freshly fetched model list.
 * - Non-empty saved id missing from the list: append it as a "(custom)" option
 *   so the select keeps the user's chosen id intact.
 * - Empty saved id: fall back to the first list entry.
 * - Otherwise: leave the saved id intact.
 *
 * @param {string} selectSelector jQuery selector for the model `<select>`
 * @param {Array<{id?: string}>} modelList Fetched models
 * @param {string} savedModelId Currently saved model id
 * @returns {string} The model id that should be applied to oai_settings + DOM
 */
function reconcileModelSelection(selectSelector, modelList, savedModelId) {
    const safeList = Array.isArray(modelList) ? modelList : [];
    if (safeList.length === 0) {
        return savedModelId;
    }
    const id = String(savedModelId || '');
    const matches = safeList.some(model => model?.id === id);
    if (id && !matches) {
        const $select = $(selectSelector);
        if ($select.length && $select.find(`option[value="${CSS.escape(id)}"]`).length === 0) {
            $select.append($('<option>', { value: id, text: `${id} (custom)` }));
        }
        return id;
    }
    if (!id) {
        return safeList[0].id;
    }
    return id;
}

/**
 * Keep the "Available Models" `<select>` and its sibling `<datalist>` mutually
 * consistent for reverse-proxy capable sources.
 *
 * - On first call: mirror whatever side carries the HTML-declared baseline
 *   into the other side (Claude declares it in the datalist; the rest declare
 *   it in the select).
 * - On every call: append fetched `modelList` entries to both sides if absent,
 *   and reflect `savedModelId` on the select via `.val()` so it visually tracks
 *   the source-of-truth text input.
 *
 * @param {{ selectSelector: string, datalistSelector: string, modelList?: Array<{id?: string}>, savedModelId?: string }} params
 */
function isNativeOptionHidden(option) {
    if (!(option instanceof HTMLOptionElement)) {
        return true;
    }
    if (option.hidden || option.style?.display === 'none') {
        return true;
    }
    const parent = option.parentElement;
    if (parent?.tagName === 'OPTGROUP' && (parent.hidden || parent.style?.display === 'none')) {
        return true;
    }
    return false;
}

function hasVisibleSelectOption(selectEl, value) {
    if (!(selectEl instanceof HTMLSelectElement) || !value) {
        return false;
    }
    const target = String(value);
    return Array.from(selectEl.options).some((opt) => opt.value === target && !isNativeOptionHidden(opt));
}

function syncSourceModelInputs({ selectSelector, datalistSelector, modelList = [], savedModelId = '' }) {
    const $select = $(selectSelector);
    const $datalist = $(datalistSelector);
    if (!$select.length || !$datalist.length) {
        return;
    }

    // Drop stale dynamic entries from a previous fetch so changing base_url
    // (or switching reverse proxies) doesn't accumulate model ids over time.
    $select.find('option[data-dynamic="1"]').remove();
    $datalist.find('option[data-dynamic="1"]').remove();

    const datalistIds = new Set($datalist.find('option').map(function () { return String($(this).attr('value') || ''); }).get());
    const selectIds = new Set($select.find('option').map(function () { return String($(this).attr('value') || ''); }).get());

    // One-way mirror datalist → select if select is still empty (Claude shape).
    if ($select.find('option').length === 0) {
        for (const id of datalistIds) {
            if (id) {
                $select.append($('<option>', { value: id, text: id, 'data-mirror': '1' }));
                selectIds.add(id);
            }
        }
    }
    // Mirror select baseline into datalist exactly once (other sources' shape).
    if ($datalist.find('option[data-mirror="1"]').length === 0 && datalistIds.size === 0) {
        for (const id of selectIds) {
            if (id) {
                $datalist.append($('<option>', { value: id, 'data-mirror': '1' }));
                datalistIds.add(id);
            }
        }
    }

    // Append dynamically fetched models if absent on either side.
    const safeList = Array.isArray(modelList) ? modelList : [];
    for (const model of safeList) {
        const id = String(model?.id || '').trim();
        if (!id) continue;
        if (!selectIds.has(id)) {
            $select.append($('<option>', { value: id, text: id, 'data-dynamic': '1' }));
            selectIds.add(id);
        }
        if (!datalistIds.has(id)) {
            $datalist.append($('<option>', { value: id, 'data-dynamic': '1' }));
            datalistIds.add(id);
        }
    }

    // Reflect the saved id onto the picker so it tracks the text input.
    // NOTE: on a <select> without an explicit <option value="">, jQuery
    // .val('') is a no-op — selectedIndex stays put (or falls to 0 on first
    // render), which makes the picker appear to "select" an unrelated model
    // whenever the text input holds a value not present in the option list.
    // Set selectedIndex = -1 directly to actually show "nothing selected".
    const savedId = String(savedModelId || '');
    const selectEl = $select.get(0);
    if (savedId && hasVisibleSelectOption(selectEl, savedId)) {
        $select.val(savedId);
    } else if (selectEl) {
        selectEl.selectedIndex = -1;
    }
    syncLukerSelect(/** @type {HTMLSelectElement | undefined} */ (selectEl));
}

// All chat-completion sources where the model id is a free-form text input
// backed by a sibling <select> picker + <datalist> for suggestions.
// Used to register input/select handlers and to seed the picker on settings load.
const INPUT_BASED_MODEL_BINDINGS = [
    { input: '#openai_model_id', select: '#model_openai_select', datalist: '#model_openai_select_fill', key: 'openai_model' },
    { input: '#claude_model_id', select: '#model_claude_select', datalist: '#model_claude_select_fill', key: 'claude_model' },
    { input: '#google_model_id', select: '#model_google_select', datalist: '#model_google_select_fill', key: 'google_model' },
    { input: '#vertexai_model_id', select: '#model_vertexai_select', datalist: '#model_vertexai_select_fill', key: 'vertexai_model' },
    { input: '#mistralai_model_id', select: '#model_mistralai_select', datalist: '#model_mistralai_select_fill', key: 'mistralai_model' },
    { input: '#deepseek_model_id', select: '#model_deepseek_select', datalist: '#model_deepseek_select_fill', key: 'deepseek_model' },
    { input: '#xai_model_id', select: '#model_xai_select', datalist: '#model_xai_select_fill', key: 'xai_model' },
    { input: '#moonshot_model_id', select: '#model_moonshot_select', datalist: '#model_moonshot_select_fill', key: 'moonshot_model' },
    { input: '#zai_model_id', select: '#model_zai_select', datalist: '#model_zai_select_fill', key: 'zai_model' },
    { input: '#custom_model_id', select: '#model_custom_select', datalist: '#model_custom_select_fill', key: 'custom_model' },
];

function saveModelList(data) {
    const usesPlan = isChatGPTPlanSettings(oai_settings);
    model_list = usesPlan ? (Array.isArray(data) ? data : []) : mergeModelRecordsWithCustom(data);
    if (!usesPlan) {
        model_list.sort((a, b) => a?.id && b?.id && a.id.localeCompare(b.id));
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.OPENROUTER) {
        model_list = sortModelsBy(model_list, oai_settings.sort_models, chat_completion_sources.OPENROUTER);
        $('#model_openrouter_select').empty();
        $('#model_openrouter_select').append($('<option>', { value: openrouter_website_model, text: t`Use OpenRouter website setting` }));

        if (oai_settings.group_models) {
            groupModelsByVendor(model_list, chat_completion_sources.OPENROUTER).forEach((models, vendor) => {
                const optgroup = $('<optgroup>').attr('label', vendor);
                models.forEach((model) => {
                    const $option = $('<option>', { value: model.id, text: model.name || model.id });
                    if (model.isCustom) $option.attr('data-custom-model', '1');
                    optgroup.append($option);
                });
                $('#model_openrouter_select').append(optgroup);
            });
        } else {
            model_list.forEach((model) => {
                const $option = $('<option>', { value: model.id, text: model.name || model.id });
                if (model.isCustom) $option.attr('data-custom-model', '1');
                $('#model_openrouter_select').append($option);
            });
        }

        $('#model_openrouter_select').val(oai_settings.openrouter_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_openrouter_select')));
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.OPENAI) {
        $('#openai_external_category').empty();
        model_list.forEach((model) => {
            $('#openai_external_category').append(
                $('<option>', {
                    value: model.id,
                    text: model.id,
                }));
        });
        syncSourceModelInputs({
            selectSelector: '#model_openai_select',
            datalistSelector: '#model_openai_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.openai_model,
        });
        if (!oai_settings.openai_model && model_list.length > 0) {
            oai_settings.openai_model = model_list[0].id;
            $('#openai_model_id').val(oai_settings.openai_model).trigger('input');
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CLAUDE && model_list.length > 0) {
        syncSourceModelInputs({
            selectSelector: '#model_claude_select',
            datalistSelector: '#model_claude_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.claude_model,
        });

        if (!oai_settings.claude_model) {
            oai_settings.claude_model = model_list[0].id;
            $('#claude_model_id').val(oai_settings.claude_model).trigger('input');
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.VERTEXAI && model_list.length > 0) {
        syncSourceModelInputs({
            selectSelector: '#model_vertexai_select',
            datalistSelector: '#model_vertexai_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.vertexai_model,
        });
        if (!oai_settings.vertexai_model) {
            oai_settings.vertexai_model = model_list[0].id;
            $('#vertexai_model_id').val(oai_settings.vertexai_model).trigger('input');
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CUSTOM) {
        syncSourceModelInputs({
            selectSelector: '#model_custom_select',
            datalistSelector: '#model_custom_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.custom_model,
        });
        if (!oai_settings.custom_model && model_list.length > 0 && !oai_settings.custom_provider_state?.active) {
            oai_settings.custom_model = model_list[0].id;
            $('#custom_model_id').val(oai_settings.custom_model).trigger('input');
        }
    }

    const hasCustomEndpoint = Boolean(String(oai_settings.reverse_proxy || '').trim() || String(oai_settings.base_url || '').trim());

    if (oai_settings.chat_completion_source == chat_completion_sources.AIMLAPI) {
        if (!hasCustomEndpoint) {
            model_list = model_list.filter(m => m.type === 'chat-completion');
        }
        model_list = sortModelsBy(model_list, oai_settings.sort_models, chat_completion_sources.AIMLAPI);
        $('#model_aimlapi_select').empty();

        if (oai_settings.group_models) {
            groupModelsByVendor(model_list, chat_completion_sources.AIMLAPI).forEach((models, vendor) => {
                const optgroup = $('<optgroup>').attr('label', vendor);
                models.forEach((model) => {
                    optgroup.append($('<option>', { value: model.id, text: model.info?.name || model.id }));
                });
                $('#model_aimlapi_select').append(optgroup);
            });
        } else {
            model_list.forEach((model) => {
                $('#model_aimlapi_select').append($('<option>', { value: model.id, text: model.info?.name || model.id }));
            });
        }

        oai_settings.aimlapi_model = reconcileModelSelection('#model_aimlapi_select', model_list, oai_settings.aimlapi_model);

        $('#model_aimlapi_select').val(oai_settings.aimlapi_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_aimlapi_select')));
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.MISTRALAI) {
        const completionList = hasCustomEndpoint
            ? model_list
            : model_list.filter(model => model?.capabilities?.completion_chat);
        syncSourceModelInputs({
            selectSelector: '#model_mistralai_select',
            datalistSelector: '#model_mistralai_select_fill',
            modelList: completionList,
            savedModelId: oai_settings.mistralai_model,
        });
        if (!oai_settings.mistralai_model && completionList.length > 0) {
            oai_settings.mistralai_model = completionList[0].id;
            $('#mistralai_model_id').val(oai_settings.mistralai_model).trigger('input');
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.ELECTRONHUB) {
        if (!hasCustomEndpoint) {
            model_list = model_list.filter(model => model?.endpoints?.includes('/v1/chat/completions'));
        }
        model_list = sortModelsBy(model_list, oai_settings.sort_models, chat_completion_sources.ELECTRONHUB);
        $('#model_electronhub_select').empty();

        if (oai_settings.group_models) {
            groupModelsByVendor(model_list, chat_completion_sources.ELECTRONHUB).forEach((models, vendor) => {
                const optgroup = $('<optgroup>').attr('label', vendor);
                models.forEach((model) => {
                    optgroup.append($('<option>', { value: model.id, text: model.name }));
                });
                $('#model_electronhub_select').append(optgroup);
            });
        } else {
            model_list.forEach((model) => {
                $('#model_electronhub_select').append($('<option>', { value: model.id, text: model.name }));
            });
        }

        oai_settings.electronhub_model = reconcileModelSelection('#model_electronhub_select', model_list, oai_settings.electronhub_model);
        $('#model_electronhub_select').val(oai_settings.electronhub_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_electronhub_select')));
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CHUTES) {
        model_list = model_list.filter(model => typeof model.id === 'string' && !model.id.toLowerCase().includes('affine'));
        model_list = sortModelsBy(model_list, oai_settings.sort_models, chat_completion_sources.CHUTES);
        $('#model_chutes_select').empty();

        if (oai_settings.group_models) {
            groupModelsByVendor(model_list, chat_completion_sources.CHUTES).forEach((models, vendor) => {
                const optgroup = $('<optgroup>').attr('label', vendor);
                models.forEach((model) => {
                    optgroup.append($('<option>', { value: model.id, text: model.id }));
                });
                $('#model_chutes_select').append(optgroup);
            });
        } else {
            model_list.forEach((model) => {
                $('#model_chutes_select').append($('<option>', { value: model.id, text: model.id }));
            });
        }

        oai_settings.chutes_model = reconcileModelSelection('#model_chutes_select', model_list, oai_settings.chutes_model);
        $('#model_chutes_select').val(oai_settings.chutes_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_chutes_select')));
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.NANOGPT) {
        model_list = sortModelsBy(model_list, oai_settings.sort_models, chat_completion_sources.NANOGPT);
        $('#model_nanogpt_select').empty();

        if (oai_settings.group_models) {
            groupModelsByVendor(model_list, chat_completion_sources.NANOGPT).forEach((models, vendor) => {
                const optgroup = $('<optgroup>').attr('label', vendor);
                models.forEach((model) => {
                    optgroup.append($('<option>', { value: model.id, text: model.name || model.id }));
                });
                $('#model_nanogpt_select').append(optgroup);
            });
        } else {
            model_list.forEach((model) => {
                $('#model_nanogpt_select').append($('<option>', { value: model.id, text: model.name || model.id }));
            });
        }

        oai_settings.nanogpt_model = reconcileModelSelection('#model_nanogpt_select', model_list, oai_settings.nanogpt_model);
        $('#model_nanogpt_select').val(oai_settings.nanogpt_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_nanogpt_select')));
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.DEEPSEEK && model_list.length > 0) {
        syncSourceModelInputs({
            selectSelector: '#model_deepseek_select',
            datalistSelector: '#model_deepseek_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.deepseek_model,
        });
        if (!oai_settings.deepseek_model && model_list.length > 0) {
            oai_settings.deepseek_model = model_list[0].id;
            $('#deepseek_model_id').val(oai_settings.deepseek_model).trigger('input');
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.OPENAI_RESPONSES) {
        $('#model_responses_select').empty();
        model_list.forEach((model) => {
            $('#model_responses_select').append(
                $('<option>', {
                    value: model.id,
                    text: usesPlan ? (model.name || model.id) : model.id,
                }));
        });

        if (usesPlan) {
            const selected = model_list.find(model => model.id === oai_settings.openai_responses_model) ?? model_list[0];
            oai_settings.openai_responses_model = selected?.id || '';
            responsesModeModels.set('chatgpt', oai_settings.openai_responses_model);
            $('#model_responses_select').val(oai_settings.openai_responses_model).trigger('change');
        } else {
            oai_settings.openai_responses_model = reconcileModelSelection('#model_responses_select', model_list, oai_settings.openai_responses_model);
            responsesModeModels.set('api_key', oai_settings.openai_responses_model);
            $('#model_responses_select').val(oai_settings.openai_responses_model).trigger('change');
        }
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_responses_select')));
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.POLLINATIONS) {
        $('#model_pollinations_select').empty();
        model_list.forEach((model) => {
            $('#model_pollinations_select').append($('<option>', { value: model.id, text: model.id }));
        });

        oai_settings.pollinations_model = reconcileModelSelection('#model_pollinations_select', model_list, oai_settings.pollinations_model);
        $('#model_pollinations_select').val(oai_settings.pollinations_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_pollinations_select')));
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.MAKERSUITE) {
        // Clear only the "Other" optgroup for dynamic models
        $('#google_other_models').empty();

        // Get static model options that are already in the HTML
        const staticModels = [];
        $('#model_google_select option').each(function () {
            staticModels.push($(this).val());
        });

        // Add dynamic models to the "Other" group
        model_list.forEach((model) => {
            // Only add if not already in static list
            if (!staticModels.includes(model.id)) {
                $('#google_other_models').append(
                    $('<option>', {
                        value: model.id,
                        text: model.id,
                    }));
            }
        });

        // Merge static models into model_list
        staticModels.forEach(modelId => {
            if (!model_list.some(model => model.id === modelId)) {
                model_list.push({ id: modelId });
            }
        });

        syncSourceModelInputs({
            selectSelector: '#model_google_select',
            datalistSelector: '#model_google_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.google_model,
        });
        if (!oai_settings.google_model && model_list.length > 0) {
            oai_settings.google_model = model_list[0].id;
            $('#google_model_id').val(oai_settings.google_model).trigger('input');
        }
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.GROQ) {
        $('#model_groq_select').empty();
        model_list.forEach((model) => {
            $('#model_groq_select').append(
                $('<option>', {
                    value: model.id,
                    text: model.id,
                }));
        });

        oai_settings.groq_model = reconcileModelSelection('#model_groq_select', model_list, oai_settings.groq_model);
        $('#model_groq_select').val(oai_settings.groq_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_groq_select')));
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.SILICONFLOW) {
        $('#model_siliconflow_select').empty();
        model_list.forEach((model) => {
            $('#model_siliconflow_select').append(
                $('<option>', {
                    value: model.id,
                    text: model.id,
                }));
        });

        oai_settings.siliconflow_model = reconcileModelSelection('#model_siliconflow_select', model_list, oai_settings.siliconflow_model);
        $('#model_siliconflow_select').val(oai_settings.siliconflow_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_siliconflow_select')));
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.FIREWORKS) {
        $('#model_fireworks_select').empty();
        model_list.sort((a, b) => (a?.name || a?.id || '').localeCompare(b?.name || b?.id || ''));
        model_list.forEach((model) => {
            $('#model_fireworks_select').append(
                $('<option>', {
                    value: model.id,
                    text: model.name || model.id,
                }));
        });

        oai_settings.fireworks_model = reconcileModelSelection('#model_fireworks_select', model_list, oai_settings.fireworks_model);
        $('#model_fireworks_select').val(oai_settings.fireworks_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_fireworks_select')));
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.WORKERS_AI) {
        $('#model_workers_ai_select').empty();
        model_list.forEach((model) => {
            $('#model_workers_ai_select').append(
                $('<option>', {
                    value: model.id,
                    text: model.id,
                }));
        });

        oai_settings.workers_ai_model = reconcileModelSelection('#model_workers_ai_select', model_list, oai_settings.workers_ai_model);
        $('#model_workers_ai_select').val(oai_settings.workers_ai_model).trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_workers_ai_select')));
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.ZAI) {
        syncSourceModelInputs({
            selectSelector: '#model_zai_select',
            datalistSelector: '#model_zai_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.zai_model,
        });
        if (!oai_settings.zai_model && model_list.length > 0) {
            oai_settings.zai_model = model_list[0].id;
            $('#zai_model_id').val(oai_settings.zai_model).trigger('input');
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.AZURE_OPENAI) {
        const modelId = model_list?.[0]?.id || '';
        oai_settings.azure_openai_model = modelId;

        $('#azure_openai_model')
            .empty()
            .append(new Option(modelId || 'None', modelId || '', true, true))
            .trigger('change');
        syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('azure_openai_model')));
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.XAI) {
        syncSourceModelInputs({
            selectSelector: '#model_xai_select',
            datalistSelector: '#model_xai_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.xai_model,
        });
        if (!oai_settings.xai_model && model_list.length > 0) {
            oai_settings.xai_model = model_list[0].id;
            $('#xai_model_id').val(oai_settings.xai_model).trigger('input');
        }
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.MOONSHOT) {
        syncSourceModelInputs({
            selectSelector: '#model_moonshot_select',
            datalistSelector: '#model_moonshot_select_fill',
            modelList: model_list,
            savedModelId: oai_settings.moonshot_model,
        });
        if (!oai_settings.moonshot_model && model_list.length > 0) {
            oai_settings.moonshot_model = model_list[0].id;
            $('#moonshot_model_id').val(oai_settings.moonshot_model).trigger('input');
        }
    }

    syncCustomModelsToModelPicker();

    // Notify listeners that the source-specific model picker has been
    // repopulated. Anything that needs an accurate options list to run
    // (e.g. the /model slash command) should await
    // whenChatCompletionModelListReady() rather than subscribing here —
    // the helper additionally handles the "nothing in flight" case.
    eventSource.emit(event_types.CHATCOMPLETION_MODEL_LIST_LOADED, oai_settings.chat_completion_source);
}

/**
 * Sorts models by the specified property for the given source.
 * @param {object[]} data - Array of model objects
 * @param {string} property - Sort property ('alphabetically', 'context_length', 'pricing.prompt', 'pricing.completion')
 * @param {string} source - Chat Completion source (e.g., 'openrouter', 'chutes', 'electronhub', 'nanogpt')
 * @returns {object[]} Sorted array of model objects
 */
function sortModelsBy(data, property, source) {
    switch (source) {
        case chat_completion_sources.OPENROUTER:
            return data.sort((a, b) => {
                if (property === 'context_length') {
                    return (b.context_length || 0) - (a.context_length || 0);
                } else if (property === 'pricing.input' || property === 'pricing.prompt') {
                    return parseFloat(a.pricing?.prompt || 0) - parseFloat(b.pricing?.prompt || 0);
                } else if (property === 'pricing.output' || property === 'pricing.completion') {
                    return parseFloat(a.pricing?.completion || 0) - parseFloat(b.pricing?.completion || 0);
                } else {
                    return a?.name && b?.name ? a.name.localeCompare(b.name) : 0;
                }
            });
        case chat_completion_sources.CHUTES:
            return data.sort((a, b) => {
                if (property === 'context_length') {
                    return (b.context_length || 0) - (a.context_length || 0);
                } else if (property === 'pricing.input' || property === 'pricing.prompt') {
                    return parseFloat(a.pricing?.input || 0) - parseFloat(b.pricing?.input || 0);
                } else if (property === 'pricing.output' || property === 'pricing.completion') {
                    return parseFloat(a.pricing?.output || 0) - parseFloat(b.pricing?.output || 0);
                } else {
                    return a?.id && b?.id ? a.id.localeCompare(b.id) : 0;
                }
            });
        case chat_completion_sources.ELECTRONHUB:
            return data.sort((a, b) => {
                if (property === 'context_length') {
                    return (b.tokens || 0) - (a.tokens || 0);
                } else if (property === 'pricing.input' || property === 'pricing.prompt') {
                    return parseFloat(a.pricing?.input || 0) - parseFloat(b.pricing?.input || 0);
                } else if (property === 'pricing.output' || property === 'pricing.completion') {
                    return parseFloat(a.pricing?.output || 0) - parseFloat(b.pricing?.output || 0);
                } else {
                    return a?.name && b?.name ? a.name.localeCompare(b.name) : 0;
                }
            });
        case chat_completion_sources.NANOGPT:
            return data.sort((a, b) => {
                if (property === 'context_length') {
                    return (b.context_length || 0) - (a.context_length || 0);
                } else if (property === 'pricing.input' || property === 'pricing.prompt') {
                    return parseFloat(a.pricing?.prompt || 0) - parseFloat(b.pricing?.prompt || 0);
                } else if (property === 'pricing.output' || property === 'pricing.completion') {
                    return parseFloat(a.pricing?.completion || 0) - parseFloat(b.pricing?.completion || 0);
                } else {
                    return a?.name && b?.name ? a.name.localeCompare(b.name) : 0;
                }
            });
        case chat_completion_sources.AIMLAPI:
            return data.sort((a, b) => {
                if (property === 'context_length') {
                    return (b.info?.contextLength || 0) - (a.info?.contextLength || 0);
                } else {
                    // No pricing information on the API. Sort alphabetically by name.
                    return a?.info?.name && b?.info?.name ? a.info.name.localeCompare(b.info.name) : 0;
                }
            });
        default:
            return data;
    }
}

/**
 * Groups models by vendor for the given source. If not supported, returns a map with a single entry containing all models.
 * @param {object[]} array Array of model objects
 * @param {string} source Chat Completion source (e.g., 'openrouter')
 * @returns {Map<string, object[]>} Map of vendor to array of models
 */
function groupModelsByVendor(array, source) {
    switch (source) {
        case chat_completion_sources.OPENROUTER:
            return array.reduce((acc, curr) => {
                const vendor = curr.id.split('/')[0];
                if (!acc.has(vendor)) {
                    acc.set(vendor, []);
                }
                acc.get(vendor).push(curr);
                return acc;
            }, new Map());
        case chat_completion_sources.ELECTRONHUB:
            return array.reduce((acc, curr) => {
                const vendor = String(curr?.name || curr?.id || 'Other').split(':')[0].trim() || 'Other';
                if (!acc.has(vendor)) {
                    acc.set(vendor, []);
                }
                acc.get(vendor).push(curr);
                return acc;
            }, new Map());
        case chat_completion_sources.NANOGPT:
            return array.reduce((acc, curr) => {
                const vendorPart = /\//.test(curr.id) ? curr.id.split('/')[0] : curr.id.split('-')[0];
                const vendor = String(vendorPart?.trim()?.toLowerCase() || 'Other');
                if (!acc.has(vendor)) {
                    acc.set(vendor, []);
                }
                acc.get(vendor).push(curr);
                return acc;
            }, new Map());
        case chat_completion_sources.CHUTES:
            return array.reduce((acc, curr) => {
                const vendor = curr.id.split('/')[0];
                if (!acc.has(vendor)) {
                    acc.set(vendor, []);
                }
                acc.get(vendor).push(curr);
                return acc;
            }, new Map());
        case chat_completion_sources.AIMLAPI:
            return array.reduce((acc, curr) => {
                const vendor = curr.info?.developer || 'Other';
                if (!acc.has(vendor)) {
                    acc.set(vendor, []);
                }
                acc.get(vendor).push(curr);
                return acc;
            }, new Map());
        default:
            return new Map([['', array]]);
    }
}

/**
 * Resolve the reasoning effort token for the active chat completion source.
 * @param {ChatCompletionSettings} settings Chat completion settings
 * @returns {string|undefined} Canonical reasoning effort token, or undefined for auto
 */
function getReasoningEffort(settings) {
    const source = String(settings.chat_completion_source || '');
    const token = normalizeReasoningToken(settings.reasoning_effort_by_source?.[source] ?? 'auto');
    return token === 'auto' ? undefined : token;
}

/**
 * Get the verbosity from chat completion settings
 * @param {ChatCompletionSettings} settings Chat completion settings
 * @returns {string} Verbosity level, if present
 */
function getVerbosity(settings = null) {
    settings = settings ?? oai_settings;

    if (settings.verbosity === verbosity_levels.auto) {
        return undefined;
    }

    // TODO: Adjust verbosity based on model capabilities
    return settings.verbosity;
}

/**
 * Choose the token limit key independently of model-specific sampling rules.
 * @param {Record<string, any>} payload Request after model-specific adjustments
 * @param {ChatCompletionSettings} settings Chat completion settings
 * @param {number} limit Response budget, including any per-request override
 */
export function applyOpenAITokenLimit(payload, settings, limit) {
    if (payload.chat_completion_source !== chat_completion_sources.OPENAI || textCompletionModels.includes(payload.model)) {
        return;
    }

    const mode = settings.openai_token_limit_parameter ?? 'auto';
    payload.openai_token_limit_parameter = mode;
    // New GPT generations can arrive in the API model list before they have dedicated rules.
    const major = /^(?:openai\/)?gpt-(\d+)(?:\.\d+)?(?:-|$)/i.exec(payload.model)?.[1];
    const useCompletionTokens = Number(major) >= 5 || payload.max_completion_tokens != null;
    if (mode === 'max_completion_tokens' || (mode === 'auto' && useCompletionTokens)) {
        payload.max_completion_tokens = limit;
        delete payload.max_tokens;
    } else if (mode === 'max_tokens') {
        payload.max_tokens = limit;
        delete payload.max_completion_tokens;
    }
}

/**
 * Build the generation parameter object for an OAI request.
 * @param {ChatCompletionSettings} settings Initial chat completion settings
 * @param {string} model Model name
 * @param {string} type Request type (impersonate, quiet, continue, etc)
 * @param {ChatCompletionMessage[]} messages Array of chat completion messages
 * @param {import('../script.js').AdditionalRequestOptions} options Additional request options
 * @returns {Promise<object>} Final generation parameters object appropriate for the chat completion source
 */
export async function createGenerationParameters(settings, model, type, messages, { jsonSchema = null, tools = null, toolChoice = null, replaceTools = false, responseLength = null, allowStreamingForQuiet = false, promptNames = null, pauseTurnContinuation = false, plainTextFunctionCalling = null, requestScope = 'chat' } = {}) {
    if (settings === oai_settings && customConnectionTransition) throw new Error('A connection profile is still being applied.');
    // The provider this request belongs to, fixed now: by the time the request is ready, another one may be selected.
    const customProviderId = settings.chat_completion_source === chat_completion_sources.CUSTOM
        ? settings.custom_provider_state?.active?.provider?.id ?? null : null;
    // Tool/bias preparation can await; freeze a managed tuple before another selection can change it.
    if (settings === oai_settings && settings.chat_completion_source === chat_completion_sources.CUSTOM && settings.custom_provider_state?.active) {
        settings = settingsForCustomRequest(settings, captureCurrentCustomConnection());
    }
    // HACK: Filter out null and non-object messages
    if (!Array.isArray(messages)) {
        throw new Error('messages must be an array');
    }
    messages = messages.filter(msg => msg && typeof msg === 'object');
    const getStoppingStringsForRequest = (limit = undefined) => resolveRequestStoppingStrings({
        type,
        requestScope,
        getStoppingStrings: getCustomStoppingStrings,
        limit,
    });
    const assignStopStrings = (target, list) => {
        if (Array.isArray(list) && list.length > 0) {
            target.stop = list;
        } else {
            delete target.stop;
        }
    };
    const isPlainTextTools = plainTextFunctionCalling !== null
        ? Boolean(plainTextFunctionCalling)
        : Boolean(settings?.function_calling_plain_text);

    // Sources that support the "seed" parameter
    const seedSupportedSources = [
        chat_completion_sources.OPENAI,
        chat_completion_sources.AZURE_OPENAI,
        chat_completion_sources.OPENROUTER,
        chat_completion_sources.MISTRALAI,
        chat_completion_sources.CUSTOM,
        chat_completion_sources.COHERE,
        chat_completion_sources.GROQ,
        chat_completion_sources.ELECTRONHUB,
        chat_completion_sources.NANOGPT,
        chat_completion_sources.XAI,
        chat_completion_sources.POLLINATIONS,
        chat_completion_sources.AIMLAPI,
        chat_completion_sources.VERTEXAI,
        chat_completion_sources.MAKERSUITE,
        chat_completion_sources.CHUTES,
        chat_completion_sources.DEEPSEEK,
        chat_completion_sources.FIREWORKS,
        chat_completion_sources.SILICONFLOW,
        chat_completion_sources.MOONSHOT,
        chat_completion_sources.ZAI,
    ];

    // Sources that support logprobs
    const logprobsSupportedSources = [
        chat_completion_sources.OPENAI,
        chat_completion_sources.AZURE_OPENAI,
        chat_completion_sources.OPENROUTER,
        chat_completion_sources.CUSTOM,
        chat_completion_sources.DEEPSEEK,
        chat_completion_sources.XAI,
        chat_completion_sources.AIMLAPI,
        chat_completion_sources.CHUTES,
        chat_completion_sources.COHERE,
    ];

    // Sources that support logit bias
    const logitBiasSources = [
        chat_completion_sources.OPENAI,
        chat_completion_sources.AZURE_OPENAI,
        chat_completion_sources.OPENROUTER,
        chat_completion_sources.AIMLAPI,
        chat_completion_sources.ELECTRONHUB,
        chat_completion_sources.CHUTES,
        chat_completion_sources.CUSTOM,
        chat_completion_sources.WORKERS_AI,
        chat_completion_sources.NANOGPT,
        chat_completion_sources.FIREWORKS,
        chat_completion_sources.SILICONFLOW,
        chat_completion_sources.POLLINATIONS,
    ];

    // Sources that support "n" parameter for multi-swipe
    const multiswipeSources = [
        chat_completion_sources.OPENAI,
        chat_completion_sources.AZURE_OPENAI,
        chat_completion_sources.CUSTOM,
        chat_completion_sources.XAI,
        chat_completion_sources.AIMLAPI,
        chat_completion_sources.MISTRALAI,
        chat_completion_sources.AI21,
        chat_completion_sources.SILICONFLOW,
        chat_completion_sources.WORKERS_AI,
        chat_completion_sources.OPENROUTER,
        chat_completion_sources.FIREWORKS,
        chat_completion_sources.NANOGPT,
        chat_completion_sources.POLLINATIONS,
        chat_completion_sources.GROQ,
    ];

    const isCustomEndpoint = hasCustomChatEndpoint(settings);
    const modelCaps = resolveModelCapabilities(model, { source: settings.chat_completion_source, isCustomEndpoint });
    const streamingDisabledByModel = modelCaps.streaming === false
        && settings.chat_completion_source !== chat_completion_sources.OPENAI_RESPONSES;
    const isWorkersAIJsonMode = settings.chat_completion_source === chat_completion_sources.WORKERS_AI && jsonSchema;
    const stream = allowStreamingForQuiet
        ? (!streamingDisabledByModel && !isWorkersAIJsonMode)
        : (settings.stream_openai && type !== 'quiet' && !streamingDisabledByModel && !isWorkersAIJsonMode);

    const noMultiSwipeTypes = ['quiet', 'impersonate', 'continue'];
    const enforceNRestriction = !isCustomEndpoint && (DIRECT_SOURCES.has(settings.chat_completion_source) || modelCaps.crossSourceModelRestrictions);
    const canMultiSwipe = settings.n > 1
        && !noMultiSwipeTypes.includes(type)
        && multiswipeSources.includes(settings.chat_completion_source)
        && !(enforceNRestriction && modelCaps.params.n === 'unsupported');

    let logit_bias = {};
    if (settings.bias_preset_selected
        && logitBiasSources.includes(settings.chat_completion_source)
        && Array.isArray(settings.bias_presets[settings.bias_preset_selected])
        && settings.bias_presets[settings.bias_preset_selected].length) {
        if (settings === oai_settings) {
            const cacheKey = getLogitBiasCacheKey(settings, model);
            if (biasCache && biasCache.key === cacheKey) {
                logit_bias = biasCache.value;
            } else {
                logit_bias = await calculateLogitBias(settings, model);
                biasCache = { key: cacheKey, value: logit_bias };
            }
        } else {
            logit_bias = await calculateLogitBias(settings, model);
        }
    }

    if (Object.keys(logit_bias).length === 0) {
        logit_bias = undefined;
    }

    const generate_data = {
        'type': type,
        'messages': messages,
        'model': model,
        'temperature': Number(settings.temp_openai),
        'frequency_penalty': Number(settings.freq_pen_openai),
        'presence_penalty': Number(settings.pres_pen_openai),
        'top_p': Number(settings.top_p_openai),
        'max_tokens': settings.openai_max_tokens,
        'stream': stream,
        'logit_bias': logit_bias,
        'stop': getStoppingStringsForRequest(openai_max_stop_strings),
        'chat_completion_source': settings.chat_completion_source,
        'n': canMultiSwipe ? settings.n : undefined,
        'user_name': promptNames ? promptNames.userName : name1,
        'char_name': promptNames ? promptNames.charName : name2,
        'group_names': promptNames ? promptNames.groupNames : getGroupNames(),
        'include_reasoning': Boolean(settings.show_thoughts),
        'reasoning_effort': getReasoningEffort(settings),
        'enable_web_search': Boolean(settings.enable_web_search),
        'request_images': Boolean(settings.request_images),
        'request_image_resolution': String(settings.request_image_resolution),
        'request_image_aspect_ratio': String(settings.request_image_aspect_ratio),
        'custom_prompt_post_processing': settings.custom_prompt_post_processing,
        'verbosity': getVerbosity(settings),
    };

    if (Number.isFinite(Number(responseLength)) && Number(responseLength) > 0) {
        generate_data.max_tokens = Number(responseLength);
    }

    if (settings.chat_completion_source === chat_completion_sources.AZURE_OPENAI) {
        generate_data.azure_base_url = settings.azure_base_url;
        generate_data.azure_deployment_name = settings.azure_deployment_name;
        generate_data.azure_api_version = settings.azure_api_version;
    }

    if (!canMultiSwipe && ToolManager.canPerformToolCalls(type, settings, model)) {
        await ToolManager.registerFunctionToolsOpenAI(generate_data);
    }

    if (Array.isArray(tools)) {
        if (replaceTools) {
            generate_data.tools = structuredClone(tools);
        } else {
            const existingTools = Array.isArray(generate_data.tools) ? generate_data.tools : [];
            generate_data.tools = [...existingTools, ...structuredClone(tools)];
        }
    }

    if (toolChoice !== null && toolChoice !== undefined) {
        generate_data.tool_choice = structuredClone(toolChoice);
    }

    if (replaceTools && Array.isArray(tools) && tools.length === 0) {
        delete generate_data.tools;
        if (toolChoice === null || toolChoice === undefined) {
            delete generate_data.tool_choice;
        }
    }

    // Empty array will produce a validation error
    if (!Array.isArray(generate_data.stop) || !generate_data.stop.length) {
        delete generate_data.stop;
    }

    if (settings.base_url && supportsBaseUrlOverride(settings.chat_completion_source)) {
        generate_data.base_url = settings.base_url;
    }

    const isIsolatedRequest = settings !== oai_settings || requestScope === 'extension_internal';
    if (settings.reverse_proxy && supportsBaseUrlOverride(settings.chat_completion_source)) {
        await validateReverseProxy(settings.reverse_proxy, { updateGlobalStatus: !isIsolatedRequest });
        generate_data.reverse_proxy = settings.reverse_proxy;
        generate_data.proxy_password = settings.proxy_password;
    }

    // Add logprobs request (max 5 per OpenAI docs)
    const useLogprobs = !!power_user.request_token_probabilities;
    if (useLogprobs && logprobsSupportedSources.includes(settings.chat_completion_source)) {
        generate_data.logprobs = 5;
    }

    if (settings.chat_completion_source === chat_completion_sources.CLAUDE) {
        generate_data.top_k = Number(settings.top_k_openai);
        generate_data.use_sysprompt = settings.use_sysprompt;
        assignStopStrings(generate_data, getStoppingStringsForRequest()); // Claude shouldn't have limits on stop strings.
        const lastPromptMessage = Array.isArray(messages) && messages.length > 0 ? messages[messages.length - 1] : null;
        const liveChat = getContext?.()?.chat;
        const lastLiveChatMessage = Array.isArray(liveChat) && liveChat.length > 0 ? liveChat[liveChat.length - 1] : null;
        const isClaudePauseTurnResume = type === 'continue'
            && lastPromptMessage?.role === 'assistant'
            && Array.isArray(lastPromptMessage?.native_content_blocks)
            && lastPromptMessage.native_content_blocks.length > 0
            && (Boolean(pauseTurnContinuation)
                || lastLiveChatMessage?.extra?.finish_reason === 'pause_turn');
        if (isClaudePauseTurnResume) {
            generate_data.claude_pause_turn_continuation = true;
        }
        // Don't add a prefill on quiet gens (summarization), continue prefill, or pause_turn continuation.
        if (type !== 'quiet' && !isClaudePauseTurnResume && !(type === 'continue' && settings.continue_prefill)) {
            generate_data.assistant_prefill = substituteParams(settings.assistant_prefill);
        }
        generate_data.claude_enable_system_prompt_cache = Boolean(settings.claude_enable_system_prompt_cache);
        generate_data.claude_extended_ttl = Boolean(settings.claude_extended_ttl);
        generate_data.claude_caching_at_depth = Number.isInteger(Number(settings.claude_caching_at_depth))
            ? Number(settings.claude_caching_at_depth)
            : -1;
    }

    if (settings.chat_completion_source === chat_completion_sources.OPENROUTER) {
        generate_data.top_k = Number(settings.top_k_openai);
        generate_data.min_p = Number(settings.min_p_openai);
        generate_data.repetition_penalty = Number(settings.repetition_penalty_openai);
        generate_data.top_a = Number(settings.top_a_openai);
        generate_data.use_fallback = settings.openrouter_use_fallback;
        generate_data.provider = settings.openrouter_providers;
        generate_data.quantizations = settings.openrouter_quantizations;
        generate_data.allow_fallbacks = settings.openrouter_allow_fallbacks;
        generate_data.middleout = settings.openrouter_middleout;
        generate_data.claude_enable_system_prompt_cache = Boolean(settings.claude_enable_system_prompt_cache);
        generate_data.claude_extended_ttl = Boolean(settings.claude_extended_ttl);
        generate_data.claude_caching_at_depth = Number.isInteger(Number(settings.claude_caching_at_depth))
            ? Number(settings.claude_caching_at_depth)
            : -1;
        generate_data.gemini_enable_system_prompt_cache = Boolean(settings.gemini_enable_system_prompt_cache);
        generate_data.gemini_enable_history_cache = Boolean(settings.gemini_enable_history_cache);
        generate_data.gemini_cache_keep_recent_turns = Number(settings.gemini_cache_keep_recent_turns ?? 2);
        if (generate_data.gemini_enable_history_cache) {
            const target = buildLukerPersistTarget();
            if (target) {
                // Server-local identity only; never send chat names to OpenRouter.
                generate_data.gemini_cache_session = JSON.stringify([target.kind, target.id, target.avatar_url, target.file_name]);
            }
        }
    }

    if (settings.chat_completion_source === chat_completion_sources.NANOGPT) {
        generate_data.nanogpt_provider = settings.nanogpt_provider;
        generate_data.nanogpt_payg_override = settings.nanogpt_payg_override;
        generate_data.claude_enable_system_prompt_cache = Boolean(settings.claude_enable_system_prompt_cache);
        generate_data.claude_extended_ttl = Boolean(settings.claude_extended_ttl);
        generate_data.claude_caching_at_depth = Number.isInteger(Number(settings.claude_caching_at_depth))
            ? Number(settings.claude_caching_at_depth)
            : -1;
    }

    if (settings.chat_completion_source === chat_completion_sources.FIREWORKS && type !== 'quiet') {
        generate_data.chat_id = getCurrentChatId();
    }

    if ([chat_completion_sources.MAKERSUITE, chat_completion_sources.VERTEXAI].includes(settings.chat_completion_source)) {
        const stopStringsLimit = 5; // Gemini API allows up to 5 stopSequences
        generate_data.top_k = Number(settings.top_k_openai);
        assignStopStrings(generate_data, getStoppingStringsForRequest(stopStringsLimit).slice(0, stopStringsLimit).filter(x => x.length >= 1));
        generate_data.use_sysprompt = settings.use_sysprompt;
        if (settings.chat_completion_source === chat_completion_sources.VERTEXAI) {
            generate_data.vertexai_auth_mode = settings.vertexai_auth_mode;
            generate_data.vertexai_region = settings.vertexai_region;
            generate_data.vertexai_express_project_id = settings.vertexai_express_project_id;
        }
    }

    if (settings.chat_completion_source === chat_completion_sources.MISTRALAI) {
        generate_data.top_k = Number(settings.top_k_openai);
        generate_data.safe_prompt = false; // already defaults to false, but just incase they change that in the future.
        assignStopStrings(generate_data, getStoppingStringsForRequest()); // Mistral shouldn't have limits on stop strings.
    }

    if (settings.chat_completion_source === chat_completion_sources.CUSTOM) {
        generate_data.custom_url = settings.custom_url;
        generate_data.custom_auth = getCustomAuth(settings);
        generate_data.top_k = settings.top_k_openai > 0 ? Number(settings.top_k_openai) : undefined;
        generate_data.min_p = settings.min_p_openai > 0 ? Number(settings.min_p_openai) : undefined;
        generate_data.repetition_penalty = settings.repetition_penalty_openai > 1 ? Number(settings.repetition_penalty_openai) : undefined;
        generate_data.top_a = settings.top_a_openai > 0 ? Number(settings.top_a_openai) : undefined;
    } else {
        // Every other source: the user's own request fields, applied last on the server
        const additionalParameters = getAdditionalParameters(settings);
        if (Object.values(additionalParameters).some(Boolean)) {
            generate_data.additional_parameters = Object.fromEntries(Object.entries(additionalParameters).map(([field, value]) => [field, substituteParams(value)]));
        }
    }

    if (isChatGPTPlanSettings(settings)) {
        applyChatGPTPlanRequestIsolation(generate_data);
    } else {
        if (settings.chat_completion_source === chat_completion_sources.OPENAI_RESPONSES) {
            generate_data.responses_url = settings.responses_url;
        }
        generate_data.custom_include_body = substituteParams(settings.custom_include_body);
        generate_data.custom_exclude_body = substituteParams(settings.custom_exclude_body);
        generate_data.custom_include_headers = substituteParams(settings.custom_include_headers);
    }

    if (settings.chat_completion_source === chat_completion_sources.COHERE) {
        generate_data.top_k = Number(settings.top_k_openai);
        assignStopStrings(generate_data, getStoppingStringsForRequest(5)); // Cohere v2 documented maximum of 5 stop_sequences
    }

    // https://docs.electronhub.ai/api-reference/chat/completions
    if (settings.chat_completion_source === chat_completion_sources.ELECTRONHUB) {
        generate_data.top_k = Number(settings.top_k_openai);
        generate_data.claude_enable_system_prompt_cache = Boolean(settings.claude_enable_system_prompt_cache);
        generate_data.claude_extended_ttl = Boolean(settings.claude_extended_ttl);
        generate_data.claude_caching_at_depth = Number.isInteger(Number(settings.claude_caching_at_depth))
            ? Number(settings.claude_caching_at_depth)
            : -1;
    }

    if (settings.chat_completion_source === chat_completion_sources.CHUTES) {
        generate_data.min_p = Number(settings.min_p_openai);
        generate_data.top_k = settings.top_k_openai > 0 ? Number(settings.top_k_openai) : undefined;
        generate_data.repetition_penalty = Number(settings.repetition_penalty_openai);
        assignStopStrings(generate_data, getStoppingStringsForRequest());
    }

    // https://docs.z.ai/api-reference/llm/chat-completion
    if (settings.chat_completion_source === chat_completion_sources.ZAI) {
        assignStopStrings(generate_data, getStoppingStringsForRequest(1)); // Z.AI documented maximum of 1 stop sequence
        generate_data.zai_endpoint = settings.zai_endpoint || ZAI_ENDPOINT.COMMON;
    }

    if (settings.chat_completion_source === chat_completion_sources.POLLINATIONS) {
        generate_data.pollinations_endpoint = settings.pollinations_endpoint || POLLINATIONS_ENDPOINT.AUTHENTICATED;
    }

    if (settings.chat_completion_source === chat_completion_sources.SILICONFLOW) {
        generate_data.siliconflow_endpoint = settings.siliconflow_endpoint || SILICONFLOW_ENDPOINT.GLOBAL;
        generate_data.top_k = Number(settings.top_k_openai);
        generate_data.min_p = Number(settings.min_p_openai);
    }

    if (settings.chat_completion_source === chat_completion_sources.MINIMAX) {
        generate_data.minimax_endpoint = settings.minimax_endpoint || MINIMAX_ENDPOINT.GLOBAL;
    }

    if (settings.chat_completion_source === chat_completion_sources.WORKERS_AI) {
        generate_data.workers_ai_account_id = settings.workers_ai_account_id;
        // Workers AI exposes two request schemas: the Llama/Qwen/Mistral family
        // takes top_k/repetition_penalty but not n/logit_bias, while the DeepSeek
        // family takes n/logit_bias but not top_k/repetition_penalty.
        if (/deepseek/i.test(model)) {
            generate_data.seed = settings.seed >= 1 ? Number(settings.seed) : undefined;
        } else {
            // downstream-limit(protocol): Cloudflare Workers AI rejects top_k values outside 1-50
            generate_data.top_k = settings.top_k_openai > 0 ? Math.min(Number(settings.top_k_openai), 50) : undefined;
            generate_data.repetition_penalty = Number(settings.repetition_penalty_openai);
            generate_data.seed = settings.seed >= 1 ? Number(settings.seed) : undefined;
            generate_data.top_p = Math.max(Number(settings.top_p_openai), 0.001);
            delete generate_data.n;
            delete generate_data.logit_bias;
        }
    }

    // https://docs.nano-gpt.com/api-reference/endpoint/chat-completion#temperature-&-nucleus
    if (settings.chat_completion_source === chat_completion_sources.NANOGPT) {
        generate_data.top_k = Number(settings.top_k_openai);
        generate_data.min_p = Number(settings.min_p_openai);
        generate_data.repetition_penalty = Number(settings.repetition_penalty_openai);
        generate_data.top_a = Number(settings.top_a_openai);
    }

    if (settings.chat_completion_source === chat_completion_sources.MOONSHOT) {
        generate_data.kimi_partial = settings.kimi_partial_mode === true;
        if (settings.kimi_partial_mode === true) {
            generate_data.kimi_partial_content = String(substituteParams(settings.kimi_partial_content ?? '') ?? '');
            const kimiPartialName = settings.kimi_partial_name_source === 'manual'
                ? String(substituteParams(settings.kimi_partial_name ?? '') ?? '')
                : settings.kimi_partial_name_source === 'character' ? String(name2 ?? '') : '';
            if (kimiPartialName) {
                generate_data.kimi_partial_name = kimiPartialName;
            }
        }
    }

    if (seedSupportedSources.includes(settings.chat_completion_source) && settings.seed >= 0) {
        generate_data.seed = settings.seed;
    }

    // Reconcile sticky UI feature toggles on Gemini/Vertex before dispatch so leaving
    // "Request inline images" or "Web search" checked across model switches does not
    // trigger a protocol conflict error. Wire-parameter stripping & clamping run
    // authoritatively on the backend via `normalizeChatRequest`.
    reconcileGeminiStickyToggles(generate_data, { plainTextTools: isPlainTextTools });

    applyOpenAITokenLimit(generate_data, settings, generate_data.max_tokens);

    if (jsonSchema) {
        generate_data.json_schema = jsonSchema;
    }

    return { generate_data, stream, canMultiSwipe, customProviderId };
}

function getPlainTextFunctionCallRetryConfig(settings = null) {
    settings = settings ?? oai_settings;
    let maxAttempts = Number(settings.function_calling_plain_text_error_retry_max_attempts);
    if (!Number.isFinite(maxAttempts)) {
        maxAttempts = Number(default_settings.function_calling_plain_text_error_retry_max_attempts);
    }
    maxAttempts = Math.max(Math.round(maxAttempts || 0), 1);

    return {
        enabled: Boolean(settings.function_calling_plain_text_error_retry),
        maxAttempts,
    };
}

/**
 * Apply the authoritative backend plain-text function-call result (delivered
 * out-of-band via WS `meta.plain_text_function_call`) to a non-streaming
 * chat-completion object. Throws on parse/network/abort failure without
 * splicing broken XML into visible text.
 * @param {object} responseData
 * @param {object} ptMeta
 */
function applyBackendPlainTextResultToNonStreamData(responseData, ptMeta) {
    if (!ptMeta?.enabled || ptMeta.status === 'pending') {
        throw new Error('Plain-text function call evaluation metadata was missing or incomplete.');
    }
    if (ptMeta.status === 'aborted') {
        throw new DOMException(ptMeta.error || 'Aborted', 'AbortError');
    }
    if (ptMeta.status === 'parse_failed' || ptMeta.status === 'network_error') {
        throw new Error(ptMeta.error || 'Plain-text function call parsing failed.');
    }
    const hasReplacedTurn = Boolean(ptMeta.replacedTurn && typeof ptMeta.replacedTurn === 'object');
    if (ptMeta.status !== 'parsed' && !hasReplacedTurn) {
        return responseData;
    }

    const firstChoice = Array.isArray(responseData?.choices) ? responseData.choices[0] : null;
    if (!firstChoice || typeof firstChoice !== 'object') {
        return responseData;
    }
    if (!firstChoice.message || typeof firstChoice.message !== 'object') {
        firstChoice.message = { role: 'assistant', content: '' };
    }

    if (hasReplacedTurn) {
        const rt = ptMeta.replacedTurn;
        delete firstChoice.message.reasoning;
        if (responseData.choices.length > 1) {
            responseData.choices = [firstChoice];
        }
        delete responseData.swipes;
        if (typeof rt.reasoning === 'string' && rt.reasoning) {
            firstChoice.message.reasoning_content = rt.reasoning;
        } else {
            delete firstChoice.message.reasoning_content;
        }
        if (rt.signature) {
            firstChoice.message.signature = rt.signature;
        } else {
            delete firstChoice.message.signature;
        }
        if (Array.isArray(rt.reasoningBlocks) && rt.reasoningBlocks.length > 0) {
            firstChoice.message.reasoning_blocks = rt.reasoningBlocks;
        } else {
            delete firstChoice.message.reasoning_blocks;
        }
        if (Array.isArray(rt.reasoningDetails) && rt.reasoningDetails.length > 0) {
            firstChoice.message.reasoning_details = rt.reasoningDetails;
        } else {
            delete firstChoice.message.reasoning_details;
        }
        if (Array.isArray(rt.nativeParts) && rt.nativeParts.length > 0) {
            firstChoice.message.native_parts = rt.nativeParts;
            responseData.responseContent = { role: 'model', parts: rt.nativeParts };
        } else {
            delete firstChoice.message.native_parts;
            delete responseData.responseContent;
        }
        if (Array.isArray(rt.nativeContentBlocks) && rt.nativeContentBlocks.length > 0) {
            firstChoice.message.native_content_blocks = rt.nativeContentBlocks;
            responseData.content = rt.nativeContentBlocks;
        } else {
            delete firstChoice.message.native_content_blocks;
            delete responseData.content;
        }
        if (Array.isArray(rt.responsesOutputItems) && rt.responsesOutputItems.length > 0) {
            firstChoice.message.responses_output_items = rt.responsesOutputItems;
        } else {
            delete firstChoice.message.responses_output_items;
        }
        if (Array.isArray(rt.citations) && rt.citations.length > 0) {
            firstChoice.message.citations = rt.citations;
            responseData.citations = rt.citations;
        } else {
            delete firstChoice.message.citations;
            delete responseData.citations;
        }
        delete responseData.candidates;
        delete responseData.output;
        delete responseData.message;
        if (Array.isArray(rt.images) && rt.images.length > 0) {
            firstChoice.message.images = rt.images.map(img => (
                typeof img === 'string'
                    ? { type: 'image_url', image_url: { url: img } }
                    : img
            ));
        } else {
            delete firstChoice.message.images;
        }
        if (typeof rt.refusal === 'string' && rt.refusal) {
            firstChoice.message.refusal = rt.refusal;
        } else {
            delete firstChoice.message.refusal;
        }
        if (rt.stopSequence != null) {
            firstChoice.stop_sequence = rt.stopSequence;
        } else {
            delete firstChoice.stop_sequence;
        }
        if (rt.stopDetails != null) {
            firstChoice.stop_details = rt.stopDetails;
        } else {
            delete firstChoice.stop_details;
        }
        if (rt.nativeFinishReason != null) {
            firstChoice.native_finish_reason = rt.nativeFinishReason;
        } else {
            delete firstChoice.native_finish_reason;
        }
        if (rt.usage) {
            responseData.usage = rt.usage;
        } else {
            delete responseData.usage;
        }
    }

    if (ptMeta.status === 'parsed') {
        firstChoice.message.content = ptMeta.displayText ?? '';
        firstChoice.message.tool_calls = Array.isArray(ptMeta.toolCalls) ? ptMeta.toolCalls : [];
        delete firstChoice.message.native_parts;
        delete firstChoice.message.native_content_blocks;
        delete firstChoice.message.responses_output_items;
        delete responseData.responseContent;
        delete responseData.content;
        delete responseData.candidates;
        delete responseData.output;
        delete responseData.message;
        firstChoice.finish_reason = 'tool_calls';
    } else if (hasReplacedTurn) {
        firstChoice.message.content = ptMeta.displayText ?? '';
        delete firstChoice.message.tool_calls;
        firstChoice.finish_reason = ptMeta.replacedTurn.finishReason ?? 'stop';
    }
    return responseData;
}

/**
 * Detect a semantically-empty non-streaming chat-completion response strictly
 * under the declared wire protocol via the shared protocol parser. Provider
 * errors (e.g. `{error}`, Gemini `promptFeedback.blockReason`, `BLOCKLIST`/`SPII`)
 * and protocol errors are NOT treated as retriable empties so the caller
 * surfaces the real failure.
 * @param {any} data
 * @param {string|null} [chatCompletionSource]
 * @returns {boolean}
 */
export function isChatCompletionResponseEmpty(data, chatCompletionSource = null) {
    if (!data || typeof data !== 'object') return true;
    if (data.error) return false;
    if (Array.isArray(data) && data[0]?.error) return false;

    const declaredProtocol = chatCompletionSource ? resolveWireProtocol(chatCompletionSource) : null;
    if (!declaredProtocol) return false;

    try {
        const turn = parseCompatChatCompletionResponse(declaredProtocol, data);
        return isParsedTurnEmpty(turn);
    } catch {
        // Provider errors and protocol mismatches must NOT be retried as
        // transient empty replies.
        return false;
    }
}

/**
 * @typedef {object} PostChatCompletionResult
 * @property {Response} response The raw fetch Response, body unconsumed. The
 *   caller must read it through `response.json()` so instance-level wrappers
 *   installed by third-party scripts (non-streaming tool-call consumption
 *   hooks, etc.) transform the payload. The empty-response peek inside
 *   the fetcher parses a clone and must never feed the caller.
 * @property {string} requestId Correlation ID sent in the request payload and
 *   header so WS metadata lookup survives header-stripping fetch wrappers.
 */

/**
 * @param {object} requestBody
 * @param {AbortSignal?} signal
 * @param {{quietErrors?: boolean, apiPresetName?: string, transientSessionId?: string, requestSource?: string, onPreparedRequest?: (record: { requestApi: string, payload: object }) => void}} [options]
 * @returns {Promise<PostChatCompletionResult>}
 */
async function postChatCompletionGenerateRequest(requestBody, signal, {
    quietErrors = false,
    apiPresetName = '',
    allowActiveProfileFallback = true,
    transientSessionId = undefined,
    requestSource = undefined,
    onPreparedRequest = null,
} = {}) {
    const sessionHeaders = transientSessionHeaders(transientSessionId);
    const sourceHeaders = requestSourceHeaders(requestSource);
    const suppressToasts = quietErrors || Boolean(transientSessionId);
    const isStreamRequest = Boolean(requestBody?.stream);
    const profileLookupOptions = { mode: 'cc', allowActiveFallback: allowActiveProfileFallback };
    // Only peek body for empty-response detection when retries are enabled
    // and this is a non-stream request. Streaming responses have their own
    // consumer and must not have their body pre-read.
    const shouldDetectEmpty = !isStreamRequest && getMaxRequestRetries(apiPresetName, profileLookupOptions) > 0;

    // Temporary isolated requests must not inherit configured inactivity timeouts.
    const requestTimeoutMs = transientSessionId ? 0 : getRequestTimeoutMs(apiPresetName, profileLookupOptions);
    const requestBodyWithTimeout = requestTimeoutMs > 0
        ? {
            ...requestBody,
            luker_generation: {
                ...(requestBody?.luker_generation || {}),
                request_timeout_ms: requestTimeoutMs,
            },
        }
        : requestBody;

    const networkProxy = requestBody.responses_auth === 'chatgpt' ? null : getNetworkProxy(apiPresetName, profileLookupOptions);
    const requestBodyWithProxy = networkProxy
        ? { ...requestBodyWithTimeout, network_proxy: networkProxy }
        : requestBodyWithTimeout;

    let activeRequestId = '';
    const executeRequest = async () => {
        const preparedPayload = requestBodyWithProxy;
        if (typeof onPreparedRequest === 'function') {
            onPreparedRequest({ requestApi: 'openai', payload: JSON.parse(JSON.stringify(preparedPayload)) });
        }
        const existingJobId = String(preparedPayload?.luker_generation?.job_id || '').trim();
        const correlationRequestId = existingJobId || uuidv4();
        activeRequestId = correlationRequestId;
        const outboundPayload = existingJobId
            ? preparedPayload
            : {
                ...preparedPayload,
                luker_generation: {
                    ...(preparedPayload?.luker_generation || {}),
                    job_id: correlationRequestId,
                },
            };
        if (outboundPayload.custom_url || outboundPayload.base_url || outboundPayload.azure_base_url || outboundPayload.responses_url) {
            await flushPendingSettingsSave?.();
        }
        const r = await fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify(outboundPayload),
            headers: {
                ...getRequestHeaders(),
                ...sessionHeaders,
                ...sourceHeaders,
                'x-luker-request-id': correlationRequestId,
            },
            signal,
        });
        bindLukerResponseMeta(r, correlationRequestId);
        if (!shouldDetectEmpty || !r.ok) return r;

        // Clone and await body completion FIRST so the WS `meta` frame (emitted
        // right before terminal `end`) has been received before inspecting
        // `plain_text_function_call` status. The caller still consumes `r`.
        let parsed;
        try {
            parsed = await r.clone().json();
        } catch {
            // Body not JSON (unlikely for chat-completions) — let caller handle.
            return r;
        }

        // When backend plain-text orchestration ran on this request, respect
        // its authoritative out-of-band WS meta instead of inspecting Attempt 1's
        // raw HTTP body (which may have been repaired by a backend retry or
        // explicitly rejected with a parse/abort/network error).
        const ptMeta = getLukerResponseMeta(r, correlationRequestId)?.plain_text_function_call;
        if (ptMeta?.enabled) {
            if (ptMeta.status === 'parsed'
                || ptMeta.status === 'parse_failed'
                || ptMeta.status === 'aborted'
                || ptMeta.status === 'network_error') {
                return r;
            }
            if (ptMeta.status === 'none' && ptMeta.replacedTurn && String(ptMeta.displayText || '').length > 0) {
                return r;
            }
        }

        if (isChatCompletionResponseEmpty(parsed, requestBody?.chat_completion_source)) {
            const err = new Error('Empty response body (no content and no tool_calls)');
            // No `err.status` and no `err.skipRetry` → withRetry treats this
            // as a retriable network-class error.
            throw err;
        }
        return r;
    };

    const response = allowActiveProfileFallback
        ? await withProfileRetry(executeRequest, {
            profileName: apiPresetName,
            signal,
            label: 'chat-completion',
            onAttempt: (attempt, _err, _delay, maxRetries) => {
                if (suppressToasts) return;
                toastr.info(
                    t`Retrying request… (${attempt}/${maxRetries})`,
                    t`Request failed`,
                    { timeOut: 3000 },
                );
            },
        })
        : await executeRequest();

    if (!response.ok) {
        const responseBody = await response.text();
        console.error(`[openai] ${response.status} from ${response.url}`, {
            status: response.status,
            statusText: response.statusText,
            url: response.url,
            responseHeaders: Object.fromEntries(response.headers.entries()),
            body: responseBody.substring(0, 500),
        });
        tryParseStreamingError(response, responseBody, { quiet: suppressToasts });
        const message = `Got response status ${response.status} from ${response.url}: ${responseBody.substring(0, 200)}`;
        const err = /** @type {any} */ (new Error(message));
        err.status = response.status;
        throw err;
    }

    return { response, requestId: activeRequestId };
}

/**
 * Send a chat completion request to backend
 * @param {string} type Request type (impersonate, quiet, continue, etc)
 * @param {ChatCompletionMessage[]} messages Array of chat completion messages
 * @param {AbortSignal?} signal Abort signal for request cancellation
 * @param {import('../script.js').AdditionalRequestOptions} options Additional request options
 * @returns {Promise<unknown>}
 * @throws {Error}
 */
async function sendOpenAIRequest(type, messages, signal, {
    jsonSchema = null,
    tools = null,
    toolChoice = null,
    replaceTools = false,
    responseLength = null,
    llmPresetName = '',
    llmPresetOverride = null,
    apiPresetName = '',
    apiSettingsOverride = null,
    requestScope = 'chat',
    functionCallMode = 'auto',
    functionCallOptions = null,
    allowStreamingForQuiet = false,
    transientSessionId = undefined,
    requestSource = undefined,
    onPreparedRequest = null,
    promptNames = null,
} = {}) {
    transientSessionHeaders(transientSessionId);
    requestSourceHeaders(requestSource);
    // Provide default abort signal
    if (!signal) {
        signal = new AbortController().signal;
    }

    const shouldUpdateMainChatLastUsage = requestScope !== 'extension_internal'
        && !transientSessionId
        && type !== 'quiet';

    if (shouldUpdateMainChatLastUsage) {
        setLastUsage(null);
    }

    const hasIsolatedApiOverride = Boolean(
        apiSettingsOverride && typeof apiSettingsOverride === 'object' && Object.keys(apiSettingsOverride).length > 0,
    );
    const allowActiveProfileFallback = !(hasIsolatedApiOverride && !String(apiPresetName || '').trim());

    // RPM throttle gate. When apiPresetName is provided, look up only a
    // compatible cc profile by exact name without falling back to the active
    // main-chat profile. When an isolated apiSettingsOverride is passed without
    // apiPresetName, skip the main-chat profile entirely.
    const throttleProfile = resolveProfile(apiPresetName, {
        mode: 'cc',
        allowActiveFallback: allowActiveProfileFallback,
    });
    if (throttleProfile) {
        const activeRpm = Number(throttleProfile['rpm-limit']) || 0;
        if (activeRpm > 0) {
            await acquireRequestSlot(throttleProfile.id, activeRpm, {
                signal,
                label: throttleProfile.name || throttleProfile.id,
            });
        }
    }

    const normalizedPreset = normalizeGenerationPresetOverrideOptions({ llmPresetName, llmPresetOverride });
    const requestedLlmPresetName = normalizedPreset.llmPresetOverride
        ? ''
        : await ensureOpenAIPresetReady(normalizedPreset.llmPresetName, { signal });

    const requestSettings = getSettingsForRequest({
        llmPresetName: requestedLlmPresetName,
        llmPresetOverride: normalizedPreset.llmPresetOverride,
        apiPresetName,
        apiSettingsOverride,
    });
    const resolvedFunctionCallMode = resolveFunctionCallMode({
        requestedMode: functionCallMode,
        plainTextEnabled: Boolean(requestSettings?.function_calling_plain_text),
    });
    const usePromptXmlFunctionCalls = resolvedFunctionCallMode === 'prompt_xml';
    const modeOptions = functionCallOptions && typeof functionCallOptions === 'object' ? functionCallOptions : {};

    const shouldRunChatCompletionHooks = requestScope !== 'extension_internal';
    if (shouldRunChatCompletionHooks) {
        snapshotMessagesForHookReconciliation(messages);
    }

    const model = getChatCompletionModel(requestSettings);
    if (isChatGPTPlanSettings(requestSettings) && !model) {
        throw new Error(t`Sign in to ChatGPT and select an available model first.`);
    }
    const { generate_data, stream, canMultiSwipe, customProviderId } = await createGenerationParameters(requestSettings, model, type, messages, {
        jsonSchema,
        tools,
        toolChoice,
        replaceTools,
        responseLength,
        allowStreamingForQuiet,
        promptNames,
        plainTextFunctionCalling: usePromptXmlFunctionCalls,
        requestScope,
    });
    const stickyRequestImages = Boolean(generate_data.request_images);
    const stickyWebSearch = Boolean(generate_data.enable_web_search);
    if (shouldRunChatCompletionHooks) {
        // The second argument tells a provider extension whose request this is. The selected provider may have changed since.
        await eventSource.emit(event_types.CHAT_COMPLETION_SETTINGS_READY, generate_data, { customProviderId });
        reconcileHookMutatedMessages(generate_data.messages);
    }

    let requestBody = structuredClone(generate_data);
    // Delegate plain-text function-calling orchestration (trigger generation,
    // prompt injection, tool history normalization, parsing, validation, and
    // configured format-correction retries) entirely to the backend runner via
    // the internal `luker_plain_text_tools` envelope (stripped before upstream).
    const plainTextActive = usePromptXmlFunctionCalls && Array.isArray(requestBody.tools) && requestBody.tools.length > 0;
    // Re-reconcile sticky UI toggles after CHAT_COMPLETION_SETTINGS_READY hooks
    // in case a hook injected native function tools or overrode the model/source.
    reconcileGeminiStickyToggles(requestBody, {
        plainTextTools: plainTextActive,
        reconcileRequestImages: stickyRequestImages,
        reconcileWebSearch: stickyWebSearch,
    });
    const replyPreview = resolveStreamingToolReplyTarget({
        requestBody,
        requestSettings,
        registeredTools: ToolManager.getStreamingPreviewTargets(),
        shouldRunChatCompletionHooks,
        stream,
    });
    if (replyPreview) {
        requestBody.luker_streaming_tool_reply = {
            name: replyPreview.name,
            argument: replyPreview.argument,
        };
    } else {
        delete requestBody.luker_streaming_tool_reply;
    }
    if (plainTextActive) {
        const protocolStyle = modeOptions.protocolStyle === TOOL_PROTOCOL_STYLE.TABLE
            ? TOOL_PROTOCOL_STYLE.TABLE
            : TOOL_PROTOCOL_STYLE.JSON_SCHEMA;
        const requiredFunctionName = String(
            modeOptions.requiredFunctionName
            || requestBody.tool_choice?.function?.name
            || requestBody.tool_choice?.name
            || '',
        ).trim();
        const explicitTrigger = typeof modeOptions.triggerSignal === 'string'
            ? modeOptions.triggerSignal.trim()
            : '';
        requestBody.luker_plain_text_tools = {
            mode: resolvedFunctionCallMode,
            tools: structuredClone(requestBody.tools),
            toolChoice: requestBody.tool_choice !== undefined ? structuredClone(requestBody.tool_choice) : 'auto',
            protocolStyle,
            requiredFunctionName,
            ...(explicitTrigger ? { triggerSignal: explicitTrigger } : {}),
            retry: getPlainTextFunctionCallRetryConfig(requestSettings),
        };
        delete requestBody.tools;
        delete requestBody.tool_choice;
    }
    const hasExplicitConnectionOverride = Boolean(String(apiPresetName || '').trim())
        || (apiSettingsOverride && typeof apiSettingsOverride === 'object' && Object.keys(apiSettingsOverride).length > 0);
    const effectiveChatSource = String(requestBody?.chat_completion_source || requestSettings?.chat_completion_source || '').trim();
    const isReverseProxyRequest = Boolean(String(requestBody?.reverse_proxy || '').trim());
    const requestSecretId = extractConnectionSecretId(apiSettingsOverride)
        || extractConnectionSecretId(requestSettings)
        || (!hasExplicitConnectionOverride && !isReverseProxyRequest
            ? resolveActiveConnectionProfileSecretId({
                connectionManager: extension_settings?.connectionManager,
                chatCompletionSource: effectiveChatSource,
                resolveSourceFromAlias: resolveChatSourceFromApiAlias,
            })
            : '');
    if (requestSecretId && !isReverseProxyRequest) {
        requestBody.secret_id = requestSecretId;
    } else if (!isReverseProxyRequest && (
        apiSettingsOverride?.strict_secret_id === true
        || requestSettings?.strict_secret_id === true
        || (!hasExplicitConnectionOverride && isActiveConnectionProfileKeylessCustom({
            connectionManager: extension_settings?.connectionManager,
            chatCompletionSource: effectiveChatSource,
            resolveSourceFromAlias: resolveChatSourceFromApiAlias,
        }))
    )) {
        requestBody.strict_secret_id = true;
    }
    if (isChatGPTPlanSettings(requestSettings)) {
        if (requestBody.chat_completion_source !== chat_completion_sources.OPENAI_RESPONSES) {
            throw new Error(t`The ChatGPT request was redirected to another provider. Sending stopped.`);
        }
        applyChatGPTPlanRequestIsolation(requestBody);
    }
    const shouldTrackLukerGenerationState = !transientSessionId
        && requestScope !== 'extension_internal'
        && !hasExplicitConnectionOverride
        && !normalizedPreset.hasOverride
        && main_api === 'openai'
        && shouldUseLukerServerPersistence(type, requestSettings.chat_completion_source);
    let trackedGenerationToken = 0;
    let trackedGenerationId = '';
    if (shouldTrackLukerGenerationState) {
        trackedGenerationToken = openAiLukerMetaTracker.beginGeneration();
        const persistTarget = buildLukerPersistTarget();
        if (persistTarget) {
            const generationId = uuidv4();
            trackedGenerationId = generationId;
            requestBody = {
                ...requestBody,
                luker_generation: {
                    job_id: generationId,
                    persist_target: persistTarget,
                },
            };
            openAiLukerMetaTracker.setGenerationId(generationId);
            logOpenAILukerPersistenceDebug('request_init', {
                type,
                generation_id: generationId,
                persist_target: summarizeLukerPersistTargetForDebug(persistTarget),
            });
        }
    }
    const { response, requestId: responseRequestId } = await postChatCompletionGenerateRequest(requestBody, signal, {
        apiPresetName,
        allowActiveProfileFallback,
        transientSessionId,
        requestSource,
        onPreparedRequest,
    });
    const { cleanup: cleanupGenerationMeta } = openAiLukerMetaTracker.attachResponse({
        response,
        expectedEpoch: trackedGenerationToken,
        expectedGenerationId: trackedGenerationId,
        signal,
        shouldTrack: shouldTrackLukerGenerationState,
        isApiActive: () => main_api === 'openai',
        metaEventName: stream ? 'stream_meta' : 'response_meta',
    });

    const effectiveChatCompletionSource = requestBody?.chat_completion_source || requestSettings.chat_completion_source;
    const responseContentType = String(response.headers?.get?.('content-type') || '').toLowerCase();

    if (stream && responseContentType.includes('application/json')) {
        // Server or custom_include_body downgraded a streaming request to a
        // non-streaming JSON body (e.g., providers without streaming tool support),
        // or returned an HTTP 200 JSON error payload. Parse it cleanly instead of
        // feeding JSON into EventSourceStream.
        const showThoughts = Boolean(requestSettings.show_thoughts ?? oai_settings.show_thoughts);
        return async function* streamJsonFallback() {
            try {
                let data = await response.json();
                checkQuotaError(data);
                checkModerationError(data);
                if (data?.error) {
                    const message = getChatCompletionErrorMessage(data, response);
                    toastr.error(message, t`API returned an error`);
                    throw new Error(message);
                }
                const declaredProtocol = resolveWireProtocol(effectiveChatCompletionSource);
                let turn = null;
                if (declaredProtocol) {
                    const alreadyNormalized = declaredProtocol !== 'openai-chat' && Array.isArray(data?.choices) && data.choices.length > 0;
                    try {
                        turn = parseCompatChatCompletionResponse(declaredProtocol, data);
                        data = alreadyNormalized ? data : parsedTurnToChatCompletion(turn, data);
                    } catch (err) {
                        if (err instanceof ProtocolParseError) {
                            toastr.error(err.message, t`API returned an error`);
                        }
                        throw err;
                    }
                }
                if (plainTextActive) {
                    const ptMeta = getLukerResponseMeta(response, responseRequestId)?.plain_text_function_call || null;
                    try {
                        data = applyBackendPlainTextResultToNonStreamData(data, ptMeta);
                        if (ptMeta?.enabled && (ptMeta.status === 'parsed' || (ptMeta.replacedTurn && typeof ptMeta.replacedTurn === 'object'))) {
                            // Attempt-1 parsed turn is now superseded by authoritative
                            // post-PTFC / retry fields in `data`; do not let fallbacks
                            // below resurrect deleted Attempt-1 metadata.
                            turn = null;
                        }
                    } catch (err) {
                        if (err?.name !== 'AbortError') {
                            toastr.error(err?.message || String(err), t`API returned an error`);
                        }
                        throw err;
                    }
                }
                const choice = data?.choices?.[0];
                const msg = choice?.message || {};
                const images = Array.isArray(msg.images)
                    ? msg.images.map(img => (typeof img === 'string' ? img : img?.image_url?.url)).filter(isDataURL)
                    : (Array.isArray(turn?.images) ? turn.images.filter(isDataURL) : []);
                const swipes = Array.isArray(data?.choices)
                    ? data.choices.slice(1).map(c => String(c?.message?.content ?? c?.text ?? ''))
                    : [];
                const toolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 ? [msg.tool_calls] : [];
                const state = {
                    reasoning: showThoughts ? String(msg.reasoning_content ?? msg.reasoning ?? turn?.reasoning ?? '') : '',
                    images,
                    signature: String(msg.signature ?? turn?.signature ?? ''),
                    reasoningBlocks: Array.isArray(msg.reasoning_blocks) ? msg.reasoning_blocks : (Array.isArray(turn?.reasoningBlocks) ? turn.reasoningBlocks : []),
                    reasoningDetails: Array.isArray(msg.reasoning_details) ? msg.reasoning_details : (Array.isArray(turn?.reasoningDetails) ? turn.reasoningDetails : []),
                    toolSignatures: {},
                    nativeParts: Array.isArray(msg.native_parts) ? msg.native_parts : (Array.isArray(turn?.nativeParts) ? turn.nativeParts : []),
                    nativeContentBlocks: Array.isArray(msg.native_content_blocks) ? msg.native_content_blocks : (Array.isArray(turn?.nativeContentBlocks) ? turn.nativeContentBlocks : []),
                    responsesOutputItems: Array.isArray(msg.responses_output_items) ? msg.responses_output_items : (Array.isArray(turn?.responsesOutputItems) ? turn.responsesOutputItems : null),
                    citations: Array.isArray(msg.citations) ? msg.citations : (Array.isArray(turn?.citations) ? turn.citations : []),
                    refusal: String(msg.refusal ?? turn?.refusal ?? ''),
                    usage: data?.usage ?? turn?.usage ?? null,
                    finishReason: choice?.finish_reason ?? turn?.finishReason ?? null,
                    nativeFinishReason: choice?.native_finish_reason ?? turn?.nativeFinishReason ?? null,
                    stopSequence: choice?.stop_sequence ?? turn?.stopSequence ?? null,
                    stopDetails: choice?.stop_details ?? turn?.stopDetails ?? null,
                };
                if (shouldUpdateMainChatLastUsage) {
                    setLastUsage(state.usage);
                }
                yield {
                    text: String(msg.content ?? turn?.text ?? ''),
                    swipes,
                    logprobs: parseChatCompletionLogprobs(data),
                    toolCalls,
                    state,
                };
            } finally {
                cleanupGenerationMeta();
            }
        };
    }

    if (stream) {
        let eventStream;
        let reader;
        let streamParser;
        try {
            eventStream = getEventSourceStream();
            response.body.pipeThrough(eventStream);
            reader = eventStream.readable.getReader();
            streamParser = createProtocolStreamParser(effectiveChatCompletionSource);
        } catch (error) {
            cleanupGenerationMeta();
            throw error;
        }
        const showThoughts = Boolean(requestSettings.show_thoughts ?? oai_settings.show_thoughts);
        return async function* streamData() {
            let text = '';
            const swipes = [];
            const toolCalls = [];
            let previewSuperseded = false;
            const state = {
                reasoning: '',
                images: [],
                signature: '',
                reasoningBlocks: [],
                reasoningDetails: [],
                toolSignatures: {},
                nativeParts: [],
                nativeContentBlocks: [],
                responsesOutputItems: null,
                citations: [],
                refusal: '',
                usage: null,
                finishReason: null,
                nativeFinishReason: null,
                stopSequence: null,
                stopDetails: null,
            };
            const syncToolSignaturesFromTurn = (turn) => {
                if (!turn || typeof turn !== 'object') return false;
                let changed = false;
                if (Array.isArray(turn.reasoningDetails)) {
                    for (const detail of turn.reasoningDetails) {
                        if (detail?.type === 'reasoning.encrypted'
                            && typeof detail.data === 'string' && detail.data
                            && typeof detail.id === 'string' && /^(tool_|call_)/.test(detail.id)
                            && state.toolSignatures[detail.id] !== detail.data) {
                            state.toolSignatures[detail.id] = detail.data;
                            changed = true;
                        }
                    }
                }
                if (Array.isArray(turn.toolCalls)) {
                    for (const tc of turn.toolCalls) {
                        if (typeof tc?.id === 'string' && tc.id
                            && typeof tc?.signature === 'string' && tc.signature
                            && state.toolSignatures[tc.id] !== tc.signature) {
                            state.toolSignatures[tc.id] = tc.signature;
                            changed = true;
                        }
                    }
                }
                return changed;
            };
            const applyReplacedTurnIntoState = (rt) => {
                state.reasoning = (showThoughts && typeof rt.reasoning === 'string') ? rt.reasoning : '';
                state.images = Array.isArray(rt.images) ? rt.images.filter(isDataURL) : [];
                state.signature = rt.signature || '';
                state.reasoningBlocks = Array.isArray(rt.reasoningBlocks) ? rt.reasoningBlocks : [];
                state.reasoningDetails = Array.isArray(rt.reasoningDetails) ? rt.reasoningDetails : [];
                state.toolSignatures = {};
                syncToolSignaturesFromTurn(rt);
                state.nativeParts = Array.isArray(rt.nativeParts) ? rt.nativeParts : [];
                state.nativeContentBlocks = Array.isArray(rt.nativeContentBlocks) ? rt.nativeContentBlocks : [];
                state.responsesOutputItems = Array.isArray(rt.responsesOutputItems) && rt.responsesOutputItems.length > 0
                    ? rt.responsesOutputItems
                    : null;
                state.citations = Array.isArray(rt.citations) ? rt.citations : [];
                state.refusal = rt.refusal || '';
                state.usage = rt.usage || null;
                state.finishReason = rt.finishReason || null;
                state.nativeFinishReason = rt.nativeFinishReason || null;
                state.stopSequence = rt.stopSequence || null;
                state.stopDetails = rt.stopDetails || null;
                swipes.length = 0;
                toolCalls.length = 0;
                if (Array.isArray(rt.toolCalls) && rt.toolCalls.length > 0) {
                    toolCalls[0] = rt.toolCalls;
                }
            };
            // Display-only masking using the backend-owned trigger signal
            // delivered out-of-band on WS `meta` so raw call markup never
            // flashes into the chat bubble while streaming. Parsing, validation,
            // and retries run exclusively on the backend.
            let streamDisplayMask = null;
            let latestPlainTextMeta = getLukerResponseMeta(response, responseRequestId)?.plain_text_function_call || null;
            const ensureDisplayMask = (ptMeta) => {
                if (ptMeta && typeof ptMeta === 'object') {
                    latestPlainTextMeta = ptMeta;
                    if (!streamDisplayMask && typeof ptMeta.triggerSignal === 'string' && ptMeta.triggerSignal) {
                        streamDisplayMask = new PlainTextFunctionCallStreamDetector({
                            triggerSignal: ptMeta.triggerSignal,
                        });
                    }
                }
            };
            ensureDisplayMask(latestPlainTextMeta);
            const unsubscribePlainTextMeta = plainTextActive
                ? onLukerResponseMeta(response, (meta) => {
                    if (meta?.plain_text_function_call) {
                        ensureDisplayMask(meta.plain_text_function_call);
                    }
                }, responseRequestId)
                : () => {};

            let plainTextToolCallFinalized = false;
            const finalizePlainTextToolCalls = () => {
                if (!plainTextActive || plainTextToolCallFinalized) {
                    return false;
                }
                plainTextToolCallFinalized = true;
                const ptMeta = getLukerResponseMeta(response, responseRequestId)?.plain_text_function_call || latestPlainTextMeta;
                if (!ptMeta?.enabled || ptMeta.status === 'pending') {
                    throw new Error('Plain-text function call evaluation metadata was missing or incomplete.');
                }
                if (ptMeta.status === 'aborted') {
                    throw new DOMException(ptMeta.error || 'Aborted', 'AbortError');
                }
                if (ptMeta.status === 'parse_failed' || ptMeta.status === 'network_error') {
                    // Never splice broken call syntax into visible assistant text.
                    throw new Error(ptMeta.error || 'Plain-text function call parsing failed.');
                }
                const hasReplacedTurn = Boolean(ptMeta.replacedTurn && typeof ptMeta.replacedTurn === 'object');
                if (ptMeta.status === 'parsed') {
                    if (hasReplacedTurn) {
                        previewSuperseded = true;
                        applyReplacedTurnIntoState(ptMeta.replacedTurn);
                    }
                    state.nativeParts = [];
                    state.nativeContentBlocks = [];
                    state.responsesOutputItems = null;
                    text = ptMeta.displayText ?? '';
                    toolCalls[0] = Array.isArray(ptMeta.toolCalls) ? ptMeta.toolCalls : [];
                    state.finishReason = 'tool_calls';
                    return true;
                }
                // Normal prose (`status === 'none'`): if a backend retry replaced
                // Attempt 1 with prose, apply the retry turn completely without
                // flushing Attempt 1's display mask buffer.
                if (hasReplacedTurn) {
                    previewSuperseded = true;
                    applyReplacedTurnIntoState(ptMeta.replacedTurn);
                    text = ptMeta.displayText ?? '';
                    toolCalls.length = 0;
                    return true;
                }
                let changed = false;
                if (streamDisplayMask) {
                    const tail = streamDisplayMask.finalize();
                    if (tail.displayDelta) {
                        text += tail.displayDelta;
                        changed = true;
                    }
                }
                if (typeof ptMeta.displayText === 'string' && ptMeta.displayText !== text) {
                    text = ptMeta.displayText;
                    changed = true;
                }
                return changed;
            };
            const syncTurnIntoState = (turn) => syncParsedTurnIntoStreamState(state, toolCalls, turn);
            const getToolCallPreview = () => {
                if (!replyPreview || previewSuperseded) {
                    return undefined;
                }
                if (plainTextActive) {
                    return streamDisplayMask?.getToolCallPreview?.(replyPreview.name, replyPreview.argument) || '';
                }
                return streamParser.getToolCallPreview?.(replyPreview.name, replyPreview.argument) || '';
            };
            let sawDirectText = false;
            let sawAnyFrame = false;
            let finishedNormally = false;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                        if (!signal?.aborted) {
                            const invalidSse = eventStream.getInvalidDiagnostic?.();
                            if (!sawAnyFrame && invalidSse) {
                                const sseErr = new ProtocolParseError({
                                    protocol: streamParser.protocol,
                                    stage: 'sse',
                                    location: 'stream',
                                    message: 'Expected text/event-stream SSE frames, received non-SSE response body.',
                                    rawDiagnostic: invalidSse,
                                });
                                toastr.error(sseErr.message, t`API returned an error`);
                                throw sseErr;
                            }
                            let finalTurn;
                            try {
                                finalTurn = streamParser.finish();
                            } catch (err) {
                                if (err instanceof ProtocolParseError && err.stage === 'eof') {
                                    const snap = streamParser.getSnapshot();
                                    if (!isParsedTurnEmpty(snap) || text.length > 0) {
                                        console.warn('[openai] Stream closed without terminal marker; preserving received content:', err.message);
                                        finalTurn = snap;
                                    } else {
                                        toastr.error(err.message, t`API returned an error`);
                                        throw err;
                                    }
                                } else {
                                    if (err?.name !== 'AbortError') {
                                        toastr.error(err?.message || String(err), t`API returned an error`);
                                    }
                                    throw err;
                                }
                            }
                            const stateUpdated = syncTurnIntoState(finalTurn);
                            let ptUpdated = false;
                            try {
                                ptUpdated = finalizePlainTextToolCalls();
                            } catch (err) {
                                if (err?.name !== 'AbortError') {
                                    toastr.error(err?.message || String(err), t`API returned an error`);
                                }
                                throw err;
                            }
                            if (stateUpdated || ptUpdated) {
                                yield { text, toolCallPreview: getToolCallPreview(), swipes: swipes, logprobs: null, toolCalls: toolCalls, state: state };
                            }
                        } else {
                            syncTurnIntoState(streamParser.getSnapshot());
                        }
                        if (shouldUpdateMainChatLastUsage) {
                            setLastUsage(state.usage);
                        }
                        finishedNormally = true;
                        return;
                    }
                    sawAnyFrame = true;
                    const rawData = value.data;
                    if (rawData === '[DONE]') {
                        streamParser.feedFrame('[DONE]');
                        continue;
                    }

                    let frameDelta;
                    try {
                        frameDelta = streamParser.feedFrame(rawData, getSseEventName(value));
                    } catch (err) {
                        if (err instanceof ProtocolParseError && err.stage === 'provider_error') {
                            tryParseStreamingError(response, rawData);
                            toastr.error(err.message, t`API returned an error`);
                        } else if (err instanceof ProtocolParseError) {
                            toastr.error(err.message, t`API returned an error`);
                        }
                        throw err;
                    }

                    if (showThoughts && frameDelta.reasoningDelta) {
                        state.reasoning += frameDelta.reasoningDelta;
                    }
                    if (Array.isArray(frameDelta.imagesDelta) && frameDelta.imagesDelta.length > 0) {
                        state.images.push(...frameDelta.imagesDelta.filter(isDataURL));
                    }
                    if (canMultiSwipe && frameDelta.choiceTextDeltas) {
                        for (const [choiceIndexKey, deltaStr] of Object.entries(frameDelta.choiceTextDeltas)) {
                            const swipeIndex = Number(choiceIndexKey) - 1;
                            if (swipeIndex >= 0 && deltaStr) {
                                swipes[swipeIndex] = (swipes[swipeIndex] || '') + deltaStr;
                            }
                        }
                    }
                    if (frameDelta.textDelta) {
                        sawDirectText = true;
                        if (streamDisplayMask) {
                            const processed = streamDisplayMask.processTextDelta(frameDelta.textDelta);
                            text += processed.displayDelta;
                        } else {
                            text += frameDelta.textDelta;
                        }
                    } else if (!sawDirectText && frameDelta.refusalDelta) {
                        if (streamDisplayMask) {
                            const processed = streamDisplayMask.processTextDelta(frameDelta.refusalDelta);
                            text += processed.displayDelta;
                        } else {
                            text += frameDelta.refusalDelta;
                        }
                    }
                    if (frameDelta.usageDelta) {
                        state.usage = frameDelta.usageDelta;
                    }
                    if (frameDelta.hasMetadataUpdate) {
                        syncTurnIntoState(streamParser.getSnapshot());
                    }

                    yield {
                        text,
                        toolCallPreview: getToolCallPreview(),
                        swipes: swipes,
                        logprobs: frameDelta.logprobsPayload ? parseChatCompletionLogprobs(frameDelta.logprobsPayload) : null,
                        toolCalls: toolCalls,
                        state: state,
                    };
                }
            } finally {
                cleanupGenerationMeta();
                unsubscribePlainTextMeta();
                if (!finishedNormally) {
                    try { await reader.cancel(); } catch { /* ignore cancel failure */ }
                }
                try { reader.releaseLock(); } catch { /* already released */ }
            }
        };
    } else {
        try {
            // Read through the response instance's own json(): third-party hooks
            // (non-streaming tool-call consumption, etc.) patch it to observe or
            // transform the native upstream payload before Luker parses it. The
            // retry empty-body peek must not short-circuit this — its clone-based
            // parse bypasses those instance patches.
            let data = await response.json();

            checkQuotaError(data);
            checkModerationError(data);

            if (data?.error) {
                const message = getChatCompletionErrorMessage(data, response);
                toastr.error(message, t`API returned an error`);
                throw new Error(message);
            }

            const declaredProtocol = resolveWireProtocol(effectiveChatCompletionSource);
            if (declaredProtocol) {
                const alreadyNormalized = declaredProtocol !== 'openai-chat' && Array.isArray(data?.choices) && data.choices.length > 0;
                try {
                    const turn = parseCompatChatCompletionResponse(declaredProtocol, data);
                    if (!alreadyNormalized) {
                        data = parsedTurnToChatCompletion(turn, data);
                    }
                } catch (err) {
                    if (err instanceof ProtocolParseError) {
                        toastr.error(err.message, t`API returned an error`);
                    }
                    throw err;
                }
            }

            if (plainTextActive) {
                const ptMeta = getLukerResponseMeta(response, responseRequestId)?.plain_text_function_call || null;
                try {
                    data = applyBackendPlainTextResultToNonStreamData(data, ptMeta);
                } catch (err) {
                    if (err?.name !== 'AbortError') {
                        toastr.error(err?.message || String(err), t`API returned an error`);
                    }
                    throw err;
                }
            }

            if (shouldUpdateMainChatLastUsage) {
                const logprobs = parseChatCompletionLogprobs(data);
                // Delay is required to allow the active message to be updated to
                // the one we are generating (happens right after sendOpenAIRequest)
                delay(1).then(() => saveLogprobsForActiveMessage(logprobs, null));
            }

            if (shouldUpdateMainChatLastUsage) {
                setLastUsage(data?.usage);
            }
            return data;
        } finally {
            cleanupGenerationMeta();
        }
    }
}

/**
 * Extracts the reply from the response data from a chat completions-like source.
 * Preserved as a public SillyTavern-compatible module export for external consumers.
 * @param {object} data Response data from the chat completions-like source
 * @param {object} [state] Additional state to keep track of
 * @param {object} [options] Additional options
 * @param {string?} [options.chatCompletionSource] Chat completion source
 * @param {boolean?} [options.overrideShowThoughts] Override show thoughts
 * @returns {string} The reply extracted from the response data
 */
export function getStreamingReply(data, state = {}, { chatCompletionSource = null, overrideShowThoughts = null } = {}) {
    return extractStreamingReply(data, state, {
        chatCompletionSource: chatCompletionSource ?? oai_settings.chat_completion_source,
        showThoughts: overrideShowThoughts ?? oai_settings.show_thoughts,
    });
}

/**
 * parseChatCompletionLogprobs converts the response data returned from a chat
 * completions-like source into an array of TokenLogprobs found in the response.
 * @param {Object} data - response data from a chat completions-like source
 * @returns {import('./logprobs.js').TokenLogprobs[] | null} converted logprobs
 */
function parseChatCompletionLogprobs(data) {
    if (!data) {
        return null;
    }

    switch (oai_settings.chat_completion_source) {
        case chat_completion_sources.AIMLAPI:
            return Object.keys(data?.choices?.[0]?.logprobs ?? {}).includes('content')
                ? parseOpenAIChatLogprobs(data.choices[0]?.logprobs)
                : parseOpenAITextLogprobs(data.choices[0]?.logprobs);
        case chat_completion_sources.OPENAI:
        case chat_completion_sources.AZURE_OPENAI:
        case chat_completion_sources.OPENROUTER:
        case chat_completion_sources.DEEPSEEK:
        case chat_completion_sources.XAI:
        case chat_completion_sources.CUSTOM:
        case chat_completion_sources.CHUTES:
            if (!data.choices?.length) {
                return null;
            }
            // OpenAI Text Completion API is treated as a chat completion source
            // by SillyTavern, hence its presence in this function.
            return textCompletionModels.includes(getChatCompletionModel())
                ? parseOpenAITextLogprobs(data.choices[0]?.logprobs)
                : parseOpenAIChatLogprobs(data.choices[0]?.logprobs);
        default:
        // implement other chat completion sources here
    }
    return null;
}

/**
 * parseOpenAIChatLogprobs receives a `logprobs` response from OpenAI's chat
 * completion API and converts into the structure used by the Token Probabilities
 * view.
 * @param {{content: { token: string, logprob: number, top_logprobs: { token: string, logprob: number }[] }[]}} logprobs
 * @returns {import('./logprobs.js').TokenLogprobs[] | null} converted logprobs
 */
function parseOpenAIChatLogprobs(logprobs) {
    const { content } = logprobs ?? {};

    if (!Array.isArray(content)) {
        return null;
    }

    /** @type {(x: { token: string, logprob: number }) => [string, number]} */
    const toTuple = (x) => [x.token, x.logprob];

    return content.map(({ token, logprob, top_logprobs = [] }) => {
        // Add the chosen token to top_logprobs if it's not already there, then
        // convert to a list of [token, logprob] pairs
        const chosenTopToken = top_logprobs.some((top) => token === top.token);
        /** @type {import('./logprobs.js').Candidate[]} */
        const topLogprobs = chosenTopToken
            ? top_logprobs.map(toTuple)
            : [...top_logprobs.map(toTuple), [token, logprob]];
        return { token, topLogprobs };
    });
}

/**
 * parseOpenAITextLogprobs receives a `logprobs` response from OpenAI's text
 * completion API and converts into the structure used by the Token Probabilities
 * view.
 * @param {{tokens: string[], token_logprobs: number[], top_logprobs: { token: string, logprob: number }[][]}} logprobs
 * @returns {import('./logprobs.js').TokenLogprobs[] | null} converted logprobs
 */
function parseOpenAITextLogprobs(logprobs) {
    const { tokens, token_logprobs, top_logprobs } = logprobs ?? {};

    if (!Array.isArray(tokens)) {
        return null;
    }

    return tokens.map((token, i) => {
        // Add the chosen token to top_logprobs if it's not already there, then
        // convert to a list of [token, logprob] pairs
        /** @type {any[]} */
        const topLogprobs = top_logprobs[i] ? Object.entries(top_logprobs[i]) : [];
        const chosenTopToken = topLogprobs.some(([topToken]) => token === topToken);
        if (!chosenTopToken) {
            topLogprobs.push([token, token_logprobs[i]]);
        }
        return { token, topLogprobs };
    });
}

function getLogitBiasCacheKey(settings = oai_settings, model = getChatCompletionModel(settings)) {
    const entries = settings?.bias_presets?.[settings?.bias_preset_selected] ?? [];
    const tokenizerModel = getLogitBiasTokenizerModel(settings, model) || '';
    return `${tokenizerModel}::${settings?.bias_preset_selected ?? ''}::${JSON.stringify(entries)}`;
}

async function calculateLogitBias(settings = oai_settings, model = getChatCompletionModel(settings)) {
    try {
        const tokenizerModel = getLogitBiasTokenizerModel(settings, model);
        if (!tokenizerModel) {
            return {};
        }

        const reply = await fetch(`/api/backends/chat-completions/bias?model=${encodeURIComponent(tokenizerModel)}`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(settings.bias_presets[settings.bias_preset_selected]),
        });
        if (!reply.ok) {
            console.warn('Failed to calculate logit bias:', reply.status, reply.statusText);
            return {};
        }
        return await reply.json();
    } catch (err) {
        console.error(err);
        return {};
    }
}

/**
 * Gets the tokenizer model used to encode Chat Completion logit bias entries.
 * @param {object} [settings=oai_settings]
 * @param {string} [model]
 * @returns {string|null} Tokenizer model, or null when encoding is unavailable.
 */
function getLogitBiasTokenizerModel(settings = oai_settings, model = undefined) {
    const tokenizerType = getEncodingTokenizerType();
    if ([tokenizers.NONE, tokenizers.API_CURRENT].includes(tokenizerType)) {
        return null;
    }

    const tokenizerModel = settings === oai_settings && model === undefined
        ? getTokenizerModel({ tokenizerType })
        : (String(model || getChatCompletionModel(settings) || '').trim() || getTokenizerModel({ tokenizerType }));
    return tokenizerModel === 'claude' ? null : tokenizerModel;
}

class TokenHandler {
    /**
     * @param {(messages: object[] | object, full?: boolean) => Promise<number>} countTokenAsyncFn Function to count tokens
     * @param {(messages: object[] | object, full?: boolean) => Promise<number[]>} [countTokenItemsAsyncFn] Function to count tokens per item
     */
    constructor(countTokenAsyncFn, countTokenItemsAsyncFn = async (messages, full) => {
        const normalizedMessages = Array.isArray(messages) ? messages : [messages];
        return Promise.all(normalizedMessages.map(message => countTokenAsyncFn(message, full)));
    }) {
        this.countTokenAsyncFn = countTokenAsyncFn;
        this.countTokenItemsAsyncFn = countTokenItemsAsyncFn;
        this.counts = {
            'start_chat': 0,
            'prompt': 0,
            'bias': 0,
            'nudge': 0,
            'jailbreak': 0,
            'impersonate': 0,
            'examples': 0,
            'conversation': 0,
        };
    }

    getCounts() {
        return this.counts;
    }

    resetCounts() {
        Object.keys(this.counts).forEach((key) => this.counts[key] = 0);
    }

    setCounts(counts) {
        this.counts = counts;
    }

    uncount(value, type) {
        this.counts[type] -= value;
    }

    /**
     * Count tokens for a message or messages.
     * @param {object|any[]} messages Messages to count tokens for
     * @param {boolean} [full] Count full tokens
     * @param {string} [type] Identifier for the token count
     * @returns {Promise<number>} The token count
     */
    async countAsync(messages, full, type) {
        const token_count = await this.countTokenAsyncFn(messages, full);
        if (type && Object.hasOwn(this.counts, type)) {
            this.counts[type] += token_count;
        }

        return token_count;
    }

    /**
     * Count tokens for many items and return the individual counts.
     * @param {object[]|object} messages Messages to count tokens for
     * @param {boolean} [full] Count full tokens
     * @param {string} [type] Identifier for the token count
     * @returns {Promise<number[]>} The token counts
     */
    async countManyAsync(messages, full, type) {
        const token_counts = await this.countTokenItemsAsyncFn(messages, full);

        if (type && Object.hasOwn(this.counts, type)) {
            this.counts[type] += token_counts.reduce((total, count) => total + count, 0);
        }

        return token_counts;
    }

    getTokensForIdentifier(identifier) {
        return this.counts[identifier] ?? 0;
    }

    getTotal() {
        return Object.values(this.counts).reduce((a, b) => a + (isNaN(b) ? 0 : b), 0);
    }

    log() {
        console.table({ ...this.counts, 'total': this.getTotal() });
    }
}


const tokenHandler = new TokenHandler(countTokensOpenAIAsync, countTokensOpenAIItemsAsync);

// Thrown by ChatCompletion when a requested prompt couldn't be found.
class IdentifierNotFoundError extends Error {
    constructor(identifier) {
        super(`Identifier ${identifier} not found.`);
        this.name = 'IdentifierNotFoundError';
    }
}

// Thrown by ChatCompletion when the token budget is unexpectedly exceeded
class TokenBudgetExceededError extends Error {
    constructor(identifier = '') {
        super(`Token budged exceeded. Message: ${identifier}`);
        this.name = 'TokenBudgetExceeded';
    }
}

// Thrown when a character name is invalid
class InvalidCharacterNameError extends Error {
    constructor(identifier = '') {
        super(`Invalid character name. Message: ${identifier}`);
        this.name = 'InvalidCharacterName';
    }
}

/**
 * Used for creating, managing, and interacting with a specific message object.
 */
class Message {
    static tokensPerImage = 85;

    /** @type {number} */
    tokens;
    /** @type {string} */
    identifier;
    /** @type {string} */
    role;
    /** @type {string|any[]} */
    content;
    /** @type {string} */
    name;
    /** @type {object} */
    tool_call = null;
    /** @type {string?} */
    signature = null;
    /** @type {string?} */
    reasoning = null;
    /** @type {object[]?} */
    reasoning_blocks = null;
    /** @type {object[]?} */
    reasoning_details = null;
    /** @type {object[]?} */
    native_parts = null;
    /** @type {object[]?} */
    native_content_blocks = null;
    /** @type {object[]?} */
    responses_output_items = null;

    /**
     * @constructor
     * @param {string} role - The role of the entity creating the message.
     * @param {string} content - The actual content of the message.
     * @param {string} identifier - A unique identifier for the message.
     * @private Don't use this constructor directly. Use createAsync instead.
     */
    constructor(role, content, identifier) {
        this.identifier = identifier;
        this.role = role;
        this.content = content;

        if (!this.role) {
            console.log(`Message role not set, defaulting to 'system' for identifier '${this.identifier}'`);
            this.role = 'system';
        }

        this.tokens = 0;
    }

    /**
     * Create a new Message instance.
     * @param {string} role
     * @param {string} content
     * @param {string} identifier
     * @returns {Promise<Message>} Message instance
     */
    static async createAsync(role, content, identifier) {
        const message = new Message(role, content, identifier);
        await Message.countManyAsync([message]);
        return message;
    }

    /**
     * Create many Message instances and count them in a single batch.
     * @param {{ role: string, content: string|any[], identifier: string, name?: string, tool_calls?: object[], signature?: string|null, reasoning?: string|null, reasoning_blocks?: object[]|null, reasoning_details?: object[]|null }[]} definitions
     * @returns {Promise<Message[]>} Message instances
     */
    static async createManyAsync(definitions) {
        const messages = definitions.map(({ role, content, identifier, name, tool_calls, signature, reasoning, reasoning_blocks, reasoning_details, native_parts, native_content_blocks, responses_output_items }) => {
            const message = new Message(role, content, identifier);
            message.name = name;
            message.tool_calls = tool_calls;
            message.signature = signature ?? null;
            message.reasoning = typeof reasoning === 'string' && reasoning.length > 0 ? reasoning : null;
            message.reasoning_blocks = Array.isArray(reasoning_blocks) && reasoning_blocks.length > 0 ? reasoning_blocks : null;
            message.reasoning_details = Array.isArray(reasoning_details) && reasoning_details.length > 0 ? reasoning_details : null;
            message.native_parts = Array.isArray(native_parts) && native_parts.length > 0 ? native_parts : null;
            message.native_content_blocks = Array.isArray(native_content_blocks) && native_content_blocks.length > 0 ? native_content_blocks : null;
            message.responses_output_items = Array.isArray(responses_output_items) && responses_output_items.length > 0 ? responses_output_items : null;
            return message;
        });

        await Message.countManyAsync(messages);
        return messages;
    }

    /**
     * Count many messages in a single batch.
     * @param {Message[]} messages
     * @returns {Promise<Message[]>} Counted messages
     */
    static async countManyAsync(messages) {
        const countableMessages = messages.filter(message => message.hasTokenCountPayload());
        if (countableMessages.length === 0) {
            return messages;
        }

        const tokenCounts = await tokenHandler.countManyAsync(
            countableMessages.map(message => message.toTokenCountPayload()),
        );

        for (let i = 0; i < countableMessages.length; i++) {
            const message = countableMessages[i];
            message.tokens = tokenCounts[i] + message.countInlineImageTokens();
        }

        return messages;
    }

    /**
     * Formats tool invocations into the payload expected by the OpenAI API.
     * @param {import('./tool-calling.js').ToolInvocation[]} invocations
     * @param {boolean} includeSignature
     * @returns {object[]} Tool call payloads
     */
    static formatToolCalls(invocations, includeSignature) {
        return invocations.map(i => ({
            id: i.id,
            type: 'function',
            function: {
                arguments: i.parameters,
                name: i.name,
            },
            ...(includeSignature && i.signature ? { signature: i.signature } : {}),
            ...(i.extra_content && typeof i.extra_content === 'object' ? { extra_content: structuredClone(i.extra_content) } : {}),
        }));
    }

    /**
     * Reconstruct the message from a tool invocation.
     * @param {import('./tool-calling.js').ToolInvocation[]} invocations - The tool invocations to reconstruct the message from.
     * @param {boolean} includeSignature Whether to include the signature in the tool calls.
     * @param {boolean} includeReasoning Whether to include plaintext reasoning fallback.
     * @param {{ reasoningOverride?: string|null }} [options] Optional explicit reasoning override
     * @returns {Promise<void>}
     */
    async setToolCalls(invocations, includeSignature, includeReasoning = false, { reasoningOverride = undefined } = {}) {
        this.tool_calls = Message.formatToolCalls(invocations, includeSignature);
        if (reasoningOverride !== undefined) {
            this.reasoning = typeof reasoningOverride === 'string' && reasoningOverride.length > 0 ? reasoningOverride : null;
        } else {
            const fallbackReasoning = invocations.find(i => typeof i.reasoning === 'string' && i.reasoning.length > 0)?.reasoning || null;
            this.reasoning = includeReasoning ? fallbackReasoning : null;
        }
        this.tokens = (await tokenHandler.countAsync({
            ...this.toTokenCountPayload(),
            ...(this.reasoning ? { reasoning: this.reasoning } : {}),
        })) + this.countInlineImageTokens();
    }

    /**
     * Add a name to the message.
     * @param {string} name Name to set for the message.
     * @returns {Promise<void>}
     */
    async setName(name) {
        this.name = name;
        this.tokens = (await tokenHandler.countAsync(this.toTokenCountPayload())) + this.countInlineImageTokens();
    }

    /**
     * Estimate inline image tokens for array content already attached before
     * `addImage()` runs (for example canonical image parts inside tool results).
     * @returns {number}
     */
    countInlineImageTokens() {
        return prepareContentForTokenCount(this.content).imageCount * Message.tokensPerImage;
    }

    /**
     * Checks whether the message needs tokenizer work.
     * @returns {boolean} Whether tokenization is required.
     */
    hasTokenCountPayload() {
        return (typeof this.content === 'string' && this.content.length > 0)
            || Array.isArray(this.content)
            || Array.isArray(this.tool_calls)
            || Boolean(this.name);
    }

    /**
     * Builds the tokenizer payload for the current message state.
     * @returns {object} Tokenizer payload.
     */
    toTokenCountPayload() {
        const prepared = this.content !== undefined
            ? prepareContentForTokenCount(this.content)
            : null;
        return {
            role: this.role,
            ...(Array.isArray(this.tool_calls) ? { tool_calls: JSON.stringify(this.tool_calls) } : {}),
            ...(prepared !== null ? { content: prepared.content } : {}),
            ...(this.name ? { name: this.name } : {}),
            ...(this.signature ? { signature: this.signature } : {}),
        };
    }

    /**
     * Ensures the content is an array. If it's a string, converts it to an array with a single text object.
     * @returns {any[]} Content as an array
     */
    ensureContentIsArray() {
        const textContent = this.content;
        if (!Array.isArray(this.content)) {
            this.content = [];
            if (typeof textContent === 'string') {
                this.content.push({ type: 'text', text: textContent });
            }
        }
        return this.content;
    }

    /**
     * Adds an image to the message.
     * @param {string} image Image URL or Data URL.
     * @param {object} [options]
     * @param {boolean} [options.dryRun=false] Suppress error toasts during dry-run token counting.
     * @returns {Promise<boolean>} True if the image was attached to the message.
     */
    async addImage(image, { dryRun = false, inlineImageQuality = null, chatCompletionSource = oai_settings.chat_completion_source } = {}) {
        const isDataUrl = isDataURL(image);
        const rawImageUrl = isDataUrl ? '' : String(image || '');
        if (!isDataUrl) {
            try {
                const fetchUrl = encodeRelativeMediaUrl(rawImageUrl);
                const response = await fetch(fetchUrl, { method: 'GET', cache: 'force-cache' });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
                }
                const blob = await response.blob();
                image = await getBase64Async(blob);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                console.error(`Failed to load attached image (${rawImageUrl}):`, error);
                if (!dryRun) {
                    toastr.error(t`Failed to load attached image (${rawImageUrl}): ${reason}`, '', { preventDuplicates: true });
                }
                return false;
            }
        }

        // Preserve exact lossless bytes for Gemini-generated assistant images
        // already present in `this.native_parts` when targeting Gemini so
        // `convertGooglePrompt` can replay verbatim per-Part `thoughtSignature`s
        // without canvas re-encoding mismatch (e.g. 2K/4K PNG outputs > 2 MiB).
        const isGeminiSource = chatCompletionSource === chat_completion_sources.MAKERSUITE
            || chatCompletionSource === chat_completion_sources.VERTEXAI;
        const matchesNativeGeminiImage = isGeminiSource
            && this.role === 'assistant'
            && matchesNativePartsImageRef(this.native_parts, { url: rawImageUrl, dataUrl: image });

        if (!matchesNativeGeminiImage) {
            image = await this.compressImage(image, { chatCompletionSource });
        }

        this.content = this.ensureContentIsArray();
        const quality = inlineImageQuality || oai_settings.inline_image_quality || default_settings.inline_image_quality;
        this.content.push({ type: 'image_url', image_url: { 'url': image, 'detail': quality } });

        try {
            const tokens = await this.getImageTokenCost(image, quality);
            this.tokens += tokens;
        } catch (error) {
            this.tokens += Message.tokensPerImage;
            console.error('Failed to get image token cost', error);
        }
        return true;
    }

    /**
     * Adds a video to the message.
     * @param {string} video Video URL or Data URL.
     * @param {object} [options]
     * @param {boolean} [options.dryRun=false] Suppress error toasts during dry-run token counting.
     * @param {string|null} [options.inlineImageQuality=null] Optional per-call media detail override.
     * @returns {Promise<boolean>} True if the video was attached to the message.
     */
    async addVideo(video, { dryRun = false, inlineImageQuality = null } = {}) {
        const isDataUrl = isDataURL(video);
        const rawVideoUrl = isDataUrl ? '' : String(video || '');
        if (!isDataUrl) {
            try {
                const fetchUrl = encodeRelativeMediaUrl(rawVideoUrl);
                const response = await fetch(fetchUrl, { method: 'GET', cache: 'force-cache' });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
                }
                const blob = await response.blob();
                video = await getBase64Async(blob);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                console.error(`Failed to load attached video (${rawVideoUrl}):`, error);
                if (!dryRun) {
                    toastr.error(t`Failed to load attached video (${rawVideoUrl}): ${reason}`, '', { preventDuplicates: true });
                }
                return false;
            }
        }

        this.content = this.ensureContentIsArray();
        // Note: No compression for videos (unlike images)
        const quality = inlineImageQuality || oai_settings.inline_image_quality || default_settings.inline_image_quality;
        this.content.push({ type: 'video_url', video_url: { 'url': video, 'detail': quality } });

        try {
            // Using Gemini calculation (263 tokens per second)
            const duration = await getVideoDurationFromDataURL(video);
            this.tokens += 263 * Math.ceil(duration);
        } catch (error) {
            // Convservative estimate for video token cost without knowing duration
            this.tokens += 263 * 40; // ~40 second video (60 seconds max)
            console.error('Failed to get video token cost', error);
        }
        return true;
    }

    /**
     * Adds a audio to the message.
     * @param {string} audio Audio URL or Data URL.
     * @param {object} [options]
     * @param {boolean} [options.dryRun=false] Suppress error toasts during dry-run token counting.
     * @returns {Promise<boolean>} True if the audio was attached to the message.
     */
    async addAudio(audio, { dryRun = false } = {}) {
        const isDataUrl = isDataURL(audio);
        const rawAudioUrl = isDataUrl ? '' : String(audio || '');
        if (!isDataUrl) {
            try {
                const fetchUrl = encodeRelativeMediaUrl(rawAudioUrl);
                const response = await fetch(fetchUrl, { method: 'GET', cache: 'force-cache' });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
                }
                const blob = await response.blob();
                audio = await getBase64Async(blob);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                console.error(`Failed to load attached audio (${rawAudioUrl}):`, error);
                if (!dryRun) {
                    toastr.error(t`Failed to load attached audio (${rawAudioUrl}): ${reason}`, '', { preventDuplicates: true });
                }
                return false;
            }
        }

        this.content = this.ensureContentIsArray();
        this.content.push({ type: 'audio_url', audio_url: { 'url': audio } });

        try {
            // Using Gemini calculation (32 tokens per second)
            const duration = await getAudioDurationFromDataURL(audio);
            this.tokens += 32 * Math.ceil(duration);
        } catch (error) {
            // Estimate for audio token cost without knowing duration
            const tokens = 32 * 300; // ~5 minute audio
            this.tokens += tokens;
            console.error('Failed to get audio token cost', error);
        }
        return true;
    }

    /**
     * Adds a native binary document file attachment to the message as a canonical
     * `{ type: 'file', file: { filename, file_data } }` content part.
     *
     * @param {{ url?: string, file_data?: string, name?: string, filename?: string, mimeType?: string } | string} fileMeta
     * @param {object} [options]
     * @param {boolean} [options.dryRun=false] Suppress error toasts during dry-run token counting.
     * @returns {Promise<boolean>} True if the file was attached to the message.
     */
    async addFile(fileMeta, { dryRun = false } = {}) {
        const filePart = await resolveInlineFilePart(fileMeta, {
            dryRun,
            fetchImpl: fetch,
            blobToDataUrl: getBase64Async,
            onLogError: (rawUrl, error) => {
                console.error(`Failed to load attached file (${rawUrl}):`, error);
            },
            onError: ({ rawUrl, reason }) => {
                toastr.error(t`Failed to load attached file (${rawUrl}): ${reason}`, '', { preventDuplicates: true });
            },
        });
        if (!filePart) {
            return false;
        }
        this.content = this.ensureContentIsArray();
        this.content.push(filePart);
        return true;
    }

    /**
     * Compress an image if it exceeds the size threshold for the current chat completion source.
     * @param {string} image Data URL of the image.
     * @returns {Promise<string>} Compressed image as a Data URL.
     */
    async compressImage(image, { chatCompletionSource = oai_settings.chat_completion_source } = {}) {
        // Documented upstream base64 image payload caps:
        // - Claude Messages API rejects inline base64 images above 5 MB.
        // - OpenRouter and Mistral enforce ~2 MB payload limits on inline images.
        const maxBytesBySource = {
            [chat_completion_sources.CLAUDE]: 5 * 1024 * 1024,
            [chat_completion_sources.OPENROUTER]: 2 * 1024 * 1024,
            [chat_completion_sources.MISTRALAI]: 2 * 1024 * 1024,
        };
        const sizeThreshold = maxBytesBySource[chatCompletionSource];
        const dataSize = image.length * 0.75;
        const safeMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
        const mimeType = image?.split(';')?.[0]?.split(':')?.[1];
        if (sizeThreshold && dataSize > sizeThreshold) {
            const maxSide = 2048;
            image = await createThumbnail(image, maxSide, maxSide);
        } else if (!safeMimeTypes.includes(mimeType)) {
            image = await createThumbnail(image, null, null);
        }
        return image;
    }

    /**
     * Get the token cost of an image.
     * @param {string} dataUrl Data URL of the image.
     * @param {string} quality String representing the quality of the image. Can be 'low', 'auto', or 'high'.
     * @returns {Promise<number>} The token cost of the image.
     */
    async getImageTokenCost(dataUrl, quality) {
        if (quality === 'low') {
            return Message.tokensPerImage;
        }

        const size = await getImageSizeFromDataURL(dataUrl);

        // If the image is small enough, we can use the low quality token cost
        if (quality === 'auto' && size.width <= 512 && size.height <= 512) {
            return Message.tokensPerImage;
        }

        /*
        * Images are first scaled to fit within a 2048 x 2048 square, maintaining their aspect ratio.
        * Then, they are scaled such that the shortest side of the image is 768px long.
        * Finally, we count how many 512px squares the image consists of.
        * Each of those squares costs 170 tokens. Another 85 tokens are always added to the final total.
        * https://platform.openai.com/docs/guides/vision/calculating-costs
        */

        const scale = 2048 / Math.min(size.width, size.height);
        const scaledWidth = Math.round(size.width * scale);
        const scaledHeight = Math.round(size.height * scale);

        const finalScale = 768 / Math.min(scaledWidth, scaledHeight);
        const finalWidth = Math.round(scaledWidth * finalScale);
        const finalHeight = Math.round(scaledHeight * finalScale);

        const squares = Math.ceil(finalWidth / 512) * Math.ceil(finalHeight / 512);
        const tokens = squares * 170 + 85;
        return tokens;
    }

    /**
     * Create a new Message instance from a prompt asynchronously.
     * @static
     * @param {Object} prompt - The prompt object.
     * @returns {Promise<Message>} A new instance of Message.
     */
    static fromPromptAsync(prompt) {
        return Message.createAsync(prompt.role, prompt.content, prompt.identifier);
    }

    /**
     * Returns the number of tokens in the message.
     * @returns {number} Number of tokens in the message.
     */
    getTokens() { return this.tokens; }
}

/**
 * Used for creating, managing, and interacting with a collection of Message instances.
 *
 * @class MessageCollection
 */
class MessageCollection {
    collection = [];
    identifier;

    /**
     * @constructor
     * @param {string} identifier - A unique identifier for the MessageCollection.
     * @param {...Object} items - An array of Message or MessageCollection instances to be added to the collection.
     */
    constructor(identifier, ...items) {
        for (let item of items) {
            if (!(item instanceof Message || item instanceof MessageCollection)) {
                throw new Error('Only Message and MessageCollection instances can be added to MessageCollection');
            }
        }

        this.collection.push(...items);
        this.identifier = identifier;
    }

    /**
     * Get chat in the format of {role, name, content, tool_calls}.
     * @param {string} [chatCompletionSource]
     * @returns {Array} Array of objects with role, name, and content properties.
     */
    getChat(chatCompletionSource = oai_settings.chat_completion_source) {
        const source = chatCompletionSource ?? oai_settings.chat_completion_source;
        return this.collection.reduce((acc, message) => {
            if (message.content || message.tool_calls || hasNativeReplayPayload(message)) {
                acc.push(shapeChatMessagePayload(message, source));
            }
            return acc;
        }, []);
    }

    /**
     * Method to get the collection of messages.
     * @returns {Array} The collection of Message instances.
     */
    getCollection() {
        return this.collection;
    }

    /**
     * Add a new item to the collection.
     * @param {Object} item - The Message or MessageCollection instance to be added.
     */
    add(item) {
        this.collection.push(item);
    }

    /**
     * Get an item from the collection by its identifier.
     * @param {string} identifier - The identifier of the item to be found.
     * @returns {Object} The found item, or undefined if no item was found.
     */
    getItemByIdentifier(identifier) {
        return this.collection.find(item => item?.identifier === identifier);
    }

    /**
     * Check if an item with the given identifier exists in the collection.
     * @param {string} identifier - The identifier to check.
     * @returns {boolean} True if an item with the given identifier exists, false otherwise.
     */
    hasItemWithIdentifier(identifier) {
        return this.collection.some(message => message.identifier === identifier);
    }

    /**
     * Get the total number of tokens in the collection.
     * @returns {number} The total number of tokens.
     */
    getTokens() {
        return this.collection.reduce((tokens, message) => tokens + message.getTokens(), 0);
    }

    /**
     * Combines message collections into a single collection.
     * @returns {Message[]} The collection of messages flattened into a single array.
     */
    flatten() {
        return this.collection.reduce((acc, message) => {
            if (message instanceof MessageCollection) {
                acc.push(...message.flatten());
            } else {
                acc.push(message);
            }
            return acc;
        }, []);
    }
}

/**
 * OpenAI API chat completion representation
 * const map = [{identifier: 'example', message: {role: 'system', content: 'exampleContent'}}, ...];
 *
 * This class creates a chat context that can be sent to Open AI's api
 * Includes message management and token budgeting.
 *
 * @see https://platform.openai.com/docs/guides/gpt/chat-completions-api
 *
 */
export class ChatCompletion {
    /**
     * Combines consecutive system messages into one if they have no name attached.
     * @returns {Promise<void>}
     */
    async squashSystemMessages() {
        const excludeList = ['newMainChat', 'newChat', 'groupNudge'];
        this.messages.collection = this.messages.flatten();

        let lastMessage = null;
        let squashedMessages = [];

        for (let message of this.messages.collection) {
            const isEmptyContent = !message.content || (Array.isArray(message.content) && message.content.length === 0);
            // Force exclude empty messages
            if (message.role === 'system' && isEmptyContent) {
                continue;
            }

            const shouldSquash = (message) => {
                return !excludeList.includes(message.identifier) && message.role === 'system' && !message.name;
            };

            if (shouldSquash(message)) {
                if (lastMessage && shouldSquash(lastMessage)) {
                    lastMessage.content = mergeMultimodalContent(lastMessage.content, message.content, '\n');
                    lastMessage.tokens = (await tokenHandler.countAsync(lastMessage.toTokenCountPayload())) + lastMessage.countInlineImageTokens();
                } else {
                    squashedMessages.push(message);
                    lastMessage = message;
                }
            } else {
                squashedMessages.push(message);
                lastMessage = message;
            }
        }

        this.messages.collection = squashedMessages;
    }

    /**
     * Initializes a new instance of ChatCompletion.
     * Sets up the initial token budget and a new message collection.
     */
    constructor() {
        this.tokenBudget = 0;
        this.messages = new MessageCollection('root');
        this.loggingEnabled = false;
        this.overriddenPrompts = [];
    }

    /**
     * Retrieves all messages.
     *
     * @returns {MessageCollection} The MessageCollection instance holding all messages.
     */
    getMessages() {
        return this.messages;
    }

    /**
     * Calculates and sets the token budget based on context and response.
     *
     * @param {number} context - Number of tokens in the context.
     * @param {number} response - Number of tokens in the response.
     */
    setTokenBudget(context, response) {
        this.log(`Prompt tokens: ${context}`);
        this.log(`Completion tokens: ${response}`);

        this.tokenBudget = context - response;

        this.log(`Token budget: ${this.tokenBudget}`);
    }

    /**
     * Adds a message or message collection to the collection.
     *
     * @param {Message|MessageCollection} collection - The message or message collection to add.
     * @param {number|null} position - The position at which to add the collection.
     * @returns {ChatCompletion} The current instance for chaining.
     */
    add(collection, position = null) {
        this.validateMessageCollection(collection);
        this.checkTokenBudget(collection, collection.identifier);

        if (null !== position && -1 !== position) {
            this.messages.collection[position] = collection;
        } else {
            this.messages.collection.push(collection);
        }

        this.decreaseTokenBudgetBy(collection.getTokens());

        this.log(`Added ${collection.identifier}. Remaining tokens: ${this.tokenBudget}`);

        return this;
    }

    /**
     * Inserts a message at the start of the specified collection.
     *
     * @param {Message} message - The message to insert.
     * @param {string} identifier - The identifier of the collection where to insert the message.
     */
    insertAtStart(message, identifier) {
        this.insert(message, identifier, 'start');
    }

    /**
     * Inserts a message at the end of the specified collection.
     *
     * @param {Message} message - The message to insert.
     * @param {string} identifier - The identifier of the collection where to insert the message.
     */
    insertAtEnd(message, identifier) {
        this.insert(message, identifier, 'end');
    }

    /**
     * Inserts a message at the specified position in the specified collection.
     *
     * @param {Message} message - The message to insert.
     * @param {string} identifier - The identifier of the collection where to insert the message.
     * @param {string|number} position - The position at which to insert the message ('start' or 'end').
     */
    insert(message, identifier, position = 'end') {
        this.validateMessage(message);
        this.checkTokenBudget(message, message.identifier);

        const index = this.findMessageIndex(identifier);
        if (message.content || message.tool_calls || hasNativeReplayPayload(message)) {
            if ('start' === position) this.messages.collection[index].collection.unshift(message);
            else if ('end' === position) this.messages.collection[index].collection.push(message);
            else if (typeof position === 'number') this.messages.collection[index].collection.splice(position, 0, message);

            this.decreaseTokenBudgetBy(message.getTokens());

            this.log(`Inserted ${message.identifier} into ${identifier}. Remaining tokens: ${this.tokenBudget}`);
        }
    }

    /**
     * Remove the last item of the collection
     *
     * @param identifier
     */
    removeLastFrom(identifier) {
        const index = this.findMessageIndex(identifier);
        const message = this.messages.collection[index].collection.pop();

        if (!message) {
            this.log(`No message to remove from ${identifier}`);
            return;
        }

        this.increaseTokenBudgetBy(message.getTokens());

        this.log(`Removed ${message.identifier} from ${identifier}. Remaining tokens: ${this.tokenBudget}`);
    }

    /**
     * Checks if the token budget can afford the tokens of the specified message.
     *
     * @param {Message|MessageCollection} message - The message to check for affordability.
     * @returns {boolean} True if the budget can afford the message, false otherwise.
     */
    canAfford(message) {
        return 0 <= this.tokenBudget - message.getTokens();
    }

    /**
     * Checks if the token budget can afford the tokens of all the specified messages.
     * @param {Message[]} messages - The messages to check for affordability.
     * @returns {boolean} True if the budget can afford all the messages, false otherwise.
     */
    canAffordAll(messages) {
        return 0 <= this.tokenBudget - messages.reduce((total, message) => total + message.getTokens(), 0);
    }

    /**
     * Checks if a message with the specified identifier exists in the collection.
     *
     * @param {string} identifier - The identifier to check for existence.
     * @returns {boolean} True if a message with the specified identifier exists, false otherwise.
     */
    has(identifier) {
        return this.messages.hasItemWithIdentifier(identifier);
    }

    /**
     * Retrieves the total number of tokens in the collection.
     *
     * @returns {number} The total number of tokens.
     */
    getTotalTokenCount() {
        return this.messages.getTokens();
    }

    /**
     * Retrieves the chat as a flattened array of messages.
     *
     * @param {string} [chatCompletionSource]
     * @returns {Array} The chat messages.
     */
    getChat(chatCompletionSource = oai_settings.chat_completion_source) {
        // The flattened-Message branch must shape payloads identically to
        // MessageCollection.getChat() above; shapeChatMessagePayload is the
        // single source of truth for both paths.
        const source = chatCompletionSource ?? oai_settings.chat_completion_source;
        const chat = [];
        for (let item of this.messages.collection) {
            if (item instanceof MessageCollection) {
                chat.push(...item.getChat(source));
            } else if (item instanceof Message && (item.content || item.tool_calls || hasNativeReplayPayload(item))) {
                chat.push(shapeChatMessagePayload(item, source));
            } else {
                this.log(`Skipping invalid or empty message in collection: ${JSON.stringify(item)}`);
            }
        }
        return chat;
    }

    /**
     * Logs an output message to the console if logging is enabled.
     *
     * @param {string} output - The output message to log.
     */
    log(output) {
        if (this.loggingEnabled) console.log('[ChatCompletion] ' + output);
    }

    /**
     * Enables logging of output messages to the console.
     */
    enableLogging() {
        this.loggingEnabled = true;
    }

    /**
     * Disables logging of output messages to the console.
     */
    disableLogging() {
        this.loggingEnabled = false;
    }

    /**
     * Validates if the given argument is an instance of MessageCollection.
     * Throws an error if the validation fails.
     *
     * @param {MessageCollection|Message} collection - The collection to validate.
     */
    validateMessageCollection(collection) {
        if (!(collection instanceof MessageCollection)) {
            console.log(collection);
            throw new Error('Argument must be an instance of MessageCollection');
        }
    }

    /**
     * Validates if the given argument is an instance of Message.
     * Throws an error if the validation fails.
     *
     * @param {Message} message - The message to validate.
     */
    validateMessage(message) {
        if (!(message instanceof Message)) {
            console.log(message);
            throw new Error('Argument must be an instance of Message');
        }
    }

    /**
     * Checks if the token budget can afford the tokens of the given message.
     * Throws an error if the budget can't afford the message.
     *
     * @param {Message|MessageCollection} message - The message to check.
     * @param {string} identifier - The identifier of the message.
     */
    checkTokenBudget(message, identifier) {
        if (!this.canAfford(message)) {
            throw new TokenBudgetExceededError(identifier);
        }
    }

    /**
     * Reserves the tokens required by the given message from the token budget.
     *
     * @param {Message|MessageCollection|number} message - The message whose tokens to reserve.
     */
    reserveBudget(message) {
        const tokens = typeof message === 'number' ? message : message.getTokens();
        this.decreaseTokenBudgetBy(tokens);
    }

    /**
     * Frees up the tokens used by the given message from the token budget.
     *
     * @param {Message|MessageCollection} message - The message whose tokens to free.
     */
    freeBudget(message) { this.increaseTokenBudgetBy(message.getTokens()); }

    /**
     * Increases the token budget by the given number of tokens.
     * This function should be used sparingly, per design the completion should be able to work with its initial budget.
     *
     * @param {number} tokens - The number of tokens to increase the budget by.
     */
    increaseTokenBudgetBy(tokens) {
        this.tokenBudget += tokens;
    }

    /**
     * Decreases the token budget by the given number of tokens.
     * This function should be used sparingly, per design the completion should be able to work with its initial budget.
     *
     * @param {number} tokens - The number of tokens to decrease the budget by.
     */
    decreaseTokenBudgetBy(tokens) {
        this.tokenBudget -= tokens;
    }

    /**
     * Finds the index of a message in the collection by its identifier.
     * Throws an error if a message with the given identifier is not found.
     *
     * @param {string} identifier - The identifier of the message to find.
     * @returns {number} The index of the message in the collection.
     */
    findMessageIndex(identifier) {
        const index = this.messages.collection.findIndex(item => item?.identifier === identifier);
        if (index < 0) {
            throw new IdentifierNotFoundError(identifier);
        }
        return index;
    }

    /**
     * Sets the list of overridden prompts.
     * @param {string[]} list A list of prompts that were overridden.
     */
    setOverriddenPrompts(list) {
        this.overriddenPrompts = list;
    }

    getOverriddenPrompts() {
        return this.overriddenPrompts ?? [];
    }
}

/**
 * Migrate old Chat Completion settings to new format.
 * @param {ChatCompletionSettings} settings Settings to migrate
 */
function migrateChatCompletionSettings(settings) {
    if (Object.hasOwn(settings, 'openai_token_limit_parameter') && !['auto', 'max_tokens', 'max_completion_tokens'].includes(settings.openai_token_limit_parameter)) {
        settings.openai_token_limit_parameter = default_settings.openai_token_limit_parameter;
    }

    const migrateMap = [
        { oldKey: 'names_in_completion', oldValue: true, newKey: 'names_behavior', newValue: character_names_behavior.COMPLETION },
        { oldKey: 'chat_completion_source', oldValue: 'palm', newKey: 'chat_completion_source', newValue: chat_completion_sources.MAKERSUITE },
        { oldKey: 'custom_prompt_post_processing', oldValue: custom_prompt_post_processing_types.CLAUDE, newKey: 'custom_prompt_post_processing', newValue: custom_prompt_post_processing_types.MERGE },
        { oldKey: 'custom_prompt_post_processing', oldValue: 'merge_tools', newKey: 'custom_prompt_post_processing', newValue: custom_prompt_post_processing_types.MERGE },
        { oldKey: 'custom_prompt_post_processing', oldValue: 'semi_tools', newKey: 'custom_prompt_post_processing', newValue: custom_prompt_post_processing_types.SEMI },
        { oldKey: 'custom_prompt_post_processing', oldValue: 'strict_tools', newKey: 'custom_prompt_post_processing', newValue: custom_prompt_post_processing_types.STRICT },
        { oldKey: 'ai21_model', oldValue: /^j2-/, newKey: 'ai21_model', newValue: 'jamba-large' },
        { oldKey: 'google_model', oldValue: 'gemini-3.1-flash-lite-preview', newKey: 'google_model', newValue: 'gemini-3.1-flash-lite' },
        { oldKey: 'vertexai_model', oldValue: 'gemini-3.1-flash-lite-preview', newKey: 'vertexai_model', newValue: 'gemini-3.1-flash-lite' },
        { oldKey: 'google_model', oldValue: 'gemini-3.1-flash-image-preview', newKey: 'google_model', newValue: 'gemini-3.1-flash-image' },
        { oldKey: 'vertexai_model', oldValue: 'gemini-3.1-flash-image-preview', newKey: 'vertexai_model', newValue: 'gemini-3.1-flash-image' },
        { oldKey: 'google_model', oldValue: 'gemini-3-pro-image-preview', newKey: 'google_model', newValue: 'gemini-3-pro-image' },
        { oldKey: 'vertexai_model', oldValue: 'gemini-3-pro-image-preview', newKey: 'vertexai_model', newValue: 'gemini-3-pro-image' },
        { oldKey: 'image_inlining', oldValue: false, newKey: 'media_inlining', newValue: false },
        { oldKey: 'image_inlining', oldValue: true, newKey: 'media_inlining', newValue: true },
        { oldKey: 'video_inlining', oldValue: true, newKey: 'media_inlining', newValue: true },
        { oldKey: 'audio_inlining', oldValue: true, newKey: 'media_inlining', newValue: true },
        { oldKey: 'claude_use_sysprompt', oldValue: true, newKey: 'use_sysprompt', newValue: true },
        { oldKey: 'use_makersuite_sysprompt', oldValue: true, newKey: 'use_sysprompt', newValue: true },
        { oldKey: 'mistralai_model', oldValue: /^(mistral-medium|mistral-small)$/, newKey: 'mistralai_model', newValue: (settings.mistralai_model + '-latest') },
        { oldKey: 'deepseek_model', oldValue: /^deepseek-(chat|reasoner|coder|v4-flash)$/, newKey: 'deepseek_model', newValue: 'deepseek-flash' },
        { oldKey: 'openrouter_sort_models', oldValue: 'alphabetically', newKey: 'sort_models', newValue: 'alphabetically' },
        { oldKey: 'openrouter_sort_models', oldValue: 'pricing.prompt', newKey: 'sort_models', newValue: 'pricing.prompt' },
        { oldKey: 'openrouter_sort_models', oldValue: 'context_length', newKey: 'sort_models', newValue: 'context_length' },
        { oldKey: 'openrouter_group_models', oldValue: true, newKey: 'group_models', newValue: true },
    ];

    for (const migration of migrateMap) {
        if (Object.hasOwn(settings, migration.oldKey)) {
            const shouldMigrate = migration.oldValue instanceof RegExp
                ? migration.oldValue.test(settings[migration.oldKey])
                : settings[migration.oldKey] === migration.oldValue;
            if (shouldMigrate) {
                settings[migration.newKey] = migration.newValue;
            }
            if (migration.oldKey !== migration.newKey) {
                delete settings[migration.oldKey];
            }
        }
    }

    if (!settings.reasoning_effort_by_source || !Object.keys(settings.reasoning_effort_by_source).length) {
        settings.reasoning_effort_by_source = buildReasoningEffortBySource(settings.reasoning_effort ?? 'auto');
    }
}

function setOpenAIPresetSelectValueSilently(selectValue) {
    const normalized = String(selectValue ?? '');
    if (!normalized) {
        return;
    }
    const $select = $('#settings_preset_openai');
    if ($select.length === 0) {
        return;
    }
    $select.val(normalized);
    $select.find(`option[value="${CSS.escape(normalized)}"]`).prop('selected', true);
    syncLukerSelect(/** @type {HTMLSelectElement | undefined} */ ($select[0]));
}

function syncOpenAIPresetSelectOptionValues() {
    const $select = $('#settings_preset_openai');
    if ($select.length === 0) {
        return;
    }
    const resolveOptionPresetName = (el) => {
        const rawText = String(el?.textContent || '');
        if (openai_setting_names && Object.prototype.hasOwnProperty.call(openai_setting_names, rawText)) {
            return rawText;
        }
        return rawText.replace(/^[\u00A0]+/, '').trim();
    };
    const wasCardBoundSelected = isCharacterBoundPresetOptionSelected();
    const selectedOptionEl = wasCardBoundSelected ? null : $select.find('option:selected')[0];
    const selectedTextBefore = selectedOptionEl ? resolveOptionPresetName(selectedOptionEl) : '';
    $select.find('option').each(function () {
        const el = /** @type {HTMLOptionElement} */ (this);
        if (el.getAttribute('data-luker-char-bound') === '1') {
            return;
        }
        const optionName = resolveOptionPresetName(el);
        const nextIndex = openai_setting_names?.[optionName];
        if (Number.isInteger(nextIndex)) {
            const nextValue = String(nextIndex);
            if (el.value !== nextValue) {
                el.value = nextValue;
            }
        }
    });
    if (!wasCardBoundSelected && selectedTextBefore) {
        const updatedSelectedIndex = openai_setting_names?.[selectedTextBefore];
        if (Number.isInteger(updatedSelectedIndex)) {
            const nextSelectVal = String(updatedSelectedIndex);
            if (String($select.val() ?? '') !== nextSelectVal) {
                $select.val(nextSelectVal);
            }
            lastOpenAIPresetSelectValue = nextSelectVal;
        }
    }
}

/**
 * Load OpenAI settings from backend data
 * @param {any} data Settings data from backend
 * @param {ChatCompletionSettings} settings Saved settings from backend
 */
export function hydrateOpenAIPresetData(data = {}, options = {}) {
    const hydrated = hydrateIndexedPresetEntries({
        currentNames: openai_setting_names,
        currentBodies: openai_settings,
        nextNamesInput: data.openai_setting_names,
        nextBodiesInput: data.openai_settings,
        preserveExisting: options?.preserveExisting === true,
        lazy: { apiId: 'openai', loadSync: readPresetDocumentSync },
    });
    openai_setting_names = hydrated.names;
    openai_settings = hydrated.bodies;
    syncOpenAIPresetSelectOptionValues();
}

function syncOpenAiSettingsControlsFromMemory() {
    if (typeof $ !== 'function') return;
    for (const key of Object.keys(default_settings)) {
        const settingToUpdate = Object.values(settingsToUpdate).find(([_, k]) => k === key);
        if (!settingToUpdate) continue;
        const [selector] = settingToUpdate;
        const $element = $(selector);
        if ($element.length === 0) continue;

        if ($element.is('input[type="checkbox"]')) {
            $element.prop('checked', Boolean(oai_settings[key]));
        } else if ($element.is('select')) {
            $element.val(oai_settings[key]);
        } else {
            $element.val(oai_settings[key]);
            if ($element.is('input[type="range"]')) {
                const id = $element.attr('id');
                const $counter = $(`input[type="number"][data-for="${id}"]`);
                if ($counter.length > 0) {
                    $counter.val(Number(oai_settings[key]));
                }
            }
        }
    }
    promptManager?.render?.(false);
}

function loadOpenAISettings(data, settings) {
    // Private metadata is deliberately absent from settingsToUpdate/preset serialization.
    if (settings.custom_provider_state !== undefined) oai_settings.custom_provider_state = structuredClone(settings.custom_provider_state);
    else delete oai_settings.custom_provider_state;

    hydrateOpenAIPresetData(data);

    $('#settings_preset_openai').empty();
    getOrderedPresetNames(openai_setting_names).forEach(function (item) {
        const option = document.createElement('option');
        option.value = String(openai_setting_names[item]);
        option.textContent = item;
        $('#settings_preset_openai').append(option);
    });

    const rawSavedPresetName = String(settings?.preset_settings_openai ?? '').trim();
    const rawSavedGlobalName = String(settings?.global_preset_settings_openai || rawSavedPresetName || default_settings.preset_settings_openai).trim();
    const resolvedGlobalPresetName = resolveExistingOpenAIPresetName(rawSavedGlobalName)
        || resolveExistingOpenAIPresetName(rawSavedPresetName)
        || getOrderedPresetNames(openai_setting_names || {})[0]
        || default_settings.preset_settings_openai;
    const wasCharacterBoundSession = Boolean(settings?.character_bound_preset_active)
        || Boolean(rawSavedPresetName && !resolveExistingOpenAIPresetName(rawSavedPresetName));

    migrateChatCompletionSettings(settings);

    for (const key of Object.keys(default_settings)) {
        oai_settings[key] = settings[key] ?? default_settings[key];
        const settingToUpdate = Object.values(settingsToUpdate).find(([_, k]) => k === key);
        if (settingToUpdate) {
            const [selector] = settingToUpdate;
            const $element = $(selector);

            if ($element.length === 0) {
                continue;
            }

            if ($element.is('input[type="checkbox"]')) {
                $element.prop('checked', oai_settings[key]);
            } else if ($element.is('select')) {
                $element.val(oai_settings[key]);
                $element.find(`option[value="${CSS.escape(oai_settings[key])}"]`).prop('selected', true);
            } else {
                $element.val(oai_settings[key]);
                if ($element.is('input[type="range"]')) {
                    const id = $element.attr('id');
                    const $counter = $(`input[type="number"][data-for="${id}"]`);
                    if ($counter.length > 0) {
                        $counter.val(Number(oai_settings[key]));
                    }
                }
            }
        }
    }

    oai_settings.global_preset_settings_openai = resolvedGlobalPresetName;
    oai_settings.preset_settings_openai = resolvedGlobalPresetName;
    oai_settings.character_bound_preset_active = false;

    const customStateReconciliation = reconcilePersistedCustomProviderState(oai_settings);
    if (customStateReconciliation.reconciled && customStateReconciliation.logMessage) {
        console.error(customStateReconciliation.logMessage);
    }

    // Preserve preset-body alias keys that the active preset (or programmatic
    // callers) mirrored onto oai_settings before save. default_settings only
    // covers runtime keys (e.g. `temp_openai`), so without this any extra
    // alias (e.g. `temperature`) is dropped on reload — leaving callers that
    // read via the preset-body shape with undefined after a restart.
    if (!wasCharacterBoundSession && settings && typeof settings === 'object') {
        for (const key of Object.keys(settings)) {
            if (key in default_settings) {
                continue;
            }
            if (key in oai_settings) {
                continue;
            }
            if (!Object.hasOwn(settingsToUpdate, key)) {
                continue;
            }
            oai_settings[key] = settings[key];
        }
    }

    const activePresetIndex = openai_setting_names?.[oai_settings.preset_settings_openai];
    const activePresetBody = Number.isInteger(activePresetIndex) ? peekPresetSlot(openai_settings, activePresetIndex) : null;
    if (wasCharacterBoundSession && activePresetBody && typeof activePresetBody === 'object') {
        // When the previous session ended on a character-bound preset, settings.json
        // holds that card slot's fields and extensions (including regex_scripts).
        // Restore the selected global preset's own body at startup so a cold reload
        // without an active character never strands card-bound data on the global preset.
        const restoredPreset = structuredClone(activePresetBody);
        migrateChatCompletionSettings(restoredPreset);
        for (const key of Object.keys(oai_settings)) {
            if (!(key in default_settings) && Object.hasOwn(settingsToUpdate, key)) {
                delete oai_settings[key];
            }
        }
        for (const [presetKey, [selector, setting, isCheckbox, isConnection]] of Object.entries(settingsToUpdate)) {
            if (isConnectionProfileOnlyPresetField(presetKey) || isConnection) {
                continue;
            }
            if (presetKey === 'extensions') {
                oai_settings.extensions = restoredPreset.extensions || {};
                continue;
            }
            if (restoredPreset[presetKey] !== undefined) {
                oai_settings[setting] = restoredPreset[presetKey];
                if (presetKey !== setting) {
                    oai_settings[presetKey] = restoredPreset[presetKey];
                }
            } else if (setting in default_settings) {
                oai_settings[setting] = structuredClone(default_settings[setting]);
            }
            if (!selector || selector === '#NULL_SELECTOR') {
                continue;
            }
            const $element = $(selector);
            if ($element.length === 0) {
                continue;
            }
            if (isCheckbox || $element.is('input[type="checkbox"]')) {
                $element.prop('checked', Boolean(oai_settings[setting]));
            } else if ($element.is('select')) {
                $element.val(oai_settings[setting]);
                $element.find(`option[value="${CSS.escape(String(oai_settings[setting]))}"]`).prop('selected', true);
            } else {
                $element.val(oai_settings[setting]);
                if ($element.is('input[type="range"]')) {
                    const id = $element.attr('id');
                    const $counter = $(`input[type="number"][data-for="${id}"]`);
                    if ($counter.length > 0) {
                        $counter.val(Number(oai_settings[setting]));
                    }
                }
            }
        }
    } else if (activePresetBody && typeof activePresetBody === 'object') {
        // Fall back to the active preset body for any alias key still missing.
        // settings.json is debounced and may lag behind the persisted preset file
        // when a switch happens immediately before a process restart — in that
        // window settings.json carries the previous preset's runtime keys but
        // the preset cache (just hydrated above) carries the canonical body.
        for (const [presetKey, value] of Object.entries(activePresetBody)) {
            const mapping = settingsToUpdate[presetKey];
            if (!mapping) {
                continue;
            }
            const [, settingsKey] = mapping;
            if (!(presetKey in oai_settings)) {
                oai_settings[presetKey] = value;
            }
            if (settingsKey && !(settingsKey in default_settings) && !(settingsKey in oai_settings)) {
                oai_settings[settingsKey] = value;
            }
        }
    }
    syncLiveReasoningEffortFromPreset(activePresetBody);
    oai_settings.chat_completion_custom_models = normalizeCustomModels(oai_settings.chat_completion_custom_models);
    // Migration: the previous per-source `custom_models_by_source` map is
    // gone — each connection profile now owns its own custom-models list.
    // Old data is dropped intentionally; users rebuild inside each profile.
    delete oai_settings.custom_models_by_source;

    const selectedOpenAIPresetValue = openai_setting_names[oai_settings.preset_settings_openai];
    if (selectedOpenAIPresetValue !== undefined) {
        $('#settings_preset_openai').val(String(selectedOpenAIPresetValue));
        $(`#settings_preset_openai option[value="${selectedOpenAIPresetValue}"]`).prop('selected', true);
    }
    lastOpenAIPresetSelectValue = String($('#settings_preset_openai').val() ?? selectedOpenAIPresetValue ?? '');
    characterBoundPresetState.appliedContextKey = '';
    characterBoundPresetState.runtimeOptions.clear();
    characterBoundPresetState.active = false;
    updateCharacterBoundPresetBadge(false);
    updateReverseProxyConflictWarning();
    if (String(oai_settings.reverse_proxy || '').trim() !== '') {
        const legacyProxyDrawer = document.getElementById('legacy_proxy_presets_drawer');
        if (legacyProxyDrawer instanceof HTMLElement) {
            toggleDrawer(legacyProxyDrawer, true);
        }
    }

    // Don't display Service Account JSON in textarea - it's stored in backend secrets
    $('#vertexai_service_account_json').val('');
    updateVertexAIServiceAccountStatus();

    $('#openai_logit_bias_preset').empty();
    for (const preset of Object.keys(oai_settings.bias_presets)) {
        // Backfill missing IDs
        if (Array.isArray(oai_settings.bias_presets[preset])) {
            oai_settings.bias_presets[preset].forEach((bias) => {
                if (bias && !bias.id) {
                    bias.id = uuidv4();
                }
            });
        }
        const option = document.createElement('option');
        option.innerText = preset;
        option.value = preset;
        option.selected = preset === oai_settings.bias_preset_selected;
        $('#openai_logit_bias_preset').append(option);
    }
    $('#openai_logit_bias_preset').trigger('change');

    setNamesBehaviorControls();
    setContinuePostfixControls();
    setToolReasoningControls();
    syncReasoningEffortUI();
    ToolManager.RECURSE_LIMIT = oai_settings.tool_call_recurse_limit;

    // Mirror the HTML-declared model options between each input-driven source's
    // <select> and <datalist>, and reflect the saved id back to the picker.
    for (const binding of INPUT_BASED_MODEL_BINDINGS) {
        syncSourceModelInputs({
            selectSelector: binding.select,
            datalistSelector: binding.datalist,
            modelList: [],
            savedModelId: oai_settings[binding.key],
        });
    }

    $('#openai_token_limit_parameter')
        .val(oai_settings.openai_token_limit_parameter ?? default_settings.openai_token_limit_parameter)
        .prop('disabled', textCompletionModels.includes(oai_settings.openai_model));
    $('#openrouter_providers_chat').trigger('change');
    $('#openrouter_quantizations_chat').trigger('change');
    $('#nanogpt_provider').trigger('change');
    refreshCustomModelsEditor();
    $('#chat_completion_source').trigger('change');
    if (customStateReconciliation.reconciled && customStateReconciliation.uiMessage) {
        showCustomProviderError(new Error(customStateReconciliation.uiMessage));
    }
    syncLukerSelectsIn(document.getElementById('rm_api_block'));
}

function setNamesBehaviorControls() {
    switch (oai_settings.names_behavior) {
        case character_names_behavior.NONE:
            $('#character_names_none').prop('checked', true);
            break;
        case character_names_behavior.DEFAULT:
            $('#character_names_default').prop('checked', true);
            break;
        case character_names_behavior.COMPLETION:
            $('#character_names_completion').prop('checked', true);
            break;
        case character_names_behavior.CONTENT:
            $('#character_names_content').prop('checked', true);
            break;
    }

    const checkedItemText = $('input[name="character_names"]:checked ~ span').text().trim();
    $('#character_names_display').text(checkedItemText);
}

function setContinuePostfixControls() {
    switch (oai_settings.continue_postfix) {
        case continue_postfix_types.NONE:
            $('#continue_postfix_none').prop('checked', true);
            break;
        case continue_postfix_types.SPACE:
            $('#continue_postfix_space').prop('checked', true);
            break;
        case continue_postfix_types.NEWLINE:
            $('#continue_postfix_newline').prop('checked', true);
            break;
        case continue_postfix_types.DOUBLE_NEWLINE:
            $('#continue_postfix_double_newline').prop('checked', true);
            break;
        default:
            // Prevent preset value abuse
            oai_settings.continue_postfix = continue_postfix_types.SPACE;
            $('#continue_postfix_space').prop('checked', true);
            break;
    }

    $('#continue_postfix').val(oai_settings.continue_postfix);
    const checkedItemText = $('input[name="continue_postfix"]:checked ~ span').text().trim();
    $('#continue_postfix_display').text(checkedItemText);
}

async function syncOpenAIPresetUiAfterApply() {
    $('#temp_counter_openai').val(Number(oai_settings.temp_openai).toFixed(2));
    $('#freq_pen_counter_openai').val(Number(oai_settings.freq_pen_openai).toFixed(2));
    $('#pres_pen_counter_openai').val(Number(oai_settings.pres_pen_openai).toFixed(2));
    $('#top_p_counter_openai').val(Number(oai_settings.top_p_openai).toFixed(2));
    $('#top_k_counter_openai').val(Number(oai_settings.top_k_openai).toFixed(0));
    $('#top_a_counter_openai').val(Number(oai_settings.top_a_openai));
    $('#min_p_counter_openai').val(Number(oai_settings.min_p_openai));
    $('#repetition_penalty_counter_openai').val(Number(oai_settings.repetition_penalty_openai));
    $('#openai_max_context_counter').val(`${oai_settings.openai_max_context}`);

    setNamesBehaviorControls();
    setContinuePostfixControls();
    updateFeatureSupportFlags();
    calculateOpenRouterCost();
    calculateElectronHubCost();
    calculateChutesCost();
    syncReasoningEffortUI();

    if (!CSS.supports('field-sizing', 'content')) {
        const autoHeightIds = [
            'send_if_empty_textarea',
            'newchat_prompt_textarea',
            'newgroupchat_prompt_textarea',
            'newexamplechat_prompt_textarea',
            'continue_nudge_prompt_textarea',
            'wi_format_textarea',
            'scenario_format_textarea',
            'personality_format_textarea',
            'group_nudge_prompt_textarea',
            'claude_assistant_prefill',
            'kimi_partial_content',
            'continue_postifx',
        ];
        const visibleTextareas = autoHeightIds
            .map((id) => document.getElementById(id))
            .filter((el) => el instanceof HTMLElement && !isElementInHiddenContainer(el));
        resetScrollHeights(visibleTextareas);
    }

    $('#openai_logit_bias_preset').trigger('change');
}

function getCharacterById(characterId = this_chid) {
    const id = Number(characterId);
    return Number.isInteger(id) ? characters[id] : undefined;
}

export function applyPresetByName(presetName, { forceChange = false } = {}) {
    const target = findCanonicalNameInList(Object.keys(openai_setting_names || {}), presetName) || String(presetName ?? '').trim();
    if (!target) {
        return false;
    }

    const presetIndex = openai_setting_names?.[target];
    if (!Number.isInteger(presetIndex)) {
        return false;
    }

    const selectValue = String(presetIndex);
    if ($('#settings_preset_openai').val() !== selectValue) {
        $('#settings_preset_openai').val(selectValue).trigger('change');
    } else if (forceChange) {
        $('#settings_preset_openai').trigger('change');
    }
    return true;
}

function isCharacterBoundPresetOptionSelected() {
    const selected = $('#settings_preset_openai').find(':selected');
    return selected.attr('data-luker-char-bound') === '1';
}

function updateCharacterBoundPresetBadge(forceVisible = null) {
    const visible = typeof forceVisible === 'boolean' ? forceVisible : isCharacterBoundPresetOptionSelected();
    $('#luker_char_bound_preset_badge').toggleClass('displayNone', !visible);
}

function getSelectedNonCharacterBoundPresetName() {
    const selected = $('#settings_preset_openai').find(':selected');
    if (selected.attr('data-luker-char-bound') === '1') {
        return '';
    }
    const rawText = String(selected.text() || '');
    if (openai_setting_names && Object.prototype.hasOwnProperty.call(openai_setting_names, rawText)) {
        return rawText;
    }
    return rawText.trim();
}

function resolveExistingOpenAIPresetName(name = '') {
    const presetNames = getOrderedPresetNames(openai_setting_names || {});
    return findCanonicalNameInList(presetNames, name, { caseInsensitive: true }) || '';
}

function getStoredGlobalOpenAIPresetName() {
    const raw = String(oai_settings.global_preset_settings_openai || oai_settings.preset_settings_openai || '');
    if (openai_setting_names && Object.prototype.hasOwnProperty.call(openai_setting_names, raw)) {
        return raw;
    }
    return raw.trim();
}

function resolveOpenAIPresetRestoreTarget(preferredName = '') {
    return resolveExistingOpenAIPresetName(preferredName)
        || resolveExistingOpenAIPresetName(getSelectedNonCharacterBoundPresetName())
        || resolveExistingOpenAIPresetName(getStoredGlobalOpenAIPresetName())
        || getOrderedPresetNames(openai_setting_names || {})[0]
        || '';
}

function removeCharacterBoundRuntimeOptions() {
    $('#settings_preset_openai option[data-luker-char-bound="1"]').remove();
    $('#settings_preset_openai optgroup[data-luker-card-bound="1"]').remove();
    characterBoundPresetState.runtimeOptions.clear();
    updateCharacterBoundPresetBadge(false);
    syncLukerSelect(/** @type {HTMLSelectElement | undefined} */ ($('#settings_preset_openai')[0]));
}

async function triggerOpenAIPresetChangeAndAwait(selectValue = undefined) {
    const $select = $('#settings_preset_openai');
    const previousApplication = presetApplicationPromise;
    if (selectValue !== undefined) {
        $select.val(selectValue);
    }
    $select.trigger('change');
    if (presetApplicationPromise !== previousApplication) {
        await presetApplicationPromise;
    }
}

async function restoreOpenAIPresetAfterCharacterBound(preferredName = '') {
    const targetPresetName = resolveOpenAIPresetRestoreTarget(preferredName);
    removeCharacterBoundRuntimeOptions();

    if (!targetPresetName) {
        $('#settings_preset_openai').prop('selectedIndex', -1);
        syncLukerSelect(/** @type {HTMLSelectElement | undefined} */ ($('#settings_preset_openai')[0]));
        oai_settings.preset_settings_openai = '';
        oai_settings.global_preset_settings_openai = '';
        oai_settings.character_bound_preset_active = false;
        lastOpenAIPresetSelectValue = '';
        updateCharacterBoundPresetBadge(false);
        return false;
    }

    const previousApplication = presetApplicationPromise;
    const restored = applyPresetByName(targetPresetName, { forceChange: true });
    if (!restored) {
        console.warn(`Failed to restore chat completion preset after removing character binding: ${targetPresetName}`);
    } else if (presetApplicationPromise !== previousApplication) {
        await presetApplicationPromise;
    }
    return restored;
}

function getCharacterBoundContextKey(character) {
    const avatar = String(character?.avatar || '').trim();
    if (!avatar) {
        return '';
    }
    const chatId = String(getCurrentChatId() ?? '').trim();
    return `${avatar}\0${chatId}`;
}

/**
 * Populate the ghost `<optgroup>` inside #settings_preset_openai with one
 * option per card-bound preset.
 *
 * The optgroup is prepended so it appears above the global preset list.
 * Each option's value is `__luker_card__::<enc(avatar)>::<enc(name)>` —
 * decoded on the read side by st-context.js:getSelectedPresetRef and on
 * apply by onSettingsPresetChange via the runtimeOptions map.
 *
 * Restores the previous ghost selection silently when the selected slot still
 * exists, avoiding a DOM fallback to the first global option that would
 * otherwise trigger redundant preset change events on subsequent refreshes.
 *
 * @param {object} character
 * @param {Array<{name:string, preset:object}>} presets
 * @returns {{ prepared: boolean, selectedValue: string, selectedRestored: boolean, selectedBodyChanged: boolean }}
 */
function upsertCharacterBoundRuntimeOptions(character, presets, { preferredSelectedValue = '' } = {}) {
    if (!character || !character.avatar || !Array.isArray(presets) || presets.length === 0) {
        removeCharacterBoundRuntimeOptions();
        return { prepared: false, selectedValue: '', selectedRestored: false, selectedBodyChanged: false };
    }
    const $sel = $('#settings_preset_openai');
    const previousSelectedValue = preferredSelectedValue || String($sel.val() ?? '');
    // Rebuild the DOM options, but re-use the cached body objects. Callers
    // hold `getPresetList().presets[i]` across a save, so replacing a body
    // would make their mutations invisible.
    const previousBodies = new Map(characterBoundPresetState.runtimeOptions);
    $('#settings_preset_openai option[data-luker-char-bound="1"]').remove();
    $('#settings_preset_openai optgroup[data-luker-card-bound="1"]').remove();
    characterBoundPresetState.runtimeOptions.clear();
    updateCharacterBoundPresetBadge(false);
    const optgroup = document.createElement('optgroup');
    optgroup.label = t`Card-bound`;
    optgroup.setAttribute('data-luker-card-bound', '1');
    let selectedBodyChanged = false;
    for (const p of presets) {
        const name = String(p?.name || '').trim();
        if (!name || !p?.preset || typeof p.preset !== 'object') continue;
        const value = encodeCardBoundOptionValue(character.avatar, name);
        const cached = previousBodies.get(value);
        const body = cached?.body && typeof cached.body === 'object' ? cached.body : {};
        const nextBody = stripOpenAIConnectionFieldsFromPreset(structuredClone(p.preset));
        const slotBodyChanged = Boolean(cached?.body && !lodash.isEqual(cached.body, nextBody));
        if (value === previousSelectedValue && slotBodyChanged) {
            selectedBodyChanged = true;
        }
        const preservedAppliedBody = (!slotBodyChanged && cached?.appliedBody && typeof cached.appliedBody === 'object')
            ? cached.appliedBody
            : null;
        for (const key of Object.keys(body)) delete body[key];
        Object.assign(body, nextBody);
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = name;
        opt.setAttribute('data-luker-char-bound', '1');
        if (value === previousSelectedValue) {
            opt.selected = true;
        }
        optgroup.appendChild(opt);
        characterBoundPresetState.runtimeOptions.set(value, {
            name,
            body,
            ...(preservedAppliedBody ? { appliedBody: preservedAppliedBody } : {}),
        });
    }
    if (optgroup.children.length === 0) {
        return { prepared: false, selectedValue: '', selectedRestored: false, selectedBodyChanged: false };
    }
    $sel.prepend(optgroup);
    const selectedRestored = Boolean(
        previousSelectedValue && characterBoundPresetState.runtimeOptions.has(previousSelectedValue),
    );
    if (selectedRestored) {
        setOpenAIPresetSelectValueSilently(previousSelectedValue);
        if (preferredSelectedValue) {
            const selectedEntry = characterBoundPresetState.runtimeOptions.get(previousSelectedValue);
            lastOpenAIPresetSelectValue = previousSelectedValue;
            if (selectedEntry?.name) {
                oai_settings.preset_settings_openai = selectedEntry.name;
            }
        }
        updateCharacterBoundPresetBadge(true);
    } else {
        syncLukerSelect(/** @type {HTMLSelectElement | undefined} */ ($sel[0]));
    }
    return {
        prepared: true,
        selectedValue: String($sel.val() ?? ''),
        selectedRestored,
        selectedBodyChanged,
    };
}

function getSelectedCardBoundEntry() {
    const rawValue = String($('#settings_preset_openai').val() ?? '');
    if (!rawValue) return null;
    return characterBoundPresetState.runtimeOptions.get(rawValue) || null;
}

function getSelectedCardBoundName() {
    return getSelectedCardBoundEntry()?.name || '';
}

function getSelectedCardBoundBody() {
    return getSelectedCardBoundEntry()?.body || null;
}

function getCurrentPresetBodyForBinding() {
    if (isCharacterBoundPresetOptionSelected() && getSelectedCardBoundBody()) {
        return getChatCompletionPreset(oai_settings, { includeConnectionFields: false });
    }

    const currentPreset = String(oai_settings.preset_settings_openai ?? '').trim();
    const presetIndex = openai_setting_names?.[currentPreset];
    const currentBody = Number.isInteger(presetIndex) ? peekPresetSlot(openai_settings, presetIndex) : null;
    if (currentBody) {
        return structuredClone(currentBody);
    }

    return getChatCompletionPreset(oai_settings, { includeConnectionFields: false });
}

async function maybeApplyCharacterBoundPreset({ preserveSelectionForSameContext = false, reselectOptionValue = '' } = {}) {
    if (!openai_setting_names || Object.keys(openai_setting_names).length === 0) {
        updateCharacterBoundPresetBadge(false);
        return;
    }

    if (selected_group) {
        const shouldRestoreBoundFallback = Boolean(
            characterBoundPresetState.previousPreset
            && (characterBoundPresetState.active || isCharacterBoundPresetOptionSelected() || characterBoundPresetState.legacyDefaultApplied),
        );
        if (shouldRestoreBoundFallback) {
            const previousPreset = characterBoundPresetState.previousPreset;
            characterBoundPresetState.active = false;
            characterBoundPresetState.legacyDefaultApplied = false;
            characterBoundPresetState.previousPreset = '';
            characterBoundPresetState.appliedContextKey = '';
            updateCharacterBoundPresetBadge(false);
            const restored = await restoreOpenAIPresetAfterCharacterBound(previousPreset);
            if (!restored && previousPreset) {
                console.warn(`Failed to restore previous chat completion preset: ${previousPreset}`);
            }
        } else {
            removeCharacterBoundRuntimeOptions();
            clearCharacterBoundActiveAfterRemoval(characterBoundPresetState);
            characterBoundPresetState.legacyDefaultApplied = false;
            characterBoundPresetState.previousPreset = '';
            characterBoundPresetState.appliedContextKey = '';
            updateCharacterBoundPresetBadge(false);
        }
        return;
    }

    const character = getCharacterById(this_chid);
    // Layer 1 (character/presets.js) normalizes the new multi-slot shape
    // + migrates legacy shapes (bare string / single {name, preset}) into
    // an in-memory `{presets, defaultPresetName}` view. A bare-string legacy
    // binding surfaces as presets:[], defaultPresetName:<name> — the
    // legacy fallback below handles that case by name lookup in the global
    // preset library.
    const boundList = character ? listCharacterBoundPresets(character) : [];
    const boundState = character ? readCharacterBoundState(character) : { presets: [], defaultPresetName: null };
    const defaultName = String(boundState?.defaultPresetName || '').trim();

    if (boundList.length === 0 && !defaultName) {
        const shouldRestoreBoundFallback = Boolean(
            characterBoundPresetState.previousPreset
            && (characterBoundPresetState.active || isCharacterBoundPresetOptionSelected() || characterBoundPresetState.legacyDefaultApplied),
        );
        if (shouldRestoreBoundFallback) {
            const previousPreset = characterBoundPresetState.previousPreset;
            characterBoundPresetState.active = false;
            characterBoundPresetState.legacyDefaultApplied = false;
            characterBoundPresetState.previousPreset = '';
            characterBoundPresetState.appliedContextKey = '';
            updateCharacterBoundPresetBadge(false);
            const restored = await restoreOpenAIPresetAfterCharacterBound(previousPreset);
            if (!restored && previousPreset) {
                console.warn(`Failed to restore previous chat completion preset: ${previousPreset}`);
            }
        } else {
            removeCharacterBoundRuntimeOptions();
            clearCharacterBoundActiveAfterRemoval(characterBoundPresetState);
            characterBoundPresetState.legacyDefaultApplied = false;
            characterBoundPresetState.previousPreset = '';
            characterBoundPresetState.appliedContextKey = '';
            updateCharacterBoundPresetBadge(false);
        }
        return;
    }

    const contextKey = getCharacterBoundContextKey(character);
    const isSameContext = Boolean(
        preserveSelectionForSameContext
        && contextKey
        && characterBoundPresetState.appliedContextKey === contextKey,
    );

    const stashPreviousPresetIfNeeded = () => {
        if (!characterBoundPresetState.active && !characterBoundPresetState.legacyDefaultApplied) {
            characterBoundPresetState.previousPreset = resolveExistingOpenAIPresetName(getSelectedNonCharacterBoundPresetName())
                || resolveExistingOpenAIPresetName(getStoredGlobalOpenAIPresetName())
                || characterBoundPresetState.previousPreset;
        }
    };

    if (boundList.length > 0) {
        // Render ghost optgroup with one option per card-bound preset.
        const { prepared, selectedValue, selectedBodyChanged } = upsertCharacterBoundRuntimeOptions(character, boundList, {
            preferredSelectedValue: reselectOptionValue,
        });
        if (!prepared) {
            characterBoundPresetState.active = false;
            characterBoundPresetState.appliedContextKey = contextKey;
            updateCharacterBoundPresetBadge(false);
            return;
        }
        characterBoundPresetState.appliedContextKey = contextKey;

        if (isSameContext) {
            if (selectedBodyChanged && selectedValue) {
                await triggerOpenAIPresetChangeAndAwait(selectedValue);
            } else {
                const ghostSelected = isCharacterBoundPresetOptionSelected();
                characterBoundPresetState.active = ghostSelected;
                updateCharacterBoundPresetBadge(ghostSelected);
            }
            return;
        }

        // Only auto-select an option when the card has a default; otherwise
        // leave the current selection alone so the user's manual pick
        // survives a re-render (e.g. after saveSettingsDebounced).
        const targetName = defaultName || '';
        if (!targetName) {
            if (selectedBodyChanged && selectedValue) {
                await triggerOpenAIPresetChangeAndAwait(selectedValue);
            } else {
                const ghostSelected = isCharacterBoundPresetOptionSelected();
                characterBoundPresetState.active = ghostSelected;
                updateCharacterBoundPresetBadge(ghostSelected);
            }
            return;
        }
        const targetValue = encodeCardBoundOptionValue(character.avatar, targetName);
        // If the default matches an actual card-bound preset, apply that body
        // via the normal selector-change path — onSettingsPresetChange reads
        // the body from characterBoundPresetState.runtimeOptions via the
        // getSelectedCardBoundBody() helper.
        if (characterBoundPresetState.runtimeOptions.has(targetValue)) {
            stashPreviousPresetIfNeeded();
            characterBoundPresetState.active = true;
            if ($('#settings_preset_openai').val() !== targetValue || selectedBodyChanged) {
                await triggerOpenAIPresetChangeAndAwait(targetValue);
            } else {
                updateCharacterBoundPresetBadge(true);
            }
            return;
        }
        // defaultPresetName points to a name not present in presets[]:
        // fall through to legacy name-based global-library lookup below.
    }

    // Legacy fallback: bare-string binding or defaultPresetName pointing
    // at a global preset name (no body embedded on the card). Apply by
    // name from the global library; remove ghost group first so the
    // selector reflects the global option that was picked.
    if (boundList.length === 0) {
        removeCharacterBoundRuntimeOptions();
    }
    characterBoundPresetState.appliedContextKey = contextKey;
    if (isSameContext) {
        return;
    }
    stashPreviousPresetIfNeeded();
    const previousApplication = presetApplicationPromise;
    const changed = applyPresetByName(defaultName);
    characterBoundPresetState.legacyDefaultApplied = Boolean(changed);
    if (!changed) {
        toastr.warning(t`Bound chat completion preset '${defaultName}' was not found.`, t`Preset Not Found`);
        return;
    }
    if (presetApplicationPromise !== previousApplication) {
        await presetApplicationPromise;
    }
}

const cardCacheLineage = createPresetLineage();
const cardBodyLineage = createPresetLineage();

export function captureCharacterBoundSettingsSave(settings, owner = null) {
    const ghost = getActiveCardBoundGhostSnapshot();
    const resolved = resolveCharacterBoundCaptureTarget({
        ghost,
        characters,
        thisChid: this_chid,
        owner,
        readCharacterBoundStateRaw,
        decodeCardBoundOptionValue,
    });
    if (!resolved) return null;
    const { character, id, name, slot } = resolved;
    const cached = characterBoundPresetState.runtimeOptions.get(ghost.ghostValue);
    if (!cached?.body) return null;
    const nextBody = cloneAsJsonWire(stripOpenAIConnectionFieldsFromPreset(getChatCompletionPreset(settings, { includeConnectionFields: false })));
    const unchangedFromApplied = Boolean(cached.appliedBody && lodash.isEqual(nextBody, cached.appliedBody));
    return {
        character, id, name, ghostValue: ghost.ghostValue, cached, cacheIdentity: cardCacheLineage.capture(cached.body), bodyIdentity: cardBodyLineage.capture(slot.preset),
        before: cloneAsJsonWire(slot.preset),
        body: nextBody,
        unchangedFromApplied,
        owner: owner ? { source: structuredClone(owner.source) } : null,
    };
}

export function refreshCharacterBoundPresetCache(target, body) {
    const cached = characterBoundPresetState.runtimeOptions.get(target.ghostValue);
    if (characters[target.id] === target.character && cached === target.cached && cached?.name === target.name && cardCacheLineage.owns(cached.body, target.cacheIdentity)) {
        // Keep the cached object identity: callers hold it through
        // getPresetList(). Replacing the reference would hide the saved
        // values from consumers that mutate and save the same body.
        const next = structuredClone(body);
        const live = cached.body;
        for (const key of Object.keys(live)) delete live[key];
        Object.assign(live, next);
        cached.appliedBody = cloneAsJsonWire(body);
        cardCacheLineage.acknowledge(live, target.cacheIdentity);
    }
}

export async function persistCapturedCharacterBoundSettings(target, { path, value } = {}) {
    if (characters[target.id] !== target.character) throw new Error('Character-bound preset target changed');
    const before = structuredClone(target.before);
    const desired = structuredClone(target.body);
    let written;
    const ok = await getContext().writeExtensionField(target.id, 'luker', current => {
        const binding = readCharacterBoundStateRaw({ data: { extensions: { luker: current } } });
        const index = binding.presets.findIndex(preset => preset.name === target.name);
        if (index < 0) throw new Error('Character-bound preset no longer exists');
        if (target.owner && binding.defaultPresetName !== target.owner.source.defaultPresetName) throw new Error('Character-bound preset source changed');
        const live = binding.presets[index].preset;
        const actual = readCharacterBoundStateRaw(target.character).presets.find(preset => preset.name === target.name)?.preset;
        written = preparePresetMutation(before, desired, live, { ownedPath: target.owner ? (path || '') : null, ownedValue: value, acknowledged: cardBodyLineage.owns(actual, target.bodyIdentity), normalize: cloneAsJsonWire });
        written = cloneAsJsonWire(written);
        const presets = binding.presets.slice();
        presets[index] = { ...presets[index], preset: written };
        return { ...current, chat_completion_preset: { presets, defaultPresetName: binding.defaultPresetName } };
    });
    if (!ok) throw new Error('Failed to save character-bound preset extensions');
    const liveSlot = readCharacterBoundStateRaw(target.character).presets.find(preset => preset.name === target.name);
    if (JSON.stringify(liveSlot?.preset) === JSON.stringify(written)) {
        cardBodyLineage.acknowledge(liveSlot.preset, target.bodyIdentity);
        refreshCharacterBoundPresetCache(target, written);
    }
}

/**
 * Mirror the current oai_settings back into the selected card-bound preset
 * slot. Without this, edits made while a card-bound preset is active
 * (sampler tweaks, prompt edits, prompt-group changes) live only in
 * settings.json — the next character switch / reload calls
 * maybeApplyCharacterBoundPreset, which loads the stale snapshot from the
 * card and overwrites oai_settings.extensions, silently dropping the
 * user's work.
 *
 * Settings events carry their invocation-time source and body. Conditional
 * patches compose in the core character namespace queue without reacquiring
 * the selected target after persistence. Field-owned operations perform their
 * own combined card mutation after their remaining prerequisites.
 */
async function syncCharacterBoundPresetFromSettings(outcome = null) {
    if (outcome && Object.hasOwn(outcome, 'cardPresetSave')) {
        const captured = outcome.cardPresetSave;
        if (captured && !captured.owner && !captured.unchangedFromApplied) {
            try { await persistCapturedCharacterBoundSettings(captured); } catch (error) { console.error('Failed to sync character-bound chat completion preset from settings', error); }
        }
        return;
    }
    const captured = captureCharacterBoundSettingsSave(oai_settings);
    if (captured) {
        try { await persistCapturedCharacterBoundSettings(captured); } catch (error) { console.error('Failed to sync character-bound chat completion preset from settings', error); }
    }
}

async function bindCurrentChatCompletionPresetToCharacter(characterId = this_chid) {
    const id = Number(characterId);
    if (!Number.isInteger(id)) {
        toastr.warning(t`No character selected.`);
        return;
    }
    // Layer 1's mutateCharacterBoundState calls context.characters.indexOf,
    // which compares by strict equality against the proxy-wrapped items the
    // context accessor yields. A raw `characters[id]` module-scope reference
    // would miss.
    const ctx = getContext();
    const character = ctx.characters?.[id];
    if (!character) {
        toastr.warning(t`No character selected.`);
        return;
    }

    // Inspect the current selector to decide origin. If the user has a
    // card-bound ghost option selected, "Bind current" is a no-op — the
    // preset is already on the card. Surface an info toast and return so
    // the user gets a clear signal instead of a redundant confirm.
    const selectValue = String($('#settings_preset_openai').val() ?? '');
    const fallbackName = String(oai_settings.preset_settings_openai ?? '').trim();
    const currentRef = readSelectedPresetRef({ selectValue, fallbackName });
    if (currentRef.origin?.kind === 'character') {
        toastr.info(t`This preset is already bound to the current character card.`);
        return;
    }
    const currentPreset = String(currentRef.name || '').trim();
    if (!currentPreset) {
        toastr.warning(t`No chat completion preset selected.`);
        return;
    }
    const presetBody = getCurrentPresetBodyForBinding();
    if (!presetBody || typeof presetBody !== 'object') {
        toastr.error(t`Failed to bind character preset.`);
        return;
    }

    // Duplicate detection: if a slot with this name already exists on the
    // card, prompt the user with different wording so they know they are
    // OVERWRITING the card copy, not creating a new one. Otherwise the
    // additive Bind is what they expect.
    const existing = getCharacterBoundPreset(character, currentPreset);
    const characterName = getCharacterName(character);
    const escapedCharacterName = escapeHtml(characterName);
    const escapedPresetName = escapeHtml(currentPreset);
    const confirmation = existing
        ? await Popup.show.confirm(
            t`Bind Character Preset`,
            t`Preset '${escapedPresetName}' is already bound to '${escapedCharacterName}'. Overwrite the card copy?`,
        )
        : await Popup.show.confirm(
            t`Bind Character Preset`,
            t`Bind current chat completion preset '${escapedPresetName}' to character '${escapedCharacterName}'?`,
        );

    if (!confirmation) {
        return;
    }

    try {
        if (existing) {
            await updateCharacterBoundPreset(character, currentPreset, presetBody);
        } else {
            await addCharacterBoundPreset(character, currentPreset, presetBody);
        }
        // Bind always sets the freshly-bound slot as default, not just on
        // first-add. Layer 1's bootstrap-on-first-add covers the initial
        // case; setDefault handles subsequent binds where the user's clear
        // intent is "make this the one that auto-applies".
        await setCharacterBoundDefault(character, currentPreset);
    } catch (error) {
        console.error('Failed to bind character preset', error);
        toastr.error(t`Failed to bind character preset.`);
        return;
    }
    toastr.success(t`Bound preset '${escapedPresetName}' to '${escapedCharacterName}'.`, t`Character Preset Bound`);
    await maybeApplyCharacterBoundPreset();
}

async function clearCharacterBoundChatCompletionPreset(characterId = this_chid) {
    const id = Number(characterId);
    if (!Number.isInteger(id)) {
        toastr.warning(t`No character selected.`);
        return;
    }
    const ctx = getContext();
    const character = ctx.characters?.[id];
    if (!character) {
        toastr.warning(t`No character selected.`);
        return;
    }

    const state = readCharacterBoundState(character);
    if (!state.defaultPresetName && state.presets.length === 0) {
        toastr.info(t`This character has no bound chat completion preset.`);
        return;
    }

    // Prefer the salvage dialog when the card has real per-slot snapshots
    // to protect. This lets the user promote each snapshot to a reusable
    // global preset before the card field is wiped — the previous
    // behavior silently threw away every Prompt-Manager edit made while
    // a preset was card-bound, since those edits only lived in the card
    // snapshot and never on the global (see #43b tests). Dynamic import
    // breaks the openai.js ↔ manage-bound-presets-dialog.js cycle that a
    // top-of-file import would introduce.
    if (state.presets.length > 0) {
        const { openClearWithSalvageDialog } = await import('./character/manage-bound-presets-dialog.js');
        await openClearWithSalvageDialog(character);
        return;
    }

    // Legacy fallback: bare-string binding (defaultPresetName only, no
    // presets[]). There is nothing to salvage in that case — the binding
    // is a plain name reference to a global preset the user retains
    // control of. Just confirm and wipe.
    const characterName = getCharacterName(character);
    const escapedCharacterName = escapeHtml(characterName);
    const confirmation = await Popup.show.confirm(
        t`Clear Character Preset`,
        t`Clear ALL bound chat completion presets from '${escapedCharacterName}'?`,
    );

    if (!confirmation) {
        return;
    }

    try {
        await clearAllCharacterBoundPresets(character);
    } catch (error) {
        console.error('Failed to clear character preset', error);
        toastr.error(t`Failed to clear character preset.`);
        return;
    }
    toastr.success(t`Cleared all bound presets from '${escapedCharacterName}'.`, t`Character Preset Cleared`);
    await maybeApplyCharacterBoundPreset();
}

function setToolReasoningControls() {
    const isEnabled = oai_settings.show_thoughts;
    $('#tool_reasoning_mode').prop('disabled', !isEnabled);
    $('#openrouter_interleaved_thinking_disabled_hint').toggle(!isEnabled);
}

const REASONING_HINT_TEXT = {
    varies: 'Reasoning effort support varies by model. Refer to each model\'s documentation.',
    uniform: 'All models on this provider support the listed reasoning efforts.',
    always_on: 'Models on this provider always think and cannot disable it.',
};

function getActiveOpenAIPresetBody() {
    const ghost = getSelectedCardBoundEntry();
    if (ghost?.body && typeof ghost.body === 'object') {
        return ghost.body;
    }
    const presetIndex = openai_setting_names?.[oai_settings.preset_settings_openai];
    const presetBody = Number.isInteger(presetIndex) ? peekPresetSlot(openai_settings, presetIndex) : null;
    return presetBody && typeof presetBody === 'object' ? presetBody : null;
}

function syncLiveReasoningEffortFromPreset(presetBody = getActiveOpenAIPresetBody()) {
    if (presetBody && typeof presetBody === 'object' && presetBody.reasoning_effort !== undefined) {
        oai_settings.reasoning_effort = presetBody.reasoning_effort;
        return;
    }
    const source = String(oai_settings.chat_completion_source || '');
    oai_settings.reasoning_effort = normalizeReasoningToken(oai_settings.reasoning_effort_by_source?.[source] ?? 'auto');
}

function syncReasoningEffortUI() {
    const source = String(oai_settings.chat_completion_source || '');
    const isCustomEndpoint = hasCustomChatEndpoint(oai_settings);
    const options = getReasoningOptions(source, { isCustomEndpoint });
    const $effort = $('#openai_reasoning_effort');
    const $thoughts = $('#openai_show_thoughts');

    setElementVisible(
        document.getElementById('openai_show_thoughts_block'),
        supportsReasoningOutput(source, { isCustomEndpoint }),
    );

    if (options.length > 0) {
        const stored = normalizeReasoningToken(oai_settings.reasoning_effort_by_source?.[source] ?? 'auto');
        const value = options.includes(stored) ? stored : 'auto';
        const $options = options.map(token => {
            const key = REASONING_EFFORT_LABEL_KEYS[token];
            const label = REASONING_EFFORT_LABELS[token] ?? token;
            return $('<option></option>').val(token).text(translate(label, key)).attr('data-i18n', key ?? '');
        });
        $effort.empty().append($options).val(value);
    }

    const hint = getReasoningHint(source);
    const hintText = hint ? translate(REASONING_HINT_TEXT[hint] ?? '') : '';
    const hintEl = document.getElementById('openai_reasoning_effort_hint');
    if (hintEl) {
        hintEl.textContent = hintText;
        setElementVisible(hintEl, Boolean(hintText));
    }

    const thinkingOff = $effort.val() === 'off';
    $thoughts.prop('disabled', thinkingOff);
}

async function getStatusOpen({ preferActiveSecret = false } = {}) {
    // Arm the readiness promise BEFORE any early-return path below, so that
    // consumers who race us with `whenChatCompletionModelListReady()` between
    // "we entered getStatusOpen" and "we bailed early" don't wait forever.
    // Every code path in this function must settle it in `finally`.
    beginChatCompletionModelListLoad();

    try {
        return await getStatusOpenInner({ preferActiveSecret });
    } finally {
        settleChatCompletionModelListLoad();
    }
}

async function getStatusOpenInner({ preferActiveSecret = false } = {}) {
    if (customConnectionTransition) return;
    const revision = customConnectionRevision;
    const statusSignal = abortStatusCheck.signal;
    if (isChatGPTPlanSettings(oai_settings)) {
        // Never fall back to manual API keys when ChatGPT plan sign-in fails or expires.
        planControls?.sync();
        if (!planControls) {
            setOnlineStatus('no_connection');
            return resultCheckStatus();
        }
        try {
            if (!await planControls.check()) {
                if (!statusSignal.aborted) setOnlineStatus('no_connection');
                return resultCheckStatus();
            }
            if (statusSignal.aborted || !isChatGPTPlanSettings(oai_settings)) return resultCheckStatus();
            const response = await fetch('/api/backends/chat-completions/status', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    chat_completion_source: chat_completion_sources.OPENAI_RESPONSES,
                    responses_auth: 'chatgpt',
                }),
                signal: statusSignal,
                mode: 'same-origin',
                redirect: 'error',
                cache: 'no-store',
            });
            const result = await response.json();
            if (statusSignal.aborted || !isChatGPTPlanSettings(oai_settings)) return resultCheckStatus();
            if (!response.ok || !Array.isArray(result?.data) || !result.data.length) {
                planControls.message(result?.error?.message || result?.error || t`No models are available. Reconnect to ChatGPT.`);
                setOnlineStatus('no_connection');
            } else {
                saveModelList(result.data);
                setOnlineStatus(t`Using your ChatGPT plan`);
            }
        } catch {
            if (!statusSignal.aborted && isChatGPTPlanSettings(oai_settings)) {
                planControls.message(t`Could not connect to ChatGPT. Try again.`);
                setOnlineStatus('no_connection');
            }
        }
        updateFeatureSupportFlags();
        return resultCheckStatus();
    }
    let customAuth;
    if (oai_settings.chat_completion_source === chat_completion_sources.CUSTOM) {
        try { customAuth = getCustomAuth(oai_settings); } catch (error) { showCustomProviderError(error); setOnlineStatus('no_connection'); return resultCheckStatus(); }
        if (customAuth && oai_settings.custom_provider_state.active.models.mode === 'manual') {
            setOnlineStatus(t`Not checked — use Test Message`);
            return resultCheckStatus();
        }
    }
    const isProxySupportedSource = supportsBaseUrlOverride(oai_settings.chat_completion_source);
    const hasCustomEndpoint = isProxySupportedSource && Boolean(
        String(oai_settings.reverse_proxy || '').trim() || String(oai_settings.base_url || '').trim(),
    );
    const noValidateSources = [
        chat_completion_sources.AI21,
        chat_completion_sources.PERPLEXITY,
        chat_completion_sources.MINIMAX,
    ];
    if (!hasCustomEndpoint && noValidateSources.includes(oai_settings.chat_completion_source)) {
        let status = t`Key saved; press \"Test Message\" to verify.`;
        setOnlineStatus(status);
        updateFeatureSupportFlags();
        return resultCheckStatus();
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.CUSTOM && !isValidUrl(oai_settings.custom_url)) {
        console.debug('Invalid endpoint URL of Custom OpenAI API:', oai_settings.custom_url);
        setOnlineStatus(t`Invalid endpoint URL. Requests may fail.`);
        return resultCheckStatus();
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.OPENAI_RESPONSES && oai_settings.responses_url && !isValidUrl(oai_settings.responses_url)) {
        console.debug('Invalid endpoint URL of OpenAI Responses API:', oai_settings.responses_url);
        setOnlineStatus(t`Invalid endpoint URL. Requests may fail.`);
        return resultCheckStatus();
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.AZURE_OPENAI && !isValidUrl(oai_settings.azure_base_url)) {
        console.debug('Invalid endpoint URL of Azure OpenAI API:', oai_settings.azure_base_url);
        setOnlineStatus(t`Invalid Azure endpoint URL. Requests may fail.`);
        return resultCheckStatus();
    }

    let data = {
        chat_completion_source: oai_settings.chat_completion_source,
    };

    if (!preferActiveSecret) {
        const activeProfileSecretId = resolveActiveConnectionProfileSecretId({
            connectionManager: extension_settings?.connectionManager,
            chatCompletionSource: oai_settings.chat_completion_source,
            resolveSourceFromAlias: resolveChatSourceFromApiAlias,
        });
        if (activeProfileSecretId) {
            data.secret_id = activeProfileSecretId;
        } else if (!oai_settings.reverse_proxy && isActiveConnectionProfileKeylessCustom({
            connectionManager: extension_settings?.connectionManager,
            chatCompletionSource: oai_settings.chat_completion_source,
            resolveSourceFromAlias: resolveChatSourceFromApiAlias,
        })) {
            data.strict_secret_id = true;
        }
    }

    if (oai_settings.base_url && isProxySupportedSource) {
        data.base_url = oai_settings.base_url;
    }

    if (oai_settings.reverse_proxy && isProxySupportedSource) {
        await validateReverseProxy();
        data.reverse_proxy = oai_settings.reverse_proxy;
        data.proxy_password = oai_settings.proxy_password;
    }

    const networkProxy = getNetworkProxy();
    if (networkProxy) {
        data.network_proxy = networkProxy;
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.CUSTOM) {
        data.custom_url = oai_settings.custom_url;
        data.custom_include_body = substituteParams(oai_settings.custom_include_body);
        data.custom_exclude_body = substituteParams(oai_settings.custom_exclude_body);
        data.custom_auth = customAuth;
    } else {
        const additionalParameters = getAdditionalParameters(oai_settings);
        if (Object.values(additionalParameters).some(value => typeof value === 'string' && value.trim().length > 0)) {
            data.additional_parameters = Object.fromEntries(
                Object.entries(additionalParameters).map(([field, value]) => [field, substituteParams(value)]),
            );
        }
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.OPENAI_RESPONSES) {
        data.responses_url = oai_settings.responses_url;
    }

    data.custom_include_headers = substituteParams(oai_settings.custom_include_headers);

    if (oai_settings.chat_completion_source === chat_completion_sources.AZURE_OPENAI) {
        data.azure_base_url = oai_settings.azure_base_url;
        data.azure_deployment_name = oai_settings.azure_deployment_name;
        data.azure_api_version = oai_settings.azure_api_version;
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.SILICONFLOW) {
        data.siliconflow_endpoint = oai_settings.siliconflow_endpoint;
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.VERTEXAI) {
        data.vertexai_auth_mode = oai_settings.vertexai_auth_mode;
        data.vertexai_region = oai_settings.vertexai_region;
        data.vertexai_express_project_id = oai_settings.vertexai_express_project_id;
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.MINIMAX) {
        data.minimax_endpoint = oai_settings.minimax_endpoint;
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.ZAI) {
        data.zai_endpoint = oai_settings.zai_endpoint || ZAI_ENDPOINT.COMMON;
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.WORKERS_AI) {
        data.workers_ai_account_id = oai_settings.workers_ai_account_id;
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.POLLINATIONS) {
        data.pollinations_endpoint = oai_settings.pollinations_endpoint || POLLINATIONS_ENDPOINT.AUTHENTICATED;
    }

    const canBypass = (oai_settings.chat_completion_source === chat_completion_sources.OPENAI && oai_settings.bypass_status_check) || oai_settings.chat_completion_source === chat_completion_sources.CUSTOM;
    if (canBypass) {
        setOnlineStatus(customAuth ? t`Not checked — use Test Message` : t`Status check bypassed`);
    }

    try {
        if (data.custom_url || data.base_url || data.azure_base_url || data.responses_url) {
            await flushPendingSettingsSave?.();
        }
        const response = await fetch('/api/backends/chat-completions/status', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(data),
            signal: statusSignal,
            cache: 'no-cache',
        });

        const responseData = await response.json().catch(() => null);
        if (revision !== customConnectionRevision || customConnectionTransition || statusSignal.aborted) return;
        if (responseData?.error?.code === 'CUSTOM_AUTH') {
            showCustomProviderError(new Error(responseData.error.message));
            setOnlineStatus('no_connection');
            return resultCheckStatus();
        }
        if (!response.ok) {
            throw new Error(response.statusText);
        }

        if (responseData && 'data' in responseData && Array.isArray(responseData.data)) {
            saveModelList(responseData.data);
        }
        if (responseData && !('error' in responseData)) {
            setOnlineStatus(t`Valid`);
        }
        if (responseData?.bypass) {
            setOnlineStatus(customAuth ? t`Not checked — use Test Message` : t`Status check bypassed`);
        }
    } catch (error) {
        if (revision !== customConnectionRevision || customConnectionTransition) return;
        if (statusSignal.aborted || error instanceof AbortReason) {
            return resultCheckStatus();
        }
        console.error(error);

        if (!canBypass) {
            setOnlineStatus('no_connection');
        }
    }

    updateFeatureSupportFlags();
    return resultCheckStatus();
}

/**
 * Get OpenAI preset body from settings
 * @param {ChatCompletionSettings} settings The settings object
 * @param {{ includeConnectionFields?: boolean, clone?: boolean }} [options] Serialization options
 * @returns {Object} The preset body object
 */
export function getChatCompletionPreset(settings = oai_settings, { includeConnectionFields = true, clone = true } = {}) {
    const presetBody = {};
    for (const [presetKey, [, settingsKey]] of Object.entries(settingsToUpdate)) {
        if (!includeConnectionFields && isOpenAIConnectionPresetField(presetKey)) {
            continue;
        }
        if (isConnectionProfileOnlyPresetField(presetKey)) {
            continue;
        }
        presetBody[presetKey] = settings[settingsKey];
    }
    return clone ? structuredClone(presetBody) : presetBody;
}

function mergeStoredOpenAIPreset(targetPreset, presetBody) {
    const target = targetPreset && typeof targetPreset === 'object' ? targetPreset : {};
    const normalizedPresetBody = presetBody && typeof presetBody === 'object' ? presetBody : {};

    for (const key of Object.keys(settingsToUpdate)) {
        if (isConnectionProfileOnlyPresetField(key)) {
            continue;
        }
        if (!(key in normalizedPresetBody)) {
            delete target[key];
        }
    }

    Object.assign(target, normalizedPresetBody);
    return target;
}

/**
 * Persist a settings preset with the given name
 *
 * @param {string} name - Name of the preset
 * @param {Object} presetBody The preset body object
 * @param {boolean} triggerUi Whether the change event of preset UI element should be emitted
 * @returns {Promise<void>}
 */
async function saveOpenAIPresetBody(name, presetBody, triggerUi = true) {
    const isNewPreset = !findCanonicalNameInList(Object.keys(openai_setting_names || {}), name);
    const saveResult = await persistPreset({
        apiId: 'openai',
        name,
        preset: presetBody,
        invalidateList: isNewPreset,
    });

    if (!saveResult.ok) {
        toastr.error(t`Failed to save preset`);
        throw new Error('Failed to save preset');
    }

    const data = saveResult.data || { name };
    const existingName = findCanonicalNameInList(Object.keys(openai_setting_names || {}), data.name);
    if (existingName) {
        const value = openai_setting_names[existingName];
        openai_settings[value] = mergeStoredOpenAIPreset(peekPresetSlot(openai_settings, value), structuredClone(presetBody));

        if (triggerUi) {
            oai_settings.preset_settings_openai = existingName;
            oai_settings.global_preset_settings_openai = existingName;
            oai_settings.character_bound_preset_active = false;
            $(`#settings_preset_openai option[value="${value}"]`).prop('selected', true);
            $('#settings_preset_openai').trigger('change');
        }
        eventSource.emit(event_types.OAI_PRESET_SAVED, { data: presetBody, presetName: data.name });
        return;
    }

    const storedPresetBody = structuredClone(presetBody);
    openai_settings.push(storedPresetBody);
    openai_setting_names[data.name] = openai_settings.length - 1;
    const option = document.createElement('option');
    option.value = String(openai_settings.length - 1);
    option.innerText = data.name;
    if (triggerUi) {
        option.selected = true;
        $('#settings_preset_openai').append(option);
        refreshOpenLukerSelect(document.getElementById('settings_preset_openai'));
        $('#settings_preset_openai').trigger('change');
    } else {
        $('#settings_preset_openai').append(option);
        refreshOpenLukerSelect(document.getElementById('settings_preset_openai'));
    }
    eventSource.emit(event_types.OAI_PRESET_SAVED, { data: presetBody, presetName: data.name });
}

/**
 * Persist a settings preset with the given name
 *
 * @param {string} name - Name of the preset
 * @param {ChatCompletionSettings} settings The settings object
 * @param {boolean} triggerUi Whether the change event of preset UI element should be emitted
 * @returns {Promise<void>}
 */
async function saveOpenAIPreset(name, settings, triggerUi = true) {
    const presetBody = cloneAsJsonWire(getChatCompletionPreset(settings, { clone: false, includeConnectionFields: false }));

    // Origin dispatch: when the DOM selector currently points at a
    // card-bound ghost option AND the caller asked to save under the same
    // name, route the write through Layer 1 (updateCharacterBoundPreset)
    // so the character card body is the source of truth. A name mismatch
    // (e.g. user opened "New Preset" while a card-bound entry was active)
    // stays on the global path to create a new global preset.
    const currentRef = readSelectedPresetRef({
        selectValue: typeof $ === 'function' ? String($('#settings_preset_openai').val() ?? '') : '',
        fallbackName: oai_settings?.preset_settings_openai || '',
    });
    const decision = decideSavePresetDispatch(currentRef, name);
    if (decision.mode === 'character') {
        const ctx = getContext();
        const character = ctx?.characters?.find(c => c && c.avatar === decision.avatar);
        if (!character) {
            throw new Error(`saveOpenAIPreset: character not found for avatar ${decision.avatar}`);
        }
        // updateCharacterBoundPreset applies stripOpenAIConnectionFieldsFromPreset
        // internally, so we don't strip again here. It also read-spread-overlays
        // sibling luker.* fields so writeExtensionField's REPLACE semantics
        // don't clobber e.g. luker.prompt_groups (see public/scripts/character/
        // presets.js:mutateCharacterBoundState).
        const snapshot = getActiveCardBoundGhostSnapshot();
        await updateCharacterBoundPreset(character, decision.name, presetBody);
        if (snapshot) {
            refreshCharacterBoundPresetRuntimeBody(snapshot, presetBody);
        }
        eventSource.emit(event_types.OAI_PRESET_SAVED, { data: presetBody, presetName: decision.name });
        // Skip the selector `.trigger('change')` — the card-bound option is
        // already the current selection, and firing change would re-enter
        // onSettingsPresetChange → getSelectedCardBoundBody → re-apply loop.
        // The `triggerUi` flag is intentionally ignored on this branch.
        return;
    }

    await saveOpenAIPresetBody(name, presetBody, triggerUi);
}

function initLogitBiasListSortable(list, preset) {
    ensureSortableHandleClassBatching();
    if (list.sortable('instance') !== undefined) {
        list.sortable('destroy');
    }
    if (!Array.isArray(preset) || preset.length === 0) {
        return;
    }
    list.sortable({
        delay: getSortableDelay(),
        handle: '.drag-handle',
        helper: (_event, ui) => {
            const itemEl = ui?.get?.(0) || ui?.[0];
            const text = itemEl?.querySelector?.('.openai_logit_bias_text')?.value;
            const value = itemEl?.querySelector?.('.openai_logit_bias_value')?.value;
            return buildCompactSortableDragHelper(ui, {
                className: 'logit-bias-drag-helper',
                title: formatLogitBiasDragTitle(text, value),
                fallbackTitle: 'Logit Bias',
            });
        },
        appendTo: resolveSortableAppendTarget(list[0]),
        tolerance: 'pointer',
        forcePlaceholderSize: false,
        placeholder: 'logit-bias-sortable-placeholder',
        cursor: 'grabbing',
        scroll: true,
        scrollSensitivity: 60,
        scrollSpeed: 18,
        start: (_event, ui) => {
            styleCompactSortablePlaceholder(ui);
        },
        stop: function () {
            const order = [];
            list.children().each(function () {
                order.unshift($(this).data('id'));
            });
            preset.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
            console.log('Logit bias reordered:', preset);
            saveSettingsDebounced();
        },
    });
}

function onLogitBiasPresetChange() {
    const value = String($('#openai_logit_bias_preset').find(':selected').val());
    const preset = oai_settings.bias_presets[value];

    if (!Array.isArray(preset)) {
        console.error('Preset not found');
        return;
    }

    oai_settings.bias_preset_selected = value;
    const list = $('.openai_logit_bias_list');
    list.empty();

    for (const entry of preset) {
        if (entry) {
            createLogitBiasListItem(entry);
        }
    }

    initLogitBiasListSortable(list, preset);

    biasCache = undefined;
    saveSettingsDebounced();
}


function createNewLogitBiasEntry() {
    const preset = oai_settings.bias_presets[oai_settings.bias_preset_selected];
    const entry = { id: uuidv4(), text: '', value: 0 };
    preset.push(entry);
    biasCache = undefined;
    createLogitBiasListItem(entry);
    const list = $('.openai_logit_bias_list');
    if (list.sortable('instance') === undefined) {
        initLogitBiasListSortable(list, preset);
    } else {
        list.sortable('refresh');
    }
    saveSettingsDebounced();
}

function createLogitBiasListItem(entry) {
    if (!entry.id) {
        entry.id = uuidv4();
    }
    const id = entry.id;
    const template = $('#openai_logit_bias_template .openai_logit_bias_form').clone();
    template.data('id', id);
    template.find('.openai_logit_bias_text').val(entry.text).on('input', function () {
        entry.text = String($(this).val());
        biasCache = undefined;
        saveSettingsDebounced();
    });
    template.find('.openai_logit_bias_value').val(entry.value).on('input', function () {
        const min = Number($(this).attr('min'));
        const max = Number($(this).attr('max'));
        let value = Number($(this).val());

        if (value < min) {
            $(this).val(min);
            value = min;
        }

        if (value > max) {
            $(this).val(max);
            value = max;
        }

        entry.value = value;
        biasCache = undefined;
        saveSettingsDebounced();
    });
    template.find('.openai_logit_bias_remove').on('click', function () {
        $(this).closest('.openai_logit_bias_form').remove();
        const preset = oai_settings.bias_presets[oai_settings.bias_preset_selected];
        const index = preset.findIndex(item => item.id === id);
        if (index >= 0) {
            preset.splice(index, 1);
        }
        onLogitBiasPresetChange();
    });
    $('.openai_logit_bias_list').prepend(template);
}

async function createNewLogitBiasPreset() {
    const name = await Popup.show.input(t`Preset name:`, null);

    if (!name) {
        return;
    }

    if (name in oai_settings.bias_presets) {
        toastr.error(t`Preset name should be unique.`);
        return;
    }

    oai_settings.bias_preset_selected = name;
    oai_settings.bias_presets[name] = [];

    addLogitBiasPresetOption(name);
    saveSettingsDebounced();
}

function addLogitBiasPresetOption(name) {
    const option = document.createElement('option');
    option.innerText = name;
    option.value = name;
    option.selected = true;

    $('#openai_logit_bias_preset').append(option);
    $('#openai_logit_bias_preset').trigger('change');
}

function onImportPresetClick() {
    $('#openai_preset_import_file').trigger('click');
}

function onLogitBiasPresetImportClick() {
    $('#openai_logit_bias_import_file').trigger('click');
}

async function onPresetImportFileChange(e) {
    const file = e.target.files[0];

    if (!file) {
        return;
    }

    const name = file.name.replace(/\.[^/.]+$/, '');
    const importedFile = await getFileText(file);
    let presetBody;
    e.target.value = '';

    try {
        presetBody = JSON.parse(importedFile);
    } catch (err) {
        toastr.error(t`Invalid file`);
        return;
    }

    if (name in openai_setting_names) {
        const confirm = await callGenericPopup('Preset name already exists. Overwrite?', POPUP_TYPE.CONFIRM);

        if (!confirm) {
            return;
        }
    }

    await eventSource.emit(event_types.OAI_PRESET_IMPORT_READY, { data: presetBody, presetName: name });

    await saveOpenAIPresetBody(name, presetBody, true);
}

async function onExportPresetClick() {
    const currentRef = readSelectedPresetRef({
        selectValue: String($('#settings_preset_openai').val() ?? ''),
        fallbackName: oai_settings?.preset_settings_openai || '',
    });
    const presetName = currentRef?.name ? String(currentRef.name).trim() : '';
    if (!presetName) {
        toastr.error(t`No preset selected`);
        return;
    }

    let preset;
    if (currentRef.origin?.kind === 'character') {
        const ctx = getContext();
        const character = ctx?.characters?.find(c => c && c.avatar === currentRef.origin.avatar);
        if (!character) {
            toastr.error(t`Card no longer available for export`);
            return;
        }
        const hit = getCharacterBoundPreset(character, presetName);
        if (!hit || typeof hit.preset !== 'object') {
            toastr.error(t`Card-bound preset '${presetName}' not found`);
            return;
        }
        preset = hit.preset;
    } else {
        try {
            preset = await ensureOpenAIPresetHydrated(presetName);
        } catch (error) {
            console.error(`Failed to hydrate preset "${presetName}" for export`, error);
            preset = null;
        }
        if (!preset || typeof preset !== 'object') {
            toastr.error(t`Failed to resolve preset for export`);
            return;
        }
    }

    const presetBody = structuredClone(preset);
    // Payload shape mirrors OAI_PRESET_IMPORT_READY (see :6910) —
    // listeners receive `{data, presetName}` and may mutate `data` in
    // place before download. The real slot name (card-bound or global)
    // travels alongside the body so hooks don't have to re-derive it
    // from `oai_settings.preset_settings_openai` (that variable is stale
    // global while a card-bound ghost is selected).
    await eventSource.emit(event_types.OAI_PRESET_EXPORT_READY, { data: presetBody, presetName });
    const presetJsonString = JSON.stringify(presetBody, null, 4);
    const presetFileName = `${presetName}.json`;
    download(presetJsonString, presetFileName, 'application/json');
}

async function onLogitBiasPresetImportFileChange(e) {
    const file = e.target.files[0];

    const isJsonFile = file && (file.type === 'application/json' || file.name.toLowerCase().endsWith('.json'));
    if (!isJsonFile) {
        return;
    }

    const name = file.name.replace(/\.[^/.]+$/, '');
    let importedFile;
    try {
        importedFile = await parseJsonFile(file);
    } catch (error) {
        console.error('Failed to parse logit bias preset file:', error);
        toastr.error(t`Invalid JSON format`);
        return;
    } finally {
        e.target.value = '';
    }

    if (name in oai_settings.bias_presets) {
        toastr.error(t`Preset name should be unique.`);
        return;
    }

    if (!Array.isArray(importedFile)) {
        toastr.error(t`Invalid logit bias preset file.`);
        return;
    }

    const validEntries = [];

    for (const entry of importedFile) {
        if (typeof entry == 'object' && entry !== null) {
            if (Object.hasOwn(entry, 'text') &&
                Object.hasOwn(entry, 'value')) {
                if (!entry.id) {
                    entry.id = uuidv4();
                }
                validEntries.push(entry);
            }
        }
    }

    oai_settings.bias_presets[name] = validEntries;
    oai_settings.bias_preset_selected = name;

    addLogitBiasPresetOption(name);
    saveSettingsDebounced();
}

function onLogitBiasPresetExportClick() {
    if (!oai_settings.bias_preset_selected || Object.keys(oai_settings.bias_presets).length === 0) {
        return;
    }

    const presetJsonString = JSON.stringify(oai_settings.bias_presets[oai_settings.bias_preset_selected], null, 4);
    const presetFileName = `${oai_settings.bias_preset_selected}.json`;
    download(presetJsonString, presetFileName, 'application/json');
}

async function onDeletePresetClick() {
    // 卡绑 ghost 选中态下,oai_settings.preset_settings_openai 保留的是
    // 进入 ghost 前的 stale 全局名。无 guard 时后续 nameToDelete 会指
    // 向那个 stale 全局 preset,/api/presets/delete 会真的删掉磁盘上
    // 用户没打算删的文件(数据破坏级)。这里直接拒绝并提示用户改走
    // "Manage Bound Chat Completion Presets" dialog 显式操作 card 内
    // slot 删除。读 DOM 而非 characterBoundPresetState.active,与
    // #update_oai_preset 的 guard 保持一致 —— 抗回归,不依赖内存字段。
    if (isCharacterBoundPresetOptionSelected()) {
        toastr.error(t`Cannot delete card-bound preset from this button. Use the "Manage Bound Chat Completion Presets" dialog instead.`);
        return;
    }

    const confirm = await callGenericPopup(t`Delete the preset? This action is irreversible and your current settings will be overwritten.`, POPUP_TYPE.CONFIRM);

    if (!confirm) {
        return;
    }

    const nameToDelete = oai_settings.preset_settings_openai;
    if (!nameToDelete) {
        return;
    }

    let value = openai_setting_names[nameToDelete];
    if (Number.isInteger(value) && !peekPresetSlot(openai_settings, value)) {
        try {
            await ensureOpenAIPresetHydrated(nameToDelete);
        } catch (error) {
            console.warn(`Could not hydrate preset "${nameToDelete}" before delete`, error);
        }
        value = openai_setting_names[nameToDelete];
    }

    const storedSlot = Number.isInteger(value) ? peekPresetSlot(openai_settings, value) : null;
    const rawLinkedLorebook = storedSlot?.extensions?.[PRESET_LINKED_LOREBOOK_KEY]
        ?? oai_settings?.extensions?.[PRESET_LINKED_LOREBOOK_KEY]
        ?? null;
    const linkedExtensions = rawLinkedLorebook && typeof rawLinkedLorebook === 'object'
        ? { [PRESET_LINKED_LOREBOOK_KEY]: cloneAsJsonWire(rawLinkedLorebook) }
        : null;

    const { ok, isReadOnly, deleted: deletedNames, undoToken } = await deletePresetsBatch({
        apiId: 'openai',
        names: [nameToDelete],
        undoable: true,
        getHeaders: getRequestHeaders,
        flushPendingSettingsSave,
        reconcileServerSettingsDelta,
        invalidatePresetStateCache,
    });

    if (!ok) {
        if (isReadOnly) {
            toastr.error(t`Storage is currently read-only.`);
        } else {
            toastr.warning(t`Preset was not deleted from server`);
        }
        return;
    }

    if (!deletedNames.length) {
        toastr.warning(t`Preset was not deleted from server`);
        return;
    }

    $(`#settings_preset_openai option[value="${value}"]`).remove();
    delete openai_setting_names[nameToDelete];
    if (Number.isInteger(value)) {
        setPresetSlotHydrated(openai_settings, value, undefined);
    }
    oai_settings.preset_settings_openai = null;
    oai_settings.global_preset_settings_openai = '';
    oai_settings.character_bound_preset_active = false;

    if (Array.isArray(power_user.preset_groups?.openai)) {
        for (const group of power_user.preset_groups.openai) {
            if (Array.isArray(group?.presets)) {
                group.presets = group.presets.filter((name) => name !== nameToDelete);
            }
        }
    }

    if (Object.keys(openai_setting_names).length) {
        oai_settings.preset_settings_openai = Object.keys(openai_setting_names)[0];
        oai_settings.global_preset_settings_openai = oai_settings.preset_settings_openai;
        const newValue = openai_setting_names[oai_settings.preset_settings_openai];
        $(`#settings_preset_openai option[value="${newValue}"]`).prop('selected', true);
        $('#settings_preset_openai').trigger('change');
    }

    try {
        const { getPresetManager } = await import('./preset-manager.js');
        const pm = getPresetManager('openai');
        pm?.rebuildSelectWithGroups?.();
        pm?.emitPresetGroupsChanged?.();
    } catch {
        // Ignore if preset-manager is unavailable in isolated harnesses.
    }

    if (!undoToken) {
        toastr.success(t`Preset deleted`);
        await eventSource.emit(event_types.PRESET_DELETED, { apiId: 'openai', name: nameToDelete });
        await maybeDeleteLinkedLorebookForPresetDeletion({ presetName: nameToDelete, extensions: linkedExtensions });
    } else {
        showUndoToast({
            message: t`Preset deleted`,
            onUndo: async () => {
                try {
                    await flushPendingSettingsSave();
                    const restoreResult = await restoreTrashToken(undoToken, { getRequestHeaders });
                    reconcileServerSettingsDelta(restoreResult.settingsDelta?.operations || []);
                    clearPresetDeleted('openai', nameToDelete);
                    invalidatePresetResourceReads('openai', nameToDelete);
                    invalidatePresetListResourceReads('openai');
                    if (typeof invalidatePresetStateCache === 'function') {
                        await invalidatePresetStateCache({ target: { apiId: 'openai', name: nameToDelete } });
                    }

                    const restoredDoc = await readPresetDocument('openai', nameToDelete);
                    if (restoredDoc) {
                        const existingName = findCanonicalNameInList(Object.keys(openai_setting_names || {}), nameToDelete);
                        if (existingName) {
                            const idx = openai_setting_names[existingName];
                            openai_settings[idx] = mergeStoredOpenAIPreset(
                                peekPresetSlot(openai_settings, idx),
                                structuredClone(restoredDoc),
                            );
                            oai_settings.preset_settings_openai = existingName;
                            oai_settings.global_preset_settings_openai = existingName;
                            oai_settings.character_bound_preset_active = false;
                            $(`#settings_preset_openai option[value="${idx}"]`).prop('selected', true);
                            $('#settings_preset_openai').trigger('change');
                        } else {
                            openai_settings.push(structuredClone(restoredDoc));
                            const newIdx = openai_settings.length - 1;
                            openai_setting_names[nameToDelete] = newIdx;
                            const option = document.createElement('option');
                            option.value = String(newIdx);
                            option.innerText = nameToDelete;
                            option.selected = true;
                            oai_settings.preset_settings_openai = nameToDelete;
                            oai_settings.global_preset_settings_openai = nameToDelete;
                            oai_settings.character_bound_preset_active = false;
                            $('#settings_preset_openai').append(option).trigger('change');
                        }
                    }

                    try {
                        const { getPresetManager } = await import('./preset-manager.js');
                        const pm = getPresetManager('openai');
                        pm?.rebuildSelectWithGroups?.();
                        pm?.emitPresetGroupsChanged?.();
                    } catch {
                        // Ignore if preset-manager is unavailable in isolated harnesses.
                    }

                    saveSettingsDebounced(0, { directSave: true });
                } catch (error) {
                    console.error('Failed to restore deleted OpenAI preset', error);
                    if (error?.status === 409 || error?.code === 'restore_collision') {
                        const conflictName = String(error?.conflicts?.[0]?.target || error?.conflicts?.[0]?.name || '');
                        toastr.error(
                            conflictName
                                ? t`Cannot undo deletion because ${conflictName} already exists.`
                                : t`Cannot undo deletion because a target with the same name already exists.`,
                        );
                    } else if (error?.status === 404 || error?.code === 'trash_not_found') {
                        toastr.error(t`Undo window expired or deleted data is no longer available.`);
                    } else if (error?.status === 503 || error?.code === 'storage_read_only') {
                        toastr.error(t`Storage is currently read-only.`);
                    } else {
                        toastr.error(t`Failed to restore preset.`);
                    }
                }
            },
            onCommit: async () => {
                try {
                    await commitTrashToken(undoToken, { getRequestHeaders });
                } catch (error) {
                    console.warn('Failed to commit deleted OpenAI preset trash token', error);
                }
                await eventSource.emit(event_types.PRESET_DELETED, { apiId: 'openai', name: nameToDelete });
                await maybeDeleteLinkedLorebookForPresetDeletion({ presetName: nameToDelete, extensions: linkedExtensions });
            },
        });
    }

    saveSettingsDebounced(0, { directSave: true });
}

async function onLogitBiasPresetDeleteClick() {
    const value = await callGenericPopup(t`Delete the preset?`, POPUP_TYPE.CONFIRM);

    if (!value) {
        return;
    }

    $(`#openai_logit_bias_preset option[value="${oai_settings.bias_preset_selected}"]`).remove();
    delete oai_settings.bias_presets[oai_settings.bias_preset_selected];
    oai_settings.bias_preset_selected = null;

    if (Object.keys(oai_settings.bias_presets).length) {
        oai_settings.bias_preset_selected = Object.keys(oai_settings.bias_presets)[0];
        $(`#openai_logit_bias_preset option[value="${oai_settings.bias_preset_selected}"]`).prop('selected', true);
        $('#openai_logit_bias_preset').trigger('change');
    }

    biasCache = undefined;
    saveSettingsDebounced();
}

function getComparableOpenAIPresetBody(presetBody, fallbackSettings = oai_settings) {
    const excludedKeys = new Set(['extensions']);
    const comparable = {};
    const normalizedPresetBody = presetBody && typeof presetBody === 'object' ? presetBody : {};

    for (const [presetKey, [, settingKey, , isConnection]] of Object.entries(settingsToUpdate)) {
        if (isConnection || excludedKeys.has(presetKey)) {
            continue;
        }

        if (normalizedPresetBody[presetKey] !== undefined) {
            comparable[presetKey] = normalizedPresetBody[presetKey];
        } else {
            comparable[presetKey] = fallbackSettings?.[settingKey];
        }
    }

    return comparable;
}

function canonicalizeComparableOpenAIPresetValue(value) {
    if (Array.isArray(value)) {
        return value.map(canonicalizeComparableOpenAIPresetValue);
    }
    if (value && typeof value === 'object' && value.constructor === Object) {
        const canonical = {};
        for (const key of Object.keys(value).sort()) {
            canonical[key] = canonicalizeComparableOpenAIPresetValue(value[key]);
        }
        return canonical;
    }
    return value;
}

function normalizePromptEntryForUnsavedCheck(prompt, index) {
    const source = prompt && typeof prompt === 'object' ? prompt : {};
    const normalizedIdentifier = String(source.identifier ?? '').trim();

    const normalizeNumber = (value, fallback) => {
        const numericValue = Number(value);
        return Number.isFinite(numericValue) ? numericValue : fallback;
    };

    const normalizedTriggers = Array.isArray(source.injection_trigger)
        ? Array.from(new Set(source.injection_trigger.map(trigger => String(trigger))))
            .sort((a, b) => a.localeCompare(b))
        : [];

    return {
        identifier: normalizedIdentifier,
        name: String(source.name ?? ''),
        role: String(source.role ?? ''),
        content: String(source.content ?? ''),
        system_prompt: Boolean(source.system_prompt),
        marker: Boolean(source.marker),
        injection_position: normalizeNumber(source.injection_position, 0),
        injection_depth: normalizeNumber(source.injection_depth, 4),
        injection_order: normalizeNumber(source.injection_order, 100),
        injection_trigger: normalizedTriggers,
        attach_role: String(source.attach_role ?? 'user'),
        attach_index: normalizeNumber(source.attach_index, 1),
        attach_side: String(source.attach_side ?? 'end'),
        forbid_overrides: Boolean(source.forbid_overrides),
        plugin_extra: Boolean(source.plugin_extra),
        extension: Boolean(source.extension),
        _index: index,
    };
}

function normalizePromptsForUnsavedCheck(prompts) {
    if (!Array.isArray(prompts)) {
        return [];
    }

    const defaultPrompts = Array.isArray(chatCompletionDefaultPrompts?.prompts)
        ? chatCompletionDefaultPrompts.prompts
        : [];
    const effectivePrompts = prompts.length === 0
        ? defaultPrompts
        : [
            ...prompts,
            ...defaultPrompts.filter(defaultPrompt =>
                typeof defaultPrompt?.identifier === 'string'
                && defaultPrompt.identifier.length > 0
                && !prompts.some(prompt => prompt?.identifier === defaultPrompt.identifier),
            ),
        ];

    return effectivePrompts
        .map((prompt, index) => normalizePromptEntryForUnsavedCheck(prompt, index))
        .filter(prompt => prompt.identifier.length > 0)
        .sort((a, b) => {
            const byIdentifier = a.identifier.localeCompare(b.identifier);
            if (byIdentifier !== 0) {
                return byIdentifier;
            }
            return a._index - b._index;
        })
        .map(({ _index, ...prompt }) => prompt);
}

function normalizePromptOrderForUnsavedCheck(promptOrder) {
    if (!Array.isArray(promptOrder)) {
        return [];
    }

    return promptOrder
        .map((entry, index) => {
            const source = entry && typeof entry === 'object' ? entry : {};
            const characterId = String(source.character_id ?? '').trim();
            const normalizedOrder = Array.isArray(source.order)
                ? source.order
                    .map(item => ({
                        identifier: String(item?.identifier ?? '').trim(),
                        enabled: Boolean(item?.enabled),
                    }))
                    .filter(item => item.identifier.length > 0)
                : [];

            return {
                character_id: characterId,
                order: normalizedOrder,
                _index: index,
            };
        })
        .filter(entry => entry.character_id.length > 0)
        .sort((a, b) => {
            const byCharacter = a.character_id.localeCompare(b.character_id);
            if (byCharacter !== 0) {
                return byCharacter;
            }
            return a._index - b._index;
        })
        .map(({ _index, ...entry }) => entry);
}

function normalizeComparableOpenAIPresetBodyTypes(body) {
    const source = body && typeof body === 'object' ? body : {};
    const normalized = {};

    for (const [presetKey, [, settingKey, isCheckbox]] of Object.entries(settingsToUpdate)) {
        if (!(presetKey in source)) {
            continue;
        }

        const value = source[presetKey];
        if (presetKey === 'prompts') {
            normalized[presetKey] = normalizePromptsForUnsavedCheck(value);
            continue;
        }
        if (presetKey === 'prompt_order') {
            normalized[presetKey] = normalizePromptOrderForUnsavedCheck(value);
            continue;
        }
        if (isCheckbox) {
            normalized[presetKey] = Boolean(value);
            continue;
        }

        const currentValue = oai_settings?.[settingKey];
        if (typeof currentValue === 'number') {
            const numericValue = Number(value);
            normalized[presetKey] = Number.isFinite(numericValue) ? numericValue : value;
            continue;
        }

        if (typeof currentValue === 'string' && value !== null && value !== undefined && typeof value !== 'string') {
            normalized[presetKey] = String(value);
            continue;
        }

        normalized[presetKey] = value;
    }

    return normalized;
}

export function areComparableOpenAIPresetBodiesEqual(leftPresetBody, rightPresetBody) {
    const leftComparableBody = getComparableOpenAIPresetBody(leftPresetBody);
    const rightComparableBody = getComparableOpenAIPresetBody(rightPresetBody);
    const canonicalLeft = canonicalizeComparableOpenAIPresetValue(normalizeComparableOpenAIPresetBodyTypes(leftComparableBody));
    const canonicalRight = canonicalizeComparableOpenAIPresetValue(normalizeComparableOpenAIPresetBodyTypes(rightComparableBody));
    return JSON.stringify(canonicalLeft) === JSON.stringify(canonicalRight);
}

function hasUnsavedOpenAIPresetChanges(presetName, options) {
    return hasUnsavedOpenAIPresetChangesImpl(presetName, options, {
        openaiSettingNames: openai_setting_names,
        openaiSettings: openai_settings,
        oaiSettings: oai_settings,
        getChatCompletionPreset,
        areComparableOpenAIPresetBodiesEqual,
    });
}

async function confirmOpenAIPresetSwitch(presetNameBefore) {
    const popupResult = await callGenericPopup(
        `${t`You have unsaved changes in the current preset.`}\n${String(presetNameBefore || '')}`,
        POPUP_TYPE.CONFIRM,
        '',
        {
            okButton: t`Save and switch preset`,
            cancelButton: t`Discard and switch preset`,
            customButtons: [{ text: t`Cancel`, result: POPUP_RESULT.CANCELLED, appendAtEnd: true }],
        },
    );

    if (popupResult === POPUP_RESULT.CANCELLED || popupResult === null) {
        return false;
    }

    if (popupResult === POPUP_RESULT.AFFIRMATIVE) {
        await saveOpenAIPreset(presetNameBefore, oai_settings, false);
    }

    return true;
}

/**
 * Promise that resolves when the most recently started preset application has fully completed.
 * The change handler defers the actual apply behind an event emission, so programmatic preset
 * switches (e.g. /preset, connection profiles) must await this to sequence follow-up commands
 * such as /api and /model correctly.
 * @type {Promise<void>}
 */
let presetApplicationPromise = Promise.resolve();
let presetSwitchQueueDepth = 0;

/**
 * Gets a promise that resolves when the currently pending preset application completes.
 * @returns {Promise<void>} Promise that resolves when the preset is fully applied.
 */
export function getPresetApplicationPromise() {
    return presetApplicationPromise;
}

function getCachedOpenAIPresetClone(presetName) {
    const rawName = String(presetName ?? '');
    const canonical = (openai_setting_names && Object.prototype.hasOwnProperty.call(openai_setting_names, rawName))
        ? rawName
        : (resolveExistingOpenAIPresetName(rawName) || rawName);
    const idx = openai_setting_names?.[canonical];
    const entry = Number.isInteger(idx) ? peekPresetSlot(openai_settings, idx) : null;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        return structuredClone(entry);
    }
    return null;
}

export async function ensureOpenAIPresetHydrated(presetName, { signal } = {}) {
    const rawName = String(presetName ?? '');
    const requested = rawName.trim();
    if (!requested || isCurrentPresetSentinel(requested)) {
        return null;
    }
    if (isAnyBuiltinPresetRefSyntax(requested)) {
        return await ensureBuiltinPresetLoaded(requested, { signal });
    }

    const canonicalBefore = (openai_setting_names && Object.prototype.hasOwnProperty.call(openai_setting_names, rawName))
        ? rawName
        : (resolveExistingOpenAIPresetName(rawName) || rawName);
    const existingIdx = openai_setting_names?.[canonicalBefore];
    const existingBody = Number.isInteger(existingIdx) ? peekPresetSlot(openai_settings, existingIdx) : null;
    if (existingBody && typeof existingBody === 'object' && !Array.isArray(existingBody)) {
        return existingBody;
    }

    const fetched = await readPresetDocument('openai', canonicalBefore, { signal });
    if (!fetched || typeof fetched !== 'object' || Array.isArray(fetched)) {
        throw new Error(`Preset "${canonicalBefore}" payload is not a JSON object`);
    }

    const canonicalAfter = (openai_setting_names && Object.prototype.hasOwnProperty.call(openai_setting_names, canonicalBefore))
        ? canonicalBefore
        : (resolveExistingOpenAIPresetName(canonicalBefore) || canonicalBefore);
    let idx = openai_setting_names?.[canonicalAfter];
    if (!Number.isInteger(idx)) {
        openai_settings.push(structuredClone(fetched));
        idx = openai_settings.length - 1;
        openai_setting_names[canonicalAfter] = idx;
    } else {
        const current = peekPresetSlot(openai_settings, idx);
        if (!current || typeof current !== 'object' || Array.isArray(current)) {
            openai_settings[idx] = structuredClone(fetched);
        }
    }
    syncOpenAIPresetSelectOptionValues();
    return openai_settings[idx];
}

async function resolveHydratedOpenAIPresetByName(presetName) {
    const existing = getCachedOpenAIPresetClone(presetName);
    if (existing) {
        return { ok: true, preset: existing };
    }

    try {
        const hydrated = await ensureOpenAIPresetHydrated(presetName);
        if (!hydrated || typeof hydrated !== 'object' || Array.isArray(hydrated)) {
            throw new Error(`Preset "${presetName}" payload is not a JSON object`);
        }
        return { ok: true, preset: structuredClone(hydrated) };
    } catch (error) {
        return { ok: false, error };
    }
}

// Load OpenAI preset settings
function onSettingsPresetChange(event) {
    const isUserInitiated = Boolean(event?.originalEvent);
    const requestedSelectValue = String($('#settings_preset_openai').val() ?? '');
    const requestedOption = $('#settings_preset_openai').find(':selected');
    const requestedUsingCharacterBound = requestedOption.attr('data-luker-char-bound') === '1';
    const rawRequestedOptionText = String(requestedOption.text() || '');
    const requestedPresetName = (!requestedUsingCharacterBound
        && openai_setting_names
        && Object.prototype.hasOwnProperty.call(openai_setting_names, rawRequestedOptionText))
        ? rawRequestedOptionText
        : rawRequestedOptionText.replace(/^[\u00A0]+/, '');

    if (!requestedUsingCharacterBound && !requestedPresetName.trim()) {
        return presetApplicationPromise;
    }

    // If an earlier preset switch is still in flight, keep the DOM <select>
    // aligned with the currently committed preset until this queued switch's
    // turn arrives.
    if (presetSwitchQueueDepth > 0 && lastOpenAIPresetSelectValue) {
        setOpenAIPresetSelectValueSilently(lastOpenAIPresetSelectValue);
    }

    presetSwitchQueueDepth += 1;
    const nextApplication = presetApplicationPromise
        .catch(() => {})
        .then(async () => {
            const presetNameBefore = oai_settings.preset_settings_openai;
            const previousSelectValue = lastOpenAIPresetSelectValue;
            const previousGlobalPresetName = getStoredGlobalOpenAIPresetName();
            const wasCharacterBoundPreset = Boolean(decodeCardBoundOptionValue(previousSelectValue));

            await flushPreviousCardBoundPresetBeforeSwitch({
                previousSelectValue,
                requestedSelectValue,
                hasOptionValue: (value) => $('#settings_preset_openai').find(`option[value="${CSS.escape(value)}"]`).length > 0,
                holdSelectValue: setOpenAIPresetSelectValueSilently,
                flushPendingSettingsSave,
                decodeCardBoundOptionValue,
            });

            const needsUnsavedConfirm = isUserInitiated
                && !wasCharacterBoundPreset
                && Boolean(presetNameBefore)
                && (requestedUsingCharacterBound || requestedPresetName !== presetNameBefore)
                && hasUnsavedOpenAIPresetChanges(presetNameBefore, { selectValue: previousSelectValue });

            let preset = requestedUsingCharacterBound
                ? structuredClone(characterBoundPresetState.runtimeOptions.get(requestedSelectValue)?.body || null)
                : getCachedOpenAIPresetClone(requestedPresetName);

            // Hold #settings_preset_openai on the committed selection across any
            // async confirmation dialog or lazy network hydration so callers
            // reading PresetManager.getSelectedPresetName() never observe a
            // split-brain preset name before oai_settings has been updated.
            if ((needsUnsavedConfirm || !preset) && previousSelectValue) {
                setOpenAIPresetSelectValueSilently(previousSelectValue);
            }

            if (needsUnsavedConfirm) {
                try {
                    const shouldSwitch = await confirmOpenAIPresetSwitch(presetNameBefore);
                    if (!shouldSwitch) {
                        if (previousSelectValue) {
                            setOpenAIPresetSelectValueSilently(previousSelectValue);
                        }
                        return;
                    }
                } catch (error) {
                    console.error('Failed to resolve unsaved preset switch confirmation', error);
                    if (previousSelectValue) {
                        setOpenAIPresetSelectValueSilently(previousSelectValue);
                    }
                    return;
                }
            }

            if (!requestedUsingCharacterBound && (!preset || typeof preset !== 'object')) {
                const resolved = await resolveHydratedOpenAIPresetByName(requestedPresetName);
                if (!resolved.ok || !resolved.preset || typeof resolved.preset !== 'object') {
                    const detail = resolved.error?.message || String(resolved.error || 'empty preset payload');
                    console.error(`Failed to load chat completion preset "${requestedPresetName}":`, resolved.error);
                    toastr.error(`${t`Failed to load preset`} "${requestedPresetName}": ${detail}`);
                    if (previousSelectValue) {
                        setOpenAIPresetSelectValueSilently(previousSelectValue);
                    }
                    return;
                }
                preset = resolved.preset;
            }

            if (!preset || typeof preset !== 'object') {
                const message = `Failed to load chat completion preset "${requestedPresetName}": missing preset body`;
                console.error(message);
                toastr.error(`${t`Failed to load preset`} "${requestedPresetName}"`);
                if (previousSelectValue) {
                    setOpenAIPresetSelectValueSilently(previousSelectValue);
                }
                return;
            }

            const canonicalGlobalName = !requestedUsingCharacterBound
                ? (resolveExistingOpenAIPresetName(requestedPresetName) || requestedPresetName)
                : '';
            const resolvedIndex = !requestedUsingCharacterBound
                ? openai_setting_names?.[canonicalGlobalName]
                : undefined;
            const committedSelectValue = requestedUsingCharacterBound
                ? requestedSelectValue
                : (Number.isInteger(resolvedIndex) ? String(resolvedIndex) : requestedSelectValue);

            setOpenAIPresetSelectValueSilently(committedSelectValue);
            lastOpenAIPresetSelectValue = committedSelectValue;

            oai_settings.preset_settings_openai = requestedPresetName;
            if (requestedUsingCharacterBound) {
                oai_settings.character_bound_preset_active = true;
            } else {
                oai_settings.global_preset_settings_openai = requestedPresetName;
                oai_settings.character_bound_preset_active = false;
            }
            if (isUserInitiated || requestedUsingCharacterBound) {
                characterBoundPresetState.legacyDefaultApplied = false;
            }
            updateCharacterBoundPresetBadge(requestedUsingCharacterBound);
            updateCharacterBoundPresetActiveState({
                state: characterBoundPresetState,
                usingCharacterBoundPreset: requestedUsingCharacterBound,
                oaiSettingsPresetName: previousGlobalPresetName,
                resolveExistingOpenAIPresetName,
            });

            migrateChatCompletionSettings(preset);

            const updateInput = (selector, value) => $(selector).val(value);
            const updateCheckbox = (selector, value) => $(selector).prop('checked', value);

            try {
                await eventSource.emit(event_types.OAI_PRESET_CHANGED_BEFORE, {
                    preset: preset,
                    presetName: requestedPresetName,
                    settingsToUpdate: settingsToUpdate,
                    settings: oai_settings,
                    savePreset: saveOpenAIPreset,
                    presetNameBefore: presetNameBefore,
                });
            } finally {
                for (const [key, [selector, setting, isCheckbox, isConnection]] of Object.entries(settingsToUpdate)) {
                    if (isConnectionProfileOnlyPresetField(key)) {
                        continue;
                    }
                    if (isConnection) {
                        // Luker decouples chat-completion presets from API connection/profile state.
                        continue;
                    }

                    // Extensions don't need UI updates and shouldn't fallback to current settings
                    if (key === 'extensions') {
                        oai_settings.extensions = preset.extensions || {};
                        continue;
                    }

                    if (preset[key] !== undefined) {
                        oai_settings[setting] = preset[key];
                        if (key !== setting) {
                            oai_settings[key] = preset[key];
                        }

                        if (!selector || selector === '#NULL_SELECTOR') {
                            continue;
                        }

                        if (isCheckbox) {
                            updateCheckbox(selector, preset[key]);
                        } else {
                            updateInput(selector, preset[key]);
                        }
                    }
                }
                syncLiveReasoningEffortFromPreset(preset);
                syncLukerSelectsIn(document.getElementById('rm_api_block'));

                // These cannot be changed via preset if unbound to connection
                if (oai_settings.bind_preset_to_connection) {
                    $('#chat_completion_source').trigger('change');
                    $('#openrouter_providers_chat').trigger('change');
                    $('#openrouter_quantizations_chat').trigger('change');
                    $('#nanogpt_provider').trigger('change');
                }

                await syncOpenAIPresetUiAfterApply();
                if (requestedUsingCharacterBound) {
                    const activeEntry = characterBoundPresetState.runtimeOptions.get(committedSelectValue);
                    if (activeEntry) {
                        activeEntry.appliedBody = cloneAsJsonWire(
                            stripOpenAIConnectionFieldsFromPreset(getChatCompletionPreset(oai_settings, { includeConnectionFields: false })),
                        );
                    }
                }
                saveSettingsDebounced(0, { directSave: true });
                await eventSource.emit(event_types.OAI_PRESET_CHANGED_AFTER);
                await eventSource.emit(event_types.PRESET_CHANGED, { apiId: 'openai', name: requestedPresetName });
            }
        })
        .finally(() => {
            presetSwitchQueueDepth = Math.max(0, presetSwitchQueueDepth - 1);
        });

    presetApplicationPromise = nextApplication;
    return nextApplication;
}

/**
 * Get the maximum context size for a source/model via the unified capability table
 * and dynamic model list metadata.
 * @param {string} source Chat completion source
 * @param {string} model Model identifier
 * @param {boolean} isUnlocked Whether context limits are unlocked
 * @param {number} [defaultWindow] Fallback context window when neither dynamic list nor table specifies one
 * @returns {number} Maximum context size in tokens
 */
function getCapabilityMaxContext(source, model, isUnlocked, defaultWindow = max_128k) {
    if (isUnlocked) {
        return unlocked_max;
    }

    return resolveModelContextWindow(model, {
        source,
        modelList: model_list,
        defaultWindow,
    });
}

/**
 * Get the maximum temperature for Gemini models based on model identifier and optional model list.
 * @param {string} model Model identifier
 * @returns {number} Maximum temperature for Gemini models
 */
function getGeminiMaxTemp(model) {
    if (Array.isArray(model_list) && model_list.length > 0) {
        const temp = model_list.find((record) => record.id === model)?.maxTemperature;
        if (Number.isFinite(temp) && temp > 0) {
            return temp;
        }
    }

    return resolveModelCapabilities(model, { source: chat_completion_sources.MAKERSUITE }).bounds.temperature?.max ?? 2.0;
}

/**
 * Get the maximum context size for the Mistral model
 * @param {string} model Model identifier
 * @param {boolean} isUnlocked Whether context limits are unlocked
 * @returns {number} Maximum context size in tokens
 */
function getMistralMaxContext(model, isUnlocked) {
    return getCapabilityMaxContext(chat_completion_sources.MISTRALAI, model, isUnlocked, max_32k);
}

/**
 * Get the maximum context size for the SiliconFlow model
 * @param {string} model Model identifier
 * @param {boolean} isUnlocked Whether context limits are unlocked
 * @returns {number} Maximum context size in tokens
 */
function getSiliconflowMaxContext(model, isUnlocked) {
    if (isUnlocked) {
        return unlocked_max;
    }

    const contextMap = {
        'baidu/ERNIE-4.5-300B-A47B': max_128k,
        'ByteDance-Seed/Seed-OSS-36B-Instruct': max_256k,
        'deepseek-ai/DeepSeek-R1': max_128k,
        'deepseek-ai/DeepSeek-V3': max_128k,
        'deepseek-ai/DeepSeek-V3.1': max_128k,
        'deepseek-ai/DeepSeek-V3.1-Terminus': max_128k,
        'deepseek-ai/DeepSeek-V3.2-Exp': max_128k,
        'deepseek-ai/deepseek-vl2': max_4k,
        'inclusionAI/Ling-1T': max_128k,
        'inclusionAI/Ling-flash-2.0': max_128k,
        'inclusionAI/Ling-mini-2.0': max_128k,
        'inclusionAI/Ring-1T': max_128k,
        'inclusionAI/Ring-flash-2.0': max_128k,
        'meta-llama/Llama-3.3-70B-Instruct': max_32k,
        'meta-llama/Meta-Llama-3.1-8B-Instruct': max_32k,
        'MiniMaxAI/MiniMax-M1-80k': max_128k,
        'MiniMaxAI/MiniMax-M2': max_128k,
        'moonshotai/Kimi-K2-Instruct': max_128k,
        'moonshotai/Kimi-K2-Instruct-0905': max_256k,
        'moonshotai/Kimi-K2-Thinking': max_256k,
        'openai/gpt-oss-120b': max_128k,
        'openai/gpt-oss-20b': max_128k,
        'Qwen/Qwen3-235B-A22B-Instruct-2507': max_256k,
        'Qwen/Qwen3-235B-A22B-Thinking-2507': max_256k,
        'Qwen/Qwen3-30B-A3B-Instruct-2507': max_256k,
        'Qwen/Qwen3-30B-A3B-Thinking-2507': max_256k,
        'Qwen/Qwen3-VL-235B-A22B-Instruct': max_256k,
        'Qwen/Qwen3-VL-235B-A22B-Thinking': max_256k,
        'Qwen/Qwen3-VL-30B-A3B-Instruct': max_256k,
        'Qwen/Qwen3-VL-30B-A3B-Thinking': max_256k,
        'Qwen/Qwen3-VL-32B-Instruct': max_256k,
        'Qwen/Qwen3-VL-32B-Thinking': max_256k,
        'Qwen/Qwen3-VL-8B-Instruct': max_256k,
        'Qwen/Qwen3-VL-8B-Thinking': max_256k,
        'stepfun-ai/step3': max_64k,
        'tencent/Hunyuan-A13B-Instruct': max_128k,
        'zai-org/GLM-4.5': max_128k,
        'zai-org/GLM-4.5-Air': max_128k,
        'zai-org/GLM-4.5V': max_64k,
        'zai-org/GLM-4.6': max_200k,
    };

    // Return context size if model found, otherwise default to 32k
    return Object.entries(contextMap).find(([key]) => model.includes(key))?.[1] || max_32k;
}

/**
 * Get the maximum context size for the Fireworks model
 * @param {string} model Model identifier
 * @param {boolean} isUnlocked Whether context limits are unlocked
 * @returns {number} Maximum context size in tokens
 */
function getFireworksMaxContext(model, isUnlocked) {
    if (isUnlocked) {
        return unlocked_max;
    }

    // First check if model info is available from model_list
    if (Array.isArray(model_list) && model_list.length > 0) {
        const modelInfo = model_list.find((record) => record.id === model);
        if (modelInfo?.context_length) {
            return modelInfo.context_length;
        }
        if (modelInfo?.context_window) {
            return modelInfo.context_window;
        }
    }

    return max_32k;
}

/**
 * Get the maximum context size for the Chutes model
 * @param {string} model Model identifier
 * @param {boolean} isUnlocked Whether context limits are unlocked
 * @returns {number} Maximum context size in tokens
 */
function getChutesMaxContext(model, isUnlocked) {
    if (isUnlocked) {
        return unlocked_max;
    }

    if (Array.isArray(model_list)) {
        const modelInfo = model_list.find(m => m.id === model);
        if (modelInfo?.context_length) {
            return modelInfo.context_length;
        }
    }
    return max_8k;
}

/**
 * Get the maximum context size for the ElectronHub model
 * @param {string} model Model identifier
 * @param {boolean} isUnlocked Whether context limits are unlocked
 * @returns {number} Maximum context size in tokens
 */
function getElectronHubMaxContext(model, isUnlocked) {
    if (isUnlocked) {
        return unlocked_max;
    }

    if (Array.isArray(model_list)) {
        const modelInfo = model_list.find(m => m.id === model);
        if (modelInfo?.tokens) {
            return modelInfo.tokens;
        }
    }
    return max_128k;
}

/**
 * Get the maximum context size for the NanoGPT model
 * @param {string} model Model identifier
 * @param {boolean} isUnlocked Whether context limits are unlocked
 * @returns {number} Maximum context size in tokens
 */
function getNanoGptMaxContext(model, isUnlocked) {
    if (isUnlocked) {
        return unlocked_max;
    }

    if (Array.isArray(model_list)) {
        const modelInfo = model_list.find(m => m.id === model);
        if (modelInfo?.context_length) {
            return modelInfo.context_length;
        }
    }

    return max_128k;
}

async function onModelChange(_event, data) {
    biasCache = undefined;
    let value = String($(this).val() || '');

    // Skip setting the context size for sources that get it from external APIs
    const hasModelsLoaded = Array.isArray(model_list) && model_list.length > 0;
    const isSourceSync = Boolean(data?.sourceSync);

    if ($(this).is('#model_openai_select')) {
        console.log('OpenAI model picked from list:', value);
        if (value) {
            $('#openai_model_id').val(value).trigger('input');
        }
        $('#openai_token_limit_parameter').prop('disabled', textCompletionModels.includes(value));
    }

    if ($(this).is('#model_openrouter_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null OR model selected. Ignoring.');
            return;
        }

        console.log('OpenRouter model changed to', value);
        oai_settings.openrouter_model = value;
        syncOpenRouterProvidersForModel(value, '#openrouter_providers_chat');
    }

    if ($(this).is('#model_ai21_select')) {
        if (value === '' || value.startsWith('j2-')) {
            value = 'jamba-large';
            $('#model_ai21_select').val(value);
            syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('model_ai21_select')));
        }

        console.log('AI21 model changed to', value);
        oai_settings.ai21_model = value;
    }

    if ($(this).is('#model_google_select')) {
        if (!value) {
            console.debug('Null Google model selected. Ignoring.');
            return;
        }

        console.log('Google model picked from list:', value);
        $('#google_model_id').val(value).trigger('input');
    }

    if ($(this).is('#model_vertexai_select')) {
        if (!value) {
            console.debug('Null Vertex AI model selected. Ignoring.');
            return;
        }
        console.log('Vertex AI model picked from list:', value);
        $('#vertexai_model_id').val(value).trigger('input');
    }

    if ($(this).is('#model_mistralai_select')) {
        if (!value) {
            console.debug('Null MistralAI model selected. Ignoring.');
            return;
        }
        console.log('MistralAI model picked from list:', value);
        $('#mistralai_model_id').val(value).trigger('input');
    }

    if ($(this).is('#model_cohere_select')) {
        console.log('Cohere model changed to', value);
        oai_settings.cohere_model = value;
    }

    if ($(this).is('#model_perplexity_select')) {
        console.log('Perplexity model changed to', value);
        oai_settings.perplexity_model = value;
    }

    if ($(this).is('#model_groq_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null Groq model selected. Ignoring.');
            return;
        }
        console.log('Groq model changed to', value);
        oai_settings.groq_model = value;
    }

    if ($(this).is('#model_responses_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null OpenAI Responses model selected. Ignoring.');
            return;
        }
        console.log('OpenAI Responses model changed to', value);
        if (isChatGPTPlanSettings(oai_settings)) {
            if (!model_list.some(model => model.id === value)) {
                $('#model_responses_select').val(oai_settings.openai_responses_model);
                return;
            }
            oai_settings.openai_responses_model = value;
            responsesModeModels.set('chatgpt', value);
        } else {
            oai_settings.openai_responses_model = value;
            responsesModeModels.set('api_key', value);
        }
    }

    if ($(this).is('#model_siliconflow_select')) {
        if (!value) {
            console.debug('Null SiliconFlow model selected. Ignoring.');
            return;
        }
        console.log('SiliconFlow model changed to', value);
        oai_settings.siliconflow_model = value;
    }

    if ($(this).is('#model_minimax_select')) {
        if (!value) {
            console.debug('Null MiniMax model selected. Ignoring.');
            return;
        }
        console.log('MiniMax model changed to', value);
        oai_settings.minimax_model = value;
    }

    if ($(this).is('#model_electronhub_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null ElectronHub model selected. Ignoring.');
            return;
        }
        console.log('ElectronHub model changed to', value);
        oai_settings.electronhub_model = value;
    }

    if ($(this).is('#model_chutes_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null Chutes model selected. Ignoring.');
            return;
        }
        console.log('Chutes model changed to', value);
        oai_settings.chutes_model = value;
    }

    if ($(this).is('#model_nanogpt_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null NanoGPT model selected. Ignoring.');
            return;
        }

        console.log('NanoGPT model changed to', value);
        oai_settings.nanogpt_model = value;
        syncNanoGptProvidersForModel(value, '#nanogpt_provider');
    }

    if ($(this).is('#model_deepseek_select')) {
        if (!value) {
            console.debug('Null DeepSeek model selected. Ignoring.');
            return;
        }

        console.log('DeepSeek model picked from list:', value);
        $('#deepseek_model_id').val(value).trigger('input');
    }

    if (value && $(this).is('#model_custom_select') && value !== oai_settings.custom_model) {
        console.log('Custom model picked from list:', value);
        $('#custom_model_id').val(value).trigger('input');
    }

    if (value && $(this).is('#model_claude_select')) {
        console.log('Claude model picked from list:', value);
        $('#claude_model_id').val(value).trigger('input');
    }

    if (value && $(this).is('#model_pollinations_select')) {
        console.log('Pollinations model changed to', value);
        oai_settings.pollinations_model = value;
    }

    if ($(this).is('#model_aimlapi_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null AI/ML model selected. Ignoring.');
            return;
        }
        console.log('AI/ML model changed to', value);
        oai_settings.aimlapi_model = value;
    }

    if ($(this).is('#model_xai_select')) {
        if (!value) {
            console.debug('Null XAI model selected. Ignoring.');
            return;
        }
        console.log('XAI model picked from list:', value);
        $('#xai_model_id').val(value).trigger('input');
    }

    if ($(this).is('#model_moonshot_select')) {
        if (!value) {
            console.debug('Null Moonshot model selected. Ignoring.');
            return;
        }
        console.log('Moonshot model picked from list:', value);
        $('#moonshot_model_id').val(value).trigger('input');
    }

    if ($(this).is('#model_fireworks_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null Fireworks model selected. Ignoring.');
            return;
        }
        console.log('Fireworks model changed to', value);
        oai_settings.fireworks_model = value;
    }

    if ($(this).is('#azure_openai_model')) {
        if (!value) {
            console.debug('Null Azure OpenAI model selected. Ignoring.');
            return;
        }
        oai_settings.azure_openai_model = value;
    }

    if ($(this).is('#model_zai_select')) {
        if (!value) {
            console.debug('Null ZAI model selected. Ignoring.');
            return;
        }
        console.log('ZAI model picked from list:', value);
        $('#zai_model_id').val(value).trigger('input');
    }

    if ($(this).is('#model_workers_ai_select')) {
        if (!value || (isSourceSync && !hasModelsLoaded)) {
            console.debug('Null Workers AI model selected. Ignoring.');
            return;
        }
        console.log('Workers AI model changed to', value);
        oai_settings.workers_ai_model = value;
    }

    if ([chat_completion_sources.MAKERSUITE, chat_completion_sources.VERTEXAI].includes(oai_settings.chat_completion_source)) {
        const contextSize = getCapabilityMaxContext(oai_settings.chat_completion_source, value, oai_settings.max_context_unlocked, max_128k);
        const maxTemp = getGeminiMaxTemp(value);
        $('#openai_max_context').attr('max', contextSize);
        oai_settings.temp_openai = Math.min(maxTemp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', maxTemp).val(oai_settings.temp_openai).trigger('input');
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.OPENROUTER) {
        if (oai_settings.max_context_unlocked || hasModelsLoaded) {
            if (oai_settings.max_context_unlocked) {
                $('#openai_max_context').attr('max', unlocked_max);
            } else {
                const model = model_list.find(m => m.id == oai_settings.openrouter_model);
                if (model?.context_length) {
                    $('#openai_max_context').attr('max', model.context_length);
                } else {
                    $('#openai_max_context').attr('max', max_128k);
                }
            }
            oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
            $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        }

        if (value && (value.includes('claude') || value.includes('palm-2'))) {
            oai_settings.temp_openai = Math.min(claude_max_temp, oai_settings.temp_openai);
            $('#temp_openai').attr('max', claude_max_temp).val(oai_settings.temp_openai).trigger('input');
        } else {
            oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
            $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
        }

        calculateOpenRouterCost();
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CLAUDE) {
        const claudeMaxContext = getCapabilityMaxContext(chat_completion_sources.CLAUDE, value, oai_settings.max_context_unlocked, 200000);
        $('#openai_max_context').attr('max', claudeMaxContext);

        oai_settings.openai_max_context = Math.min(oai_settings.openai_max_context, Number($('#openai_max_context').attr('max')));
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');

        oai_settings.temp_openai = Math.min(claude_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', claude_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if ([chat_completion_sources.AZURE_OPENAI, chat_completion_sources.OPENAI].includes(oai_settings.chat_completion_source)) {
        $('#openai_max_context').attr('max', getCapabilityMaxContext(oai_settings.chat_completion_source, value, oai_settings.max_context_unlocked, max_128k));
        oai_settings.openai_max_context = Math.min(oai_settings.openai_max_context, Number($('#openai_max_context').attr('max')));
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');

        oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.MISTRALAI) {
        const maxContext = getMistralMaxContext(oai_settings.mistralai_model, oai_settings.max_context_unlocked);
        $('#openai_max_context').attr('max', maxContext);
        oai_settings.openai_max_context = Math.min(oai_settings.openai_max_context, Number($('#openai_max_context').attr('max')));
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        oai_settings.temp_openai = Math.min(mistral_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', mistral_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.COHERE) {
        const cohereMaxContext = getCapabilityMaxContext(chat_completion_sources.COHERE, oai_settings.cohere_model, oai_settings.max_context_unlocked, max_128k);
        $('#openai_max_context').attr('max', cohereMaxContext);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        $('#temp_openai').attr('max', claude_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.PERPLEXITY) {
        const perplexityMaxContext = getCapabilityMaxContext(chat_completion_sources.PERPLEXITY, oai_settings.perplexity_model, oai_settings.max_context_unlocked, max_128k);
        $('#openai_max_context').attr('max', perplexityMaxContext);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.GROQ) {
        const maxContext = getCapabilityMaxContext(chat_completion_sources.GROQ, oai_settings.groq_model, oai_settings.max_context_unlocked, max_128k);
        $('#openai_max_context').attr('max', maxContext);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.AI21) {
        if (oai_settings.max_context_unlocked) {
            $('#openai_max_context').attr('max', unlocked_max);
        } else if (oai_settings.ai21_model.startsWith('jamba-')) {
            $('#openai_max_context').attr('max', max_256k);
        }

        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CUSTOM) {
        $('#openai_max_context').attr('max', unlocked_max);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.CHUTES) {
        if (oai_settings.max_context_unlocked || hasModelsLoaded) {
            const maxContext = getChutesMaxContext(oai_settings.chutes_model, oai_settings.max_context_unlocked);
            $('#openai_max_context').attr('max', maxContext);
            oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
            $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        }
        oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');

        calculateChutesCost();
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.ELECTRONHUB) {
        if (oai_settings.max_context_unlocked || hasModelsLoaded) {
            const maxContext = getElectronHubMaxContext(oai_settings.electronhub_model, oai_settings.max_context_unlocked);
            $('#openai_max_context').attr('max', maxContext);
            oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
            $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        }
        oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');

        calculateElectronHubCost();
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.NANOGPT) {
        if (oai_settings.max_context_unlocked || hasModelsLoaded) {
            const maxContext = getNanoGptMaxContext(oai_settings.nanogpt_model, oai_settings.max_context_unlocked);
            $('#openai_max_context').attr('max', maxContext);
            oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
            $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        }
        oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.POLLINATIONS) {
        if (oai_settings.max_context_unlocked) {
            $('#openai_max_context').attr('max', unlocked_max);
        } else {
            $('#openai_max_context').attr('max', max_128k);
        }

        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.DEEPSEEK) {
        const maxContext = getCapabilityMaxContext(chat_completion_sources.DEEPSEEK, oai_settings.deepseek_model, oai_settings.max_context_unlocked, 1000000);
        $('#openai_max_context').attr('max', maxContext);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.WORKERS_AI) {
        if (oai_settings.max_context_unlocked || hasModelsLoaded) {
            if (oai_settings.max_context_unlocked) {
                $('#openai_max_context').attr('max', unlocked_max);
            } else {
                const model = model_list.find(m => m.id === oai_settings.workers_ai_model);
                const ctxProp = Array.isArray(model?.properties) && model.properties.find(p => p.property_id === 'context_window');
                const contextLength = ctxProp ? Number(ctxProp.value) : max_8k;
                $('#openai_max_context').attr('max', contextLength || max_8k);
            }
            oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
            $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        }
        const workersAiMaxTemp = 5.0;
        oai_settings.temp_openai = Math.min(workersAiMaxTemp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', workersAiMaxTemp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.XAI) {
        const xaiMaxContext = getCapabilityMaxContext(chat_completion_sources.XAI, oai_settings.xai_model, oai_settings.max_context_unlocked, max_128k);
        $('#openai_max_context').attr('max', xaiMaxContext);

        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.AIMLAPI) {
        if (oai_settings.max_context_unlocked || hasModelsLoaded) {
            let maxContext;
            if (oai_settings.max_context_unlocked) {
                maxContext = unlocked_max;
            } else {
                const model = model_list.find(m => m.id === oai_settings.aimlapi_model);
                maxContext = (model?.info?.contextLength ?? model?.context_length) || max_32k;
                console.log('[AI/ML API] Model CTX:', model?.info?.contextLength);
            }

            $('#openai_max_context')
                .prop('max', maxContext)
                .val(Math.min(Number(oai_settings.openai_max_context), maxContext))
                .trigger('input');

            oai_settings.openai_max_context = Number($('#openai_max_context').val());
        }

        $('#temp_openai')
            .prop('max', oai_max_temp)
            .val(Number(oai_settings.temp_openai))
            .trigger('input');

        oai_settings.temp_openai = Number($('#temp_openai').val());
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.COHERE) {
        oai_settings.pres_pen_openai = Math.min(Math.max(0, oai_settings.pres_pen_openai), 1);
        $('#pres_pen_openai').attr('max', 1).attr('min', 0).val(oai_settings.pres_pen_openai).trigger('input');
        oai_settings.freq_pen_openai = Math.min(Math.max(0, oai_settings.freq_pen_openai), 1);
        $('#freq_pen_openai').attr('max', 1).attr('min', 0).val(oai_settings.freq_pen_openai).trigger('input');
    } else {
        $('#pres_pen_openai').attr('max', 2).attr('min', -2).val(oai_settings.pres_pen_openai).trigger('input');
        $('#freq_pen_openai').attr('max', 2).attr('min', -2).val(oai_settings.freq_pen_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.MOONSHOT) {
        const maxContext = getCapabilityMaxContext(chat_completion_sources.MOONSHOT, oai_settings.moonshot_model, oai_settings.max_context_unlocked, max_32k);
        $('#openai_max_context').attr('max', maxContext);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.FIREWORKS) {
        if (oai_settings.max_context_unlocked || hasModelsLoaded) {
            const maxContext = getFireworksMaxContext(oai_settings.fireworks_model, oai_settings.max_context_unlocked);
            $('#openai_max_context').attr('max', maxContext);
            oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
            $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        }
        oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.SILICONFLOW) {
        const maxContext = getSiliconflowMaxContext(oai_settings.siliconflow_model, oai_settings.max_context_unlocked);
        $('#openai_max_context').attr('max', maxContext);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        oai_settings.temp_openai = Math.min(oai_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', oai_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source === chat_completion_sources.MINIMAX) {
        const maxContext = getCapabilityMaxContext(chat_completion_sources.MINIMAX, oai_settings.minimax_model, oai_settings.max_context_unlocked, 204800);
        $('#openai_max_context').attr('max', maxContext);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        oai_settings.temp_openai = Math.min(claude_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', claude_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    if (oai_settings.chat_completion_source == chat_completion_sources.ZAI) {
        const maxContext = getCapabilityMaxContext(chat_completion_sources.ZAI, oai_settings.zai_model, oai_settings.max_context_unlocked, max_128k);
        $('#openai_max_context').attr('max', maxContext);
        oai_settings.openai_max_context = Math.min(Number($('#openai_max_context').attr('max')), oai_settings.openai_max_context);
        $('#openai_max_context').val(oai_settings.openai_max_context).trigger('input');
        oai_settings.temp_openai = Math.min(claude_max_temp, oai_settings.temp_openai);
        $('#temp_openai').attr('max', claude_max_temp).val(oai_settings.temp_openai).trigger('input');
    }

    $('#openai_max_context_counter').attr('max', Number($('#openai_max_context').attr('max')));

    saveSettingsDebounced();
    updateFeatureSupportFlags();
    eventSource.emit(event_types.CHATCOMPLETION_MODEL_CHANGED, value);
}

async function onNewPresetClick() {
    const defaultName = characterBoundPresetState.active && isCharacterBoundPresetOptionSelected()
        ? getSelectedCardBoundName()
        : oai_settings.preset_settings_openai;
    const name = await Popup.show.input(t`Preset name:`, t`Hint: Use a character/group name to bind preset to a specific chat.`, defaultName);

    if (!name) {
        return;
    }

    await saveOpenAIPreset(name, oai_settings);
}

/**
 * Syncs visibility of legacy reverse-proxy warnings and Base URL conflict warnings.
 * Legacy proxy warnings only apply when `reverse_proxy` is set; `base_url` uses
 * the provider's regular API key and ignores `proxy_password`.
 */
export function updateReverseProxyConflictWarning() {
    const hasProxy = String(oai_settings.reverse_proxy || '').trim() !== '';
    const hasBaseUrl = String(oai_settings.base_url || '').trim() !== '';
    $('.reverse_proxy_warning').toggle(hasProxy);
    $('#reverse_proxy_conflict_warning').toggle(hasProxy && hasBaseUrl);
}

const ENDPOINT_URL_PLACEHOLDERS = Object.freeze({
    [chat_completion_sources.OPENAI]: 'https://api.openai.com/v1',
    [chat_completion_sources.CLAUDE]: 'https://api.anthropic.com/v1',
    [chat_completion_sources.OPENROUTER]: 'https://openrouter.ai/api/v1',
    [chat_completion_sources.AI21]: 'https://api.ai21.com/studio/v1',
    [chat_completion_sources.MAKERSUITE]: 'https://generativelanguage.googleapis.com',
    [chat_completion_sources.VERTEXAI]: 'https://aiplatform.googleapis.com',
    [chat_completion_sources.MISTRALAI]: 'https://api.mistral.ai/v1',
    [chat_completion_sources.COHERE]: 'https://api.cohere.ai/v2',
    [chat_completion_sources.PERPLEXITY]: 'https://api.perplexity.ai',
    [chat_completion_sources.GROQ]: 'https://api.groq.com/openai/v1',
    [chat_completion_sources.ELECTRONHUB]: 'https://api.electronhub.ai/v1',
    [chat_completion_sources.CHUTES]: 'https://llm.chutes.ai/v1',
    [chat_completion_sources.NANOGPT]: 'https://nano-gpt.com/api/v1',
    [chat_completion_sources.DEEPSEEK]: 'https://api.deepseek.com',
    [chat_completion_sources.AIMLAPI]: 'https://api.aimlapi.com/v1',
    [chat_completion_sources.XAI]: 'https://api.x.ai/v1',
    [chat_completion_sources.POLLINATIONS]: 'https://gen.pollinations.ai/v1',
    [chat_completion_sources.MOONSHOT]: 'https://api.moonshot.ai/v1',
    [chat_completion_sources.FIREWORKS]: 'https://api.fireworks.ai/inference/v1',
    [chat_completion_sources.ZAI]: 'https://api.z.ai/api/paas/v4',
    [chat_completion_sources.SILICONFLOW]: 'https://api.siliconflow.com/v1',
    [chat_completion_sources.WORKERS_AI]: 'https://api.cloudflare.com/client/v4/accounts',
    [chat_completion_sources.MINIMAX]: 'https://api.minimax.io/v1',
});

function updateEndpointUrlPlaceholders(source = oai_settings.chat_completion_source) {
    const placeholder = ENDPOINT_URL_PLACEHOLDERS[source] || 'https://api.openai.com/v1';
    $('#openai_base_url').attr('placeholder', placeholder);
    $('#openai_reverse_proxy').attr('placeholder', placeholder);
}

function onReverseProxyInput() {
    oai_settings.reverse_proxy = String($(this).val());
    updateReverseProxyConflictWarning();
    updateFeatureSupportFlags();
    saveSettingsDebounced();
}

const LEGACY_CREDENTIAL_HEADER_NAMES = /^(authorization|x-api-key|api-key|x-goog-api-key)$/i;

function hasLegacySelfSuppliedAuthHeaders(settings = oai_settings) {
    if (settings.chat_completion_source === chat_completion_sources.CUSTOM) {
        return false;
    }
    if (Object.values(getAdditionalParameters(settings)).some(value => typeof value === 'string' && value.trim().length > 0)) {
        return false;
    }
    const raw = substituteParams(settings.custom_include_headers);
    if (typeof raw !== 'string' || !raw.trim() || typeof yaml?.parse !== 'function') {
        return false;
    }
    let parsed;
    try {
        parsed = yaml.parse(raw);
    } catch {
        return false;
    }
    const mappings = Array.isArray(parsed) ? parsed : [parsed];
    return mappings.some(item => item && typeof item === 'object' && !Array.isArray(item)
        && Object.entries(item).some(([name, value]) => (
            LEGACY_CREDENTIAL_HEADER_NAMES.test(name)
            && value !== null
            && value !== undefined
            && typeof value !== 'object'
            && String(value).trim().length > 0
        )));
}

async function onConnectButtonClick(e) {
    e.stopPropagation();
    if (customConnectionTransition) return;

    if (isChatGPTPlanSettings(oai_settings)) {
        startStatusLoading();
        return getStatusOpen();
    }

    /** @type {Object.<string, {key: string, selector: string, proxy?: boolean, keyless?: boolean}>} */
    const apiSourceConfig = {
        [chat_completion_sources.OPENROUTER]: { key: SECRET_KEYS.OPENROUTER, selector: '#api_key_openrouter', proxy: true },
        [chat_completion_sources.MAKERSUITE]: { key: SECRET_KEYS.MAKERSUITE, selector: '#api_key_makersuite', proxy: true },
        [chat_completion_sources.CLAUDE]: { key: SECRET_KEYS.CLAUDE, selector: '#api_key_claude', proxy: true },
        [chat_completion_sources.OPENAI]: { key: SECRET_KEYS.OPENAI, selector: '#api_key_openai', proxy: true },
        [chat_completion_sources.AI21]: { key: SECRET_KEYS.AI21, selector: '#api_key_ai21', proxy: true },
        [chat_completion_sources.MISTRALAI]: { key: SECRET_KEYS.MISTRALAI, selector: '#api_key_mistralai', proxy: true },
        [chat_completion_sources.CUSTOM]: { key: SECRET_KEYS.CUSTOM, selector: '#api_key_custom', proxy: false, keyless: true },
        [chat_completion_sources.OPENAI_RESPONSES]: { key: SECRET_KEYS.OPENAI_RESPONSES, selector: '#api_key_responses', proxy: true },
        [chat_completion_sources.COHERE]: { key: SECRET_KEYS.COHERE, selector: '#api_key_cohere', proxy: true },
        [chat_completion_sources.PERPLEXITY]: { key: SECRET_KEYS.PERPLEXITY, selector: '#api_key_perplexity', proxy: true },
        [chat_completion_sources.GROQ]: { key: SECRET_KEYS.GROQ, selector: '#api_key_groq', proxy: true },
        [chat_completion_sources.SILICONFLOW]: { key: SECRET_KEYS.SILICONFLOW, selector: '#api_key_siliconflow', proxy: true },
        [chat_completion_sources.ELECTRONHUB]: { key: SECRET_KEYS.ELECTRONHUB, selector: '#api_key_electronhub', proxy: true },
        [chat_completion_sources.NANOGPT]: { key: SECRET_KEYS.NANOGPT, selector: '#api_key_nanogpt', proxy: true },
        [chat_completion_sources.DEEPSEEK]: { key: SECRET_KEYS.DEEPSEEK, selector: '#api_key_deepseek', proxy: true },
        [chat_completion_sources.XAI]: { key: SECRET_KEYS.XAI, selector: '#api_key_xai', proxy: true },
        [chat_completion_sources.AIMLAPI]: { key: SECRET_KEYS.AIMLAPI, selector: '#api_key_aimlapi', proxy: true },
        [chat_completion_sources.MOONSHOT]: { key: SECRET_KEYS.MOONSHOT, selector: '#api_key_moonshot', proxy: true },
        [chat_completion_sources.FIREWORKS]: { key: SECRET_KEYS.FIREWORKS, selector: '#api_key_fireworks', proxy: true },
        [chat_completion_sources.AZURE_OPENAI]: { key: SECRET_KEYS.AZURE_OPENAI, selector: '#api_key_azure_openai', proxy: false },
        [chat_completion_sources.ZAI]: { key: SECRET_KEYS.ZAI, selector: '#api_key_zai', proxy: true },
        [chat_completion_sources.CHUTES]: { key: SECRET_KEYS.CHUTES, selector: '#api_key_chutes', proxy: true },
        [chat_completion_sources.POLLINATIONS]: { key: SECRET_KEYS.POLLINATIONS, selector: '#api_key_pollinations', proxy: true, keyless: oai_settings.pollinations_endpoint === POLLINATIONS_ENDPOINT.ANONYMOUS },
        [chat_completion_sources.WORKERS_AI]: { key: SECRET_KEYS.WORKERS_AI, selector: '#api_key_workers_ai', proxy: true },
        [chat_completion_sources.MINIMAX]: { key: SECRET_KEYS.MINIMAX, selector: '#api_key_minimax', proxy: true },
    };

    // Vertex AI Express version - use API key
    if (oai_settings.vertexai_auth_mode === 'express') {
        apiSourceConfig[chat_completion_sources.VERTEXAI] = { key: SECRET_KEYS.VERTEXAI, selector: '#api_key_vertexai', proxy: true };
    }

    const hasCustomEndpoint = Boolean(
        String(oai_settings.reverse_proxy || '').trim()
        || String(oai_settings.base_url || '').trim()
        || (oai_settings.chat_completion_source === chat_completion_sources.OPENAI_RESPONSES && String(oai_settings.responses_url || '').trim()),
    );

    const hasSelfSuppliedCustomAuth = hasLegacySelfSuppliedAuthHeaders(oai_settings);

    // Vertex AI Full version - use service account
    if (oai_settings.chat_completion_source === chat_completion_sources.VERTEXAI && oai_settings.vertexai_auth_mode === 'full') {
        if (!secret_state[SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT] && !hasCustomEndpoint && !hasSelfSuppliedCustomAuth) {
            toastr.error(t`Service Account JSON is required for Vertex AI full version. Please validate and save your Service Account JSON.`);
            return;
        }
    }

    // Other generic configs
    let wroteNewSecret = false;
    const config = apiSourceConfig[oai_settings.chat_completion_source];
    if (config) {
        const apiKey = String($(config.selector).val()).trim();
        if (apiKey.length) {
            const managed = oai_settings.chat_completion_source === chat_completion_sources.CUSTOM && oai_settings.custom_provider_state?.active;
            if (managed) {
                if (managed.auth.mode === 'none') { showCustomProviderError(new Error(t`This setup does not accept a key.`)); return; }
                const revision = customConnectionRevision;
                const endpoint = normalizeCustomEndpoint(oai_settings.custom_url);
                if (endpoint.startsWith('http:') && !await Popup.show.confirm(t`Send a key over HTTP?`, t`This API root is not encrypted. Only approve it on a trusted local network.`)) return;
                const id = await writeSecret(config.key, apiKey, undefined, { activate: false });
                if (!id) { showCustomProviderError(new Error(t`Could not save the connection key.`)); return; }
                if (revision !== customConnectionRevision) return;
                managed.credential = validateCustomSnapshot({ ...captureCurrentCustomConnection(), credential: { mode: 'reference', key: config.key, id, endpoint } }).credential;
                customConnectionChanged('edit', { invalidateStatus: true, clearKey: true });
            } else {
                await writeSecret(config.key, apiKey);
                wroteNewSecret = true;
            }
        }

        if (!secret_state[config.key] && (!config.proxy || !hasCustomEndpoint) && !config.keyless && !hasSelfSuppliedCustomAuth) {
            console.log(`No secret key saved for ${oai_settings.chat_completion_source}`);
            return;
        }
    }

    startStatusLoading();
    saveSettingsDebounced();
    await getStatusOpen({ preferActiveSecret: wroteNewSecret });
}

function updateKimiPartialNameVisibility() {
    $('#kimi_partial_name_block').toggleClass('displayNone', oai_settings.kimi_partial_name_source !== 'manual');
}

function toggleChatCompletionForms() {
    if (planControls?.sync()) {
        $('#model_responses_select').empty();
    }
    if (oai_settings.chat_completion_source == chat_completion_sources.CLAUDE) {
        // Claude model id is a free-form text input, no select to re-trigger.
    } else if (oai_settings.chat_completion_source == chat_completion_sources.OPENAI) {
        // OpenAI uses an input + datalist; the picker is not the source of truth.
    } else if (oai_settings.chat_completion_source == chat_completion_sources.MAKERSUITE) {
        // input-driven, no trigger.
    } else if (oai_settings.chat_completion_source == chat_completion_sources.VERTEXAI) {
        // Update UI based on authentication mode
        onVertexAIAuthModeChange.call($('#vertexai_auth_mode')[0]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.OPENROUTER) {
        $('#model_openrouter_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.AI21) {
        $('#model_ai21_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.MISTRALAI) {
        // input-driven, no trigger.
    } else if (oai_settings.chat_completion_source == chat_completion_sources.COHERE) {
        $('#model_cohere_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.PERPLEXITY) {
        $('#model_perplexity_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.GROQ) {
        $('#model_groq_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.OPENAI_RESPONSES) {
        $('#model_responses_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.CHUTES) {
        $('#model_chutes_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.SILICONFLOW) {
        $('#model_siliconflow_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.MINIMAX) {
        $('#model_minimax_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.ELECTRONHUB) {
        $('#model_electronhub_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.NANOGPT) {
        $('#model_nanogpt_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.CUSTOM) {
        syncCustomModelSelect();
    } else if (oai_settings.chat_completion_source == chat_completion_sources.DEEPSEEK) {
        // input-driven, no trigger.
    } else if (oai_settings.chat_completion_source == chat_completion_sources.AIMLAPI) {
        $('#model_aimlapi_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.XAI) {
        // input-driven, no trigger.
    } else if (oai_settings.chat_completion_source == chat_completion_sources.POLLINATIONS) {
        $('#pollinations_key_section').toggle(oai_settings.pollinations_endpoint === POLLINATIONS_ENDPOINT.AUTHENTICATED);
        $('#model_pollinations_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.MOONSHOT) {
        // input-driven, no trigger.
    } else if (oai_settings.chat_completion_source == chat_completion_sources.FIREWORKS) {
        $('#model_fireworks_select').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.AZURE_OPENAI) {
        $('#azure_openai_model').trigger('change', [{ sourceSync: true }]);
    } else if (oai_settings.chat_completion_source == chat_completion_sources.ZAI) {
        // input-driven, no trigger.
    } else if (oai_settings.chat_completion_source == chat_completion_sources.WORKERS_AI) {
        $('#model_workers_ai_select').trigger('change', [{ sourceSync: true }]);
    }

    $('[data-source]').each(function () {
        const mode = $(this).data('source-mode');
        const validSources = $(this).data('source').split(',');
        const matchesSource = validSources.includes(oai_settings.chat_completion_source);
        $(this).toggle(mode !== 'except' ? matchesSource : !matchesSource);
    });

    syncCustomModelsToModelPicker({ triggerModelChange: true });
    applyCustomProviderControls();
    setToolReasoningControls();
    updateKimiPartialNameVisibility();
    updateEndpointUrlPlaceholders();
    renderAdditionalParametersSummary();
}

/**
 * The input of each control a Custom provider may show or hide. The control's block is its closest data-source element.
 * @type {Record<import('./custom-providers.js').CustomProviderControl, string>}
 */
const CUSTOM_PROVIDER_CONTROL_INPUTS = {
    temperature: '#temp_openai', top_p: '#top_p_openai', top_k: '#top_k_openai', top_a: '#top_a_openai', min_p: '#min_p_openai',
    repetition_penalty: '#repetition_penalty_openai', frequency_penalty: '#freq_pen_openai', presence_penalty: '#pres_pen_openai',
    seed: '#seed_openai', n: '#n_openai', logit_bias: '#openai_logit_bias_preset', reasoning_effort: '#openai_reasoning_effort',
    verbosity: '#openai_verbosity', show_thoughts: '#openai_show_thoughts', function_calling: '#openai_function_calling',
    web_search: '#openai_enable_web_search', inline_media: '#openai_media_inlining', inline_image_quality: '#openai_inline_image_quality',
    request_images: '#openai_request_images', system_prompt: '#use_sysprompt',
};

/**
 * Gets the ID of the named Custom provider that is the selected connection.
 * @returns {string|null} Provider ID, or null for Manual and for every other source or API
 */
export function getActiveCustomProviderId() {
    if (main_api !== 'openai' || oai_settings.chat_completion_source !== chat_completion_sources.CUSTOM) return null;
    return oai_settings.custom_provider_state?.active?.provider?.id ?? null;
}

/**
 * Shows and hides the controls a selected Custom provider declared, on top of what the Custom source shows by default.
 * Everything a provider did not name keeps the visibility its data-source attribute gives it.
 */
function applyCustomProviderControls() {
    const controls = getCustomProvider(getActiveCustomProviderId())?.controls;
    for (const name of CUSTOM_PROVIDER_CONTROLS) {
        const block = $(CUSTOM_PROVIDER_CONTROL_INPUTS[name]).closest('[data-source]');
        if (!block.length) continue;
        const matchesSource = String(block.data('source')).split(',').includes(oai_settings.chat_completion_source);
        let visible = block.data('source-mode') !== 'except' ? matchesSource : !matchesSource;
        if (controls?.hide?.includes(name)) visible = false;
        if (controls?.show?.includes(name)) visible = true;
        block.toggle(visible);
    }
}

async function testApiConnection() {
    // Check if the previous request is still in progress
    if (is_send_press) {
        toastr.info(t`Please wait for the previous request to complete.`);
        return;
    }

    try {
        const reply = await sendOpenAIRequest('quiet', [{ 'role': 'user', 'content': 'Hi' }], new AbortController().signal);
        console.log(reply);
        toastr.success(t`API connection successful!`);
    } catch (err) {
        toastr.error(t`Could not get a reply from API. Check your connection settings / API key and try again.`);
    }
}

function reconnectOpenAi() {
    if (customConnectionTransition) return;
    if (main_api == 'openai') {
        setOnlineStatus('no_connection');
        resultCheckStatus();
        $('#api_button_openai').trigger('click');
    }
}

function onProxyAccessKeyShowClick() {
    $('#openai_proxy_access_key').toggleClass('masked-secret');
    $(this).toggleClass('fa-eye-slash fa-eye');
}

/** The three additional parameter fields of a connection. Each one holds YAML text. */
export const ADDITIONAL_PARAMETER_FIELDS = Object.freeze(['include_body', 'exclude_body', 'include_headers']);

/**
 * Gets the additional parameters of a Chat Completion source.
 * Custom keeps them in its own three settings; every other source has an entry in `additional_parameters`.
 * @param {object} [settings] Chat Completion settings
 * @param {string} [source] Chat Completion source, defaults to the selected one
 * @returns {{include_body: string, exclude_body: string, include_headers: string}} YAML text per field, empty if unset
 */
export function getAdditionalParameters(settings = oai_settings, source = settings.chat_completion_source) {
    const stored = source === chat_completion_sources.CUSTOM
        ? { include_body: settings.custom_include_body, exclude_body: settings.custom_exclude_body, include_headers: settings.custom_include_headers }
        : settings.additional_parameters?.[source];
    return {
        include_body: String(stored?.include_body ?? ''),
        exclude_body: String(stored?.exclude_body ?? ''),
        include_headers: String(stored?.include_headers ?? ''),
    };
}

/**
 * Sets the additional parameters of a Chat Completion source. Fields that are not passed keep their value.
 * @param {{include_body?: string, exclude_body?: string, include_headers?: string}} values YAML text per field
 * @param {string} [source] Chat Completion source, defaults to the selected one
 */
export function setAdditionalParameters(values, source = oai_settings.chat_completion_source) {
    const next = { ...getAdditionalParameters(oai_settings, source) };
    for (const field of ADDITIONAL_PARAMETER_FIELDS) {
        if (values[field] !== undefined) next[field] = String(values[field] ?? '');
    }

    if (source === chat_completion_sources.CUSTOM) {
        for (const field of ADDITIONAL_PARAMETER_FIELDS) {
            const key = `custom_${field}`;
            if (oai_settings[key] === next[field]) continue;
            oai_settings[key] = next[field];
            customConnectionEdited(key);
        }
    } else {
        if (!oai_settings.additional_parameters || typeof oai_settings.additional_parameters !== 'object') oai_settings.additional_parameters = {};
        if (Object.values(next).some(Boolean)) {
            oai_settings.additional_parameters[source] = next;
        } else {
            delete oai_settings.additional_parameters[source];
        }
    }

    renderAdditionalParametersSummary();
    saveSettingsDebounced();
}

/**
 * Counts what a set of additional parameters does, for display.
 * @param {{include_body: string, exclude_body: string, include_headers: string}} parameters YAML text per field
 * @returns {{added: number, removed: number, headers: number, invalid: string[]}} Counts, and the fields that are not valid YAML
 */
export function countAdditionalParameters(parameters) {
    const result = { added: 0, removed: 0, headers: 0, invalid: [] };
    const parse = (field) => {
        const text = parameters[field];
        if (!text.trim()) return undefined;
        try {
            return yaml.parse(text);
        } catch {
            result.invalid.push(field);
            return undefined;
        }
    };
    const countKeys = (value) => (Array.isArray(value) ? value : [value])
        .filter(item => item && typeof item === 'object' && !Array.isArray(item))
        .reduce((count, item) => count + Object.keys(item).length, 0);

    result.added = countKeys(parse('include_body'));
    const removed = parse('exclude_body');
    result.removed = Array.isArray(removed) ? removed.length : removed && typeof removed === 'object' ? Object.keys(removed).length : typeof removed === 'string' ? 1 : 0;
    result.headers = countKeys(parse('include_headers'));
    return result;
}

/**
 * Shows on the connection panel whether the selected source has additional parameters, without opening the dialog.
 * A screenshot of the panel is then enough to see that a connection sends something of its own.
 */
export function renderAdditionalParametersSummary() {
    const button = document.getElementById('customize_additional_parameters');
    const summary = document.getElementById('additional_parameters_summary');
    if (!button || !summary) return;

    const counts = countAdditionalParameters(getAdditionalParameters());
    const total = counts.added + counts.removed + counts.headers;
    const active = total > 0 || counts.invalid.length > 0;

    button.classList.toggle('additional_parameters_active', active);
    const badge = button.querySelector('.additional_parameters_count');
    if (badge) badge.textContent = active ? String(total) : '';

    const parts = [];
    if (counts.added) parts.push(t`body added: ${counts.added}`);
    if (counts.removed) parts.push(t`body removed: ${counts.removed}`);
    if (counts.headers) parts.push(t`headers: ${counts.headers}`);
    if (counts.invalid.length) parts.push(t`invalid YAML, ignored`);
    summary.textContent = active ? t`Additional parameters:` + ' ' + parts.join(', ') : '';
    summary.classList.toggle('displayNone', !active);
}

async function onCustomizeParametersClick() {
    const source = oai_settings.chat_completion_source;
    const template = $(await renderTemplateAsync('customEndpointAdditionalParameters'));
    const sourceName = $(`#chat_completion_source option[value="${source}"]`).first().text() || source;
    template.find('#additional_parameters_source').text(source === chat_completion_sources.CUSTOM ? $('#chat_completion_source option:selected').text() || sourceName : sourceName);

    const current = getAdditionalParameters(oai_settings, source);
    for (const field of ADDITIONAL_PARAMETER_FIELDS) {
        template.find(`#custom_${field}`).val(current[field]).on('input', function () {
            setAdditionalParameters({ [field]: String($(this).val()) }, source);
        });
    }

    await callGenericPopup(template, POPUP_TYPE.TEXT, '', { wide: true, large: true });
    renderAdditionalParametersSummary();
}

/**
 * Check if the current API source supports image inlining.
 * @param {ChatCompletionSettings} [settings=oai_settings]
 * @returns {boolean} True if image inlining is allowed
 */
export function isImageInliningSupported(settings = oai_settings) {
    return isImageInliningAllowed({
        mainApi: settings !== oai_settings ? 'openai' : main_api,
        settings,
    });
}

/**
 * Check if the current API source supports video inlining.
 * @param {ChatCompletionSettings} [settings=oai_settings]
 * @returns {boolean} True if video inlining is allowed
 */
export function isVideoInliningSupported(settings = oai_settings) {
    return isVideoInliningAllowed({
        mainApi: settings !== oai_settings ? 'openai' : main_api,
        settings,
    });
}

/**
 * Check if the current API source supports audio inlining.
 * @param {ChatCompletionSettings} [settings=oai_settings]
 * @returns {boolean} True if audio inlining is allowed
 */
export function isAudioInliningSupported(settings = oai_settings) {
    return isAudioInliningAllowed({
        mainApi: settings !== oai_settings ? 'openai' : main_api,
        settings,
    });
}

/**
 * Check if the current API source supports native file inlining.
 * @param {ChatCompletionSettings} [settings=oai_settings]
 * @returns {boolean} True if native file inlining is allowed
 */
export function getFileInlining(settings = oai_settings) {
    return isOpenAIFileInliningEnabled(settings, {
        mainApi: settings !== oai_settings ? 'openai' : main_api,
    });
}

/**
 * Alias for `getFileInlining` aligned with image/video/audio support helpers.
 * @param {ChatCompletionSettings} [settings=oai_settings]
 * @returns {boolean} True if native file inlining is allowed
 */
export function isFileInliningSupported(settings = oai_settings) {
    return getFileInlining(settings);
}

/**
 * Gets the tool-call reasoning forwarding mode.
 * @param {ChatCompletionSettings} settings Settings object to use
 * @returns {string} Reasoning forwarding mode
 */
function getToolReasoningMode(settings = oai_settings) {
    const mode = String(settings.tool_reasoning_mode ?? '');
    if (Object.values(tool_reasoning_modes).includes(mode)) {
        return mode;
    }
    return tool_reasoning_modes.DISABLED;
}

/**
 * Gets the effective tool-call reasoning forwarding mode.
 * Interleaved thinking requires explicit reasoning requests.
 * @param {ChatCompletionSettings} settings Settings object to use
 * @returns {string} Effective reasoning forwarding mode
 */
function getEffectiveToolReasoningMode(settings = oai_settings) {
    if (!settings.show_thoughts) {
        return tool_reasoning_modes.DISABLED;
    }

    return getToolReasoningMode(settings);
}

/**
 * Check if the model supports encrypted reasoning signatures.
 * @param {ChatCompletionSettings} settings Settings object to use
 * @returns {boolean} True if reasoning signatures should be included in the request
 */
export function isReasoningSignatureSupported(settings = oai_settings) {
    return isReasoningSignatureSupportedForSettings(settings, chat_completion_sources);
}

/**
 * Proxy stuff
 */
function syncProxyPresetSelect() {
    syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('openai_proxy_preset')));
}

function syncProxyPresetSelectionByConnection() {
    const currentUrl = String(oai_settings.reverse_proxy || '');
    const currentPassword = String(oai_settings.proxy_password || '');
    const matched = proxies.find((preset) => String(preset?.url || '') === currentUrl && String(preset?.password || '') === currentPassword);

    if (matched) {
        selected_proxy = matched;
        $('#openai_proxy_preset').val(matched.name);
        $('#openai_reverse_proxy_name').val(matched.name);
        syncProxyPresetSelect();
        return;
    }

    if (!currentUrl && !currentPassword) {
        const nonePreset = proxies.find((preset) => String(preset?.name || '') === 'None');
        if (nonePreset) {
            selected_proxy = nonePreset;
            $('#openai_proxy_preset').val(nonePreset.name);
            $('#openai_reverse_proxy_name').val(nonePreset.name);
        } else {
            selected_proxy = { name: 'None', url: '', password: '' };
            $('#openai_proxy_preset').val('');
            $('#openai_reverse_proxy_name').val(selected_proxy.name);
        }
        syncProxyPresetSelect();
        return;
    }

    // Keep arbitrary proxy values even if they don't match a named preset.
    selected_proxy = { name: '', url: currentUrl, password: currentPassword };
    $('#openai_proxy_preset').val('');
    $('#openai_reverse_proxy_name').val('');
    syncProxyPresetSelect();
}

function ensureProxyPresetOption(name) {
    const normalizedName = String(name || '').trim();
    if (!normalizedName) {
        return;
    }

    const existingOption = $('#openai_proxy_preset option').filter(function () {
        return String($(this).val()) === normalizedName;
    });

    if (existingOption.length > 0) {
        return;
    }

    const option = document.createElement('option');
    option.innerText = normalizedName;
    option.value = normalizedName;
    $('#openai_proxy_preset').append(option);
}

function persistCurrentProxyPresetSelection() {
    const currentUrl = String(oai_settings.reverse_proxy || $('#openai_reverse_proxy').val() || '');
    const currentPassword = String(oai_settings.proxy_password || $('#openai_proxy_access_key').val() || '');

    if (!currentUrl && !currentPassword) {
        syncProxyPresetSelectionByConnection();
        return selected_proxy;
    }

    const matched = proxies.find((preset) => String(preset?.url || '') === currentUrl && String(preset?.password || '') === currentPassword);
    const typedName = String($('#openai_reverse_proxy_name').val() || '').trim();
    const selectedName = String($('#openai_proxy_preset').val() || '').trim();
    const candidateName = [typedName, selectedName, matched?.name]
        .map(name => String(name || '').trim())
        .find(name => name && name !== 'None');

    if (!candidateName) {
        syncProxyPresetSelectionByConnection();
        return selected_proxy;
    }

    const existingPreset = proxies.find((preset) => String(preset?.name || '') === candidateName);
    if (existingPreset) {
        existingPreset.url = currentUrl;
        existingPreset.password = currentPassword;
        selected_proxy = existingPreset;
    } else {
        const newPreset = { name: candidateName, url: currentUrl, password: currentPassword };
        proxies.push(newPreset);
        selected_proxy = newPreset;
    }

    ensureProxyPresetOption(candidateName);
    $('#openai_proxy_preset').val(candidateName);
    $('#openai_reverse_proxy_name').val(candidateName);
    syncProxyPresetSelect();
    return selected_proxy;
}

export function getCurrentProxyProfileEntry({ persist = false } = {}) {
    if (persist) {
        persistCurrentProxyPresetSelection();
    }

    const currentUrl = String(oai_settings.reverse_proxy || $('#openai_reverse_proxy').val() || '');
    const currentPassword = String(oai_settings.proxy_password || $('#openai_proxy_access_key').val() || '');
    const matched = proxies.find((preset) => String(preset?.url || '') === currentUrl && String(preset?.password || '') === currentPassword);
    const selectedName = String($('#openai_proxy_preset').val() || '').trim();
    const typedName = String($('#openai_reverse_proxy_name').val() || '').trim();
    const name = [matched?.name, selectedName, typedName]
        .map(value => String(value || '').trim())
        .find(value => value && value !== 'None') || '';

    return {
        name,
        url: currentUrl,
        password: currentPassword,
    };
}

export function applyProxyProfileEntry({
    name = '',
    url = '',
    password = '',
} = {}) {
    const normalizedName = String(name || '').trim();
    const effectiveName = normalizedName === 'None' ? '' : normalizedName;
    const normalizedUrl = String(url || '');
    const normalizedPassword = String(password || '');

    if (!normalizedUrl && !normalizedPassword) {
        const nonePreset = proxies.find((preset) => String(preset?.name || '') === 'None');
        if (nonePreset) {
            setProxyPreset(nonePreset.name, nonePreset.url, nonePreset.password);
            $('#openai_proxy_preset').val(nonePreset.name);
            syncProxyPresetSelect();
            return nonePreset.name;
        }

        setProxyPreset('None', '', '');
        $('#openai_proxy_preset').val('None');
        syncProxyPresetSelect();
        return 'None';
    }

    if (effectiveName) {
        ensureProxyPresetOption(effectiveName);
        setProxyPreset(effectiveName, normalizedUrl, normalizedPassword);
        $('#openai_proxy_preset').val(effectiveName);
        syncProxyPresetSelect();
        return effectiveName;
    }

    oai_settings.reverse_proxy = normalizedUrl;
    $('#openai_reverse_proxy').val(normalizedUrl);
    oai_settings.proxy_password = normalizedPassword;
    $('#openai_proxy_access_key').val(normalizedPassword);
    syncProxyPresetSelectionByConnection();
    updateReverseProxyConflictWarning();
    reconnectOpenAi();
    return selected_proxy?.name || '';
}

export function loadProxyPresets(settings) {
    let proxyPresets = Array.isArray(settings.proxies) && settings.proxies.length > 0 ? settings.proxies : proxies;
    proxyPresets = proxyPresets
        .filter((preset) => preset && typeof preset === 'object')
        .map((preset) => ({
            name: String(preset.name || '').trim(),
            url: String(preset.url || ''),
            password: String(preset.password || ''),
        }))
        .filter((preset) => preset.name);

    if (!proxyPresets.some((preset) => preset.name === 'None')) {
        proxyPresets.unshift({ name: 'None', url: '', password: '' });
    }

    proxies = proxyPresets;

    $('#openai_proxy_preset').empty();

    for (const preset of proxyPresets) {
        const option = document.createElement('option');
        option.innerText = preset.name;
        option.value = preset.name;
        option.selected = preset.name === 'None';
        $('#openai_proxy_preset').append(option);
    }

    syncProxyPresetSelectionByConnection();
}

function setProxyPreset(name, url, password) {
    const preset = proxies.find(p => p.name === name);
    if (preset) {
        preset.url = url;
        preset.password = password;
        selected_proxy = preset;
    } else {
        let new_proxy = { name, url, password };
        proxies.push(new_proxy);
        selected_proxy = new_proxy;
    }

    $('#openai_reverse_proxy_name').val(name);
    oai_settings.reverse_proxy = url;
    $('#openai_reverse_proxy').val(oai_settings.reverse_proxy);
    oai_settings.proxy_password = password;
    $('#openai_proxy_access_key').val(oai_settings.proxy_password);
    updateReverseProxyConflictWarning();
    reconnectOpenAi();
}

function onProxyPresetChange() {
    const value = String($('#openai_proxy_preset').find(':selected').val());
    const selectedPreset = proxies.find(preset => preset.name === value);

    if (selectedPreset) {
        setProxyPreset(selectedPreset.name, selectedPreset.url, selectedPreset.password);
    } else {
        console.error(t`Proxy preset '${value}' not found in proxies array.`);
    }
    saveSettingsDebounced();
}

$('#save_proxy').on('click', async function () {
    const presetName = $('#openai_reverse_proxy_name').val();
    const reverseProxy = $('#openai_reverse_proxy').val();
    const proxyPassword = $('#openai_proxy_access_key').val();

    setProxyPreset(presetName, reverseProxy, proxyPassword);
    saveSettingsDebounced();
    toastr.success(t`Proxy Saved`);
    if ($('#openai_proxy_preset').val() !== presetName) {
        const option = document.createElement('option');
        option.text = String(presetName);
        option.value = String(presetName);

        $('#openai_proxy_preset').append(option);
    }
    $('#openai_proxy_preset').val(presetName);
    syncProxyPresetSelect();
});

$('#delete_proxy').on('click', async function () {
    const presetName = $('#openai_reverse_proxy_name').val();
    const index = proxies.findIndex(preset => preset.name === presetName);

    if (index !== -1) {
        proxies.splice(index, 1);
        $('#openai_proxy_preset option[value="' + presetName + '"]').remove();

        if (proxies.length > 0) {
            const newIndex = Math.max(0, index - 1);
            selected_proxy = proxies[newIndex];
        } else {
            selected_proxy = { name: 'None', url: '', password: '' };
        }

        $('#openai_reverse_proxy_name').val(selected_proxy.name);
        oai_settings.reverse_proxy = selected_proxy.url;
        $('#openai_reverse_proxy').val(selected_proxy.url);
        oai_settings.proxy_password = selected_proxy.password;
        $('#openai_proxy_access_key').val(selected_proxy.password);
        updateReverseProxyConflictWarning();

        saveSettingsDebounced();
        $('#openai_proxy_preset').val(selected_proxy.name);
        syncProxyPresetSelect();
        toastr.success(t`Proxy Deleted`);
    } else {
        toastr.error(t`Could not find proxy with name '${presetName}'`);
    }
});

function runProxyCallback(args, value) {
    if (!value) {
        const shouldPersist = String(args?.persist || '').trim().toLowerCase() === 'true';
        if (shouldPersist) {
            persistCurrentProxyPresetSelection();
        }

        const currentUrl = String(oai_settings.reverse_proxy || '');
        const currentPassword = String(oai_settings.proxy_password || '');
        const matched = proxies.find((preset) => String(preset?.url || '') === currentUrl && String(preset?.password || '') === currentPassword);

        if (matched) {
            selected_proxy = matched;
            return matched.name;
        }

        if (!currentUrl && !currentPassword) {
            const nonePreset = proxies.find((preset) => String(preset?.name || '') === 'None');
            if (nonePreset) {
                selected_proxy = nonePreset;
                return nonePreset.name;
            }
        }

        return '';
    }

    const proxyNames = proxies.map(preset => preset.name);
    const fuse = new Fuse(proxyNames);
    const result = fuse.search(value);

    if (result.length === 0) {
        toastr.warning(t`Proxy preset '${value}' not found`);
        return '';
    }

    const foundName = result[0].item;
    $('#openai_proxy_preset').val(foundName).trigger('change');
    return foundName;
}

/**
 * Handle Vertex AI authentication mode change
 */
function onVertexAIAuthModeChange() {
    const authMode = String($(this).val());
    oai_settings.vertexai_auth_mode = authMode;

    $('#vertexai_form [data-mode]').each(function () {
        const mode = $(this).data('mode');
        const shouldHide = mode !== authMode;
        $(this).toggle(!shouldHide);
        $(this).filter('optgroup, option').prop('hidden', shouldHide);
        $(this).find('option').prop('hidden', shouldHide).toggle(!shouldHide);
        $(this).filter('optgroup').prop('disabled', shouldHide);
    });

    const modelSelect = $('#model_vertexai_select');
    const selectedMode = modelSelect.find('option:selected').closest('[data-mode]').data('mode');
    if (selectedMode && selectedMode !== authMode) {
        modelSelect.val(default_settings.vertexai_model).trigger('change');
    }
    syncLukerSelect(/** @type {HTMLSelectElement | null} */ (modelSelect[0]));

    saveSettingsDebounced();
}

/**
 * Validate Vertex AI service account JSON
 */
async function onVertexAIValidateServiceAccount() {
    const jsonContent = String($('#vertexai_service_account_json').val()).trim();

    if (!jsonContent) {
        toastr.error(t`Please enter Service Account JSON content`);
        return;
    }

    try {
        const serviceAccount = JSON.parse(jsonContent);
        const requiredFields = ['type', 'project_id', 'private_key', 'client_email', 'client_id'];
        const missingFields = requiredFields.filter(field => !serviceAccount[field]);

        if (missingFields.length > 0) {
            toastr.error(t`Missing required fields: ${missingFields.join(', ')}`);
            updateVertexAIServiceAccountStatus(false, t`Missing fields: ${missingFields.join(', ')}`);
            return;
        }

        if (serviceAccount.type !== 'service_account') {
            toastr.error(t`Invalid service account type. Expected "service_account"`);
            updateVertexAIServiceAccountStatus(false, t`Invalid service account type`);
            return;
        }

        // Save to backend secret storage
        const keyLabel = serviceAccount.client_email || '';
        await writeSecret(SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, jsonContent, keyLabel);

        // Show success status
        updateVertexAIServiceAccountStatus(true, `Project: ${serviceAccount.project_id}, Email: ${serviceAccount.client_email}`);

        toastr.success(t`Service Account JSON is valid and saved securely`);
        saveSettingsDebounced();
    } catch (error) {
        console.error('JSON validation error:', error);
        toastr.error(t`Invalid JSON format`);
        updateVertexAIServiceAccountStatus(false, t`Invalid JSON format`);
    }
}

/**
 * Clear Vertex AI service account JSON
 */
async function onVertexAIClearServiceAccount() {
    $('#vertexai_service_account_json').val('');

    // Clear from backend secret storage
    await writeSecret(SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, '');

    updateVertexAIServiceAccountStatus(false);
    toastr.info(t`Service Account JSON cleared`);
    saveSettingsDebounced();
}

/**
 * Handle Vertex AI service account JSON input change
 */
function onVertexAIServiceAccountJsonChange() {
    const jsonContent = String($(this).val()).trim();

    // Autocomplete has been triggered, don't validate if the input is a UUID
    if (isUuid(jsonContent)) {
        return;
    }

    if (jsonContent) {
        // Auto-validate when content is pasted
        try {
            const serviceAccount = JSON.parse(jsonContent);
            const requiredFields = ['type', 'project_id', 'private_key', 'client_email'];
            const hasAllFields = requiredFields.every(field => serviceAccount[field]);

            if (hasAllFields && serviceAccount.type === 'service_account') {
                updateVertexAIServiceAccountStatus(false, t`JSON appears valid - click "Validate JSON" to save`);
            } else {
                updateVertexAIServiceAccountStatus(false, t`Incomplete or invalid JSON`);
            }
        } catch (error) {
            updateVertexAIServiceAccountStatus(false, t`Invalid JSON format`);
        }
    } else {
        updateVertexAIServiceAccountStatus(false);
    }

    // Don't save settings automatically
    // saveSettingsDebounced();
}

/**
 * Update the Vertex AI service account status display
 * @param {boolean} isValid - Whether the service account is valid
 * @param {string} message - Status message to display
 */
function updateVertexAIServiceAccountStatus(isValid = false, message = '') {
    const statusDiv = $('#vertexai_service_account_status');
    const infoSpan = $('#vertexai_service_account_info');

    // If no explicit message provided, check if we have a saved service account
    if (!message && secret_state[SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT]) {
        isValid = true;
        message = t`Service Account JSON is saved and ready to use`;
    }

    if (isValid && message) {
        infoSpan.html(`<i class="fa-solid fa-check-circle" style="color: green;"></i> ${message}`);
        statusDiv.show();
    } else if (!isValid && message) {
        infoSpan.html(`<i class="fa-solid fa-exclamation-triangle" style="color: orange;"></i> ${message}`);
        statusDiv.show();
    } else {
        statusDiv.hide();
    }
}

function updateFeatureSupportFlags() {
    const featureFlags = {
        openai_function_calling_supported: ToolManager.isToolCallingSupported(),
        openai_image_inlining_supported: isImageInliningSupported(),
        openai_video_inlining_supported: isVideoInliningSupported(),
        openai_audio_inlining_supported: isAudioInliningSupported(),
        openai_file_inlining_supported: isFileInliningSupported(),
    };

    for (const [key, value] of Object.entries(featureFlags)) {
        const element = document.getElementById(key);
        if (element) {
            element.dataset.ccToggle = String(value ?? false);
        }
    }
}

function registerConnectionProfileAdditionalParameterSlashCommands() {
    const definitions = [
        {
            name: 'custom-include-body',
            settingKey: 'custom_include_body',
            label: t`Include Body Parameters`,
        },
        {
            name: 'custom-exclude-body',
            settingKey: 'custom_exclude_body',
            label: t`Exclude Body Parameters`,
        },
        {
            name: 'custom-include-headers',
            settingKey: 'custom_include_headers',
            label: t`Include Request Headers`,
        },
    ];
    const truthy = new Set(['true', '1', 'yes', 'on']);
    const falsy = new Set(['false', '0', 'no', 'off']);
    const parseBooleanValue = (value) => {
        const raw = String(value ?? '').trim().toLowerCase();
        if (!truthy.has(raw) && !falsy.has(raw)) {
            throw new Error(t`Value must be true/false (also supports 1/0, yes/no, on/off).`);
        }
        return truthy.has(raw);
    };
    const clampPlainTextRetryAttempts = (value) => {
        const numeric = Number(value);
        if (!Number.isFinite(numeric) || numeric < 1) {
            throw new Error(t`Value must be a number of at least 1.`);
        }
        return Math.max(Math.round(numeric), 1);
    };

    for (const definition of definitions) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: definition.name,
            callback: (args, value) => {
                const forceApply = String(args?.force || '').toLowerCase() === 'true';
                if (value === undefined || value === null || (value === '' && !forceApply)) {
                    return String(oai_settings[definition.settingKey] || '');
                }
                const nextValue = String(value);
                const changed = oai_settings[definition.settingKey] !== nextValue;
                oai_settings[definition.settingKey] = nextValue;
                if (changed && oai_settings.chat_completion_source === chat_completion_sources.CUSTOM) {
                    customConnectionEdited(definition.settingKey);
                }
                renderAdditionalParametersSummary();
                saveSettingsDebounced();
                return String(oai_settings[definition.settingKey] || '');
            },
            returns: definition.label,
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: t`value`,
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                }),
            ],
            helpString: t`Sets ${definition.label}. Gets current value if no argument is provided.`,
        }));
    }

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'function-calling-plain-text',
        callback: (args, value) => {
            const forceApply = String(args?.force || '').toLowerCase() === 'true';
            if (!String(value ?? '').trim() && !forceApply) {
                return String(Boolean(oai_settings.function_calling_plain_text));
            }
            oai_settings.function_calling_plain_text = parseBooleanValue(value);
            saveSettingsDebounced();
            return String(Boolean(oai_settings.function_calling_plain_text));
        },
        returns: t`plain-text function calling state`,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`value`,
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
        ],
        helpString: t`Sets plain-text function calling mode. Gets current value if no argument is provided.`,
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'function-calling-plain-text-error-retry',
        callback: (args, value) => {
            const forceApply = String(args?.force || '').toLowerCase() === 'true';
            if (!String(value ?? '').trim() && !forceApply) {
                return String(Boolean(oai_settings.function_calling_plain_text_error_retry));
            }
            oai_settings.function_calling_plain_text_error_retry = parseBooleanValue(value);
            saveSettingsDebounced();
            return String(Boolean(oai_settings.function_calling_plain_text_error_retry));
        },
        returns: t`plain-text function calling error retry state`,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`value`,
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
        ],
        helpString: t`Sets plain-text function call error retry. Gets current value if no argument is provided.`,
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'function-calling-plain-text-error-retry-max-attempts',
        callback: (args, value) => {
            const forceApply = String(args?.force || '').toLowerCase() === 'true';
            if (!String(value ?? '').trim() && !forceApply) {
                return String(clampPlainTextRetryAttempts(oai_settings.function_calling_plain_text_error_retry_max_attempts));
            }
            oai_settings.function_calling_plain_text_error_retry_max_attempts = clampPlainTextRetryAttempts(value);
            saveSettingsDebounced();
            return String(oai_settings.function_calling_plain_text_error_retry_max_attempts);
        },
        returns: t`plain-text function calling retry attempts`,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`value`,
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
        ],
        helpString: t`Sets plain-text function call retry attempts. Gets current value if no argument is provided.`,
    }));

    // Cache toggles. These must be registered as slash commands so that
    // applyConnectionProfile() in connection-manager can translate the
    // kebab-case profile keys back into oai_settings when a profile is loaded.
    // Without the registration the profile field exists but never reaches
    // generate_data on the request path.
    const registerCacheBooleanCommand = (commandName, settingKey, label, help, syncSelector = '') => {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: commandName,
            callback: (args, value) => {
                const forceApply = String(args?.force || '').toLowerCase() === 'true';
                if (!String(value ?? '').trim() && !forceApply) {
                    return String(Boolean(oai_settings[settingKey]));
                }
                oai_settings[settingKey] = parseBooleanValue(value);
                if (syncSelector) {
                    $(syncSelector).prop('checked', Boolean(oai_settings[settingKey]));
                }
                saveSettingsDebounced();
                return String(Boolean(oai_settings[settingKey]));
            },
            returns: label,
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: t`value`,
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                }),
            ],
            helpString: help,
        }));
    };

    registerCacheBooleanCommand(
        'claude-enable-system-prompt-cache',
        'claude_enable_system_prompt_cache',
        t`Claude system prompt cache toggle state`,
        t`Sets Claude system prompt caching on/off. Gets current value if no argument is provided.`,
    );
    registerCacheBooleanCommand(
        'claude-extended-ttl',
        'claude_extended_ttl',
        t`Claude extended (1h) cache TTL state`,
        t`Sets Claude cache TTL to 1h (true) or 5m (false). Gets current value if no argument is provided.`,
    );
    registerCacheBooleanCommand(
        'gemini-enable-system-prompt-cache',
        'gemini_enable_system_prompt_cache',
        t`OpenRouter Gemini system prompt cache toggle state`,
        t`Sets OpenRouter Gemini system prompt caching on/off. Gets current value if no argument is provided.`,
    );
    registerCacheBooleanCommand(
        'gemini-enable-history-cache',
        'gemini_enable_history_cache',
        t`OpenRouter Gemini history cache toggle state`,
        t`Sets OpenRouter Gemini stable history caching on/off. Gets current value if no argument is provided.`,
    );

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'gemini-cache-keep-recent-turns',
        callback: (args, value) => {
            if (!String(value ?? '').trim() && String(args?.force || '').toLowerCase() !== 'true') {
                return String(oai_settings.gemini_cache_keep_recent_turns ?? 2);
            }
            const turns = Number(value);
            if (!Number.isInteger(turns) || turns < 1) {
                throw new Error(t`Uncached turns must be a positive integer.`);
            }
            oai_settings.gemini_cache_keep_recent_turns = turns;
            saveSettingsDebounced();
            return String(turns);
        },
        returns: t`Number of recent turns excluded from Gemini history caching`,
        unnamedArgumentList: [SlashCommandArgument.fromProps({
            description: t`value`, typeList: [ARGUMENT_TYPE.NUMBER], isRequired: false,
        })],
        helpString: t`Keeps this many completed turns plus the current input outside the cache. Default: 2.`,
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'claude-caching-at-depth',
        callback: (args, value) => {
            const forceApply = String(args?.force || '').toLowerCase() === 'true';
            if (!String(value ?? '').trim() && !forceApply) {
                return String(Number(oai_settings.claude_caching_at_depth ?? -1));
            }
            const numeric = Number(value);
            if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
                throw new Error(t`Value must be an integer (-1 to disable, >= 0 to enable at that depth).`);
            }
            oai_settings.claude_caching_at_depth = numeric < 0 ? -1 : numeric;
            saveSettingsDebounced();
            return String(oai_settings.claude_caching_at_depth);
        },
        returns: t`Claude caching-at-depth value`,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`value`,
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
        ],
        helpString: t`Sets Claude caching-at-depth (-1 to disable). Gets current value if no argument is provided.`,
    }));

    // OpenRouter per-source knobs. Without a slash command they have no
    // hook into connection-manager's per-profile snapshot/apply pipeline,
    // so they end up sharing a single global value across profiles.
    const registerOpenRouterListCommand = (commandName, settingKey, selector, onAfterApply, label, help) => {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: commandName,
            callback: (args, value) => {
                const forceApply = String(args?.force || '').toLowerCase() === 'true';
                const raw = String(value ?? '').trim();
                if (!raw && !forceApply) {
                    return JSON.stringify(Array.isArray(oai_settings[settingKey]) ? oai_settings[settingKey] : []);
                }
                const parsed = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : [];
                if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
                    throw new Error(t`Value must be a JSON-serialized array of strings.`);
                }
                oai_settings[settingKey] = parsed;
                // Refresh the widget without dropping selected entries disabled for the current model.
                $(selector).val(parsed).trigger('change.select2');
                if (typeof onAfterApply === 'function') {
                    onAfterApply();
                }
                saveSettingsDebounced();
                return JSON.stringify(oai_settings[settingKey]);
            },
            returns: label,
            namedArgumentList: [
                SlashCommandNamedArgument.fromProps({
                    name: 'force',
                    description: t`force set an empty value`,
                    typeList: [ARGUMENT_TYPE.BOOLEAN],
                    defaultValue: 'false',
                    enumList: commonEnumProviders.boolean('trueFalse')(),
                }),
            ],
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: t`JSON-encoded list`,
                    typeList: [ARGUMENT_TYPE.LIST, ARGUMENT_TYPE.STRING],
                    isRequired: false,
                }),
            ],
            helpString: help,
        }));
    };

    registerOpenRouterListCommand(
        'openrouter-providers',
        'openrouter_providers',
        '#openrouter_providers_chat',
        () => updateOpenRouterProvidersWarning('#openrouter_providers_chat'),
        t`OpenRouter provider allowlist`,
        t`Sets the OpenRouter Model Providers allowlist (JSON-encoded array). Gets the current list if no value is provided.`,
    );

    registerOpenRouterListCommand(
        'openrouter-quantizations',
        'openrouter_quantizations',
        '#openrouter_quantizations_chat',
        null,
        t`OpenRouter quantization allowlist`,
        t`Sets the OpenRouter Model Quantizations allowlist (JSON-encoded array). Gets the current list if no value is provided.`,
    );

    registerCacheBooleanCommand(
        'openrouter-allow-fallbacks',
        'openrouter_allow_fallbacks',
        t`OpenRouter allow fallback providers state`,
        t`Sets OpenRouter "Allow fallback providers" on/off. Gets current value if no argument is provided.`,
        '#openrouter_allow_fallbacks',
    );

    registerCacheBooleanCommand(
        'openrouter-use-fallback',
        'openrouter_use_fallback',
        t`OpenRouter allow fallback models state`,
        t`Sets OpenRouter "Allow fallback models" on/off. Gets current value if no argument is provided.`,
        '#openrouter_use_fallback',
    );

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'openrouter-middleout',
        callback: (args, value) => {
            const forceApply = String(args?.force || '').toLowerCase() === 'true';
            const raw = String(value ?? '').trim().toLowerCase();
            if (!raw && !forceApply) {
                return String(oai_settings.openrouter_middleout || openrouter_middleout_types.ON);
            }
            const allowed = Object.values(openrouter_middleout_types);
            if (!allowed.includes(raw)) {
                throw new Error(t`Value must be one of: ${allowed.join(', ')}.`);
            }
            oai_settings.openrouter_middleout = raw;
            $('#openrouter_middleout').val(raw).trigger('change');
            saveSettingsDebounced();
            return String(oai_settings.openrouter_middleout);
        },
        returns: t`OpenRouter middle-out transform mode`,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`auto | on | off`,
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
                enumList: Object.values(openrouter_middleout_types).map(v => new SlashCommandEnumValue(v)),
            }),
        ],
        helpString: t`Sets the OpenRouter Middle-out transform mode. Gets current value if no argument is provided.`,
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'custom-models',
        callback: (args, value) => {
            const forceApply = String(args?.force || '').toLowerCase() === 'true';
            const raw = String(value ?? '').trim();
            if (!raw && !forceApply) {
                return JSON.stringify(getCustomModels());
            }
            const parsed = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : [];
            if (!Array.isArray(parsed)) {
                throw new Error(t`Value must be a JSON-serialized array of strings.`);
            }
            setCustomModels(parsed);
            refreshCustomModelsEditor();
            syncCustomModelsToModelPicker({ triggerModelChange: true });
            saveSettingsDebounced();
            return JSON.stringify(getCustomModels());
        },
        returns: t`custom models list`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'force',
                description: t`force set an empty value`,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`JSON-encoded list of model IDs`,
                typeList: [ARGUMENT_TYPE.LIST, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
        ],
        helpString: t`Sets the custom model IDs list (JSON-encoded array). Saved with the current connection profile. Gets current list if no argument is provided.`,
    }));
}

let customConnectionRevision = 0;
let customConnectionTransition = 0;
let settingsSaveDeferred = false;

/** Longest a transition may hold back settings saves and status updates before it is released for its owner. */
const CUSTOM_CONNECTION_TRANSITION_TIMEOUT = 30000;

/**
 * Suppress connection-dependent requests during a profile's final overlay.
 * @returns {() => void} Release function. Safe to call more than once.
 */
export function beginCustomConnectionTransition() {
    customConnectionTransition++;
    let released = false;
    let timer = null;
    const release = () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        customConnectionTransition--;
        // A save requested during the transition was held back, not dropped.
        if (customConnectionTransition === 0 && settingsSaveDeferred) {
            settingsSaveDeferred = false;
            saveSettingsDebounced();
        }
    };
    // Settings saves are held back while a transition is open, so one that never ends must not stay open.
    timer = setTimeout(() => {
        console.warn('A Custom connection transition was not released in time. Releasing it so settings can be saved again.');
        release();
    }, CUSTOM_CONNECTION_TRANSITION_TIMEOUT);
    return release;
}

/**
 * Holds a settings save back while a Custom connection transition is open.
 * The save is repeated once the last open transition is released.
 * @returns {boolean} True if the save was held back and the caller should not save now
 */
export function deferSettingsSaveForCustomConnection() {
    if (!customConnectionTransition) return false;
    settingsSaveDeferred = true;
    return true;
}

/** Whether the active Custom tuple is being restored by a Profile. */
export function isCustomConnectionTransition() {
    return customConnectionTransition > 0;
}

/** Reproject a restored tuple after a compositional load or rollback. */
export function refreshCustomConnection() {
    renderCustomProviderSetup();
    updateSecretDisplay();
}

/** Publish the final tuple after staging has ended; only real connection replacements invalidate discovery. */
export function commitCustomConnection(oldProviderId, reason = 'profile restore') {
    customConnectionChanged(reason, { oldProviderId, invalidateStatus: true, clearModels: true, clearKey: true });
}

/** Connect the committed Chat Completion source once, without submitting pending key input. */
export async function connectChatCompletion() {
    startStatusLoading();
    await getStatusOpen();
}

function currentCustomSecretId() {
    const customSecrets = Array.isArray(secret_state[SECRET_KEYS.CUSTOM]) ? secret_state[SECRET_KEYS.CUSTOM] : [];
    return customSecrets.find(item => item.active)?.id ?? null;
}

/** Capture the active tuple for private Profile persistence. */
export function captureCurrentCustomConnection() {
    return captureCustomConnection(oai_settings, currentCustomSecretId());
}

function showCustomProviderError(error) {
    $('#custom_provider_error').text(error.message);
}

function customConnectionChanged(reason, { oldProviderId = oai_settings.custom_provider_state?.active?.provider?.id ?? null, invalidateStatus = false, clearModels = false, clearKey = false } = {}) {
    if (customConnectionTransition) return;
    if (invalidateStatus) {
        customConnectionRevision++;
        cancelStatusCheck();
        $('#custom_provider_error').text('');
        if (main_api === 'openai' && oai_settings.chat_completion_source === 'custom') setOnlineStatus('no_connection');
        resultCheckStatus();
    }
    if (clearModels) {
        model_list = [];
        $('.model_custom_select').empty().append(new Option(t`None`, ''));
    }
    if (clearKey) $('#api_key_custom').val('');
    renderCustomProviderSetup();
    updateSecretDisplay();
    updateFeatureSupportFlags();
    saveSettingsDebounced();
    void eventSource.emit(event_types.CUSTOM_CONNECTION_CHANGED, { oldProviderId, newProviderId: oai_settings.custom_provider_state?.active?.provider?.id ?? null, reason });
}

function customConnectionEdited(field, previousValue) {
    if (customConnectionTransition) return;
    const endpointChanged = field === 'custom_url' && previousValue !== oai_settings.custom_url;
    const active = oai_settings.custom_provider_state?.active;
    if (endpointChanged && active?.credential?.mode === 'reference') {
        try {
            active.credential.endpoint = normalizeCustomEndpoint(oai_settings.custom_url);
        } catch {
            // Keep the existing reference credential intact while custom_url is incomplete or empty.
        }
    }
    customConnectionChanged('edit', { invalidateStatus: endpointChanged || field === 'custom_include_headers', clearModels: endpointChanged });
}

/** Restore a resolved tuple; a missing helper does not prevent using saved values. */
export function restoreCustomConnection(snapshot, reason = 'profile restore') {
    const value = validateCustomSnapshot(snapshot);
    if (value.credential.mode === 'reference' && !secret_state[value.credential.key]?.some(item => item.id === value.credential.id)) throw new Error('The profile key no longer exists. Choose a stored key.');
    if (value.credential.mode === 'legacy-custom' && value.credential.id && !secret_state[SECRET_KEYS.CUSTOM]?.some(item => item.id === value.credential.id)) throw new Error('The captured Custom key no longer exists. Choose a stored key.');
    const oldProviderId = oai_settings.custom_provider_state?.active?.provider?.id ?? null;
    applyCustomSnapshot(oai_settings, value, currentCustomSecretId());
    customConnectionChanged(reason, { oldProviderId, invalidateStatus: true, clearModels: true, clearKey: true });
}

/**
 * Select within Chat Completion / Custom only. No implicit API switch or paid request.
 * @param {string|null} id Opaque registered/saved provider ID, or null for remembered Manual
 * @returns {Promise<void>}
 */
export async function selectCustomProvider(id) {
    if (main_api !== 'openai' || oai_settings.chat_completion_source !== chat_completion_sources.CUSTOM) throw new Error('Select Chat Completion → Custom before choosing a provider setup.');
    const state = oai_settings.custom_provider_state;
    const currentId = state?.active ? (state.active.provider?.id ?? null) : (id === null && state?.manual ? undefined : null);
    if (currentId === id) return;
    const oldProviderId = state?.active?.provider?.id ?? null;
    switchCustomProvider(oai_settings, id, currentCustomSecretId());
    customConnectionChanged('selection', { oldProviderId, invalidateStatus: true, clearModels: true, clearKey: true });
}

/** Bind a masked vault entry to the visible connection, without rotating its category. */
export async function bindCustomCredential(key, id) {
    if (!oai_settings.custom_provider_state?.active) throw new Error('No managed Custom connection is selected.');
    if (!CUSTOM_CREDENTIAL_KEYS.includes(key) || !secret_state[key]?.some(item => item.id === id)) throw new Error('Choose an existing eligible Chat Completion key.');
    const endpoint = normalizeCustomEndpoint(oai_settings.custom_url);
    const revision = customConnectionRevision;
    if (oai_settings.custom_provider_state.active.auth.mode === 'none') throw new Error('This connection does not accept a key.');
    if (endpoint.startsWith('http:') && !await Popup.show.confirm(t`Send a key over HTTP?`, t`This API root is not encrypted. Only approve it on a trusted local network.`)) return;
    if (revision !== customConnectionRevision) throw new Error('The connection changed. Select its key again.');
    oai_settings.custom_provider_state.active.credential = validateCustomSnapshot({ ...captureCurrentCustomConnection(), credential: { mode: 'reference', key, id, endpoint } }).credential;
    customConnectionChanged('edit', { invalidateStatus: true });
}

/** Prefix of a source dropdown option that stands for a named Custom provider setup. */
const CUSTOM_PROVIDER_OPTION_PREFIX = 'custom:';

/**
 * Splits a source dropdown value into the Chat Completion source and, for a named setup, its provider ID.
 * @param {string} value Selected option value
 * @returns {{source: string, providerId?: string}} The source to use and the provider ID if the option names a setup
 */
function parseSourceOption(value) {
    return value.startsWith(CUSTOM_PROVIDER_OPTION_PREFIX)
        ? { source: chat_completion_sources.CUSTOM, providerId: value.slice(CUSTOM_PROVIDER_OPTION_PREFIX.length) }
        : { source: value };
}

/**
 * Lists the named Custom provider setups in the source dropdown, in their own group, and shows the active one as selected.
 * They stay Custom connections: the group only makes them findable by name where every other provider is picked.
 * @param {Map<string, {label: string, owner: string, registered: boolean}>} entries Setups by provider ID, including unavailable saved ones
 * @param {string[]} labels Labels of the registered setups, to tell apart equal names
 * @param {string} activeId Provider ID of the active setup, or an empty string for Manual
 */
function renderCustomProviderSourceOptions(entries, labels, activeId) {
    const select = /** @type {HTMLSelectElement} */ (document.getElementById('chat_completion_source'));
    if (!select) return;
    const groupId = 'chat_completion_custom_providers';
    document.getElementById(groupId)?.remove();

    // Saved setups of removed extensions are only listed while they are the active connection.
    const listed = [...entries].filter(([key, entry]) => entry.registered || key === activeId)
        .sort((a, b) => a[1].label.localeCompare(b[1].label) || a[0].localeCompare(b[0]));
    if (listed.length) {
        const group = document.createElement('optgroup');
        group.id = groupId;
        group.label = t`Custom Providers`;
        for (const [key, entry] of listed) {
            const label = labels.filter(label => label === entry.label).length > 1 ? `${entry.label} (${entry.owner})` : entry.label;
            group.append(new Option(label, CUSTOM_PROVIDER_OPTION_PREFIX + key));
        }
        select.querySelector('optgroup')?.after(group);
    }

    const isCustom = oai_settings.chat_completion_source === chat_completion_sources.CUSTOM;
    select.value = isCustom && activeId ? CUSTOM_PROVIDER_OPTION_PREFIX + activeId : oai_settings.chat_completion_source;
    syncLukerSelect(select);
}

/**
 * Makes the Custom model dropdown show the model in use, adding it to the list if it is not there.
 * The dropdown is the model picker of a named provider, and a stale selection must never be read back as a choice.
 */
function syncCustomModelSelect() {
    const select = /** @type {HTMLSelectElement} */ (document.getElementById('model_custom_select'));
    if (!select) return;
    const model = oai_settings.custom_model ?? '';
    if (model && ![...select.options].some(option => option.value === model)) {
        select.add(new Option(model, model));
    }
    select.value = model;
    syncLukerSelect(select);
}

let lastCredentialSelectOptions = null;

function renderCustomProviderSetup() {
    const state = oai_settings.custom_provider_state;
    const card = document.getElementById('custom_provider_card');
    if (!card) return;
    if (state && state.version !== 1) {
        $('#custom_provider_card, #custom_credential_binding, #custom_provider_advanced').addClass('displayNone');
        showCustomProviderError(new Error('Unsupported Custom provider state version. Keep this record and use a supporting build.'));
        return;
    }
    const registrations = listCustomProviders();
    const active = state?.active;
    const id = active?.provider?.id ?? '';
    const saved = Object.values(state?.drafts ?? {});
    if (active?.provider) saved.push({ provider: active.provider });
    const entries = new Map(registrations.map(entry => [entry.id, { label: entry.definition.label, owner: entry.ownerExtension, registered: true }]));
    for (const slot of saved) {
        if (!entries.has(slot.provider.id)) entries.set(slot.provider.id, { label: `${slot.provider.label} (${t`extension unavailable`})`, owner: slot.provider.id.split(':')[0], registered: false });
    }
    const labels = registrations.map(entry => entry.definition.label);
    renderCustomProviderSourceOptions(entries, labels, id);

    // The provider card: who this is and which extension added it. Hidden for the Manual connection.
    const named = Boolean(active?.provider);
    const definition = getCustomProvider(id);
    const entry = entries.get(id);
    $('#custom_provider_card').toggleClass('displayNone', !named);
    $('#custom_provider_name').text(entry?.label ?? '');
    $('#custom_provider_owner').text((entry?.owner ?? '').replace(/^third-party\//, ''));
    $('#custom_provider_info').text(named ? definition ? definition.note ?? '' : t`extension unavailable` : '');
    // A place for the provider's own inputs. It is emptied whenever another connection takes over.
    const slot = document.getElementById('custom_provider_extension_settings');
    // Also when the provider's extension is gone: its inputs would look alive without doing anything.
    if (slot && (slot.dataset.provider !== id || !definition)) {
        slot.replaceChildren();
        slot.dataset.provider = id;
    }
    applyCustomProviderControls();
    for (const [selector, url] of [['#custom_provider_documentation', definition?.documentationUrl], ['#custom_provider_support', definition?.supportUrl]]) $(selector).attr('href', url ?? '').toggleClass('displayNone', !url);

    for (const [field, selector] of [['custom_url', '#custom_api_url_text'], ['custom_model', '#custom_model_id'], ['custom_prompt_post_processing', '#custom_prompt_post_processing'], ['custom_include_headers', '#custom_include_headers'], ['custom_include_body', '#custom_include_body'], ['custom_exclude_body', '#custom_exclude_body']]) $(selector).val(oai_settings[field]);
    if (active?.models.suggestions?.length && !model_list.length) {
        const models = /** @type {HTMLSelectElement} */ (document.getElementById('model_custom_select'));
        if (models) {
            models.replaceChildren(new Option(t`None`, ''), ...active.models.suggestions.map(model => new Option(model.label ?? model.id, model.id)));
        }
    }
    syncCustomModelSelect();
    $('#custom_credential_binding').toggleClass('displayNone', !active);
    $('#api_key_custom').prop('disabled', active?.auth.mode === 'none');

    // A named provider brings its own endpoint and model source, so the manual fields step back.
    // The Advanced switch brings them back, together with the actions that change the setup itself.
    const details = !named || Boolean($('#custom_provider_details_toggle').prop('checked'));
    const otherDrafts = saved.some(slot => slot.provider.id !== id);
    $('#custom_provider_advanced').toggleClass('displayNone', !named && !otherDrafts);
    $('#custom_provider_details').toggleClass('displayNone', !named);
    $('#custom_provider_actions').toggleClass('displayNone', !details || (!named && !otherDrafts));
    $('#custom_endpoint_block').toggleClass('displayNone', !details);
    $('#custom_key_block').toggleClass('displayNone', named && active.auth.mode === 'none');
    $('#custom_key_optional').toggleClass('displayNone', named && active.auth.mode !== 'none' && active.auth.required);
    $('#custom_model_id_block').toggleClass('displayNone', !details && active.models.mode === 'discover');
    $('#custom_model_select_block').toggleClass('displayNone', !details && active.models.mode === 'manual' && !active.models.suggestions?.length);
    $('#custom_key_title').text(named ? t`API Key` : t`Custom API Key`);
    $('#custom_model_select_title').text(named ? t`Model` : t`Available Models`);
    // Prompt post-processing is shared by several sources. For a named provider it is one of the connection details.
    const isCustomSource = oai_settings.chat_completion_source === chat_completion_sources.CUSTOM;
    $('#prompt_post_processing_form').toggleClass('displayNone', isCustomSource && !details);
    const modified = definition && CUSTOM_CONNECTION_FIELDS.some(field => definition.defaults[field] !== oai_settings[field]);
    $('#custom_provider_modified').text(named && definition ? modified ? t`Changed from the provider defaults.` : t`Using the provider defaults.` : '');
    $('#custom_provider_reset').prop('disabled', !definition).toggleClass('displayNone', !named);
    $('#custom_provider_detach').prop('disabled', !named).toggleClass('displayNone', !named);
    $('#custom_provider_forget').prop('disabled', !otherDrafts);
    const credentialSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('custom_credential_select'));
    if (!credentialSelect) return;
    const unboundLabel = t`Choose a saved key`;
    const unboundDisabled = active?.auth.mode === 'none';
    const showNoKey = Boolean(active && (active.auth.mode === 'none' || !active.auth.required));
    const showLegacy = active?.credential.mode === 'legacy-custom';
    const showSavedKeys = Boolean(isCustomSource && active && active.auth.mode !== 'none');
    const noKeyLabel = showNoKey ? t`No key` : '';
    const legacyLabel = showLegacy ? t`Captured Manual key selection` : '';
    const unlabeledLabel = showSavedKeys ? t`Unlabeled` : '';
    const secretStateRef = showSavedKeys ? secret_state : null;
    const optionsUnchanged = lastCredentialSelectOptions !== null
        && lastCredentialSelectOptions.select === credentialSelect
        && lastCredentialSelectOptions.unboundLabel === unboundLabel
        && lastCredentialSelectOptions.unboundDisabled === unboundDisabled
        && lastCredentialSelectOptions.showNoKey === showNoKey
        && lastCredentialSelectOptions.noKeyLabel === noKeyLabel
        && lastCredentialSelectOptions.showLegacy === showLegacy
        && lastCredentialSelectOptions.legacyLabel === legacyLabel
        && lastCredentialSelectOptions.showSavedKeys === showSavedKeys
        && lastCredentialSelectOptions.unlabeledLabel === unlabeledLabel
        && lastCredentialSelectOptions.secretStateRef === secretStateRef;

    if (!optionsUnchanged) {
        const fragment = document.createDocumentFragment();
        const unbound = new Option(unboundLabel, 'unbound');
        unbound.disabled = unboundDisabled;
        fragment.append(unbound);
        if (showNoKey) fragment.append(new Option(noKeyLabel, 'none'));
        if (showLegacy) fragment.append(new Option(legacyLabel, 'legacy'));
        if (showSavedKeys) {
            for (const key of CUSTOM_CREDENTIAL_KEYS) {
                for (const secret of secret_state[key] ?? []) {
                    fragment.append(new Option(`${key.replace('api_key_', '')}: ${secret.label || unlabeledLabel} (••••••••)`, JSON.stringify([key, secret.id])));
                }
            }
        }
        credentialSelect.replaceChildren(fragment);
        lastCredentialSelectOptions = {
            select: credentialSelect,
            unboundLabel,
            unboundDisabled,
            showNoKey,
            noKeyLabel,
            showLegacy,
            legacyLabel,
            showSavedKeys,
            unlabeledLabel,
            secretStateRef,
        };
    }

    credentialSelect.value = active?.credential.mode === 'reference'
        ? (showSavedKeys ? JSON.stringify([active.credential.key, active.credential.id]) : 'unbound')
        : active?.credential.mode === 'none'
            ? 'none'
            : active?.credential.mode === 'legacy-custom'
                ? 'legacy'
                : 'unbound';
    syncLukerSelect(credentialSelect);
    syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('custom_prompt_post_processing')));
}

function initCustomProviderSetup() {
    const handleError = error => { showCustomProviderError(error); renderCustomProviderSetup(); };
    $('#custom_provider_details_toggle').on('input', renderCustomProviderSetup);
    $('#custom_credential_select').on('change', async function () {
        const value = String($(this).val());
        try {
            if (value === 'unbound') {
                oai_settings.custom_provider_state.active.credential = validateCustomSnapshot({ ...captureCurrentCustomConnection(), credential: { mode: 'unbound' } }).credential;
                customConnectionChanged('edit', { invalidateStatus: true });
            } else if (value === 'none') {
                const active = oai_settings.custom_provider_state.active;
                if (active.auth.mode !== 'none' && active.auth.required) throw new Error('This provider requires a key.');
                active.credential = validateCustomSnapshot({ ...captureCurrentCustomConnection(), credential: { mode: 'none' } }).credential;
                customConnectionChanged('edit', { invalidateStatus: true });
            } else if (value && value !== 'legacy') await bindCustomCredential(...JSON.parse(value));
        } catch (error) { handleError(error); }
    });
    $('#custom_provider_reset').on('click', async () => {
        const active = oai_settings.custom_provider_state?.active;
        const definition = getCustomProvider(active?.provider?.id);
        if (!definition || !await Popup.show.confirm(t`Reset provider defaults?`, t`This replaces the connection fields. Your stored keys are kept.`)) return;
        const credential = reconcileCustomCredential(definition.auth, active.credential, definition.defaults.custom_url);
        restoreCustomConnection({ version: 1, settings: definition.defaults, provider: active.provider, models: definition.models, auth: definition.auth, credential }, 'reset');
    });
    $('#custom_provider_detach').on('click', () => {
        const snapshot = captureCurrentCustomConnection();
        snapshot.provider = null;
        restoreCustomConnection(snapshot, 'detach');
    });
    $('#custom_provider_forget').on('click', async () => {
        const state = ensureCustomProviderState(oai_settings);
        const select = document.createElement('select');
        for (const [id, snapshot] of Object.entries(state.drafts)) select.add(new Option(snapshot.provider.label, id));
        if (!select.options.length || !await Popup.show.confirm(t`Forget saved setup?`, select)) return;
        delete state.drafts[select.value];
        renderCustomProviderSetup();
        saveSettingsDebounced();
    });
    eventSource.on(event_types.CUSTOM_PROVIDER_REGISTRY_CHANGED, renderCustomProviderSetup);
    eventSource.on(event_types.SETTINGS_LOADED_AFTER, renderCustomProviderSetup);
    eventSource.on(event_types.SECRET_WRITTEN, renderCustomProviderSetup);
    eventSource.on(event_types.SECRET_EDITED, renderCustomProviderSetup);
    eventSource.on(event_types.SECRET_ROTATED, renderCustomProviderSetup);
    eventSource.on(event_types.SECRET_DELETED, () => {
        const active = oai_settings.custom_provider_state?.active;
        const cred = active?.credential;
        const missingReference = cred?.mode === 'reference'
            && (!Array.isArray(secret_state[cred.key]) || !secret_state[cred.key].some(item => item.id === cred.id));
        const missingLegacy = cred?.mode === 'legacy-custom'
            && cred.id
            && (!Array.isArray(secret_state[SECRET_KEYS.CUSTOM]) || !secret_state[SECRET_KEYS.CUSTOM].some(item => item.id === cred.id));
        if (active && (missingReference || missingLegacy)) {
            const fallbackMode = active.auth?.mode === 'none' ? 'none' : 'unbound';
            active.credential = validateCustomSnapshot({
                ...captureCurrentCustomConnection(),
                credential: { mode: fallbackMode },
            }).credential;
            customConnectionChanged('edit', { invalidateStatus: true });
            return;
        }
        renderCustomProviderSetup();
    });
    eventSource.on(event_types.CHATCOMPLETION_SOURCE_CHANGED, renderCustomProviderSetup);
    renderCustomProviderSetup();
}

export function initOpenAI() {
    initCustomProviderSetup();
    void ensureAllBuiltinPresetsLoaded().catch((err) => {
        console.warn('[openai] Built-in preset preload failed:', err);
    });

    planControls = initChatGPTPlanControls({
        getAuthMode: () => oai_settings.responses_auth,
        setAuthMode: (nextMode) => {
            const prevMode = normalizeResponsesAuthMode(oai_settings.responses_auth);
            if (prevMode !== nextMode) {
                responsesModeModels.set(prevMode, String(oai_settings.openai_responses_model || ''));
                oai_settings.responses_auth = nextMode;
                oai_settings.openai_responses_model = responsesModeModels.get(nextMode) || '';
                saveSettingsDebounced();
            }
        },
        isResponsesSource: () => oai_settings.chat_completion_source === chat_completion_sources.OPENAI_RESPONSES,
        getHeaders: getRequestHeaders,
        translate,
        resetModels: resetResponsesPlanModels,
        reconnect: reconnectOpenAi,
        showWelcome: () => Popup.show.text(
            t`You're using your ChatGPT plan`,
            t`Eligible requests now use your ChatGPT plan. Manage your limits in ChatGPT settings.`,
        ),
        switchToChatGPTPlan: () => {
            const prevMode = normalizeResponsesAuthMode(oai_settings.responses_auth);
            if (prevMode !== 'chatgpt') {
                responsesModeModels.set(prevMode, String(oai_settings.openai_responses_model || ''));
                oai_settings.responses_auth = 'chatgpt';
                oai_settings.openai_responses_model = responsesModeModels.get('chatgpt') || '';
                saveSettingsDebounced();
            }
            if (oai_settings.chat_completion_source !== chat_completion_sources.OPENAI_RESPONSES) {
                $('#chat_completion_source').val(chat_completion_sources.OPENAI_RESPONSES).trigger('change');
            } else {
                planControls?.sync();
                resetResponsesPlanModels();
                reconnectOpenAi();
            }
        },
    });

    eventSource.on(event_types.SETTINGS_LOADED, () => {
        if (planControls?.sync() && isChatGPTPlanSettings(oai_settings)) {
            resetResponsesPlanModels();
        }
    });
    eventSource.on(event_types.CONNECTION_PROFILE_LOADED, () => {
        if (planControls?.sync() && isChatGPTPlanSettings(oai_settings)) {
            resetResponsesPlanModels();
            reconnectOpenAi();
        }
    });

    registerConnectionProfileAdditionalParameterSlashCommands();

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'proxy',
        callback: runProxyCallback,
        returns: 'current proxy',
        namedArgumentList: [],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'name',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
                enumProvider: () => proxies.map(preset => new SlashCommandEnumValue(preset.name, preset.url)),
            }),
        ],
        helpString: 'Sets a proxy preset by name.',
    }));

    $('#test_api_button').on('click', testApiConnection);
    $('#encoding_tokenizer').on('change', () => biasCache = undefined);

    $('#temp_openai').on('input', function () {
        oai_settings.temp_openai = Number($(this).val());
        $('#temp_counter_openai').val(Number($(this).val()).toFixed(2));
        saveSettingsDebounced();
    });

    $('#freq_pen_openai').on('input', function () {
        oai_settings.freq_pen_openai = Number($(this).val());
        $('#freq_pen_counter_openai').val(Number($(this).val()).toFixed(2));
        saveSettingsDebounced();
    });

    $('#pres_pen_openai').on('input', function () {
        oai_settings.pres_pen_openai = Number($(this).val());
        $('#pres_pen_counter_openai').val(Number($(this).val()).toFixed(2));
        saveSettingsDebounced();
    });

    $('#top_p_openai').on('input', function () {
        oai_settings.top_p_openai = Number($(this).val());
        $('#top_p_counter_openai').val(Number($(this).val()).toFixed(2));
        saveSettingsDebounced();
    });

    $('#top_k_openai').on('input', function () {
        oai_settings.top_k_openai = Number($(this).val());
        $('#top_k_counter_openai').val(Number($(this).val()).toFixed(0));
        saveSettingsDebounced();
    });

    $('#top_a_openai').on('input', function () {
        oai_settings.top_a_openai = Number($(this).val());
        $('#top_a_counter_openai').val(Number($(this).val()));
        saveSettingsDebounced();
    });

    $('#min_p_openai').on('input', function () {
        oai_settings.min_p_openai = Number($(this).val());
        $('#min_p_counter_openai').val(Number($(this).val()));
        saveSettingsDebounced();
    });

    $('#repetition_penalty_openai').on('input', function () {
        oai_settings.repetition_penalty_openai = Number($(this).val());
        $('#repetition_penalty_counter_openai').val(Number($(this).val()));
        saveSettingsDebounced();
    });

    $('#openai_max_context').on('input', function () {
        oai_settings.openai_max_context = Number($(this).val());
        $('#openai_max_context_counter').val(`${$(this).val()}`);
        calculateOpenRouterCost();
        calculateElectronHubCost();
        calculateChutesCost();
        saveSettingsDebounced();
    });

    $('#openai_max_tokens').on('input', function () {
        oai_settings.openai_max_tokens = Number($(this).val());
        calculateOpenRouterCost();
        calculateElectronHubCost();
        calculateChutesCost();
        saveSettingsDebounced();
    });

    $('#stream_toggle').on('change', function () {
        oai_settings.stream_openai = !!$('#stream_toggle').prop('checked');
        saveSettingsDebounced();
    });

    $('#use_sysprompt').on('change', function () {
        oai_settings.use_sysprompt = !!$('#use_sysprompt').prop('checked');
        saveSettingsDebounced();
    });

    $('#send_if_empty_textarea').on('input', function () {
        oai_settings.send_if_empty = String($('#send_if_empty_textarea').val());
        saveSettingsDebounced();
    });

    $('#newchat_prompt_textarea').on('input', function () {
        oai_settings.new_chat_prompt = String($('#newchat_prompt_textarea').val());
        saveSettingsDebounced();
    });

    $('#newgroupchat_prompt_textarea').on('input', function () {
        oai_settings.new_group_chat_prompt = String($('#newgroupchat_prompt_textarea').val());
        saveSettingsDebounced();
    });

    $('#newexamplechat_prompt_textarea').on('input', function () {
        oai_settings.new_example_chat_prompt = String($('#newexamplechat_prompt_textarea').val());
        saveSettingsDebounced();
    });

    $('#continue_nudge_prompt_textarea').on('input', function () {
        oai_settings.continue_nudge_prompt = String($('#continue_nudge_prompt_textarea').val());
        saveSettingsDebounced();
    });

    $('#wi_format_textarea').on('input', function () {
        oai_settings.wi_format = String($('#wi_format_textarea').val());
        saveSettingsDebounced();
    });

    $('#scenario_format_textarea').on('input', function () {
        oai_settings.scenario_format = String($('#scenario_format_textarea').val());
        saveSettingsDebounced();
    });

    $('#personality_format_textarea').on('input', function () {
        oai_settings.personality_format = String($('#personality_format_textarea').val());
        saveSettingsDebounced();
    });

    $('#group_nudge_prompt_textarea').on('input', function () {
        oai_settings.group_nudge_prompt = String($('#group_nudge_prompt_textarea').val());
        saveSettingsDebounced();
    });

    $('#update_oai_preset').on('click', async function () {
        if (isCharacterBoundPresetOptionSelected()) {
            // The "update preset" button targets oai_settings.preset_settings_openai,
            // which during character-bound mode still points to the pre-bind preset
            // (onSettingsPresetChange skips updating it). Writing to that name would
            // silently overwrite an unrelated global preset with the bound body.
            // Instead, force-flush the snapshot back to the character card.
            await syncCharacterBoundPresetFromSettings();
            toastr.success(t`Preset updated`);
            return;
        }
        const name = oai_settings.preset_settings_openai;
        await saveOpenAIPreset(name, oai_settings, false);
        saveSettingsDebounced(0, { directSave: true });
        toastr.success(t`Preset updated`);
    });

    $('#newchat_prompt_restore').on('click', function () {
        oai_settings.new_chat_prompt = default_new_chat_prompt;
        $('#newchat_prompt_textarea').val(oai_settings.new_chat_prompt);
        saveSettingsDebounced();
    });

    $('#newgroupchat_prompt_restore').on('click', function () {
        oai_settings.new_group_chat_prompt = default_new_group_chat_prompt;
        $('#newgroupchat_prompt_textarea').val(oai_settings.new_group_chat_prompt);
        saveSettingsDebounced();
    });

    $('#newexamplechat_prompt_restore').on('click', function () {
        oai_settings.new_example_chat_prompt = default_new_example_chat_prompt;
        $('#newexamplechat_prompt_textarea').val(oai_settings.new_example_chat_prompt);
        saveSettingsDebounced();
    });

    $('#continue_nudge_prompt_restore').on('click', function () {
        oai_settings.continue_nudge_prompt = default_continue_nudge_prompt;
        $('#continue_nudge_prompt_textarea').val(oai_settings.continue_nudge_prompt);
        saveSettingsDebounced();
    });

    $('#wi_format_restore').on('click', function () {
        oai_settings.wi_format = default_wi_format;
        $('#wi_format_textarea').val(oai_settings.wi_format);
        saveSettingsDebounced();
    });

    $('#scenario_format_restore').on('click', function () {
        oai_settings.scenario_format = default_scenario_format;
        $('#scenario_format_textarea').val(oai_settings.scenario_format);
        saveSettingsDebounced();
    });

    $('#personality_format_restore').on('click', function () {
        oai_settings.personality_format = default_personality_format;
        $('#personality_format_textarea').val(oai_settings.personality_format);
        saveSettingsDebounced();
    });

    $('#group_nudge_prompt_restore').on('click', function () {
        oai_settings.group_nudge_prompt = default_group_nudge_prompt;
        $('#group_nudge_prompt_textarea').val(oai_settings.group_nudge_prompt);
        saveSettingsDebounced();
    });

    $('#openai_bypass_status_check').on('input', function () {
        oai_settings.bypass_status_check = !!$(this).prop('checked');
        getStatusOpen();
        saveSettingsDebounced();
    });

    const syncBaseUrlSlotForSource = (source, baseUrl) => {
        const normalizedSource = String(source || '').trim();
        if (!normalizedSource) {
            return;
        }
        if (!oai_settings.base_urls_by_source || typeof oai_settings.base_urls_by_source !== 'object' || Array.isArray(oai_settings.base_urls_by_source)) {
            oai_settings.base_urls_by_source = {};
        }
        const trimmedUrl = String(baseUrl || '').trim();
        if (trimmedUrl) {
            oai_settings.base_urls_by_source[normalizedSource] = trimmedUrl;
        } else {
            delete oai_settings.base_urls_by_source[normalizedSource];
        }
    };

    $('#chat_completion_source').on('change', function (event, data) {
        const { source, providerId } = parseSourceOption(String($(this).find(':selected').val() || '').trim());
        if (customConnectionTransition) {
            oai_settings.chat_completion_source = source;
            toggleChatCompletionForms();
            return;
        }
        customConnectionRevision++;
        cancelStatusCheck('Chat Completion source changed');
        model_list = [];
        const previousSource = String(oai_settings.chat_completion_source || '').trim();
        const nextSource = source;
        oai_settings.chat_completion_source = nextSource;
        if (previousSource && nextSource && previousSource !== nextSource) {
            syncBaseUrlSlotForSource(previousSource, oai_settings.base_url);
            const slotMap = (oai_settings.base_urls_by_source && typeof oai_settings.base_urls_by_source === 'object' && !Array.isArray(oai_settings.base_urls_by_source))
                ? oai_settings.base_urls_by_source
                : {};
            const restoredBaseUrl = String(slotMap[nextSource] || '').trim();
            oai_settings.base_url = restoredBaseUrl;
            $('#openai_base_url').val(restoredBaseUrl);
            updateReverseProxyConflictWarning();
        }
        toggleChatCompletionForms();
        saveSettingsDebounced();

        // A named setup was picked, or the user picked plain Custom, which means the Manual connection.
        // Code that only re-triggers this event keeps whichever setup is active.
        const pickedByUser = Boolean(event?.originalEvent);
        const targetProvider = providerId ?? (pickedByUser && source === chat_completion_sources.CUSTOM ? null : undefined);
        const customState = oai_settings.custom_provider_state;
        const activeProvider = customState?.active ? (customState.active.provider?.id ?? null) : (customState?.manual ? undefined : null);
        if (targetProvider !== undefined && targetProvider !== activeProvider) {
            // Selecting a setup never connects on its own: the user chooses a key and clicks Connect.
            void selectCustomProvider(targetProvider).catch(error => { showCustomProviderError(error); renderCustomProviderSetup(); });
        } else {
            if (!data?.skipReconnect) {
                reconnectOpenAi();
            }
            renderCustomProviderSetup();
        }
        forceCharacterEditorTokenize();
        updateFeatureSupportFlags();
        syncLiveReasoningEffortFromPreset();
        syncReasoningEffortUI();
        eventSource.emit(event_types.CHATCOMPLETION_SOURCE_CHANGED, oai_settings.chat_completion_source);
    });

    $('#chat_completion_custom_models_apply').on('click', async function () {
        const modelIds = parseCustomModelList(String($('#chat_completion_custom_models_text').val() || ''));
        setCustomModels(modelIds);
        syncCustomModelsToModelPicker({ triggerModelChange: true });
        refreshCustomModelsEditor();
        saveSettingsDebounced();
        startStatusLoading();
        try {
            await getStatusOpen();
        } catch {
            // getStatusOpen already handles user-facing status/error updates.
        }
        toastr.success(t`Custom models updated.`);
    });

    $('#oai_max_context_unlocked').on('input', function (_e, data) {
        oai_settings.max_context_unlocked = !!$(this).prop('checked');
        if (data?.source !== 'preset') {
            $('#chat_completion_source').trigger('change');
        }
        saveSettingsDebounced();
    });

    $('#openai_token_limit_parameter').on('input', function () {
        oai_settings.openai_token_limit_parameter = String($(this).val());
        saveSettingsDebounced();
    });

    $('#openai_proxy_access_key').on('input', function () {
        oai_settings.proxy_password = String($(this).val());
        saveSettingsDebounced();
    });

    $('#openai_base_url').on('input', function () {
        oai_settings.base_url = String($(this).val()).trim();
        syncBaseUrlSlotForSource(oai_settings.chat_completion_source, oai_settings.base_url);
        updateReverseProxyConflictWarning();
        updateFeatureSupportFlags();
        saveSettingsDebounced();
        reconnectOpenAi();
    });

    $('#openai_proxy_access_key').on('copy cut', function (event) {
        if ($(this).hasClass('masked-secret')) {
            event.preventDefault();
        }
    });

    $('#claude_assistant_prefill').on('input', function () {
        oai_settings.assistant_prefill = String($(this).val());
        saveSettingsDebounced();
    });

    $('#kimi_partial_mode').on('input', function () {
        oai_settings.kimi_partial_mode = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#kimi_partial_content').on('input', function () {
        oai_settings.kimi_partial_content = String($(this).val());
        saveSettingsDebounced();
    });

    $('#kimi_partial_name_source').on('change', function () {
        oai_settings.kimi_partial_name_source = String($(this).val());
        saveSettingsDebounced();
        updateKimiPartialNameVisibility();
    });

    $('#kimi_partial_name').on('input', function () {
        oai_settings.kimi_partial_name = String($(this).val());
        saveSettingsDebounced();
    });

    $('#openrouter_use_fallback').on('input', function () {
        oai_settings.openrouter_use_fallback = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#openrouter_allow_fallbacks').on('input', function () {
        oai_settings.openrouter_allow_fallbacks = !!$(this).prop('checked');
        updateOpenRouterProvidersWarning('#openrouter_providers_chat');
        saveSettingsDebounced();
    });

    $('#openrouter_middleout').on('input', function () {
        oai_settings.openrouter_middleout = String($(this).val());
        saveSettingsDebounced();
    });

    $('#squash_system_messages').on('input', function () {
        oai_settings.squash_system_messages = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#openai_media_inlining').on('input', function () {
        oai_settings.media_inlining = !!$(this).prop('checked');
        updateFeatureSupportFlags();
        saveSettingsDebounced();
    });

    $('#openai_inline_image_quality').on('input', function () {
        oai_settings.inline_image_quality = String($(this).val());
        saveSettingsDebounced();
    });

    $('#continue_prefill').on('input', function () {
        oai_settings.continue_prefill = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#openai_function_calling').on('input', function () {
        oai_settings.function_calling = !!$(this).prop('checked');
        updateFeatureSupportFlags();
        saveSettingsDebounced();
    });

    $('#tool_call_recurse_limit').on('input', function () {
        oai_settings.tool_call_recurse_limit = Number($(this).val());
        $('#tool_call_recurse_limit_counter').val(oai_settings.tool_call_recurse_limit);
        ToolManager.RECURSE_LIMIT = oai_settings.tool_call_recurse_limit;
        saveSettingsDebounced();
    });

    $('#tool_reasoning_mode').on('input', function () {
        oai_settings.tool_reasoning_mode = getToolReasoningMode({
            ...oai_settings,
            tool_reasoning_mode: String($(this).val()),
        });
        saveSettingsDebounced();
    });

    $('#seed_openai').on('input', function () {
        oai_settings.seed = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#n_openai').on('input', function () {
        oai_settings.n = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#custom_api_url_text').on('input', function () {
        const previous = oai_settings.custom_url;
        oai_settings.custom_url = String($(this).val());
        customConnectionEdited('custom_url', previous);
        saveSettingsDebounced();
    });

    $('#responses_url_text').on('input', function () {
        oai_settings.responses_url = String($(this).val());
        saveSettingsDebounced();
    });

    $('#custom_prompt_post_processing').on('change', function () {
        oai_settings.custom_prompt_post_processing = String($(this).val());
        customConnectionEdited('custom_prompt_post_processing');
        updateFeatureSupportFlags();
        saveSettingsDebounced();
    });

    const presetFieldFocuser = createExternalFieldFocuser();
    let isOpeningFunctionCallingSetting = false;
    $('#prompt_post_processing_open_fc').on('click', async function () {
        if (isOpeningFunctionCallingSetting) return;
        const target = document.getElementById('openai_function_calling');
        if (!target) return;

        isOpeningFunctionCallingSetting = true;
        try {
            const leftNavPanel = document.getElementById('left-nav-panel');
            const wasClosed = Boolean(leftNavPanel?.classList.contains('closedDrawer'));
            if (wasClosed) {
                const drawerToggle = $('#ai-config-button > .drawer-toggle');
                if (drawerToggle.length) {
                    await doNavbarIconClick.call(drawerToggle);
                }
                await new Promise(resolve => requestAnimationFrame(resolve));
                if (typeof leftNavPanel?.getAnimations === 'function') {
                    const running = leftNavPanel.getAnimations().filter(anim => anim.playState === 'running');
                    if (running.length) {
                        await Promise.allSettled(running.map(anim => anim.finished));
                    }
                }
            }
            const highlightEl = target.closest('.range-block') || target;
            presetFieldFocuser.focus(target, { highlightEl, block: 'center' });
        } finally {
            isOpeningFunctionCallingSetting = false;
        }
    });

    $('#names_behavior').on('input', function () {
        oai_settings.names_behavior = Number($(this).val());
        setNamesBehaviorControls();
        saveSettingsDebounced();
    });

    $('#azure_base_url').on('input', function () {
        oai_settings.azure_base_url = String($(this).val());
        saveSettingsDebounced();
    });

    $('#azure_deployment_name').on('input', function () {
        oai_settings.azure_deployment_name = String($(this).val());
        saveSettingsDebounced();
    });

    $('#azure_api_version').on('input change', function () {
        oai_settings.azure_api_version = String($(this).val());
        saveSettingsDebounced();
    });

    $('#character_names_none').on('input', function () {
        oai_settings.names_behavior = character_names_behavior.NONE;
        setNamesBehaviorControls();
        saveSettingsDebounced();
    });

    $('#character_names_default').on('input', function () {
        oai_settings.names_behavior = character_names_behavior.DEFAULT;
        setNamesBehaviorControls();
        saveSettingsDebounced();
    });

    $('#character_names_completion').on('input', function () {
        oai_settings.names_behavior = character_names_behavior.COMPLETION;
        setNamesBehaviorControls();
        saveSettingsDebounced();
    });

    $('#character_names_content').on('input', function () {
        oai_settings.names_behavior = character_names_behavior.CONTENT;
        setNamesBehaviorControls();
        saveSettingsDebounced();
    });

    $('#continue_postifx').on('input', function () {
        oai_settings.continue_postfix = String($(this).val());
        setContinuePostfixControls();
        saveSettingsDebounced();
    });

    $('#continue_postfix_none').on('input', function () {
        oai_settings.continue_postfix = continue_postfix_types.NONE;
        setContinuePostfixControls();
        saveSettingsDebounced();
    });

    $('#continue_postfix_space').on('input', function () {
        oai_settings.continue_postfix = continue_postfix_types.SPACE;
        setContinuePostfixControls();
        saveSettingsDebounced();
    });

    $('#continue_postfix_newline').on('input', function () {
        oai_settings.continue_postfix = continue_postfix_types.NEWLINE;
        setContinuePostfixControls();
        saveSettingsDebounced();
    });

    $('#continue_postfix_double_newline').on('input', function () {
        oai_settings.continue_postfix = continue_postfix_types.DOUBLE_NEWLINE;
        setContinuePostfixControls();
        saveSettingsDebounced();
    });

    $('#openai_show_thoughts').on('input', function () {
        oai_settings.show_thoughts = !!$(this).prop('checked');
        setToolReasoningControls();
        saveSettingsDebounced();
    });

    $('#openai_reasoning_effort').on('input', function () {
        const source = String(oai_settings.chat_completion_source || '');
        const token = normalizeReasoningToken(String($(this).val()));
        oai_settings.reasoning_effort_by_source ??= {};
        oai_settings.reasoning_effort_by_source[source] = token;
        oai_settings.reasoning_effort = token;
        syncReasoningEffortUI();
        saveSettingsDebounced();
    });

    $('#openai_verbosity').on('input', function () {
        oai_settings.verbosity = String($(this).val());
        saveSettingsDebounced();
    });

    $('#openai_enable_web_search').on('input', function () {
        oai_settings.enable_web_search = !!$(this).prop('checked');
        calculateOpenRouterCost();
        saveSettingsDebounced();
    });

    $('#openai_request_images').on('input', function () {
        oai_settings.request_images = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#request_image_resolution').on('input', function () {
        oai_settings.request_image_resolution = String($(this).val());
        saveSettingsDebounced();
    });

    $('#request_image_aspect_ratio').on('input', function () {
        oai_settings.request_image_aspect_ratio = String($(this).val());
        saveSettingsDebounced();
    });

    if (!CSS.supports('field-sizing', 'content')) {
        $(document).on('input', '#openai_settings .autoSetHeight', function () {
            resetScrollHeight($(this));
        });
    }

    const matchModelTextOrValue = (query, item) => (
        compareIgnoreCaseAndAccents(item.label, query, (a, b) => a.indexOf(b) > -1)
        || compareIgnoreCaseAndAccents(item.value, query, (a, b) => a.indexOf(b) > -1)
    );
    const adaptModelTemplate = (templateFn) => (item) => {
        const rendered = templateFn({
            id: item.value,
            text: item.label,
            element: item.element,
        });
        if (rendered?.jquery) {
            const nodes = Array.from(rendered).filter(
                (node) => node.nodeType !== Node.TEXT_NODE || node.textContent?.trim(),
            );
            if (nodes.length === 1) {
                return nodes[0];
            }
            if (nodes.length > 1) {
                const frag = document.createDocumentFragment();
                frag.append(...nodes);
                return frag;
            }
            return item.label;
        }
        return rendered;
    };
    const enhanceModelSelect = (id, options) => {
        const el = document.getElementById(id);
        if (el instanceof HTMLSelectElement) {
            enhanceLukerSelect(el, options);
        }
    };

    enhanceModelSelect('model_openrouter_select', {
        placeholder: t`Select a model`,
        searchPlaceholder: t`Search models...`,
        searchable: true,
        renderOption: adaptModelTemplate(getOpenRouterModelTemplate),
        matchOption: matchModelTextOrValue,
    });
    enhanceModelSelect('model_aimlapi_select', {
        placeholder: t`Select a model`,
        searchPlaceholder: t`Search models...`,
        searchable: true,
        renderOption: adaptModelTemplate(getAimlapiModelTemplate),
    });
    enhanceModelSelect('model_electronhub_select', {
        placeholder: t`Select a model`,
        searchPlaceholder: t`Search models...`,
        searchable: true,
        renderOption: adaptModelTemplate(getElectronHubModelTemplate),
        matchOption: matchModelTextOrValue,
    });
    enhanceModelSelect('model_chutes_select', {
        placeholder: t`Select a model`,
        searchPlaceholder: t`Search models...`,
        searchable: true,
        renderOption: adaptModelTemplate(getChutesModelTemplate),
        matchOption: matchModelTextOrValue,
    });
    enhanceModelSelect('model_nanogpt_select', {
        placeholder: t`Select a model`,
        searchPlaceholder: t`Search models...`,
        searchable: true,
        renderOption: adaptModelTemplate(getNanoGptModelTemplate),
        matchOption: matchModelTextOrValue,
    });
    enhanceModelSelect('completion_prompt_manager_popup_entry_form_injection_trigger', {
        placeholder: t`All types (default)`,
        closeOnSelect: false,
    });

    $('#openrouter_providers_chat').on('change', function () {
        const selectedProviders = Array.from(this.selectedOptions).map(option => option.value);

        // Not a multiple select?
        if (!Array.isArray(selectedProviders)) {
            return;
        }

        oai_settings.openrouter_providers = selectedProviders;

        updateOpenRouterProvidersWarning('#openrouter_providers_chat');
        saveSettingsDebounced();
    });

    $('#openrouter_quantizations_chat').on('change', function () {
        const selectedQuantizations = $(this).val();

        // Not a multiple select?
        if (!Array.isArray(selectedQuantizations)) {
            return;
        }

        oai_settings.openrouter_quantizations = selectedQuantizations;

        saveSettingsDebounced();
    });

    $('#nanogpt_provider').on('change', function () {
        oai_settings.nanogpt_provider = String($(this).val() || '');
        updateNanoGptProvidersWarning('#nanogpt_provider');
        saveSettingsDebounced();
    });

    $('#nanogpt_payg_override').on('input', function () {
        oai_settings.nanogpt_payg_override = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#bind_preset_to_connection').on('input', function () {
        oai_settings.bind_preset_to_connection = !!$(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#cc_group_models').on('input', async () => {
        oai_settings.group_models = $('#cc_group_models').prop('checked');
        reconnectOpenAi();
        saveSettingsDebounced();
    });

    $('#cc_sort_models').on('input', async () => {
        oai_settings.sort_models = $('#cc_sort_models').val().toString();
        reconnectOpenAi();
        saveSettingsDebounced();
    });

    $('#api_button_openai').on('click', onConnectButtonClick);
    $('#openai_reverse_proxy').on('input', onReverseProxyInput);

    // Input-driven sources all share the same "input is source of truth, select
    // is a picker that mirrors it" wiring (Claude/OpenAI/etc + Custom).
    for (const { input, select, key } of INPUT_BASED_MODEL_BINDINGS) {
        $(input).on('input', function () {
            const value = String($(this).val() || '').trim();
            oai_settings[key] = value;
            if (key === 'openai_model') {
                $('#openai_token_limit_parameter').prop('disabled', textCompletionModels.includes(value));
            } else if (key === 'custom_model') {
                customConnectionEdited('custom_model');
            }
            const $picker = $(select);
            const pickerEl = $picker.get(0);
            if (value && hasVisibleSelectOption(pickerEl, value)) {
                $picker.val(value);
            } else if (pickerEl) {
                // .val('') is a no-op on a <select> without an empty option — it
                // leaves selectedIndex on options[0], so the picker visually
                // "selects" an unrelated model. Clear the highlight properly.
                pickerEl.selectedIndex = -1;
            }
            syncLukerSelect(/** @type {HTMLSelectElement | undefined} */ (pickerEl));
            saveSettingsDebounced();
        });
        $(select).on('change', onModelChange);
    }

    $('#vertexai_auth_mode').on('change', onVertexAIAuthModeChange);
    $('#vertexai_region').on('input', function () {
        oai_settings.vertexai_region = String($(this).val());
        saveSettingsDebounced();
    });
    $('#vertexai_express_project_id').on('input', function () {
        oai_settings.vertexai_express_project_id = String($(this).val());
        saveSettingsDebounced();
    });
    $('#zai_endpoint').on('input', function () {
        oai_settings.zai_endpoint = String($(this).val());
        saveSettingsDebounced();
    });
    $('#pollinations_endpoint').on('input', function (_e, data) {
        oai_settings.pollinations_endpoint = String($(this).val());
        $('#pollinations_key_section').toggle(oai_settings.pollinations_endpoint === POLLINATIONS_ENDPOINT.AUTHENTICATED);
        if (!data?.skipReconnect) {
            reconnectOpenAi();
        }
        saveSettingsDebounced();
    });
    $('#siliconflow_endpoint').on('input', function () {
        oai_settings.siliconflow_endpoint = String($(this).val());
        saveSettingsDebounced();
    });
    $('#minimax_endpoint').on('input', function () {
        oai_settings.minimax_endpoint = String($(this).val());
        saveSettingsDebounced();
    });
    $('#workers_ai_account_id').on('input', function () {
        oai_settings.workers_ai_account_id = String($(this).val());
        saveSettingsDebounced();
    });
    $('#vertexai_service_account_json').on('input', onVertexAIServiceAccountJsonChange);
    $('#vertexai_validate_service_account').on('click', onVertexAIValidateServiceAccount);
    $('#vertexai_clear_service_account').on('click', onVertexAIClearServiceAccount);
    $('#model_openrouter_select').on('change', onModelChange);
    $('#model_ai21_select').on('change', onModelChange);
    $('#model_cohere_select').on('change', onModelChange);
    $('#model_perplexity_select').on('change', onModelChange);
    $('#model_groq_select').on('change', onModelChange);
    $('#model_responses_select').on('change', onModelChange);
    $('#model_chutes_select').on('change', onModelChange);
    $('#model_siliconflow_select').on('change', onModelChange);
    $('#model_minimax_select').on('change', onModelChange);
    $('#model_electronhub_select').on('change', onModelChange);
    $('#model_nanogpt_select').on('change', onModelChange);
    $('#model_aimlapi_select').on('change', onModelChange);
    $('#model_pollinations_select').on('change', onModelChange);
    $('#model_fireworks_select').on('change', onModelChange);
    $('#azure_openai_model').on('change', onModelChange);
    $('#model_workers_ai_select').on('change', onModelChange);
    $('#settings_preset_openai').on('change', onSettingsPresetChange);
    $('#new_oai_preset').on('click', onNewPresetClick);
    $('#delete_oai_preset').on('click', onDeletePresetClick);
    $('#openai_logit_bias_preset').on('change', onLogitBiasPresetChange);
    $('#openai_logit_bias_new_preset').on('click', createNewLogitBiasPreset);
    $('#openai_logit_bias_new_entry').on('click', createNewLogitBiasEntry);
    $('#openai_logit_bias_import_file').on('input', onLogitBiasPresetImportFileChange);
    $('#openai_preset_import_file').on('input', onPresetImportFileChange);
    $('#export_oai_preset').on('click', onExportPresetClick);
    $('#openai_logit_bias_import_preset').on('click', onLogitBiasPresetImportClick);
    $('#openai_logit_bias_export_preset').on('click', onLogitBiasPresetExportClick);
    $('#openai_logit_bias_delete_preset').on('click', onLogitBiasPresetDeleteClick);
    $('#import_oai_preset').on('click', onImportPresetClick);
    $('#openai_proxy_access_key_show').on('click', onProxyAccessKeyShowClick);
    $('#customize_additional_parameters').on('click', onCustomizeParametersClick);
    $('#openai_proxy_preset').on('change', onProxyPresetChange);

    eventSource.makeFirst(event_types.CHAT_CHANGED, onOpenAIChatChanged);
    eventSource.on(event_types.SETTINGS_UPDATED, syncCharacterBoundPresetFromSettings);
}

async function onOpenAIChatChanged() {
    await maybeApplyCharacterBoundPreset({ preserveSelectionForSameContext: true });
}
