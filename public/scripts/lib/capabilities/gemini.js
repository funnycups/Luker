// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Google Gemini / Vertex AI capability table (generateContent / streamGenerateContent).
//
// Official sources verified 2026-11-28:
//   - https://ai.google.dev/gemini-api/docs/image-generation
//   - https://ai.google.dev/gemini-api/docs/models
//   - https://ai.google.dev/gemini-api/docs/function-calling
//   - https://ai.google.dev/gemini-api/docs/google-search
//   - https://ai.google.dev/gemini-api/docs/latest-model

import { createCapabilityConflictError, resolveFromTable } from './schema.js';

const NO_SAMPLING = Object.freeze({
    temperature: 'unsupported',
    topP: 'unsupported',
    topK: 'unsupported',
});

const SAMPLING_SUPPORTED = Object.freeze({
    temperature: 'supported',
    topP: 'supported',
    topK: 'supported',
});

const GEMINI_TABLE = {
    vendor: 'gemini',
    defaults: {
        contextWindow: 131072,
        params: {
            ...SAMPLING_SUPPORTED,
            seed: 'supported',
            stop: 'supported',
        },
        bounds: {
            temperature: { min: 0, max: 2.0 },
            maxStopSequences: 5, // Gemini API allows up to 5 stopSequences
        },
        systemMessage: 'supported',
        reasoning: { mode: 'none', canDisable: false },
        tools: {
            functionCalling: 'unknown',
            chatCompletions: 'unknown',
            streamArguments: 'unknown',
            webSearch: 'unknown',
            combineBuiltinAndFunction: 'unknown',
        },
        media: {
            imageOutput: 'unknown',
            imageSize: true,
        },
    },
    shared(lower) {
        const isGemini3 = /^gemini-3/i.test(lower);
        const isGemini4 = /^gemini-4/i.test(lower);
        const isGeminiHelium = /^gemini-helium(?:-|$)/i.test(lower);
        const isGemini5Plus = /^gemini-(?:[5-9]|\d{2,})(?:\.|-|$)/i.test(lower);
        const isGemini25 = /^gemini-2\.5/i.test(lower);
        const isImageFamily = /(?:^|-)image(?:$|-)|nano-banana/i.test(lower);
        const requiresToolThoughtSignature = isGemini3 || isGemini4 || isGeminiHelium || isGemini5Plus || /nano-banana/i.test(lower);
        return {
            prefill: /^gemini-3\.[678]-flash|^gemini-3\.5-flash-lite|^gemini-(?:[4-9]|\d{2,})|^gemini-helium(?:-|$)/i.test(lower)
                ? 'unsupported'
                : 'supported',
            media: {
                mediaResolution: isGemini3 || isGemini4 || isGeminiHelium || isGemini5Plus,
                thoughtSignature: isGemini25 || isGemini3 || isGemini4 || isGeminiHelium || isGemini5Plus || /nano-banana/i.test(lower),
                requiresToolThoughtSignature,
                requiresImageThoughtSignature: isImageFamily && requiresToolThoughtSignature,
            },
        };
    },
    rules: [
        // --- Gemma / LearnLM / Robotics ---
        {
            match: /^gemma-3n-e4b-it/i,
            family: 'gemma-3',
            contextWindow: 8192,
            systemMessage: 'unsupported',
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemma-3-27b-it/i,
            family: 'gemma-3',
            contextWindow: 131072,
            systemMessage: 'unsupported',
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemma-3/i,
            family: 'gemma-3',
            contextWindow: 32768,
            systemMessage: 'unsupported',
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemma-4/i,
            family: 'gemma-4',
            contextWindow: 262144,
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /learnlm/i,
            family: 'learnlm',
            contextWindow: 1000000,
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-robotics-er-/i,
            family: 'robotics',
            contextWindow: 1000000,
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },

        // --- Image generation models ---
        // Nano Banana 2.1 supports thinkingLevel (MINIMAL/MEDIUM/HIGH) and imageSize,
        // and rejects text sampling parameters (temperature, topP, topK, seed, logprobs).
        {
            match: /nano-banana/i,
            family: 'image',
            contextWindow: 131072,
            params: { ...NO_SAMPLING, seed: 'unsupported' },
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['minimal', 'medium', 'high'],
                effortMap: { minimal: 'minimal', low: 'minimal', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' },
                offBehavior: 'minimal',
            },
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'supported', imageSize: true },
        },
        {
            match: /^gemini-3\.1-flash-lite-image/i,
            family: 'image',
            contextWindow: 131072,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['minimal', 'low', 'medium', 'high'],
                offBehavior: 'minimal',
            },
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'supported', imageSize: true },
        },
        {
            match: /^gemini-3-pro-image/i,
            family: 'image',
            contextWindow: 65536,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['low', 'high'],
                effortMap: { medium: 'low' },
                offBehavior: 'low',
            },
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'supported', imageSize: true },
        },
        {
            match: /^gemini-3\.1-flash-image/i,
            family: 'image',
            contextWindow: 131072,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['minimal', 'low', 'medium', 'high'],
                offBehavior: 'minimal',
            },
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'supported', imageSize: true },
        },
        {
            match: /^gemini-2\.5-flash-image/i,
            family: 'image',
            contextWindow: 32768,
            tools: { functionCalling: 'unsupported', chatCompletions: 'unsupported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'supported', imageSize: false },
        },
        {
            match: /(?:^|-)image(?:$|-)/i,
            resolve(lower) {
                const isGemini3Plus = /^gemini-(?:[3-9]|\d{2,})/i.test(lower);
                const isGemini3Pro = /^gemini-3(?:\.0)?-pro/i.test(lower);
                const supportsMinimal = /^gemini-3/i.test(lower) && !/^gemini-3\.(?:[7-9]|\d{2,})-flash|^gemini-3[.\d]*-pro/i.test(lower);
                const supportsMedium = isGemini3Plus && !isGemini3Pro;
                const effortLevels = isGemini3Plus
                    ? [
                        ...(supportsMinimal ? ['minimal'] : []),
                        'low',
                        ...(supportsMedium ? ['medium'] : []),
                        'high',
                    ]
                    : null;
                return {
                    family: 'image',
                    params: /^gemini-(?:[4-9]|\d{2,})/i.test(lower) ? NO_SAMPLING : SAMPLING_SUPPORTED,
                    reasoning: isGemini3Plus
                        ? {
                            mode: 'thinking_level',
                            canDisable: true,
                            effortLevels,
                            effortMap: supportsMedium ? null : { medium: 'low' },
                            offBehavior: supportsMinimal ? 'minimal' : 'low',
                        }
                        : { mode: 'none', canDisable: false },
                    tools: { functionCalling: 'unknown', chatCompletions: 'unknown', streamArguments: 'unsupported', webSearch: 'unknown', combineBuiltinAndFunction: 'unknown' },
                    media: {
                        imageOutput: 'supported',
                        imageSize: isGemini3Plus || !/^gemini-2/i.test(lower),
                        systemInstructionInImageMode: !/^gemini-2\.0/i.test(lower),
                    },
                };
            },
        },

        // --- Gemini 4, Helium & 5+ ---
        // Official Gemini docs: Neon and Hydrogen support low/medium/high/xhigh;
        // Helium supports minimal/low/medium/high/xhigh; Argon, Carbon, and other
        // Gemini 4+ accept low/medium/high. All drop text sampling parameters.
        {
            match: /^gemini-helium(?:-|$)/i,
            family: 'gemini-helium',
            contextWindow: 1000000,
            params: NO_SAMPLING,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
                offBehavior: 'low',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-4-(?:neon|hydrogen)(?:$|-)/i,
            family: 'gemini-4',
            contextWindow: 1000000,
            params: NO_SAMPLING,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['low', 'medium', 'high', 'xhigh'],
                offBehavior: 'low',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-(?:4|[5-9]|\d{2,})(?:\.|-|$)/i,
            resolve(lower) {
                return {
                    family: /^gemini-4/i.test(lower) ? 'gemini-4' : 'gemini-5+',
                    contextWindow: 1000000,
                    params: NO_SAMPLING,
                    reasoning: {
                        mode: 'thinking_level',
                        canDisable: true,
                        effortLevels: ['low', 'medium', 'high'],
                        offBehavior: 'low',
                    },
                    tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
                    media: { imageOutput: 'unsupported', imageSize: false },
                };
            },
        },

        // --- Gemini 3 ---
        // 3.7/3.8 Flash drop `minimal` & sampling; 3.6 Flash & 3.5 Flash-Lite drop sampling
        // while keeping `minimal`; 3.0 Pro only accepts low/high; 3.1+ Pro accepts low/medium/high.
        {
            match: /^gemini-3\.(?:[7-9]|\d{2,})-flash/i,
            family: 'gemini-3',
            contextWindow: 1000000,
            params: NO_SAMPLING,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['low', 'medium', 'high'],
                offBehavior: 'low',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-3\.6-flash|^gemini-3\.5-flash-lite/i,
            family: 'gemini-3',
            contextWindow: 1000000,
            params: NO_SAMPLING,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['minimal', 'low', 'medium', 'high'],
                offBehavior: 'minimal',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-3\.1-flash-lite/i,
            family: 'gemini-3',
            contextWindow: 1000000,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['minimal', 'low', 'medium', 'high'],
                offBehavior: 'minimal',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-3(?:\.0)?-pro/i,
            family: 'gemini-3',
            contextWindow: 1000000,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['low', 'high'],
                effortMap: { medium: 'low' },
                offBehavior: 'low',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-3\.\d+-pro/i,
            family: 'gemini-3',
            contextWindow: 1000000,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['low', 'medium', 'high'],
                offBehavior: 'low',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-3[.\d]*-flash/i,
            family: 'gemini-3',
            contextWindow: 1000000,
            reasoning: {
                mode: 'thinking_level',
                canDisable: true,
                effortLevels: ['minimal', 'low', 'medium', 'high'],
                offBehavior: 'minimal',
            },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-3/i,
            family: 'gemini-3',
            contextWindow: 1000000,
            reasoning: { mode: 'none', canDisable: false },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'supported', webSearch: 'supported', combineBuiltinAndFunction: 'supported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },

        // --- Gemini 2.5 ---
        {
            match: /^gemini-2\.5-pro/i,
            family: 'gemini-2.5',
            contextWindow: 1000000,
            reasoning: { mode: 'thinking_budget', alwaysOn: true, canDisable: false, offBehavior: 'none' },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-2\.5-flash/i,
            family: 'gemini-2.5',
            contextWindow: 1000000,
            reasoning: { mode: 'thinking_budget', canDisable: true, offBehavior: 'budget_zero' },
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-2\.5/i,
            family: 'gemini-2.5',
            contextWindow: 1000000,
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },

        // --- Gemini 2.0 / legacy ---
        {
            match: /^gemini-2\.0-flash-lite/i,
            family: 'gemini-2.0',
            contextWindow: 1000000,
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'unsupported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /^gemini-2\.0-flash-exp$/i,
            family: 'gemini-2.0',
            contextWindow: 1000000,
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'supported', imageSize: false, systemInstructionInImageMode: false },
        },
        {
            match: /^gemini-2\.0/i,
            family: 'gemini-2.0',
            contextWindow: 1000000,
            tools: { functionCalling: 'supported', chatCompletions: 'supported', streamArguments: 'unsupported', webSearch: 'supported', combineBuiltinAndFunction: 'unsupported' },
            media: { imageOutput: 'unsupported', imageSize: false },
        },
        {
            match: /vision|ultra/i,
            family: 'gemini-legacy',
            bounds: { temperature: { min: 0, max: 1.0 } },
        },
        {
            match: /^gemini-exp/i,
            family: 'gemini-exp',
            contextWindow: 1000000,
        },
    ],
};

