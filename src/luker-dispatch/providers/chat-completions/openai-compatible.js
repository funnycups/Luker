// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Shared OpenAI-compatible chat-completions dispatch covering 12 providers
// that speak the OpenAI Chat Completions wire format and share one upstream
// fetch/relay tail.
//
// Providers routed here (dispatch key = ctx.body.chat_completion_source):
//   OPENAI, OPENROUTER, CUSTOM, PERPLEXITY, GROQ, FIREWORKS, NANOGPT,
//   POLLINATIONS, MOONSHOT, ZAI, SILICONFLOW, WORKERS_AI
//
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express request/response.

import {
    CHAT_COMPLETION_SOURCES,
    GEMINI_SAFETY,
    OPENROUTER_HEADERS,
    POLLINATIONS_ENDPOINT,
    SILICONFLOW_ENDPOINT,
    ZAI_ENDPOINT,
} from '../../../constants.js';
import { createHmac } from 'node:crypto';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { NANOGPT_HOST } from '../../../nanogpt-host.js';
import { CustomAuthError, redactCustomKey, resolveCustomAuth } from '../../../custom-auth.js';
import { addClientNameHeaders } from '../../../additional-headers.js';
import { mergeHeadersCaseInsensitive, shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';
import { getCookieSecret } from '../../../users.js';
import { TEXT_COMPLETION_MODELS } from '../../../endpoints/tokenizers.js';
import {
    getConfigValue,
    uuidv4,
} from '../../../util.js';
import { createDispatchHttpError } from '../../context.js';
import { normalizeProviderBaseUrl } from '../../../util/base-url.js';
import { createFetchAbortError } from '../../../util/node-fetch.js';
import {
    addAssistantPrefix,
    addOpenRouterSignatures,
    cachingAtDepthForOpenRouterClaude,
    cachingSystemPromptForOpenRouter,
    convertTextCompletionPrompt,
    embedOpenRouterMedia,
    getPromptNames,
    postProcessPrompt,
    PROMPT_PROCESSING_TYPE,
    renameAssistantReasoningToReasoningContent,
    serializeOutboundMessagesForSource,
    stripNonChatReplayFields,
} from '../../../prompt-converters.js';
import { GeminiHistoryCache } from '../../gemini-history-cache.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { passthroughReasoningEffort, applyReasoningExclude, normalizeReasoningToken } from './reasoning-params.js';
import { applyAdditionalParameters } from './custom-params.js';
import { hoistToolMediaToUserMessages } from './tool-media.js';
import {
    emitCapabilityConflict,
    handleProviderDispatchError,
    relayUpstreamResponse,
    resolveClaudeCacheConfig,
    resolveProxyCapableEndpoint,
} from './upstream-relay.js';
import {
    normalizeChatRequest,
    resolveModelCapabilities,
    resolveReasoningEffort,
    validateChatRequest,
} from '../../../../public/scripts/lib/provider-capabilities.js';

const geminiHistoryCache = new GeminiHistoryCache();

const API_OPENAI = 'https://api.openai.com/v1';
const API_PERPLEXITY = 'https://api.perplexity.ai';
const API_GROQ = 'https://api.groq.com/openai/v1';
const API_NANOGPT = `${NANOGPT_HOST}/api/v1`;
const API_POLLINATIONS = 'https://gen.pollinations.ai/v1';
const API_POLLINATIONS_ANON = 'https://text.pollinations.ai/v1';
const API_MOONSHOT = 'https://api.moonshot.ai/v1';
const API_FIREWORKS = 'https://api.fireworks.ai/inference/v1';
const API_ZAI_COMMON = 'https://api.z.ai/api/paas/v4';
const API_ZAI_CODING = 'https://api.z.ai/api/coding/paas/v4';
const API_SILICONFLOW = 'https://api.siliconflow.com/v1';
const API_SILICONFLOW_CN = 'https://api.siliconflow.cn/v1';
const API_WORKERS_AI = 'https://api.cloudflare.com/client/v4/accounts';

/**
 * Lazily-cached HMAC key (instance cookie secret) for session-affinity hashing.
 * @type {string|undefined}
 */
let affinityKey;
function getAffinityKey() {
    if (affinityKey === undefined) {
        affinityKey = getCookieSecret(globalThis.DATA_ROOT);
    }
    return affinityKey;
}

// Cache for cacheable (writing) OpenRouter model IDs, populated on demand by
// isOpenRouterModelCacheable.
const openRouterCacheableModels = [];

/**
 * Build a minimal request shim for helpers expecting `.body` (e.g. getPromptNames).
 * @param {object} ctx DispatchContext
 * @returns {{ body: any }}
 */
function shim(ctx) {
    return { body: ctx.body };
}

/**
 * Resolve Gemini system-prompt caching toggle from body or config.yaml.
 * @param {object} body ctx.body
 */
function resolveGeminiSystemPromptCache(body) {
    const fromBody = body?.gemini_enable_system_prompt_cache;
    return typeof fromBody === 'boolean'
        ? fromBody
        : getConfigValue('gemini.enableSystemPromptCache', false, 'boolean');
}

/**
 * @param {object} body ctx.body
 * @returns {string[] | undefined}
 */
function getOpenRouterTransforms(body) {
    switch (body.middleout) {
        case 'on': return ['middle-out'];
        case 'off': return [];
        case 'auto': return undefined;
    }
}

/**
 * @param {object} body ctx.body
 * @returns {any[]}
 */
function getOpenRouterPlugins(body) {
    const plugins = [];
    if (body.enable_web_search) plugins.push({ 'id': 'web' });
    return plugins;
}

/**
 * Query OpenRouter's models endpoint to verify prompt-cache write support.
 * @param {object} ctx DispatchContext
 * @param {string} modelId
 * @returns {Promise<boolean|null>} true/false when verified from the models
 *   API, null when verification could not be performed (network failure,
 *   non-ok response, unexpected payload).
 */
async function isOpenRouterModelCacheable(ctx, modelId, apiUrl = 'https://openrouter.ai/api/v1') {
    const modelsUrl = `${apiUrl.replace(/\/+$/, '')}/models`;
    const cacheKey = `${modelsUrl}#${modelId}`;
    if (openRouterCacheableModels.includes(cacheKey)) return true;
    if (ctx.signal?.aborted) {
        throw createFetchAbortError(ctx.signal.reason);
    }
    try {
        const response = await ctx.fetch(modelsUrl, {
            method: 'GET',
            headers: { 'Accept': 'application/json' },
            signal: ctx.signal,
        });
        if (!response.ok) {
            console.warn(`OpenRouter models API returned ${response.status}: ${response.statusText}`);
            return null;
        }
        /** @type {any} */
        const data = await response.json();
        if (!Array.isArray(data?.data)) {
            console.warn('OpenRouter API response format unexpected');
            return null;
        }
        const model = data.data.find(m => m.id === modelId);
        if (!model) return false;
        const supportsCache = model?.pricing?.input_cache_write != null;
        if (supportsCache) openRouterCacheableModels.push(cacheKey);
        return supportsCache;
    } catch (error) {
        if (ctx.signal?.aborted) {
            throw error;
        }
        console.warn(`Failed to check OpenRouter cache support for ${modelId}:`, error.message);
        return null;
    }
}

/**
 * Mutates bodyParams to request `json_object` output and appends a schema-hint
 * user message for providers without native json_schema support.
 * @param {object} bodyParams
 * @param {any[]} messages
 * @param {object} jsonSchema
 */
function setJsonObjectFormat(bodyParams, messages, jsonSchema) {
    bodyParams.response_format = { type: 'json_object' };
    const message = {
        role: 'user',
        content: `JSON schema for the response:\n${JSON.stringify(jsonSchema.value, null, 4)}`,
    };
    messages.push(message);
}

// ---------------------------------------------------------------------------
// Per-provider resolvers. Each returns:
//   { apiUrl, apiKey, headers, bodyParams }
// or throws (async allowed) to short-circuit dispatch.
// ---------------------------------------------------------------------------

/** OPENAI */
async function resolveOpenAI(ctx) {
    const body = ctx.body;
    const isTextCompletion = detectTextCompletion(body);
    const endpoint = resolveProxyCapableEndpoint('openai', body, API_OPENAI, SECRET_KEYS.OPENAI, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    const headers = {};
    /** @type {any} */
    const bodyParams = {
        logprobs: body.logprobs,
        top_logprobs: undefined,
    };
    if (!isTextCompletion && bodyParams.logprobs > 0) {
        bodyParams.top_logprobs = bodyParams.logprobs;
        bodyParams.logprobs = true;
    }
    if (!isTextCompletion && body.stream) {
        // Native OpenAI Chat Completions streaming requires explicit opt-in to emit usage.
        bodyParams.stream_options = { include_usage: true };
    }
    if (getConfigValue('openai.randomizeUserId', false, 'boolean')) {
        bodyParams.user = uuidv4();
    }
    if (endpoint.mode !== 'official' && Array.isArray(body.messages)) {
        renameAssistantReasoningToReasoningContent(body.messages);
    }
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

/** OPENROUTER */
async function resolveOpenRouter(ctx) {
    const body = ctx.body;
    const endpoint = resolveProxyCapableEndpoint('openrouter', body, 'https://openrouter.ai/api/v1', SECRET_KEYS.OPENROUTER, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    /** @type {any} */
    const headers = { ...OPENROUTER_HEADERS };
    const includeReasoning = Boolean(body.include_reasoning);
    const { cacheTTL, enableSystemPromptCache, cachingAtDepth } = resolveClaudeCacheConfig(body);
    /** @type {any} */
    const bodyParams = {
        transforms: getOpenRouterTransforms(body),
        plugins: getOpenRouterPlugins(body),
        reasoning: {},
    };
    applyReasoningExclude(bodyParams.reasoning, includeReasoning);
    if (body.logprobs > 0) {
        bodyParams.top_logprobs = body.logprobs;
        bodyParams.logprobs = true;
    }
    if (body.min_p !== undefined) bodyParams.min_p = body.min_p;
    if (body.top_a !== undefined) bodyParams.top_a = body.top_a;
    if (body.repetition_penalty !== undefined) bodyParams.repetition_penalty = body.repetition_penalty;
    if (Array.isArray(body.provider) && body.provider.length > 0) {
        bodyParams.provider = {
            allow_fallbacks: body.allow_fallbacks ?? true,
            order: body.provider ?? [],
        };
    }
    if (Array.isArray(body.quantizations) && body.quantizations.length > 0) {
        bodyParams.provider ??= {};
        bodyParams.provider.quantizations = body.quantizations;
    }
    if (body.use_fallback) bodyParams.route = 'fallback';
    const openrouterEffort = passthroughReasoningEffort(body.reasoning_effort);
    if (openrouterEffort) bodyParams.reasoning.effort = openrouterEffort;
    if (body.verbosity) bodyParams.verbosity = body.verbosity;
    if (body.json_schema) {
        bodyParams.response_format = {
            type: 'json_schema',
            json_schema: {
                name: body.json_schema.name,
                strict: body.json_schema.strict ?? true,
                schema: body.json_schema.value,
            },
        };
    }
    const isClaude = /^~?anthropic\/claude/.test(body.model); // "~" marks the "latest" aliases
    const isGemini = /google\/gemini/.test(body.model);
    const enableGeminiSystemPromptCache = resolveGeminiSystemPromptCache(body);
    const enableGeminiHistoryCache = typeof body.gemini_enable_history_cache === 'boolean'
        ? body.gemini_enable_history_cache
        : getConfigValue('gemini.enableHistoryCache', false, 'boolean');
    const modelCacheSupport = (isGemini && (enableGeminiSystemPromptCache || enableGeminiHistoryCache))
        ? await isOpenRouterModelCacheable(ctx, body.model, apiUrl)
        : false;
    // The models API is only advisory for cache eligibility. When it cannot be
    // reached, fall back to sending the request without markers instead of
    // failing the whole generation; the provider ignores stray cache markers.
    if (isGemini && enableGeminiHistoryCache && modelCacheSupport === false) {
        throw createDispatchHttpError('OpenRouter Gemini history cache: this model does not support explicit caching.', 400);
    }
    if (isGemini && enableGeminiHistoryCache && modelCacheSupport === null) {
        console.warn('OpenRouter Gemini history cache: model cache support could not be verified, skipping markers for this request.');
    }
    const isCacheableGemini = modelCacheSupport === true;
    if (Array.isArray(body.messages)) {
        addOpenRouterSignatures(body.messages, body.model);
        if (isClaude) {
            if (enableSystemPromptCache) {
                cachingSystemPromptForOpenRouter(body.messages, cacheTTL);
            }
            if (cachingAtDepth !== -1) {
                cachingAtDepthForOpenRouterClaude(body.messages, cachingAtDepth, cacheTTL);
            }
        }
        if (isCacheableGemini && enableGeminiSystemPromptCache && !enableGeminiHistoryCache) {
            cachingSystemPromptForOpenRouter(body.messages);
        }
    }
    if (isGemini) bodyParams.safety_settings = GEMINI_SAFETY;
    const geminiCacheOptions = isCacheableGemini && enableGeminiHistoryCache ? {
        scope: JSON.stringify([ctx.user?.handle, apiKey]),
        session: body.gemini_cache_session,
        keepRecentTurns: body.gemini_cache_keep_recent_turns
            ?? getConfigValue('gemini.cacheKeepRecentTurns', 2, 'number'),
    } : null;
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams, geminiCacheOptions };
}

/** CUSTOM */
async function resolveCustom(ctx) {
    const body = ctx.body;
    const isTextCompletion = detectTextCompletion(body);
    const customAuth = resolveCustomAuth(ctx.user?.directories, body);
    const apiUrl = customAuth?.endpoint ?? normalizeProviderBaseUrl('custom', body.custom_url);
    const apiKey = customAuth
        ? customAuth.key
        : (shouldSuppressSavedSecretForCustomHeaders(body) ? '' : ctx.secrets.read(SECRET_KEYS.CUSTOM));
    /** @type {any} */
    const headers = {};
    /** @type {any} */
    const bodyParams = {
        logprobs: body.logprobs,
        top_logprobs: undefined,
    };
    if (!isTextCompletion && bodyParams.logprobs > 0) {
        bodyParams.top_logprobs = bodyParams.logprobs;
        bodyParams.logprobs = true;
    }
    if (body.min_p !== undefined) bodyParams.min_p = body.min_p;
    if (body.top_a !== undefined) bodyParams.top_a = body.top_a;
    if (body.repetition_penalty !== undefined) bodyParams.repetition_penalty = body.repetition_penalty;
    renameAssistantReasoningToReasoningContent(body.messages);
    if (body.json_schema) {
        bodyParams.response_format = {
            type: 'json_schema',
            json_schema: {
                name: body.json_schema.name,
                strict: body.json_schema.strict ?? true,
                schema: body.json_schema.value,
            },
        };
    }
    return { apiUrl, apiKey, headers, bodyParams, customAuth };
}

/** PERPLEXITY */
async function resolvePerplexity(ctx) {
    const body = ctx.body;
    const endpoint = resolveProxyCapableEndpoint('perplexity', body, API_PERPLEXITY, SECRET_KEYS.PERPLEXITY, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    const headers = {};
    /** @type {any} */
    const bodyParams = {};
    const effort = passthroughReasoningEffort(body.reasoning_effort);
    const perplexityCaps = resolveModelCapabilities(body.model, { source: CHAT_COMPLETION_SOURCES.PERPLEXITY });
    if (effort && (endpoint.mode !== 'official' || perplexityCaps.reasoning.mode !== 'none')) {
        bodyParams.reasoning_effort = effort;
    }
    let preparedMessages = stripNonChatReplayFields(body.messages);
    if (endpoint.mode === 'official' && Array.isArray(preparedMessages)) {
        preparedMessages = preparedMessages.map((msg) => {
            if (!msg || typeof msg !== 'object' || (!('reasoning' in msg) && !('reasoning_content' in msg))) {
                return msg;
            }
            const clone = { ...msg };
            delete clone.reasoning;
            delete clone.reasoning_content;
            return clone;
        });
    }
    body.messages = postProcessPrompt(preparedMessages, PROMPT_PROCESSING_TYPE.STRICT, getPromptNames(shim(ctx)));
    if (body.json_schema) {
        bodyParams.response_format = {
            type: 'json_schema',
            json_schema: { schema: body.json_schema.value },
        };
    }
    if (endpoint.mode !== 'official' && Array.isArray(body.messages)) {
        renameAssistantReasoningToReasoningContent(body.messages);
    }
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

/** GROQ */
async function resolveGroq(ctx) {
    const body = ctx.body;
    const endpoint = resolveProxyCapableEndpoint('groq', body, API_GROQ, SECRET_KEYS.GROQ, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    const headers = {};
    /** @type {any} */
    const bodyParams = {};
    const groqCaps = resolveModelCapabilities(body.model, { source: CHAT_COMPLETION_SOURCES.GROQ });
    const groqToken = normalizeReasoningToken(body.reasoning_effort);
    if (groqToken === 'off') {
        if (groqCaps.reasoning.offBehavior === 'none') {
            bodyParams.reasoning_effort = 'none';
        } else if (groqCaps.reasoning.offBehavior === 'hidden_format' && groqCaps.reasoning.supportsReasoningFormat) {
            bodyParams.reasoning_format = 'hidden';
        }
    } else if (groqToken !== 'auto' && groqCaps.reasoning.mode === 'effort') {
        const effort = resolveReasoningEffort(groqToken, groqCaps);
        if (effort) bodyParams.reasoning_effort = effort;
    }
    if (body.json_schema) {
        bodyParams.response_format = {
            type: 'json_schema',
            json_schema: {
                name: body.json_schema.name,
                description: body.json_schema.description,
                schema: body.json_schema.value,
                strict: body.json_schema.strict ?? true,
            },
        };
    }
    if (endpoint.mode !== 'official' && Array.isArray(body.messages)) {
        renameAssistantReasoningToReasoningContent(body.messages);
    }
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

/** FIREWORKS */
async function resolveFireworks(ctx) {
    const body = ctx.body;
    const endpoint = resolveProxyCapableEndpoint('fireworks', body, API_FIREWORKS, SECRET_KEYS.FIREWORKS, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    const headers = {};
    /** @type {any} */
    const bodyParams = {};
    const effort = passthroughReasoningEffort(body.reasoning_effort);
    if (effort) {
        bodyParams.reasoning_effort = effort;
    }
    if (body.json_schema) {
        bodyParams.response_format = {
            type: 'json_schema',
            json_schema: {
                name: body.json_schema.name,
                description: body.json_schema.description,
                schema: body.json_schema.value,
                strict: body.json_schema.strict ?? true,
            },
        };
    }
    if (body.chat_id) {
        headers['x-session-affinity'] = createHmac('sha256', getAffinityKey()).update(body.chat_id).digest('hex').slice(0, 16);
    }
    renameAssistantReasoningToReasoningContent(body.messages);
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

/** NANOGPT */
async function resolveNanogpt(ctx) {
    const body = ctx.body;
    const endpoint = resolveProxyCapableEndpoint('nanogpt', body, API_NANOGPT, SECRET_KEYS.NANOGPT, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    /** @type {any} */
    const headers = {};
    /** @type {any} */
    const bodyParams = {};
    const { cacheTTL, enableSystemPromptCache, cachingAtDepth } = resolveClaudeCacheConfig(body);
    if (body.nanogpt_provider) headers['X-Provider'] = body.nanogpt_provider;
    if (body.nanogpt_payg_override) {
        headers['X-Billing-Mode'] = 'paygo';
        bodyParams.billing_mode = 'paygo';
    }
    if (body.enable_web_search && !/:online$/.test(body.model)) {
        body.model = `${body.model}:online`;
    }
    if (body.min_p !== undefined) bodyParams.min_p = body.min_p;
    if (body.top_a !== undefined) bodyParams.top_a = body.top_a;
    if (body.repetition_penalty !== undefined) bodyParams.repetition_penalty = body.repetition_penalty;
    const effort = passthroughReasoningEffort(body.reasoning_effort);
    const reasoning = {};
    if (effort) reasoning.effort = effort;
    if (!body.include_reasoning) reasoning.exclude = true;
    if (Object.keys(reasoning).length) bodyParams.reasoning = reasoning;
    const isClaude = /(?:^|\/)claude[-_]/.test(body.model);
    if (isClaude && cachingAtDepth !== -1 && Array.isArray(body.messages)) {
        // Inline markers replace NanoGPT's automatic placement, so the system prompt needs its own
        if (enableSystemPromptCache) {
            cachingSystemPromptForOpenRouter(body.messages, cacheTTL);
        }

        cachingAtDepthForOpenRouterClaude(body.messages, cachingAtDepth, cacheTTL);
    }

    if (isClaude && (enableSystemPromptCache || cachingAtDepth !== -1)) {
        bodyParams.cache_control = { 'enabled': true, 'ttl': cacheTTL };
    }
    renameAssistantReasoningToReasoningContent(body.messages);
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

/** POLLINATIONS */
async function resolvePollinations(ctx) {
    const body = ctx.body;
    const isAnonymous = body.pollinations_endpoint === POLLINATIONS_ENDPOINT.ANONYMOUS;
    const defaultApiUrl = isAnonymous ? API_POLLINATIONS_ANON : API_POLLINATIONS;
    const endpoint = resolveProxyCapableEndpoint('pollinations', body, defaultApiUrl, SECRET_KEYS.POLLINATIONS, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.mode === 'official' && isAnonymous && !shouldSuppressSavedSecretForCustomHeaders(body)
        ? 'anonymous'
        : endpoint.apiKey;
    const headers = {};
    /** @type {any} */
    const bodyParams = {
        seed: body.seed ?? Math.floor(Math.random() * 99999999),
    };
    if (!isAnonymous || endpoint.mode !== 'official') {
        const effort = passthroughReasoningEffort(body.reasoning_effort);
        if (effort) bodyParams.reasoning_effort = effort;
        if (body.json_schema) {
            bodyParams.response_format = {
                type: 'json_schema',
                json_schema: { schema: body.json_schema.value },
            };
        }
    }
    renameAssistantReasoningToReasoningContent(body.messages);
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

function applyKimiPartial(messages, content, name) {
    if (!Array.isArray(messages) || !messages.length) {
        return;
    }
    const toolInvolved = messages.some((message) =>
        (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) || message?.role === 'tool');
    if (toolInvolved) {
        return;
    }
    const prefix = typeof content === 'string' ? content : '';
    const last = messages[messages.length - 1];
    if (last?.role === 'assistant' && (typeof last.content === 'string' || last.content == null)) {
        last.content = `${last.content ?? ''}${prefix}`;
        last.partial = true;
        return;
    }
    const injected = { role: 'assistant', content: prefix, partial: true };
    if (name) {
        injected.name = String(name);
    }
    messages.push(injected);
}

function applyMoonshotReasoningParams(bodyParams, model, effort) {
    const token = normalizeReasoningToken(effort);
    const caps = resolveModelCapabilities(model, { source: CHAT_COMPLETION_SOURCES.MOONSHOT });
    if (caps.reasoning.mode === 'effort') {
        const mapped = resolveReasoningEffort(token, caps);
        if (mapped) bodyParams.reasoning_effort = mapped;
        return;
    }
    if (caps.reasoning.mode !== 'thinking_toggle') {
        return;
    }
    if (caps.reasoning.alwaysOn) {
        if (token !== 'off') {
            bodyParams.thinking = { type: 'enabled' };
        }
        return;
    }
    if (caps.reasoning.preservesHistoryKey === 'keep_all') {
        // keep:'all' = Preserved Thinking. K2.6's server default is keep:null,
        // which silently drops echoed historical reasoning_content — without
        // this, the reasoning we replay from chat history is ignored upstream.
        bodyParams.thinking = { type: token === 'off' ? 'disabled' : 'enabled', keep: 'all' };
        return;
    }
    if (token !== 'auto') {
        bodyParams.thinking = { type: token === 'off' ? 'disabled' : 'enabled' };
    }
}

/** MOONSHOT */
async function resolveMoonshot(ctx) {
    const body = ctx.body;
    const endpoint = resolveProxyCapableEndpoint('moonshot', body, API_MOONSHOT, SECRET_KEYS.MOONSHOT, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    const headers = {};
    /** @type {any} */
    const bodyParams = {};
    applyMoonshotReasoningParams(bodyParams, body.model, body.reasoning_effort);
    // Kimi K3 / K2.7-code always keep Preserved Thinking; K2.6 with thinking.keep="all" does too.
    // In all cases, previous turns' reasoning must be echoed as `reasoning_content` (Moonshot's
    // field name), not `reasoning` (which is what setOpenAIMessages / getChat emit). Rename in place.
    renameAssistantReasoningToReasoningContent(body.messages);
    if (body.json_schema) {
        setJsonObjectFormat(bodyParams, body.messages, body.json_schema);
    } else if (body.kimi_partial === true) {
        applyKimiPartial(body.messages, body.kimi_partial_content, body.kimi_partial_name);
    } else {
        addAssistantPrefix(body.messages, body.tools, 'partial');
    }
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

/** ZAI */
async function resolveZai(ctx) {
    const body = ctx.body;
    const defaultApiUrl = body.zai_endpoint === ZAI_ENDPOINT.CODING ? API_ZAI_CODING : API_ZAI_COMMON;
    const endpoint = resolveProxyCapableEndpoint('zai', body, defaultApiUrl, SECRET_KEYS.ZAI, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    const headers = { 'Accept-Language': 'en-US,en' };
    /** @type {any} */
    const bodyParams = {};
    const zaiCaps = resolveModelCapabilities(body.model, { source: CHAT_COMPLETION_SOURCES.ZAI });
    const zaiToken = normalizeReasoningToken(body.reasoning_effort);
    if (zaiToken === 'off') {
        // Always-thinking models (e.g. glm-5.3) reject `thinking: { type: "disabled" }`.
        if (!zaiCaps.reasoning.alwaysOn && zaiCaps.reasoning.canDisable) {
            bodyParams.thinking = { type: 'disabled' };
        }
    } else if (zaiToken !== 'auto') {
        bodyParams.thinking = { type: 'enabled' };
        if (zaiCaps.reasoning.mode !== 'thinking_toggle') {
            bodyParams.reasoning_effort = zaiToken;
        }
    }
    if (body.json_schema) {
        setJsonObjectFormat(bodyParams, body.messages, body.json_schema);
    }
    renameAssistantReasoningToReasoningContent(body.messages);
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

/** SILICONFLOW */
async function resolveSiliconflow(ctx) {
    const body = ctx.body;
    const defaultApiUrl = body.siliconflow_endpoint === SILICONFLOW_ENDPOINT.CN
        ? API_SILICONFLOW_CN : API_SILICONFLOW;
    const endpoint = resolveProxyCapableEndpoint('siliconflow', body, defaultApiUrl, SECRET_KEYS.SILICONFLOW, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    const headers = {};
    /** @type {any} */
    const bodyParams = {};
    if (body.min_p !== undefined) bodyParams.min_p = body.min_p;
    const siliconflowToken = normalizeReasoningToken(body.reasoning_effort);
    if (siliconflowToken !== 'auto') {
        bodyParams.enable_thinking = siliconflowToken !== 'off';
    }
    if (body.json_schema) {
        setJsonObjectFormat(bodyParams, body.messages, body.json_schema);
    }
    renameAssistantReasoningToReasoningContent(body.messages);
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

/**
 * WORKERS_AI
 * Constructs a per-account URL on the official endpoint, or honors explicit
 * `base_url` / `reverse_proxy` overrides.
 */
async function resolveWorkersai(ctx) {
    const body = ctx.body;
    const hasOverride = Boolean(String(body.reverse_proxy || '').trim() || String(body.base_url || '').trim());
    let defaultApiUrl = '';
    if (!hasOverride) {
        const accountId = String(body.workers_ai_account_id || '').trim();
        if (!accountId) {
            throw createDispatchHttpError('Cloudflare Workers AI Account ID is missing.', 400);
        }
        defaultApiUrl = `${API_WORKERS_AI}/${encodeURIComponent(accountId)}/ai/v1`;
    }
    const endpoint = resolveProxyCapableEndpoint('workers_ai', body, defaultApiUrl, SECRET_KEYS.WORKERS_AI, ctx);
    const apiUrl = endpoint.url;
    const apiKey = endpoint.apiKey;
    const headers = {};
    /** @type {any} */
    const bodyParams = { repetition_penalty: body.repetition_penalty };
    const effort = passthroughReasoningEffort(body.reasoning_effort);
    if (effort) bodyParams.reasoning_effort = effort;
    if (body.json_schema) {
        bodyParams.response_format = {
            type: 'json_schema',
            json_schema: body.json_schema.value,
        };
    }
    renameAssistantReasoningToReasoningContent(body.messages);
    return { apiUrl, apiKey, endpointMode: endpoint.mode, headers, bodyParams };
}

const RESOLVERS = {
    [CHAT_COMPLETION_SOURCES.OPENAI]: resolveOpenAI,
    [CHAT_COMPLETION_SOURCES.OPENROUTER]: resolveOpenRouter,
    [CHAT_COMPLETION_SOURCES.CUSTOM]: resolveCustom,
    [CHAT_COMPLETION_SOURCES.PERPLEXITY]: resolvePerplexity,
    [CHAT_COMPLETION_SOURCES.GROQ]: resolveGroq,
    [CHAT_COMPLETION_SOURCES.FIREWORKS]: resolveFireworks,
    [CHAT_COMPLETION_SOURCES.NANOGPT]: resolveNanogpt,
    [CHAT_COMPLETION_SOURCES.POLLINATIONS]: resolvePollinations,
    [CHAT_COMPLETION_SOURCES.MOONSHOT]: resolveMoonshot,
    [CHAT_COMPLETION_SOURCES.ZAI]: resolveZai,
    [CHAT_COMPLETION_SOURCES.SILICONFLOW]: resolveSiliconflow,
    [CHAT_COMPLETION_SOURCES.WORKERS_AI]: resolveWorkersai,
};

/**
 * Detect text-completion mode.
 * @param {object} body ctx.body
 */
function detectTextCompletion(body) {
    return Boolean(body.model && TEXT_COMPLETION_MODELS.includes(body.model)) || typeof body.messages === 'string';
}

/**
 * Dispatch a chat-completion request to one of 12 OpenAI-compatible upstreams.
 * Results flow via ctx.emit.{head,chunk,end,error}. Never touches Express.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchOpenAICompatible(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();
    const source = body.chat_completion_source;
    const resolver = RESOLVERS[source];
    if (!resolver) {
        console.warn('This chat completion source is not supported yet.');
        const err = createDispatchHttpError(`OpenAI-compatible dispatch: unsupported source: ${source}`, 400);
        ctx.inspection.fail(err, 400);
        ctx.emit.error(err);
        return;
    }

    // Declared outside the try block: the error path below removes a managed Custom key from logs and errors.
    let customAuth;
    try {
        const isTextCompletion = detectTextCompletion(body);
        if (!isTextCompletion && Array.isArray(body.messages)) {
            body.messages = hoistToolMediaToUserMessages(body.messages);
            embedOpenRouterMedia(body.messages, { audio: true, video: true });
        }
        const resolved = await resolver(ctx);
        const { apiUrl, apiKey, endpointMode = 'official', headers, bodyParams, geminiCacheOptions } = resolved;
        customAuth = resolved.customAuth;
        if (ctx.signal?.aborted) {
            throw createFetchAbortError(ctx.signal.reason);
        }

        // Reasoning effort. Official OpenAI is gated by the declarative capability table.
        // Custom and custom-endpoint routes with unknown model families forward any resolved effort.
        const isCustomEndpoint = endpointMode !== 'official';
        const modelCaps = resolveModelCapabilities(body.model, { source, isCustomEndpoint });
        if (source === CHAT_COMPLETION_SOURCES.CUSTOM || (isCustomEndpoint && modelCaps.vendor === 'unknown')) {
            const effort = passthroughReasoningEffort(body.reasoning_effort);
            if (effort && bodyParams.reasoning_effort === undefined && bodyParams.thinking === undefined && bodyParams.enable_thinking === undefined) {
                bodyParams.reasoning_effort = effort;
            }
        } else if (source === CHAT_COMPLETION_SOURCES.OPENAI && modelCaps.reasoning.mode === 'effort') {
            const effort = resolveReasoningEffort(body.reasoning_effort, modelCaps);
            if (effort) bodyParams.reasoning_effort = effort;
        }

        // Verbosity — OPENAI/CUSTOM only, gated by model capability.
        if (body.verbosity && [CHAT_COMPLETION_SOURCES.CUSTOM, CHAT_COMPLETION_SOURCES.OPENAI].includes(source)) {
            if (modelCaps.params.verbosity === 'supported') {
                bodyParams.verbosity = body.verbosity;
            }
        }

        // Missing API key check (CUSTOM is exempt because it may be a local server).
        const hasSelfSuppliedAuth = !customAuth && shouldSuppressSavedSecretForCustomHeaders(body);
        if (endpointMode === 'official' && !apiKey && !hasSelfSuppliedAuth && source !== CHAT_COMPLETION_SOURCES.CUSTOM) {
            console.warn('OpenAI API key is missing.');
            const err = createDispatchHttpError('OpenAI API key is missing.', 400);
            ctx.inspection.fail(err, 400);
            ctx.emit.error(err);
            return;
        }

        // Custom stop sequences.
        if (Array.isArray(body.stop) && body.stop.length > 0) {
            bodyParams.stop = body.stop;
        }

        const textPrompt = isTextCompletion ? convertTextCompletionPrompt(body.messages) : '';
        const endpointUrl = isTextCompletion && source !== CHAT_COMPLETION_SOURCES.OPENROUTER
            ? `${apiUrl}/completions`
            : `${apiUrl}/chat/completions`;

        // Tools/tool_choice (chat-completion only).
        if (!isTextCompletion && Array.isArray(body.tools) && body.tools.length > 0) {
            if (source === CHAT_COMPLETION_SOURCES.OPENAI && !isCustomEndpoint) {
                const capabilityConflict = validateChatRequest({
                    source,
                    model: body.model,
                    hasTools: true,
                    reasoningEffort: body.reasoning_effort,
                });
                if (capabilityConflict) {
                    emitCapabilityConflict(ctx, capabilityConflict, 'OpenAI');
                    return;
                }
            }
            bodyParams.tools = body.tools;
            bodyParams.tool_choice = body.tool_choice;
        }

        // Fallback json_schema translation when the resolver did not already
        // set response_format (e.g. GROQ/FIREWORKS/OPENROUTER/CUSTOM handle
        // this themselves; OPENAI does not).
        if (body.json_schema && !bodyParams.response_format) {
            bodyParams.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: body.json_schema.name,
                    strict: body.json_schema.strict ?? true,
                    schema: body.json_schema.value,
                },
            };
        }

        /** @type {any} */
        const requestBody = {
            'messages': isTextCompletion === false
                ? serializeOutboundMessagesForSource(body.messages, source, {
                    isCustomEndpoint,
                    preserveToolCallExtraContent: isCustomEndpoint,
                    preserveReasoningContent: isCustomEndpoint,
                })
                : undefined,
            'prompt': isTextCompletion === true ? textPrompt : undefined,
            'model': body.model,
            'temperature': body.temperature,
            'max_tokens': body.max_tokens,
            'max_completion_tokens': body.max_completion_tokens,
            'stream': body.stream,
            'presence_penalty': body.presence_penalty,
            'frequency_penalty': body.frequency_penalty,
            'top_p': body.top_p,
            'top_k': body.top_k,
            'stop': isTextCompletion === false ? body.stop : undefined,
            'logit_bias': body.logit_bias,
            'seed': body.seed,
            'n': body.n,
            ...bodyParams,
        };

        if (geminiCacheOptions) {
            const plan = geminiHistoryCache.apply(requestBody, geminiCacheOptions);
            if (plan.reason === 'no-history' && resolveGeminiSystemPromptCache(body)) {
                cachingSystemPromptForOpenRouter(requestBody.messages);
            }
            console.debug('OpenRouter Gemini history cache:', plan);
        }

        const openAITokenLimitParameter = source === CHAT_COMPLETION_SOURCES.OPENAI && !isTextCompletion
            ? body.openai_token_limit_parameter
            : undefined;
        const explicitOpenAITokenLimit = openAITokenLimitParameter === 'max_tokens'
            ? (body.max_tokens ?? body.max_completion_tokens)
            : openAITokenLimitParameter === 'max_completion_tokens'
                ? (body.max_completion_tokens ?? body.max_tokens)
                : undefined;

        // Unified capability normalization before applying user custom_include_body overrides.
        const thinkingActive = bodyParams.thinking?.type === 'enabled'
            ? true
            : (typeof bodyParams.enable_thinking === 'boolean' ? bodyParams.enable_thinking : undefined);
        normalizeChatRequest(requestBody, {
            source,
            model: body.model,
            resolvedEffort: bodyParams.reasoning_effort ?? bodyParams.reasoning?.effort,
            reasoningActive: thinkingActive,
            isCustomEndpoint,
        });

        // Respect explicit OpenAI output token limit parameter overrides when requested by the caller.
        if (openAITokenLimitParameter === 'max_tokens') {
            if (explicitOpenAITokenLimit !== undefined) requestBody.max_tokens = explicitOpenAITokenLimit;
            delete requestBody.max_completion_tokens;
        } else if (openAITokenLimitParameter === 'max_completion_tokens') {
            if (explicitOpenAITokenLimit !== undefined) requestBody.max_completion_tokens = explicitOpenAITokenLimit;
            delete requestBody.max_tokens;
        }

        applyAdditionalParameters(requestBody, headers, body);
        if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
            addClientNameHeaders(headers);
        }

        const requestHeaders = {
            'Content-Type': 'application/json',
            ...(customAuth
                ? customAuth.headers
                : (apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {})),
        };
        mergeHeadersCaseInsensitive(requestHeaders, headers);
        const safeWireBody = redactCustomKey(customAuth, requestBody);
        ctx.inspection.attach(
            endpointUrl,
            resolveEffectiveApiKey(requestHeaders, apiKey, ['authorization', 'x-api-key', 'api-key', 'x-goog-api-key']),
            safeWireBody,
        );

        console.debug('Chat Completion request:', safeWireBody);

        const resp = await ctx.fetch(endpointUrl, {
            method: 'POST',
            headers: requestHeaders,
            body: JSON.stringify(requestBody),
            signal: ctx.signal,
            ...(customAuth?.redirect ? { redirect: customAuth.redirect } : {}),
        });

        await relayUpstreamResponse(ctx, resp, {
            label: 'OpenAI-compatible',
            stream: Boolean(requestBody.stream),
            logResponse: (json) => console.debug('Chat Completion response:', redactCustomKey(customAuth, json)),
            transformErrorText: customAuth?.key ? (text) => redactCustomKey(customAuth, text) : null,
        });
    } catch (err) {
        if (err instanceof CustomAuthError) {
            const authErr = createDispatchHttpError(err.message, 400, err.code);
            ctx.inspection.fail(authErr, 400);
            ctx.emit.error(authErr, { status: 400, code: err.code });
            return;
        }
        if (err?.status === 400) {
            const safeErr = customAuth?.key
                ? createDispatchHttpError(redactCustomKey(customAuth, String(err.message ?? '')), 400, err.code)
                : err;
            ctx.inspection.fail(safeErr, 400);
            ctx.emit.error(safeErr);
            return;
        }
        handleProviderDispatchError(ctx, err, 'OpenAI-compatible', {
            transformErrorText: customAuth?.key ? (text) => redactCustomKey(customAuth, text) : null,
            omitExtraProps: Boolean(customAuth?.key),
        });
    }
}
