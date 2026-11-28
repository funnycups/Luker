// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Perplexity Chat Completions capability table (https://docs.perplexity.ai/).
//
// Official sources verified 2026-11-28:
//   - https://docs.perplexity.ai/
//
// Verified protocol constraints:
//   1. `reasoning_effort` is accepted by `sonar-deep-research`, `sonar-reasoning`,
//      `sonar-reasoning-pro`, and `r1-1776`; rejected on `sonar` and `sonar-pro`.
//   2. `presence_penalty`, `frequency_penalty`, and `stop` are unsupported/rejected.

import { resolveFromTable } from './schema.js';

const PERPLEXITY_TABLE = {
    vendor: 'perplexity',
    defaults: {
        contextWindow: 131072,
        params: {
            presencePenalty: 'unsupported',
            frequencyPenalty: 'unsupported',
            stop: 'unsupported',
        },
        bounds: { temperature: { min: 0, max: 2.0 } },
        reasoning: { mode: 'unknown', offBehavior: 'none' },
    },
    rules: [
        {
            match: /^sonar-deep-research/i,
            family: 'sonar-reasoning',
            contextWindow: 131072,
            reasoning: { mode: 'effort', offBehavior: 'none' },
        },
        {
            match: /^sonar-reasoning|^r1-1776/i,
            family: 'sonar-reasoning',
            contextWindow: 127000,
            reasoning: { mode: 'effort', offBehavior: 'none' },
        },
        {
            match: /^sonar-pro$/i,
            family: 'sonar',
            contextWindow: 200000,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^sonar$/i,
            family: 'sonar',
            contextWindow: 127000,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /llama-3\.1.*online/i,
            family: 'llama-3.1',
            contextWindow: 127072,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /llama-3\.1/i,
            family: 'llama-3.1',
            contextWindow: 131072,
            reasoning: { mode: 'none', canDisable: false },
        },
    ],
};

/**
 * Resolve canonical capabilities for a Perplexity model ID.
 * @param {unknown} model
 */
export function resolvePerplexityCapabilities(model) {
    return resolveFromTable(model, PERPLEXITY_TABLE);
}
