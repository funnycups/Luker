// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// xAI (Grok) capability table (https://docs.x.ai/docs/api-reference).
//
// Official sources verified 2026-11-28:
//   - https://docs.x.ai/docs/api-reference
//   - https://docs.x.ai/docs/guides/reasoning
//   - https://docs.x.ai/docs/models
//
// Verified protocol constraints:
//   1. `presence_penalty` and `frequency_penalty` return HTTP 400 on grok-3*,
//      grok-4*, and grok-code* (including when passed as 0 or via proxies).
//   2. `stop` is accepted on grok-2* and explicit grok-4*non-reasoning* models;
//      rejected on grok-3*, reasoning/base grok-4*, and grok-code*.
//   3. `logprobs` / `top_logprobs` are unsupported on grok-4.20+.
//   4. `reasoning_effort`: grok-3-mini accepts low/high only; grok-4.3/4.5/4.6/4.7
//      and grok-4.20-multi-agent accept low/medium/high/xhigh; other Grok models
//      reject reasoning_effort with HTTP 400.

import { resolveFromTable } from './schema.js';

const NO_PENALTIES = Object.freeze({
    presencePenalty: 'unsupported',
    frequencyPenalty: 'unsupported',
});

const NO_PENALTIES_NO_STOP = Object.freeze({
    presencePenalty: 'unsupported',
    frequencyPenalty: 'unsupported',
    stop: 'unsupported',
});

const NO_PENALTIES_NO_STOP_NO_LOGPROBS = Object.freeze({
    presencePenalty: 'unsupported',
    frequencyPenalty: 'unsupported',
    stop: 'unsupported',
    logprobs: 'unsupported',
});

const XAI_TABLE = {
    vendor: 'xai',
    defaults: {
        contextWindow: 131072,
        bounds: { temperature: { min: 0, max: 2.0 } },
        reasoning: {
            mode: 'unknown',
            effortMap: { minimal: 'low', max: 'xhigh' },
            offBehavior: 'omit',
        },
        crossSourceModelRestrictions: true,
    },
    rules: [
        // --- Grok 4.20 (2M context, no logprobs, no penalties; matched before generic 4.x minor rules) ---
        {
            match: /^grok-4[.-]20-multi-agent/i,
            family: 'grok-4.20',
            contextWindow: 2000000,
            params: NO_PENALTIES_NO_STOP_NO_LOGPROBS,
            reasoning: {
                mode: 'effort',
                alwaysOn: true,
                effortLevels: ['low', 'medium', 'high', 'xhigh'],
                effortMap: null,
                offBehavior: 'omit',
            },
        },
        {
            match: /^grok-4[.-]20.*non-reasoning/i,
            family: 'grok-4.20',
            contextWindow: 2000000,
            params: { ...NO_PENALTIES, stop: 'supported', logprobs: 'unsupported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },
        {
            match: /^grok-4[.-]20(?:$|[.-])/i,
            family: 'grok-4.20',
            contextWindow: 2000000,
            params: NO_PENALTIES_NO_STOP_NO_LOGPROBS,
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },

        // --- Grok 4.5+ (500K context, no logprobs, no penalties; excludes 4-digit release dates like -0709) ---
        {
            match: /^grok-4[.-](?:[5-9]|[1-9]\d)(?:$|[.-]).*non-reasoning/i,
            family: 'grok-4.5+',
            contextWindow: 500000,
            params: { ...NO_PENALTIES, stop: 'supported', logprobs: 'unsupported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },
        {
            match: /^grok-4[.-](?:[5-9]|[1-9]\d)(?:$|[.-])/i,
            family: 'grok-4.5+',
            contextWindow: 500000,
            params: NO_PENALTIES_NO_STOP_NO_LOGPROBS,
            reasoning: {
                mode: 'effort',
                alwaysOn: true,
                effortLevels: ['low', 'medium', 'high', 'xhigh'],
                effortMap: null,
                offBehavior: 'omit',
            },
        },

        // --- Grok 4.3 / 4.4 (256K context, no logprobs, no penalties) ---
        {
            match: /^grok-4[.-][34](?:$|[.-]).*non-reasoning/i,
            family: 'grok-4.3+',
            contextWindow: 256000,
            params: { ...NO_PENALTIES, stop: 'supported', logprobs: 'unsupported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },
        {
            match: /^grok-4[.-][34](?:$|[.-])/i,
            family: 'grok-4.3+',
            contextWindow: 256000,
            params: NO_PENALTIES_NO_STOP_NO_LOGPROBS,
            reasoning: {
                mode: 'effort',
                alwaysOn: true,
                effortLevels: ['low', 'medium', 'high', 'xhigh'],
                effortMap: null,
                offBehavior: 'omit',
            },
        },

        // --- Grok 4 Fast / 4.1 Fast (2M context, logprobs supported) ---
        {
            match: /^grok-4(?:[.-]1)?-fast.*non-reasoning/i,
            family: 'grok-4-fast',
            contextWindow: 2000000,
            params: { ...NO_PENALTIES, stop: 'supported', logprobs: 'supported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },
        {
            match: /^grok-4(?:[.-]1)?-fast/i,
            family: 'grok-4-fast',
            contextWindow: 2000000,
            params: { ...NO_PENALTIES_NO_STOP, logprobs: 'supported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },

        // --- Grok 4 base / dated (e.g. grok-4-0709) / non-reasoning / Grok Code (256K context) ---
        {
            match: /^grok-4(?:$|[.-]).*non-reasoning/i,
            family: 'grok-4',
            contextWindow: 256000,
            params: { ...NO_PENALTIES, stop: 'supported', logprobs: 'supported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },
        {
            match: /^grok-4(?:$|[.-])|^grok-code(?:$|[.-])/i,
            family: 'grok-4',
            contextWindow: 256000,
            params: { ...NO_PENALTIES_NO_STOP, logprobs: 'supported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },

        // --- Grok 3 Mini (low/high effort only) & Grok 3 ---
        {
            match: /^grok-3-mini(?:$|[.-])/i,
            family: 'grok-3-mini',
            contextWindow: 131072,
            params: { ...NO_PENALTIES_NO_STOP, logprobs: 'supported' },
            reasoning: {
                mode: 'effort',
                alwaysOn: true,
                effortLevels: ['low', 'high'],
                effortMap: null,
                offBehavior: 'omit',
            },
        },
        {
            match: /^grok-3(?:$|[.-])/i,
            family: 'grok-3',
            contextWindow: 131072,
            params: { ...NO_PENALTIES_NO_STOP, logprobs: 'supported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },

        // --- Grok 2 (legacy: supports penalties, stop, logprobs) ---
        {
            match: /^grok-2-vision/i,
            family: 'grok-2',
            contextWindow: 32768,
            params: { presencePenalty: 'supported', frequencyPenalty: 'supported', stop: 'supported', logprobs: 'supported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },
        {
            match: /^grok-2(?:$|[.-])/i,
            family: 'grok-2',
            contextWindow: 131072,
            params: { presencePenalty: 'supported', frequencyPenalty: 'supported', stop: 'supported', logprobs: 'supported' },
            reasoning: { mode: 'none', effortMap: null, offBehavior: 'omit' },
        },
    ],
};

/**
 * Resolve canonical capabilities for an xAI (Grok) model ID.
 * @param {unknown} model
 */
export function resolveXaiCapabilities(model) {
    return resolveFromTable(model, XAI_TABLE);
}
