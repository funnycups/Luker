// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Unified capability-driven request normalizer and effort resolver.
// Every backend dispatcher calls `normalizeChatRequest` before applying user
// `custom_include_body` overrides so parameter stripping, field renames, and
// documented numeric bounds are enforced from one place across both direct
// providers and cross-source proxies/aggregators.

import { normalizeCanonicalReasoningToken } from './schema.js';

/**
 * Direct first-party provider sources with their own vendor capability table
 * where endpoint-specific rules (bounds, token field renames, system rewrites)
 * apply in full.
 */
export const DIRECT_SOURCES = new Set([
    'openai',
    'azure_openai',
    'openai_responses',
    'claude',
    'makersuite',
    'vertexai',
    'xai',
    'cohere',
    'groq',
    'zai',
    'moonshot',
    'minimax',
    'deepseek',
    'perplexity',
]);

/**
 * Multi-vendor proxy/aggregator/hosted-inference sources where only
 * model-intrinsic restrictions (`caps.crossSourceModelRestrictions === true`)
 * are applied automatically.
 */
export const PROXY_SOURCES = new Set([
    'custom',
    'openrouter',
    'aimlapi',
    'chutes',
    'electronhub',
    'nanogpt',
    'pollinations',
    'fireworks',
    'siliconflow',
    'workers_ai',
]);

/**
 * Map a canonical reasoning effort token onto a wire value using the model's
 * declarative reasoning capability block.
 *
 * @param {unknown} token Canonical token (`auto`/`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`)
 * @param {any} caps Canonical ModelCapabilities object
 * @param {{ responsesApi?: boolean }} [options]
 * @returns {string | undefined}
 */
export function resolveReasoningEffort(token, caps, { responsesApi = false } = {}) {
    const reasoning = caps?.reasoning;
    if (!reasoning) return undefined;

    if (reasoning.fixedEffort) {
        return reasoning.fixedEffort;
    }

    const normalized = normalizeCanonicalReasoningToken(token);
    if (normalized === 'auto') return undefined;
    if (reasoning.mode === 'none') return undefined;

    if (normalized === 'off') {
        if (reasoning.offBehavior === 'low') return 'low';
        if (reasoning.offBehavior === 'none') return 'none';
        if (reasoning.offBehavior === 'minimal') return 'minimal';
        return undefined;
    }

    if (reasoning.effortMap && Object.hasOwn(reasoning.effortMap, normalized)) {
        return reasoning.effortMap[normalized];
    }

    const levels = (responsesApi && Array.isArray(reasoning.responsesEffortLevels))
        ? reasoning.responsesEffortLevels
        : reasoning.effortLevels;

    if (!Array.isArray(levels) || levels.length === 0) {
        return normalized;
    }

    if (levels.includes(normalized)) {
        return normalized;
    }

    switch (normalized) {
        case 'minimal':
            return levels.includes('low') ? 'low' : levels[0];
        case 'low':
            return levels.includes('medium') ? 'medium' : levels[0];
        case 'medium':
            return levels.includes('high') ? 'high' : levels[0];
        case 'high':
            return levels[levels.length - 1];
        case 'xhigh':
            return levels.includes('high') ? 'high' : levels[levels.length - 1];
        case 'max':
            if (levels.includes('xhigh')) return 'xhigh';
            if (levels.includes('high')) return 'high';
            return levels[levels.length - 1];
        default:
            return undefined;
    }
}

/**
 * Check whether a parameter is allowed for the given capability record and
 * active reasoning state.
 *
 * @param {any} caps Canonical ModelCapabilities object
 * @param {keyof import('./schema.js').DEFAULT_CAPABILITIES['params']} paramName
 * @param {{ resolvedEffort?: string, reasoningActive?: boolean, apiFlavor?: 'chat'|'responses' }} [context]
 * @returns {boolean}
 */
