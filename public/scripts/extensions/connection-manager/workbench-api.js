// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import {
    EMBED_MODE,
    RERANK_MODE,
    EMBEDDING_SOURCE_DEFS,
    RERANK_SOURCE_DEFS,
    normalizeEmbedRerankProfile,
} from './embed-rerank-core.js';
import { setProfileResponsesAuth } from '../../lib/chatgpt-plan.js';
import {
    CC_PROFILE_DEFAULTS,
    clampMaxRetries,
    clampPlainTextRetryAttempts,
    clampRequestTimeout,
    clampRpmLimit,
    normalizeNetworkProxyUrl,
    parseProfileBoolean,
    resolveLegacyProxyEntry,
} from './profile-normalization.js';
import { normalizeCustomEndpoint, validateCustomSnapshot } from '../../custom-connection.js';
import {
    getProfileCustomConnection,
    reconcileCustomCredential,
    resolveLegacyCustomConnection,
} from '../../custom-providers.js';
import { getNanoGptDefaultApiUrl } from '../../lib/provider-host-config.js';
import { formatSecretSummaryLabel } from '../../lib/secrets-core.js';

export { resolveLegacyProxyEntry };

const NONE_PROFILE_NAME = '<None>';

const EXCLUDED_QUICK_SOURCES = new Set([
    'azure_openai',
    'vertexai',
    'workers_ai',
]);

const CHAT_NO_MODEL_LIST_SOURCES = new Set([
    'perplexity',
    'ai21',
    'minimax',
]);

const EMBED_NO_MODEL_LIST_SOURCES = new Set([
    'transformers',
    'nomicai',
    'koboldcpp',
]);

const DEFAULT_SECRET_KEYS = Object.freeze({
    OPENAI: 'api_key_openai',
    OPENAI_RESPONSES: 'api_key_openai_responses',
    CLAUDE: 'api_key_claude',
    OPENROUTER: 'api_key_openrouter',
    AI21: 'api_key_ai21',
    MAKERSUITE: 'api_key_makersuite',
    MISTRALAI: 'api_key_mistralai',
    CUSTOM: 'api_key_custom',
    COHERE: 'api_key_cohere',
    PERPLEXITY: 'api_key_perplexity',
    GROQ: 'api_key_groq',
    CHUTES: 'api_key_chutes',
    ELECTRONHUB: 'api_key_electronhub',
    NANOGPT: 'api_key_nanogpt',
    DEEPSEEK: 'api_key_deepseek',
    AIMLAPI: 'api_key_aimlapi',
    XAI: 'api_key_xai',
    POLLINATIONS: 'api_key_pollinations',
    MOONSHOT: 'api_key_moonshot',
    FIREWORKS: 'api_key_fireworks',
    ZAI: 'api_key_zai',
    SILICONFLOW: 'api_key_siliconflow',
    MINIMAX: 'api_key_minimax',
    TOGETHERAI: 'api_key_togetherai',
    JINA: 'api_key_jina',
    NOMICAI: 'api_key_nomicai',
});

const CHAT_QUICK_PROVIDER_SPECS = [
    {
        id: 'openai',
        label: 'OpenAI',
        secretKeyName: 'OPENAI',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.openai.com/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'custom',
        label: 'Custom (OpenAI-compatible)',
        secretKeyName: 'CUSTOM',
        supportsUrlOverride: true,
        requiresUrl: true,
        defaultUrl: '',
        requiresKey: false,
        urlProfileField: 'api-url',
        probeUrlField: 'custom_url',
    },
    {
        id: 'openai_responses',
        label: 'OpenAI Responses',
        secretKeyName: 'OPENAI_RESPONSES',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.openai.com/v1',
        requiresKey: false,
        urlProfileField: 'api-url',
        probeUrlField: 'responses_url',
    },
    {
        id: 'claude',
        label: 'Claude',
        secretKeyName: 'CLAUDE',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.anthropic.com/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'makersuite',
        label: 'Google AI Studio',
        secretKeyName: 'MAKERSUITE',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://generativelanguage.googleapis.com',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'deepseek',
        label: 'DeepSeek',
        secretKeyName: 'DEEPSEEK',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.deepseek.com',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'openrouter',
        label: 'OpenRouter',
        secretKeyName: 'OPENROUTER',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://openrouter.ai/api/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'xai',
        label: 'xAI (Grok)',
        secretKeyName: 'XAI',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.x.ai/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'mistralai',
        label: 'MistralAI',
        secretKeyName: 'MISTRALAI',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.mistral.ai/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'groq',
        label: 'Groq',
        secretKeyName: 'GROQ',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.groq.com/openai/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'moonshot',
        label: 'Moonshot AI',
        secretKeyName: 'MOONSHOT',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.moonshot.ai/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'cohere',
        label: 'Cohere',
        secretKeyName: 'COHERE',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.cohere.ai/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'siliconflow',
        label: 'SiliconFlow',
        secretKeyName: 'SILICONFLOW',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.siliconflow.com/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'chutes',
        label: 'Chutes',
        secretKeyName: 'CHUTES',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://llm.chutes.ai/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'electronhub',
        label: 'Electron Hub',
        secretKeyName: 'ELECTRONHUB',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.electronhub.ai/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'nanogpt',
        label: 'NanoGPT',
        secretKeyName: 'NANOGPT',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: '',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'fireworks',
        label: 'Fireworks AI',
        secretKeyName: 'FIREWORKS',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.fireworks.ai/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'aimlapi',
        label: 'AI/ML API',
        secretKeyName: 'AIMLAPI',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.aimlapi.com/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'pollinations',
        label: 'Pollinations',
        secretKeyName: 'POLLINATIONS',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://gen.pollinations.ai/text',
        requiresKey: false,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'zai',
        label: 'Z.AI (GLM)',
        secretKeyName: 'ZAI',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.z.ai/api/paas/v4',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'minimax',
        label: 'MiniMax',
        secretKeyName: 'MINIMAX',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.minimax.io/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'perplexity',
        label: 'Perplexity',
        secretKeyName: 'PERPLEXITY',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.perplexity.ai',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
    {
        id: 'ai21',
        label: 'AI21',
        secretKeyName: 'AI21',
        supportsUrlOverride: true,
        requiresUrl: false,
        defaultUrl: 'https://api.ai21.com/studio/v1',
        requiresKey: true,
        urlProfileField: 'base-url',
        probeUrlField: 'base_url',
    },
];

const EMBED_DEFAULT_URLS = {
    openai: 'https://api.openai.com/v1',
    cohere: 'https://api.cohere.com/v1',
    jina: 'https://api.jina.ai/v1',
    mistral: 'https://api.mistral.ai/v1',
    nomicai: 'https://api-atlas.nomic.ai/v1',
    togetherai: 'https://api.together.xyz/v1',
    openrouter: 'https://openrouter.ai/api/v1',
    electronhub: 'https://api.electronhub.ai/v1',
    chutes: 'https://api.chutes.ai',
    siliconflow: 'https://api.siliconflow.com/v1',
    palm: 'https://generativelanguage.googleapis.com',
};

const RERANK_DEFAULT_URLS = {
    cohere: 'https://api.cohere.com/v1',
    jina: 'https://api.jina.ai/v1',
};

function getWebLlmEmbeddingModelsDefault() {
    if (typeof globalThis.Luker?.llm?.getEmbeddingModels !== 'function') {
        throw new Error('WebLLM is not available.');
    }
    return globalThis.Luker.llm.getEmbeddingModels().map((model) => ({
        id: String(model?.id || ''),
        name: String(model?.toString?.() || model?.id || ''),
    }));
}

function buildQuickCatalog(mode, secretKeys, getNanoGptDefaultUrl = getNanoGptDefaultApiUrl) {
    const nanogptDefaultUrl = String(getNanoGptDefaultUrl?.() || '').trim();
    if (mode === 'chat') {
        return CHAT_QUICK_PROVIDER_SPECS
            .filter((entry) => !EXCLUDED_QUICK_SOURCES.has(entry.id))
            .map((entry) => ({
                id: entry.id,
                label: entry.label,
                ...(entry.id === 'openai_responses' ? { supportsChatGPTPlan: true } : {}),
                secretKey: secretKeys[entry.secretKeyName] || null,
                supportsUrlOverride: entry.supportsUrlOverride,
                requiresUrl: entry.requiresUrl,
                defaultUrl: entry.id === 'nanogpt' ? nanogptDefaultUrl : entry.defaultUrl,
                requiresKey: entry.requiresKey,
                supportsModelList: !CHAT_NO_MODEL_LIST_SOURCES.has(entry.id),
                defaultModel: '',
                needsModel: true,
            }));
    }

    if (mode === EMBED_MODE || mode === RERANK_MODE) {
        const defs = mode === EMBED_MODE ? EMBEDDING_SOURCE_DEFS : RERANK_SOURCE_DEFS;
        const defaultUrls = mode === EMBED_MODE ? EMBED_DEFAULT_URLS : RERANK_DEFAULT_URLS;
        return defs
            .filter((def) => !EXCLUDED_QUICK_SOURCES.has(def.id))
            .map((def) => ({
                id: def.id,
                label: def.label,
                secretKey: def.secretKey ?? null,
                supportsUrlOverride: Boolean(def.needsUrl || def.urlOptional),
                requiresUrl: Boolean(def.needsUrl && !def.urlOptional),
                defaultUrl: mode === EMBED_MODE && def.id === 'nanogpt'
                    ? nanogptDefaultUrl
                    : (defaultUrls[def.id] || ''),
                requiresKey: Boolean(def.needsKey),
                supportsModelList: mode === EMBED_MODE ? !EMBED_NO_MODEL_LIST_SOURCES.has(def.id) : true,
                defaultModel: String(def.defaultModel || ''),
                needsModel: Boolean(def.needsModel),
            }));
    }

    return [];
}

function ensureConnectionManagerSettings(getSettings) {
    const settings = getSettings?.();
    if (!settings || typeof settings !== 'object') {
        throw new Error('Connection Manager settings are unavailable.');
    }
    if (!Array.isArray(settings.profiles)) {
        settings.profiles = [];
    }
    return settings;
}

function validateHttpUrlWithoutCredentials(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return {
            ok: false,
            code: 'invalid_url',
            error: 'Server URL must be a valid HTTP or HTTPS URL.',
        };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
            ok: false,
            code: 'invalid_url',
            error: 'Server URL must use http or https.',
        };
    }
    if (parsed.username || parsed.password) {
        return {
            ok: false,
            code: 'url_credentials_forbidden',
            error: 'Server URL must not contain embedded credentials.',
        };
    }
    return { ok: true };
}

