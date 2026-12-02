// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Z.AI (GLM) Chat Completions capability table (https://docs.z.ai/api-reference/llm/chat-completion).
//
// Official sources verified 2026-11-28:
//   - https://docs.z.ai/api-reference/llm/chat-completion
//   - https://docs.z.ai/guides/capabilities/thinking-mode
//
// Verified protocol constraints:
//   1. `glm-5.3*` forces thinking and rejects `thinking: { type: "disabled" }`
//      with HTTP 400; supports `reasoning_effort` and 1M context.
//   2. `glm-5.2*` supports toggleable thinking, `reasoning_effort`, and 1M context.
//   3. `glm-4.5*`–`glm-5.1*` support toggleable `thinking`, not `reasoning_effort`.
//   4. `presence_penalty` and `frequency_penalty` are unsupported; `top_p >= 0.01`, max 1 stop sequence.

import { resolveFromTable } from './schema.js';

const ZAI_TABLE = {
    vendor: 'zai',
    defaults: {
        contextWindow: 131072,
        params: {
            presencePenalty: 'unsupported',
            frequencyPenalty: 'unsupported',
        },
        bounds: {
            temperature: { min: 0, max: 1.0 },
            topP: { min: 0.01 }, // cap-ok: Z.AI documented minimum top_p is 0.01
            maxStopSequences: 1, // cap-ok: Z.AI documented maximum of 1 stop sequence
        },
        reasoning: {
            mode: 'unknown',
            alwaysOn: false,
            canDisable: true,
            offBehavior: 'disabled',
        },
    },
    rules: [
        {
            match: /^glm-(?:5\.(?:[3-9]|\d{2,})|[6-9]|\d{2,})(?:$|[.-])/i,
            family: 'glm-5.3+',
            contextWindow: 1000000,
            reasoning: {
                mode: 'hybrid',
                alwaysOn: true,
                canDisable: false,
                offBehavior: 'omit',
            },
        },
        {
            match: /^glm-5\.2(?:$|[.-])/i,
            family: 'glm-5.2',
            contextWindow: 1000000,
            reasoning: {
                mode: 'hybrid',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'disabled',
            },
        },
        {
            match: /^glm-(?:5(?:\.1)?(?:-turbo|v|$|-)|4\.7|4\.6(?!v))/i,
            family: 'glm-5',
            contextWindow: 200000,
            reasoning: {
                mode: 'thinking_toggle',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'disabled',
            },
        },
        {
            match: /^glm-4\.5v(?:$|-)|^autoglm/i,
            family: 'glm-4.5',
            contextWindow: 65536,
            reasoning: {
                mode: 'thinking_toggle',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'disabled',
            },
        },
        {
            match: /^glm-(?:4\.5|4\.6v|4-32b)/i,
            family: 'glm-4.5',
            contextWindow: 131072,
            reasoning: {
                mode: 'thinking_toggle',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'disabled',
            },
        },
    ],
};

/**
 * Resolve canonical capabilities for a Z.AI (GLM) model ID.
 * @param {unknown} model
 */
export function resolveZaiCapabilities(model) {
    return resolveFromTable(model, ZAI_TABLE);
}