/**
 * Resolve canonical capabilities for a Google AI Studio / Vertex AI model ID.
 * @param {unknown} model
 */
export function resolveGeminiCapabilities(model) {
    return resolveFromTable(model, GEMINI_TABLE);
}

/**
 * Validate requested Gemini/Vertex AI options against canonical capabilities.
 * Returns a non-retryable 400 conflict error on known protocol incompatibilities,
 * or `null` when valid (or when model capabilities are unknown).
 *
 * @param {object} params
 * @param {unknown} params.model
 * @param {boolean} [params.requestImages]
 * @param {boolean} [params.hasFunctionTools]
 * @param {boolean} [params.enableWebSearch]
 * @param {boolean} [params.hasCustomBuiltinTools]
 * @param {boolean} [params.hasBuiltinSearch]
 */
export function validateGeminiRequest({
    model,
    requestImages = false,
    hasFunctionTools = false,
    enableWebSearch = false,
    hasCustomBuiltinTools = false,
    hasBuiltinSearch = false,
}) {
    const caps = resolveGeminiCapabilities(model);
    const modelLabel = caps.modelId || String(model || 'unknown');

    if (requestImages && caps.media.imageOutput === 'unsupported') {
        return createCapabilityConflictError(
            `Model "${modelLabel}" does not support inline image output (request_images). Disable "Request inline images" or select an image-capable Gemini model.`,
            { provider: 'gemini', model: modelLabel, conflictCode: 'gemini_image_output_unsupported' },
        );
    }

    if (hasFunctionTools && caps.tools.functionCalling === 'unsupported') {
        return createCapabilityConflictError(
            `Model "${modelLabel}" does not support function calling (tools).`,
            { provider: 'gemini', model: modelLabel, conflictCode: 'gemini_function_calling_unsupported' },
        );
    }

    if ((enableWebSearch || hasBuiltinSearch) && caps.tools.webSearch === 'unsupported') {
        return createCapabilityConflictError(
            `Model "${modelLabel}" does not support Google Search grounding (enable_web_search).`,
            { provider: 'gemini', model: modelLabel, conflictCode: 'gemini_web_search_unsupported' },
        );
    }

    const hasAnyBuiltin = Boolean(enableWebSearch || hasBuiltinSearch || hasCustomBuiltinTools);
    if (hasFunctionTools && hasAnyBuiltin && caps.tools.combineBuiltinAndFunction === 'unsupported') {
        return createCapabilityConflictError(
            `Model "${modelLabel}" cannot combine function calling with built-in tools (such as Google Search) in the same request.`,
            { provider: 'gemini', model: modelLabel, conflictCode: 'gemini_builtin_and_function_tools_conflict' },
        );
    }

    return null;
}

