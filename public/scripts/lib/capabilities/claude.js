// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Anthropic Claude capability table (POST /v1/messages).
//
// Official sources verified 2026-11-28:
//   - https://platform.claude.com/docs/en/build-with-claude/thinking
//   - https://platform.claude.com/docs/en/build-with-claude/extended-thinking
//   - https://platform.claude.com/docs/en/build-with-claude/structured-outputs
//   - https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide

import { createCapabilityConflictError, resolveFromTable } from './schema.js';

const NO_SAMPLING_PARAMS = Object.freeze({
    temperature: 'unsupported',
    topP: 'unsupported',
    topK: 'unsupported',
    presencePenalty: 'unsupported',
    frequencyPenalty: 'unsupported',
});

const ADAPTIVE_LEVELS_WITH_XHIGH = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const ADAPTIVE_LEVELS_NO_XHIGH = Object.freeze(['low', 'medium', 'high', 'max']);

const CLAUDE_5_TOOLS = Object.freeze({
    functionCalling: 'supported',
    chatCompletions: 'supported',
    nativeStructuredOutput: true,
    eagerInputStreaming: true,
    webSearch: 'supported',
});

// Note: All version patterns accept both hyphen (`4-7`, `5-5`) and dot (`4.7`, `5.5`)
// separators so both Anthropic native IDs and aggregator slugs (e.g. OpenRouter) match.
const CLAUDE_TABLE = {
    vendor: 'claude',
    defaults: {
        contextWindow: 200000,
        params: {
            temperature: 'unknown',
            topP: 'unknown',
            topK: 'unknown',
            // Top-level OpenAI `verbosity` is never sent for Claude; native Anthropic
            // `output_config.effort` verbosity is tracked in `reasoning.supportsVerbosity`.
            verbosity: 'unsupported',
        },
        bounds: {
            temperature: { min: 0, max: 1.0 },
        },
        prefill: 'unknown',
        reasoning: { mode: 'unknown', canDisable: false, supportsVerbosity: false },
        tools: {
            functionCalling: 'unknown',
            chatCompletions: 'unknown',
            nativeStructuredOutput: 'unknown',
            eagerInputStreaming: false,
            webSearch: 'unknown',
        },
        crossSourceModelRestrictions: true,
    },
    rules: [
        // --- Claude 5.5 / 5.1 (reject forced tool_choice with adaptive thinking) ---
        {
            match: /^claude-opus-5[.-]5/i,
            family: 'claude-5.5',
            contextWindow: 1000000,
            params: NO_SAMPLING_PARAMS,
            prefill: 'unsupported',
            reasoning: {
                mode: 'adaptive',
                alwaysOn: true,
                canDisable: false,
                effortLevels: ADAPTIVE_LEVELS_WITH_XHIGH,
                offBehavior: 'none',
                defaultRequiresDisplay: true,
                supportsVerbosity: true,
                rejectsForcedToolWithAdaptive: true,
            },
            tools: CLAUDE_5_TOOLS,
        },
        {
            match: /^claude-sonnet-5[.-]5/i,
            family: 'claude-5.5',
            contextWindow: 1000000,
            params: NO_SAMPLING_PARAMS,
            prefill: 'unsupported',
            reasoning: {
                mode: 'adaptive',
                alwaysOn: false,
                canDisable: true,
                effortLevels: ADAPTIVE_LEVELS_WITH_XHIGH,
                offBehavior: 'between_tools',
                defaultRequiresDisplay: true,
                supportsVerbosity: true,
                rejectsForcedToolWithAdaptive: true,
            },
            tools: CLAUDE_5_TOOLS,
        },
        {
            match: /^claude-(?:fable-5[.-][12]|mythos-5[.-]1)/i,
            family: 'claude-5.1',
            contextWindow: 1000000,
            params: NO_SAMPLING_PARAMS,
            prefill: 'unsupported',
            reasoning: {
                mode: 'adaptive',
                alwaysOn: true,
                canDisable: false,
                effortLevels: ADAPTIVE_LEVELS_WITH_XHIGH,
                offBehavior: 'none',
                defaultRequiresDisplay: true,
                supportsVerbosity: true,
                rejectsForcedToolWithAdaptive: true,
            },
            tools: CLAUDE_5_TOOLS,
        },
        {
            match: /^claude-haiku-5[.-]5/i,
            family: 'claude-5.5',
            contextWindow: 1000000,
            params: NO_SAMPLING_PARAMS,
            prefill: 'unsupported',
            reasoning: {
                mode: 'adaptive',
                alwaysOn: false,
                canDisable: true,
                effortLevels: ADAPTIVE_LEVELS_WITH_XHIGH,
                offBehavior: 'disabled',
                defaultRequiresDisplay: true,
                supportsVerbosity: true,
            },
            tools: CLAUDE_5_TOOLS,
        },

        // --- Claude 5 (Fable 5, Mythos 5, Opus 5, Sonnet 5, Haiku 5) ---
        {
            match: /^claude-(?:fable-5|mythos-5|mythos-preview)/i,
            family: 'claude-5',
            contextWindow: 1000000,
            params: NO_SAMPLING_PARAMS,
            prefill: 'unsupported',
            reasoning: {
                mode: 'adaptive',
                alwaysOn: true,
                canDisable: false,
                effortLevels: ADAPTIVE_LEVELS_WITH_XHIGH,
                offBehavior: 'none',
                defaultRequiresDisplay: true,
                supportsVerbosity: true,
            },
            tools: CLAUDE_5_TOOLS,
        },
        {
            match: /^claude-(?:opus-5|sonnet-5)/i,
            family: 'claude-5',
            contextWindow: 1000000,
            params: NO_SAMPLING_PARAMS,
            prefill: 'unsupported',
            reasoning: {
                mode: 'adaptive',
                alwaysOn: false,
                canDisable: true,
                effortLevels: ADAPTIVE_LEVELS_WITH_XHIGH,
                offBehavior: 'disabled',
                defaultRequiresDisplay: true,
                supportsVerbosity: true,
            },
            tools: CLAUDE_5_TOOLS,
        },
        {
            match: /^claude-haiku-5/i,
            family: 'claude-5',
            contextWindow: 1000000,
            prefill: 'unsupported',
            reasoning: {
                mode: 'adaptive',
                alwaysOn: false,
                canDisable: false,
                effortLevels: ADAPTIVE_LEVELS_WITH_XHIGH,
                offBehavior: 'none',
                defaultRequiresDisplay: true,
                supportsVerbosity: true,
            },
            tools: CLAUDE_5_TOOLS,
        },

        // --- Claude 4.7 / 4.8 (adaptive only, no sampling, xhigh supported, omitted thinking by default) ---
        {
            match: /^claude-opus-4[.-][78]/i,
            family: 'claude-4.7+',
            contextWindow: 1000000,
            params: NO_SAMPLING_PARAMS,
            prefill: 'unsupported',
            reasoning: {
                mode: 'adaptive',
                alwaysOn: false,
                canDisable: true,
                effortLevels: ADAPTIVE_LEVELS_WITH_XHIGH,
                offBehavior: 'omit',
                defaultRequiresDisplay: true,
                supportsVerbosity: true,
            },
            tools: CLAUDE_5_TOOLS,
        },

        // --- Claude 4.6 (Opus / Sonnet: optional adaptive, limitedSampling, rejects xhigh) ---
        {
            match: /^claude-(?:opus|sonnet)-4[.-]6/i,
            resolve(_lower, _base, { enableAdaptiveThinking = true } = {}) {
                return {
                    family: 'claude-4.6',
                    contextWindow: 1000000,
                    limitedSampling: true,
                    prefill: 'unsupported',
                    reasoning: {
                        mode: enableAdaptiveThinking ? 'adaptive' : 'thinking_budget',
                        alwaysOn: false,
                        canDisable: true,
                        effortLevels: ADAPTIVE_LEVELS_NO_XHIGH,
                        offBehavior: 'omit',
                        supportsVerbosity: true,
                    },
                    tools: CLAUDE_5_TOOLS,
                };
            },
        },

        // --- Claude 4.5 (Opus requires effort-2025-11-24 beta header for effort/verbosity) ---
        {
            match: /^claude-opus-4[.-]5/i,
            family: 'claude-4.5',
            contextWindow: 200000,
            limitedSampling: true,
            reasoning: {
                mode: 'thinking_budget',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'omit',
                supportsVerbosity: true,
                requiresEffortBetaHeader: true,
            },
            tools: CLAUDE_5_TOOLS,
        },
        {
            match: /^claude-sonnet-4[.-]5/i,
            family: 'claude-4.5',
            contextWindow: 1000000,
            limitedSampling: true,
            reasoning: {
                mode: 'thinking_budget',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'omit',
            },
            tools: CLAUDE_5_TOOLS,
        },
        {
            match: /^claude-haiku-4[.-]5/i,
            family: 'claude-4.5',
            contextWindow: 200000,
            limitedSampling: true,
            reasoning: {
                mode: 'thinking_budget',
                alwaysOn: false,
                canDisable: true,
                offBehavior: 'omit',
            },
            tools: CLAUDE_5_TOOLS,
        },

        // --- Claude 4.1 / 4.0 ---
        {
            match: /^claude-opus-4[.-]1/i,
            family: 'claude-4.1',
            contextWindow: 200000,
            limitedSampling: true,
            reasoning: { mode: 'thinking_budget', canDisable: false },
            tools: CLAUDE_5_TOOLS,
        },
        {
            match: /^claude-(?:opus|sonnet)-4/i,
            family: 'claude-4',
            contextWindow: 200000,
            reasoning: { mode: 'thinking_budget', canDisable: false },
            tools: {
                functionCalling: 'supported',
                chatCompletions: 'supported',
                nativeStructuredOutput: false,
                eagerInputStreaming: true,
                webSearch: 'supported',
            },
        },

        // --- Claude 3.7 / 3.5 ---
        {
            match: /^claude-3[.-]7/i,
            family: 'claude-3.7',
            contextWindow: 200000,
            reasoning: { mode: 'thinking_budget', canDisable: false },
            tools: {
                functionCalling: 'supported',
                chatCompletions: 'supported',
                nativeStructuredOutput: false,
                eagerInputStreaming: false,
                webSearch: 'supported',
            },
        },
        {
            match: /^claude-3[.-]5/i,
            family: 'claude-3.5',
            contextWindow: 200000,
            prefill: 'supported',
            reasoning: { mode: 'none', canDisable: false },
            tools: {
                functionCalling: 'supported',
                chatCompletions: 'supported',
                nativeStructuredOutput: false,
                eagerInputStreaming: false,
                webSearch: 'supported',
            },
        },
        {
            match: /^claude-(?:2|instant|3-(?:opus|sonnet|haiku))/i,
            family: 'claude-legacy',
            contextWindow: 200000,
            prefill: 'supported',
            reasoning: { mode: 'none', canDisable: false },
            tools: {
                functionCalling: 'supported',
                chatCompletions: 'supported',
                nativeStructuredOutput: false,
                eagerInputStreaming: false,
                webSearch: 'unsupported',
            },
        },
    ],
};

