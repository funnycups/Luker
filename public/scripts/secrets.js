import { DOMPurify, moment, sha256 } from '../lib.js';
import { event_types, eventSource, getRequestHeaders, isRunningInLukerAndroidApp, isRunningInLukerHarmonyApp } from '../script.js';
import { CUSTOM_CREDENTIAL_KEYS } from './custom-connection.js';
import { t, translate } from './i18n.js';
import { destroyLukerSelect, enhanceLukerSelect } from './lens-shared/select.js';
import { chat_completion_sources, oai_settings, bindCustomCredential } from './openai.js';
import { callGenericPopup, Popup, POPUP_RESULT, POPUP_TYPE } from './popup.js';
import { SlashCommand } from './slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from './slash-commands/SlashCommandArgument.js';
import { enumIcons } from './slash-commands/SlashCommandCommonEnumsProvider.js';
import { enumTypes, SlashCommandEnumValue } from './slash-commands/SlashCommandEnumValue.js';
import { SlashCommandExecutor } from './slash-commands/SlashCommandExecutor.js';
import { SlashCommandParser } from './slash-commands/SlashCommandParser.js';
import { SlashCommandScope } from './slash-commands/SlashCommandScope.js';
import { renderTemplateAsync } from './templates.js';
import { textgen_types } from './textgen-settings.js';
import { getCurrentUserHandle } from './user.js';
import { copyText, escapeHtml, isTrueBoolean, uuidv4 } from './utils.js';
import { accountStorage } from './util/AccountStorage.js';
import {
    HOST_SECRET_PREFIX,
    SECRET_KEYS,
    buildSecretManagerViewModel,
    buildSecretSummaryEntries,
    collectSecretProfileUsages,
    executeSecretDeleteCommand,
    executeSecretWriteCommand,
    findSecretLabelById,
    formatSecretValueForLabel,
    getActiveSecretLabelFromState,
    getHostSecretKey,
    isHostSecretKey,
    isValidSecretKey,
    shouldReconnectMainApiAfterSecretDeletion,
} from './lib/secrets-core.js';

export {
    HOST_SECRET_PREFIX,
    SECRET_KEYS,
    formatSecretValueForLabel,
    getHostSecretKey,
};

const FRIENDLY_NAMES = {
    [SECRET_KEYS.HORDE]: 'AI Horde',
    [SECRET_KEYS.MANCER]: 'Mancer',
    [SECRET_KEYS.OPENAI]: 'OpenAI',
    [SECRET_KEYS.NOVEL]: 'NovelAI',
    [SECRET_KEYS.CLAUDE]: 'Claude',
    [SECRET_KEYS.OPENROUTER]: 'OpenRouter',
    [SECRET_KEYS.AI21]: 'AI21',
    [SECRET_KEYS.MAKERSUITE]: 'Google AI Studio',
    [SECRET_KEYS.VERTEXAI]: 'Google Vertex AI (Express Mode)',
    [SECRET_KEYS.VLLM]: 'vLLM',
    [SECRET_KEYS.APHRODITE]: 'Aphrodite',
    [SECRET_KEYS.TABBY]: 'TabbyAPI',
    [SECRET_KEYS.MISTRALAI]: 'MistralAI',
    [SECRET_KEYS.CUSTOM]: 'Custom (OpenAI-compatible)',
    [SECRET_KEYS.TOGETHERAI]: 'TogetherAI',
    [SECRET_KEYS.OOBA]: 'Text Generation WebUI',
    [SECRET_KEYS.INFERMATICAI]: 'InfermaticAI',
    [SECRET_KEYS.DREAMGEN]: 'DreamGen',
    [SECRET_KEYS.NOMICAI]: 'NomicAI',
    [SECRET_KEYS.KOBOLDCPP]: 'KoboldCpp',
    [SECRET_KEYS.LLAMACPP]: 'llama.cpp',
    [SECRET_KEYS.COHERE]: 'Cohere',
    [SECRET_KEYS.JINA]: 'Jina AI',
    [SECRET_KEYS.PERPLEXITY]: 'Perplexity',
    [SECRET_KEYS.GROQ]: 'Groq',
    [SECRET_KEYS.FEATHERLESS]: 'Featherless',
    [SECRET_KEYS.HUGGINGFACE]: 'HuggingFace',
    [SECRET_KEYS.CHUTES]: 'Chutes',
    [SECRET_KEYS.ELECTRONHUB]: 'Electron Hub',
    [SECRET_KEYS.NANOGPT]: 'NanoGPT',
    [SECRET_KEYS.GENERIC]: 'Generic (OpenAI-compatible)',
    [SECRET_KEYS.DEEPSEEK]: 'DeepSeek',
    [SECRET_KEYS.DEEPSEEK_SEARCH]: 'DeepSeek Search',
    [SECRET_KEYS.XAI]: 'xAI (Grok)',
    [SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT]: 'Google Vertex AI (Service Account)',
    [SECRET_KEYS.STABILITY]: 'Stability AI',
    [SECRET_KEYS.CUSTOM_OPENAI_TTS]: 'Custom OpenAI TTS',
    [SECRET_KEYS.CUSTOM_OPENAI_SD]: 'Custom OpenAI-compatible Image Generation',
    [SECRET_KEYS.TAVILY]: 'Tavily',
    [SECRET_KEYS.BFL]: 'Black Forest Labs',
    [SECRET_KEYS.COMFY_RUNPOD]: 'ComfyUI RunPod',
    [SECRET_KEYS.SERPAPI]: 'SerpApi',
    [SECRET_KEYS.SERPER]: 'Serper',
    [SECRET_KEYS.BRAVE_SEARCH]: 'Brave Search',
    [SECRET_KEYS.EXA]: 'Exa',
    [SECRET_KEYS.FALAI]: 'FAL.AI',
    [SECRET_KEYS.AZURE_TTS]: 'Azure TTS',
    [SECRET_KEYS.AIMLAPI]: 'AI/ML API',
    [SECRET_KEYS.FIREWORKS]: 'Fireworks AI',
    [SECRET_KEYS.DEEPL]: 'DeepL',
    [SECRET_KEYS.LIBRE]: 'LibreTranslate',
    [SECRET_KEYS.LIBRE_URL]: 'LibreTranslate Endpoint (e.g. http://127.0.0.1:5000/translate)',
    [SECRET_KEYS.LINGVA_URL]: 'Lingva Endpoint (e.g. https://lingva.ml/api/v1)',
    [SECRET_KEYS.ONERING_URL]: 'OneRingTranslator Endpoint (e.g. http://127.0.0.1:4990/translate)',
    [SECRET_KEYS.DEEPLX_URL]: 'DeepLX Endpoint (e.g. http://127.0.0.1:1188/translate)',
    [SECRET_KEYS.MINIMAX]: 'MiniMax',
    [SECRET_KEYS.MINIMAX_GROUP_ID]: 'MiniMax Group ID',
    [SECRET_KEYS.MOONSHOT]: 'Moonshot AI',
    [SECRET_KEYS.AZURE_OPENAI]: 'Azure OpenAI',
    [SECRET_KEYS.ZAI]: 'Z.AI',
    [SECRET_KEYS.ZAI_SEARCH]: 'Z.AI Search',
    [SECRET_KEYS.SILICONFLOW]: 'SiliconFlow',
    [SECRET_KEYS.ELEVENLABS]: 'ElevenLabs TTS',
    [SECRET_KEYS.FISH_AUDIO]: 'Fish Audio',
    [SECRET_KEYS.POLLINATIONS]: 'Pollinations',
    [SECRET_KEYS.VOLCENGINE_APP_ID]: 'Volcengine App ID',
    [SECRET_KEYS.VOLCENGINE_ACCESS_KEY]: 'Volcengine Access Key',
    [SECRET_KEYS.WORKERS_AI]: 'Cloudflare Workers AI',
    [SECRET_KEYS.OPENAI_RESPONSES]: 'OpenAI Responses',
};

