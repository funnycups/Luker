import { DOMPurify, Fuse } from '../../../lib.js';

import { activateSendButtons, cancelStatusCheck, CONNECT_API_MAP, deactivateSendButtons, event_types, eventSource, getRequestHeaders, main_api, online_status, resultCheckStatus, saveSettings, saveSettingsDebounced } from '../../../script.js';
import { extension_settings, getContext, renderExtensionTemplateAsync } from '../../extensions.js';
import { EmbeddingService } from '../../embedding-service.js';
import { callGenericPopup, Popup, POPUP_RESULT, POPUP_TYPE } from '../../popup.js';
import { SlashCommand } from '../../slash-commands/SlashCommand.js';
import { SlashCommandAbortController } from '../../slash-commands/SlashCommandAbortController.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from '../../slash-commands/SlashCommandArgument.js';
import { commonEnumProviders, enumIcons } from '../../slash-commands/SlashCommandCommonEnumsProvider.js';
import { SlashCommandDebugController } from '../../slash-commands/SlashCommandDebugController.js';
import { enumTypes, SlashCommandEnumValue } from '../../slash-commands/SlashCommandEnumValue.js';
import { SlashCommandClosure } from '../../slash-commands/SlashCommandClosure.js';
import { SlashCommandParser } from '../../slash-commands/SlashCommandParser.js';
import { SlashCommandScope } from '../../slash-commands/SlashCommandScope.js';
import { collapseSpaces, escapeHtml, getUniqueName, isFalseBoolean, isTrueBoolean, uuidv4, waitUntilCondition } from '../../utils.js';
import { t, translate } from '../../i18n.js';
import { getSecretLabelById, resolveSecretKey, secret_state, SECRET_KEYS, writeSecret } from '../../secrets.js';
import { applyProxyProfileEntry, chat_completion_sources, beginCustomConnectionTransition, captureCurrentCustomConnection, commitCustomConnection, connectChatCompletion, getCurrentProxyProfileEntry, oai_settings, proxies, refreshCustomConnection, restoreCustomConnection, settingsToUpdate, updateReverseProxyConflictWarning, whenChatCompletionModelListReady } from '../../openai.js';
import { CUSTOM_CONNECTION_FIELDS, deactivateCustomConnection, getCustomProvider, getProfileCustomConnection, resolveLegacyCustomConnection } from '../../custom-providers.js';
import { getPresetManager } from '../../preset-manager.js';
import { enhanceLukerSelect, syncLukerSelect } from '../../lens-shared/select.js';
import { createVisibilityRefreshController, setElementVisible } from '../../lens-shared/deferred-ui-refresh.js';
import { enhanceGroupedPresetSelect, syncGroupedPresetSelect } from '../../lens-shared/grouped-preset-select.js';
import { buildPluginGroupedPresetModel } from '../../lens-shared/preset-selectors.js';
import { BUILTIN_PRESET_IDS } from '../../lib/builtin-presets.js';
import { buildBulkDeleteConfirmBody } from '../../lens-shared/select-actions.js';
import { chatGPTPreferenceKey, getChatGPTPlan, manualResponsesFields, readProfilePlan, restoreProfilePlan, setProfileResponsesAuth } from '../../chatgpt-plan.js';
import { getCurrentUserHandle } from '../../user.js';
import { showUndoToast } from '../../undo-toast.js';
import { performFuzzySearch, power_user } from '/scripts/power-user.js';
import { StreamingDisplay } from '/scripts/streaming-display.js';
import { ConnectionManagerRequestService } from '../shared.js';
import { formatReasoning } from '/scripts/reasoning.js';
import { clampMaxRetries, formatRetryStatusWhitelist, parseRetryStatusWhitelist } from './max-retries.js';
import { clampRequestTimeout } from './request-timeout.js';
import { normalizeNetworkProxyUrl } from './network-proxy.js';
import { clampAutoContinueMaxAttempts } from './auto-continue-truncated.js';
import { subscribeBindingLifecycle, syncNamedBinding } from '../../lib/binding-lifecycle.js';
import {
    CHAT_PROVIDER_CONNECTION_FIELD_BY_PROFILE_KEY,
    CHAT_PROVIDER_CONNECTION_PROFILE_KEYS,
    CHAT_SOURCE_API_URL_FIELDS,
    resolveApiUrlSettingsOverrides,
    resolveProviderConnectionSettingsOverrides,
} from '../../lib/connection-field-registry.js';
import { resolveChatSourceFromApiAlias, getChatCompletionConnectionProfiles } from './profile-resolver.js';
import {
    buildConnectionProfileViewModel,
    buildSuggestedProfileName,
} from './profile-display.js';
import {
    ALLOW_EMPTY,
    CC_COMMANDS,
    CC_PROFILE_DEFAULTS,
    TC_COMMANDS,
    clampPlainTextRetryAttempts,
    clampRpmLimit,
    getCommandsForMode,
    hasAdditionalParametersValue,
    normalizeConnectionProfile as normalizeConnectionProfileCore,
    parseProfilePositiveInteger,
    resolveProfileAdditionalParameters,
    resolveProfileCommandExecution,
    resolveProfileMode as resolveProfileModeCore,
} from './profile-normalization.js';
import {
    applyEffectiveAdvancedToProfile,
    clearLiveAdvanced,
    getMatchingLiveAdvancedValues,
    hasUnsavedConnectionProfileChanges,
    resolveEffectiveProfileAdvanced,
    setLiveAdvancedField,
} from './profile-draft-state.js';
import {
    createEmbeddingProfileStub,
    deleteEmbeddingProfile,
    createRerankProfileStub,
    deleteRerankProfile,
    listEmbeddingProfiles,
    listRerankProfiles,
    mountInlineProfileEditor,
    renderProfileSelect,
    EMBEDDING_MODE_NAME,
    RERANK_MODE_NAME,
} from './embed-rerank.js';
import { createExternalFieldFocuser, mountBehaviorSummary } from '../../lens-shared/behavior-summary.js';
import {
    buildConnPlainTextFcSummary,
    buildConnReliabilitySummary,
    buildConnClaudeCacheSummary,
    buildConnGeminiCacheSummary,
} from './behavior-summary-models.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';
import { createConnectionManagerWorkbenchApi, serializePublicProfile } from './workbench-api.js';

const CUSTOM_CONNECTION_COMMANDS = [
    'api',
    'api-url',
    'model',
    'prompt-post-processing',
    'additional-parameters',
    'custom-include-body',
    'custom-exclude-body',
    'custom-include-headers',
    'secret-id',
];

const ALLOW_EMPTY_COMMANDS = new Set([
    ...ALLOW_EMPTY,
    // A profile without additional parameters has to remove the ones of the previous connection
    'additional-parameters',
    'prompt-post-processing',
]);

const MODULE_NAME = 'connection-manager';
const NONE = '<None>';

const DEFAULT_SETTINGS = {
    profiles: [],
    selectedProfile: null,
    auxiliaryProfile: '',
    auxiliaryPreset: '',
};

/**
 * 通知工作台刷新视图（用于顶栏插头与工作台连接状态双向实时同步）。
 */
function notifyWorkbench() {
    try {
        getWorkbenchApi(getContext())?.notify?.();
    } catch {
        // 静默忽略未挂载工作台时的通知异常
    }
}

/**
 * A wrapper for the connection manager spinner.
 */
class ConnectionManagerSpinner {
    /**
     * @type {AbortController[]}
     */
    static abortControllers = [];

    /** @type {HTMLElement} */
    spinnerElement;

    /** @type {AbortController} */
    abortController = new AbortController();

    constructor() {
        // @ts-ignore
        this.spinnerElement = document.getElementById('connection_profile_spinner');
        this.abortController = new AbortController();
    }

    start() {
        ConnectionManagerSpinner.abortControllers.push(this.abortController);
        this.spinnerElement.classList.remove('hidden');
    }

    stop() {
        this.spinnerElement.classList.add('hidden');
    }

    isAborted() {
        return this.abortController.signal.aborted;
    }

    static abort() {
        for (const controller of ConnectionManagerSpinner.abortControllers) {
            controller.abort();
        }
        ConnectionManagerSpinner.abortControllers = [];
    }
}

/**
 * Get named arguments for the command callback.
 * @param {object} [args] Additional named arguments
 * @param {string} [args.force] Whether to force setting the value
 * @returns {object} Named arguments
 */
function getNamedArguments(args = {}) {
    // None of the commands here use underscored args, but better safe than sorry
    return {
        _scope: new SlashCommandScope(),
        _abortController: new SlashCommandAbortController(),
        _debugController: new SlashCommandDebugController(),
        _parserFlags: {},
        _hasUnnamedArgument: false,
        quiet: 'true',
        ...args,
    };
}

/** @type {() => SlashCommandEnumValue[]} */
const profilesProvider = () => [
    new SlashCommandEnumValue(NONE),
    ...extension_settings.connectionManager.profiles
        .filter(p => {
            const mode = resolveProfileMode(p);
            return mode === 'cc' || mode === 'tc';
        })
        .map(p => new SlashCommandEnumValue(p.name, null, enumTypes.name, enumIcons.server)),
];

/**
 * @typedef {Object} ConnectionProfile
 * @property {string} id Unique identifier
 * @property {string} mode Mode of the connection profile
 * @property {string} [name] Name of the connection profile
 * @property {string} [api] API
 * @property {'api_key'|'chatgpt'} [responses-auth] OpenAI Responses access mode
 * @property {string} [preset] Settings Preset
 * @property {string} [model] Model
 * @property {string} [openrouter-providers] JSON array of OpenRouter providers
 * @property {string} [proxy] Proxy Preset
 * @property {string} ['proxy-url'] Reverse proxy URL snapshot
 * @property {string} ['proxy-password'] Reverse proxy password snapshot
 * @property {string} [instruct] Instruct Template
 * @property {string} [context] Context Template
 * @property {string} [instruct-state] Instruct Mode
 * @property {string} [tokenizer] Tokenizer
 * @property {string} [stop-strings] Custom Stopping Strings
 * @property {string} [start-reply-with] Start Reply With
 * @property {string} [reasoning-template] Reasoning Template
 * @property {string} [prompt-post-processing] Prompt Post-Processing
 * @property {string} [additional-parameters] Additional Parameters JSON
 * @property {string} [custom-models] Custom model IDs list (JSON-encoded array)
 * @property {string} [function-calling-plain-text] Plain-text Function Calling
 * @property {string} [function-calling-plain-text-error-retry] Retry malformed plain-text tool calls
 * @property {string} [function-calling-plain-text-error-retry-max-attempts] Plain-text retry attempts
 * @property {string} [custom-include-body] Include Body Parameters
 * @property {string} [custom-exclude-body] Exclude Body Parameters
 * @property {string} [custom-include-headers] Include Request Headers
 * @property {string} [sysprompt] System Prompt Name
 * @property {string} [sysprompt-state] Use System Prompt
 * @property {string} [api-url] Server URL
 * @property {string} [secret-id] Secret ID
 * @property {number} [rpm-limit] Requests-per-minute limit. 0/missing = no limit.
 * @property {number} [max-request-retries] Network-layer retry count (0-5). 0/missing = disabled.
 * @property {string} [retry-status-whitelist] Comma-separated HTTP status codes / ranges to retry (e.g. "429, 500-599"). Empty/missing = use built-in default set (429 + 5xx).
 * @property {boolean|string} [auto-continue-on-truncated] Auto-continue main chat when finish_reason=length. Missing/false = disabled.
 * @property {number} [auto-continue-on-truncated-max-attempts] Max successive auto-continue attempts (1-10). 0/missing = disabled.
 * @property {import('../../custom-providers.js').CustomConnectionSnapshot | {version: 1, excluded: true}} [custom-connection] Atomic resolved Custom connection
 */

/**
 * Finds the best match for the search value among "active connection" profiles
 * (cc/tc only). Embed/rerank profiles are not exposed via name lookup since
 * they are not selected through this path.
 * @param {string} value Search value
 * @returns {ConnectionProfile|null} Best match or null
 */
function findProfileByName(value) {
    const candidates = extension_settings.connectionManager.profiles.filter(p => {
        const mode = resolveProfileMode(p);
        return mode === 'cc' || mode === 'tc';
    });

    // Try to find exact match
    const profile = candidates.find(p => p.name === value);

    if (profile) {
        return profile;
    }

    // Try to find fuzzy match
    const fuse = new Fuse(candidates, { keys: ['name'] });
    const results = fuse.search(value);

    if (results.length === 0) {
        return null;
    }

    const bestMatch = results[0];
    return bestMatch.item;
}

/**
 * Parses a Claude `cachingAtDepth` value: integer >= 0 (enabled at that depth)
 * or -1 (disabled). Any non-numeric / non-integer input returns null so callers
 * can fall back to a default. Mirrors the clamp on the server side.
 * @param {unknown} value
 * @returns {number|null}
 */
function parseCachingAtDepth(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
        return null;
    }
    return numeric < 0 ? -1 : numeric;
}

function resolveProfileMode(profile) {
    return resolveProfileModeCore(profile, { connectApiMap: CONNECT_API_MAP, mainApi: main_api });
}

function normalizeConnectionProfile(profile) {
    return normalizeConnectionProfileCore(profile, { connectApiMap: CONNECT_API_MAP, mainApi: main_api });
}

// The active form is device-local. A remote editor has no subscription
// toggle and must not silently convert a saved plan to manual credentials.
function liveResponsesPlan() {
    if (main_api !== 'openai' || oai_settings.chat_completion_source !== chat_completion_sources.OPENAI_RESPONSES) {
        return null;
    }
    const cm = extension_settings.connectionManager;
    const key = chatGPTPreferenceKey(getCurrentUserHandle(), cm.selectedProfile);
    return key ? getChatGPTPlan(key) : readProfilePlan('', cm.profiles.find(p => p.id === cm.selectedProfile));
}

/**
 * Reads the connection profile from the commands.
 * @param {string} mode Mode of the connection profile
 * @param {ConnectionProfile} profile Connection profile
 * @param {boolean} [cleanUp] Whether to clean up the profile
 */
async function readProfileFromCommands(mode, profile, cleanUp = false) {
    const baseCommands = getCommandsForMode(mode);
    const commands = mode === 'cc' && !baseCommands.includes('additional-parameters')
        ? [...baseCommands, 'additional-parameters']
        : baseCommands;
    const opposingCommands = mode === 'cc' ? TC_COMMANDS : CC_COMMANDS;
    // A new profile has its own UUID. Snapshot the currently selected form
    // before that ID changes and before any asynchronous slash commands run.
    const responses = mode === 'cc' && oai_settings.chat_completion_source === chat_completion_sources.OPENAI_RESPONSES;
    const plan = responses && liveResponsesPlan();
    const custom = mode === 'cc' && oai_settings.chat_completion_source === 'custom';
    const atomic = Object.hasOwn(profile, 'custom-connection') || custom;
    for (const command of commands) {
        try {
            if (command === 'additional-parameters' && !SlashCommandParser.commands[command]) {
                continue;
            }

            // The provider selection only belongs to OpenRouter. Other profiles must not show or overwrite it.
            if (command === 'openrouter-providers' && oai_settings.chat_completion_source !== 'openrouter') {
                delete profile[command];
                continue;
            }

            if (plan && (manualResponsesFields.has(command) || command === 'model')) continue;
            if (command === 'proxy') {
                const proxyEntry = getCurrentProxyProfileEntry({ persist: true });
                if (proxyEntry.name || proxyEntry.url || proxyEntry.password) {
                    profile.proxy = proxyEntry.name || '';
                    profile['proxy-url'] = proxyEntry.url;
                    profile['proxy-password'] = proxyEntry.password;
                } else {
                    profile.proxy = 'None';
                    delete profile['proxy-url'];
                    delete profile['proxy-password'];
                }
                continue;
            }

            if (command === 'base-url') {
                const value = String(oai_settings.base_url || '').trim();
                if (value) {
                    profile['base-url'] = value;
                } else {
                    delete profile['base-url'];
                }
                continue;
            }

            const providerFieldSpec = CHAT_PROVIDER_CONNECTION_FIELD_BY_PROFILE_KEY[command];
            if (providerFieldSpec) {
                const currentSource = String(oai_settings.chat_completion_source || '').trim();
                if (currentSource === providerFieldSpec.source) {
                    if (providerFieldSpec.type === 'boolean') {
                        profile[command] = oai_settings[providerFieldSpec.settingKey] ? 'true' : 'false';
                    } else {
                        const value = String(oai_settings[providerFieldSpec.settingKey] ?? '').trim();
                        if (value) {
                            profile[command] = value;
                        } else {
                            delete profile[command];
                        }
                    }
                } else {
                    delete profile[command];
                }
                continue;
            }

            if (command === 'api-url' && mode === 'cc') {
                const currentSource = String(oai_settings.chat_completion_source || '').trim();
                if (!Object.hasOwn(CHAT_SOURCE_API_URL_FIELDS, currentSource)) {
                    delete profile['api-url'];
                    continue;
                }
            }

            if (
                mode === 'cc'
                && !custom
                && (command === 'custom-include-body' || command === 'custom-exclude-body' || command === 'custom-include-headers')
            ) {
                profile[command] = '';
                continue;
            }

            const allowEmpty = ALLOW_EMPTY_COMMANDS.has(command);
            const args = getNamedArguments();
            const result = await SlashCommandParser.commands[command].callback(args, '');
            if (result || (allowEmpty && result === '')) {
                // The /prompt-post-processing getter reports "none" for an empty setting; store the real value.
                profile[command] = command === 'prompt-post-processing' && result === 'none' ? '' : result;
                continue;
            }
            delete profile[command];
        } catch (error) {
            console.error(`Failed to execute command: ${command}`, error);
        }
    }

    if (responses) {
        profile.api = chat_completion_sources.OPENAI_RESPONSES;
        if (plan) profile.model = plan.model;
    }
    setProfileResponsesAuth(profile, plan ? 'chatgpt' : 'api_key');

    if (cleanUp) {
        for (const command of commands) {
            if (command.endsWith('-state') && profile[command] === 'false') {
                delete profile[command.replace('-state', '')];
            }
        }
        for (const command of opposingCommands) {
            if (commands.includes(command)) {
                continue;
            }

            delete profile[command];
        }
    }

    if (custom && atomic) {
        profile.api = 'custom';
        if (profile['custom-connection']?.version === 1 && profile['custom-connection']?.excluded === true) {
            profile['custom-connection'] = { version: 1, excluded: true };
        } else {
            const snapshot = captureCurrentCustomConnection();
            profile['custom-connection'] = snapshot;
            profile['api-url'] = snapshot.settings.custom_url;
            profile.model = snapshot.settings.custom_model;
            profile['prompt-post-processing'] = snapshot.settings.custom_prompt_post_processing;
            if (snapshot.credential.mode === 'legacy-custom' || snapshot.credential.mode === 'reference' && snapshot.credential.key === 'api_key_custom') {
                profile['secret-id'] = snapshot.credential.id;
            } else {
                delete profile['secret-id'];
            }
        }
    } else if (!custom) {
        delete profile['custom-connection'];
    }
}

