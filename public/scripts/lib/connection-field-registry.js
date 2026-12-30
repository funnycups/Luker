// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical declarative registry for Chat Completion provider connection fields.
 *
 * Pure module with zero DOM/browser boot dependencies so profile normalization,
 * profile resolution, slash commands, preset field metadata, and isolated
 * extension request builders all read from one source of truth.
 */

import { chat_completion_sources } from './openai-streaming-reply.js';

export const ZAI_ENDPOINT = Object.freeze({
    COMMON: 'common',
    CODING: 'coding',
});

export const POLLINATIONS_ENDPOINT = Object.freeze({
    AUTHENTICATED: 'authenticated',
    ANONYMOUS: 'anonymous',
});

export const SILICONFLOW_ENDPOINT = Object.freeze({
    GLOBAL: 'global',
    CN: 'cn',
});

export const MINIMAX_ENDPOINT = Object.freeze({
    GLOBAL: 'global',
    CN: 'cn',
});

export const DEFAULT_VERTEXAI_REGION = 'us-central1';
export const DEFAULT_VERTEXAI_AUTH_MODE = 'express';
export const DEFAULT_AZURE_API_VERSION = '2024-02-15-preview';
export const DEFAULT_RESPONSES_AUTH_MODE = 'api_key';

/**
 * Authoritative mapping from every `chat_completion_sources` value to its
 * `oai_settings` model setting key.
 * @type {Readonly<Record<string, string>>}
 */
export const CHAT_SOURCE_MODEL_FIELDS = Object.freeze({
    [chat_completion_sources.OPENAI]: 'openai_model',
    [chat_completion_sources.CLAUDE]: 'claude_model',
    [chat_completion_sources.OPENROUTER]: 'openrouter_model',
    [chat_completion_sources.AI21]: 'ai21_model',
    [chat_completion_sources.MAKERSUITE]: 'google_model',
    [chat_completion_sources.VERTEXAI]: 'vertexai_model',
    [chat_completion_sources.MISTRALAI]: 'mistralai_model',
    [chat_completion_sources.CUSTOM]: 'custom_model',
    [chat_completion_sources.OPENAI_RESPONSES]: 'openai_responses_model',
    [chat_completion_sources.COHERE]: 'cohere_model',
    [chat_completion_sources.PERPLEXITY]: 'perplexity_model',
    [chat_completion_sources.GROQ]: 'groq_model',
    [chat_completion_sources.ELECTRONHUB]: 'electronhub_model',
    [chat_completion_sources.CHUTES]: 'chutes_model',
    [chat_completion_sources.NANOGPT]: 'nanogpt_model',
    [chat_completion_sources.DEEPSEEK]: 'deepseek_model',
    [chat_completion_sources.AIMLAPI]: 'aimlapi_model',
    [chat_completion_sources.XAI]: 'xai_model',
    [chat_completion_sources.POLLINATIONS]: 'pollinations_model',
    [chat_completion_sources.MOONSHOT]: 'moonshot_model',
    [chat_completion_sources.FIREWORKS]: 'fireworks_model',
    [chat_completion_sources.AZURE_OPENAI]: 'azure_openai_model',
    [chat_completion_sources.ZAI]: 'zai_model',
    [chat_completion_sources.SILICONFLOW]: 'siliconflow_model',
    [chat_completion_sources.WORKERS_AI]: 'workers_ai_model',
    [chat_completion_sources.MINIMAX]: 'minimax_model',
});

/**
 * Authoritative mapping from every `chat_completion_sources` value to the DOM
 * control ID used by `/model` and connection profile switching.
 * @type {Readonly<Record<string, string>>}
 */
