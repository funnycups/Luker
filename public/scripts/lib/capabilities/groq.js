// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Groq Chat Completions capability table (https://console.groq.com/docs/reasoning).
//
// Official sources verified 2026-11-28:
//   - https://console.groq.com/docs/reasoning
//   - https://console.groq.com/docs/openai
//
// Verified protocol constraints:
//   1. `qwen/qwen3-32b` (base Qwen3) accepts ONLY `reasoning_effort: "none" | "default"`.
//   2. `qwen/qwen3.8*` accepts `none`/`default`/`low`/`medium`/`high`.
//   3. `openai/gpt-oss*` accepts `low`/`medium`/`high` only (no `none`, no `reasoning_format`).
//   4. Non-reasoning models reject `reasoning_effort` with HTTP 400.
//   5. `presence_penalty` and `frequency_penalty` are ignored across current Groq models.

import { resolveFromTable } from './schema.js';

const GROQ_TABLE = {
    vendor: 'groq',
    defaults: {
        contextWindow: 131072,
        params: {
            presencePenalty: 'unsupported',
            frequencyPenalty: 'unsupported',
        },
        bounds: { temperature: { min: 0, max: 2.0 } },
        reasoning: {
            mode: 'none',
            canDisable: false,
            offBehavior: 'hidden_format',
            supportsReasoningFormat: true,
        },
    },
    rules: [
        {
            match: /gpt-oss/i,
            family: 'gpt-oss',
            contextWindow: 131072,
            reasoning: {
                mode: 'effort',
                canDisable: false,
                effortLevels: ['low', 'medium', 'high'],
                offBehavior: 'omit',
                supportsReasoningFormat: false,
            },
        },
        {
            match: /^qwen3\.(?:[8-9]|\d{2,})(?:$|[.-])/i,
            family: 'qwen3.8+',
            contextWindow: 131072,
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high'],
                offBehavior: 'none',
                supportsReasoningFormat: true,
            },
        },
        {
            match: /^qwen3(?:$|[.-])/i,
            family: 'qwen3',
            contextWindow: 131072,
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'default'],
                effortMap: {
                    minimal: 'default',
                    low: 'default',
                    medium: 'default',
                    high: 'default',
                    xhigh: 'default',
                    max: 'default',
                },
                offBehavior: 'none',
                supportsReasoningFormat: true,
            },
        },
        // Known static Groq context windows for fallback when dynamic model list is absent.
        { match: /mixtral-8x7b-32768|mistral-saba-24b/i, family: 'legacy', contextWindow: 32768 },
        { match: /gemma2-9b-it|llama3-(?:8|70)b-8192|llama-guard-3-8b|llama-3\.3-70b-specdec/i, family: 'legacy', contextWindow: 8192 },
    ],
};

/**
 * Resolve canonical capabilities for a Groq model ID.
 * @param {unknown} model
 */
export function resolveGroqCapabilities(model) {
    return resolveFromTable(model, GROQ_TABLE);
}