/**
 * Creates a new connection profile.
 * @param {string} [forceName] Name of the connection profile
 * @returns {Promise<ConnectionProfile>} Created connection profile
 */
async function createConnectionProfile(forceName = null) {
    const mode = main_api === 'openai' ? 'cc' : 'tc';
    const id = uuidv4();
    /** @type {ConnectionProfile} */
    const profile = {
        id,
        mode,
    };

    await readProfileFromCommands(mode, profile);
    const selectedProfileId = extension_settings.connectionManager.selectedProfile;
    const selectedProfile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfileId) || null;
    const effectiveAdvanced = resolveEffectiveProfileAdvanced(selectedProfile, extension_settings.connectionManager, mode);
    applyEffectiveAdvancedToProfile(profile, effectiveAdvanced, mode, { clearLegacyBlacklist: true });
    normalizeConnectionProfile(profile);

    const displayModel = makeProfileDisplayModel(profile);
    const template = $(await renderExtensionTemplateAsync(MODULE_NAME, 'profile', displayModel));
    const isNameTaken = (n) => extension_settings.connectionManager.profiles.some(p => p.name === n);
    const suggestedName = getUniqueName(collapseSpaces(buildSuggestedProfileName(profile)), isNameTaken);
    let name = forceName ?? await callGenericPopup(template, POPUP_TYPE.INPUT, suggestedName);
    // If it's cancelled, it will be false
    if (!name) {
        return null;
    }
    name = DOMPurify.sanitize(String(name)).trim();
    if (!name) {
        toastr.error(t`Name cannot be empty.`);
        return null;
    }

    if (isNameTaken(name) || name === NONE) {
        toastr.error(t`A profile with the same name already exists.`);
        return null;
    }

    profile.name = String(name);
    restoreProfilePlan(chatGPTPreferenceKey(getCurrentUserHandle(), profile.id), profile);
    return profile;
}

/**
 * Deletes the selected connection profile.
 * @param {string | null} [profileId]
 * @param {{ skipConfirm?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
async function deleteConnectionProfile(profileId = extension_settings.connectionManager.selectedProfile, { skipConfirm = false } = {}) {
    const selectedProfile = String(profileId || '');
    if (!selectedProfile) {
        return false;
    }

    const profiles = extension_settings.connectionManager.profiles;
    const profile = profiles.find(p => p.id === selectedProfile);
    if (!profile) {
        return false;
    }

    const name = profile.name;
    const confirm = skipConfirm === true
        ? true
        : await Popup.show.confirm(t`Are you sure you want to delete the selected profile?`, escapeHtml(name));

    const index = extension_settings.connectionManager.profiles.indexOf(profile);
    if (!confirm || index === -1) {
        return false;
    }

    const wasSelected = extension_settings.connectionManager.selectedProfile === selectedProfile;
    const prevLiveAdvanced = wasSelected && extension_settings.connectionManager.liveAdvanced
        ? structuredClone(extension_settings.connectionManager.liveAdvanced)
        : undefined;
    extension_settings.connectionManager.profiles.splice(index, 1);
    if (wasSelected) {
        extension_settings.connectionManager.selectedProfile = null;
        clearLiveAdvanced(extension_settings.connectionManager);
    }
    let saved;
    try {
        saved = await saveSettings();
    } catch {
        saved = { ok: false };
    }
    if (!saved?.ok) {
        extension_settings.connectionManager.profiles.splice(index, 0, profile);
        if (wasSelected) {
            extension_settings.connectionManager.selectedProfile = selectedProfile;
            if (prevLiveAdvanced !== undefined) {
                extension_settings.connectionManager.liveAdvanced = prevLiveAdvanced;
            }
        }
        return false;
    }

    await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, profile);
    return true;
}

/**
 * Deletes several connection profiles behind one confirm, with one merged undo.
 *
 * `CONNECTION_PROFILE_LOADED, <None>` is emitted on commit rather than up
 * front: emitting it immediately would churn every downstream consumer on a
 * delete the user may still undo.
 * @param {string[]} profileIds Profile ids to remove
 * @param {() => Promise<void>|void} refresh Re-renders the picker, details panel, and buttons
 * @returns {Promise<void>}
 */
async function deleteConnectionProfilesWithUndo(profileIds, refresh) {
    const requested = new Set((Array.isArray(profileIds) ? profileIds : [])
        .map((profileId) => String(profileId || ''))
        .filter(Boolean));
    const removed = extension_settings.connectionManager.profiles
        .filter((profile) => requested.has(profile.id));
    if (!removed.length) {
        return;
    }

    const selectedId = extension_settings.connectionManager.selectedProfile;
    const wasSelected = removed.some((profile) => profile.id === selectedId);
    const prevLiveAdvanced = wasSelected && extension_settings.connectionManager.liveAdvanced
        ? structuredClone(extension_settings.connectionManager.liveAdvanced)
        : undefined;
    const snapshots = structuredClone(removed);

    const removedEntries = [];
    for (let index = extension_settings.connectionManager.profiles.length - 1; index >= 0; index--) {
        const entry = extension_settings.connectionManager.profiles[index];
        if (requested.has(entry.id)) {
            removedEntries.push({ index, profile: structuredClone(entry) });
            extension_settings.connectionManager.profiles.splice(index, 1);
        }
    }
    if (wasSelected) {
        extension_settings.connectionManager.selectedProfile = null;
        clearLiveAdvanced(extension_settings.connectionManager);
    }
    const saved = await saveSettings();
    if (!saved.ok) {
        const profiles = extension_settings.connectionManager.profiles;
        for (let i = removedEntries.length - 1; i >= 0; i--) {
            const { index, profile } = removedEntries[i];
            if (!profiles.some((existing) => existing.id === profile.id)) {
                profiles.splice(Math.min(index, profiles.length), 0, profile);
            }
        }
        if (wasSelected && extension_settings.connectionManager.selectedProfile === null) {
            extension_settings.connectionManager.selectedProfile = selectedId;
            if (prevLiveAdvanced !== undefined) {
                extension_settings.connectionManager.liveAdvanced = prevLiveAdvanced;
            }
        }
        await refresh();
        return;
    }

    await refresh();
    notifyWorkbench();

    showUndoToast({
        message: t`Connection profiles deleted.`,
        onUndo: async () => {
            extension_settings.connectionManager.profiles.push(...snapshots);
            if (wasSelected) {
                extension_settings.connectionManager.selectedProfile = selectedId;
            }
            await saveSettings();
            await refresh();

            if (wasSelected) {
                const restored = extension_settings.connectionManager.profiles
                    .find((profile) => profile.id === selectedId);
                if (restored) {
                    // Emitting the event only tells consumers which profile is
                    // *named* as active; the connection itself is applied by
                    // running the profile's commands. Without this the picker
                    // shows the restored profile while the live connection is
                    // still whatever the user picked in the meantime.
                    try {
                        await applyConnectionProfile(restored);
                    } catch (error) {
                        console.error('Failed to restore connection profile on undo', error);
                    }
                }
                await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, restored?.name || NONE);
            }
            notifyWorkbench();
        },
        onCommit: async () => {
            for (const profile of snapshots) {
                await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, profile);
            }
            // Only announce `<None>` when nothing has been selected since the
            // delete. If the user picked another profile during the undo
            // window, that profile is already applied and announcing `<None>`
            // would tell every consumer the connection was cleared.
            if (wasSelected && !extension_settings.connectionManager.selectedProfile) {
                await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
            }
            notifyWorkbench();
        },
    });
}

/**
 * Formats the connection profile into summary and non-default detail rows for display.
 * @param {ConnectionProfile} profile Connection profile
 * @returns {import('./profile-display.js').ProfileDisplayViewModel}
 */
function makeProfileDisplayModel(profile) {
    const mode = resolveProfileMode(profile);
    const chatSource = mode === 'cc' ? resolveChatSourceFromApiAlias(profile?.api) : '';
    const secretLabel = profile?.['secret-id'] ? getSecretLabelById(profile['secret-id']) : '';
    const displayModel = buildConnectionProfileViewModel(profile, {
        mode,
        chatSource,
        secretLabel,
        connectApiMap: CONNECT_API_MAP,
        mainApi: main_api,
    });
    if (profile && Object.hasOwn(profile, 'custom-connection')) {
        let customValue;
        try {
            const snapshot = getProfileCustomConnection(profile);
            customValue = snapshot
                ? `${snapshot.provider?.label ?? t`Manual`} · ${snapshot.settings.custom_url} · ${snapshot.settings.custom_model}${snapshot.provider && !getCustomProvider(snapshot.provider.id) ? ` (${t`extension unavailable`})` : ''}`
                : t`Excluded: keep the current connection. Background requests require a complete override.`;
        } catch (error) {
            customValue = error.message;
        }
        const customKeys = new Set(CUSTOM_CONNECTION_COMMANDS);
        displayModel.summary = [
            { key: 'custom-connection', labelKey: 'Custom connection', value: customValue },
            ...displayModel.summary.filter(row => !customKeys.has(row.key)),
        ];
        displayModel.details = displayModel.details.filter(row => !customKeys.has(row.key));
    }
    return displayModel;
}

let transactionalQueue = Promise.resolve();

/**
 * Applies the connection profile.
 * @param {ConnectionProfile} profile Connection profile
 * @param {function(): boolean} [isCurrent] Whether this selection still owns connection qualification
 * @param {function(): Promise<void>} [qualifyConnection] Qualify the committed connection within the selection flow
 * @returns {Promise<void>}
 */