const INPUT_MAP = {
    [SECRET_KEYS.HORDE]: '#horde_api_key',
    [SECRET_KEYS.MANCER]: '#api_key_mancer',
    [SECRET_KEYS.OPENAI]: '#api_key_openai',
    [SECRET_KEYS.NOVEL]: '#api_key_novel',
    [SECRET_KEYS.CLAUDE]: '#api_key_claude',
    [SECRET_KEYS.OPENROUTER]: '.api_key_openrouter',
    [SECRET_KEYS.AI21]: '#api_key_ai21',
    [SECRET_KEYS.MAKERSUITE]: '#api_key_makersuite',
    [SECRET_KEYS.VERTEXAI]: '#api_key_vertexai',
    [SECRET_KEYS.VLLM]: '#api_key_vllm',
    [SECRET_KEYS.APHRODITE]: '#api_key_aphrodite',
    [SECRET_KEYS.TABBY]: '#api_key_tabby',
    [SECRET_KEYS.MISTRALAI]: '#api_key_mistralai',
    [SECRET_KEYS.CUSTOM]: '#api_key_custom',
    [SECRET_KEYS.TOGETHERAI]: '#api_key_togetherai',
    [SECRET_KEYS.OOBA]: '#api_key_ooba',
    [SECRET_KEYS.INFERMATICAI]: '#api_key_infermaticai',
    [SECRET_KEYS.DREAMGEN]: '#api_key_dreamgen',
    [SECRET_KEYS.KOBOLDCPP]: '#api_key_koboldcpp',
    [SECRET_KEYS.LLAMACPP]: '#api_key_llamacpp',
    [SECRET_KEYS.COHERE]: '#api_key_cohere',
    [SECRET_KEYS.PERPLEXITY]: '#api_key_perplexity',
    [SECRET_KEYS.GROQ]: '#api_key_groq',
    [SECRET_KEYS.FEATHERLESS]: '#api_key_featherless',
    [SECRET_KEYS.HUGGINGFACE]: '#api_key_huggingface',
    [SECRET_KEYS.CHUTES]: '#api_key_chutes',
    [SECRET_KEYS.ELECTRONHUB]: '#api_key_electronhub',
    [SECRET_KEYS.NANOGPT]: '#api_key_nanogpt',
    [SECRET_KEYS.GENERIC]: '#api_key_generic',
    [SECRET_KEYS.DEEPSEEK]: '#api_key_deepseek',
    [SECRET_KEYS.AIMLAPI]: '#api_key_aimlapi',
    [SECRET_KEYS.XAI]: '#api_key_xai',
    [SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT]: '#vertexai_service_account_json',
    [SECRET_KEYS.MOONSHOT]: '#api_key_moonshot',
    [SECRET_KEYS.FIREWORKS]: '#api_key_fireworks',
    [SECRET_KEYS.AZURE_OPENAI]: '#api_key_azure_openai',
    [SECRET_KEYS.ZAI]: '#api_key_zai',
    [SECRET_KEYS.SILICONFLOW]: '#api_key_siliconflow',
    [SECRET_KEYS.MINIMAX]: '#api_key_minimax',
    [SECRET_KEYS.POLLINATIONS]: '#api_key_pollinations',
    [SECRET_KEYS.WORKERS_AI]: '#api_key_workers_ai',
    [SECRET_KEYS.OPENAI_RESPONSES]: '#api_key_responses',
};

const getLabel = () => moment().format('L LT');

/**
 * Resolves the secret key based on the selected API, chat completion source, and text completion type.
 * @returns {string|null} The secret key corresponding to the selected API, or null if no key is found.
 */
export function resolveSecretKey() {
    const { mainApi, chatCompletionSettings, textCompletionSettings } = globalThis.Luker.getContext();
    const chatCompletionSource = chatCompletionSettings.chat_completion_source;
    const textCompletionType = textCompletionSettings.type;

    if (mainApi === 'koboldhorde') {
        return SECRET_KEYS.HORDE;
    }

    if (mainApi === 'novel') {
        return SECRET_KEYS.NOVEL;
    }

    if (mainApi === 'textgenerationwebui') {
        const [key] = Object.entries(textgen_types).find(([, value]) => value === textCompletionType) ?? [null];
        if (key && SECRET_KEYS[key]) {
            return SECRET_KEYS[key];
        }
    }

    if (mainApi === 'openai') {
        if (chatCompletionSource === chat_completion_sources.CUSTOM && chatCompletionSettings.custom_provider_state?.active?.credential?.mode === 'reference') return chatCompletionSettings.custom_provider_state.active.credential.key;
        if (chatCompletionSource === chat_completion_sources.VERTEXAI) {
            switch (chatCompletionSettings.vertexai_auth_mode) {
                case 'express':
                    return SECRET_KEYS.VERTEXAI;
                case 'full':
                    return SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT;
            }
        }

        const [key] = Object.entries(chat_completion_sources).find(([, value]) => value === chatCompletionSource) ?? [null];
        if (key && SECRET_KEYS[key]) {
            return SECRET_KEYS[key];
        }
    }

    return null;
}

/**
 * Gets the display label of a secret by its ID.
 * @param {string} id The ID of the secret to find.
 * @returns {string} The display label of the secret with the given ID, or an empty string if not found.
 */
export function getSecretLabelById(id) {
    return findSecretLabelById(secret_state, id, t`[No label]`);
}

export function resolveProviderDisplayName(key) {
    return FRIENDLY_NAMES[key] || (isHostSecretKey(key) ? t`Provider at ${key.slice(HOST_SECRET_PREFIX.length)}` : key);
}

export function updateSecretDisplay() {
    for (const [secret_key, input_selector] of Object.entries(INPUT_MAP)) {
        const validSecret = !!secret_state[secret_key];
        const placeholder = $('#viewSecrets').attr(validSecret ? 'key_saved_text' : 'missing_key_text');
        const label = getActiveSecretLabel(secret_key);
        const placeholderWithLabel = label ? `${placeholder} (${label})` : placeholder;
        $(input_selector).attr('placeholder', placeholderWithLabel);
    }
    const binding = oai_settings.custom_provider_state?.active?.credential;
    if (binding) {
        const key = binding.mode === 'reference' ? binding.key : SECRET_KEYS.CUSTOM;
        const keySecrets = Array.isArray(secret_state[key]) ? secret_state[key] : [];
        const entry = keySecrets.find(item => item.id === binding.id);
        $('#api_key_custom').attr('placeholder', entry ? `${t`Connection key saved`} (${entry.label || t`Unlabeled`})` : t`No connection key selected`);
    }
    for (const btn of document.querySelectorAll('.manage-api-keys[data-key]')) {
        if (!(btn instanceof HTMLElement)) continue;
        const btnKey = btn.dataset.key || '';
        const count = btnKey && Array.isArray(secret_state[btnKey]) ? secret_state[btnKey].length : 0;
        btn.dataset.secretCount = String(count);
        btn.classList.toggle('has-saved-secrets', count > 0);
    }
}

/**
 * Gets the active secret label for a given key.
 * @param {string} key Gets the active secret label for a given key.
 * @returns {string} The label of the active secret, or '[No label]' if none is active.
 */
function getActiveSecretLabel(key) {
    return getActiveSecretLabelFromState(secret_state, key, t`[No label]`);
}

/**
 * Checks if secrets can be viewed based on server configuration.
 * @returns {Promise<boolean|null>} A boolean value, or null if the request fails.
 */
export async function canViewSecrets() {
    try {
        const response = await fetch('/api/secrets/settings', {
            method: 'POST',
            headers: getRequestHeaders({ omitContentType: true }),
        });

        if (!response.ok) {
            return null;
        }

        const data = await response.json();
        return data?.allowKeysExposure === true;
    } catch (error) {
        console.error('Error getting secrets settings:', error);
        return null;
    }
}

async function viewSecrets() {
    const response = await fetch('/api/secrets/view', {
        method: 'POST',
        headers: getRequestHeaders({ omitContentType: true }),
    });

    if (response.status == 403) {
        await Popup.show.text(t`Forbidden`, t`To view your API keys here, set the value of allowKeysExposure to true in config.yaml file and restart the Luker server.`);
        return;
    }

    if (!response.ok) {
        return;
    }

    const data = await response.json();
    const table = document.createElement('table');
    table.classList.add('responsiveTable');
    $(table).append('<thead><th>Key</th><th>Value</th></thead>');

    for (const [key, value] of Object.entries(data)) {
        $(table).append(`<tr><td>${DOMPurify.sanitize(key)}</td><td>${DOMPurify.sanitize(value)}</td></tr>`);
    }

    await callGenericPopup(table.outerHTML, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true });
}

/**
 * @type {import('../../src/endpoints/secrets.js').SecretStateMap}
 */
export let secret_state = {};
let primedSecretState = null;

export function primeSecretStateSnapshot(snapshot) {
    primedSecretState = snapshot && typeof snapshot === 'object'
        ? structuredClone(snapshot)
        : null;
}

function applySecretState(nextState) {
    secret_state = nextState;
    updateSecretDisplay();
    updateInputDataLists();
}

/**
 * Bootstrap snapshots from older builds may only contain booleans indicating
 * whether a secret exists. The key manager requires the full masked secret list.
 * @param {unknown} state
 * @returns {state is import('../../src/endpoints/secrets.js').SecretStateMap}
 */
function hasFullSecretStateShape(state) {
    return !!state
        && typeof state === 'object'
        && Object.values(state).every(value => value === null || Array.isArray(value));
}

/**
 * Write a secret value to the server.
 * @param {string} key Secret key
 * @param {string} value Secret value to write
 * @param {string} [label] (Optional) Label for the key. If not provided, generated automatically.
 * @param {Object} [options] Additional options
 * @param {boolean} [options.allowEmpty] Whether to allow writing empty values. If false and value is empty, the secret will be deleted.
 * @param {boolean} [options.activate=true] Whether to mark the newly created secret as active.
 * @return {Promise<string?>} The ID of the newly created secret key, or null if no value is provided.
 */
export async function writeSecret(key, value, label, { allowEmpty, activate = true } = {}) {
    try {
        if (!value && !allowEmpty) {
            console.warn(`No value provided for ${key} in writeSecret, redirecting to deleteSecret`);
            await deleteSecret(key);
            return null;
        }

        if (!label) {
            label = getLabel();
        }

        const shouldActivate = activate !== false;
        const response = await fetch('/api/secrets/write', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ key, value, label, activate: shouldActivate }),
        });

        if (!response.ok) {
            return null;
        }

        const { id } = await response.json();
        if (shouldActivate && Object.hasOwn(INPUT_MAP, key)) {
            // Clear the input field
            $(INPUT_MAP[key]).val('').trigger('input');
        }
        await readSecretState();
        await eventSource.emit(event_types.SECRET_WRITTEN, key);
        return id;
    } catch (error) {
        console.error(`Could not write secret value: ${key}`, error);
        return null;
    }
}

