// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// OpenAI & Azure OpenAI capability table (Chat Completions & Responses API).
//
// Official sources verified 2026-11-28:
//   - https://developers.openai.com/api/docs/guides/latest-model
//   - https://platform.openai.com/docs/guides/reasoning
//   - https://platform.openai.com/docs/guides/function-calling
//   - https://developers.openai.com/api/reference/resources/responses/methods/create

import { createCapabilityConflictError, resolveFromTable } from './schema.js';
import { resolveReasoningEffort } from './normalizer.js';

const REASONING_NO_SAMPLING = Object.freeze({
    temperature: 'unsupported',
    topP: 'unsupported',
    presencePenalty: 'unsupported',
    frequencyPenalty: 'unsupported',
    stop: 'unsupported',
    logitBias: 'unsupported',
    logprobs: 'unsupported',
});

const REASONING_CONDITIONAL_SAMPLING = Object.freeze({
    temperature: 'when_reasoning_off',
    topP: 'when_reasoning_off',
    presencePenalty: 'unsupported',
    frequencyPenalty: 'unsupported',
    stop: 'unsupported',
    logitBias: 'unsupported',
    logprobs: 'unsupported',
});

const OPENAI_TABLE = {
    vendor: 'openai',
    defaults: {
        contextWindow: 131072,
        maxTokensParam: 'max_tokens',
        params: {
            temperature: 'supported',
            topP: 'supported',
            presencePenalty: 'supported',
            frequencyPenalty: 'supported',
            stop: 'supported',
            logitBias: 'supported',
            logprobs: 'supported',
            n: 'supported',
            verbosity: 'unsupported',
        },
        bounds: {
            temperature: { min: 0, max: 2.0 },
        },
        streaming: true,
        reasoning: { mode: 'unknown', canDisable: false },
        tools: {
            functionCalling: 'supported',
            chatCompletions: 'supported',
            responsesApiOnly: false,
        },
        crossSourceModelRestrictions: false,
    },
    rules: [
        // --- GPT-6 Astra / GPT-6.x Sol (Responses-only tools, rejects `reasoning_effort: "none"`) ---
        {
            match: /^gpt-6(?:\.\d+)?-astra|^gpt-6\.\d+-sol/i,
            family: 'gpt-6',
            contextWindow: 1050000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                alwaysOn: true,
                canDisable: false,
                effortLevels: ['low', 'medium', 'high', 'xhigh'],
                responsesEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                offBehavior: 'low',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'unsupported', responsesApiOnly: true },
            crossSourceModelRestrictions: true,
        },
        // --- GPT-6.1 Terra (Responses-only tools, supports `reasoning_effort: "none"` with conditional sampling) ---
        {
            match: /^gpt-6\.1-terra/i,
            family: 'gpt-6',
            contextWindow: 1050000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_CONDITIONAL_SAMPLING, logprobs: 'when_reasoning_off', verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high', 'xhigh'],
                responsesEffortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
                offBehavior: 'none',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'unsupported', responsesApiOnly: true },
            crossSourceModelRestrictions: true,
        },
        // --- GPT-6 Sol / Luna (supports `reasoning_effort: "none"`, conditional sampling, Chat Completions tools without reasoning) ---
        {
            match: /^gpt-6-(?:sol|luna)/i,
            family: 'gpt-6',
            contextWindow: 1050000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_CONDITIONAL_SAMPLING, logprobs: 'when_reasoning_off', verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high', 'xhigh'],
                responsesEffortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
                offBehavior: 'none',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'when_reasoning_off', responsesApiOnly: false },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-6/i,
            family: 'gpt-6',
            contextWindow: 1050000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high', 'xhigh'],
                responsesEffortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },

        // --- GPT-5.6 / 5.5 ---
        {
            match: /^gpt-5\.6/i,
            family: 'gpt-5',
            contextWindow: 1050000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high', 'xhigh'],
                responsesEffortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
                offBehavior: 'none',
                azureToolsDisableReasoning: true,
            },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-5\.5/i,
            family: 'gpt-5',
            contextWindow: 1000000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high', 'xhigh'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },

        // --- GPT-5 chat-latest variants ---
        {
            match: /^gpt-5\.3-chat-latest/i,
            family: 'gpt-5',
            contextWindow: 400000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                fixedEffort: 'medium',
                effortLevels: ['medium'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-5-chat-latest/i,
            family: 'gpt-5-chat',
            contextWindow: 400000,
            maxTokensParam: 'max_completion_tokens',
            params: { logprobs: 'unsupported', verbosity: 'supported' },
            reasoning: { mode: 'none', canDisable: false },
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', responsesApiOnly: false },
            crossSourceModelRestrictions: true,
        },

        // --- GPT-5.4 / 5.1-codex-max (conditional sampling when reasoning off, supports xhigh) ---
        {
            match: /^gpt-5\.4(?!.*chat-latest)/i,
            family: 'gpt-5',
            contextWindow: 1000000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_CONDITIONAL_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high', 'xhigh'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-5\.4/i,
            family: 'gpt-5',
            contextWindow: 1000000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high', 'xhigh'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-5\.1-codex-max/i,
            family: 'gpt-5',
            contextWindow: 400000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_CONDITIONAL_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high', 'xhigh'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-5\.[123](?!.*chat-latest)/i,
            family: 'gpt-5',
            contextWindow: 400000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_CONDITIONAL_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-5\.\d+/i,
            family: 'gpt-5',
            contextWindow: 400000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'low', 'medium', 'high'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-5/i,
            family: 'gpt-5',
            contextWindow: 400000,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, verbosity: 'supported' },
            reasoning: {
                mode: 'effort',
                canDisable: true,
                effortLevels: ['none', 'minimal', 'low', 'medium', 'high'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },

        // --- o-series ---
        {
            match: /^o1-(?:mini|preview)(?:-|$)/i,
            family: 'o1',
            contextWindow: 131072,
            maxTokensParam: 'max_completion_tokens',
            params: { ...REASONING_NO_SAMPLING, n: 'unsupported' },
            systemMessage: 'rewrite_to_user',
            reasoning: { mode: 'none', canDisable: false },
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', responsesApiOnly: false },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^o1(?:-|$)/i,
            resolve(lower) {
                const disableStream = lower === 'o1' || lower === 'o1-2024-12-17';
                return {
                    family: 'o1',
                    contextWindow: 131072,
                    maxTokensParam: 'max_completion_tokens',
                    params: { ...REASONING_NO_SAMPLING, n: 'unsupported' },
                    streaming: !disableStream,
                    systemMessage: 'rewrite_to_user',
                    reasoning: {
                        mode: 'effort',
                        effortLevels: ['low', 'medium', 'high'],
                        offBehavior: 'none',
                    },
                    tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', responsesApiOnly: false },
                    crossSourceModelRestrictions: true,
                };
            },
        },
        {
            match: /^o[34](?:-|$)/i,
            family: 'o-series',
            contextWindow: 200000,
            maxTokensParam: 'max_completion_tokens',
            params: REASONING_NO_SAMPLING,
            reasoning: {
                mode: 'effort',
                effortLevels: ['low', 'medium', 'high'],
                offBehavior: 'none',
            },
            crossSourceModelRestrictions: true,
        },

        // --- Non-reasoning GPT-4 / GPT-3.5 / legacy families ---
        {
            match: /^gpt-4\.5/i,
            family: 'gpt-4',
            contextWindow: 131072,
            params: { logprobs: 'unsupported' },
            reasoning: { mode: 'none', canDisable: false },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^gpt-4\.1/i,
            family: 'gpt-4',
            contextWindow: 1000000,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: (lower) => lower.includes('gpt') && lower.includes('vision'),
            family: 'gpt-4-vision',
            contextWindow: 131072,
            params: { logitBias: 'unsupported', stop: 'unsupported', logprobs: 'unsupported' },
            reasoning: { mode: 'none', canDisable: false },
            crossSourceModelRestrictions: true,
        },
        {
            match: /^(?:chatgpt-4o-latest|gpt-4-turbo|gpt-4o|gpt-4-1106|gpt-4-0125|gpt-audio)/i,
            family: 'gpt-4',
            contextWindow: 131072,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^(?:gpt-4-32k(?:-(?:0314|0613))?|gpt-realtime)/i,
            family: 'gpt-4',
            contextWindow: 32768,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^gpt-4(?:-(?:0314|0613))?$/i,
            family: 'gpt-4',
            contextWindow: 8192,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^gpt-3\.5-turbo-(?:1106|16k(?:-0613)?)$/i,
            family: 'gpt-3.5',
            contextWindow: 16384,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^code-davinci-002$/i,
            family: 'legacy',
            contextWindow: 8192,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^text-(?:curie|babbage|ada)-001$/i,
            family: 'legacy',
            contextWindow: 2048,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^gpt-4/i,
            family: 'gpt-4',
            contextWindow: 131072,
            reasoning: { mode: 'none', canDisable: false },
        },
        {
            match: /^(?:gpt-3|davinci|babbage)/i,
            family: 'legacy',
            contextWindow: 4096,
            reasoning: { mode: 'none', canDisable: false },
        },
    ],
};