export const CHAT_SOURCE_MODEL_CONTROL_IDS = Object.freeze({
    [chat_completion_sources.OPENAI]: 'model_openai_select',
    [chat_completion_sources.OPENAI_RESPONSES]: 'model_responses_select',
    [chat_completion_sources.CLAUDE]: 'model_claude_select',
    [chat_completion_sources.OPENROUTER]: 'model_openrouter_select',
    [chat_completion_sources.AI21]: 'model_ai21_select',
    [chat_completion_sources.MAKERSUITE]: 'model_google_select',
    [chat_completion_sources.VERTEXAI]: 'model_vertexai_select',
    [chat_completion_sources.MISTRALAI]: 'model_mistralai_select',
    [chat_completion_sources.CUSTOM]: 'custom_model_id',
    [chat_completion_sources.COHERE]: 'model_cohere_select',
    [chat_completion_sources.PERPLEXITY]: 'model_perplexity_select',
    [chat_completion_sources.GROQ]: 'model_groq_select',
    [chat_completion_sources.CHUTES]: 'model_chutes_select',
    [chat_completion_sources.SILICONFLOW]: 'model_siliconflow_select',
    [chat_completion_sources.MINIMAX]: 'model_minimax_select',
    [chat_completion_sources.ELECTRONHUB]: 'model_electronhub_select',
    [chat_completion_sources.NANOGPT]: 'model_nanogpt_select',
    [chat_completion_sources.DEEPSEEK]: 'model_deepseek_select',
    [chat_completion_sources.AIMLAPI]: 'model_aimlapi_select',
    [chat_completion_sources.XAI]: 'model_xai_select',
    [chat_completion_sources.POLLINATIONS]: 'model_pollinations_select',
    [chat_completion_sources.MOONSHOT]: 'model_moonshot_select',
    [chat_completion_sources.FIREWORKS]: 'model_fireworks_select',
    [chat_completion_sources.AZURE_OPENAI]: 'azure_openai_model',
    [chat_completion_sources.ZAI]: 'model_zai_select',
    [chat_completion_sources.WORKERS_AI]: 'model_workers_ai_select',
});

/**
 * Chat Completion sources that use dedicated URL fields instead of generic `base_url`
 * (`azure_base_url` for Azure OpenAI, `custom_url` for Custom, `responses_url` for OpenAI Responses).
 * @type {ReadonlySet<string>}
 */
export const BASE_URL_UNSUPPORTED_CHAT_SOURCES = Object.freeze(new Set([
    chat_completion_sources.AZURE_OPENAI,
    chat_completion_sources.CUSTOM,
    chat_completion_sources.OPENAI_RESPONSES,
]));

/**
 * Authoritative list of all HTTP cloud Chat Completion sources supporting `base_url`
 * (and legacy `reverse_proxy`) endpoint overrides.
 * @type {readonly string[]}
 */
export const BASE_URL_SUPPORTED_CHAT_SOURCES = Object.freeze(
    Object.values(chat_completion_sources).filter((source) => !BASE_URL_UNSUPPORTED_CHAT_SOURCES.has(source)),
);

/**
 * Returns whether a Chat Completion source accepts generic `base_url` / `reverse_proxy` overrides.
 * @param {unknown} source
 * @returns {boolean}
 */
export function supportsBaseUrlOverride(source) {
    const normalized = String(source || '').trim();
    return Boolean(normalized) && BASE_URL_SUPPORTED_CHAT_SOURCES.includes(normalized);
}

/**
 * Returns whether the given Chat Completion settings target a custom endpoint
 * rather than the provider's official default endpoint.
 * @param {Record<string, any> | null | undefined} settings
 * @returns {boolean}
 */
export function hasCustomChatEndpoint(settings) {
    const source = String(settings?.chat_completion_source || '').trim();
    if (!source) {
        return false;
    }
    if (source === chat_completion_sources.CUSTOM) {
        return true;
    }
    if (source === chat_completion_sources.OPENAI_RESPONSES) {
        return Boolean(String(settings?.responses_url || '').trim());
    }
    return supportsBaseUrlOverride(source)
        && Boolean(String(settings?.reverse_proxy || '').trim() || String(settings?.base_url || '').trim());
}