function captureMainSecretReconnectContext() {
    const ctx = globalThis.Luker?.getContext?.();
    const mainApiKey = resolveSecretKey();
    const getActiveId = (k) => (k && Array.isArray(secret_state[k]) ? secret_state[k].find(s => s.active)?.id || '' : '');
    const isManagedCustom = ctx?.mainApi === 'openai'
        && oai_settings.chat_completion_source === chat_completion_sources.CUSTOM
        && Boolean(oai_settings.custom_provider_state?.active);
    const { customBound } = collectSecretProfileUsages(
        [],
        isManagedCustom ? oai_settings.custom_provider_state?.active?.credential : null,
    );
    return {
        mainApiKey,
        previousActiveId: getActiveId(mainApiKey),
        customBound,
        getActiveId,
    };
}

/**
 * Deletes a secret value from the server.
 * @param {string} key Secret key
 * @param {string} [id] (Optional) ID of the secret key to delete. If not provided, deletes an active key.
 */
export async function deleteSecret(key, id) {
    try {
        const reconnectCtx = captureMainSecretReconnectContext();
        const resolvedId = id || (Array.isArray(secret_state[key]) ? secret_state[key].find(s => s.active)?.id || '' : '');
        const response = await fetch('/api/secrets/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ key, id }),
        });

        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            const detail = typeof payload?.message === 'string' && payload.message.trim()
                ? payload.message.trim()
                : `HTTP ${response.status}`;
            toastr.error(t`Failed to delete secret (${detail}).`);
            return;
        }

        await readSecretState();
        await eventSource.emit(event_types.SECRET_DELETED, key);
        const { shouldReconnectMainApi } = shouldReconnectMainApiAfterSecretDeletion({
            deletedItems: [{ key, id: resolvedId }],
            mainApiKey: reconnectCtx.mainApiKey,
            previousActiveId: reconnectCtx.previousActiveId,
            nextActiveId: reconnectCtx.getActiveId(reconnectCtx.mainApiKey),
            customBound: reconnectCtx.customBound,
        });
        if (shouldReconnectMainApi) {
            $('#main_api').trigger('change');
        }
    } catch (error) {
        console.error(`Could not delete secret value: ${key}`, error);
        toastr.error(t`Failed to delete secret.`);
    }
}

/**
 * Atomically deletes multiple secrets across one or more secret buckets.
 * @param {ReadonlyArray<{ key: string, id: string }>} items
 * @returns {Promise<{ ok: boolean, deleted: number, affectedKeys: string[] }>}
 */
export async function deleteSecrets(items) {
    const normalized = Array.isArray(items)
        ? items
            .map(item => ({
                key: String(item?.key ?? '').trim(),
                id: String(item?.id ?? '').trim(),
            }))
            .filter(item => item.key && item.id)
        : [];
    if (normalized.length === 0) {
        return { ok: true, deleted: 0, affectedKeys: [] };
    }

    try {
        const reconnectCtx = captureMainSecretReconnectContext();
        const response = await fetch('/api/secrets/delete-batch', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ items: normalized }),
        });

        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            const detail = typeof payload?.message === 'string' && payload.message.trim()
                ? payload.message.trim()
                : (typeof payload?.error === 'string' && payload.error.trim() ? payload.error.trim() : `HTTP ${response.status}`);
            toastr.error(t`Failed to delete selected secrets (${detail}).`);
            return { ok: false, deleted: 0, affectedKeys: [] };
        }

        const outcome = await response.json();
        const affectedKeys = Array.isArray(outcome?.affectedKeys) ? outcome.affectedKeys : [];
        const deleted = Number(outcome?.deleted) || 0;

        await readSecretState();
        for (const affectedKey of affectedKeys) {
            await eventSource.emit(event_types.SECRET_DELETED, affectedKey);
        }

        const { shouldReconnectMainApi } = shouldReconnectMainApiAfterSecretDeletion({
            deletedItems: normalized,
            mainApiKey: reconnectCtx.mainApiKey,
            previousActiveId: reconnectCtx.previousActiveId,
            nextActiveId: reconnectCtx.getActiveId(reconnectCtx.mainApiKey),
            customBound: reconnectCtx.customBound,
        });
        if (shouldReconnectMainApi) {
            $('#main_api').trigger('change');
        }

        return { ok: true, deleted, affectedKeys };
    } catch (error) {
        console.error('Could not batch-delete secrets:', error);
        toastr.error(t`Failed to delete selected secrets.`);
        return { ok: false, deleted: 0, affectedKeys: [] };
    }
}

/**
 * Reads the current state of secrets from the server.
 * @returns {Promise<boolean>} True if the secret state was successfully refreshed.
 */
export async function readSecretState() {
    try {
        const primedState = primedSecretState;
        primedSecretState = null;

        if (hasFullSecretStateShape(primedState)) {
            applySecretState(primedState);
            await checkOpenRouterAuth();
            return true;
        }

        const response = await fetch('/api/secrets/read', {
            method: 'POST',
            headers: getRequestHeaders({ omitContentType: true }),
        });

        if (!response.ok) {
            const payload = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
            const detail = typeof payload?.error === 'string' && payload.error.trim()
                ? `: ${payload.error.trim()}`
                : '';
            console.error(`Could not read secrets file: HTTP ${response.status}${detail}`);
            return false;
        }

        const nextState = await response.json();
        if (!nextState || typeof nextState !== 'object' || Array.isArray(nextState)) {
            console.error('Could not read secrets file: invalid payload shape');
            return false;
        }

        applySecretState(nextState);
        await checkOpenRouterAuth();
        return true;
    } catch (error) {
        console.error('Could not read secrets file', error);
        return false;
    }
}

/**
 * Finds a secret value by key.
 * @param {string} key Secret key
 * @param {string} [id] ID of the secret to find. If not provided, will return the active secret.
 * @returns {Promise<string?>} Secret value, or null if keys are not exposed
 */
export async function findSecret(key, id) {
    try {
        const response = await fetch('/api/secrets/find', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ key, id }),
        });

        if (!response.ok) {
            return null;
        }

        const data = await response.json();
        return data.value;
    } catch {
        console.error('Could not find secret value: ', key);
        return null;
    }
}

/**
 * Changes the active value for a given secret key.
 * @param {string} key Secret key to rotate
 * @param {string} id ID of the secret to rotate
 */
export async function rotateSecret(key, id) {
    try {
        const response = await fetch('/api/secrets/rotate', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ key, id }),
        });

        if (response.ok) {
            await readSecretState();
            // Force reconnection to the API with the new key
            $('#main_api').trigger('change');
            await eventSource.emit(event_types.SECRET_ROTATED, key);
        }
    } catch (error) {
        console.error(`Could not rotate secret value: ${key}`, error);
    }
}

/**
 * Renames a secret value on the server.
 * @param {string} key Secret key to rename
 * @param {string} id ID of the secret to rename
 * @param {string} label Label to rename the secret to
 */
export async function renameSecret(key, id, label) {
    try {
        const response = await fetch('/api/secrets/rename', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ key, id, label }),
        });

        if (response.ok) {
            await readSecretState();
            await eventSource.emit(event_types.SECRET_EDITED, key);
        }
    } catch (error) {
        console.error(`Could not rename secret value: ${key}`, error);
    }
}

/**
 * Generates a storage key for the PKCE code verifier for a given source.
 * @param {string} source Source for which to generate the storage key (e.g. 'openrouter')
 * @returns {string} The storage key for the PKCE code verifier for a given source.
 */
const getVerifierKey = (source) => `${getCurrentUserHandle()}_${source}_code_verifier`;

/**
 * Generates a code challenge for PKCE authentication flows.
 * @param {string} input Input secret string to generate the code challenge from.
 * @returns {string} S256 code challenge generated from the input string, encoded in base64url format.
 */