/**
 * Reconcile sticky UI feature toggles (`request_images`, `enable_web_search`)
 * on Gemini / Vertex AI request payloads when model switches, hook overrides,
 * or injected native function tools make a sticky checkbox incompatible with
 * the active model. Never strips `tools` or explicit non-toggle fields.
 *
 * @param {Record<string, any>} requestBody Mutated in place
 * @param {object} [options]
 * @param {boolean} [options.plainTextTools=false]
 * @param {boolean} [options.reconcileRequestImages=true]
 * @param {boolean} [options.reconcileWebSearch=true]
 * @returns {Record<string, any>}
 */
export function reconcileGeminiStickyToggles(requestBody, {
    plainTextTools = false,
    reconcileRequestImages = true,
    reconcileWebSearch = true,
} = {}) {
    if (!requestBody || typeof requestBody !== 'object') return requestBody;
    const source = String(requestBody.chat_completion_source || '').toLowerCase();
    if (source !== 'makersuite' && source !== 'vertexai' && source !== 'gemini') {
        return requestBody;
    }
    const caps = resolveGeminiCapabilities(requestBody.model);
    if (reconcileRequestImages && requestBody.request_images && caps.media.imageOutput === 'unsupported') {
        requestBody.request_images = false;
    }
    const hasNativeFunctionTools = !plainTextTools
        && Array.isArray(requestBody.tools)
        && requestBody.tools.some(tool => tool?.type === 'function');
    if (reconcileWebSearch && requestBody.enable_web_search) {
        if (caps.tools.webSearch === 'unsupported'
            || (hasNativeFunctionTools && caps.tools.combineBuiltinAndFunction === 'unsupported')) {
            requestBody.enable_web_search = false;
        }
    }
    return requestBody;
}