export function isHttpUrl(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return false;
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

function resolveExistingChatHttpUrl(profile, legacyProxyUrl = '') {
    const rawBaseUrl = String(profile?.['base-url'] || '').trim();
    if (isHttpUrl(rawBaseUrl)) return rawBaseUrl;
    const rawApiUrl = String(profile?.['api-url'] || '').trim();
    if (isHttpUrl(rawApiUrl)) return rawApiUrl;
    const rawCustomField = String(profile?.custom_url || '').trim();
    if (profile?.api === 'custom' && isHttpUrl(rawCustomField)) return rawCustomField;
    const rawCustomUrl = String(profile?.['custom-connection']?.settings?.custom_url || '').trim();
    if (profile?.api === 'custom' && isHttpUrl(rawCustomUrl)) return rawCustomUrl;
    const cleanLegacy = String(legacyProxyUrl || '').trim();
    if (isHttpUrl(cleanLegacy)) return cleanLegacy;
    return '';
}

function buildLegacyCustomProfileSnapshot(profile, existingHttpUrl = '') {
    const rawPost = String(profile?.['prompt-post-processing'] ?? profile?.custom_prompt_post_processing ?? '').trim();
    const normalizedPost = rawPost === 'none' ? '' : rawPost;
    const oldSecretId = String(profile?.['secret-id'] || '').trim() || null;
    const manualBaselineSettings = {
        custom_url: String(existingHttpUrl || profile?.['api-url'] || profile?.custom_url || ''),
        custom_model: String(profile?.model ?? profile?.custom_model ?? ''),
        custom_include_headers: String(profile?.['custom-include-headers'] ?? profile?.custom_include_headers ?? ''),
        custom_include_body: String(profile?.['custom-include-body'] ?? profile?.custom_include_body ?? ''),
        custom_exclude_body: String(profile?.['custom-exclude-body'] ?? profile?.custom_exclude_body ?? ''),
        custom_prompt_post_processing: normalizedPost,
        custom_provider_state: {
            version: 1,
            active: {
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: { mode: 'legacy-custom', id: oldSecretId },
            },
            manual: null,
            drafts: {},
        },
    };
    return resolveLegacyCustomConnection(manualBaselineSettings, profile, {}, oldSecretId);
}

/**
 * 序列化对外暴露的连接配置摘要（覆盖 cc / embed / rerank，绝不暴露明文 API Key、proxy-password 或 secret-id）。
 * 对 `cc` 连接只回显真正的 HTTP(S) 自定义地址（优先 `base-url`，其次 HTTP `api-url`，再其次旧 `proxy-url`），
 * 过滤掉如 `cn` / `coding` / `anonymous` 等内置端点枚举令牌。
 *
 * @param {Record<string, any>} profile
 * @param {Record<string, any> | null} [settings]
 * @param {{ resolvedMode?: string, proxyPresets?: any[] | null }} [options]
 */
export function serializePublicProfile(profile, settings = null, { resolvedMode = '', proxyPresets = null } = {}) {
    const selectedId = String(settings?.selectedProfile || '');
    const auxiliaryName = String(settings?.auxiliaryProfile || '').trim();
    const id = String(profile?.id || '');
    const name = String(profile?.name || '').trim();
    const fallbackMode = resolveEntryMode(profile);
    const mode = resolvedMode || (fallbackMode === 'chat' ? 'cc' : fallbackMode);
    const api = String(profile?.api || profile?.source || '').trim();
    const source = String(profile?.source || profile?.api || '').trim();
    const model = String(profile?.model || '').trim();
    const isChatMode = mode === 'cc' || mode === 'tc';
    const isCc = mode === 'cc';
    const isResponses = isCc && api === 'openai_responses';
    const usesPlan = isResponses && profile['responses-auth'] === 'chatgpt';
    const legacyProxy = isChatMode ? resolveLegacyProxyEntry(profile, proxyPresets) : { url: '', password: '' };
    const apiUrl = isChatMode
        ? resolveExistingChatHttpUrl(profile, legacyProxy.url)
        : (isHttpUrl(profile?.['api-url']) ? String(profile['api-url']).trim() : '');
    const customCred = profile?.['custom-connection']?.credential;
    const hasCustomSnapshotSecret = api === 'custom' && Boolean(
        customCred?.mode === 'reference'
        || (customCred?.mode === 'legacy-custom' && customCred.id),
    );
    const hasSecret = Boolean(
        String(profile?.['secret-id'] || '').trim()
        || String(profile?.['proxy-password'] || '').trim()
        || (isChatMode && String(legacyProxy.password || '').trim())
        || hasCustomSnapshotSecret,
    );
    return {
        id,
        name,
        mode,
        api,
        source,
        ...(isResponses ? { responsesAuth: usesPlan ? 'chatgpt' : 'api_key' } : {}),
        apiUrl: usesPlan ? '' : apiUrl,
        model,
        hasSecret: !usesPlan && hasSecret,
        isMain: isChatMode && Boolean(id) && id === selectedId,
        isAuxiliary: isChatMode && Boolean(name) && name === auxiliaryName,
        plainTextFunctionCalling: isCc ? (parseProfileBoolean(profile?.['function-calling-plain-text']) ?? false) : false,
        plainTextErrorRetry: isCc ? (parseProfileBoolean(profile?.['function-calling-plain-text-error-retry']) ?? false) : false,
        plainTextRetryMaxAttempts: isCc ? clampPlainTextRetryAttempts(profile?.['function-calling-plain-text-error-retry-max-attempts']) : 3,
        rpmLimit: isChatMode ? clampRpmLimit(profile?.['rpm-limit']) : 0,
        maxRequestRetries: isChatMode ? clampMaxRetries(profile?.['max-request-retries']) : 0,
        requestTimeout: isChatMode ? clampRequestTimeout(profile?.['request-timeout']) : 0,
        networkProxy: isCc && !usesPlan ? String(profile?.['network-proxy'] || '').trim() : '',
    };
}

function resolveEntryMode(profile) {
    const explicit = String(profile?.mode || '').trim().toLowerCase();
    if (explicit === EMBED_MODE || explicit === RERANK_MODE || explicit === 'cc' || explicit === 'tc') {
        return explicit;
    }
    return 'chat';
}

function profileMatchesMode(profile, mode) {
    const entryMode = resolveEntryMode(profile);
    if (mode === 'chat') {
        return entryMode !== EMBED_MODE && entryMode !== RERANK_MODE;
    }
    return entryMode === mode;
}

async function trySaveSettings(saveSettings) {
    try {
        const saved = await saveSettings();
        if (!saved?.ok) {
            return { ok: false, error: 'Failed to save settings.' };
        }
        return { ok: true };
    } catch (error) {
        return { ok: false, error: String(error?.message || error || 'Failed to save settings.') };
    }
}

async function emitEvent(eventSource, eventType, ...args) {
    if (eventType && typeof eventSource?.emit === 'function') {
        await eventSource.emit(eventType, ...args);
    }
}

function normalizeModelList(rawItems) {
    const seen = new Set();
    const models = [];
    for (const item of rawItems) {
        if (!item) continue;
        const id = typeof item === 'string'
            ? item.trim()
            : String(item.id || item.name || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const name = typeof item === 'object' && typeof item.name === 'string'
            ? item.name.trim()
            : '';
        models.push(name ? { id, name } : { id });
    }
    return models;
}

function extractChatProbeModels(payload) {
    if (Array.isArray(payload)) {
        return normalizeModelList(payload);
    }
    if (!payload || typeof payload !== 'object') {
        return null;
    }
    if (Array.isArray(payload.data)) {
        return normalizeModelList(payload.data);
    }
    if (Array.isArray(payload.models)) {
        return normalizeModelList(payload.models);
    }
    return null;
}

async function writeProfileSecret(writeSecret, secretKey, apiKey, label, activate) {
    try {
        const written = await writeSecret(secretKey, apiKey, label, {
            activate,
            allowEmpty: false,
        });
        const secretId = String(written || '').trim();
        if (!secretId) {
            return { ok: false, error: 'Failed to save API key.' };
        }
        return { ok: true, secretId };
    } catch (error) {
        return { ok: false, error: String(error?.message || error || 'Failed to save API key.') };
    }
}

function parseChatAdvancedSpec(rawAdvanced, { isChatCompletion = true } = {}) {
    if (rawAdvanced === undefined || rawAdvanced === null) {
        return { ok: true, value: null };
    }
    if (typeof rawAdvanced !== 'object' || Array.isArray(rawAdvanced)) {
        return { ok: false, error: 'Advanced options must be an object.' };
    }

    const parsed = {};
    if (isChatCompletion) {
        if (Object.hasOwn(rawAdvanced, 'plainTextFunctionCalling')) {
            const val = parseProfileBoolean(rawAdvanced.plainTextFunctionCalling);
            parsed.plainTextFunctionCalling = val ?? Boolean(rawAdvanced.plainTextFunctionCalling);
        }
        if (Object.hasOwn(rawAdvanced, 'plainTextErrorRetry')) {
            const val = parseProfileBoolean(rawAdvanced.plainTextErrorRetry);
            parsed.plainTextErrorRetry = val ?? Boolean(rawAdvanced.plainTextErrorRetry);
        }
        if (Object.hasOwn(rawAdvanced, 'plainTextRetryMaxAttempts')) {
            parsed.plainTextRetryMaxAttempts = clampPlainTextRetryAttempts(rawAdvanced.plainTextRetryMaxAttempts);
        }
        if (Object.hasOwn(rawAdvanced, 'networkProxy')) {
            try {
                parsed.networkProxy = normalizeNetworkProxyUrl(rawAdvanced.networkProxy);
            } catch (error) {
                const detail = String(error?.message || '');
                return {
                    ok: false,
                    error: detail.startsWith('Unsupported proxy protocol')
                        ? 'Unsupported network proxy protocol. Use HTTP, HTTPS, or SOCKS.'
                        : 'Invalid network proxy URL.',
                };
            }
        }
    }

    if (Object.hasOwn(rawAdvanced, 'rpmLimit')) {
        parsed.rpmLimit = clampRpmLimit(rawAdvanced.rpmLimit);
    }
    if (Object.hasOwn(rawAdvanced, 'maxRequestRetries')) {
        parsed.maxRequestRetries = clampMaxRetries(rawAdvanced.maxRequestRetries);
    }
    if (Object.hasOwn(rawAdvanced, 'requestTimeout')) {
        parsed.requestTimeout = clampRequestTimeout(rawAdvanced.requestTimeout);
    }

    return { ok: true, value: parsed };
}

function applyChatAdvancedOptions(profile, parsed, { isChatCompletion = true } = {}) {
    if (!parsed || typeof parsed !== 'object') {
        return;
    }
    if (isChatCompletion) {
        if (Object.hasOwn(parsed, 'plainTextFunctionCalling')) {
            profile['function-calling-plain-text'] = parsed.plainTextFunctionCalling ? 'true' : 'false';
        }
        if (Object.hasOwn(parsed, 'plainTextErrorRetry')) {
            profile['function-calling-plain-text-error-retry'] = parsed.plainTextErrorRetry ? 'true' : 'false';
        }
        if (Object.hasOwn(parsed, 'plainTextRetryMaxAttempts')) {
            profile['function-calling-plain-text-error-retry-max-attempts'] = String(parsed.plainTextRetryMaxAttempts);
        }
        if (Object.hasOwn(parsed, 'networkProxy')) {
            if (parsed.networkProxy) {
                profile['network-proxy'] = parsed.networkProxy;
            } else {
                delete profile['network-proxy'];
            }
        }
    }

    if (Object.hasOwn(parsed, 'rpmLimit')) {
        if (parsed.rpmLimit > 0) {
            profile['rpm-limit'] = parsed.rpmLimit;
        } else {
            delete profile['rpm-limit'];
        }
    }
    if (Object.hasOwn(parsed, 'maxRequestRetries')) {
        if (parsed.maxRequestRetries > 0) {
            profile['max-request-retries'] = parsed.maxRequestRetries;
        } else {
            delete profile['max-request-retries'];
        }
    }
    if (Object.hasOwn(parsed, 'requestTimeout')) {
        if (parsed.requestTimeout > 0) {
            profile['request-timeout'] = parsed.requestTimeout;
        } else {
            delete profile['request-timeout'];
        }
    }
}

function restoreObjectInPlace(target, snapshot) {
    for (const key of Object.keys(target)) {
        delete target[key];
    }
    Object.assign(target, snapshot);
}

function validateQuickProfileSpec(spec, cm, getQuickProviderCatalog) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        return { ok: false, error: 'Profile specification is required.' };
    }

    const mode = String(spec.mode || '').trim();
    if (mode !== 'chat' && mode !== EMBED_MODE && mode !== RERANK_MODE) {
        return { ok: false, error: `Unsupported profile mode: ${mode || '(empty)'}.` };
    }

    const name = String(spec.name || '').trim();
    if (!name || name === NONE_PROFILE_NAME) {
        return { ok: false, error: 'Profile name is required.' };
    }
    if (cm.profiles.some((p) => p && String(p.name || '').trim() === name)) {
        return { ok: false, error: 'A profile with this name already exists.' };
    }

    const source = String(spec.source || '').trim();
    const provider = getQuickProviderCatalog(mode).find((p) => p.id === source);
    if (!provider) {
        return { ok: false, error: `Unsupported provider source: ${source || '(empty)'}.` };
    }

    const usesPlan = mode === 'chat' && source === 'openai_responses' && spec.responsesAuth === 'chatgpt';
    const apiUrl = usesPlan ? '' : String(spec.apiUrl ?? '').trim();
    if (provider.requiresUrl && !apiUrl) {
        return { ok: false, error: `Server URL is required for ${provider.label}.` };
    }
    if (apiUrl && !provider.supportsUrlOverride) {
        return { ok: false, error: `Custom URL is not supported for ${provider.label}.` };
    }
    if (apiUrl) {
        const urlCheck = validateHttpUrlWithoutCredentials(apiUrl);
        if (!urlCheck.ok) {
            return { ok: false, error: urlCheck.error };
        }
    }

    const apiKey = usesPlan
        ? ''
        : (typeof spec.apiKey === 'string'
            ? spec.apiKey.trim()
            : String(spec.apiKey ?? '').trim());
    const requestedSecretId = usesPlan || apiKey
        ? ''
        : String(spec.secretId ?? '').trim();
    const model = String(spec.model ?? '').trim();
    const assignAs = String(spec.assignAs || 'none').trim() || 'none';
    if (!['none', 'main', 'auxiliary'].includes(assignAs)) {
        return { ok: false, error: `Invalid assignment target: ${assignAs}.` };
    }
    if (mode !== 'chat' && assignAs !== 'none') {
        return { ok: false, error: 'Only chat profiles can be assigned as main or auxiliary.' };
    }

    const advancedCheck = mode === 'chat'
        ? parseChatAdvancedSpec(spec.advanced, { isChatCompletion: true })
        : { ok: true, value: null };
    if (!advancedCheck.ok) {
        return advancedCheck;
    }

    return {
        ok: true,
        value: {
            mode,
            name,
            source,
            provider,
            apiUrl,
            apiKey,
            requestedSecretId,
            model,
            assignAs,
            advanced: advancedCheck.value,
        },
    };
}