const generateChallenge = (input) => {
    const encoder = new TextEncoder();
    const data = encoder.encode(input);
    const hashBytes = sha256.array(data);
    return btoa(String.fromCharCode(...hashBytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/**
 * Redirects the user to authorize OpenRouter.
 */
async function authorizeOpenRouter() {
    if (secret_state[SECRET_KEYS.OPENROUTER]) {
        const confirmed = await Popup.show.confirm(t`OpenRouter API key already exists`, t`Do you really wish to create a new OpenRouter key? Your existing key will not be deleted.`);
        if (!confirmed) {
            return;
        }
    }

    // Generate a PKCE code verifier and code challenge
    const codeVerifier = uuidv4() + uuidv4();
    const codeChallenge = generateChallenge(codeVerifier);
    accountStorage.setItem(getVerifierKey('openrouter'), codeVerifier);

    // Redirect to OpenRouter authorization URL with the code challenge and callback URL
    const redirectUrl = new URL('/callback/openrouter', window.location.origin);
    const openRouterUrl = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(redirectUrl.toString())}&code_challenge=${codeChallenge}&code_challenge_method=S256`;
    location.href = openRouterUrl;
}

/**
 * Checks if the OpenRouter authorization code is present in the URL, and if so, exchanges it for an API key.
 * @returns {Promise<void>}
 */
export async function checkOpenRouterAuth() {
    const params = new URLSearchParams(location.search);
    const source = params.get('source');
    if (source === 'openrouter') {
        const query = new URLSearchParams(params.get('query'));
        try {
            const code = query.get('code');
            if (!code) {
                throw new Error('OpenRouter authorization code not found in URL');
            }

            const codeVerifier = accountStorage.getItem(getVerifierKey('openrouter'));
            if (!codeVerifier) {
                throw new Error('OpenRouter code verifier not found in accountStorage');
            }

            const response = await fetch('https://openrouter.ai/api/v1/auth/keys', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    code: code,
                    code_verifier: codeVerifier,
                    code_challenge_method: 'S256',
                }),
            });

            if (!response.ok) {
                throw new Error('OpenRouter exchange error');
            }

            const data = await response.json();
            if (!data || !data.key) {
                throw new Error('OpenRouter invalid response');
            }

            await writeSecret(SECRET_KEYS.OPENROUTER, data.key);

            if (secret_state[SECRET_KEYS.OPENROUTER]) {
                toastr.success(t`OpenRouter token saved`);
            } else {
                throw new Error('OpenRouter token not saved');
            }
        } catch (err) {
            toastr.error(t`Could not verify OpenRouter token. Please try again.`);
            console.error('OpenRouter OAuth error:', err);
        } finally {
            // Remove the code from the URL
            const currentUrl = window.location.href;
            const urlWithoutSearchParams = currentUrl.split('?')[0];
            window.history.pushState({}, '', urlWithoutSearchParams);
        }
    }

    // Clean-up any code verifiers that might be left in accountStorage from abandoned auth flows
    accountStorage.removeItem(getVerifierKey('openrouter'));
}

/**
 * Updates the input data lists for secret keys for autocomplete functionality.
 */
function updateInputDataLists() {
    // The native app shells draw datalist suggestions as a full-screen list of
    // opaque secret ids that covers the input. Skip the autosuggest there; saved
    // keys are picked from the key manager dialog instead. Mobile web browsers
    // keep it.
    if (isRunningInLukerAndroidApp() || isRunningInLukerHarmonyApp()) {
        return;
    }

    let container = document.getElementById('secrets_datalists');
    if (!container) {
        container = document.createElement('div');
        container.id = 'secrets_datalists';
        container.style.display = 'none';
        document.body.appendChild(container);
    }

    for (const [key, inputSelector] of Object.entries(INPUT_MAP)) {
        const inputElements = document.querySelectorAll(inputSelector);
        if (inputElements.length === 0) {
            console.warn(`No input elements found for key: ${key}`);
            continue;
        }

        const dataListId = `${key}_datalist`;
        let dataList = document.getElementById(dataListId);
        if (!dataList) {
            dataList = document.createElement('datalist');
            dataList.id = dataListId;
            container.appendChild(dataList);
        }

        const entries = buildSecretSummaryEntries(secret_state, key, t`[No label]`);
        if (entries.length === 0) {
            if (dataList.childNodes.length > 0) {
                dataList.replaceChildren();
            }
            continue;
        }

        const fragment = document.createDocumentFragment();
        for (const entry of entries) {
            const option = document.createElement('option');
            option.value = entry.id;
            option.textContent = entry.label;
            fragment.appendChild(option);
        }
        dataList.replaceChildren(fragment);

        // Set the input element to use the datalist
        inputElements.forEach(element => {
            element.setAttribute('list', dataListId);
        });
    }
}

/**
 * Opens the Secret Key Manager modal.
 * Pass a provider secret key to focus that provider (with one-click switching to all saved providers),
 * or omit / pass null to open the global multi-provider manager directly.
 * @param {string | null} [initialKey=null]
 */
export async function openKeyManagerDialog(initialKey = null) {
    const scopeKey = typeof initialKey === 'string' && initialKey.trim() && isValidSecretKey(initialKey.trim())
        ? initialKey.trim()
        : null;

    const isManagedCustomContext = () => {
        const ctx = globalThis.Luker?.getContext?.();
        return ctx?.mainApi === 'openai'
            && oai_settings.chat_completion_source === chat_completion_sources.CUSTOM
            && Boolean(oai_settings.custom_provider_state?.active)
            && oai_settings.custom_provider_state.active.auth?.mode !== 'none';
    };

    const readConnectionProfiles = () => {
        const profiles = globalThis.Luker?.getContext?.()?.extensionSettings?.connectionManager?.profiles;
        return Array.isArray(profiles) ? profiles : [];
    };

    const hasBoundForeignCustomSecret = (() => {
        if (scopeKey !== SECRET_KEYS.CUSTOM || !isManagedCustomContext()) {
            return false;
        }
        const customSecrets = Array.isArray(secret_state[SECRET_KEYS.CUSTOM]) ? secret_state[SECRET_KEYS.CUSTOM] : [];
        const cred = oai_settings.custom_provider_state?.active?.credential;
        return customSecrets.length === 0
            && cred?.mode === 'reference'
            && Boolean(cred.key)
            && cred.key !== SECRET_KEYS.CUSTOM;
    })();

    let viewScope = !scopeKey || hasBoundForeignCustomSecret ? 'all' : 'current';
    let searchQuery = '';
    /** @type {Set<string>} */
    const checkedSet = new Set();
    /** @type {string | null} */
    let lastCheckedCompoundKey = null;
    /** @type {ReturnType<typeof buildSecretManagerViewModel> | null} */
    let currentVm = null;
    let actionInFlight = false;

    const initialTitle = scopeKey ? resolveProviderDisplayName(scopeKey) : translate('Manage API keys');
    const template = $(await renderTemplateAsync('secretKeyManager', {
        name: initialTitle,
        key: scopeKey || '',
    }));

    const rootEl = template[0];
    const titleEl = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="manager-title"]'));
    const keyCodeEl = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="manager-key-code"]'));
    const scopeTabsWrap = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="scope-tabs"]'));
    const currentScopeTab = /** @type {HTMLButtonElement} */ (rootEl.querySelector('[data-action="switch-scope"][data-scope="current"]'));
    const allScopeTab = /** @type {HTMLButtonElement} */ (rootEl.querySelector('[data-action="switch-scope"][data-scope="all"]'));
    const addSecretBtn = /** @type {HTMLButtonElement} */ (rootEl.querySelector('button[data-action="add-secret"]'));
    const toolbarEl = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="toolbar"]'));
    const searchInputEl = /** @type {HTMLInputElement} */ (rootEl.querySelector('[data-role="search-input"]'));
    const clearSearchBtn = /** @type {HTMLButtonElement} */ (rootEl.querySelector('button[data-action="clear-search"]'));
    const selectAllCheckbox = /** @type {HTMLInputElement} */ (rootEl.querySelector('input[data-action="toggle-select-all"]'));
    const selectUnusedBtn = /** @type {HTMLButtonElement} */ (rootEl.querySelector('button[data-action="select-unused"]'));
    const selectedCountEl = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="selected-count"]'));
    const bulkDeleteBtn = /** @type {HTMLButtonElement} */ (rootEl.querySelector('button[data-action="bulk-delete"]'));
    const bulkDeleteLabelEl = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="bulk-delete-label"]'));
    const listEl = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="list"]'));
    const emptyStateEl = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="empty-state"]'));
    const emptyTextEl = /** @type {HTMLElement} */ (rootEl.querySelector('[data-role="empty-text"]'));

    async function promptAndAddSecret(explicitTargetKey = null) {
        let targetKey = explicitTargetKey || (viewScope === 'current' && scopeKey ? scopeKey : scopeKey);
        let label = '';
        let shouldActivate = true;
        let result = POPUP_RESULT.CANCELLED;
        let value = null;

        const customInputs = [
            {
                id: 'newSecretLabel',
                type: 'text',
                label: t`Label (optional):`,
            },
            {
                id: 'newSecretActivate',
                type: 'checkbox',
                label: t`Set as active key immediately`,
                defaultState: true,
            },
        ];

        if (targetKey) {
            value = await Popup.show.input(t`Add Secret`, t`Secret value (can be empty):`, '', {
                customInputs,
                onClose: popup => {
                    if (popup.result) {
                        label = String(popup.inputResults.get('newSecretLabel') ?? '').trim();
                        shouldActivate = Boolean(popup.inputResults.get('newSecretActivate'));
                        result = popup.result;
                    }
                },
            });
        } else {
            const wrapper = document.createElement('div');
            const heading = document.createElement('h3');
            heading.textContent = translate('Add Secret');
            const providerField = document.createElement('div');
            providerField.className = 'secretKeyManagerProviderPickerField';
            const providerLabel = document.createElement('label');
            providerLabel.htmlFor = 'newSecretProviderKey';
            providerLabel.textContent = translate('Provider');
            const providerSelect = document.createElement('select');
            providerSelect.id = 'newSecretProviderKey';
            providerSelect.className = 'text_pole';

            const providerEntries = Object.values(SECRET_KEYS)
                .filter(k => k !== SECRET_KEYS._MIGRATED && isValidSecretKey(k))
                .map(k => ({ key: k, name: resolveProviderDisplayName(k) }))
                .sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
            for (const entry of providerEntries) {
                providerSelect.add(new Option(`${entry.name} (${entry.key})`, entry.key));
            }
            const activeResolved = resolveSecretKey();
            if (activeResolved && providerEntries.some(e => e.key === activeResolved)) {
                providerSelect.value = activeResolved;
            }
            providerField.append(providerLabel, providerSelect);

            const valueHint = document.createElement('p');
            valueHint.textContent = translate('Secret value (can be empty):');
            wrapper.append(heading, providerField, valueHint);

            let selectHandle = null;
            const rawOutcome = await callGenericPopup(wrapper, POPUP_TYPE.INPUT, '', {
                customInputs,
                onOpen: () => {
                    selectHandle = enhanceLukerSelect(providerSelect, { searchable: true });
                },
                onClose: popup => {
                    targetKey = providerSelect.value;
                    if (selectHandle) {
                        destroyLukerSelect(providerSelect);
                        selectHandle = null;
                    }
                    if (popup.result) {
                        label = String(popup.inputResults.get('newSecretLabel') ?? '').trim();
                        shouldActivate = Boolean(popup.inputResults.get('newSecretActivate'));
                        result = popup.result;
                    }
                },
            });
            value = rawOutcome === '' ? '' : (rawOutcome ? String(rawOutcome) : null);
        }

        if (!targetKey || !isValidSecretKey(targetKey)) {
            return;
        }
        if (!value) {
            if (result !== POPUP_RESULT.AFFIRMATIVE) {
                return;
            }
            const allowEmpty = await Popup.show.confirm(t`No value entered`, t`No value was entered for the secret. Do you want to add an empty secret?`);
            if (!allowEmpty) {
                return;
            }
        }

        const managedCustom = isManagedCustomContext()
            && scopeKey === SECRET_KEYS.CUSTOM
            && CUSTOM_CREDENTIAL_KEYS.includes(targetKey);
        const writtenId = await writeSecret(targetKey, value ?? '', label, {
            allowEmpty: true,
            activate: managedCustom ? false : shouldActivate,
        });
        if (writtenId && managedCustom && shouldActivate) {
            try {
                await bindCustomCredential(targetKey, writtenId);
            } catch (err) {
                toastr.error(String(err?.message || err));
            }
        }
        renderSecretsList();
    }

    async function activateSecretItem(item) {
        if (actionInFlight || item.isSelected) {
            return;
        }
        actionInFlight = true;
        try {
            if (item.selectAction === 'bind-custom') {
                await bindCustomCredential(item.key, item.id);
                const cred = oai_settings.custom_provider_state?.active?.credential;
                const bound = cred?.mode === 'reference' && cred.key === item.key && cred.id === item.id;
                if (!bound) {
                    return;
                }
            } else {
                await rotateSecret(item.key, item.id);
            }
            renderSecretsList();
            toastr.success(t`Activated key "${item.label}".`);
        } catch (err) {
            toastr.error(String(err?.message || err));
        } finally {
            actionInFlight = false;
        }
    }

    function pruneStaleSelections(vm) {
        const existingKeys = new Set();
        for (const [k, list] of Object.entries(secret_state || {})) {
            if (!Array.isArray(list)) continue;
            for (const entry of list) {
                if (entry?.id) {
                    existingKeys.add(`${k}::${entry.id}`);
                }
            }
        }
        for (const ck of [...checkedSet]) {
            if (!existingKeys.has(ck)) {
                checkedSet.delete(ck);
            }
        }
        if (lastCheckedCompoundKey && !vm.visibleItems.some(i => i.compoundKey === lastCheckedCompoundKey)) {
            lastCheckedCompoundKey = null;
        }
    }

    function syncBulkToolbarState(vm) {
        const visibleCompoundKeys = vm.visibleItems.map(i => i.compoundKey);
        const visibleCheckedCount = visibleCompoundKeys.filter(ck => checkedSet.has(ck)).length;
        const totalCheckedCount = checkedSet.size;

        selectAllCheckbox.disabled = visibleCompoundKeys.length === 0;
        selectAllCheckbox.checked = visibleCompoundKeys.length > 0 && visibleCheckedCount === visibleCompoundKeys.length;
        selectAllCheckbox.indeterminate = visibleCheckedCount > 0 && visibleCheckedCount < visibleCompoundKeys.length;

        const unusedCount = vm.unusedVisibleItems.length;
        const allUnusedChecked = unusedCount > 0 && vm.unusedVisibleItems.every(i => checkedSet.has(i.compoundKey));
        selectUnusedBtn.disabled = unusedCount === 0;
        selectUnusedBtn.textContent = allUnusedChecked
            ? t`Unselect unused (${unusedCount})`
            : t`Select unused (${unusedCount})`;

        selectedCountEl.textContent = totalCheckedCount > 0
            ? t`${totalCheckedCount} selected`
            : '';
        bulkDeleteBtn.disabled = totalCheckedCount === 0 || actionInFlight;
        bulkDeleteLabelEl.textContent = totalCheckedCount > 0
            ? t`Delete selected (${totalCheckedCount})`
            : translate('Delete selected');
    }

    function buildSecretItemElement(item) {
        const isChecked = checkedSet.has(item.compoundKey);
        const row = document.createElement('div');
        row.className = `secretKeyManagerItem${item.isSelected ? ' active' : ''}${isChecked ? ' is-checked' : ''}`;
        row.dataset.secretId = item.id;
        row.dataset.secretKey = item.key;

        const checkLabel = document.createElement('label');
        checkLabel.className = 'secretKeyManagerItemCheck';
        checkLabel.title = translate('Select for batch action');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'secretKeyManagerCheckbox';
        checkbox.dataset.action = 'toggle-check';
        checkbox.checked = isChecked;
        checkbox.setAttribute('aria-label', item.label);
        checkLabel.append(checkbox);

        checkLabel.addEventListener('click', (event) => {
            event.stopPropagation();
            if (event.target !== checkbox) {
                return;
            }
            const nextChecked = checkbox.checked;
            if (event.shiftKey && lastCheckedCompoundKey && currentVm) {
                const ordered = currentVm.visibleItems.map(entry => entry.compoundKey);
                const fromIdx = ordered.indexOf(lastCheckedCompoundKey);
                const toIdx = ordered.indexOf(item.compoundKey);
                if (fromIdx !== -1 && toIdx !== -1) {
                    const [start, end] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
                    for (let idx = start; idx <= end; idx += 1) {
                        if (nextChecked) checkedSet.add(ordered[idx]);
                        else checkedSet.delete(ordered[idx]);
                    }
                    lastCheckedCompoundKey = item.compoundKey;
                    renderSecretsList();
                    return;
                }
            }
            if (nextChecked) checkedSet.add(item.compoundKey);
            else checkedSet.delete(item.compoundKey);
            lastCheckedCompoundKey = item.compoundKey;
            row.classList.toggle('is-checked', nextChecked);
            if (currentVm) {
                syncBulkToolbarState(currentVm);
            }
        });

        const info = document.createElement('div');
        info.className = 'secretKeyManagerItemInfo';
        info.dataset.action = 'select-row';
        info.tabIndex = 0;
        info.setAttribute('role', 'button');
        info.setAttribute('aria-pressed', String(item.isSelected));
        if (!item.isSelected) {
            info.title = translate('Click to use this key');
        }

        const header = document.createElement('div');
        header.className = 'secretKeyManagerItemHeader';

        const labelStrong = document.createElement('strong');
        labelStrong.className = 'secretKeyManagerItemLabel';
        labelStrong.textContent = item.label;
        header.append(labelStrong);

        if (item.maskedValue) {
            const maskEl = document.createElement('code');
            maskEl.className = 'secretKeyManagerItemMask';
            maskEl.textContent = item.maskedValue;
            header.append(maskEl);
        }

        if (item.isSelected) {
            const badge = document.createElement('span');
            badge.className = 'secretKeyManagerBadge is-active';
            const checkIcon = document.createElement('i');
            checkIcon.className = 'fa-solid fa-circle-check';
            checkIcon.setAttribute('aria-hidden', 'true');
            const badgeText = document.createElement('span');
            badgeText.textContent = translate('Active');
            badge.append(checkIcon, badgeText);
            header.append(badge);
        } else if (item.isBucketActive) {
            const defaultBadge = document.createElement('span');
            defaultBadge.className = 'secretKeyManagerBadge is-default';
            defaultBadge.textContent = translate('Provider default');
            header.append(defaultBadge);
        }

        const subtitle = document.createElement('div');
        subtitle.className = 'secretKeyManagerItemSubtitle';
        if (item.usedByProfiles.length > 0) {
            for (const profileName of item.usedByProfiles) {
                const tag = document.createElement('span');
                tag.className = 'secretKeyManagerProfileTag';
                const plugIcon = document.createElement('i');
                plugIcon.className = 'fa-solid fa-plug';
                plugIcon.setAttribute('aria-hidden', 'true');
                const nameSpan = document.createElement('span');
                nameSpan.textContent = profileName;
                tag.append(plugIcon, nameSpan);
                subtitle.append(tag);
            }
        } else if (item.isUnused) {
            const unusedTag = document.createElement('span');
            unusedTag.className = 'secretKeyManagerUnusedTag';
            unusedTag.textContent = translate('Not linked to any connection');
            subtitle.append(unusedTag);
        }

        info.append(header);
        if (subtitle.childNodes.length > 0) {
            info.append(subtitle);
        }

        info.addEventListener('click', () => {
            void activateSecretItem(item);
        });
        info.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                void activateSecretItem(item);
            }
        });

        const actions = document.createElement('div');
        actions.className = 'secretKeyManagerItemActions';

        if (!item.isSelected) {
            const useBtn = document.createElement('button');
            useBtn.type = 'button';
            useBtn.className = 'menu_button menu_button_icon secretKeyManagerUseBtn';
            useBtn.dataset.action = 'rotate-secret';
            useBtn.dataset.id = item.id;
            useBtn.title = translate('Use this key');
            const useIcon = document.createElement('i');
            useIcon.className = 'fa-fw fa-solid fa-check';
            useIcon.setAttribute('aria-hidden', 'true');
            const useSpan = document.createElement('span');
            useSpan.textContent = translate('Use');
            useBtn.append(useIcon, useSpan);
            useBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                void activateSecretItem(item);
            });
            actions.append(useBtn);
        }

        const renameBtn = document.createElement('button');
        renameBtn.type = 'button';
        renameBtn.className = 'menu_button menu_button_icon';
        renameBtn.dataset.action = 'rename-secret';
        renameBtn.dataset.id = item.id;
        renameBtn.title = translate('Rename');
        renameBtn.innerHTML = '<i class="fa-fw fa-solid fa-pen-to-square" aria-hidden="true"></i>';
        renameBtn.addEventListener('click', async (event) => {
            event.stopPropagation();
            const nextLabel = await Popup.show.input(t`Rename Secret`, t`Enter new label for the secret:`, item.rawLabel || getLabel());
            if (!nextLabel || !nextLabel.trim()) {
                return;
            }
            await renameSecret(item.key, item.id, nextLabel.trim());
            renderSecretsList();
        });

        const copyValBtn = document.createElement('button');
        copyValBtn.type = 'button';
        copyValBtn.className = 'menu_button menu_button_icon';
        copyValBtn.dataset.action = 'copy-secret';
        copyValBtn.dataset.id = item.id;
        copyValBtn.title = translate('Copy secret value');
        copyValBtn.innerHTML = '<i class="fa-fw fa-solid fa-copy" aria-hidden="true"></i>';
        copyValBtn.addEventListener('click', async (event) => {
            event.stopPropagation();
            const secretValue = await findSecret(item.key, item.id);
            if (secretValue === null) {
                toastr.error(t`The key exposure might be disabled by the server config.`, t`Failed to copy secret value`);
                return;
            }
            await copyText(secretValue);
            toastr.info(t`Secret value copied to clipboard.`);
        });

        const copyIdBtn = document.createElement('button');
        copyIdBtn.type = 'button';
        copyIdBtn.className = 'menu_button menu_button_icon';
        copyIdBtn.dataset.action = 'copy-id';
        copyIdBtn.dataset.id = item.id;
        copyIdBtn.title = translate('Copy ID');
        copyIdBtn.innerHTML = '<i class="fa-fw fa-solid fa-fingerprint" aria-hidden="true"></i>';
        copyIdBtn.addEventListener('click', async (event) => {
            event.stopPropagation();
            await copyText(item.id);
            toastr.info(t`Secret ID copied to clipboard.`);
        });

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'menu_button menu_button_icon secretKeyManagerDeleteSingleBtn';
        deleteBtn.dataset.action = 'delete-secret';
        deleteBtn.dataset.id = item.id;
        deleteBtn.title = translate('Delete');
        deleteBtn.innerHTML = '<i class="fa-fw fa-solid fa-trash-can" aria-hidden="true"></i>';
        deleteBtn.addEventListener('click', async (event) => {
            event.stopPropagation();
            const usageWarning = item.usedByProfiles.length > 0
                ? `<p><strong>${escapeHtml(t`Referenced by connections: ${item.usedByProfiles.join(', ')}`)}</strong></p>`
                : '';
            const confirmed = await Popup.show.confirm(
                t`Delete Secret: ${escapeHtml(item.label)}`,
                `<p>${escapeHtml(t`Are you sure you want to delete this secret? This action cannot be undone.`)}</p>${usageWarning}`,
            );
            if (!confirmed) {
                return;
            }
            await deleteSecret(item.key, item.id);
            checkedSet.delete(item.compoundKey);
            renderSecretsList();
        });

        actions.append(renameBtn, copyValBtn, copyIdBtn, deleteBtn);
        row.append(checkLabel, info, actions);
        return row;
    }

    function renderSecretsList() {
        const previousScrollTop = listEl.scrollTop;
        const managedCustom = isManagedCustomContext();
        const vm = buildSecretManagerViewModel({
            secretState: secret_state,
            scopeKey,
            viewScope,
            searchQuery,
            profiles: readConnectionProfiles(),
            customActiveCredential: managedCustom ? oai_settings.custom_provider_state?.active?.credential : null,
            isManagedCustomActive: managedCustom,
            customCredentialKeys: CUSTOM_CREDENTIAL_KEYS,
            resolveProviderName: resolveProviderDisplayName,
            noLabelFallback: t`[No label]`,
        });
        currentVm = vm;
        pruneStaleSelections(vm);

        // Update header & scope tabs
        if (scopeKey) {
            scopeTabsWrap.hidden = false;
            currentScopeTab.textContent = t`Current provider (${vm.currentScopeCount})`;
            allScopeTab.textContent = t`All providers (${vm.totalAllCount})`;
            currentScopeTab.classList.toggle('is-active', vm.effectiveViewScope === 'current');
            currentScopeTab.setAttribute('aria-selected', String(vm.effectiveViewScope === 'current'));
            allScopeTab.classList.toggle('is-active', vm.effectiveViewScope === 'all');
            allScopeTab.setAttribute('aria-selected', String(vm.effectiveViewScope === 'all'));
            titleEl.textContent = vm.effectiveViewScope === 'current'
                ? resolveProviderDisplayName(scopeKey)
                : translate('Manage API keys');
            keyCodeEl.hidden = vm.effectiveViewScope !== 'current';
            keyCodeEl.textContent = scopeKey;
        } else {
            scopeTabsWrap.hidden = true;
            titleEl.textContent = translate('Manage API keys');
            keyCodeEl.hidden = true;
        }

        const hasAnySecretsInScope = vm.effectiveViewScope === 'current'
            ? vm.currentScopeCount > 0
            : vm.totalAllCount > 0;
        toolbarEl.hidden = !hasAnySecretsInScope && !searchQuery;
        clearSearchBtn.hidden = searchQuery.length === 0;
        syncBulkToolbarState(vm);

        const fragment = document.createDocumentFragment();
        if (vm.effectiveViewScope === 'all') {
            for (const group of vm.groups) {
                const groupSection = document.createElement('section');
                groupSection.className = 'secretKeyManagerGroup';
                groupSection.dataset.providerKey = group.key;

                const groupHeader = document.createElement('div');
                groupHeader.className = 'secretKeyManagerGroupHeader';

                const groupTitle = document.createElement('div');
                groupTitle.className = 'secretKeyManagerGroupTitle';
                const groupName = document.createElement('span');
                groupName.className = 'secretKeyManagerGroupName';
                groupName.textContent = group.providerName;
                const groupCode = document.createElement('code');
                groupCode.className = 'secretKeyManagerKeyCode';
                groupCode.textContent = group.key;
                const groupCount = document.createElement('span');
                groupCount.className = 'secretKeyManagerGroupCount';
                groupCount.textContent = String(group.items.length);
                groupTitle.append(groupName, groupCode, groupCount);

                const groupAddBtn = document.createElement('button');
                groupAddBtn.type = 'button';
                groupAddBtn.className = 'menu_button menu_button_icon secretKeyManagerGroupAddBtn';
                groupAddBtn.dataset.action = 'add-group-secret';
                groupAddBtn.dataset.key = group.key;
                const plusIcon = document.createElement('i');
                plusIcon.className = 'fa-solid fa-plus';
                plusIcon.setAttribute('aria-hidden', 'true');
                const addText = document.createElement('span');
                addText.textContent = translate('Add');
                groupAddBtn.append(plusIcon, addText);
                groupAddBtn.addEventListener('click', () => {
                    void promptAndAddSecret(group.key);
                });

                groupHeader.append(groupTitle, groupAddBtn);
                groupSection.append(groupHeader);

                for (const item of group.items) {
                    groupSection.append(buildSecretItemElement(item));
                }
                fragment.append(groupSection);
            }
        } else {
            for (const item of vm.visibleItems) {
                fragment.append(buildSecretItemElement(item));
            }
        }

        listEl.replaceChildren(fragment);
        listEl.scrollTop = previousScrollTop;

        const isEmpty = vm.visibleItems.length === 0;
        emptyStateEl.style.display = isEmpty ? 'flex' : 'none';
        if (isEmpty) {
            emptyTextEl.textContent = searchQuery
                ? translate('No matching keys found.')
                : translate('No secrets saved.');
        }
    }

    // Wire toolbar & header events
    addSecretBtn.addEventListener('click', () => {
        const targetKey = viewScope === 'current' && scopeKey ? scopeKey : null;
        void promptAndAddSecret(targetKey);
    });

    currentScopeTab.addEventListener('click', () => {
        if (viewScope === 'current') return;
        viewScope = 'current';
        renderSecretsList();
    });

    allScopeTab.addEventListener('click', () => {
        if (viewScope === 'all') return;
        viewScope = 'all';
        renderSecretsList();
    });

    searchInputEl.addEventListener('input', () => {
        searchQuery = searchInputEl.value;
        renderSecretsList();
    });

    clearSearchBtn.addEventListener('click', () => {
        searchQuery = '';
        searchInputEl.value = '';
        renderSecretsList();
        searchInputEl.focus();
    });

    selectAllCheckbox.addEventListener('change', () => {
        if (!currentVm) return;
        const shouldCheck = selectAllCheckbox.checked;
        for (const item of currentVm.visibleItems) {
            if (shouldCheck) checkedSet.add(item.compoundKey);
            else checkedSet.delete(item.compoundKey);
        }
        renderSecretsList();
    });

    selectUnusedBtn.addEventListener('click', () => {
        if (!currentVm || currentVm.unusedVisibleItems.length === 0) return;
        const allUnusedChecked = currentVm.unusedVisibleItems.every(i => checkedSet.has(i.compoundKey));
        for (const item of currentVm.unusedVisibleItems) {
            if (allUnusedChecked) checkedSet.delete(item.compoundKey);
            else checkedSet.add(item.compoundKey);
        }
        renderSecretsList();
    });

    bulkDeleteBtn.addEventListener('click', async () => {
        if (actionInFlight || checkedSet.size === 0) return;

        const fullVm = buildSecretManagerViewModel({
            secretState: secret_state,
            scopeKey: null,
            viewScope: 'all',
            profiles: readConnectionProfiles(),
            customActiveCredential: isManagedCustomContext() ? oai_settings.custom_provider_state?.active?.credential : null,
            isManagedCustomActive: isManagedCustomContext(),
            customCredentialKeys: CUSTOM_CREDENTIAL_KEYS,
            resolveProviderName: resolveProviderDisplayName,
            noLabelFallback: t`[No label]`,
        });
        const itemByCompound = new Map(fullVm.visibleItems.map(i => [i.compoundKey, i]));
        const targets = [];
        let inUseCount = 0;
        for (const ck of checkedSet) {
            const sepIdx = ck.indexOf('::');
            if (sepIdx <= 0) continue;
            const key = ck.slice(0, sepIdx);
            const id = ck.slice(sepIdx + 2);
            if (!key || !id) continue;
            targets.push({ key, id });
            const matched = itemByCompound.get(ck);
            if (matched && !matched.isUnused) {
                inUseCount += 1;
            }
        }
        if (targets.length === 0) return;

        const warningParagraph = inUseCount > 0
            ? `<p><strong>${escapeHtml(t`Warning: ${inUseCount} selected key(s) are currently active or referenced by saved connections.`)}</strong></p>`
            : '';
        const confirmed = await Popup.show.confirm(
            t`Delete ${targets.length} selected keys?`,
            `<p>${escapeHtml(t`Are you sure you want to permanently delete ${targets.length} selected key(s)? This action cannot be undone.`)}</p>${warningParagraph}`,
            { danger: true },
        );
        if (!confirmed) return;

        actionInFlight = true;
        syncBulkToolbarState(currentVm || fullVm);
        try {
            const res = await deleteSecrets(targets);
            if (res.ok) {
                checkedSet.clear();
                lastCheckedCompoundKey = null;
                toastr.success(t`Deleted ${res.deleted} key(s).`);
            }
        } finally {
            actionInFlight = false;
            renderSecretsList();
        }
    });

    function scrollToActive() {
        const activeKey = listEl.querySelector('.secretKeyManagerItem.active');
        if (activeKey instanceof HTMLElement) {
            const activeKeyScrollTop = activeKey.offsetTop - listEl.offsetTop - listEl.clientHeight / 2;
            listEl.scrollTop = Math.max(0, activeKeyScrollTop);
        }
    }

    renderSecretsList();
    await callGenericPopup(template, POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        closeOnBackdropClick: true,
        onOpen: scrollToActive,
    });
}

function registerSecretSlashCommands() {
    const secretKeyEnumProvider = () => Object.values(SECRET_KEYS).map(key => new SlashCommandEnumValue(key, FRIENDLY_NAMES[key] || key, enumTypes.name, enumIcons.key));
    const secretIdEnumProvider = (/** @type {SlashCommandExecutor} */ executor, /** @type {SlashCommandScope} */ _scope) => {
        const key = executor?.namedArgumentList?.find(x => x.name === 'key')?.value?.toString() || resolveSecretKey();
        if (!key || !Object.hasOwn(secret_state, key) || !Array.isArray(secret_state[key]) || secret_state[key].length === 0) {
            return [];
        }

        return buildSecretSummaryEntries(secret_state, key, t`[No label]`).map(entry => {
            return new SlashCommandEnumValue(entry.id, entry.label, enumTypes.name, enumIcons.key);
        });
    };

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'secret-id',
        aliases: ['secret-rotate'],
        helpString: t`Sets the ID of a currently active secret key. Gets the ID of the secret key if no value is provided.`,
        returns: t`The ID of the secret key that is now active.`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: t`Suppress toast message notifications.`,
                isRequired: false,
                defaultValue: String(false),
                typeList: [ARGUMENT_TYPE.BOOLEAN],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'key',
                description: t`The key to get the secret ID for. If not provided, will use the currently active API secrets.`,
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: secretKeyEnumProvider,
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`The ID or a label of the secret key to set as active. If not provided, will return the currently active secret ID.`,
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: secretIdEnumProvider,
            }),
        ],
        callback: async (args, value) => {
            const quiet = isTrueBoolean(args?.quiet?.toString());
            const id = value?.toString()?.trim();
            const key = args?.key?.toString()?.trim() || resolveSecretKey();

            const context = SillyTavern.getContext();
            const binding = !args?.key && context.mainApi === 'openai' && oai_settings.chat_completion_source === 'custom' ? oai_settings.custom_provider_state?.active?.credential : null;
            if (binding) {
                if (!id) return binding.id ?? '';
                const entry = Array.isArray(secret_state[key]) ? secret_state[key].find(item => item.id === id || item.label === id) : null;
                if (!entry) throw new Error('No eligible stored key matches this ID or label.');
                await bindCustomCredential(key, entry.id);
                return entry.id;
            }

            if (!key) {
                if (!quiet) {
                    toastr.error(t`No secret key provided, and the key can't be resolved for the currently selected API type.`);
                }
                return '';
            }

            const secrets = Object.hasOwn(secret_state, key) ? secret_state[key] : undefined;
            if (!Array.isArray(secrets) || secrets.length === 0) {
                if (!quiet) {
                    toastr.error(t`No saved secrets found for the key: ${key}`);
                }
                return '';
            }

            if (!id) {
                const activeSecret = secrets.find(s => s.active);
                if (!activeSecret) {
                    if (!quiet) {
                        toastr.error(t`No active secret found for the key: ${key}`);
                    }
                    return '';
                }
                return activeSecret.id;
            }

            const savedSecret = secrets.find(s => s.id === id) ?? secrets.find(s => s.label === id);
            if (!savedSecret) {
                if (!quiet) {
                    toastr.error(t`No secret found with ID: ${id} for the key: ${key}`);
                }
                return '';
            }

            // Set the secret as active
            await rotateSecret(key, savedSecret.id);
            if (!quiet) {
                toastr.success(t`Secret with ID: ${id} is now active for the key: ${key}`);
            }

            return savedSecret.id;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'secret-delete',
        helpString: t`Deletes a secret key by ID.`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: t`Suppress toast message notifications.`,
                isRequired: false,
                defaultValue: String(false),
                typeList: [ARGUMENT_TYPE.BOOLEAN],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'key',
                description: t`The key to delete the secret from. If not provided, will use the currently active API secrets.`,
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: secretKeyEnumProvider,
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`The ID or a label of the secret key to delete. If not provided, will delete the active secret.`,
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: secretIdEnumProvider,
            }),
        ],
        callback: async (args, value) => {
            const context = SillyTavern.getContext();
            const customBinding = !args?.key && context.mainApi === 'openai' && oai_settings.chat_completion_source === 'custom'
                ? oai_settings.custom_provider_state?.active?.credential
                : null;
            const outcome = await executeSecretDeleteCommand({
                args,
                value,
                secretState: secret_state,
                resolveSecretKey,
                customBinding,
                deleteSecret,
            });
            if (!outcome.ok) {
                if (!outcome.quiet) {
                    if (outcome.reason === 'missing_key') {
                        toastr.error(t`No secret key provided, and the key can't be resolved for the currently selected API type.`);
                    } else if (outcome.reason === 'no_saved_secrets') {
                        toastr.error(t`No saved secrets found for the key: ${outcome.key}`);
                    } else if (outcome.reason === 'secret_not_found') {
                        toastr.error(t`No secret found with ID: ${outcome.requestedId} for the key: ${outcome.key}`);
                    } else if (outcome.reason === 'no_active_secret') {
                        toastr.error(t`No active secret found for the key: ${outcome.key}`);
                    }
                }
                return '';
            }

            if (!outcome.quiet) {
                toastr.success(t`Secret with ID: ${outcome.id} has been deleted for the key: ${outcome.key}`);
            }

            return outcome.id;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'secret-write',
        helpString: t`Writes a secret key with a value and an optional label.`,
        returns: t`The ID of the newly created secret key.`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: t`Suppress toast message notifications.`,
                isRequired: false,
                defaultValue: String(false),
                typeList: [ARGUMENT_TYPE.BOOLEAN],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'key',
                description: t`The key to write the secret to. If not provided, will use the currently active API secrets.`,
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: secretKeyEnumProvider,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'label',
                description: t`The label for the secret key. If not provided, will use the current date and time.`,
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'empty',
                description: t`Whether to allow empty values.`,
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: String(false),
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`The value of the secret key to write.`,
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        callback: async (args, value) => {
            const outcome = await executeSecretWriteCommand({
                args,
                value,
                resolveSecretKey,
                getDefaultLabel: getLabel,
                writeSecret,
            });

            if (!outcome.ok) {
                if (!outcome.quiet) {
                    if (outcome.reason === 'missing_key') {
                        toastr.error(t`No secret key provided, and the key can't be resolved for the currently selected API type.`);
                    } else if (outcome.reason === 'invalid_key') {
                        toastr.error(t`Invalid secret key: ${outcome.key}`);
                    } else if (outcome.reason === 'missing_value') {
                        toastr.error(t`No value provided for the secret key: ${outcome.key}`);
                    } else if (outcome.reason === 'write_failed') {
                        toastr.error(t`Failed to write secret for the key: ${outcome.key}`);
                    }
                }
                return '';
            }

            if (!outcome.quiet) {
                toastr.success(t`Secret has been written for the key: ${outcome.key}`);
            }

            return outcome.id;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'secret-rename',
        helpString: t`Renames a secret key by ID.`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: t`Suppress toast message notifications.`,
                isRequired: false,
                defaultValue: String(false),
                typeList: [ARGUMENT_TYPE.BOOLEAN],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'key',
                description: t`The key to rename the secret in. If not provided, will use the currently active API secrets.`,
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: secretKeyEnumProvider,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'id',
                description: t`The ID of the secret to rename. If not provided, will rename the active secret.`,
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`The new label for the secret key.`,
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        callback: async (args, value) => {
            const quiet = isTrueBoolean(args?.quiet?.toString());
            const key = args?.key?.toString()?.trim() || resolveSecretKey();
            const id = args?.id?.toString()?.trim();

            if (!key) {
                if (!quiet) {
                    toastr.error(t`No secret key provided, and the key can't be resolved for the currently selected API type.`);
                }
                return '';
            }

            const secrets = Object.hasOwn(secret_state, key) ? secret_state[key] : undefined;
            if (!Array.isArray(secrets) || secrets.length === 0) {
                if (!quiet) {
                    toastr.error(t`No saved secrets found for the key: ${key}`);
                }
                return '';
            }

            const newLabel = value?.toString()?.trim();
            if (!newLabel) {
                if (!quiet) {
                    toastr.error(t`No new label provided for the secret key: ${key}`);
                }
                return '';
            }

            const savedSecret = id
                ? (secrets.find(s => s.id === id) ?? secrets.find(s => s.label === id))
                : secrets.find(s => s.active);
            if (!savedSecret) {
                if (!quiet) {
                    toastr.error(id
                        ? t`No secret found with ID: ${id} for the key: ${key}`
                        : t`No active secret found for the key: ${key}`);
                }
                return '';
            }

            // Rename the secret
            await renameSecret(key, savedSecret.id, newLabel);
            if (!quiet) {
                toastr.success(t`Secret with ID: ${savedSecret.id} has been renamed to "${newLabel}" for the key: ${key}`);
            }

            return savedSecret.id;
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'secret-read',
        aliases: ['secret-find', 'secret-get'],
        helpString: t`Reads a secret key by ID. If key exposure is disabled, this command will not work!`,
        returns: t`The value of the secret key.`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: t`Suppress toast message notifications.`,
                isRequired: false,
                defaultValue: String(false),
                typeList: [ARGUMENT_TYPE.BOOLEAN],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'key',
                description: t`The key to read the secret from. If not provided, will use the currently active API secrets.`,
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: secretKeyEnumProvider,
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: t`The ID or a label of the secret key to read. If not provided, will return the currently active secret value.`,
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
                enumProvider: secretIdEnumProvider,
            }),
        ],
        callback: async (args, value) => {
            const quiet = isTrueBoolean(args?.quiet?.toString());
            const key = args?.key?.toString()?.trim() || resolveSecretKey();
            const id = value?.toString()?.trim();

            if (!key) {
                if (!quiet) {
                    toastr.error(t`No secret key provided, and the key can't be resolved for the currently selected API type.`);
                }
                return '';
            }

            const secrets = Object.hasOwn(secret_state, key) ? secret_state[key] : undefined;
            if (!Array.isArray(secrets) || secrets.length === 0) {
                if (!quiet) {
                    toastr.error(t`No saved secrets found for the key: ${key}`);
                }
                return '';
            }

            const savedSecret = id
                ? (secrets.find(s => s.id === id) ?? secrets.find(s => s.label === id))
                : secrets.find(s => s.active);
            if (!savedSecret) {
                if (!quiet) {
                    toastr.error(id
                        ? t`No secret found with ID: ${id} for the key: ${key}`
                        : t`No active secret found for the key: ${key}`);
                }
                return '';
            }

            const secretValue = await findSecret(key, savedSecret.id);
            if (secretValue === null) {
                if (!quiet) {
                    toastr.error(t`Could not retrieve the secret value for key: ${key}. Key exposure might be disabled.`);
                }
                return '';
            }

            return secretValue;
        },
    }));
}