/**
 * Authoritative mapping from `/api` command aliases to `chat_completion_sources`.
 * @type {Readonly<Record<string, string>>}
 */
export const API_ALIAS_TO_CHAT_SOURCE = Object.freeze({
    oai: chat_completion_sources.OPENAI,
    google: chat_completion_sources.MAKERSUITE,
    ...Object.fromEntries(
        Object.values(chat_completion_sources).map((source) => [source, source]),
    ),
});

/**
 * Resolve a `chat_completion_sources` value from a profile `api` alias.
 * @param {unknown} value
 * @param {{ connectApiMap?: Record<string, any>, fallbackSource?: string }} [options]
 * @returns {string}
 */
export function resolveChatSourceFromAlias(value, { connectApiMap = null, fallbackSource = '' } = {}) {
    const normalized = String(value || '').trim().toLowerCase();
    if (!normalized) {
        return String(fallbackSource || '').trim();
    }

    if (Object.hasOwn(API_ALIAS_TO_CHAT_SOURCE, normalized)) {
        return API_ALIAS_TO_CHAT_SOURCE[normalized];
    }

    if (connectApiMap && typeof connectApiMap === 'object') {
        const mapEntry = Object.entries(connectApiMap)
            .find(([alias]) => String(alias || '').toLowerCase() === normalized)?.[1];
        if (mapEntry?.selected === 'openai' && mapEntry?.source) {
            return String(mapEntry.source);
        }
    }

    return String(fallbackSource || '').trim();
}

/**
 * Declarative per-source `api-url` field specifications for Chat Completion providers.
 * @typedef {object} ChatSourceApiUrlFieldSpec
 * @property {string} settingKey
 * @property {string} selector
 * @property {string} defaultValue
 * @property {readonly string[] | null} allowedValues
 * @property {boolean} skipReconnectOnQuietInput
 * @property {string} label
 */

/** @type {Readonly<Record<string, Readonly<ChatSourceApiUrlFieldSpec>>>} */
export const CHAT_SOURCE_API_URL_FIELDS = Object.freeze({
    [chat_completion_sources.CUSTOM]: Object.freeze({
        settingKey: 'custom_url',
        selector: '#custom_api_url_text',
        defaultValue: '',
        allowedValues: null,
        skipReconnectOnQuietInput: false,
        label: 'Custom OpenAI API',
    }),
    [chat_completion_sources.OPENAI_RESPONSES]: Object.freeze({
        settingKey: 'responses_url',
        selector: '#responses_url_text',
        defaultValue: '',
        allowedValues: null,
        skipReconnectOnQuietInput: false,
        label: 'OpenAI Responses API',
    }),
    [chat_completion_sources.ZAI]: Object.freeze({
        settingKey: 'zai_endpoint',
        selector: '#zai_endpoint',
        defaultValue: ZAI_ENDPOINT.COMMON,
        allowedValues: Object.freeze(Object.values(ZAI_ENDPOINT)),
        skipReconnectOnQuietInput: false,
        label: 'Z.AI',
    }),
    [chat_completion_sources.SILICONFLOW]: Object.freeze({
        settingKey: 'siliconflow_endpoint',
        selector: '#siliconflow_endpoint',
        defaultValue: SILICONFLOW_ENDPOINT.GLOBAL,
        allowedValues: Object.freeze(Object.values(SILICONFLOW_ENDPOINT)),
        skipReconnectOnQuietInput: false,
        label: 'SiliconFlow',
    }),
    [chat_completion_sources.MINIMAX]: Object.freeze({
        settingKey: 'minimax_endpoint',
        selector: '#minimax_endpoint',
        defaultValue: MINIMAX_ENDPOINT.GLOBAL,
        allowedValues: Object.freeze(Object.values(MINIMAX_ENDPOINT)),
        skipReconnectOnQuietInput: false,
        label: 'MiniMax',
    }),
    [chat_completion_sources.VERTEXAI]: Object.freeze({
        settingKey: 'vertexai_region',
        selector: '#vertexai_region',
        defaultValue: DEFAULT_VERTEXAI_REGION,
        allowedValues: null,
        skipReconnectOnQuietInput: false,
        label: 'VertexAI',
    }),
    [chat_completion_sources.POLLINATIONS]: Object.freeze({
        settingKey: 'pollinations_endpoint',
        selector: '#pollinations_endpoint',
        defaultValue: POLLINATIONS_ENDPOINT.AUTHENTICATED,
        allowedValues: Object.freeze(Object.values(POLLINATIONS_ENDPOINT)),
        skipReconnectOnQuietInput: true,
        label: 'Pollinations API',
    }),
});