export function isParamAllowed(caps, paramName, { resolvedEffort, reasoningActive, apiFlavor = 'chat' } = {}) {
    const rule = caps?.params?.[paramName];
    if (rule === 'unsupported') return false;
    if (rule !== 'when_reasoning_off') return true;

    if (caps?.reasoning?.alwaysOn) {
        return false;
    }
    if (typeof reasoningActive === 'boolean') {
        return !reasoningActive;
    }
    if (apiFlavor === 'responses') {
        return resolvedEffort === 'none' || resolvedEffort === 'off';
    }
    return !resolvedEffort || resolvedEffort === 'none' || resolvedEffort === 'off';
}

function isFiniteNumeric(value) {
    return value !== null && value !== undefined && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value));
}

function clampNumber(value, bounds) {
    if (!bounds || !isFiniteNumeric(value)) return value;
    let num = Number(value);
    if (bounds.min !== undefined && num < bounds.min) num = bounds.min;
    if (bounds.max !== undefined && num > bounds.max) num = bounds.max;
    return num;
}

/**
 * Apply canonical capability rules to an OpenAI-style chat completion wire
 * payload in place. Intended to run right BEFORE `applyAdditionalParameters`
 * so explicit user `custom_include_body` overrides always take precedence.
 *
 * - For direct first-party sources (`DIRECT_SOURCES`), enforces full model +
 *   provider rules (token field rename, parameter stripping, documented numeric
 *   bounds, system message rewrite, and thinking tool_choice guards).
 * - For proxy/aggregator sources (`PROXY_SOURCES` or unspecified), enforces
 *   model-intrinsic parameter & reasoning restrictions whenever the resolved
 *   model family declares `crossSourceModelRestrictions: true`.
 *
 * @param {Record<string, any>} requestBody
 * @param {any} caps Canonical ModelCapabilities object
 * @param {{ source?: string, resolvedEffort?: string, reasoningActive?: boolean, apiFlavor?: 'chat'|'responses' }} [context]
 */
