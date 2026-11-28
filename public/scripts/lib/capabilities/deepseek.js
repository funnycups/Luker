// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// DeepSeek Chat Completions capability table (https://api-docs.deepseek.com/).
//
// Official sources verified 2026-11-28:
//   - https://api-docs.deepseek.com/api/create-chat-completion
//   - https://api-docs.deepseek.com/guides/reasoning_model
//
// Verified protocol constraints:
//   1. `logprobs` and `top_logprobs` return HTTP 400 on `deepseek-reasoner`
//      and whenever thinking mode is active.
//   2. `tool_choice` returns HTTP 400 when thinking mode is active.
//   3. `presence_penalty` and `frequency_penalty` are deprecated.
//   4. `top_p` must be strictly > 0.

import { resolveFromTable } from './schema.js';

const DEEPSEEK_TABLE = {
    vendor: 'deepseek',
    defaults: {
        contextWindow: 1000000,
        params: {
            presencePenalty: 'unsupported',
            frequencyPenalty: 'unsupported',
            logprobs: 'when_reasoning_off',
        },
        bounds: {
            temperature: { min: 0, max: 2.0 },
            topP: { min: Number.EPSILON }, // cap-ok: DeepSeek requires top_p > 0
        },
        reasoning: {
            mode: 'hybrid',
            alwaysOn: false,
            canDisable: true,
            offBehavior: 'disabled',
            rejectsToolChoiceWhenActive: true,
        },
        crossSourceModelRestrictions: false,
    },
    rules: [
        {
            match: /^deepseek-reasoner(?:$|-)/i,
            family: 'deepseek-reasoner',
            params: {
                presencePenalty: 'unsupported',
                frequencyPenalty: 'unsupported',
                logprobs: 'unsupported',
            },
            reasoning: {
                mode: 'hybrid',
                alwaysOn: true,
                canDisable: false,
                offBehavior: 'disabled',
                rejectsToolChoiceWhenActive: true,
            },
            crossSourceModelRestrictions: true,
        },
    ],
};

/**
 * Resolve canonical capabilities for a DeepSeek model ID.
 * @param {unknown} model
 */
export function resolveDeepSeekCapabilities(model) {
    return resolveFromTable(model, DEEPSEEK_TABLE);
}