/** @type {readonly string[]} */
export const API_URL_SETTING_FIELDS = Object.freeze(
    Object.values(CHAT_SOURCE_API_URL_FIELDS).map((spec) => spec.settingKey),
);

/**
 * Declarative provider-specific Chat Completion connection fields stored directly
 * on `cc` profiles alongside `api-url` and `base-url`.
 *
 * `vertexai-auth-mode` is ordered first because `resolveSecretKey()` depends on it
 * when `/secret-id` activates the Vertex AI credential.
 *
 * @typedef {object} ProviderConnectionFieldSpec
 * @property {string} profileKey
 * @property {string} settingKey
 * @property {string} selector
 * @property {'string'|'boolean'} type
 * @property {string|boolean} defaultValue
 * @property {string} source
 * @property {'input'|'change'} domEvent
 */

/** @type {readonly Readonly<ProviderConnectionFieldSpec>[]} */
export const CHAT_PROVIDER_CONNECTION_FIELDS = Object.freeze([
    Object.freeze({
        profileKey: 'vertexai-auth-mode',
        settingKey: 'vertexai_auth_mode',
        selector: '#vertexai_auth_mode',
        type: 'string',
        defaultValue: DEFAULT_VERTEXAI_AUTH_MODE,
        source: chat_completion_sources.VERTEXAI,
        domEvent: 'change',
    }),
    Object.freeze({
        profileKey: 'responses-auth',
        settingKey: 'responses_auth',
        selector: '#responses_auth_mode',
        type: 'string',
        defaultValue: DEFAULT_RESPONSES_AUTH_MODE,
        source: chat_completion_sources.OPENAI_RESPONSES,
        domEvent: 'change',
    }),
    Object.freeze({
        profileKey: 'vertexai-express-project-id',
        settingKey: 'vertexai_express_project_id',
        selector: '#vertexai_express_project_id',
        type: 'string',
        defaultValue: '',
        source: chat_completion_sources.VERTEXAI,
        domEvent: 'input',
    }),
    Object.freeze({
        profileKey: 'azure-base-url',
        settingKey: 'azure_base_url',
        selector: '#azure_base_url',
        type: 'string',
        defaultValue: '',
        source: chat_completion_sources.AZURE_OPENAI,
        domEvent: 'input',
    }),
    Object.freeze({
        profileKey: 'azure-deployment-name',
        settingKey: 'azure_deployment_name',
        selector: '#azure_deployment_name',
        type: 'string',
        defaultValue: '',
        source: chat_completion_sources.AZURE_OPENAI,
        domEvent: 'input',
    }),
    Object.freeze({
        profileKey: 'azure-api-version',
        settingKey: 'azure_api_version',
        selector: '#azure_api_version',
        type: 'string',
        defaultValue: DEFAULT_AZURE_API_VERSION,
        source: chat_completion_sources.AZURE_OPENAI,
        domEvent: 'change',
    }),
    Object.freeze({
        profileKey: 'workers-ai-account-id',
        settingKey: 'workers_ai_account_id',
        selector: '#workers_ai_account_id',
        type: 'string',
        defaultValue: '',
        source: chat_completion_sources.WORKERS_AI,
        domEvent: 'input',
    }),
    Object.freeze({
        profileKey: 'nanogpt-provider',
        settingKey: 'nanogpt_provider',
        selector: '#nanogpt_provider',
        type: 'string',
        defaultValue: '',
        source: chat_completion_sources.NANOGPT,
        domEvent: 'change',
    }),
    Object.freeze({
        profileKey: 'nanogpt-payg-override',
        settingKey: 'nanogpt_payg_override',
        selector: '#nanogpt_payg_override',
        type: 'boolean',
        defaultValue: false,
        source: chat_completion_sources.NANOGPT,
        domEvent: 'input',
    }),
]);

