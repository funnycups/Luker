// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Unified entry point for Luker's declarative provider/model capability tables,
// request normalization pipeline, and pre-fetch conflict validators.

import {
    CANONICAL_REASONING_TOKENS,
    DEFAULT_CAPABILITIES,
    createCapabilityConflictError,
    mergeCapabilities,
    normalizeCanonicalReasoningToken,
    normalizeModelBaseId,
    stripModelRoutingTag,
} from './schema.js';
import {
    DIRECT_SOURCES,
    PROXY_SOURCES,
    applyCapabilitiesToChatRequest,
    isParamAllowed,
    resolveReasoningEffort,
} from './normalizer.js';
import { reconcileGeminiStickyToggles, resolveGeminiCapabilities, validateGeminiRequest } from './gemini.js';
import { isClaudeForcedToolChoice, resolveClaudeCapabilities, validateClaudeRequest } from './claude.js';
import { resolveOpenAICapabilities, validateOpenAIChatRequest } from './openai.js';
import { resolveXaiCapabilities } from './xai.js';
import { resolveCohereCapabilities, validateCohereRequest } from './cohere.js';
import { resolveGroqCapabilities } from './groq.js';
import { resolveZaiCapabilities } from './zai.js';
import { resolveMoonshotCapabilities } from './moonshot.js';
import { resolveMinimaxCapabilities } from './minimax.js';
import { resolveDeepSeekCapabilities } from './deepseek.js';
import { resolvePerplexityCapabilities } from './perplexity.js';

export {
    CANONICAL_REASONING_TOKENS,
    DEFAULT_CAPABILITIES,
    DIRECT_SOURCES,
    PROXY_SOURCES,
    createCapabilityConflictError,
    isClaudeForcedToolChoice,
    isParamAllowed,
    normalizeCanonicalReasoningToken,
    normalizeModelBaseId,
    reconcileGeminiStickyToggles,
    resolveReasoningEffort,
};

/**
 * Map a chat_completion_source value to its canonical vendor table key.
 */
const SOURCE_TO_VENDOR = Object.freeze({
    openai: 'openai',
    azure_openai: 'openai',
    openai_responses: 'openai',
    claude: 'claude',
    makersuite: 'gemini',
    vertexai: 'gemini',
    gemini: 'gemini',
    xai: 'xai',
    cohere: 'cohere',
    groq: 'groq',
    zai: 'zai',
    moonshot: 'moonshot',
    minimax: 'minimax',
    deepseek: 'deepseek',
    perplexity: 'perplexity',
});

/**
 * Infer vendor table from a bare or vendor-prefixed model identifier when
 * routed through a proxy/aggregator or when source is omitted.
 * @param {unknown} model
 * @returns {string}
 */
export function inferModelVendor(model) {
    const lower = stripModelRoutingTag(normalizeModelBaseId(model)).toLowerCase();
    if (!lower) return 'unknown';
    if (/^grok(?:$|[.-])/.test(lower)) return 'xai';
    if (/^claude-/.test(lower)) return 'claude';
    if (/^(?:gpt-|o[134](?:-|$)|chatgpt-4o|davinci|babbage|code-davinci|text-(?:curie|babbage|ada)-001)/.test(lower)) return 'openai';
    if (/^(?:gemini|gemma|learnlm)|nano-banana/.test(lower)) return 'gemini';
    if (/^deepseek-/.test(lower)) return 'deepseek';
    if (/^(?:kimi-|moonshot-)/.test(lower)) return 'moonshot';
    if (/^(?:glm-|autoglm)/.test(lower)) return 'zai';
    if (/^(?:minimax-|m2-her$)/.test(lower)) return 'minimax';
    if (/^(?:command|c4ai-aya)/.test(lower)) return 'cohere';
    if (/^(?:sonar|r1-1776)/.test(lower)) return 'perplexity';
    return 'unknown';
}

const VENDOR_RESOLVERS = Object.freeze({
    gemini: (model) => resolveGeminiCapabilities(model),
    claude: (model, options) => resolveClaudeCapabilities(model, options),
    openai: (model) => resolveOpenAICapabilities(model),
    xai: (model) => resolveXaiCapabilities(model),
    cohere: (model) => resolveCohereCapabilities(model),
    groq: (model) => resolveGroqCapabilities(model),
    zai: (model) => resolveZaiCapabilities(model),
    moonshot: (model) => resolveMoonshotCapabilities(model),
    minimax: (model) => resolveMinimaxCapabilities(model),
    deepseek: (model) => resolveDeepSeekCapabilities(model),
    perplexity: (model) => resolvePerplexityCapabilities(model),
});

