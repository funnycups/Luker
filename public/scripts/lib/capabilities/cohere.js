// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Cohere Chat API v2 capability table (https://docs.cohere.com/reference/chat).
//
// Official sources verified 2026-11-28:
//   - https://docs.cohere.com/reference/chat
//   - https://docs.cohere.com/docs/models
//
// Verified protocol constraints:
//   1. `p` in [0.01, 0.99], `frequency_penalty` & `presence_penalty` in [0.0, 1.0],
//      up to 5 `stop_sequences`.
//   2. `frequency_penalty` and `presence_penalty` are mutually exclusive —
//      specifying both (even both 0) returns HTTP 400.
//   3. Command A family supports 256K context (128K for command-a-vision).

import { createCapabilityConflictError, resolveFromTable } from './schema.js';

const COHERE_TABLE = {
    vendor: 'cohere',
    defaults: {
        contextWindow: 131072,
        bounds: {
            temperature: { min: 0, max: 1.0 },
            topP: { min: 0.01, max: 0.99 }, // cap-ok: Cohere v2 documented p range [0.01, 0.99]
            penalty: { min: 0, max: 1, omitZero: true, mutuallyExclusive: true }, // cap-ok: Cohere v2 documented penalty range [0, 1]
            maxStopSequences: 5, // cap-ok: Cohere v2 documented maximum of 5 stop_sequences
        },
        reasoning: { mode: 'thinking_toggle', canDisable: true, offBehavior: 'disabled' },
    },
    rules: [
        { match: /^command-a-vision/i, family: 'command-a', contextWindow: 131072 },
        { match: /^command-a(?:$|-)/i, family: 'command-a', contextWindow: 262144 },
        { match: /^command-r|^command-nightly$|^c4ai-aya-23$|^c4ai-aya-expanse-32b$/i, family: 'command-r', contextWindow: 131072 },
        { match: /^c4ai-aya-vision/i, family: 'aya', contextWindow: 16384 },
        { match: /^c4ai-aya-23-8b$|^c4ai-aya-expanse-8b$/i, family: 'aya', contextWindow: 8192 },
        { match: /^command(?:-light(?:-nightly)?)?$/i, family: 'command', contextWindow: 4096 },
    ],
};

/**
 * Resolve canonical capabilities for a Cohere model ID.
 * @param {unknown} model
 */
export function resolveCohereCapabilities(model) {
    return resolveFromTable(model, COHERE_TABLE);
}

/**
 * Validate Cohere v2 Chat request parameter compatibility before fetch.
 * @param {{ model: unknown, frequencyPenalty?: number, presencePenalty?: number }} params
 */
export function validateCohereRequest({
    model,
    frequencyPenalty = 0,
    presencePenalty = 0,
}) {
    const caps = resolveCohereCapabilities(model);
    const modelLabel = caps.modelId || String(model || 'unknown');
    const hasFreq = Number.isFinite(Number(frequencyPenalty)) && Number(frequencyPenalty) > 0;
    const hasPres = Number.isFinite(Number(presencePenalty)) && Number(presencePenalty) > 0;

    if (caps.bounds.penalty?.mutuallyExclusive && hasFreq && hasPres) {
        return createCapabilityConflictError(
            `Cohere model "${modelLabel}" cannot combine frequency_penalty and presence_penalty in the same request. Set at least one of them to 0.`,
            { provider: 'cohere', model: modelLabel, conflictCode: 'cohere_penalties_mutually_exclusive' },
        );
    }

    return null;
}
