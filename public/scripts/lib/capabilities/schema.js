// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Core declarative capability schema and rule-table resolver shared by backend
// dispatchers (`src/luker-dispatch/`) and browser UI/builders (`public/scripts/`).
//
// Design rules:
//   - Every vendor defines a declarative rule table (ordered most-specific first)
//     that overrides only the fields it knows on top of DEFAULT_CAPABILITIES.
//   - Every protocol constraint records its official documentation source and
//     verification date in its vendor module.
//   - Unknown/future models keep `'unknown'` instead of fabricating false
//     rejection or false confirmation so new releases work out of the box.

/**
 * Canonical reasoning effort tokens shared across UI and dispatch layers.
 */
export const CANONICAL_REASONING_TOKENS = Object.freeze([
    'auto',
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
]);

/**
 * Normalize a raw reasoning effort token into the canonical vocabulary.
 * Legacy `'min'` maps to `'minimal'`; unrecognized values map to `'auto'`.
 * @param {unknown} token
 * @returns {string}
 */
export function normalizeCanonicalReasoningToken(token) {
    if (token === 'min') return 'minimal';
    if (token === 'none') return 'off';
    return typeof token === 'string' && CANONICAL_REASONING_TOKENS.includes(token)
        ? token
        : 'auto';
}

const DOT_VENDOR_PREFIX_RE = /^(?:(?:us|eu|ap|apac|global|ca|sa|me|af|gov|us-gov)\.)?(?:anthropic|amazon|meta|cohere|mistral|ai21|deepseek|google|openai|xai|x-ai|moonshot|moonshotai|zhipu|zai|minimax|qwen)\./i;

/**
 * Extract the canonical trailing model identifier from bare, path-prefixed
 * (`publishers/google/models/gemini-3-pro-image`), or dot-prefixed Bedrock/regional
 * IDs (`us.anthropic.claude-sonnet-4-5-20250929-v1:0`).
 * @param {unknown} model
 * @returns {string}
 */
export function normalizeModelBaseId(model) {
    const tail = String(model ?? '').trim().split('/').pop() ?? '';
    return tail.replace(DOT_VENDOR_PREFIX_RE, '');
}

/**
 * Strip aggregator routing tags (`:free`, `:online`, `:nitro`, `:beta`, etc.)
 * for table matching while keeping `modelId` intact for diagnostics.
 * @param {string} baseId
 * @returns {string}
 */
export function stripModelRoutingTag(baseId) {
    return String(baseId ?? '').replace(/:[^:]+$/, '');
}

/**
 * Build a deterministic, non-retryable HTTP 400 capability-conflict error.
 * @param {string} message
 * @param {{ provider: string, model: string, conflictCode: string }} details
 * @returns {Error & { status: number, code: string, conflictCode: string, provider: string, model: string, nonRetryable: boolean }}
 */
export function createCapabilityConflictError(message, { provider, model, conflictCode }) {
    const err = /** @type {any} */ (new Error(message));
    err.status = 400;
    err.code = 'capability_conflict';
    err.conflictCode = conflictCode;
    err.provider = provider;
    err.model = model;
    err.nonRetryable = true;
    return err;
}

/**
 * Neutral default capability record. Unknown/future models inherit these values
 * so explicit user configuration is never falsely rejected.
 */