/**
 * Resolve the canonical ModelCapabilities record for any model ID and optional
 * chat_completion_source. Direct sources on official endpoints resolve via
 * their vendor table; proxy/aggregator sources, omitted sources, or custom
 * endpoints infer the underlying vendor from the model ID so model-intrinsic
 * rules apply uniformly without forcing the original vendor table onto custom
 * relays.
 *
 * @param {unknown} model
 * @param {{ source?: string, isCustomEndpoint?: boolean, enableAdaptiveThinking?: boolean }} [options]
 * @returns {any}
 */
export function resolveModelCapabilities(model, options = {}) {
    const source = typeof options.source === 'string' ? options.source.toLowerCase() : '';
    const inferredVendor = inferModelVendor(model);
    const vendor = options.isCustomEndpoint
        ? (inferredVendor !== 'unknown' ? inferredVendor : '')
        : (SOURCE_TO_VENDOR[source] || inferredVendor);
    const resolver = VENDOR_RESOLVERS[vendor];
    if (resolver) {
        return resolver(model, options);
    }
    return mergeCapabilities(DEFAULT_CAPABILITIES, {
        modelId: normalizeModelBaseId(model),
        vendor: 'unknown',
    });
}

/**
 * Resolve the effective context window (in tokens) for a model on a given
 * source. Prefers dynamic metadata from a fetched `modelList` when present,
 * then falls back to the declarative capability table, then to `defaultWindow`.
 *
 * @param {unknown} model
 * @param {{ source?: string, modelList?: any[], defaultWindow?: number }} [options]
 * @returns {number}
 */
export function resolveModelContextWindow(model, { source = '', modelList = null, defaultWindow = 131072 } = {}) {
    if (Array.isArray(modelList) && modelList.length > 0) {
        const record = modelList.find((item) => item?.id === model);
        if (record) {
            const dynamicCandidates = [
                record.inputTokenLimit,
                record.max_context_length,
                record.context_window,
                record.context_length,
                record.tokens,
                record.info?.contextLength,
                Array.isArray(record.properties)
                    ? Number(record.properties.find((p) => p?.property_id === 'context_window')?.value)
                    : undefined,
            ];
            for (const candidate of dynamicCandidates) {
                if (Number.isFinite(candidate) && candidate > 0) {
                    return candidate;
                }
            }
        }
    }

    const caps = resolveModelCapabilities(model, { source });
    if (Number.isFinite(caps.contextWindow) && caps.contextWindow > 0) {
        return caps.contextWindow;
    }

    return defaultWindow;
}

/**
 * Single authoritative request normalization entry point for all chat-completion
 * dispatchers. Resolves canonical model capabilities and mutates `requestBody`
 * in place before `applyAdditionalParameters` applies user YAML overrides.
 *
 * @param {Record<string, any>} requestBody
 * @param {{ source?: string, model?: unknown, resolvedEffort?: string, reasoningActive?: boolean, apiFlavor?: 'chat'|'responses', enableAdaptiveThinking?: boolean, isCustomEndpoint?: boolean }} [options]
 * @returns {any} Resolved ModelCapabilities
 */
export function normalizeChatRequest(requestBody, options = {}) {
    const model = options.model ?? requestBody?.model;
    const caps = resolveModelCapabilities(model, {
        source: options.source,
        isCustomEndpoint: options.isCustomEndpoint,
        enableAdaptiveThinking: options.enableAdaptiveThinking,
    });
    applyCapabilitiesToChatRequest(requestBody, caps, {
        source: options.source,
        resolvedEffort: options.resolvedEffort,
        reasoningActive: options.reasoningActive,
        apiFlavor: options.apiFlavor,
        isCustomEndpoint: options.isCustomEndpoint,
    });
    return caps;
}

/**
 * Unified pre-fetch capability conflict validator. Returns a non-retryable
 * HTTP 400 conflict error on documented protocol incompatibilities, or `null`.
 *
 * @param {{ source?: string, model: unknown, isCustomEndpoint?: boolean, [key: string]: any }} params
 */
export function validateChatRequest(params) {
    const source = typeof params?.source === 'string' ? params.source.toLowerCase() : '';
    const inferredVendor = inferModelVendor(params?.model);
    const vendor = params?.isCustomEndpoint
        ? (inferredVendor !== 'unknown' ? inferredVendor : '')
        : (SOURCE_TO_VENDOR[source] || inferredVendor);

    switch (vendor) {
        case 'gemini':
            return validateGeminiRequest(params);
        case 'claude':
            return validateClaudeRequest(params);
        case 'openai':
            return validateOpenAIChatRequest(params);
        case 'cohere':
            return validateCohereRequest(params);
        default:
            return null;
    }
}
