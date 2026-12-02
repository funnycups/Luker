// SPDX-License-Identifier: AGPL-3.0-or-later
import {
    CANONICAL_REASONING_TOKENS,
    normalizeCanonicalReasoningToken,
    resolveModelCapabilities,
    resolveReasoningEffort,
} from '../../../../public/scripts/lib/provider-capabilities.js';

/**
 * Canonical reasoning vocabulary shared with the frontend capability descriptor.
 * The frontend sends canonical tokens only; every native mapping lives in the
 * declarative capability table (`public/scripts/lib/capabilities/`).
 */
export const REASONING_TOKENS = [...CANONICAL_REASONING_TOKENS];

export function normalizeReasoningToken(token) {
    return normalizeCanonicalReasoningToken(token);
}

/**
 * OpenAI-family mapping. Used by OPENAI, AZURE_OPENAI and OPENAI_RESPONSES.
 * @param {string} token canonical token
 * @param {string} model
 * @param {{ responsesApi?: boolean }} [options]
 * @returns {string|undefined}
 */
export function resolveOpenAIEffort(token, model, { responsesApi = false } = {}) {
    const caps = resolveModelCapabilities(model, { source: responsesApi ? 'openai_responses' : 'openai' });
    return resolveReasoningEffort(token, caps, { responsesApi });
}

/**
 * Forward a canonical token as an OpenAI-style string without model clamping.
 * Used by CUSTOM and the aggregators whose model names are not on any allowlist.
 * @param {string} token
 * @returns {string|undefined}
 */
export function passthroughReasoningEffort(token) {
    const normalized = normalizeReasoningToken(token);
    if (normalized === 'auto') return undefined;
    if (normalized === 'off') return 'none';
    return normalized;
}

/**
 * Map include_reasoning to a native output-exclusion flag on an existing
 * `reasoning` object (OpenRouter, NanoGPT, ElectronHub).
 * @param {Record<string, any>} reasoningObject
 * @param {boolean} includeReasoning
 */
export function applyReasoningExclude(reasoningObject, includeReasoning) {
    reasoningObject.exclude = !includeReasoning;
}