async function applyConnectionProfile(profile, isCurrent = () => true, qualifyConnection = () => connectChatCompletion()) {
    if (!profile) {
        return;
    }

    const normalized = normalizeConnectionProfile(profile);
    if (normalized) {
        saveSettingsDebounced();
    }

    const mode = resolveProfileMode(profile);
    // Embedding/rerank profiles are pure data — they're not "applied" globally.
    // Consumers look them up by id when they need to embed or rerank.
    if (mode === 'embed' || mode === 'rerank') {
        return;
    }

    const snapshot = getProfileCustomConnection(profile);
    const apiMap = profile.api ? (CONNECT_API_MAP?.[profile.api] ?? getContext()?.CONNECT_API_MAP?.[profile.api]) : null;
    if (profile.api && !apiMap) {
        throw new Error(`Unknown API: ${profile.api}`);
    }
    const preset = profile.preset ? (getPresetManager('openai')?.getCompletionPresetByName(profile.preset) ?? {}) : {};
    const changesLegacyRoot = profile['api-url'] !== undefined && profile['api-url'] !== oai_settings.custom_url
        || oai_settings.bind_preset_to_connection && CUSTOM_CONNECTION_FIELDS.some(field => field !== 'custom_model' && preset[field] !== undefined && preset[field] !== oai_settings[field]);
    const legacy = snapshot === undefined && (profile.api === 'custom' || !profile.api && oai_settings.chat_completion_source === 'custom' && changesLegacyRoot)
        ? resolveLegacyCustomConnection(oai_settings, profile, preset)
        : undefined;
    const resolvedCustomConnection = snapshot ?? legacy;
    const compositional = snapshot === null;
    const transactional = snapshot !== undefined || legacy !== undefined;

    const runApply = async () => {
        let previous = null;
        let previousMainApi = main_api;
        let previousProviderId = null;
        let previousApi = '';

        if (transactional) {
            const connectionFields = Object.values(settingsToUpdate).filter(([, , , connection]) => connection).map(([, field]) => field);
            previous = {
                ...Object.fromEntries(connectionFields.map(field => [field, structuredClone(oai_settings[field])])),
                custom_provider_state: structuredClone(oai_settings.custom_provider_state),
            };
            previousMainApi = main_api;
            previousProviderId = previous.custom_provider_state?.active?.provider?.id ?? null;
            previousApi = await SlashCommandParser.commands.api.callback(getNamedArguments(), '');
            // Ordinary commands own their reconnects; cancel only a confirmed atomic replacement here.
            if (!compositional && $('.api_button.disabled').length) {
                cancelStatusCheck('Canceled because a Custom connection Profile is being applied');
                resultCheckStatus();
            }
        } else {
            // Abort any ongoing profile application
            ConnectionManagerSpinner.abort();
        }

        const release = transactional ? beginCustomConnectionTransition() : () => {};

        const plan = restoreProfilePlan(chatGPTPreferenceKey(getCurrentUserHandle(), profile.id), profile);
        const baseCommands = getCommandsForMode(mode);
        const commands = mode === 'cc' && !baseCommands.includes('additional-parameters')
            ? [...baseCommands, 'additional-parameters']
            : baseCommands;
        const spinner = new ConnectionManagerSpinner();
        spinner.start();
        const errors = [];

        const restorePrevious = async () => {
            if (!previous) return;
            await SlashCommandParser.commands.api.callback(getNamedArguments(), previousApi);
            Object.assign(oai_settings, previous);
            if (previous.custom_provider_state === undefined) delete oai_settings.custom_provider_state;
            for (const [selector, field, checkbox, connection] of Object.values(settingsToUpdate)) {
                if (!connection) continue;
                if (checkbox) $(selector).prop('checked', oai_settings[field]);
                else $(selector).val(oai_settings[field]);
            }
            refreshCustomConnection();
        };

        const apiAlias = String(profile.api || '').trim().toLowerCase();
        const targetChatSource = mode === 'cc' ? resolveChatSourceFromApiAlias(apiAlias) : '';
        const providerFieldOverrides = mode === 'cc'
            ? resolveProviderConnectionSettingsOverrides(profile, targetChatSource)
            : {};
        const connectButtonSelector = CONNECT_API_MAP?.[apiAlias]?.button
            || (mode === 'cc' && apiAlias ? '#api_button_openai' : '');
        const preConnectCommands = mode === 'cc'
            ? new Set([
                'api',
                'proxy',
                'base-url',
                'custom-include-body',
                'custom-exclude-body',
                'custom-include-headers',
                'additional-parameters',
                'api-url',
                ...CHAT_PROVIDER_CONNECTION_PROFILE_KEYS,
                'secret-id',
            ])
            : new Set(['api', 'api-url', 'secret-id']);
        let connectionTriggered = false;
        const triggerDeferredConnectOnce = () => {
            if (transactional || connectionTriggered || !connectButtonSelector || errors.length > 0 || spinner.isAborted()) {
                return;
            }
            connectionTriggered = true;
            $(connectButtonSelector).trigger('click');
        };

        let failed = false;
        try {
            if (resolvedCustomConnection) {
                await SlashCommandParser.commands.api.callback(getNamedArguments(), 'custom');
            } else if (mode === 'cc' && !compositional && targetChatSource && targetChatSource !== 'custom') {
                if (deactivateCustomConnection(oai_settings)) {
                    refreshCustomConnection();
                }
            }
            for (const command of commands) {
                if (!transactional && spinner.isAborted()) {
                    throw new Error('Profile application aborted');
                }

                if (plan && manualResponsesFields.has(command)) continue;
                if ((snapshot !== undefined || resolvedCustomConnection) && CUSTOM_CONNECTION_COMMANDS.includes(command)) {
                    continue;
                }

                if (command === 'additional-parameters' && !SlashCommandParser.commands[command]) {
                    continue;
                }

                if (!preConnectCommands.has(command)) {
                    triggerDeferredConnectOnce();
                }

                if (command === 'proxy' && (Object.hasOwn(profile, 'proxy-url') || Object.hasOwn(profile, 'proxy-password'))) {
                    applyProxyProfileEntry({
                        name: String(profile.proxy || ''),
                        url: String(profile['proxy-url'] || ''),
                        password: String(profile['proxy-password'] || ''),
                    });
                    continue;
                }

                if (command === 'base-url') {
                    if (compositional) {
                        continue;
                    }
                    const value = String(profile['base-url'] || '').trim();
                    oai_settings.base_url = value;
                    if (targetChatSource) {
                        if (!oai_settings.base_urls_by_source || typeof oai_settings.base_urls_by_source !== 'object' || Array.isArray(oai_settings.base_urls_by_source)) {
                            oai_settings.base_urls_by_source = {};
                        }
                        if (value) {
                            oai_settings.base_urls_by_source[targetChatSource] = value;
                        } else {
                            delete oai_settings.base_urls_by_source[targetChatSource];
                        }
                    }
                    $('#openai_base_url').val(value);
                    setElementVisible(document.querySelectorAll('.reverse_proxy_warning'), oai_settings.reverse_proxy !== '' || oai_settings.base_url !== '');
                    updateReverseProxyConflictWarning();
                    continue;
                }

                const providerFieldSpec = CHAT_PROVIDER_CONNECTION_FIELD_BY_PROFILE_KEY[command];
                if (providerFieldSpec) {
                    if (compositional) {
                        continue;
                    }
                    const resolvedValue = providerFieldOverrides[providerFieldSpec.settingKey];
                    oai_settings[providerFieldSpec.settingKey] = resolvedValue;
                    const $el = $(providerFieldSpec.selector);
                    if (providerFieldSpec.type === 'boolean') {
                        if (typeof $el.prop === 'function') {
                            $el.prop('checked', Boolean(resolvedValue));
                        }
                    } else {
                        $el.val(String(resolvedValue ?? ''));
                        if (command === 'vertexai-auth-mode' && targetChatSource === providerFieldSpec.source) {
                            $el.trigger('change');
                        }
                    }
                    continue;
                }

                let deferredTargetApiUrlSpec = null;
                let deferredTargetApiUrlValue = '';
                if (command === 'api-url' && mode === 'cc') {
                    if (!targetChatSource && (profile['api-url'] === undefined || profile['api-url'] === null)) {
                        continue;
                    }
                    const apiUrlOverrides = resolveApiUrlSettingsOverrides(targetChatSource, profile['api-url']);
                    for (const [sourceKey, spec] of Object.entries(CHAT_SOURCE_API_URL_FIELDS)) {
                        const resetValue = apiUrlOverrides[spec.settingKey];
                        if (sourceKey !== targetChatSource) {
                            oai_settings[spec.settingKey] = resetValue;
                            $(spec.selector).val(resetValue);
                        } else {
                            deferredTargetApiUrlSpec = spec;
                            deferredTargetApiUrlValue = resetValue;
                        }
                    }
                    if (!Object.hasOwn(CHAT_SOURCE_API_URL_FIELDS, targetChatSource)) {
                        continue;
                    }
                }

                let argument;
                let forceEmpty;
                if (command === 'additional-parameters') {
                    if (oai_settings.additional_parameters && typeof oai_settings.additional_parameters === 'object') {
                        for (const sourceKey of Object.keys(oai_settings.additional_parameters)) {
                            if (sourceKey !== targetChatSource) {
                                delete oai_settings.additional_parameters[sourceKey];
                            }
                        }
                    }
                    const rawSaved = profile['additional-parameters'];
                    if (typeof rawSaved === 'string' && rawSaved.trim()) {
                        argument = rawSaved;
                    } else if (targetChatSource === 'custom') {
                        continue;
                    } else if (targetChatSource) {
                        const resolved = resolveProfileAdditionalParameters(profile);
                        argument = hasAdditionalParametersValue(resolved) ? JSON.stringify(resolved) : '';
                    } else {
                        argument = '';
                    }
                    forceEmpty = true;
                } else if (command === 'prompt-post-processing') {
                    // Profiles saved before the fix may hold the getter's "none" instead of an empty value.
                    const rawValue = profile[command] !== undefined && profile[command] !== null
                        ? profile[command]
                        : (mode === 'cc' ? CC_PROFILE_DEFAULTS[command] : undefined);
                    argument = rawValue === 'none' ? '' : rawValue;
                    forceEmpty = ALLOW_EMPTY_COMMANDS.has(command);
                    if (!argument && !(forceEmpty && argument === '')) {
                        continue;
                    }
                } else {
                    const step = resolveProfileCommandExecution(profile, command, {
                        mode,
                        hasApi: Boolean(targetChatSource),
                    });
                    if (step.skip) {
                        continue;
                    }
                    argument = step.argument;
                    forceEmpty = step.forceEmpty;
                }

                try {
                    // Once all endpoint, header, proxy, and secret commands have
                    // settled, the deferred connect above starts a single clean
                    // /status fetch for the target profile. Wait for it before
                    // /model runs so exact-match sees the target's model list.
                    if (command === 'model' && mode === 'cc') {
                        try {
                            await whenChatCompletionModelListReady();
                        } catch (waitError) {
                            console.warn('Model list readiness wait failed; proceeding with /model', waitError);
                        }
                        if (!transactional && spinner.isAborted()) {
                            throw new Error('Profile application aborted');
                        }
                    }
                    const cmdObj = SlashCommandParser.commands[command];
                    if (!cmdObj || typeof cmdObj.callback !== 'function') {
                        throw new Error(`Missing slash command handler: ${command}`);
                    }
                    const extraArgs = {};
                    if (forceEmpty) {
                        extraArgs.force = 'true';
                    }
                    if (transactional) {
                        extraArgs.connect = 'false';
                        extraArgs.quiet = 'true';
                    } else if (command === 'api' || command === 'api-url') {
                        extraArgs.connect = 'false';
                    }
                    const args = getNamedArguments(extraArgs);
                    await cmdObj.callback(args, argument);
                    if (deferredTargetApiUrlSpec && (!Array.isArray(deferredTargetApiUrlSpec.allowedValues) || deferredTargetApiUrlSpec.allowedValues.includes(deferredTargetApiUrlValue))) {
                        oai_settings[deferredTargetApiUrlSpec.settingKey] = deferredTargetApiUrlValue;
                    }
                } catch (error) {
                    if (!transactional && spinner.isAborted()) {
                        throw error;
                    }
                    if (transactional) {
                        throw new Error(`Could not apply profile setting ${command}.`, { cause: error });
                    }
                    console.error(`Failed to execute command: ${command} ${argument}`, error);
                    errors.push({ command, error });
                }
            }
            if (resolvedCustomConnection) {
                await SlashCommandParser.commands.api.callback(getNamedArguments(), 'custom');
                // Save the actual outgoing tuple, never a preset's temporary connection fields.
                Object.assign(oai_settings, Object.fromEntries(CUSTOM_CONNECTION_FIELDS.map(field => [field, previous[field]])));
                if (previous.custom_provider_state === undefined) delete oai_settings.custom_provider_state;
                else oai_settings.custom_provider_state = structuredClone(previous.custom_provider_state);
                if (previous.chat_completion_source !== 'custom' && oai_settings.custom_provider_state?.active) {
                    deactivateCustomConnection(oai_settings);
                }
                restoreCustomConnection(resolvedCustomConnection);
            } else if (compositional) {
                await restorePrevious();
            } else {
                triggerDeferredConnectOnce();
            }
        } catch (error) {
            failed = true;
            if (transactional) {
                await restorePrevious();
                if (error && typeof error === 'object') {
                    error._customConnectionRestored = true;
                }
            }
            throw error;
        } finally {
            spinner.stop();
            release();
            if (failed && transactional) resultCheckStatus();
        }

        if (transactional && !compositional) {
            commitCustomConnection(previousProviderId);
            if (previousMainApi !== main_api) await eventSource.emit(event_types.MAIN_API_CHANGED, { apiId: main_api });
            if (previous.chat_completion_source !== oai_settings.chat_completion_source) await eventSource.emit(event_types.CHATCOMPLETION_SOURCE_CHANGED, oai_settings.chat_completion_source);
            // A newer selection may have arrived while commands or final events were awaited.
            if (isCurrent()) await qualifyConnection();
            return;
        }

        if (errors.length > 0) {
            const failedList = errors.map((entry) => entry.command).join(', ');
            const applyError = new Error(`Failed to apply connection profile commands: ${failedList}`);
            applyError.errors = errors.map((entry) => entry.error);
            throw applyError;
        }
    };

    if (transactional) {
        const queued = transactionalQueue.catch(() => {}).then(runApply);
        transactionalQueue = queued;
        return await queued;
    }

    return await runApply();
}

/**
 * Updates the selected connection profile.
 * @param {ConnectionProfile} profile Connection profile
 * @returns {Promise<void>}
 */
async function updateConnectionProfile(profile) {
    const currentMode = resolveProfileMode(profile);
    // Embedding/rerank profiles cannot be "snapshotted" from current global state —
    // they are edited directly through their dedicated form.
    if (currentMode === 'embed' || currentMode === 'rerank') {
        return;
    }
    const nextMode = main_api === 'openai' ? 'cc' : 'tc';
    const overrides = getMatchingLiveAdvancedValues(extension_settings.connectionManager, profile);
    const clearLegacyBlacklist = Boolean(overrides && Object.hasOwn(overrides, 'retry-status-whitelist'));
    const effectiveAdvanced = resolveEffectiveProfileAdvanced(profile, extension_settings.connectionManager, nextMode);
    profile.mode = nextMode;
    await readProfileFromCommands(profile.mode, profile, true);
    applyEffectiveAdvancedToProfile(profile, effectiveAdvanced, nextMode, { clearLegacyBlacklist });
    // The advanced draft can still contain a proxy staged in manual mode.
    if (profile['responses-auth'] === 'chatgpt') delete profile['network-proxy'];
}

/**
 * Renders the connection profile details.
 * @param {HTMLSelectElement} profiles Select element containing connection profiles
 */
function renderConnectionProfiles(profiles) {
    profiles.innerHTML = '';
    const noneOption = document.createElement('option');

    noneOption.value = '';
    noneOption.textContent = NONE;
    noneOption.selected = !extension_settings.connectionManager.selectedProfile;
    profiles.appendChild(noneOption);

    // The main API-drawer picker only governs the active chat connection.
    // Embedding/rerank profiles live in the same registry but are managed by
    // their consumer plugins (vectors, memory-graph) — keep them out of this list.
    const visibleProfiles = extension_settings.connectionManager.profiles
        .filter(p => {
            const mode = resolveProfileMode(p);
            return mode === 'cc' || mode === 'tc';
        })
        .sort((a, b) => a.name.localeCompare(b.name));

    for (const profile of visibleProfiles) {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = profile.name;
        option.selected = profile.id === extension_settings.connectionManager.selectedProfile;
        profiles.appendChild(option);
    }

    // If the persisted selection points at an embed/rerank profile (data drift),
    // fall back to <None> in the UI without mutating storage.
    const persistedId = extension_settings.connectionManager.selectedProfile || '';
    const persistedVisible = visibleProfiles.some(p => p.id === persistedId);
    profiles.value = persistedVisible ? persistedId : '';
    syncLukerSelect(profiles);
}

/**
 * Renders the content of the details element.
 * @param {HTMLElement} detailsContent Content element of the details
 */
async function renderDetailsContent(detailsContent) {
    detailsContent.innerHTML = '';
    if (detailsContent.classList.contains('hidden')) {
        return;
    }
    const selectedProfile = extension_settings.connectionManager.selectedProfile;
    const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
    if (profile) {
        const displayModel = makeProfileDisplayModel(profile);
        const template = await renderExtensionTemplateAsync(MODULE_NAME, 'view', displayModel);
        detailsContent.innerHTML = template;
    } else {
        detailsContent.textContent = t`No profile selected`;
    }
}

/**
 * Callback for the /profile-genstream command
 * Generates text using Connection Manager with streaming display support.
 * @param {object} args Named arguments
 * @param {string} value Unnamed argument (the prompt)
 * @returns {Promise<string>} The generated text, optionally with formatted reasoning
 */
async function generateStreamCallback(args, value) {
    if (!value) {
        console.warn('WARN: No argument provided for /profile-genstream command');
        return '';
    }

    // Check if Connection Manager is available
    const context = getContext();
    if (context.extensionSettings.disabledExtensions.includes('connection-manager')) {
        toastr.error(t`Connection Manager is required for /profile-genstream. Use /gen or /genraw instead.`);
        return '';
    }

    const profileIdOrName = args?.profile;
    const includeReasoning = isTrueBoolean(args?.reasoning);
    const systemPrompt = typeof args?.system == 'string' ? args.system : '';
    const maxTokens = Number(args?.length ?? 2048) || 2048;
    const lock = isTrueBoolean(args?.lock);
    const generatingLabel = typeof args?.generating === 'string' ? args.generating : 'Generating...';
    const completedLabel = typeof args?.completed === 'string' ? args.completed : 'Generated';
    const enableStop = !isFalseBoolean(args?.stop);
    const onStopClosure = args?.onStop instanceof SlashCommandClosure ? args.onStop : null;
    const onCompleteClosure = args?.onComplete instanceof SlashCommandClosure ? args.onComplete : null;

    // Parse delay: 'infinite' or negative = null (stay open), number = delay in ms
    let completeDelay = 3000; // Default 3 seconds
    if (args?.delay !== undefined) {
        if (typeof args.delay === 'string' && args.delay.toLowerCase() === 'infinite') {
            completeDelay = null; // Stay until user closes
        } else {
            const parsed = Number(args.delay);
            if (!isNaN(parsed) && parsed >= 0) {
                completeDelay = parsed;
            } else if (!isNaN(parsed) && parsed < 0) {
                completeDelay = null; // Negative = infinite
            }
        }
    }

    // Create abort controller for stop functionality (when stop is enabled)
    const abortController = enableStop ? new AbortController() : null;

    // Compose the stop handler: abort the request + optionally invoke user closure
    const onStopHandler = enableStop ? async () => {
        abortController.abort();
        if (onStopClosure) {
            try {
                const localClosure = onStopClosure.getCopy();
                localClosure.onProgress = () => { };
                await localClosure.execute();
            } catch (e) {
                console.error('[GenStream] Error executing onStop closure', e);
            }
        }
    } : null;

    try {
        if (lock) {
            deactivateSendButtons();
        }

        // Determine which profile to use
        // Use the currently selected profile if no profile specified
        let effectiveProfileId = context.extensionSettings.connectionManager.selectedProfile;

        const profiles = context.extensionSettings.connectionManager.profiles;

        if (profileIdOrName) {
            // Use try to find profile by id first, then fuse search
            const profile = profiles.find(p => p.id === profileIdOrName);
            if (profile) {
                effectiveProfileId = profile.id;
            } else {
                const keys = [
                    { name: 'name', weight: 10 },
                ];
                const fuseResults = performFuzzySearch('profile', profiles, keys, profileIdOrName);
                if (fuseResults.length > 0) {
                    effectiveProfileId = fuseResults[0].item.id;
                } else {
                    toastr.warning(t`Connection profile not found: ${profileIdOrName}`);
                    return '';
                }
            }
        }

        if (!effectiveProfileId) {
            toastr.error(t`No connection profile specified or selected. Use profile= argument or select a profile in Connection Manager.`);
            return '';
        }

        // Create streaming display
        const display = new StreamingDisplay();
        display.show({
            label: generatingLabel,
            icon: ConnectionManagerRequestService.getProfileIcon(effectiveProfileId),
            onStop: onStopHandler,
        });

        const messages = [
            ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
            { role: 'user', content: value },
        ];

        let finalText = '';
        let finalReasoning = '';

        /** Gets the final (if requested, formatted) text to return for this command @returns {string} */
        function buildResultText() {
            // Format output with reasoning if requested
            if (includeReasoning && finalReasoning) {
                const { formatted } = formatReasoning(finalReasoning, finalText);
                return formatted;
            }

            return finalText;
        }

        try {
            // Attempt streaming first
            const streamResponse = await ConnectionManagerRequestService.sendRequest(
                effectiveProfileId,
                messages,
                maxTokens,
                { extractData: true, includePreset: true, stream: true, signal: abortController?.signal ?? undefined },
            );

            if (typeof streamResponse === 'function') {
                const generator = streamResponse();
                for await (const chunk of generator) {
                    finalText = chunk.text;
                    finalReasoning = chunk.state?.reasoning || '';
                    display.updateReasoning(finalReasoning);
                    display.updateContent(finalText);
                }
            } else {
                // Non-streaming fallback within the try block
                const extracted = streamResponse;
                finalText = extracted?.content || '';
                finalReasoning = extracted?.reasoning || '';
                if (finalReasoning) {
                    display.updateReasoning(finalReasoning);
                }
                display.updateContent(finalText);
            }
        } catch (error) {
            // If the user clicked stop, don't retry — show stopped state and return empty
            if (abortController?.signal?.aborted) {
                display.markStopped({ label: `${generatingLabel} [Stopped]` });
                return buildResultText();
            }

            console.warn('[Slash Commands] Streaming failed, falling back to non-streaming:', error);
            display.hide({ instant: true });

            // Retry with non-streaming
            const response = await ConnectionManagerRequestService.sendRequest(
                effectiveProfileId,
                messages,
                maxTokens,
                { extractData: true, includePreset: true, stream: false },
            );

            const extracted = /** @type {import('../../custom-request.js').ExtractedData} */ (response);
            finalText = extracted?.content || '';
            finalReasoning = extracted?.reasoning || '';

            // Show quick non-streaming display
            display.show({
                label: generatingLabel,
                icon: ConnectionManagerRequestService.getProfileIcon(effectiveProfileId),
            });
            if (finalReasoning) {
                display.updateReasoning(finalReasoning);
            }
            display.updateContent(finalText);
        }

        // Mark as complete with delay (null = stay open until user closes)
        display.complete({ label: completedLabel, delay: completeDelay });

        // Invoke onComplete closure if provided
        if (onCompleteClosure) {
            try {
                const localClosure = onCompleteClosure.getCopy();
                localClosure.onProgress = () => { };
                await localClosure.execute();
            } catch (e) {
                console.error('[GenStream] Error executing onComplete closure', e);
            }
        }

        if (!finalText) {
            toastr.warning(t`Generation returned empty result`);
            return '';
        }

        return buildResultText();
    } catch (err) {
        console.error('Error on /genstream generation', err);
        toastr.error(err.message, t`API Error`, { preventDuplicates: true });
        return '';
    } finally {
        if (lock) {
            activateSendButtons();
        }
    }
}