export function applyCapabilitiesToChatRequest(requestBody, caps, {
    source = '',
    resolvedEffort,
    reasoningActive,
    apiFlavor = 'chat',
} = {}) {
    if (!requestBody || typeof requestBody !== 'object' || !caps) return;

    const normalizedSource = typeof source === 'string' ? source.toLowerCase() : '';
    const isProxy = !normalizedSource || !DIRECT_SOURCES.has(normalizedSource);
    if (isProxy && !caps.crossSourceModelRestrictions) {
        return;
    }

    const state = { resolvedEffort, reasoningActive, apiFlavor };

    // 1. Direct-source structural transforms (token field name, output cap, system rewrite).
    if (!isProxy) {
        if (caps.maxTokensParam === 'max_completion_tokens') {
            if (requestBody.max_completion_tokens === undefined && requestBody.max_tokens !== undefined) {
                requestBody.max_completion_tokens = requestBody.max_tokens;
            }
            delete requestBody.max_tokens;
        }

        if (caps.maxOutputTokens !== null) {
            const tokenKey = caps.maxTokensParam === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
            if (isFiniteNumeric(requestBody[tokenKey])) {
                requestBody[tokenKey] = Math.min(Number(requestBody[tokenKey]), caps.maxOutputTokens);
            }
        }

        if (caps.systemMessage === 'rewrite_to_user' && Array.isArray(requestBody.messages)) {
            requestBody.messages = requestBody.messages.map((msg) => (
                msg?.role === 'system' ? { ...msg, role: 'user' } : msg
            ));
        }
    }

    // 2. Proxy-safe reasoning adjustments for model-intrinsic restrictions:
    //    - Models rejecting `reasoning_effort: "none"` (e.g. GPT-6 Astra/Sol) rewrite
    //      `'none'` to `'low'` across proxies as well as direct endpoints.
    //    - Models whose proxies may translate effort/thinking flags into rejected
    //      manual thinking budgets (e.g. Claude 4.7+/5+) strip proxy reasoning fields.
    if (caps.reasoning?.offBehavior === 'low') {
        if (requestBody.reasoning_effort === 'none') {
            requestBody.reasoning_effort = 'low';
        }
        if (requestBody.reasoning && typeof requestBody.reasoning === 'object' && requestBody.reasoning.effort === 'none') {
            requestBody.reasoning.effort = 'low';
        }
    }
    if (isProxy && caps.reasoning?.stripOnProxy) {
        delete requestBody.reasoning_effort;
        delete requestBody.enable_thinking;
        if (requestBody.reasoning && typeof requestBody.reasoning === 'object') {
            delete requestBody.reasoning.effort;
            if (Object.keys(requestBody.reasoning).length === 0) {
                delete requestBody.reasoning;
            }
        }
    }

    // 3. Parameter stripping driven purely by `caps.params`.
    if (!isParamAllowed(caps, 'temperature', state)) delete requestBody.temperature;
    if (!isParamAllowed(caps, 'topP', state)) delete requestBody.top_p;
    if (!isParamAllowed(caps, 'topK', state)) delete requestBody.top_k;
    if (!isParamAllowed(caps, 'presencePenalty', state)) delete requestBody.presence_penalty;
    if (!isParamAllowed(caps, 'frequencyPenalty', state)) delete requestBody.frequency_penalty;
    if (!isParamAllowed(caps, 'stop', state)) {
        delete requestBody.stop;
        delete requestBody.stop_sequences;
    }
    if (!isParamAllowed(caps, 'logitBias', state)) delete requestBody.logit_bias;
    if (!isParamAllowed(caps, 'logprobs', state)) {
        delete requestBody.logprobs;
        delete requestBody.top_logprobs;
    }
    if (!isParamAllowed(caps, 'seed', state)) delete requestBody.seed;
    if (!isParamAllowed(caps, 'n', state)) delete requestBody.n;

    // 4. Thinking-active tool_choice guard (alwaysOn cannot be disabled by caller flag).
    const effectiveReasoningActive = Boolean(caps.reasoning?.alwaysOn)
        || (typeof reasoningActive === 'boolean'
            ? reasoningActive
            : Boolean(resolvedEffort && resolvedEffort !== 'none' && resolvedEffort !== 'off'));
    if (effectiveReasoningActive && caps.reasoning?.rejectsToolChoiceWhenActive) {
        delete requestBody.tool_choice;
    }

    // 5. Direct-source documented value bounds (temperature, top_p, penalties, stop count).
    if (!isProxy && caps.bounds) {
        const { temperature, topP, penalty, maxStopSequences } = caps.bounds;

        if (temperature && isFiniteNumeric(requestBody.temperature)) {
            requestBody.temperature = clampNumber(requestBody.temperature, temperature);
        }

        if (topP) {
            if (isFiniteNumeric(requestBody.top_p)) {
                requestBody.top_p = clampNumber(requestBody.top_p, topP);
            }
            if (isFiniteNumeric(requestBody.p)) {
                requestBody.p = clampNumber(requestBody.p, topP);
            }
        }

        if (penalty) {
            for (const key of ['frequency_penalty', 'presence_penalty']) {
                if (requestBody[key] === undefined) continue;
                if (!isFiniteNumeric(requestBody[key])) {
                    if (penalty.omitZero) delete requestBody[key];
                    continue;
                }
                const clamped = clampNumber(requestBody[key], penalty);
                if (penalty.omitZero && clamped <= 0) {
                    delete requestBody[key];
                } else {
                    requestBody[key] = clamped;
                }
            }
        }

        if (maxStopSequences !== null) {
            if (Array.isArray(requestBody.stop)) {
                requestBody.stop = requestBody.stop.slice(0, maxStopSequences);
                if (requestBody.stop.length === 0) delete requestBody.stop;
            }
            if (Array.isArray(requestBody.stop_sequences)) {
                requestBody.stop_sequences = requestBody.stop_sequences.slice(0, maxStopSequences);
                if (requestBody.stop_sequences.length === 0) delete requestBody.stop_sequences;
            }
        }
    }
}