/**
 * Resolve canonical capabilities for an Anthropic Claude model ID.
 * @param {unknown} model
 * @param {{ enableAdaptiveThinking?: boolean }} [options]
 */
export function resolveClaudeCapabilities(model, options = {}) {
    return resolveFromTable(model, CLAUDE_TABLE, options);
}

/**
 * Check whether an Anthropic `tool_choice` object forces a tool call.
 * @param {any} toolChoice
 * @returns {boolean}
 */
export function isClaudeForcedToolChoice(toolChoice) {
    return Boolean(toolChoice && typeof toolChoice === 'object' && (toolChoice.type === 'any' || toolChoice.type === 'tool'));
}

/**
 * Validate Claude request thinking + tool_choice compatibility before fetch.
 * Returns a non-retryable 400 conflict error on documented protocol conflicts,
 * or `null` when compatible.
 *
 * @param {object} params
 * @param {unknown} params.model
 * @param {any} [params.thinking]
 * @param {any} [params.toolChoice]
 * @param {boolean} [params.enableAdaptiveThinking]
 */
export function validateClaudeRequest({
    model,
    thinking = null,
    toolChoice = null,
    enableAdaptiveThinking = true,
}) {
    if (!isClaudeForcedToolChoice(toolChoice)) {
        return null;
    }

    const caps = resolveClaudeCapabilities(model, { enableAdaptiveThinking });
    const modelLabel = caps.modelId || String(model || 'unknown');

    if (thinking?.type === 'enabled') {
        return createCapabilityConflictError(
            `Claude manual extended thinking cannot be combined with forced tool_choice ("${toolChoice.type}") on "${modelLabel}". Switch reasoning effort to off/auto or use tool_choice "auto".`,
            { provider: 'claude', model: modelLabel, conflictCode: 'claude_manual_thinking_forced_tool_conflict' },
        );
    }

    const adaptiveActive = thinking?.type === 'adaptive'
        || (!thinking && (caps.reasoning.alwaysOn || caps.reasoning.defaultRequiresDisplay));
    if (adaptiveActive && caps.reasoning.rejectsForcedToolWithAdaptive) {
        return createCapabilityConflictError(
            `Model "${modelLabel}" rejects forced tool_choice ("${toolChoice.type}") while adaptive thinking is active. Use tool_choice "auto" or disable thinking where supported.`,
            { provider: 'claude', model: modelLabel, conflictCode: 'claude_adaptive_thinking_forced_tool_conflict' },
        );
    }

    return null;
}