/** @type {readonly string[]} */
export const CHAT_PROVIDER_CONNECTION_PROFILE_KEYS = Object.freeze(
    CHAT_PROVIDER_CONNECTION_FIELDS.map((spec) => spec.profileKey),
);

/** @type {readonly string[]} */
export const CHAT_PROVIDER_CONNECTION_SETTING_KEYS = Object.freeze(
    CHAT_PROVIDER_CONNECTION_FIELDS.map((spec) => spec.settingKey),
);

/** @type {Readonly<Record<string, Readonly<ProviderConnectionFieldSpec>>>} */
export const CHAT_PROVIDER_CONNECTION_FIELD_BY_PROFILE_KEY = Object.freeze(
    Object.fromEntries(CHAT_PROVIDER_CONNECTION_FIELDS.map((spec) => [spec.profileKey, spec])),
);

function parseRegistryBoolean(value, fallback) {
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = String(value ?? '').trim().toLowerCase();
    if (!normalized) {
        return fallback;
    }
    if (['true', '1', 'yes', 'on'].includes(normalized)) {
        return true;
    }
    if (['false', '0', 'no', 'off'].includes(normalized)) {
        return false;
    }
    return fallback;
}

/**
 * Resolve every provider `api-url` setting key to its canonical default,
 * overriding only the active `source`'s key when `rawApiUrl` is non-empty.
 * This guarantees isolated requests and profile switches never inherit a stale
 * relay URL (such as `responses_url` or `custom_url`) from active `oai_settings`.
 *
 * @param {string} source
 * @param {unknown} rawApiUrl
 * @returns {Record<string, string>}
 */
export function resolveApiUrlSettingsOverrides(source, rawApiUrl) {
    const overrides = {};
    for (const spec of Object.values(CHAT_SOURCE_API_URL_FIELDS)) {
        overrides[spec.settingKey] = spec.defaultValue;
    }
    const trimmedUrl = String(rawApiUrl ?? '').trim();
    const activeSpec = CHAT_SOURCE_API_URL_FIELDS[String(source || '').trim()];
    if (activeSpec && trimmedUrl) {
        overrides[activeSpec.settingKey] = trimmedUrl;
    }
    return overrides;
}

/**
 * Resolve all provider-specific connection fields from a profile, resetting
 * fields belonging to other providers (or unset fields) to canonical defaults.
 *
 * @param {Record<string, any> | null | undefined} profile
 * @param {string} [source]
 * @returns {Record<string, string|boolean>}
 */
export function resolveProviderConnectionSettingsOverrides(profile, source = '') {
    const src = profile && typeof profile === 'object' ? profile : {};
    const resolvedSource = String(source || '').trim();
    const overrides = {};

    for (const spec of CHAT_PROVIDER_CONNECTION_FIELDS) {
        const sourceMatches = !resolvedSource || spec.source === resolvedSource;
        const hasValue = sourceMatches
            && Object.hasOwn(src, spec.profileKey)
            && src[spec.profileKey] !== undefined
            && src[spec.profileKey] !== null;

        if (!hasValue) {
            overrides[spec.settingKey] = spec.defaultValue;
            continue;
        }

        if (spec.type === 'boolean') {
            overrides[spec.settingKey] = parseRegistryBoolean(src[spec.profileKey], Boolean(spec.defaultValue));
        } else {
            const trimmed = String(src[spec.profileKey]).trim();
            overrides[spec.settingKey] = trimmed || String(spec.defaultValue);
        }
    }

    return overrides;
}