/**
 * Create the thin Workbench-facing API facade for Connection Manager.
 * All settings mutations persist via `await saveSettings()` with full rollback
 * on `!saved?.ok` or thrown errors.
 *
 * @param {object} deps
 */
export function createConnectionManagerWorkbenchApi(deps = {}) {
    const {
        getSettings,
        saveSettings,
        writeSecret,
        getSecretState = () => globalThis.Luker?.getContext?.()?.secrets?.state || {},
        SECRET_KEYS = DEFAULT_SECRET_KEYS,
        applySelectedMainProfile,
        deleteConnectionProfile,
        deleteEmbeddingProfile,
        deleteRerankProfile,
        listEmbeddingModels,
        getWebLlmModels = getWebLlmEmbeddingModelsDefault,
        eventSource,
        event_types = {},
        uuidv4,
        fetch: fetchImpl = globalThis.fetch,
        getRequestHeaders,
        refreshProfiles,
        refreshEmbedSelect,
        refreshRerankSelect,
        onAuxiliaryConfigChanged,
        notifyWorkbench,
        getProxyPresets,
        getNanoGptDefaultUrl = getNanoGptDefaultApiUrl,
    } = deps;

    function getQuickProviderCatalog(mode) {
        return buildQuickCatalog(String(mode || '').trim(), SECRET_KEYS, getNanoGptDefaultUrl);
    }

    function listSavedSecrets(secretKey) {
        const normalizedKey = String(secretKey || '').trim();
        if (!normalizedKey) return [];
        const state = typeof getSecretState === 'function' ? getSecretState() : null;
        const list = state && typeof state === 'object' && Object.hasOwn(state, normalizedKey) && Array.isArray(state[normalizedKey])
            ? state[normalizedKey]
            : [];
        return list
            .filter(entry => entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.trim())
            .map(entry => ({
                id: entry.id.trim(),
                label: formatSecretSummaryLabel(entry, '[No label]'),
                active: Boolean(entry.active),
            }));
    }

    function verifySavedSecretForProvider(provider, requestedSecretId) {
        const trimmed = String(requestedSecretId || '').trim();
        if (!trimmed) return { ok: true, secretId: '' };
        if (!provider?.secretKey) {
            return { ok: false, error: `Saved keys are not supported for ${provider?.label || 'this provider'}.` };
        }
        const exists = listSavedSecrets(provider.secretKey).some(item => item.id === trimmed);
        if (!exists) {
            return { ok: false, error: 'Selected saved key was not found for this provider.' };
        }
        return { ok: true, secretId: trimmed };
    }

    async function selectMainProfile(profileId) {
        let cm;
        try {
            cm = ensureConnectionManagerSettings(getSettings);
        } catch (error) {
            return { ok: false, error: String(error?.message || error) };
        }

        const nextId = String(profileId || '').trim();
        if (nextId) {
            const target = cm.profiles.find((p) => p && p.id === nextId);
            if (!target) {
                return { ok: false, error: `Profile not found: ${nextId}` };
            }
            const targetMode = resolveEntryMode(target);
            if (targetMode === EMBED_MODE || targetMode === RERANK_MODE) {
                return { ok: false, error: 'Embedding and rerank profiles cannot be selected as the main chat connection.' };
            }
        }

        const prevSelectedId = cm.selectedProfile ?? null;

        let applied;
        try {
            applied = await applySelectedMainProfile(nextId, { syncSelect: true, throwOnError: true });
        } catch (error) {
            return { ok: false, error: String(error?.message || error || 'Failed to apply connection profile.') };
        }

        // If a newer concurrent switch superseded this one, do not overwrite or save over it.
        if (nextId && !applied) {
            return { ok: false, error: 'Connection switch was superseded.' };
        }
        if (!nextId && (cm.selectedProfile ?? null) !== null) {
            return { ok: false, error: 'Connection switch was superseded.' };
        }

        const saveOutcome = await trySaveSettings(saveSettings);
        if (!saveOutcome.ok) {
            const expectedSelectedId = nextId || null;
            if ((cm.selectedProfile ?? null) === expectedSelectedId && prevSelectedId !== expectedSelectedId) {
                try {
                    await applySelectedMainProfile(prevSelectedId || '', { syncSelect: true, throwOnError: true });
                } catch {
                    cm.selectedProfile = prevSelectedId;
                    await refreshProfiles?.();
                }
            }
            return saveOutcome;
        }

        return { ok: true };
    }

    async function setAuxiliaryConfig(config) {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            return { ok: false, error: 'Auxiliary configuration must be an object.' };
        }

        let cm;
        try {
            cm = ensureConnectionManagerSettings(getSettings);
        } catch (error) {
            return { ok: false, error: String(error?.message || error) };
        }

        const prevProfile = cm.auxiliaryProfile;
        const prevPreset = cm.auxiliaryPreset;

        if (Object.hasOwn(config, 'profileName') && config.profileName !== undefined) {
            cm.auxiliaryProfile = String(config.profileName ?? '').trim();
        }
        if (Object.hasOwn(config, 'presetName') && config.presetName !== undefined) {
            cm.auxiliaryPreset = String(config.presetName ?? '').trim();
        }

        const saveOutcome = await trySaveSettings(saveSettings);
        if (!saveOutcome.ok) {
            cm.auxiliaryProfile = prevProfile;
            cm.auxiliaryPreset = prevPreset;
            return saveOutcome;
        }

        await emitEvent(eventSource, event_types.SETTINGS_UPDATED);
        onAuxiliaryConfigChanged?.();
        notifyWorkbench?.();
        return { ok: true };
    }

    async function createQuickProfile(spec) {
        let cm;
        try {
            cm = ensureConnectionManagerSettings(getSettings);
        } catch (error) {
            return { ok: false, error: String(error?.message || error) };
        }

        const validated = validateQuickProfileSpec(spec, cm, getQuickProviderCatalog);
        if (!validated.ok) {
            return validated;
        }
        const { mode, name, source, provider, apiUrl, apiKey, requestedSecretId, model, assignAs, advanced } = validated.value;

        const id = typeof uuidv4 === 'function' ? String(uuidv4()) : '';
        if (!id) {
            return { ok: false, error: 'Unable to generate profile ID.' };
        }

        if (mode === 'chat') {
            const chatSpec = CHAT_QUICK_PROVIDER_SPECS.find((entry) => entry.id === source);
            let normalizedCustomEndpoint = '';
            if (source === 'custom') {
                try {
                    normalizedCustomEndpoint = normalizeCustomEndpoint(apiUrl);
                } catch (error) {
                    return { ok: false, error: String(error?.message || error) };
                }
            }
            let secretId = '';
            if (apiKey && provider.secretKey) {
                const secretRes = await writeProfileSecret(writeSecret, provider.secretKey, apiKey, name, assignAs === 'main');
                if (!secretRes.ok) {
                    return { ok: false, error: secretRes.error };
                }
                secretId = secretRes.secretId;
            } else if (requestedSecretId) {
                const secretCheck = verifySavedSecretForProvider(provider, requestedSecretId);
                if (!secretCheck.ok) {
                    return { ok: false, error: secretCheck.error };
                }
                secretId = secretCheck.secretId;
            }

            const profile = {
                ...CC_PROFILE_DEFAULTS,
                id,
                mode: 'cc',
                name,
                api: source,
                ...(model ? { model } : {}),
                ...(apiUrl && chatSpec?.urlProfileField ? { [chatSpec.urlProfileField]: apiUrl } : {}),
                ...(secretId ? { 'secret-id': secretId } : {}),
                ...(apiUrl && !secretId ? { 'strict-secret-id': true } : {}),
                ...(source === 'custom' ? {
                    'custom-connection': {
                        version: 1,
                        settings: {
                            custom_url: normalizedCustomEndpoint,
                            custom_model: model || '',
                            custom_include_headers: '',
                            custom_include_body: '',
                            custom_exclude_body: '',
                            custom_prompt_post_processing: '',
                        },
                        provider: null,
                        models: { mode: 'discover', suggestions: [] },
                        auth: { mode: 'bearer', required: false },
                        credential: secretId
                            ? {
                                mode: 'reference',
                                key: provider.secretKey,
                                id: secretId,
                                endpoint: normalizedCustomEndpoint,
                            }
                            : { mode: 'none' },
                    },
                } : {}),
            };
            applyChatAdvancedOptions(profile, advanced, { isChatCompletion: true });
            setProfileResponsesAuth(profile, spec.responsesAuth);

            const prevAuxiliary = cm.auxiliaryProfile;
            cm.profiles.push(profile);
            if (assignAs === 'auxiliary') {
                cm.auxiliaryProfile = name;
            }

            const saveOutcome = await trySaveSettings(saveSettings);
            if (!saveOutcome.ok) {
                const idx = cm.profiles.findIndex((p) => p && p.id === id);
                if (idx !== -1) {
                    cm.profiles.splice(idx, 1);
                }
                if (assignAs === 'auxiliary') {
                    cm.auxiliaryProfile = prevAuxiliary;
                }
                return saveOutcome;
            }

            await refreshProfiles?.();
            await emitEvent(eventSource, event_types.CONNECTION_PROFILE_CREATED, profile);
            if (assignAs === 'auxiliary') {
                await emitEvent(eventSource, event_types.SETTINGS_UPDATED);
            }
            if (assignAs === 'main') {
                const mainResult = await selectMainProfile(id);
                if (!mainResult.ok) {
                    notifyWorkbench?.();
                    return {
                        ok: false,
                        profile,
                        error: mainResult.error || 'Failed to activate created profile.',
                    };
                }
            }

            notifyWorkbench?.();
            return { ok: true, profile };
        }

        // Embed / Rerank contract: custom URL stores key in `proxy-password` (never
        // writes a Secret Store entry or binds `secret-id`); official cloud endpoint
        // writes a non-active secret via `{ activate: false }` and binds `secret-id`.
        let secretId = '';
        if (!apiUrl && apiKey && provider.secretKey) {
            const secretRes = await writeProfileSecret(writeSecret, provider.secretKey, apiKey, name, false);
            if (!secretRes.ok) {
                return { ok: false, error: secretRes.error };
            }
            secretId = secretRes.secretId;
        } else if (!apiUrl && requestedSecretId) {
            const secretCheck = verifySavedSecretForProvider(provider, requestedSecretId);
            if (!secretCheck.ok) {
                return { ok: false, error: secretCheck.error };
            }
            secretId = secretCheck.secretId;
        }

        const profile = normalizeEmbedRerankProfile(mode, {
            name,
            source,
            model,
            'api-url': apiUrl,
            'proxy-password': apiUrl && apiKey ? apiKey : '',
            'secret-id': secretId,
        }, { id });

        cm.profiles.push(profile);
        const saveOutcome = await trySaveSettings(saveSettings);
        if (!saveOutcome.ok) {
            const idx = cm.profiles.findIndex((p) => p && p.id === id);
            if (idx !== -1) {
                cm.profiles.splice(idx, 1);
            }
            return saveOutcome;
        }

        if (mode === EMBED_MODE) {
            refreshEmbedSelect?.();
        } else {
            refreshRerankSelect?.();
        }
        await emitEvent(eventSource, event_types.CONNECTION_PROFILE_CREATED, profile);
        await emitEvent(eventSource, event_types.SETTINGS_UPDATED);
        notifyWorkbench?.();
        return { ok: true, profile };
    }

    async function updateQuickProfile(spec) {
        let cm;
        try {
            cm = ensureConnectionManagerSettings(getSettings);
        } catch (error) {
            return { ok: false, error: String(error?.message || error) };
        }

        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
            return { ok: false, error: 'Profile specification is required.' };
        }

        const mode = String(spec.mode || '').trim();
        const targetId = String(spec.id || '').trim();
        if (!['chat', EMBED_MODE, RERANK_MODE].includes(mode) || !targetId) {
            return { ok: false, error: 'Valid profile mode and id are required.' };
        }

        const target = cm.profiles.find((p) => p && p.id === targetId && profileMatchesMode(p, mode));
        if (!target) {
            return { ok: false, error: `Profile not found: ${targetId}` };
        }

        const name = String(spec.name ?? '').trim();
        if (!name || name === NONE_PROFILE_NAME) {
            return { ok: false, error: 'Profile name is required.' };
        }
        if (cm.profiles.some((p) => p && p.id !== target.id && String(p.name || '').trim() === name)) {
            return { ok: false, error: 'A profile with this name already exists.' };
        }

        const previousName = String(target.name || '').trim();
        const renamed = previousName !== name;

        if (mode === 'chat') {
            const entryMode = resolveEntryMode(target);
            const isChatCompletion = entryMode !== 'tc';
            const catalog = getQuickProviderCatalog('chat');
            const existingSource = String(target.api || '').trim();
            const existingProvider = catalog.find((p) => p.id === existingSource) || null;
            const requestedSource = String(spec.source ?? existingSource).trim();
            const requestedProvider = catalog.find((p) => p.id === requestedSource) || null;
            const isCatalogEditable = isChatCompletion && Boolean(requestedProvider);

            const advancedCheck = parseChatAdvancedSpec(spec.advanced, { isChatCompletion });
            if (!advancedCheck.ok) {
                return advancedCheck;
            }

            const hasExplicitModel = Object.hasOwn(spec, 'model');
            const requestedModel = hasExplicitModel ? String(spec.model ?? '').trim() : '';
            let oldProfile;
            let prevAuxiliary;

            if (isCatalogEditable) {
                const chatSpec = CHAT_QUICK_PROVIDER_SPECS.find((entry) => entry.id === requestedProvider.id);
                const responsesAuth = spec.responsesAuth ?? (existingSource === requestedSource ? target['responses-auth'] : 'api_key');
                const usesPlan = requestedSource === 'openai_responses' && responsesAuth === 'chatgpt';
                const proxyPresets = typeof getProxyPresets === 'function' ? getProxyPresets() : null;
                const legacyProxy = resolveLegacyProxyEntry(target, proxyPresets);
                const legacyProxyUrl = isHttpUrl(legacyProxy.url) ? legacyProxy.url : '';
                const existingHttpUrl = resolveExistingChatHttpUrl(target, legacyProxyUrl);
                let existingCustomSnapshot = null;
                let existingCustomExcluded = false;
                if (existingSource === 'custom') {
                    try {
                        const resolvedExisting = getProfileCustomConnection(target);
                        if (resolvedExisting === null) {
                            existingCustomExcluded = true;
                        } else if (resolvedExisting !== undefined) {
                            existingCustomSnapshot = resolvedExisting;
                        } else if (requestedProvider.id === 'custom') {
                            existingCustomSnapshot = buildLegacyCustomProfileSnapshot(target, existingHttpUrl);
                        }
                    } catch (error) {
                        return { ok: false, error: String(error?.message || error) };
                    }
                }
                const isExcludedCustomEdit = existingCustomExcluded && requestedProvider.id === 'custom';

                const hasExplicitApiUrl = Object.hasOwn(spec, 'apiUrl');
                const apiUrl = usesPlan || isExcludedCustomEdit
                    ? ''
                    : (hasExplicitApiUrl
                        ? String(spec.apiUrl ?? '').trim()
                        : existingHttpUrl);
                const apiUrlChanged = !isExcludedCustomEdit && hasExplicitApiUrl && apiUrl !== existingHttpUrl;
                if (!isExcludedCustomEdit && requestedProvider.requiresUrl && !apiUrl) {
                    return { ok: false, error: `Server URL is required for ${requestedProvider.label}.` };
                }
                if (apiUrl && !requestedProvider.supportsUrlOverride) {
                    return { ok: false, error: `Custom URL is not supported for ${requestedProvider.label}.` };
                }
                if (apiUrl) {
                    const urlCheck = validateHttpUrlWithoutCredentials(apiUrl);
                    if (!urlCheck.ok) {
                        return { ok: false, error: urlCheck.error };
                    }
                }
                let normalizedCustomEndpoint = '';
                if (requestedProvider.id === 'custom' && !isExcludedCustomEdit) {
                    try {
                        normalizedCustomEndpoint = normalizeCustomEndpoint(apiUrl);
                    } catch (error) {
                        return { ok: false, error: String(error?.message || error) };
                    }
                }

                const proxyName = String(target.proxy || '').trim();
                const isUnmigratedLegacyProxy = !isExcludedCustomEdit
                    && !String(target['base-url'] || '').trim()
                    && Boolean(
                        (proxyName && proxyName !== 'None')
                        || String(target['proxy-url'] || '').trim()
                        || String(target['proxy-password'] || '').trim(),
                    );
                const apiKey = usesPlan || isExcludedCustomEdit
                    ? ''
                    : (typeof spec.apiKey === 'string'
                        ? spec.apiKey.trim()
                        : String(spec.apiKey ?? '').trim());
                const requestedSecretId = usesPlan || isExcludedCustomEdit || apiKey
                    ? ''
                    : String(spec.secretId ?? '').trim();
                if (requestedSecretId) {
                    const secretCheck = verifySavedSecretForProvider(requestedProvider, requestedSecretId);
                    if (!secretCheck.ok) {
                        return { ok: false, error: secretCheck.error };
                    }
                }
                const isSameSource = existingSource === requestedProvider.id;
                const keepLegacyProxy = !usesPlan && isUnmigratedLegacyProxy && isSameSource && !apiUrlChanged && !apiKey && !requestedSecretId;
                const isMain = cm.selectedProfile === target.id;
                const wroteNewSecret = Boolean(!usesPlan && !isExcludedCustomEdit && !keepLegacyProxy && apiKey && requestedProvider.secretKey);
                const boundSavedSecret = Boolean(!usesPlan && !isExcludedCustomEdit && !keepLegacyProxy && !wroteNewSecret && requestedSecretId);

                let nextSecretId = '';
                if (!usesPlan && !keepLegacyProxy) {
                    if (wroteNewSecret) {
                        const secretRes = await writeProfileSecret(writeSecret, requestedProvider.secretKey, apiKey, name, isMain);
                        if (!secretRes.ok) {
                            return { ok: false, error: secretRes.error };
                        }
                        nextSecretId = secretRes.secretId;
                    } else if (boundSavedSecret) {
                        nextSecretId = requestedSecretId;
                    } else if (
                        existingProvider?.secretKey
                        && existingProvider.secretKey === requestedProvider.secretKey
                        && String(target['secret-id'] || '').trim()
                    ) {
                        nextSecretId = String(target['secret-id']).trim();
                    }
                }

                oldProfile = structuredClone(target);
                prevAuxiliary = cm.auxiliaryProfile;

                for (const [k, v] of Object.entries(CC_PROFILE_DEFAULTS)) {
                    if (target[k] === undefined || target[k] === null) {
                        target[k] = v;
                    }
                }
                delete target.exclude;
                delete target.custom_url;
                delete target.custom_model;
                target.mode = 'cc';
                target.name = name;
                target.api = requestedProvider.id;

                if (isExcludedCustomEdit) {
                    delete target.model;
                } else if (hasExplicitModel) {
                    if (requestedModel) {
                        target.model = requestedModel;
                    } else {
                        delete target.model;
                    }
                } else if (!target.model && existingCustomSnapshot?.settings?.custom_model) {
                    target.model = existingCustomSnapshot.settings.custom_model;
                }

                if (!keepLegacyProxy) {
                    const existingRawApiUrl = String(target['api-url'] || '').trim();
                    const preservedEndpointToken = isSameSource
                        && existingRawApiUrl
                        && !isHttpUrl(existingRawApiUrl)
                        && chatSpec?.urlProfileField !== 'api-url'
                        ? existingRawApiUrl
                        : '';

                    delete target['api-url'];
                    delete target['base-url'];
                    delete target.proxy;
                    delete target['proxy-url'];
                    delete target['proxy-password'];

                    if (preservedEndpointToken) {
                        target['api-url'] = preservedEndpointToken;
                    }
                    if (apiUrl && chatSpec?.urlProfileField) {
                        target[chatSpec.urlProfileField] = apiUrl;
                    }

                    if (nextSecretId) {
                        target['secret-id'] = nextSecretId;
                        delete target['strict-secret-id'];
                    } else {
                        delete target['secret-id'];
                        if (apiUrl) {
                            target['strict-secret-id'] = true;
                        } else {
                            delete target['strict-secret-id'];
                        }
                    }
                }
                applyChatAdvancedOptions(target, advancedCheck.value, { isChatCompletion: true });

                if (isExcludedCustomEdit) {
                    target['custom-connection'] = { version: 1, excluded: true };
                    delete target['secret-id'];
                    delete target['strict-secret-id'];
                    delete target['api-url'];
                } else if (requestedProvider.id === 'custom') {
                    const baseSettings = existingCustomSnapshot?.settings;
                    let nextAuth = existingCustomSnapshot
                        ? structuredClone(existingCustomSnapshot.auth)
                        : { mode: 'bearer', required: false };
                    if ((wroteNewSecret || boundSavedSecret) && nextAuth.mode === 'none') {
                        nextAuth = { mode: 'bearer', required: false };
                    }

                    let nextCredential;
                    if ((wroteNewSecret || boundSavedSecret) && nextSecretId) {
                        nextCredential = {
                            mode: 'reference',
                            key: requestedProvider.secretKey,
                            id: nextSecretId,
                            endpoint: normalizedCustomEndpoint,
                        };
                    } else {
                        const existingCredential = existingCustomSnapshot
                            ? existingCustomSnapshot.credential
                            : { mode: 'none' };
                        nextCredential = reconcileCustomCredential(nextAuth, existingCredential, normalizedCustomEndpoint);
                    }

                    const nextSnapshot = validateCustomSnapshot({
                        version: 1,
                        settings: {
                            custom_url: normalizedCustomEndpoint,
                            custom_model: String(target.model || ''),
                            custom_include_headers: baseSettings ? baseSettings.custom_include_headers : '',
                            custom_include_body: baseSettings ? baseSettings.custom_include_body : '',
                            custom_exclude_body: baseSettings ? baseSettings.custom_exclude_body : '',
                            custom_prompt_post_processing: baseSettings ? baseSettings.custom_prompt_post_processing : '',
                        },
                        provider: existingCustomSnapshot ? structuredClone(existingCustomSnapshot.provider) : null,
                        models: existingCustomSnapshot
                            ? structuredClone(existingCustomSnapshot.models)
                            : { mode: 'discover', suggestions: [] },
                        auth: nextAuth,
                        credential: nextCredential,
                    });
                    target['custom-connection'] = nextSnapshot;
                    target['custom-include-headers'] = nextSnapshot.settings.custom_include_headers;
                    target['custom-include-body'] = nextSnapshot.settings.custom_include_body;
                    target['custom-exclude-body'] = nextSnapshot.settings.custom_exclude_body;
                    target['prompt-post-processing'] = nextSnapshot.settings.custom_prompt_post_processing;

                    if (
                        (nextCredential.mode === 'legacy-custom' && nextCredential.id)
                        || (nextCredential.mode === 'reference' && nextCredential.key === requestedProvider.secretKey)
                    ) {
                        target['secret-id'] = nextCredential.id;
                        delete target['strict-secret-id'];
                    } else {
                        delete target['secret-id'];
                        if (normalizedCustomEndpoint && !String(nextCredential.id || '').trim()) {
                            target['strict-secret-id'] = true;
                        } else {
                            delete target['strict-secret-id'];
                        }
                    }
                } else {
                    delete target['custom-connection'];
                }
                setProfileResponsesAuth(target, responsesAuth);
            } else {
                oldProfile = structuredClone(target);
                prevAuxiliary = cm.auxiliaryProfile;
                // Non-catalog chat source (e.g. vertexai, azure_openai) or tc profile:
                // safely update name, optional model, and compatible advanced knobs without
                // disturbing provider-specific endpoint or credential fields.
                if (isChatCompletion) {
                    for (const [k, v] of Object.entries(CC_PROFILE_DEFAULTS)) {
                        if (target[k] === undefined || target[k] === null) {
                            target[k] = v;
                        }
                    }
                }
                delete target.exclude;
                target.name = name;
                if (hasExplicitModel) {
                    if (requestedModel) {
                        target.model = requestedModel;
                    } else {
                        delete target.model;
                    }
                }
                applyChatAdvancedOptions(target, advancedCheck.value, { isChatCompletion });
            }

            const updatedAuxiliary = renamed
                && Boolean(previousName)
                && String(prevAuxiliary || '').trim() === previousName;
            if (updatedAuxiliary) {
                cm.auxiliaryProfile = name;
            }

            const saveOutcome = await trySaveSettings(saveSettings);
            if (!saveOutcome.ok) {
                restoreObjectInPlace(target, oldProfile);
                if (updatedAuxiliary) {
                    cm.auxiliaryProfile = prevAuxiliary;
                }
                return saveOutcome;
            }

            await refreshProfiles?.();
            await emitEvent(eventSource, event_types.CONNECTION_PROFILE_UPDATED, oldProfile, target);
            if (updatedAuxiliary) {
                await emitEvent(eventSource, event_types.SETTINGS_UPDATED);
            }
            if (cm.selectedProfile === target.id && typeof applySelectedMainProfile === 'function') {
                try {
                    await applySelectedMainProfile(target.id, { syncSelect: true, throwOnError: false });
                } catch (error) {
                    console.warn('[connection-manager] Failed to re-apply updated main profile:', error);
                }
            }
            notifyWorkbench?.();
            return { ok: true, profile: target, previousName, renamed };
        }

        // Embed / Rerank profile update
        const catalog = getQuickProviderCatalog(mode);
        const existingSource = String(target.source || '').trim();
        const existingProvider = catalog.find((p) => p.id === existingSource) || null;
        const source = String(spec.source ?? existingSource).trim();
        const provider = catalog.find((p) => p.id === source);
        if (!provider) {
            return { ok: false, error: `Unsupported provider source: ${source || '(empty)'}.` };
        }

        const apiUrl = Object.hasOwn(spec, 'apiUrl')
            ? String(spec.apiUrl ?? '').trim()
            : String(target['api-url'] || '').trim();
        if (provider.requiresUrl && !apiUrl) {
            return { ok: false, error: `Server URL is required for ${provider.label}.` };
        }
        if (apiUrl && !provider.supportsUrlOverride) {
            return { ok: false, error: `Custom URL is not supported for ${provider.label}.` };
        }
        if (apiUrl) {
            const urlCheck = validateHttpUrlWithoutCredentials(apiUrl);
            if (!urlCheck.ok) {
                return { ok: false, error: urlCheck.error };
            }
        }

        const apiKey = typeof spec.apiKey === 'string'
            ? spec.apiKey.trim()
            : String(spec.apiKey ?? '').trim();
        const hasExplicitModel = Object.hasOwn(spec, 'model');

        let nextSecretId = '';
        let nextProxyPassword = '';
        if (apiUrl) {
            nextProxyPassword = apiKey || String(target['proxy-password'] || '').trim();
            if (
                !nextProxyPassword
                && existingProvider?.secretKey
                && existingProvider.secretKey === provider.secretKey
                && String(target['secret-id'] || '').trim()
            ) {
                nextSecretId = String(target['secret-id']).trim();
            }
        } else if (apiKey && provider.secretKey) {
            const secretRes = await writeProfileSecret(writeSecret, provider.secretKey, apiKey, name, false);
            if (!secretRes.ok) {
                return { ok: false, error: secretRes.error };
            }
            nextSecretId = secretRes.secretId;
        } else if (String(spec.secretId ?? '').trim()) {
            const secretCheck = verifySavedSecretForProvider(provider, spec.secretId);
            if (!secretCheck.ok) {
                return { ok: false, error: secretCheck.error };
            }
            nextSecretId = secretCheck.secretId;
        } else if (
            existingProvider?.secretKey
            && existingProvider.secretKey === provider.secretKey
            && String(target['secret-id'] || '').trim()
        ) {
            nextSecretId = String(target['secret-id']).trim();
        }

        const oldProfile = structuredClone(target);
        const model = hasExplicitModel
            ? String(spec.model ?? '').trim()
            : String(target.model || '').trim();

        const compacted = normalizeEmbedRerankProfile(mode, {
            name,
            source,
            model,
            'api-url': apiUrl,
            'proxy-password': nextProxyPassword,
            'secret-id': nextSecretId,
        }, target);
        restoreObjectInPlace(target, compacted);

        const saveOutcome = await trySaveSettings(saveSettings);
        if (!saveOutcome.ok) {
            restoreObjectInPlace(target, oldProfile);
            return saveOutcome;
        }

        if (mode === EMBED_MODE) {
            refreshEmbedSelect?.();
        } else {
            refreshRerankSelect?.();
        }
        await emitEvent(eventSource, event_types.CONNECTION_PROFILE_UPDATED, oldProfile, target);
        await emitEvent(eventSource, event_types.SETTINGS_UPDATED);
        notifyWorkbench?.();
        return { ok: true, profile: target, previousName, renamed };
    }

    async function deleteProfile(args) {
        let cm;
        try {
            cm = ensureConnectionManagerSettings(getSettings);
        } catch (error) {
            return { ok: false, error: String(error?.message || error) };
        }

        const mode = String(args?.mode || '').trim();
        const targetId = String(args?.id || '').trim();
        if (!['chat', EMBED_MODE, RERANK_MODE].includes(mode) || !targetId) {
            return { ok: false, error: 'Valid profile mode and id are required.' };
        }

        const target = cm.profiles.find((p) => p && p.id === targetId && profileMatchesMode(p, mode));
        if (!target) {
            return { ok: false, error: `Profile not found: ${targetId}` };
        }

        const deletedId = String(target.id);
        const deletedName = String(target.name || '').trim();
        const wasSelected = mode === 'chat' && cm.selectedProfile === deletedId;
        const wasAuxiliary = mode === 'chat'
            && Boolean(deletedName)
            && String(cm.auxiliaryProfile || '').trim() === deletedName;

        let deleted = false;
        try {
            if (mode === 'chat') {
                deleted = await deleteConnectionProfile(deletedId, { skipConfirm: true });
            } else if (mode === EMBED_MODE) {
                deleted = await deleteEmbeddingProfile(deletedId, { skipConfirm: true });
            } else {
                deleted = await deleteRerankProfile(deletedId, { skipConfirm: true });
            }
        } catch (error) {
            return { ok: false, error: String(error?.message || error || 'Failed to delete profile.') };
        }

        if (!deleted) {
            return { ok: false, error: 'Failed to delete profile.' };
        }

        if (mode === 'chat') {
            await refreshProfiles?.();
            if (wasSelected) {
                await emitEvent(eventSource, event_types.CONNECTION_PROFILE_LOADED, NONE_PROFILE_NAME);
            }
            if (wasAuxiliary) {
                await emitEvent(eventSource, event_types.SETTINGS_UPDATED);
            }
        } else if (mode === EMBED_MODE) {
            refreshEmbedSelect?.();
            await emitEvent(eventSource, event_types.SETTINGS_UPDATED);
        } else {
            refreshRerankSelect?.();
            await emitEvent(eventSource, event_types.SETTINGS_UPDATED);
        }

        notifyWorkbench?.();
        return { ok: true, deletedId, deletedName };
    }

    async function listModelsForDraft(spec, options = {}) {
        const signal = options?.signal;
        if (signal?.aborted) {
            return { ok: false, code: 'aborted', message: 'The operation was aborted.' };
        }

        const mode = String(spec?.mode || '').trim();
        const source = String(spec?.source || '').trim();
        const catalog = getQuickProviderCatalog(mode);
        const provider = catalog.find((p) => p.id === source);
        if (!provider) {
            return { ok: false, code: 'unsupported_source', message: `Unsupported provider source: ${source || '(empty)'}.` };
        }
        const profileId = String(spec?.profileId ?? '').trim();
        const isResponses = mode === 'chat' && source === 'openai_responses';
        const savedProfile = isResponses && profileId && !spec?.responsesAuth
            ? getSettings?.()?.profiles?.find(p => p.id === profileId && p.api === source)
            : null;
        const usesPlan = isResponses && (spec?.responsesAuth ?? savedProfile?.['responses-auth']) === 'chatgpt';
        const apiUrl = usesPlan ? '' : String(spec?.apiUrl ?? '').trim();
        const apiKey = usesPlan
            ? ''
            : (typeof spec?.apiKey === 'string'
                ? spec.apiKey.trim()
                : String(spec?.apiKey ?? '').trim());
        const requestedSecretId = usesPlan || apiKey || (mode !== 'chat' && apiUrl)
            ? ''
            : String(spec?.secretId ?? '').trim();
        if (requestedSecretId) {
            const secretCheck = verifySavedSecretForProvider(provider, requestedSecretId);
            if (!secretCheck.ok) {
                return { ok: false, code: 'invalid_request', message: secretCheck.error };
            }
        }

        if (!provider.supportsModelList && !apiUrl) {
            return { ok: false, code: 'unsupported_source', message: `Model listing is not supported for ${provider.label}.` };
        }

        if (provider.requiresUrl && !apiUrl) {
            return { ok: false, code: 'invalid_request', message: `Server URL is required for ${provider.label}.` };
        }
        if (apiUrl && !provider.supportsUrlOverride) {
            return { ok: false, code: 'invalid_request', message: `Custom URL is not supported for ${provider.label}.` };
        }
        if (apiUrl) {
            const urlCheck = validateHttpUrlWithoutCredentials(apiUrl);
            if (!urlCheck.ok) {
                return { ok: false, code: urlCheck.code, message: urlCheck.error };
            }
        }

        const isOfficialCloudDefault = !apiUrl && Boolean(provider.secretKey) && Boolean(provider.defaultUrl);
        const draftNoAuth = !apiKey && !requestedSecretId && !isOfficialCloudDefault;

        let savedSecretId = requestedSecretId;
        let savedProxyPassword = '';
        let matchedSavedProfile = null;
        let matchedLegacyProxy = { url: '', password: '' };
        let apiUrlChanged = false;
        if (!usesPlan && !apiKey && !requestedSecretId && profileId) {
            let cmProfiles = [];
            try {
                cmProfiles = getSettings?.()?.profiles || [];
            } catch {
                cmProfiles = [];
            }
            const candidate = Array.isArray(cmProfiles)
                ? cmProfiles.find((p) => p && p.id === profileId && profileMatchesMode(p, mode))
                : null;
            if (candidate) {
                const candidateSource = mode === 'chat'
                    ? String(candidate.api || '').trim()
                    : String(candidate.source || '').trim();
                const proxyPresets = typeof getProxyPresets === 'function' ? getProxyPresets() : null;
                const legacyProxy = mode === 'chat' ? resolveLegacyProxyEntry(candidate, proxyPresets) : { url: '', password: '' };
                const candidateUrl = mode === 'chat'
                    ? resolveExistingChatHttpUrl(candidate, isHttpUrl(legacyProxy.url) ? legacyProxy.url : '')
                    : String(candidate['api-url'] || '').trim();
                if (candidateSource === source) {
                    matchedSavedProfile = candidate;
                    matchedLegacyProxy = legacyProxy;
                    apiUrlChanged = candidateUrl !== apiUrl;
                    const customCred = candidate['custom-connection']?.credential;
                    const customSnapshotSecretId = mode === 'chat'
                        && source === 'custom'
                        && ((customCred?.mode === 'reference' && customCred.key === provider.secretKey) || customCred?.mode === 'legacy-custom')
                        ? String(customCred.id || '').trim()
                        : '';
                    savedSecretId = String(candidate['secret-id'] || '').trim() || customSnapshotSecretId;
                    savedProxyPassword = mode === 'chat'
                        ? String(legacyProxy.password || '').trim()
                        : String(candidate['proxy-password'] || '').trim();
                }
            }
        }

        if (mode === 'chat') {
            const rawNetworkProxy = Object.hasOwn(spec || {}, 'networkProxy')
                ? String(spec.networkProxy ?? '').trim()
                : String(matchedSavedProfile?.['network-proxy'] ?? '').trim();
            let networkProxy = '';
            if (!usesPlan && rawNetworkProxy) {
                try {
                    networkProxy = normalizeNetworkProxyUrl(rawNetworkProxy);
                } catch (error) {
                    return {
                        ok: false,
                        code: 'invalid_request',
                        message: String(error?.message || error),
                    };
                }
            }
            const chatSpec = CHAT_QUICK_PROVIDER_SPECS.find((entry) => entry.id === source);
            const hasLegacyProxyForProbe = Boolean(matchedSavedProfile)
                && chatSpec?.probeUrlField === 'base_url'
                && !String(matchedSavedProfile['base-url'] || '').trim()
                && Boolean(apiUrl)
                && isHttpUrl(matchedLegacyProxy.url)
                && (!apiUrlChanged || !savedSecretId);
            const useLegacyProxyProbe = !apiKey && hasLegacyProxyForProbe;
            const useSavedSecretId = !apiKey && !useLegacyProxyProbe && Boolean(savedSecretId);
            const useSavedProxyPassword = !apiKey && !useSavedSecretId && Boolean(savedProxyPassword);
            const isLegacyProxyProbe = useLegacyProxyProbe || (useSavedProxyPassword && chatSpec?.probeUrlField === 'base_url');
            const hasSavedCredential = useSavedSecretId || useSavedProxyPassword;
            const extraChatFields = {};
            if (matchedSavedProfile) {
                const rawToken = String(matchedSavedProfile['api-url'] || '').trim();
                if (rawToken && !isHttpUrl(rawToken)) {
                    if (source === 'siliconflow') extraChatFields.siliconflow_endpoint = rawToken;
                    if (source === 'pollinations') extraChatFields.pollinations_endpoint = rawToken;
                    if (source === 'zai') extraChatFields.zai_endpoint = rawToken;
                    if (source === 'minimax') extraChatFields.minimax_endpoint = rawToken;
                }
            }
            const payload = usesPlan ? {
                chat_completion_source: source,
                responses_auth: 'chatgpt',
            } : {
                chat_completion_source: source,
                draft_probe: true,
                ...(apiKey
                    ? { draft_api_key: apiKey }
                    : (isLegacyProxyProbe
                        ? { proxy_password: savedProxyPassword }
                        : (useSavedSecretId
                            ? { secret_id: savedSecretId }
                            : (useSavedProxyPassword
                                ? { draft_api_key: savedProxyPassword }
                                : (draftNoAuth && !hasSavedCredential ? { draft_no_auth: true } : {}))))),
                ...(apiUrl
                    ? (isLegacyProxyProbe
                        ? { reverse_proxy: apiUrl }
                        : (chatSpec?.probeUrlField ? { [chatSpec.probeUrlField]: apiUrl } : {}))
                    : {}),
                ...(networkProxy ? { network_proxy: networkProxy } : {}),
                ...extraChatFields,
            };

            const headers = typeof getRequestHeaders === 'function'
                ? getRequestHeaders()
                : { 'Content-Type': 'application/json' };

            let response;
            try {
                response = await fetchImpl('/api/backends/chat-completions/status', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(payload),
                    cache: 'no-cache',
                    ...(signal ? { signal } : {}),
                });
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
                    return { ok: false, code: 'aborted', message: String(error?.message || 'The operation was aborted.') };
                }
                return {
                    ok: false,
                    code: 'connection_failed',
                    message: String(error?.message || error || 'Failed to connect to model endpoint.'),
                };
            }

            if (response.status === 499 || signal?.aborted) {
                return { ok: false, code: 'aborted', message: 'The operation was aborted.' };
            }

            let data = null;
            let jsonError = false;
            try {
                data = await response.json();
            } catch (error) {
                if (response.status === 499 || signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
                    return { ok: false, code: 'aborted', message: 'The operation was aborted.' };
                }
                jsonError = true;
            }
            if (signal?.aborted) {
                return { ok: false, code: 'aborted', message: 'The operation was aborted.' };
            }

            if (!response.ok || data?.error === true) {
                const status = typeof data?.status === 'number'
                    ? data.status
                    : (Number.isFinite(response.status) && response.status >= 400 ? response.status : undefined);
                const code = typeof data?.code === 'string' && data.code
                    ? data.code
                    : (response.status >= 400 ? `http_${response.status}` : 'probe_failed');
                const message = typeof data?.message === 'string' && data.message
                    ? data.message
                    : (typeof data?.error === 'string' && data.error
                        ? data.error
                        : (response.statusText || 'Failed to fetch model list.'));
                return {
                    ok: false,
                    code,
                    ...(status !== undefined ? { status } : {}),
                    message,
                };
            }

            if (jsonError) {
                return {
                    ok: false,
                    code: 'invalid_json',
                    status: response.status,
                    message: 'Invalid JSON response from model endpoint.',
                };
            }

            const models = extractChatProbeModels(data);
            if (!models) {
                return {
                    ok: false,
                    code: 'invalid_json',
                    status: response.status,
                    message: 'Model endpoint returned an unrecognized response.',
                };
            }
            return { ok: true, models };
        }

        if (mode === EMBED_MODE && source === 'webllm') {
            try {
                const rawModels = getWebLlmModels();
                return { ok: true, models: normalizeModelList(Array.isArray(rawModels) ? rawModels : []) };
            } catch (error) {
                return {
                    ok: false,
                    code: 'webllm_unavailable',
                    message: String(error?.message || error || 'WebLLM is not available.'),
                };
            }
        }

        const useSavedProxyPassword = !apiKey && Boolean(apiUrl && savedProxyPassword);
        const useSavedSecretId = !apiKey && !savedProxyPassword && Boolean(savedSecretId);
        const hasSavedVectorCredential = useSavedProxyPassword || useSavedSecretId;
        const siliconflowEndpoint = mode === 'embed' && source === 'siliconflow' && matchedSavedProfile?.['siliconflow-endpoint']
            ? String(matchedSavedProfile['siliconflow-endpoint']).trim()
            : '';

        const draftSnapshot = {
            mode,
            source,
            ...(apiUrl ? { 'api-url': apiUrl } : {}),
            ...(siliconflowEndpoint ? { 'siliconflow-endpoint': siliconflowEndpoint } : {}),
            draft_probe: true,
            ...(apiKey
                ? { draft_api_key: apiKey }
                : (useSavedProxyPassword
                    ? { 'proxy-password': savedProxyPassword }
                    : (useSavedSecretId
                        ? { 'secret-id': savedSecretId }
                        : (draftNoAuth && !hasSavedVectorCredential ? { draft_no_auth: true } : {})))),
        };

        try {
            const rawModels = await listEmbeddingModels({
                profile: draftSnapshot,
                mode,
                ...(signal ? { signal } : {}),
            });
            return { ok: true, models: normalizeModelList(Array.isArray(rawModels) ? rawModels : []) };
        } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') {
                return { ok: false, code: 'aborted', message: String(error?.message || 'The operation was aborted.') };
            }
            const status = typeof error?.upstreamStatus === 'number'
                ? error.upstreamStatus
                : (typeof error?.status === 'number' ? error.status : undefined);
            const code = typeof error?.code === 'string' && error.code
                ? error.code
                : (status !== undefined ? `http_${status}` : 'probe_failed');
            const message = typeof error?.detail === 'string' && error.detail
                ? error.detail
                : String(error?.message || error || 'Failed to fetch model list.');
            return {
                ok: false,
                code,
                ...(status !== undefined ? { status } : {}),
                message,
            };
        }
    }

    return {
        getQuickProviderCatalog,
        listSavedSecrets,
        selectMainProfile,
        setAuxiliaryConfig,
        createQuickProfile,
        updateQuickProfile,
        deleteProfile,
        listModelsForDraft,
    };
}