export async function initSecrets() {
    $('#viewSecrets').on('click', viewSecrets);
    $(document).on('click', '.manage-api-keys', async function () {
        const key = $(this).attr('data-key') || $(this).data('key');
        if (!key || !isValidSecretKey(key)) {
            console.error('Invalid key for manage-api-keys:', key);
            return;
        }
        await openKeyManagerDialog(key);
    });
    $(document).on('input', Object.values(INPUT_MAP).join(','), function () {
        const id = $(this).attr('id');
        const value = $(this).val();

        // Find the key based on the entered value
        for (const [key, inputSelector] of Object.entries(INPUT_MAP)) {
            if (!value || !this.matches(inputSelector)) {
                continue;
            }
            const secrets = secret_state[key];
            if (!Array.isArray(secrets)) {
                continue;
            }
            const secretMatch = secrets.find(secret => secret.id === value);
            if (secretMatch) {
                $(this).val('');
                const isManagedCustom = key === SECRET_KEYS.CUSTOM
                    && globalThis.Luker?.getContext?.()?.mainApi === 'openai'
                    && oai_settings.chat_completion_source === chat_completion_sources.CUSTOM
                    && Boolean(oai_settings.custom_provider_state?.active);
                if (isManagedCustom) {
                    void bindCustomCredential(key, secretMatch.id).catch(err => toastr.error(String(err?.message || err)));
                    return;
                }
                return rotateSecret(key, secretMatch.id);
            }
        }

        const warningElement = $(`[data-for="${id}"]`);
        warningElement.toggle(value.length > 0);
    });
    $('.openrouter_authorize').on('click', authorizeOpenRouter);
    $(document).on('click', '.openrouter_view_credits', async function (event) {
        event.preventDefault();
        const display = $(this).siblings('.openrouter_credits_display').first();
        display.text(t`Loading…`);
        try {
            const response = await fetch('/api/openrouter/credits', {
                method: 'POST',
                headers: getRequestHeaders(),
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const data = await response.json();
            if (typeof data.remaining !== 'number') {
                throw new Error('Invalid response');
            }
            display.text(`$${data.remaining.toFixed(2)}`);
        } catch (error) {
            console.error('Failed to fetch OpenRouter credits:', error);
            display.text('');
            toastr.error(t`Could not fetch OpenRouter credits. Please try again.`);
        }
    });

    const formatNanoGptNumber = (num, decimals = null) => {
        const number = Number(num);
        if (!Number.isFinite(number)) return decimals === null ? '0' : (0).toFixed(decimals);
        if (decimals !== null) return number.toFixed(decimals);
        if (number >= 1000000) return (number / 1000000).toFixed(1) + 'M';
        if (number >= 1000) return (number / 1000).toFixed(1) + 'K';
        return number.toString();
    };

    const createNanoGptCreditsPopup = (credits) => {
        const root = $('<div class="nanogpt-credits-popup"></div>');
        root.append($('<h3></h3>').text(t`NanoGPT Credits & Usage`));

        const rows = [
            [t`USD`, `$${formatNanoGptNumber(credits.usdBalance, 2)}`],
            [t`NANO`, formatNanoGptNumber(credits.nanoBalance, 3)],
        ];

        const addUsage = (label, usage, limit) => {
            if (usage) {
                rows.push([label, t`${formatNanoGptNumber(usage.used)} / ${formatNanoGptNumber(limit)} (${formatNanoGptNumber(usage.remaining)} left)`]);
            }
        };

        if (credits.subscription?.active) {
            const sub = credits.subscription;
            const subEndDate = sub.period?.currentPeriodEnd ? moment(sub.period.currentPeriodEnd).format('LL') : t`Unknown`;
            rows.push([t`Sub`, t`Active (until ${subEndDate})`]);
            addUsage(t`Tokens/wk`, sub.weekly_tokens, sub.limits?.weeklyInputTokens);
            addUsage(t`Tokens/day`, sub.daily_tokens, sub.limits?.dailyInputTokens);
            addUsage(t`Images/day`, sub.daily_images, sub.limits?.dailyImages);
        }

        for (const [label, value] of rows) {
            root.append($('<div></div>').text(label));
            root.append($('<div></div>').text(value));
        }

        return root;
    };

    $(document).on('click', '.nanogpt_view_credits', async function (event) {
        event.preventDefault();
        const display = $(this).siblings('.nanogpt_credits_display').first();
        display.empty().text(t`Loading…`);

        try {
            const response = await fetch('/api/nanogpt/credits', {
                method: 'POST',
                headers: getRequestHeaders(),
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const data = await response.json();

            const usdBalance = Number(data.usd_balance);
            const nanoBalance = Number(data.nano_balance);
            if (!Number.isFinite(usdBalance) || !Number.isFinite(nanoBalance)) {
                throw new Error('Invalid response');
            }

            let balances = [`$${formatNanoGptNumber(usdBalance, 2)}`];
            if (nanoBalance > 0) {
                balances.push(`${formatNanoGptNumber(nanoBalance, 3)} NANO`);
            }
            let shortInlineText = balances.join(' | ');

            if (data.subscription?.active) {
                shortInlineText += ` | ${t`Sub Active`}`;
            }

            display.empty().text(shortInlineText + ' ');

            const infoBtn = $('<i class="fa-solid fa-circle-info cursor-pointer nanogpt_info_btn"></i>');
            infoBtn.attr('title', t`View details`);
            infoBtn.data('credits', {
                usdBalance,
                nanoBalance,
                subscription: data.subscription,
            });
            display.append(infoBtn);
        } catch (error) {
            console.error('Failed to fetch NanoGPT credits:', error);
            display.empty().text('');
            toastr.error(t`Could not fetch NanoGPT credits. Please try again.`);
        }
    });

    $(document).on('click', '.nanogpt_info_btn', async function () {
        const credits = $(this).data('credits');
        if (credits) {
            await callGenericPopup(createNanoGptCreditsPopup(credits), POPUP_TYPE.TEXT);
        }
    });
    registerSecretSlashCommands();
}