/**
 * Resolve canonical capabilities for an OpenAI / Azure OpenAI model ID.
 * @param {unknown} model
 */
export function resolveOpenAICapabilities(model) {
    return resolveFromTable(model, OPENAI_TABLE);
}

/**
 * Validate OpenAI / Azure OpenAI Chat Completions request compatibility before fetch.
 * @param {{ model: unknown, hasTools?: boolean, reasoningEffort?: unknown }} params
 */
export function validateOpenAIChatRequest({ model, hasTools = false, reasoningEffort }) {
    const caps = resolveOpenAICapabilities(model);
    const modelLabel = caps.modelId || String(model || 'unknown');

    if (hasTools && caps.tools.chatCompletions === 'unsupported') {
        if (caps.tools.responsesApiOnly) {
            return createCapabilityConflictError(
                `Model "${modelLabel}" does not support function calling on Chat Completions. Switch the connection source to OpenAI Responses API.`,
                { provider: 'openai', model: modelLabel, conflictCode: 'openai_chat_tools_require_responses' },
            );
        }
        return createCapabilityConflictError(
            `Model "${modelLabel}" does not support function calling on Chat Completions.`,
            { provider: 'openai', model: modelLabel, conflictCode: 'openai_chat_tools_unsupported' },
        );
    }

    if (hasTools && caps.tools.chatCompletions === 'when_reasoning_off') {
        if (resolveReasoningEffort(reasoningEffort, caps) !== 'none') {
            return createCapabilityConflictError(
                `Model "${modelLabel}" only supports function calling on Chat Completions when reasoning effort is Off ("none"). Set Reasoning Effort to Off or switch to OpenAI Responses API.`,
                { provider: 'openai', model: modelLabel, conflictCode: 'openai_chat_tools_require_reasoning_off' },
            );
        }
    }

    return null;
}
