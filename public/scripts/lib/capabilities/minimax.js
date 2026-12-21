// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// MiniMax Chat Completions capability table (https://platform.minimax.io).
//
// Official sources verified 2026-11-28:
//   - https://platform.minimax.io/docs/api-reference/text-post
//   - https://platform.minimax.io/docs/guides/models-intro
//
// Verified protocol constraints:
//   1. `temperature` must lie in `(0.0, 1.0]`; `0` or `> 1` is rejected.
//   2. `M2-her` (retired legacy): 64K context and hard 2,048 max_tokens cap.
//   3. `MiniMax-M3.1*`: 1M context, forces thinking and rejects `thinking: { type: "disabled" }`.
//   4. `MiniMax-M3`: 1M context, toggleable thinking.

import { resolveFromTable } from './schema.js';

const MINIMAX_TABLE = {
    vendor: 'minimax',
    defaults: {
        contextWindow: 204800,
        maxOutputTokens: null,
        bounds: {
            temperature: { min: Number.EPSILON, max: 1.0 }, // MiniMax documented temperature range (0, 1]
        },
        reasoning: {
            mode: 'hybrid',
            alwaysOn: false,
            canDisable: true,
            offBehavior: 'disabled',
        },
        retired: false,
    },
    rules: [
        {
            match: /^(?:minimax-)?m2-her$/i,
            family: 'm2-her',
            contextWindow: 65536,
            maxOutputTokens: 2048, // MiniMax M2-her documented max_tokens ceiling (platform.minimax.io)
            retired: true,
        },
        {
            match: /^minimax-m4(?:$|[.-])/i,
            family: 'minimax-m4',
            contextWindow: 1000000,
        },
        {
            match: /^minimax-m3\.1(?:$|[.-])/i,
            family: 'minimax-m3.1',
            contextWindow: 1000000,
            reasoning: {
                mode: 'hybrid',
                alwaysOn: true,
                canDisable: false,
                offBehavior: 'omit',
            },
        },
        {
            match: /^minimax-m3(?:$|[.-])/i,
            family: 'minimax-m3',
            contextWindow: 1000000,
        },
    ],
};

/**
 * Resolve canonical capabilities for a MiniMax model ID.
 * @param {unknown} model
 */
export function resolveMinimaxCapabilities(model) {
    return resolveFromTable(model, MINIMAX_TABLE);
}