export async function init() {
    extension_settings.connectionManager = extension_settings.connectionManager || structuredClone(DEFAULT_SETTINGS);

    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (extension_settings.connectionManager[key] === undefined) {
            extension_settings.connectionManager[key] = DEFAULT_SETTINGS[key];
        }
    }
    // 规范化全局后台辅助模型与预设覆写为去首尾空格字符串
    extension_settings.connectionManager.auxiliaryProfile = String(extension_settings.connectionManager.auxiliaryProfile || '').trim();
    extension_settings.connectionManager.auxiliaryPreset = String(extension_settings.connectionManager.auxiliaryPreset || '').trim();

    // Remove defunct migration marker keys so pre-existing installs keep pairing cleanly over LAN Sync.
    const cmSettings = extension_settings.connectionManager;
    if (Object.hasOwn(cmSettings, '_proxyToBaseUrlMigratedAt') || Object.hasOwn(cmSettings, '_proxyToBaseUrlMigrated')) {
        delete cmSettings._proxyToBaseUrlMigratedAt;
        delete cmSettings._proxyToBaseUrlMigrated;
        saveSettingsDebounced();
    }

    // Luker: fully decouple connection profiles from chat-completion presets and regex presets.
    // Legacy profiles might still carry stale fields or invalid mode metadata.

    let migrated = false;
    if (Array.isArray(extension_settings.connectionManager.profiles)) {
        for (const profile of extension_settings.connectionManager.profiles) {
            migrated = normalizeConnectionProfile(profile) || migrated;
        }
    }
    if (migrated) {
        saveSettingsDebounced();
    }
    const container = document.getElementById('rm_api_block');
    const settings = await renderExtensionTemplateAsync(MODULE_NAME, 'settings');
    container.insertAdjacentHTML('afterbegin', settings);

    /** @type {HTMLSelectElement} */
    // @ts-ignore
    const profiles = document.getElementById('connection_profiles');
    const unsavedBadge = document.getElementById('connection_profile_unsaved_badge');
    const updateButton = document.getElementById('update_connection_profile');
    const detailsContent = document.getElementById('connection_profile_details_content');
    const viewDetails = document.getElementById('view_connection_profile');
    const plainTextFunctionCallingToggle = document.getElementById('connection_profile_function_calling_plain_text');
    const plainTextFunctionCallingErrorRetryToggle = document.getElementById('connection_profile_function_calling_plain_text_error_retry');
    const plainTextFunctionCallingRetryAttemptsInput = document.getElementById('connection_profile_function_calling_plain_text_error_retry_max_attempts');
    const rpmLimitInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_rpm_limit'));
    const maxRequestRetriesInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_max_request_retries'));
    const requestTimeoutInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_request_timeout'));
    const retryStatusWhitelistInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_retry_status_whitelist'));
    const networkProxyInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_network_proxy'));
    const autoContinueOnTruncatedToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_auto_continue_on_truncated'));
    const autoContinueOnTruncatedMaxAttemptsInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_auto_continue_on_truncated_max_attempts'));
    const claudeEnableSystemPromptCacheToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_claude_enable_system_prompt_cache'));
    const claudeExtendedTtlToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_claude_extended_ttl'));
    const claudeCachingAtDepthInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_claude_caching_at_depth'));
    const geminiEnableSystemPromptCacheToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_gemini_enable_system_prompt_cache'));
    let refreshBehaviorSummaries = () => {};
    const geminiEnableHistoryCacheToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_gemini_enable_history_cache'));
    const geminiCacheKeepRecentTurnsInput = /** @type {HTMLInputElement|null} */ (document.getElementById('connection_profile_gemini_cache_keep_recent_turns'));
    renderConnectionProfiles(profiles);
    if (profiles instanceof HTMLSelectElement) {
        enhanceLukerSelect(profiles, {
            searchPlaceholder: t`Search...`,
            translate,
            actions: {
                deleteButtonTitle: t`Delete a connection profile`,
                canDelete: ({ value }) => Boolean(value),
                onDelete: async ({ value }) => {
                    const deletedSelected = extension_settings.connectionManager.selectedProfile === value;
                    const deleted = await deleteConnectionProfile(value);
                    if (!deleted) {
                        return;
                    }

                    renderConnectionProfiles(profiles);
                    renderAuxiliaryProfileSelect();
                    await renderDetailsContent(detailsContent);
                    toggleProfileSpecificButtons();

                    if (deletedSelected) {
                        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
                    }
                },
                onBulkDelete: async (items) => {
                    const ids = items.map((item) => item.value).filter(Boolean);
                    if (!ids.length) {
                        return;
                    }

                    const names = ids.map((id) => extension_settings.connectionManager.profiles
                        .find((profile) => profile.id === id)?.name || id);
                    const confirmed = await Popup.show.confirm(
                        t`Delete the selected connection profiles?`,
                        `${buildBulkDeleteConfirmBody(names)}<br><br>${t`This action is irreversible!`}`,
                    );
                    if (!confirmed) {
                        return;
                    }

                    const refreshProfileUi = async () => {
                        renderConnectionProfiles(profiles);
                        renderAuxiliaryProfileSelect();
                        await renderDetailsContent(detailsContent);
                        toggleProfileSpecificButtons();
                    };
                    await deleteConnectionProfilesWithUndo(ids, refreshProfileUi);
                },
                bulkDeleteButtonTitle: t`Delete a connection profile`,
                selectAllTitle: t`Select all`,
                selectedLabel: t`Selected`,
            },
        });
    }

    /**
     * @returns {ConnectionProfile|null}
     */
    function getSelectedProfile() {
        const selectedProfileId = extension_settings.connectionManager.selectedProfile;
        return extension_settings.connectionManager.profiles.find(p => p.id === selectedProfileId) || null;
    }

    function getActiveSecretId() {
        if (main_api === 'openai' && oai_settings.chat_completion_source === 'custom') {
            const binding = oai_settings.custom_provider_state?.active?.credential;
            if (binding) {
                return String(binding.id ?? '').trim();
            }
        }
        const secretKey = resolveSecretKey();
        if (!secretKey || !Array.isArray(secret_state?.[secretKey])) {
            return '';
        }
        const active = secret_state[secretKey].find((entry) => entry?.active);
        return String(active?.id ?? '').trim();
    }

    function captureCustomConnectionForDirtyCheck(profile) {
        if (!profile || oai_settings.chat_completion_source !== 'custom') {
            return null;
        }
        const rawCustom = profile['custom-connection'];
        if (!rawCustom || typeof rawCustom !== 'object' || (rawCustom.version === 1 && rawCustom.excluded === true)) {
            return null;
        }
        try {
            return captureCurrentCustomConnection();
        } catch {
            return null;
        }
    }

    /**
     * Checks whether any text/number Advanced input holds a focused or un-blurred
     * value that diverges from the currently staged live values.
     * @param {ConnectionProfile} profile
     * @param {string} profileMode
     * @returns {boolean}
     */
    function hasPendingAdvancedInputEdits(profile, profileMode) {
        const effective = resolveEffectiveProfileAdvanced(profile, extension_settings.connectionManager, profileMode);
        if (profileMode === 'cc' || profileMode === 'tc') {
            if (rpmLimitInput && !rpmLimitInput.disabled && clampRpmLimit(rpmLimitInput.value) !== effective.rpmLimit) {
                return true;
            }
            if (maxRequestRetriesInput && !maxRequestRetriesInput.disabled && clampMaxRetries(maxRequestRetriesInput.value) !== effective.maxRequestRetries) {
                return true;
            }
            if (requestTimeoutInput && !requestTimeoutInput.disabled && clampRequestTimeout(requestTimeoutInput.value) !== effective.requestTimeout) {
                return true;
            }
            if (retryStatusWhitelistInput && !retryStatusWhitelistInput.disabled) {
                const rawWhitelist = String(retryStatusWhitelistInput.value ?? '').trim();
                const normalizedWhitelist = formatRetryStatusWhitelist(parseRetryStatusWhitelist(rawWhitelist));
                if (normalizedWhitelist !== effective.retryStatusWhitelist) {
                    return true;
                }
            }
            if (autoContinueOnTruncatedMaxAttemptsInput && !autoContinueOnTruncatedMaxAttemptsInput.disabled) {
                const liveAttempts = clampAutoContinueMaxAttempts(autoContinueOnTruncatedMaxAttemptsInput.value) || 1;
                if (liveAttempts !== effective.autoContinueMaxAttempts) {
                    return true;
                }
            }
        }
        if (profileMode === 'cc') {
            if (networkProxyInput && !networkProxyInput.disabled && String(networkProxyInput.value ?? '').trim() !== effective.networkProxy) {
                return true;
            }
            if (plainTextFunctionCallingRetryAttemptsInput && !plainTextFunctionCallingRetryAttemptsInput.disabled) {
                const rawAttempts = String(plainTextFunctionCallingRetryAttemptsInput.value ?? '').trim();
                if (rawAttempts && clampPlainTextRetryAttempts(rawAttempts) !== clampPlainTextRetryAttempts(oai_settings.function_calling_plain_text_error_retry_max_attempts)) {
                    return true;
                }
            }
            if (claudeCachingAtDepthInput && !claudeCachingAtDepthInput.disabled) {
                const inputDepth = parseCachingAtDepth(claudeCachingAtDepthInput.value) ?? -1;
                const liveDepth = parseCachingAtDepth(oai_settings.claude_caching_at_depth) ?? -1;
                if (inputDepth !== liveDepth) {
                    return true;
                }
            }
            if (geminiCacheKeepRecentTurnsInput && !geminiCacheKeepRecentTurnsInput.disabled) {
                const inputTurns = parseProfilePositiveInteger(geminiCacheKeepRecentTurnsInput.value);
                const liveTurns = parseProfilePositiveInteger(oai_settings.gemini_cache_keep_recent_turns) ?? 2;
                if (inputTurns === null || inputTurns !== liveTurns) {
                    return true;
                }
            }
        }
        return false;
    }

    function hasUnsavedSelectedProfileChanges() {
        const profile = getSelectedProfile();
        if (!profile) {
            return false;
        }
        const profileMode = resolveProfileMode(profile);
        if (profileMode === 'embed' || profileMode === 'rerank') {
            return false;
        }
        if (hasUnsavedConnectionProfileChanges({
            profile,
            mainApi: main_api,
            oaiSettings: oai_settings,
            cmSettings: extension_settings.connectionManager,
            proxies,
            powerUser: power_user,
            activeSecretId: getActiveSecretId(),
            responsesPlan: liveResponsesPlan(),
            customConnectionSnapshot: captureCustomConnectionForDirtyCheck(profile),
            connectApiMap: CONNECT_API_MAP,
        })) {
            return true;
        }
        return hasPendingAdvancedInputEdits(profile, profileMode);
    }

    function refreshUnsavedIndicator() {
        const profile = getSelectedProfile();
        const chatPanel = container.querySelector('.connection_profile_tab_panel[data-mode="chat"]');
        const isChatTab = !chatPanel?.hasAttribute('hidden');
        const dirty = Boolean(profile) && hasUnsavedSelectedProfileChanges();

        if (unsavedBadge) {
            unsavedBadge.classList.toggle('hidden', !dirty || !isChatTab);
        }
        if (updateButton) {
            updateButton.classList.toggle('connection_profile_dirty', dirty);
            updateButton.dataset.dirty = dirty ? 'true' : 'false';
            updateButton.title = dirty
                ? translate('Save unsaved changes to this profile')
                : translate('Save current settings to this profile');
        }
    }

    /**
     * Validate and stage any currently focused or un-blurred Advanced inputs
     * before an explicit Save or Create action.
     * @returns {boolean} False when validation fails and save must abort
     */
    function commitPendingAdvancedInputs() {
        const profile = getSelectedProfile();
        const profileMode = profile ? resolveProfileMode(profile) : (main_api === 'openai' ? 'cc' : 'tc');
        const ccGate = !profile || profileMode === 'cc';
        let oaiChanged = false;
        let liveChanged = false;

        if (ccGate) {
            if (plainTextFunctionCallingRetryAttemptsInput && !plainTextFunctionCallingRetryAttemptsInput.disabled) {
                const value = clampPlainTextRetryAttempts(plainTextFunctionCallingRetryAttemptsInput.value);
                plainTextFunctionCallingRetryAttemptsInput.value = String(value);
                if (oai_settings.function_calling_plain_text_error_retry_max_attempts !== value) {
                    oai_settings.function_calling_plain_text_error_retry_max_attempts = value;
                    oaiChanged = true;
                }
            }
            if (claudeCachingAtDepthInput && !claudeCachingAtDepthInput.disabled) {
                const value = parseCachingAtDepth(claudeCachingAtDepthInput.value) ?? -1;
                claudeCachingAtDepthInput.value = String(value);
                if (oai_settings.claude_caching_at_depth !== value) {
                    oai_settings.claude_caching_at_depth = value;
                    oaiChanged = true;
                }
            }
            if (
                geminiCacheKeepRecentTurnsInput
                && !geminiCacheKeepRecentTurnsInput.disabled
                && oai_settings.chat_completion_source === 'openrouter'
            ) {
                const rawTurns = String(geminiCacheKeepRecentTurnsInput.value ?? '').trim();
                const turns = Number(rawTurns);
                if (!rawTurns || !Number.isInteger(turns) || turns < 1) {
                    geminiCacheKeepRecentTurnsInput.reportValidity?.();
                    return false;
                }
                if (oai_settings.gemini_cache_keep_recent_turns !== turns) {
                    oai_settings.gemini_cache_keep_recent_turns = turns;
                    oaiChanged = true;
                }
            }
        }

        if (profile && (profileMode === 'cc' || profileMode === 'tc')) {
            const effective = resolveEffectiveProfileAdvanced(profile, extension_settings.connectionManager, profileMode);
            if (profileMode === 'cc' && networkProxyInput && !networkProxyInput.disabled) {
                let normalizedProxy;
                try {
                    normalizedProxy = normalizeNetworkProxyUrl(networkProxyInput.value);
                } catch (error) {
                    const detail = String(error?.message || '');
                    console.warn('[connection-manager] Invalid network proxy:', detail);
                    toastr.error(detail.startsWith('Unsupported proxy protocol')
                        ? t`Unsupported network proxy protocol. Use HTTP, HTTPS, SOCKS, or PAC.`
                        : t`Invalid network proxy URL.`);
                    return false;
                }
                networkProxyInput.value = normalizedProxy;
                if (normalizedProxy !== effective.networkProxy) {
                    setLiveAdvancedField(extension_settings.connectionManager, profile, profileMode, 'network-proxy', normalizedProxy);
                    liveChanged = true;
                }
            }
            if (rpmLimitInput && !rpmLimitInput.disabled) {
                const value = clampRpmLimit(rpmLimitInput.value);
                rpmLimitInput.value = String(value);
                if (value !== effective.rpmLimit) {
                    setLiveAdvancedField(extension_settings.connectionManager, profile, profileMode, 'rpm-limit', value);
                    liveChanged = true;
                }
            }
            if (maxRequestRetriesInput && !maxRequestRetriesInput.disabled) {
                const value = clampMaxRetries(maxRequestRetriesInput.value);
                maxRequestRetriesInput.value = String(value);
                if (value !== effective.maxRequestRetries) {
                    setLiveAdvancedField(extension_settings.connectionManager, profile, profileMode, 'max-request-retries', value);
                    liveChanged = true;
                }
            }
            if (requestTimeoutInput && !requestTimeoutInput.disabled) {
                const value = clampRequestTimeout(requestTimeoutInput.value);
                requestTimeoutInput.value = String(value);
                if (value !== effective.requestTimeout) {
                    setLiveAdvancedField(extension_settings.connectionManager, profile, profileMode, 'request-timeout', value);
                    liveChanged = true;
                }
            }
            if (retryStatusWhitelistInput && !retryStatusWhitelistInput.disabled) {
                const normalizedWhitelist = formatRetryStatusWhitelist(parseRetryStatusWhitelist(retryStatusWhitelistInput.value));
                retryStatusWhitelistInput.value = normalizedWhitelist;
                if (normalizedWhitelist !== effective.retryStatusWhitelist) {
                    setLiveAdvancedField(extension_settings.connectionManager, profile, profileMode, 'retry-status-whitelist', normalizedWhitelist);
                    liveChanged = true;
                }
            }
            if (autoContinueOnTruncatedMaxAttemptsInput && !autoContinueOnTruncatedMaxAttemptsInput.disabled) {
                const value = clampAutoContinueMaxAttempts(autoContinueOnTruncatedMaxAttemptsInput.value) || 1;
                autoContinueOnTruncatedMaxAttemptsInput.value = String(value);
                if (value !== effective.autoContinueMaxAttempts) {
                    setLiveAdvancedField(extension_settings.connectionManager, profile, profileMode, 'auto-continue-on-truncated-max-attempts', value);
                    liveChanged = true;
                }
            }
        }

        if (oaiChanged || liveChanged) {
            refreshBehaviorSummaries();
            refreshUnsavedIndicator();
        }
        return true;
    }

    function syncProfileEditorControls({ forceSyncInputs = false } = {}) {
        if (!plainTextFunctionCallingToggle || !plainTextFunctionCallingErrorRetryToggle || !plainTextFunctionCallingRetryAttemptsInput) {
            return;
        }
        const profile = getSelectedProfile();
        const profileMode = profile ? resolveProfileMode(profile) : '';
        const supported = !profile || profileMode === 'cc';
        const plainTextEnabled = Boolean(oai_settings.function_calling_plain_text);
        const retryEnabled = Boolean(oai_settings.function_calling_plain_text_error_retry);
        const retryAttempts = clampPlainTextRetryAttempts(oai_settings.function_calling_plain_text_error_retry_max_attempts);

        plainTextFunctionCallingToggle.disabled = !supported;
        plainTextFunctionCallingToggle.checked = plainTextEnabled;
        plainTextFunctionCallingErrorRetryToggle.disabled = !supported || !plainTextEnabled;
        plainTextFunctionCallingErrorRetryToggle.checked = retryEnabled;
        plainTextFunctionCallingRetryAttemptsInput.disabled = !supported || !plainTextEnabled || !retryEnabled;
        if (forceSyncInputs || document.activeElement !== plainTextFunctionCallingRetryAttemptsInput) {
            plainTextFunctionCallingRetryAttemptsInput.value = String(retryAttempts);
        }

        const effectiveAdvanced = resolveEffectiveProfileAdvanced(profile, extension_settings.connectionManager, profileMode);
        const supportedForReliability = !!profile && (profileMode === 'cc' || profileMode === 'tc');

        if (rpmLimitInput) {
            rpmLimitInput.disabled = !supportedForReliability;
            if (forceSyncInputs || document.activeElement !== rpmLimitInput) {
                rpmLimitInput.value = String(supportedForReliability ? effectiveAdvanced.rpmLimit : 0);
            }
        }

        if (maxRequestRetriesInput) {
            maxRequestRetriesInput.disabled = !supportedForReliability;
            if (forceSyncInputs || document.activeElement !== maxRequestRetriesInput) {
                maxRequestRetriesInput.value = String(supportedForReliability ? effectiveAdvanced.maxRequestRetries : 0);
            }
        }

        if (requestTimeoutInput) {
            requestTimeoutInput.disabled = !supportedForReliability;
            if (forceSyncInputs || document.activeElement !== requestTimeoutInput) {
                requestTimeoutInput.value = String(supportedForReliability ? effectiveAdvanced.requestTimeout : 0);
            }
        }

        if (retryStatusWhitelistInput) {
            retryStatusWhitelistInput.disabled = !supportedForReliability;
            if (forceSyncInputs || document.activeElement !== retryStatusWhitelistInput) {
                retryStatusWhitelistInput.value = supportedForReliability ? effectiveAdvanced.retryStatusWhitelist : '';
            }
        }

        if (networkProxyInput) {
            const supportedForNetworkProxy = !!profile && profileMode === 'cc' && !liveResponsesPlan();
            networkProxyInput.disabled = !supportedForNetworkProxy;
            if (forceSyncInputs || document.activeElement !== networkProxyInput) {
                networkProxyInput.value = supportedForNetworkProxy ? effectiveAdvanced.networkProxy : '';
            }
        }

        if (autoContinueOnTruncatedToggle) {
            const enabled = supportedForReliability && effectiveAdvanced.autoContinueOnTruncated;
            autoContinueOnTruncatedToggle.disabled = !supportedForReliability;
            autoContinueOnTruncatedToggle.checked = enabled;
            if (autoContinueOnTruncatedMaxAttemptsInput) {
                const attempts = effectiveAdvanced.autoContinueMaxAttempts || 3;
                autoContinueOnTruncatedMaxAttemptsInput.removeAttribute('max');
                autoContinueOnTruncatedMaxAttemptsInput.disabled = !supportedForReliability || !enabled;
                if (forceSyncInputs || document.activeElement !== autoContinueOnTruncatedMaxAttemptsInput) {
                    autoContinueOnTruncatedMaxAttemptsInput.value = String(attempts);
                }
            }
        }

        const ccGate = !profile || profileMode === 'cc';
        if (claudeEnableSystemPromptCacheToggle) {
            claudeEnableSystemPromptCacheToggle.disabled = !ccGate;
            claudeEnableSystemPromptCacheToggle.checked = Boolean(oai_settings.claude_enable_system_prompt_cache);
        }
        if (claudeExtendedTtlToggle) {
            claudeExtendedTtlToggle.disabled = !ccGate;
            claudeExtendedTtlToggle.checked = Boolean(oai_settings.claude_extended_ttl);
        }
        if (claudeCachingAtDepthInput) {
            claudeCachingAtDepthInput.disabled = !ccGate;
            if (forceSyncInputs || document.activeElement !== claudeCachingAtDepthInput) {
                const liveDepth = parseCachingAtDepth(oai_settings.claude_caching_at_depth) ?? -1;
                claudeCachingAtDepthInput.value = String(liveDepth);
            }
        }
        if (geminiEnableSystemPromptCacheToggle) {
            geminiEnableSystemPromptCacheToggle.disabled = !ccGate;
            geminiEnableSystemPromptCacheToggle.checked = Boolean(oai_settings.gemini_enable_system_prompt_cache);
        }
        if (geminiEnableHistoryCacheToggle && geminiCacheKeepRecentTurnsInput) {
            const enabled = Boolean(oai_settings.gemini_enable_history_cache);
            geminiEnableHistoryCacheToggle.disabled = !ccGate;
            geminiEnableHistoryCacheToggle.checked = enabled;
            geminiCacheKeepRecentTurnsInput.disabled = !ccGate || !enabled;
            if (forceSyncInputs || document.activeElement !== geminiCacheKeepRecentTurnsInput) {
                geminiCacheKeepRecentTurnsInput.value = String(oai_settings.gemini_cache_keep_recent_turns ?? 2);
            }
        }
        refreshBehaviorSummaries();
        refreshUnsavedIndicator();
    }

    function toggleProfileSpecificButtons({ forceSyncInputs = false } = {}) {
        const profileId = extension_settings.connectionManager.selectedProfile;
        const profileSpecificButtons = ['update_connection_profile', 'edit_connection_profile', 'reload_connection_profile', 'delete_connection_profile'];
        profileSpecificButtons.forEach(id => document.getElementById(id).classList.toggle('disabled', !profileId));
        syncProfileEditorControls({ forceSyncInputs });
    }
    toggleProfileSpecificButtons();

    const externalFieldFocuser = createExternalFieldFocuser();
    const focusPostProcessingSelect = () => externalFieldFocuser.focus(document.getElementById('custom_prompt_post_processing'));

    const advancedDrawerContent = container.querySelector('.connection_profile_tab_panel[data-mode="chat"] .inline-drawer-content');
    const summaryHandles = [];
    if (advancedDrawerContent) {
        const getProfileModeState = () => {
            const profile = getSelectedProfile();
            return {
                hasProfile: Boolean(profile),
                profileMode: profile ? resolveProfileMode(profile) : '',
            };
        };

        const plainTextAnchor = plainTextFunctionCallingToggle?.closest('.checkbox_label') || advancedDrawerContent;
        summaryHandles.push(mountBehaviorSummary({
            id: 'conn-plain-text-fc',
            root: advancedDrawerContent,
            anchor: plainTextAnchor,
            position: plainTextAnchor === advancedDrawerContent ? 'prepend' : 'before',
            ariaLabel: translate('Plain-text function calling behavior summary'),
            fields: {
                plainText: { selector: '#connection_profile_function_calling_plain_text', highlight: '.checkbox_label' },
                errorRetry: { selector: '#connection_profile_function_calling_plain_text_error_retry', highlight: '.checkbox_label' },
                maxAttempts: { selector: '#connection_profile_function_calling_plain_text_error_retry_max_attempts', highlight: '#connection_profile_function_calling_plain_text_retry_attempts_block' },
            },
            readState: (rootEl) => ({
                ...getProfileModeState(),
                plainText: Boolean(rootEl.querySelector('#connection_profile_function_calling_plain_text')?.checked),
                errorRetry: Boolean(rootEl.querySelector('#connection_profile_function_calling_plain_text_error_retry')?.checked),
                maxAttempts: clampPlainTextRetryAttempts(rootEl.querySelector('#connection_profile_function_calling_plain_text_error_retry_max_attempts')?.value),
                translate,
            }),
            build: buildConnPlainTextFcSummary,
        }));

        const reliabilityAnchor = advancedDrawerContent.querySelector('#connection_profile_rpm_limit_block') || advancedDrawerContent;
        summaryHandles.push(mountBehaviorSummary({
            id: 'conn-reliability',
            root: advancedDrawerContent,
            anchor: reliabilityAnchor,
            position: reliabilityAnchor === advancedDrawerContent ? 'append' : 'before',
            ariaLabel: translate('Reliability, throttling, network and auto-continue behavior summary'),
            fields: {
                rpmLimit: { selector: '#connection_profile_rpm_limit', highlight: '#connection_profile_rpm_limit_block' },
                maxRequestRetries: { selector: '#connection_profile_max_request_retries', highlight: '#connection_profile_max_request_retries_block' },
                retryStatusWhitelist: { selector: '#connection_profile_retry_status_whitelist', highlight: '#connection_profile_retry_status_whitelist_block' },
                requestTimeout: { selector: '#connection_profile_request_timeout', highlight: '#connection_profile_request_timeout_block' },
                networkProxy: { selector: '#connection_profile_network_proxy', highlight: '#connection_profile_network_proxy_block' },
                autoContinueOnTruncated: { selector: '#connection_profile_auto_continue_on_truncated', highlight: '.checkbox_label' },
                autoContinueMaxAttempts: { selector: '#connection_profile_auto_continue_on_truncated_max_attempts', highlight: '#connection_profile_auto_continue_truncated_max_attempts_block' },
            },
            readState: (rootEl) => ({
                ...getProfileModeState(),
                rpmLimit: clampRpmLimit(rootEl.querySelector('#connection_profile_rpm_limit')?.value),
                maxRequestRetries: clampMaxRetries(rootEl.querySelector('#connection_profile_max_request_retries')?.value),
                retryStatusWhitelist: formatRetryStatusWhitelist(parseRetryStatusWhitelist(rootEl.querySelector('#connection_profile_retry_status_whitelist')?.value)),
                requestTimeout: clampRequestTimeout(rootEl.querySelector('#connection_profile_request_timeout')?.value),
                networkProxy: String(rootEl.querySelector('#connection_profile_network_proxy')?.value ?? '').trim(),
                autoContinueOnTruncated: Boolean(rootEl.querySelector('#connection_profile_auto_continue_on_truncated')?.checked),
                autoContinueMaxAttempts: clampAutoContinueMaxAttempts(rootEl.querySelector('#connection_profile_auto_continue_on_truncated_max_attempts')?.value) || 3,
                translate,
            }),
            build: buildConnReliabilitySummary,
        }));

        const claudeBlock = advancedDrawerContent.querySelector('#connection_profile_claude_cache_block');
        if (claudeBlock) {
            const claudeHeading = claudeBlock.querySelector('h4');
            summaryHandles.push(mountBehaviorSummary({
                id: 'conn-claude-cache',
                root: advancedDrawerContent,
                anchor: claudeHeading || claudeBlock,
                position: claudeHeading ? 'after' : 'prepend',
                ariaLabel: translate('Claude prompt caching behavior summary'),
                fields: {
                    enableSystemPromptCache: { selector: '#connection_profile_claude_enable_system_prompt_cache', highlight: '.checkbox_label' },
                    extendedTtl: { selector: '#connection_profile_claude_extended_ttl', highlight: '.checkbox_label' },
                    cachingAtDepth: { selector: '#connection_profile_claude_caching_at_depth', highlight: '.flex-container' },
                },
                readState: (rootEl) => {
                    const sourceEl = /** @type {HTMLSelectElement|null} */ (document.getElementById('chat_completion_source'));
                    const postEl = /** @type {HTMLSelectElement|null} */ (document.getElementById('custom_prompt_post_processing'));
                    return {
                        ...getProfileModeState(),
                        source: String(sourceEl?.value || oai_settings.chat_completion_source || ''),
                        enableSystemPromptCache: Boolean(rootEl.querySelector('#connection_profile_claude_enable_system_prompt_cache')?.checked),
                        extendedTtl: Boolean(rootEl.querySelector('#connection_profile_claude_extended_ttl')?.checked),
                        cachingAtDepth: parseCachingAtDepth(rootEl.querySelector('#connection_profile_claude_caching_at_depth')?.value) ?? -1,
                        postProcessing: postEl ? String(postEl.value ?? '') : String(oai_settings.custom_prompt_post_processing ?? ''),
                        canActivatePostProcessing: Boolean(postEl),
                        translate,
                    };
                },
                build: buildConnClaudeCacheSummary,
                onTokenActivate: (fields) => {
                    if (fields.includes('postProcessing')) {
                        return focusPostProcessingSelect();
                    }
                    return false;
                },
            }));
        }

        const geminiBlock = advancedDrawerContent.querySelector('#connection_profile_gemini_cache_block');
        if (geminiBlock) {
            const geminiHeading = geminiBlock.querySelector('h4');
            summaryHandles.push(mountBehaviorSummary({
                id: 'conn-gemini-cache',
                root: advancedDrawerContent,
                anchor: geminiHeading || geminiBlock,
                position: geminiHeading ? 'after' : 'prepend',
                ariaLabel: translate('OpenRouter Gemini prompt caching behavior summary'),
                fields: {
                    enableSystemPromptCache: { selector: '#connection_profile_gemini_enable_system_prompt_cache', highlight: '.checkbox_label' },
                    enableHistoryCache: { selector: '#connection_profile_gemini_enable_history_cache', highlight: '.checkbox_label' },
                    keepRecentTurns: { selector: '#connection_profile_gemini_cache_keep_recent_turns', highlight: '.flex-container' },
                },
                readState: (rootEl) => {
                    const rawTurns = Number(rootEl.querySelector('#connection_profile_gemini_cache_keep_recent_turns')?.value);
                    return {
                        ...getProfileModeState(),
                        enableSystemPromptCache: Boolean(rootEl.querySelector('#connection_profile_gemini_enable_system_prompt_cache')?.checked),
                        enableHistoryCache: Boolean(rootEl.querySelector('#connection_profile_gemini_enable_history_cache')?.checked),
                        keepRecentTurns: Number.isFinite(rawTurns) && rawTurns >= 1 ? Math.floor(rawTurns) : 2,
                        translate,
                    };
                },
                build: buildConnGeminiCacheSummary,
            }));
        }

        refreshBehaviorSummaries = () => {
            for (const handle of summaryHandles) {
                handle.refresh();
            }
        };
    }

    const wireLiveOaiCheckbox = (toggle, oaiKey) => {
        if (!toggle) return;
        toggle.addEventListener('input', () => {
            const profile = getSelectedProfile();
            if (profile && resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }
            oai_settings[oaiKey] = !!toggle.checked;
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    };

    if (plainTextFunctionCallingToggle && plainTextFunctionCallingErrorRetryToggle && plainTextFunctionCallingRetryAttemptsInput) {
        wireLiveOaiCheckbox(plainTextFunctionCallingToggle, 'function_calling_plain_text');
        wireLiveOaiCheckbox(plainTextFunctionCallingErrorRetryToggle, 'function_calling_plain_text_error_retry');

        plainTextFunctionCallingRetryAttemptsInput.addEventListener('input', () => {
            const profile = getSelectedProfile();
            if (profile && resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }
            const raw = String(plainTextFunctionCallingRetryAttemptsInput.value ?? '').trim();
            if (!raw) {
                refreshUnsavedIndicator();
                return;
            }
            oai_settings.function_calling_plain_text_error_retry_max_attempts = clampPlainTextRetryAttempts(raw);
            saveSettingsDebounced();
            syncProfileEditorControls();
        });

        plainTextFunctionCallingRetryAttemptsInput.addEventListener('change', () => {
            const profile = getSelectedProfile();
            if (profile && resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }
            const value = clampPlainTextRetryAttempts(plainTextFunctionCallingRetryAttemptsInput.value);
            plainTextFunctionCallingRetryAttemptsInput.value = String(value);
            oai_settings.function_calling_plain_text_error_retry_max_attempts = value;
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    wireLiveOaiCheckbox(claudeEnableSystemPromptCacheToggle, 'claude_enable_system_prompt_cache');
    wireLiveOaiCheckbox(claudeExtendedTtlToggle, 'claude_extended_ttl');
    wireLiveOaiCheckbox(geminiEnableSystemPromptCacheToggle, 'gemini_enable_system_prompt_cache');
    wireLiveOaiCheckbox(geminiEnableHistoryCacheToggle, 'gemini_enable_history_cache');

    geminiCacheKeepRecentTurnsInput?.addEventListener('change', () => {
        if (!geminiCacheKeepRecentTurnsInput.reportValidity()) return;
        const turns = geminiCacheKeepRecentTurnsInput.valueAsNumber;
        if (!Number.isInteger(turns) || turns < 1) return;
        const profile = getSelectedProfile();
        if (profile && resolveProfileMode(profile) !== 'cc') {
            syncProfileEditorControls();
            return;
        }
        oai_settings.gemini_cache_keep_recent_turns = turns;
        saveSettingsDebounced();
        syncProfileEditorControls();
    });

    if (claudeCachingAtDepthInput) {
        claudeCachingAtDepthInput.addEventListener('change', () => {
            const profile = getSelectedProfile();
            if (profile && resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }
            const parsed = parseCachingAtDepth(claudeCachingAtDepthInput.value);
            const value = parsed ?? -1;
            claudeCachingAtDepthInput.value = String(value);
            oai_settings.claude_caching_at_depth = value;
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    if (rpmLimitInput) {
        rpmLimitInput.addEventListener('change', () => {
            const value = clampRpmLimit(rpmLimitInput.value);
            rpmLimitInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            setLiveAdvancedField(extension_settings.connectionManager, profile, mode, 'rpm-limit', value);
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    if (maxRequestRetriesInput) {
        maxRequestRetriesInput.addEventListener('change', () => {
            const value = clampMaxRetries(maxRequestRetriesInput.value);
            maxRequestRetriesInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            setLiveAdvancedField(extension_settings.connectionManager, profile, mode, 'max-request-retries', value);
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    if (requestTimeoutInput) {
        requestTimeoutInput.addEventListener('change', () => {
            const value = clampRequestTimeout(requestTimeoutInput.value);
            requestTimeoutInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            setLiveAdvancedField(extension_settings.connectionManager, profile, mode, 'request-timeout', value);
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    if (networkProxyInput) {
        networkProxyInput.addEventListener('change', () => {
            const profile = getSelectedProfile();
            if (!profile || resolveProfileMode(profile) !== 'cc') {
                syncProfileEditorControls();
                return;
            }

            let value;
            try {
                value = normalizeNetworkProxyUrl(networkProxyInput.value);
            } catch (error) {
                const detail = String(error?.message || '');
                console.warn('[connection-manager] Invalid network proxy:', detail);
                toastr.error(detail.startsWith('Unsupported proxy protocol')
                    ? t`Unsupported network proxy protocol. Use HTTP, HTTPS, SOCKS, or PAC.`
                    : t`Invalid network proxy URL.`);
                syncProfileEditorControls({ forceSyncInputs: true });
                return;
            }

            networkProxyInput.value = value;
            setLiveAdvancedField(extension_settings.connectionManager, profile, 'cc', 'network-proxy', value);
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    if (retryStatusWhitelistInput) {
        retryStatusWhitelistInput.addEventListener('change', () => {
            const entries = parseRetryStatusWhitelist(retryStatusWhitelistInput.value);
            const normalized = formatRetryStatusWhitelist(entries);
            retryStatusWhitelistInput.value = normalized;

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            setLiveAdvancedField(extension_settings.connectionManager, profile, mode, 'retry-status-whitelist', normalized);
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    if (autoContinueOnTruncatedToggle) {
        autoContinueOnTruncatedToggle.addEventListener('change', () => {
            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            const enabled = !!autoContinueOnTruncatedToggle.checked;
            setLiveAdvancedField(extension_settings.connectionManager, profile, mode, 'auto-continue-on-truncated', enabled);
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    if (autoContinueOnTruncatedMaxAttemptsInput) {
        autoContinueOnTruncatedMaxAttemptsInput.addEventListener('change', () => {
            const value = clampAutoContinueMaxAttempts(autoContinueOnTruncatedMaxAttemptsInput.value) || 1;
            autoContinueOnTruncatedMaxAttemptsInput.value = String(value);

            const profile = getSelectedProfile();
            if (!profile) {
                syncProfileEditorControls();
                return;
            }
            const mode = resolveProfileMode(profile);
            if (mode !== 'cc' && mode !== 'tc') {
                syncProfileEditorControls();
                return;
            }

            setLiveAdvancedField(extension_settings.connectionManager, profile, mode, 'auto-continue-on-truncated-max-attempts', value);
            saveSettingsDebounced();
            syncProfileEditorControls();
        });
    }

    // Refresh function calling controls when main API changes (cc <-> tc)
    const getApiDrawerTarget = () => document.getElementById('rm_api_block');
    const getAdvancedDrawerTarget = () => advancedDrawerContent || getApiDrawerTarget();
    const cacheBlockRefresh = createVisibilityRefreshController({
        getTarget: getApiDrawerTarget,
        coalesce: 'microtask',
        onRefresh: () => applyCacheBlockVisibility(),
    });
    const profileEditorRefresh = createVisibilityRefreshController({
        getTarget: getAdvancedDrawerTarget,
        coalesce: 'microtask',
        onRefresh: () => syncProfileEditorControls(),
    });
    const unsavedIndicatorRefresh = createVisibilityRefreshController({
        getTarget: getApiDrawerTarget,
        coalesce: 'microtask',
        onRefresh: () => refreshUnsavedIndicator(),
    });
    const AUX_REFRESH_PROFILE = 1;
    const AUX_REFRESH_PRESET = 2;
    let pendingAuxRefreshMask = 0;
    const getAuxiliaryPanelTarget = () => document.querySelector('#rm_api_block .connection_profile_tab_panel[data-mode="auxiliary"]');
    const auxiliaryTabRefresh = createVisibilityRefreshController({
        getTarget: getAuxiliaryPanelTarget,
        coalesce: 'sync',
        onRefresh: () => {
            const mask = pendingAuxRefreshMask;
            pendingAuxRefreshMask = 0;
            if (mask & AUX_REFRESH_PROFILE) {
                renderAuxiliaryProfileSelect();
            }
            if (mask & AUX_REFRESH_PRESET) {
                syncAuxiliaryPresetSelect();
            }
        },
    });
    const scheduleAuxiliaryRefresh = (mask) => {
        pendingAuxRefreshMask |= mask;
        auxiliaryTabRefresh.schedule();
    };
    const embedTabRefresh = createVisibilityRefreshController({
        getTarget: () => document.querySelector('#rm_api_block .connection_profile_tab_panel[data-mode="embed"]'),
        coalesce: 'sync',
        onRefresh: () => {
            if (embedSelect) renderProfileSelect(embedSelect, 'embed', editingEmbedId);
        },
    });
    const rerankTabRefresh = createVisibilityRefreshController({
        getTarget: () => document.querySelector('#rm_api_block .connection_profile_tab_panel[data-mode="rerank"]'),
        coalesce: 'sync',
        onRefresh: () => {
            if (rerankSelect) renderProfileSelect(rerankSelect, 'rerank', editingRerankId);
        },
    });

    eventSource.on(event_types.MAIN_API_CHANGED, () => {
        profileEditorRefresh.schedule();
        unsavedIndicatorRefresh.schedule();
    });

    // The global `[data-source]` toggler in openai.js only runs on
    // `#chat_completion_source` change events. Our settings template renders
    // asynchronously and misses the initial pass, so source-gated cache blocks
    // stay visible regardless of source until the user switches. Apply our own
    // toggle once at init and re-run when the source changes.
    const cacheBlocks = [
        document.getElementById('connection_profile_claude_cache_block'),
        document.getElementById('connection_profile_gemini_cache_block'),
    ].filter(Boolean);
    const applyCacheBlockVisibility = () => {
        const currentSource = oai_settings.chat_completion_source;
        for (const block of cacheBlocks) {
            const validSources = String(block.dataset.source || '').split(',').map(s => s.trim()).filter(Boolean);
            setElementVisible(block, validSources.includes(currentSource));
        }
    };
    applyCacheBlockVisibility();
    $('#chat_completion_source').on('change', () => cacheBlockRefresh.schedule());
    $('#chat_completion_source, #responses_auth_mode').on('change', () => profileEditorRefresh.schedule());
    $('#custom_prompt_post_processing').on('input change', () => profileEditorRefresh.schedule());
    const scheduleUnsavedFromApiControl = (event) => {
        if (event?.target === profiles) {
            return;
        }
        unsavedIndicatorRefresh.schedule();
    };
    container?.addEventListener('input', scheduleUnsavedFromApiControl);
    container?.addEventListener('change', scheduleUnsavedFromApiControl);
    document.getElementById('chat_completion_custom_models_apply')?.addEventListener('click', () => {
        unsavedIndicatorRefresh.schedule();
    });

    [
        event_types.OAI_PRESET_CHANGED_AFTER,
        event_types.PRESET_CHANGED,
        event_types.SETTINGS_UPDATED,
        event_types.CONNECTION_PROFILE_LOADED,
        event_types.CONNECTION_PROFILE_UPDATED,
        event_types.CONNECTION_PROFILE_CREATED,
        event_types.CHATCOMPLETION_SOURCE_CHANGED,
        event_types.CUSTOM_CONNECTION_CHANGED,
        event_types.SECRET_WRITTEN,
        event_types.SECRET_DELETED,
        event_types.SECRET_ROTATED,
        event_types.SECRET_EDITED,
        event_types.APP_READY,
    ].forEach((evt) => {
        if (!evt) return;
        eventSource.on(evt, () => {
            cacheBlockRefresh.schedule();
            profileEditorRefresh.schedule();
            unsavedIndicatorRefresh.schedule();
            if (evt === event_types.SETTINGS_UPDATED) {
                scheduleAuxiliaryRefresh(AUX_REFRESH_PROFILE | AUX_REFRESH_PRESET);
            } else if (evt === event_types.OAI_PRESET_CHANGED_AFTER || evt === event_types.PRESET_CHANGED) {
                scheduleAuxiliaryRefresh(AUX_REFRESH_PRESET);
            }
        });
    });

    [
        event_types.PRESET_DELETED,
        event_types.PRESET_RENAMED,
        event_types.PRESET_GROUPS_CHANGED,
    ].forEach((evt) => {
        if (!evt) return;
        eventSource.on(evt, () => {
            scheduleAuxiliaryRefresh(AUX_REFRESH_PRESET);
        });
    });

    let mainSwitchSeq = 0;
    let inFlightMainSwitches = 0;
    let lastStableSelectedId = extension_settings.connectionManager.selectedProfile ?? null;
    let qualifyingProfile = false;

    async function qualifyConnection() {
        qualifyingProfile = true;
        try {
            await connectChatCompletion();
        } finally {
            qualifyingProfile = false;
        }
    }

    /**
     * 共享主聊天连接切换逻辑（应用失败或找不到目标配置时自动回滚至最近一次稳定生效的 selectedProfile，并防止并发切换竞态误回滚）。
     * @param {string} profileId
     * @param {{ syncSelect?: boolean, throwOnError?: boolean }} [options]
     * @returns {Promise<ConnectionProfile | null>}
     */
    async function applySelectedMainProfile(profileId, { syncSelect = false, throwOnError = false } = {}) {
        const switchSeq = ++mainSwitchSeq;
        if (inFlightMainSwitches === 0) {
            lastStableSelectedId = extension_settings.connectionManager.selectedProfile ?? null;
        }
        const rollbackId = lastStableSelectedId;
        const nextId = String(profileId || '').trim();

        // Unblock a superseded Profile operation already awaiting qualification.
        if (qualifyingProfile) {
            cancelStatusCheck('Canceled because another connection Profile was selected');
            resultCheckStatus();
        }

        // 立即中断前序仍在等待中的切换任务，避免旧任务继续执行后续子命令
        ConnectionManagerSpinner.abort();

        inFlightMainSwitches++;
        try {
            // 选择 <None> 清空绑定
            if (!nextId) {
                extension_settings.connectionManager.selectedProfile = null;
                clearLiveAdvanced(extension_settings.connectionManager);
                lastStableSelectedId = null;
                saveSettingsDebounced();
                if (syncSelect) {
                    renderConnectionProfiles(profiles);
                }
                await renderDetailsContent(detailsContent);
                if (switchSeq !== mainSwitchSeq) {
                    return null;
                }
                toggleProfileSpecificButtons({ forceSyncInputs: true });
                await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
                notifyWorkbench();
                return null;
            }

            const profile = extension_settings.connectionManager.profiles.find(p => p.id === nextId);

            if (!profile) {
                console.log(`Profile not found: ${nextId}`);
                if (switchSeq === mainSwitchSeq) {
                    const validRollbackId = rollbackId && extension_settings.connectionManager.profiles.some(p => p.id === rollbackId)
                        ? rollbackId
                        : null;
                    extension_settings.connectionManager.selectedProfile = validRollbackId;
                    lastStableSelectedId = validRollbackId;
                    renderConnectionProfiles(profiles);
                    await renderDetailsContent(detailsContent);
                    if (switchSeq === mainSwitchSeq) {
                        toggleProfileSpecificButtons({ forceSyncInputs: true });
                        notifyWorkbench();
                    }
                }
                if (throwOnError) {
                    throw new Error(`Profile not found: ${nextId}`);
                }
                return null;
            }

            const prevLiveAdvanced = extension_settings.connectionManager.liveAdvanced
                ? structuredClone(extension_settings.connectionManager.liveAdvanced)
                : undefined;
            extension_settings.connectionManager.selectedProfile = nextId;
            clearLiveAdvanced(extension_settings.connectionManager);
            if (syncSelect) {
                renderConnectionProfiles(profiles);
            }
            await renderDetailsContent(detailsContent);
            if (switchSeq !== mainSwitchSeq) {
                return null;
            }
            toggleProfileSpecificButtons({ forceSyncInputs: true });

            try {
                await applyConnectionProfile(profile, () => switchSeq === mainSwitchSeq, qualifyConnection);
            } catch (error) {
                if (switchSeq === mainSwitchSeq) {
                    const rollbackProfile = rollbackId
                        ? extension_settings.connectionManager.profiles.find(p => p.id === rollbackId) || null
                        : null;
                    const validRollbackId = rollbackProfile ? rollbackProfile.id : null;
                    extension_settings.connectionManager.selectedProfile = validRollbackId;
                    lastStableSelectedId = validRollbackId;
                    const shouldReapplyRollback = Boolean(
                        rollbackProfile
                        && rollbackProfile.id !== profile.id
                        && !Object.hasOwn(profile, 'custom-connection')
                        && !error?._customConnectionRestored,
                    );
                    if (shouldReapplyRollback) {
                        try {
                            await applyConnectionProfile(rollbackProfile, () => switchSeq === mainSwitchSeq, qualifyConnection);
                        } catch (rollbackError) {
                            console.error(`Failed to roll back to connection profile "${rollbackProfile.name}":`, rollbackError);
                        }
                    } else if (validRollbackId && prevLiveAdvanced?.profileId === validRollbackId) {
                        extension_settings.connectionManager.liveAdvanced = prevLiveAdvanced;
                    }
                    if (switchSeq === mainSwitchSeq) {
                        saveSettingsDebounced();
                        renderConnectionProfiles(profiles);
                        applyCacheBlockVisibility();
                        syncProfileEditorControls({ forceSyncInputs: true });
                        await renderDetailsContent(detailsContent);
                        if (switchSeq === mainSwitchSeq) {
                            toggleProfileSpecificButtons({ forceSyncInputs: true });
                            notifyWorkbench();
                        }
                    }
                }
                if (throwOnError) {
                    throw error;
                }
                if (switchSeq === mainSwitchSeq) {
                    console.error(`Failed to apply connection profile "${profile.name}":`, error);
                    toastr.error(error.message, t`Could not load connection profile`);
                }
                return null;
            }

            if (switchSeq !== mainSwitchSeq) {
                return null;
            }

            lastStableSelectedId = nextId;
            saveSettingsDebounced();
            applyCacheBlockVisibility();
            syncProfileEditorControls({ forceSyncInputs: true });
            await renderDetailsContent(detailsContent);
            if (switchSeq !== mainSwitchSeq) {
                return null;
            }
            await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
            notifyWorkbench();
            return profile;
        } finally {
            inFlightMainSwitches--;
        }
    }

    /**
     * Explicitly persist current live connection settings and staged Advanced
     * edits onto the currently selected Connection Profile.
     * @param {{ quietSuccessToast?: boolean }} [options]
     * @returns {Promise<boolean>}
     */
    async function saveSelectedProfile({ quietSuccessToast = false } = {}) {
        const profile = getSelectedProfile();
        if (!profile) {
            console.log('No profile selected');
            return false;
        }
        if (!commitPendingAdvancedInputs()) {
            return false;
        }

        const oldProfile = structuredClone(profile);
        const oldLiveAdvanced = extension_settings.connectionManager.liveAdvanced
            ? structuredClone(extension_settings.connectionManager.liveAdvanced)
            : undefined;

        try {
            await updateConnectionProfile(profile);
        } catch (error) {
            for (const key of Object.keys(profile)) {
                delete profile[key];
            }
            Object.assign(profile, oldProfile);
            if (oldLiveAdvanced !== undefined) {
                extension_settings.connectionManager.liveAdvanced = oldLiveAdvanced;
            } else {
                clearLiveAdvanced(extension_settings.connectionManager);
            }
            console.error('Failed to snapshot connection profile settings', error);
            toastr.error(error?.message || t`Could not save connection profile`);
            syncProfileEditorControls();
            return false;
        }

        clearLiveAdvanced(extension_settings.connectionManager);

        let saved;
        try {
            saved = await saveSettings();
        } catch {
            saved = { ok: false };
        }
        if (!saved?.ok) {
            for (const key of Object.keys(profile)) {
                delete profile[key];
            }
            Object.assign(profile, oldProfile);
            if (oldLiveAdvanced !== undefined) {
                extension_settings.connectionManager.liveAdvanced = oldLiveAdvanced;
            }
            await renderDetailsContent(detailsContent);
            toggleProfileSpecificButtons();
            return false;
        }

        await renderDetailsContent(detailsContent);
        toggleProfileSpecificButtons({ forceSyncInputs: true });
        await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
        notifyWorkbench();
        if (!quietSuccessToast) {
            toastr.success(t`Connection profile updated`, '', { timeOut: 1500 });
        }
        return true;
    }

    $(profiles).on('change', async function (event) {
        const nextId = String(profiles.value || '').trim();
        const isUserInitiated = Boolean(event?.originalEvent);
        const currentProfile = getSelectedProfile();

        if (isUserInitiated && currentProfile && nextId !== currentProfile.id && hasUnsavedSelectedProfileChanges()) {
            profiles.value = currentProfile.id;
            syncLukerSelect(profiles);

            const popupResult = await callGenericPopup(
                `${t`You have unsaved changes in the current connection profile.`}\n${String(currentProfile.name || '')}`,
                POPUP_TYPE.CONFIRM,
                '',
                {
                    okButton: t`Save and switch profile`,
                    cancelButton: t`Discard and switch profile`,
                    customButtons: [{ text: t`Cancel`, result: POPUP_RESULT.CANCELLED, appendAtEnd: true }],
                },
            );

            if (popupResult === POPUP_RESULT.CANCELLED || popupResult === null) {
                return;
            }

            if (popupResult === POPUP_RESULT.AFFIRMATIVE) {
                const savedOk = await saveSelectedProfile({ quietSuccessToast: true });
                if (!savedOk) {
                    return;
                }
            }

            await applySelectedMainProfile(nextId, { syncSelect: true });
            return;
        }

        await applySelectedMainProfile(nextId, { syncSelect: false });
    });

    const reloadButton = document.getElementById('reload_connection_profile');
    reloadButton.addEventListener('click', async () => {
        const selectedProfile = extension_settings.connectionManager.selectedProfile;
        const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
        if (!profile) {
            console.log('No profile selected');
            return;
        }
        try {
            await applySelectedMainProfile(profile.id, { syncSelect: true, throwOnError: true });
        } catch (error) {
            console.error('Failed to reload connection profile', error);
            toastr.error(error.message, t`Could not load connection profile`);
            return;
        }
        toastr.success(t`Connection profile reloaded`, '', { timeOut: 1500 });
    });

    const createButton = document.getElementById('create_connection_profile');
    createButton.addEventListener('click', async () => {
        if (!commitPendingAdvancedInputs()) {
            return;
        }
        const profile = await createConnectionProfile();
        if (!profile) {
            return;
        }
        const prevSelectedId = extension_settings.connectionManager.selectedProfile;
        const prevLiveAdvanced = extension_settings.connectionManager.liveAdvanced
            ? structuredClone(extension_settings.connectionManager.liveAdvanced)
            : undefined;
        extension_settings.connectionManager.profiles.push(profile);
        extension_settings.connectionManager.selectedProfile = profile.id;
        clearLiveAdvanced(extension_settings.connectionManager);
        let saved;
        try {
            saved = await saveSettings();
        } catch {
            saved = { ok: false };
        }
        if (!saved?.ok) {
            const idx = extension_settings.connectionManager.profiles.indexOf(profile);
            if (idx !== -1) {
                extension_settings.connectionManager.profiles.splice(idx, 1);
            }
            extension_settings.connectionManager.selectedProfile = prevSelectedId;
            if (prevLiveAdvanced !== undefined) {
                extension_settings.connectionManager.liveAdvanced = prevLiveAdvanced;
            }
            renderConnectionProfiles(profiles);
            await renderDetailsContent(detailsContent);
            toggleProfileSpecificButtons();
            return;
        }
        lastStableSelectedId = profile.id;
        renderConnectionProfiles(profiles);
        await renderDetailsContent(detailsContent);
        toggleProfileSpecificButtons({ forceSyncInputs: true });
        await eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
        notifyWorkbench();
    });

    updateButton.addEventListener('click', async () => {
        await saveSelectedProfile();
    });

    const deleteButton = document.getElementById('delete_connection_profile');
    deleteButton.addEventListener('click', async () => {
        const deleted = await deleteConnectionProfile();
        if (!deleted) {
            return;
        }
        renderConnectionProfiles(profiles);
        await renderDetailsContent(detailsContent);
        toggleProfileSpecificButtons();
        await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, NONE);
    });

    const editButton = document.getElementById('edit_connection_profile');
    editButton.addEventListener('click', async () => {
        const selectedProfile = extension_settings.connectionManager.selectedProfile;
        const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
        if (!profile) {
            console.log('No profile selected');
            return;
        }

        const template = $(await renderExtensionTemplateAsync(MODULE_NAME, 'edit', { name: profile.name }));
        let newName = await callGenericPopup(template, POPUP_TYPE.INPUT, profile.name);

        // If it's cancelled, it will be false
        if (!newName) {
            return;
        }
        newName = DOMPurify.sanitize(String(newName)).trim();
        if (!newName) {
            toastr.error(t`Name cannot be empty.`);
            return;
        }

        if (profile.name === newName) {
            return;
        }

        if (extension_settings.connectionManager.profiles.some(p => p.name === newName) || newName === NONE) {
            toastr.error(t`A profile with the same name already exists.`);
            return;
        }

        const oldProfile = structuredClone(profile);
        const previousName = profile.name;
        const previousAuxiliary = extension_settings.connectionManager.auxiliaryProfile;
        const previousNameTrimmed = String(previousName || '').trim();
        const updatedAuxiliary = Boolean(previousNameTrimmed)
            && String(previousAuxiliary || '').trim() === previousNameTrimmed;
        if (updatedAuxiliary) {
            extension_settings.connectionManager.auxiliaryProfile = newName;
        }
        profile.name = newName;
        const saved = await saveSettings();
        if (!saved?.ok) {
            profile.name = previousName;
            if (updatedAuxiliary) {
                extension_settings.connectionManager.auxiliaryProfile = previousAuxiliary;
            }
            renderConnectionProfiles(profiles);
            await renderDetailsContent(detailsContent);
            toggleProfileSpecificButtons();
            return;
        }
        toastr.success(t`Connection profile renamed.`);
        await eventSource.emit(event_types.CONNECTION_PROFILE_UPDATED, oldProfile, profile);
        if (updatedAuxiliary) {
            await eventSource.emit(event_types.SETTINGS_UPDATED);
        }
        renderConnectionProfiles(profiles);
        await renderDetailsContent(detailsContent);
        toggleProfileSpecificButtons();
    });

    viewDetails.addEventListener('click', async () => {
        viewDetails.classList.toggle('active');
        detailsContent.classList.toggle('hidden');
        await renderDetailsContent(detailsContent);
    });

    // ---- Mode tabs (Chat / Embedding / Rerank / Auxiliary) ----
    const tabButtons = Array.from(document.querySelectorAll('#rm_api_block .connection_profile_mode_tab'));
    const tabPanels = Array.from(document.querySelectorAll('#rm_api_block .connection_profile_tab_panel'));
    const rmApiBlock = document.getElementById('rm_api_block');
    function setActiveMode(mode) {
        tabButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.mode === mode));
        tabPanels.forEach(panel => {
            const matches = panel.dataset.mode === mode;
            if (matches) panel.removeAttribute('hidden');
            else panel.setAttribute('hidden', '');
        });
        // Non-chat tabs (Embed / Rerank / Auxiliary) aren't the active chat connection —
        // hide chat API siblings inside #rm_api_block so users don't conflate them.
        rmApiBlock?.classList.toggle('hide-chat-api', mode !== 'chat');
        if (mode === 'auxiliary') {
            auxiliaryTabRefresh.flushIfDirty();
        } else if (mode === 'embed') {
            embedTabRefresh.flushIfDirty();
        } else if (mode === 'rerank') {
            rerankTabRefresh.flushIfDirty();
        } else if (mode === 'chat') {
            cacheBlockRefresh.flushIfDirty();
            profileEditorRefresh.flushIfDirty();
            unsavedIndicatorRefresh.flushIfDirty();
        }
        refreshUnsavedIndicator();
    }
    tabButtons.forEach(btn => {
        btn.addEventListener('click', () => setActiveMode(btn.dataset.mode));
    });

    // ---- Background auxiliary tab pickers ----
    /** @type {HTMLSelectElement|null} */
    // @ts-ignore
    const auxiliaryProfileSelect = document.getElementById('connection_auxiliary_profile');
    /** @type {HTMLSelectElement|null} */
    // @ts-ignore
    const auxiliaryPresetSelect = document.getElementById('connection_auxiliary_preset');

    function renderAuxiliaryProfileSelect() {
        if (!(auxiliaryProfileSelect instanceof HTMLSelectElement)) {
            return;
        }
        const currentValue = String(extension_settings.connectionManager.auxiliaryProfile || '').trim();
        auxiliaryProfileSelect.innerHTML = '';

        const followOption = document.createElement('option');
        followOption.value = '';
        followOption.textContent = t`Follow current main chat model`;
        auxiliaryProfileSelect.appendChild(followOption);

        const chatProfiles = getChatCompletionConnectionProfiles();

        let matched = !currentValue;
        for (const profile of chatProfiles) {
            const name = String(profile?.name || '').trim();
            if (!name) continue;
            const model = String(profile?.model || '').trim();
            const option = document.createElement('option');
            option.value = name;
            option.textContent = model ? `${name} (${model})` : name;
            auxiliaryProfileSelect.appendChild(option);
            if (name === currentValue) {
                matched = true;
            }
        }

        if (currentValue && !matched) {
            const missingOption = document.createElement('option');
            missingOption.value = currentValue;
            missingOption.textContent = `${currentValue} ${t`(missing)`}`;
            auxiliaryProfileSelect.appendChild(missingOption);
        }

        auxiliaryProfileSelect.value = currentValue;
        syncLukerSelect(auxiliaryProfileSelect, currentValue);
    }

    function syncAuxiliaryPresetSelect() {
        if (!(auxiliaryPresetSelect instanceof HTMLSelectElement)) {
            return;
        }
        const currentPreset = String(extension_settings.connectionManager.auxiliaryPreset || '').trim();
        syncGroupedPresetSelect(auxiliaryPresetSelect, currentPreset);
    }

    function refreshAuxiliaryTabUi() {
        renderAuxiliaryProfileSelect();
        syncAuxiliaryPresetSelect();
    }

    if (auxiliaryProfileSelect instanceof HTMLSelectElement) {
        renderAuxiliaryProfileSelect();
        enhanceLukerSelect(auxiliaryProfileSelect, {
            searchable: true,
            follow: true,
            searchPlaceholder: t`Search...`,
            translate,
        });
        auxiliaryProfileSelect.addEventListener('change', () => {
            extension_settings.connectionManager.auxiliaryProfile = String(auxiliaryProfileSelect.value || '').trim();
            saveSettingsDebounced();
            syncLukerSelect(auxiliaryProfileSelect);
            notifyWorkbench();
        });
    }

    if (auxiliaryPresetSelect instanceof HTMLSelectElement) {
        enhanceGroupedPresetSelect(auxiliaryPresetSelect, {
            searchable: true,
            follow: true,
            syncBackingOptions: true,
            resolveModel: (val) => buildPluginGroupedPresetModel(getContext(), null, {
                selectedName: val,
                mode: 'inherit',
                defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
                inheritLabel: t`Official built-in default (Tools: plugin-only · Director: agent-director)`,
                includeBuiltinOverrides: [BUILTIN_PRESET_IDS.pluginOnly, BUILTIN_PRESET_IDS.agentDirector],
                translate: (k) => translate(k),
            }),
            translate: (k) => translate(k),
        });
        syncAuxiliaryPresetSelect();
        auxiliaryPresetSelect.addEventListener('change', () => {
            const nextPreset = String(auxiliaryPresetSelect.value || '').trim();
            extension_settings.connectionManager.auxiliaryPreset = nextPreset;
            saveSettingsDebounced();
            syncGroupedPresetSelect(auxiliaryPresetSelect, nextPreset);
            notifyWorkbench();
        });
    }

    // ---- Embedding & Rerank tab pickers ----
    // Selection inside these tabs is purely "which profile to edit" — it is
    // never a globally active connection. Consumer plugins (vectors, memory-graph)
    // pick their own profile via their own dropdown. Editing happens inline below
    // the picker; saves persist on field blur.
    /** @type {HTMLSelectElement} */
    // @ts-ignore
    const embedSelect = document.getElementById('connection_profiles_embed');
    /** @type {HTMLSelectElement} */
    // @ts-ignore
    const rerankSelect = document.getElementById('connection_profiles_rerank');
    const embedEditor = document.getElementById('connection_profile_embed_editor');
    const rerankEditor = document.getElementById('connection_profile_rerank_editor');
    let editingEmbedId = '';
    let editingRerankId = '';

    function updateEmbedActions() {
        document.getElementById('delete_embedding_profile')?.classList.toggle('disabled', !editingEmbedId);
    }
    function updateRerankActions() {
        document.getElementById('delete_rerank_profile')?.classList.toggle('disabled', !editingRerankId);
    }
    function mountEmbedEditor() {
        mountInlineProfileEditor(embedEditor, 'embed', editingEmbedId, {
            onChange: () => {
                if (embedSelect) renderProfileSelect(embedSelect, 'embed', editingEmbedId);
            },
        });
    }
    function mountRerankEditor() {
        mountInlineProfileEditor(rerankEditor, 'rerank', editingRerankId, {
            onChange: () => {
                if (rerankSelect) renderProfileSelect(rerankSelect, 'rerank', editingRerankId);
            },
        });
    }
    function refreshEmbedSelect() {
        if (!embedSelect) return;
        renderProfileSelect(embedSelect, 'embed', editingEmbedId);
        editingEmbedId = String(embedSelect.value || '');
        mountEmbedEditor();
        updateEmbedActions();
    }
    function refreshRerankSelect() {
        if (!rerankSelect) return;
        renderProfileSelect(rerankSelect, 'rerank', editingRerankId);
        editingRerankId = String(rerankSelect.value || '');
        mountRerankEditor();
        updateRerankActions();
    }

    embedSelect?.addEventListener('change', () => {
        editingEmbedId = String(embedSelect.value || '');
        mountEmbedEditor();
        updateEmbedActions();
    });
    rerankSelect?.addEventListener('change', () => {
        editingRerankId = String(rerankSelect.value || '');
        mountRerankEditor();
        updateRerankActions();
    });

    document.getElementById('create_embedding_profile')?.addEventListener('click', () => {
        const profile = createEmbeddingProfileStub();
        editingEmbedId = profile.id;
        refreshEmbedSelect();
    });
    document.getElementById('delete_embedding_profile')?.addEventListener('click', async () => {
        if (!editingEmbedId) return;
        const ok = await deleteEmbeddingProfile(editingEmbedId);
        if (ok) {
            editingEmbedId = '';
            refreshEmbedSelect();
        }
    });

    document.getElementById('create_rerank_profile')?.addEventListener('click', () => {
        const profile = createRerankProfileStub();
        editingRerankId = profile.id;
        refreshRerankSelect();
    });
    document.getElementById('delete_rerank_profile')?.addEventListener('click', async () => {
        if (!editingRerankId) return;
        const ok = await deleteRerankProfile(editingRerankId);
        if (ok) {
            editingRerankId = '';
            refreshRerankSelect();
        }
    });

    // External mutations (chat tab CRUD, slash commands, migrations): refresh
    // dropdowns to pick up new/deleted/renamed profiles. Don't remount the
    // inline editor — the user may be mid-edit, and the inline editor itself
    // emits CONNECTION_PROFILE_UPDATED on every field change.
    [event_types.CONNECTION_PROFILE_CREATED, event_types.CONNECTION_PROFILE_UPDATED, event_types.CONNECTION_PROFILE_DELETED].forEach(evt => {
        eventSource.on(evt, () => {
            embedTabRefresh.schedule();
            rerankTabRefresh.schedule();
            scheduleAuxiliaryRefresh(AUX_REFRESH_PROFILE);
            notifyWorkbench();
        });
    });

    subscribeBindingLifecycle(eventSource, event_types, {
        onPresetRenamed: ({ oldName, newName }) => {
            const cm = extension_settings.connectionManager;
            const changed = syncNamedBinding(cm, 'auxiliaryPreset', oldName, newName);
            scheduleAuxiliaryRefresh(AUX_REFRESH_PRESET);
            if (!changed) return;
            saveSettingsDebounced();
            notifyWorkbench();
            void eventSource.emit(event_types.SETTINGS_UPDATED);
        },
        // Intentionally preserve deleted auxiliaryPreset / auxiliaryProfile names so
        // the UI displays "(missing)" and consumers fail fast instead of silently
        // falling back to the main chat model or built-in default preset.
    });

    if (embedSelect) enhanceLukerSelect(embedSelect);
    if (rerankSelect) enhanceLukerSelect(rerankSelect);
    refreshEmbedSelect();
    refreshRerankSelect();

    // ---- 面向工作台与扩展的只读状态查询与顶栏抽屉唤起公开 API ----
    function getState() {
        const cm = extension_settings.connectionManager || DEFAULT_SETTINGS;
        const sortByName = (a, b) => String(a?.name || '').localeCompare(String(b?.name || ''));
        return {
            selectedProfileId: String(cm.selectedProfile || ''),
            auxiliaryProfile: String(cm.auxiliaryProfile || '').trim(),
            auxiliaryPreset: String(cm.auxiliaryPreset || '').trim(),
            profiles: getChatCompletionConnectionProfiles()
                .map((profile) => {
                    // Show a legacy device-only selection without rewriting the
                    // original profile until the user explicitly saves it.
                    if (profile.api === 'openai_responses' && !Object.hasOwn(profile, 'responses-auth')) {
                        const legacy = readProfilePlan(chatGPTPreferenceKey(getCurrentUserHandle(), profile.id), profile);
                        if (legacy) profile = { ...profile, 'responses-auth': 'chatgpt', model: legacy.model || profile.model };
                    }
                    return serializePublicProfile(profile, cm, { resolvedMode: resolveProfileMode(profile), proxyPresets: proxies });
                }),
            embedProfiles: listEmbeddingProfiles()
                .filter((p) => String(p?.name || '').trim())
                .sort(sortByName)
                .map((profile) => serializePublicProfile(profile, cm, { resolvedMode: 'embed' })),
            rerankProfiles: listRerankProfiles()
                .filter((p) => String(p?.name || '').trim())
                .sort(sortByName)
                .map((profile) => serializePublicProfile(profile, cm, { resolvedMode: 'rerank' })),
        };
    }

    /**
     * 展开顶栏插头抽屉（#rm_api_block）并切到指定页签（默认 Chat 页签），供高级配置直达。
     * 对于 embed / rerank 页签，如提供 profileId 则自动定位到对应配置以便直接编辑。
     * @param {'chat' | 'embed' | 'rerank' | 'auxiliary'} [mode='chat']
     * @param {string} [profileId='']
     */
    function openPlugDrawer(mode = 'chat', profileId = '') {
        const panel = rmApiBlock || document.getElementById('rm_api_block');
        const iconEl = document.getElementById('API-status-top');
        const toggleEl = iconEl?.closest?.('.drawer-toggle') || iconEl;
        if (!panel && !toggleEl) {
            return false;
        }
        if (panel && !panel.classList.contains('openDrawer')) {
            if (iconEl) {
                iconEl.click();
            } else if (toggleEl) {
                toggleEl.click();
            }
        }
        const targetTab = mode === EMBEDDING_MODE_NAME || mode === RERANK_MODE_NAME || mode === 'auxiliary' ? mode : 'chat';
        setActiveMode(targetTab);
        const targetId = String(profileId || '').trim();
        if (targetId && targetTab === EMBEDDING_MODE_NAME) {
            if (listEmbeddingProfiles().some((p) => p && p.id === targetId)) {
                editingEmbedId = targetId;
                refreshEmbedSelect();
            }
        } else if (targetId && targetTab === RERANK_MODE_NAME) {
            if (listRerankProfiles().some((p) => p && p.id === targetId)) {
                editingRerankId = targetId;
                refreshRerankSelect();
            }
        } else if (targetTab === 'chat' && targetId) {
            const profilesEl = document.getElementById('connection_profiles');
            if (profilesEl && getChatCompletionConnectionProfiles().some((p) => p && p.id === targetId)) {
                const focusTarget = profilesEl.closest?.('.connection_profile_picker')?.querySelector?.('.luker-select-trigger')
                    || profilesEl;
                profilesEl.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
                focusTarget.focus?.({ preventScroll: true });
            }
        }
        return true;
    }

    const workbenchApi = createConnectionManagerWorkbenchApi({
        getSettings: () => extension_settings.connectionManager,
        saveSettings,
        writeSecret,
        SECRET_KEYS,
        applySelectedMainProfile,
        deleteConnectionProfile,
        deleteEmbeddingProfile,
        deleteRerankProfile,
        listEmbeddingModels: (options) => EmbeddingService.listModels(options),
        eventSource,
        event_types,
        uuidv4,
        fetch: (...args) => globalThis.fetch(...args),
        getRequestHeaders,
        refreshProfiles: async () => {
            renderConnectionProfiles(profiles);
            renderAuxiliaryProfileSelect();
            await renderDetailsContent(detailsContent);
            toggleProfileSpecificButtons();
        },
        refreshEmbedSelect,
        refreshRerankSelect,
        onAuxiliaryConfigChanged: refreshAuxiliaryTabUi,
        notifyWorkbench,
        getProxyPresets: () => proxies,
    });

    getContext()?.registerExtensionApi?.(MODULE_NAME, {
        getState,
        openPlugDrawer,
        hasUnsavedChanges: () => hasUnsavedSelectedProfileChanges(),
        ...workbenchApi,
    });

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile',
        helpString: 'Switch to a connection profile or return the name of the current profile in no argument is provided. Use <code>&lt;None&gt;</code> to switch to no profile.',
        returns: 'name of the profile',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Name of the connection profile',
                enumProvider: profilesProvider,
                isRequired: false,
            }),
        ],
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'await',
                description: 'Wait for the connection profile to be applied before returning.',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'true',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'timeout',
                description: 'Maximum time to wait for the API connection to be established, in milliseconds. Set to 0 to disable. Only applies when await=true.',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
                defaultValue: '2000',
            }),
        ],
        callback: async (args, value) => {
            if (!value || typeof value !== 'string') {
                const selectedProfile = extension_settings.connectionManager.selectedProfile;
                const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
                if (!profile) {
                    return NONE;
                }
                return profile.name;
            }

            const shouldAwait = !isFalseBoolean(String(args?.await));

            if (value === NONE) {
                const clearPromise = applySelectedMainProfile('', { syncSelect: true });
                if (shouldAwait) {
                    await clearPromise;
                }
                return NONE;
            }

            const profile = findProfileByName(value);

            if (!profile) {
                return '';
            }

            const applyPromise = applySelectedMainProfile(profile.id, { syncSelect: true });
            if (!shouldAwait) {
                return profile.name;
            }

            const applied = await applyPromise;
            if (!applied) {
                return '';
            }

            // We should also await the connection to be established
            const parsedTimeout = parseInt(args?.timeout?.toString());
            const timeout = !isNaN(parsedTimeout) ? Math.max(0, parsedTimeout) : 2000;
            if (timeout > 0) {
                await waitUntilCondition(() => online_status !== 'no_connection', timeout, 100, { rejectOnTimeout: false });
            }

            return applied.name;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-list',
        helpString: 'List all connection profile names.',
        returns: 'list of profile names',
        callback: () => JSON.stringify(extension_settings.connectionManager.profiles.map(p => p.name)),
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-create',
        returns: 'name of the new profile',
        helpString: 'Create a new connection profile using the current settings.',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'name of the new connection profile',
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        callback: async (_args, name) => {
            if (!name || typeof name !== 'string') {
                toastr.warning(t`Please provide a name for the new connection profile.`);
                return '';
            }
            if (!commitPendingAdvancedInputs()) {
                return '';
            }
            const profile = await createConnectionProfile(name);
            if (!profile) {
                return '';
            }
            const prevSelectedId = extension_settings.connectionManager.selectedProfile;
            const prevLiveAdvanced = extension_settings.connectionManager.liveAdvanced
                ? structuredClone(extension_settings.connectionManager.liveAdvanced)
                : undefined;
            extension_settings.connectionManager.profiles.push(profile);
            extension_settings.connectionManager.selectedProfile = profile.id;
            clearLiveAdvanced(extension_settings.connectionManager);
            let saved;
            try {
                saved = await saveSettings();
            } catch {
                saved = { ok: false };
            }
            if (!saved?.ok) {
                const idx = extension_settings.connectionManager.profiles.indexOf(profile);
                if (idx !== -1) {
                    extension_settings.connectionManager.profiles.splice(idx, 1);
                }
                extension_settings.connectionManager.selectedProfile = prevSelectedId;
                if (prevLiveAdvanced !== undefined) {
                    extension_settings.connectionManager.liveAdvanced = prevLiveAdvanced;
                }
                renderConnectionProfiles(profiles);
                await renderDetailsContent(detailsContent);
                toggleProfileSpecificButtons();
                return '';
            }
            lastStableSelectedId = profile.id;
            renderConnectionProfiles(profiles);
            await renderDetailsContent(detailsContent);
            toggleProfileSpecificButtons({ forceSyncInputs: true });
            await eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);
            await eventSource.emit(event_types.CONNECTION_PROFILE_LOADED, profile.name);
            return profile.name;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-update',
        helpString: 'Update the selected connection profile.',
        callback: async () => {
            const profile = getSelectedProfile();
            if (!profile) {
                toastr.warning(t`No profile selected.`);
                return '';
            }
            const savedOk = await saveSelectedProfile({ quietSuccessToast: true });
            return savedOk ? profile.name : '';
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-get',
        helpString: 'Get the details of the connection profile. Returns the selected profile if no argument is provided.',
        returns: 'object of the selected profile',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Name of the connection profile',
                enumProvider: profilesProvider,
                isRequired: false,
            }),
        ],
        callback: async (_args, value) => {
            if (!value || typeof value !== 'string') {
                const selectedProfile = extension_settings.connectionManager.selectedProfile;
                const profile = extension_settings.connectionManager.profiles.find(p => p.id === selectedProfile);
                if (!profile) {
                    return '';
                }
                return JSON.stringify(profile);
            }

            const profile = findProfileByName(value);
            if (!profile) {
                return '';
            }
            return JSON.stringify(profile);
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'profile-genstream',
        callback: generateStreamCallback,
        returns: t`generated text`,
        namedArgumentList: [
            new SlashCommandNamedArgument(
                'lock', t`lock user input during generation`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'off', commonEnumProviders.boolean('onOff')(),
            ),
            SlashCommandNamedArgument.fromProps({
                name: 'profile',
                description: t`connection profile ID to use for generation`,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: commonEnumProviders.connectionProfiles(),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'reasoning',
                description: t`include formatted reasoning in the output`,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumProvider: commonEnumProviders.boolean('trueFalse'),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'system',
                description: t`system prompt at the start`,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'length',
                description: t`API response length in tokens`,
                typeList: [ARGUMENT_TYPE.NUMBER],
                defaultValue: '2048',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'generating',
                description: t`label/title for the generation display`,
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: 'Generating...',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'completed',
                description: t`updated label/title for when generation completes`,
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: 'Generated',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'delay',
                description: t`auto-hide delay in ms after generation completes. Use "infinite" or negative to keep until manually closed`,
                typeList: [ARGUMENT_TYPE.NUMBER],
                defaultValue: '3000',
                enumList: [
                    new SlashCommandEnumValue('infinite', 'Keep the streaming display open until manually closed', 'command', '♾️'),
                    new SlashCommandEnumValue('any delay in seconds', null, 'number', '⌚', () => true, input => input),
                ],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'stop',
                description: t`show a stop button on the streaming display that aborts generation when clicked`,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'true',
                enumProvider: commonEnumProviders.boolean('trueFalse'),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'onStop',
                description: t`closure to execute when the stop button is clicked (in addition to aborting the request)`,
                typeList: [ARGUMENT_TYPE.CLOSURE],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'onComplete',
                description: t`closure to execute after generation completes successfully`,
                typeList: [ARGUMENT_TYPE.CLOSURE],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'prompt',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
            }),
        ],
        helpString: `
            <div>
                ${t`Generates text using Connection Manager with streaming display. Shows live generation progress including reasoning (thinking) and content.`}
            </div>
            <div>
                ${t`Requires Connection Manager extension. Uses the currently selected profile or the specified profile= argument.`}
            </div>
            <div>
                ${t`Use reasoning=true to include formatted reasoning in the output (using the defined reasoning template). This can be parsed later with /reasoning-parse.`}
            </div>
            <div>
                ${t`Use delay to control auto-hide behavior: number (ms), "infinite", or negative to keep the display open until manually closed. The display shows a green LED when complete.`}
            </div>
            <div>
                ${t`A stop button is shown by default (stop=true). Click it to abort generation and return whatever was streamed so far. Use stop=false to hide the stop button.`}
            </div>
            <div>
                ${t`Use onStop and onComplete closures for custom behavior when generation is stopped or completes.`}
            </div>
            <div>
                ${t`Example: <pre><code>/profile-genstream profile=my-profile-id reasoning=true Summarize the following text</code></pre>`}
            </div>
            <div>
                ${t`Example with infinite display: <pre><code>/profile-genstream delay=infinite Tell me a story</code></pre>`}
            </div>
            <div>
                ${t`Example with custom stop handler: <pre><code>/profile-genstream onStop={: /echo "Generation stopped!" :} Tell me a story</code></pre>`}
            </div>
        `,
    }));
}
