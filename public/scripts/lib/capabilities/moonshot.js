// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Moonshot (Kimi) Chat Completions capability table
// (https://platform.kimi.ai/docs/api/models-overview).
//
// Official sources verified 2026-11-28:
//   - https://platform.kimi.ai/docs/api/models-overview
//
// Verified protocol constraints:
//   1. Active Kimi models on the Moonshot endpoint fix `temperature`, `top_p`,
//      `presence_penalty`, `frequency_penalty`, and `n` server-side; sending
//      modified values returns `invalid_request_error`.
//   2. Reasoning parameter routing:
//      - `kimi-k3*`: top-level `reasoning_effort` (`low`/`high`/`max`), always thinking.
//      - `kimi-k2.7-code*`: `thinking: { type: "enabled" }` only (always thinking).
//      - `kimi-k2.6*`: `thinking: { type: "enabled" | "disabled", keep: "all" }`.
//      - `kimi-k2.5*`: `thinking: { type: "enabled" | "disabled" }`.

import { resolveFromTable } from './schema.js';

const MOONSHOT_FIXED_SAMPLING = Object.freeze({
    temperature: 'unsupported',
    topP: 'unsupported',
    presencePenalty: 'unsupported',
    frequencyPenalty: 'unsupported',
    n: 'unsupported',
});

const MOONSHOT_TABLE = {
    vendor: 'moonshot',
    defaults: {
        contextWindow: 32768,
        // Direct Moonshot API fixes sampling across active Kimi endpoints.
        params: MOONSHOT_FIXED_SAMPLING,
        reasoning: { mode: 'none', alwaysOn: false, canDisable: false },
    },
    rules: [
        {
            match: /^kimi-k3(?:$|[.-])/i,
            family: 'k3',
            contextWindow: 262144,
            params: MOONSHOT_FIXED_SAMPLING,
            reasoning: {
                mode: 'effort',
                alwaysOn: true,
                canDisable: false,
                effortLevels: ['low', 'high', 'max'],
                effortMap: {
                    minimal: 'low',
                    low: 'low',
                    medium: 'high',
                    high: 'high',
                    xhigh: 'high',
                    max: 'max',
                },
                offBehavior: 'omit',
            },
        },
        {
            match: /^kimi-k2\.7-code(?:$|[.-])/i,
            family: 'k2.7-code',
            contextWindow: 262144,
            params: MOONSHOT_FIXED_SAMPLING,
            reasoning: {
                mode: 'thinking_toggle',
                alwaysOn: true,
                canDisable: false,
                offBehavior: 'omit',
            },
        },
        {
            match: /^kimi-k2\.6(?:$|[.-])/i,
            family: 'k2.6',
            contextWindow: 262144,
            params: MOONSHOT_FIXED_SAMPLING,
            reasoning: {
                mode: 'thinking_toggle',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'disabled',
                preservesHistoryKey: 'keep_all',
            },
        },
        {
            match: /^kimi-k2\.5(?:$|[.-])/i,
            family: 'k2.5',
            contextWindow: 262144,
            params: MOONSHOT_FIXED_SAMPLING,
            reasoning: {
                mode: 'thinking_toggle',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'disabled',
            },
        },
        {
            match: /^kimi-k2.*0711/i,
            family: 'k2',
            contextWindow: 32768,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^kimi-k2(?:$|-)/i,
            family: 'k2',
            contextWindow: 262144,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^kimi-latest$/i,
            family: 'kimi',
            contextWindow: 262144,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^kimi-thinking-preview$/i,
            family: 'kimi',
            contextWindow: 32768,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^moonshot-v1-128k|^moonshot-v1-auto$/i,
            family: 'moonshot-v1',
            contextWindow: 131072,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^moonshot-v1-8k/i,
            family: 'moonshot-v1',
            contextWindow: 8192,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^moonshot-v1-32k/i,
            family: 'moonshot-v1',
            contextWindow: 32768,
            reasoning: { mode: 'none', canDisable: false },
        },
    ],
};

/**
 * Resolve canonical capabilities for a Moonshot (Kimi) model ID.
 * @param {unknown} model
 */
export function resolveMoonshotCapabilities(model) {
    return resolveFromTable(model, MOONSHOT_TABLE);
}