export const DEFAULT_CAPABILITIES = Object.freeze({
    modelId: '',
    vendor: 'unknown',
    family: 'unknown',
    contextWindow: null,
    maxOutputTokens: null,
    maxTokensParam: /** @type {'max_tokens'|'max_completion_tokens'} */ ('max_tokens'),
    params: Object.freeze({
        temperature: /** @type {'supported'|'unsupported'|'unknown'|'when_reasoning_off'} */ ('unknown'),
        topP: /** @type {'supported'|'unsupported'|'unknown'|'when_reasoning_off'} */ ('unknown'),
        topK: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        presencePenalty: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        frequencyPenalty: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        stop: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        logitBias: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        logprobs: /** @type {'supported'|'unsupported'|'unknown'|'when_reasoning_off'} */ ('unknown'),
        seed: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        n: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        verbosity: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
    }),
    bounds: Object.freeze({
        /** @type {{ min?: number, max?: number } | null} */
        temperature: null,
        /** @type {{ min?: number, max?: number } | null} */
        topP: null,
        /** @type {{ min?: number, max?: number, omitZero?: boolean, mutuallyExclusive?: boolean } | null} */
        penalty: null,
        /** @type {number | null} */
        maxStopSequences: null,
    }),
    streaming: true,
    prefill: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
    systemMessage: /** @type {'supported'|'unsupported'|'rewrite_to_user'} */ ('supported'),
    limitedSampling: false,
    reasoning: Object.freeze({
        mode: /** @type {'none'|'effort'|'thinking_toggle'|'thinking_budget'|'thinking_level'|'adaptive'|'hybrid'|'unknown'} */ ('unknown'),
        alwaysOn: false,
        canDisable: false,
        /** @type {string | null} */
        fixedEffort: null,
        /** @type {readonly string[] | null} */
        effortLevels: null,
        /** @type {readonly string[] | null} */
        responsesEffortLevels: null,
        /** @type {Record<string, string> | null} */
        effortMap: null,
        offBehavior: /** @type {'none'|'omit'|'disabled'|'between_tools'|'low'|'minimal'|'budget_zero'|'hidden_format'} */ ('none'),
        supportsReasoningFormat: true,
        /** @type {string | null} */
        preservesHistoryKey: null,
        defaultRequiresDisplay: false,
        requiresEffortBetaHeader: false,
        supportsVerbosity: false,
        rejectsToolChoiceWhenActive: false,
        rejectsForcedToolWithAdaptive: false,
        azureToolsDisableReasoning: false,
    }),
    tools: Object.freeze({
        functionCalling: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        chatCompletions: /** @type {'supported'|'unsupported'|'when_reasoning_off'|'unknown'} */ ('unknown'),
        responsesApiOnly: false,
        streamArguments: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        eagerInputStreaming: false,
        nativeStructuredOutput: /** @type {boolean|'unknown'} */ ('unknown'),
        webSearch: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        combineBuiltinAndFunction: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
    }),
    media: Object.freeze({
        imageOutput: /** @type {'supported'|'unsupported'|'unknown'} */ ('unknown'),
        imageSize: false,
        systemInstructionInImageMode: true,
        mediaResolution: false,
        thoughtSignature: false,
        requiresToolThoughtSignature: false,
        requiresImageThoughtSignature: false,
    }),
    crossSourceModelRestrictions: false,
    retired: false,
});

const NESTED_SECTIONS = ['params', 'bounds', 'reasoning', 'tools', 'media'];

/**
 * Merge a base capability record with one or more partial capability override
 * layers. Section objects (`params`, `bounds`, `reasoning`, `tools`, `media`)
 * are shallow-merged one level deep; arrays and primitives replace cleanly.
 *
 * @param {object} base
 * @param {...(object | null | undefined)} layers
 * @returns {any}
 */
export function mergeCapabilities(base, ...layers) {
    const out = {
        ...base,
        params: { ...base.params },
        bounds: { ...base.bounds },
        reasoning: { ...base.reasoning },
        tools: { ...base.tools },
        media: { ...base.media },
    };

    for (const layer of layers) {
        if (!layer || typeof layer !== 'object') continue;
        for (const [key, value] of Object.entries(layer)) {
            if (key === 'match' || value === undefined) continue;
            if (NESTED_SECTIONS.includes(key) && value && typeof value === 'object') {
                out[key] = { ...out[key], ...value };
            } else {
                out[key] = value;
            }
        }
    }

    return out;
}

/**
 * Evaluate an ordered declarative rule table against a model ID.
 * First matching rule wins (most-specific rules first).
 *
 * @param {unknown} model
 * @param {object} table
 * @param {string} table.vendor
 * @param {object} [table.defaults]
 * @param {Array<{ match: RegExp | ((lower: string, base: string, options?: any) => boolean) } & Record<string, any>>} table.rules
 * @param {(lower: string, base: string, options?: any) => object | null} [table.shared]
 * @param {object} [options]
 * @returns {any}
 */
export function resolveFromTable(model, { vendor, defaults = null, rules = [], shared = null }, options = {}) {
    const base = normalizeModelBaseId(model);
    const lower = stripModelRoutingTag(base).toLowerCase();
    const sharedOverrides = typeof shared === 'function' ? shared(lower, base, options) : null;

    let matchedRule = null;
    for (const rule of rules) {
        const hit = typeof rule.match === 'function'
            ? rule.match(lower, base, options)
            : rule.match.test(lower);
        if (hit) {
            matchedRule = typeof rule.resolve === 'function'
                ? rule.resolve(lower, base, options)
                : rule;
            break;
        }
    }

    return mergeCapabilities(
        DEFAULT_CAPABILITIES,
        defaults,
        sharedOverrides,
        matchedRule,
        { modelId: base, vendor },
    );
}
