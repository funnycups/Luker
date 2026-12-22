// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';
import {
    createCapabilityConflictError,
    inferModelVendor,
    isParamAllowed,
    normalizeChatRequest,
    normalizeModelBaseId,
    resolveModelCapabilities,
    resolveModelContextWindow,
    resolveReasoningEffort,
    validateChatRequest,
} from '../public/scripts/lib/provider-capabilities.js';
import { reconcileGeminiStickyToggles } from '../public/scripts/lib/capabilities/gemini.js';
import { normalizeResponse } from '../public/scripts/generate-task.js';
import { requestToolCallsWithRetry, requestToolTurn } from '../public/scripts/lib/iter-tool-calling.js';

describe('provider-capabilities (unified declarative schema & normalizer)', () => {
    test('normalizeModelBaseId strips vendor and path prefixes while inferModelVendor strips routing tags', () => {
        expect(normalizeModelBaseId('publishers/google/models/gemini-3-pro-image')).toBe('gemini-3-pro-image');
        expect(normalizeModelBaseId('anthropic/claude-opus-5-5')).toBe('claude-opus-5-5');
        expect(normalizeModelBaseId('gpt-6.1-sol')).toBe('gpt-6.1-sol');
        expect(normalizeModelBaseId('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe('claude-sonnet-4-5-20250929-v1:0');
        expect(normalizeModelBaseId('eu.anthropic.claude-opus-4-7-v1:0')).toBe('claude-opus-4-7-v1:0');
        expect(normalizeModelBaseId('global.anthropic.claude-opus-5-5-v1:0')).toBe('claude-opus-5-5-v1:0');

        expect(inferModelVendor('x-ai/grok-4.7:free')).toBe('xai');
        expect(inferModelVendor('anthropic/claude-opus-5-5:beta')).toBe('claude');
        expect(inferModelVendor('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe('claude');
        expect(inferModelVendor('openai/gpt-6-astra:nitro')).toBe('openai');
        expect(inferModelVendor('google/gemini-4-neon:online')).toBe('gemini');
        expect(inferModelVendor('deepseek/deepseek-reasoner')).toBe('deepseek');
        expect(inferModelVendor('custom/totally-unknown-model')).toBe('unknown');
    });

    describe('Gemini declarative capabilities', () => {
        test('nano-banana-2.1, 3-pro-image, and 3.1-flash-image support image output, imageSize, systemInstruction, and googleSearch', () => {
            for (const model of ['gemini-nano-banana-2.1', 'gemini-3-pro-image', 'gemini-3.1-flash-image', 'publishers/google/models/gemini-3.1-flash-image']) {
                const caps = resolveModelCapabilities(model, { source: 'makersuite' });
                expect(caps.vendor).toBe('gemini');
                expect(caps.media.imageOutput).toBe('supported');
                expect(caps.media.imageSize).toBe(true);
                expect(caps.systemMessage).toBe('supported');
                expect(caps.tools.webSearch).toBe('supported');
                expect(caps.tools.functionCalling).toBe('unsupported');
                expect(caps.reasoning.mode).toBe('thinking_level');
            }
            const nano = resolveModelCapabilities('gemini-nano-banana-2.1', { source: 'makersuite' });
            expect(nano.params.temperature).toBe('unsupported');
            expect(nano.params.seed).toBe('unsupported');
            expect(resolveReasoningEffort('low', nano)).toBe('minimal');
            expect(resolveReasoningEffort('medium', nano)).toBe('medium');
            expect(resolveReasoningEffort('high', nano)).toBe('high');
        });

        test('gemini-3.1-flash-lite-image supports imageSize but not googleSearch or functionCalling', () => {
            const caps = resolveModelCapabilities('gemini-3.1-flash-lite-image', { source: 'makersuite' });
            expect(caps.media.imageOutput).toBe('supported');
            expect(caps.media.imageSize).toBe(true);
            expect(caps.tools.webSearch).toBe('unsupported');
            expect(caps.tools.functionCalling).toBe('unsupported');
        });

        test('gemini-2.5-flash-image supports image output without imageSize, googleSearch, or thinking', () => {
            const caps = resolveModelCapabilities('gemini-2.5-flash-image', { source: 'makersuite' });
            expect(caps.media.imageOutput).toBe('supported');
            expect(caps.media.imageSize).toBe(false);
            expect(caps.media.systemInstructionInImageMode).toBe(true);
            expect(caps.tools.webSearch).toBe('unsupported');
            expect(caps.tools.functionCalling).toBe('unsupported');
            expect(caps.reasoning.mode).toBe('none');
        });

        test('gemini-2.0-flash-exp and Gemini 2.0 image models support image output without imageSize or systemInstruction in image mode', () => {
            for (const model of ['gemini-2.0-flash-exp', 'gemini-2.0-flash-exp-image-generation', 'gemini-2.0-flash-preview-image-generation']) {
                const caps = resolveModelCapabilities(model, { source: 'makersuite' });
                expect(caps.media.imageOutput).toBe('supported');
                expect(caps.media.imageSize).toBe(false);
                expect(caps.media.systemInstructionInImageMode).toBe(false);
            }
        });

        test('Gemini 3/4 text models support combining built-in and function tools; 2.5 does not', () => {
            const g4 = resolveModelCapabilities('gemini-4-argon', { source: 'makersuite' });
            expect(g4.media.imageOutput).toBe('unsupported');
            expect(g4.tools.combineBuiltinAndFunction).toBe('supported');
            expect(g4.params.temperature).toBe('unsupported');
            expect(g4.reasoning.mode).toBe('thinking_level');
            expect(g4.reasoning.effortLevels).toEqual(['low', 'medium', 'high']);

            const g4Neon = resolveModelCapabilities('gemini-4-neon', { source: 'makersuite' });
            expect(g4Neon.reasoning.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh']);
            expect(resolveReasoningEffort('xhigh', g4Neon)).toBe('xhigh');
            expect(resolveReasoningEffort('xhigh', g4)).toBe('high');

            const g38 = resolveModelCapabilities('gemini-3.8-flash', { source: 'makersuite' });
            expect(g38.reasoning.effortLevels).toEqual(['low', 'medium', 'high']);
            expect(g38.params.temperature).toBe('unsupported');
            expect(g38.prefill).toBe('unsupported');

            const g3Pro = resolveModelCapabilities('gemini-3-pro', { source: 'makersuite' });
            expect(resolveReasoningEffort('medium', g3Pro)).toBe('low');
            const g31Pro = resolveModelCapabilities('gemini-3.1-pro', { source: 'makersuite' });
            expect(resolveReasoningEffort('medium', g31Pro)).toBe('medium');

            const g25 = resolveModelCapabilities('gemini-2.5-pro', { source: 'makersuite' });
            expect(g25.tools.combineBuiltinAndFunction).toBe('unsupported');
            expect(g25.reasoning.mode).toBe('thinking_budget');
            expect(g25.reasoning.canDisable).toBe(false);
        });

        test('gemma-3 lacks systemInstruction, functionCalling, and googleSearch; gemma-4 supports them with 256K ctx', () => {
            const gemma3 = resolveModelCapabilities('gemma-3-27b-it', { source: 'makersuite' });
            expect(gemma3.systemMessage).toBe('unsupported');
            expect(gemma3.tools.functionCalling).toBe('unsupported');
            expect(gemma3.tools.webSearch).toBe('unsupported');
            expect(gemma3.contextWindow).toBe(131072);

            const gemma4 = resolveModelCapabilities('gemma-4-31b-it', { source: 'makersuite' });
            expect(gemma4.systemMessage).toBe('supported');
            expect(gemma4.tools.functionCalling).toBe('supported');
            expect(gemma4.contextWindow).toBe(262144);
        });

        test('unrecognized Gemini model reports unknown instead of false rejection', () => {
            const caps = resolveModelCapabilities('gemini-future-custom', { source: 'makersuite' });
            expect(caps.family).toBe('unknown');
            expect(caps.media.imageOutput).toBe('unknown');
            expect(caps.tools.functionCalling).toBe('unknown');
            expect(validateChatRequest({
                source: 'makersuite',
                model: 'gemini-future-custom',
                requestImages: true,
                hasFunctionTools: true,
                enableWebSearch: true,
            })).toBeNull();
        });

        test('validateChatRequest flags documented Gemini protocol conflicts with non-retryable 400', () => {
            expect(validateChatRequest({
                source: 'makersuite',
                model: 'gemini-3.7-flash',
                requestImages: true,
            })?.conflictCode).toBe('gemini_image_output_unsupported');

            expect(validateChatRequest({
                source: 'makersuite',
                model: 'gemini-3.1-flash-image',
                hasFunctionTools: true,
            })?.conflictCode).toBe('gemini_function_calling_unsupported');

            expect(validateChatRequest({
                source: 'makersuite',
                model: 'gemini-3.1-flash-lite-image',
                enableWebSearch: true,
            })?.conflictCode).toBe('gemini_web_search_unsupported');

            expect(validateChatRequest({
                source: 'makersuite',
                model: 'gemini-2.5-flash',
                hasFunctionTools: true,
                enableWebSearch: true,
            })?.conflictCode).toBe('gemini_builtin_and_function_tools_conflict');

            expect(validateChatRequest({
                source: 'makersuite',
                model: 'gemini-3.7-flash',
                hasFunctionTools: true,
                enableWebSearch: true,
            })).toBeNull();
        });

        test('reconcileGeminiStickyToggles clears incompatible sticky toggles after hook tool injection or model switch without stripping tools', () => {
            // Hook injects function tools on Gemini 2.5 with sticky enable_web_search
            const injectedToolsBody = {
                chat_completion_source: 'makersuite',
                model: 'gemini-2.5-flash',
                enable_web_search: true,
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
            };
            reconcileGeminiStickyToggles(injectedToolsBody);
            expect(injectedToolsBody.enable_web_search).toBe(false);
            expect(injectedToolsBody.tools).toHaveLength(1);
            expect(validateChatRequest({
                source: 'makersuite',
                model: injectedToolsBody.model,
                enableWebSearch: injectedToolsBody.enable_web_search,
                hasFunctionTools: true,
            })).toBeNull();

            // Hook overrides model from image-capable to text-only while request_images was sticky
            const switchedModelBody = {
                chat_completion_source: 'vertexai',
                model: 'gemini-3.7-flash',
                request_images: true,
                enable_web_search: true,
            };
            reconcileGeminiStickyToggles(switchedModelBody);
            expect(switchedModelBody.request_images).toBe(false);
            expect(switchedModelBody.enable_web_search).toBe(true);

            // Hook switches to model lacking web search while enable_web_search was sticky
            const noSearchBody = {
                chat_completion_source: 'makersuite',
                model: 'gemini-3.1-flash-lite-image',
                request_images: true,
                enable_web_search: true,
            };
            reconcileGeminiStickyToggles(noSearchBody);
            expect(noSearchBody.request_images).toBe(true);
            expect(noSearchBody.enable_web_search).toBe(false);

            // Plain-text tools do not conflict with native Google Search
            const plainTextBody = {
                chat_completion_source: 'makersuite',
                model: 'gemini-2.5-flash',
                enable_web_search: true,
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
            };
            reconcileGeminiStickyToggles(plainTextBody, { plainTextTools: true });
            expect(plainTextBody.enable_web_search).toBe(true);

            // Explicit non-sticky override is preserved for backend validation
            const explicitOverrideBody = {
                chat_completion_source: 'makersuite',
                model: 'gemini-2.5-flash',
                request_images: true,
            };
            reconcileGeminiStickyToggles(explicitOverrideBody, { reconcileRequestImages: false });
            expect(explicitOverrideBody.request_images).toBe(true);
        });
    });

    describe('Claude declarative capabilities', () => {
        test('eagerInputStreaming, nativeStructuredOutput, contextWindow, and noSampling match official specs', () => {
            for (const model of ['claude-opus-4-1', 'claude-sonnet-4-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-5-5', 'claude-haiku-5-5']) {
                const caps = resolveModelCapabilities(model, { source: 'claude' });
                expect(caps.tools.eagerInputStreaming).toBe(true);
                expect(caps.tools.nativeStructuredOutput).toBe(true);
            }
            expect(resolveModelCapabilities('claude-3-5-sonnet-20241022', { source: 'claude' }).tools.nativeStructuredOutput).toBe(false);
            expect(resolveModelCapabilities('claude-haiku-5-5', { source: 'claude' }).contextWindow).toBe(1000000);
            expect(resolveModelCapabilities('claude-haiku-4-5', { source: 'claude' }).contextWindow).toBe(200000);
            expect(resolveModelCapabilities('anthropic/claude-haiku-5-5').params.temperature).toBe('unsupported');
            expect(resolveModelCapabilities('claude-opus-4-5', { source: 'claude' }).reasoning.requiresEffortBetaHeader).toBe(true);
            expect(resolveModelCapabilities('claude-opus-4-6', { source: 'claude' }).reasoning.requiresEffortBetaHeader).toBe(false);
            expect(resolveModelCapabilities('claude-opus-4-6', { source: 'claude' }).reasoning.effortLevels).toEqual(['low', 'medium', 'high', 'max']);
            expect(resolveModelCapabilities('claude-opus-4-7', { source: 'claude' }).reasoning.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
            expect(resolveModelCapabilities('claude-haiku-5-5', { source: 'claude' }).reasoning.defaultRequiresDisplay).toBe(true);
            expect(resolveModelCapabilities('claude-haiku-5', { source: 'claude' }).reasoning.defaultRequiresDisplay).toBe(true);
            expect(resolveModelCapabilities('claude-opus-4-7', { source: 'claude' }).reasoning.defaultRequiresDisplay).toBe(true);
            expect(resolveModelCapabilities('claude-opus-4-8', { source: 'claude' }).reasoning.defaultRequiresDisplay).toBe(true);
            expect(resolveModelCapabilities('claude-opus-4-6', { source: 'claude' }).reasoning.defaultRequiresDisplay).toBe(false);
            expect(resolveModelCapabilities('claude-opus-5-5', { source: 'claude' }).reasoning.alwaysOn).toBe(true);
            expect(resolveModelCapabilities('claude-opus-5-5', { source: 'claude' }).reasoning.canDisable).toBe(false);

            // Bedrock dot-prefixed IDs match their canonical Claude family
            const bedrockSonnet45 = resolveModelCapabilities('us.anthropic.claude-sonnet-4-5-20250929-v1:0', { source: 'claude' });
            expect(bedrockSonnet45.family).toBe('claude-4.5');
            expect(bedrockSonnet45.reasoning.mode).toBe('thinking_budget');
            expect(bedrockSonnet45.tools.webSearch).toBe('supported');
            expect(bedrockSonnet45.tools.nativeStructuredOutput).toBe(true);

            // Unknown/future Claude models inherit open 'unknown' defaults instead of closed rejections
            const futureClaude = resolveModelCapabilities('claude-opus-6', { source: 'claude' });
            expect(futureClaude.family).toBe('unknown');
            expect(futureClaude.reasoning.mode).toBe('unknown');
            expect(futureClaude.tools.webSearch).toBe('unknown');
            expect(futureClaude.tools.nativeStructuredOutput).toBe('unknown');
            expect(futureClaude.prefill).toBe('unknown');

            // Legacy Claude 3.0 models remain explicitly closed
            const claude3Opus = resolveModelCapabilities('claude-3-opus-20240229', { source: 'claude' });
            expect(claude3Opus.reasoning.mode).toBe('none');
            expect(claude3Opus.tools.webSearch).toBe('unsupported');
            expect(claude3Opus.tools.nativeStructuredOutput).toBe(false);
        });

        test('validateChatRequest rejects manual thinking or incompatible adaptive thinking with forced tool_choice', () => {
            expect(validateChatRequest({
                source: 'claude',
                model: 'claude-sonnet-4-5',
                thinking: { type: 'enabled', budget_tokens: 2048 },
                toolChoice: { type: 'any' },
            })?.conflictCode).toBe('claude_manual_thinking_forced_tool_conflict');

            for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-mythos-5-1']) {
                expect(validateChatRequest({
                    source: 'claude',
                    model,
                    thinking: { type: 'adaptive' },
                    toolChoice: { type: 'tool', name: 'reply' },
                })?.conflictCode).toBe('claude_adaptive_thinking_forced_tool_conflict');
            }

            for (const model of ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-7', 'claude-haiku-5-5']) {
                expect(validateChatRequest({
                    source: 'claude',
                    model,
                    thinking: { type: 'adaptive' },
                    toolChoice: { type: 'any' },
                })).toBeNull();
            }
        });
    });

    describe('OpenAI / Azure declarative capabilities', () => {
        test('GPT-6 Astra / Sol require Responses API for tools, reject none, and disallow sampling/penalties', () => {
            for (const model of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol']) {
                const caps = resolveModelCapabilities(model, { source: 'openai' });
                expect(caps.tools.chatCompletions).toBe('unsupported');
                expect(caps.tools.responsesApiOnly).toBe(true);
                expect(caps.maxTokensParam).toBe('max_completion_tokens');
                expect(caps.params.temperature).toBe('unsupported');
                expect(caps.params.presencePenalty).toBe('unsupported');
                expect(caps.params.logprobs).toBe('unsupported');
                expect(resolveReasoningEffort('off', caps)).toBe('low');
                expect(resolveReasoningEffort('max', caps)).toBe('xhigh');
                expect(resolveReasoningEffort('max', caps, { responsesApi: true })).toBe('max');
                expect(validateChatRequest({ source: 'openai', model, hasTools: true })?.conflictCode).toBe('openai_chat_tools_require_responses');
            }
        });

        test('gpt-6-sol and gpt-6-luna allow Chat Completions tools only when reasoning effort resolves to none', () => {
            for (const model of ['gpt-6-sol', 'gpt-6-luna', 'gpt-6-sol-2026-11']) {
                const caps = resolveModelCapabilities(model, { source: 'openai' });
                expect(caps.tools.chatCompletions).toBe('when_reasoning_off');
                expect(caps.tools.responsesApiOnly).toBe(false);

                for (const activeEffort of [undefined, 'auto', 'minimal', 'min', 'low', 'medium', 'high', 'xhigh', 'max']) {
                    expect(validateChatRequest({
                        source: 'openai',
                        model,
                        hasTools: true,
                        reasoningEffort: activeEffort,
                    })?.conflictCode).toBe('openai_chat_tools_require_reasoning_off');
                }

                for (const offEffort of ['off', 'none']) {
                    expect(validateChatRequest({
                        source: 'openai',
                        model,
                        hasTools: true,
                        reasoningEffort: offEffort,
                    })).toBeNull();
                }

                expect(validateChatRequest({
                    source: 'openai',
                    model,
                    hasTools: false,
                    reasoningEffort: 'auto',
                })).toBeNull();
            }
        });

        test('GPT-5.1..5.4 non-chat allow sampling only when reasoning is off; gpt-5.3-chat-latest fixes medium', () => {
            const gpt54 = resolveModelCapabilities('gpt-5.4', { source: 'openai' });
            expect(isParamAllowed(gpt54, 'temperature', { resolvedEffort: undefined, apiFlavor: 'chat' })).toBe(true);
            expect(isParamAllowed(gpt54, 'temperature', { resolvedEffort: 'none', apiFlavor: 'chat' })).toBe(true);
            expect(isParamAllowed(gpt54, 'temperature', { resolvedEffort: 'low', apiFlavor: 'chat' })).toBe(false);
            expect(isParamAllowed(gpt54, 'temperature', { resolvedEffort: undefined, apiFlavor: 'responses' })).toBe(false);
            expect(isParamAllowed(gpt54, 'temperature', { resolvedEffort: 'none', apiFlavor: 'responses' })).toBe(true);

            const gpt53Chat = resolveModelCapabilities('gpt-5.3-chat-latest', { source: 'openai' });
            expect(resolveReasoningEffort('high', gpt53Chat)).toBe('medium');

            const gpt5Chat = resolveModelCapabilities('gpt-5-chat-latest', { source: 'openai' });
            expect(gpt5Chat.reasoning.mode).toBe('none');
            expect(validateChatRequest({ source: 'openai', model: 'gpt-5-chat-latest', hasTools: true })?.conflictCode).toBe('openai_chat_tools_unsupported');
            expect(validateChatRequest({ source: 'openai', model: 'o1', hasTools: true })?.conflictCode).toBe('openai_chat_tools_unsupported');
            expect(resolveModelCapabilities('o1', { source: 'openai' }).streaming).toBe(false);
            expect(resolveModelCapabilities('gpt-4o', { source: 'openai' }).reasoning.mode).toBe('none');
            expect(resolveModelCapabilities('my-custom-model', { source: 'openai' }).reasoning.mode).toBe('unknown');
        });
    });

    describe('xAI, Cohere, Groq, Z.AI, Moonshot, MiniMax, DeepSeek, Perplexity tables', () => {
        test('xAI Grok families encode penalties, stop, logprobs, reasoning effort, and context windows', () => {
            const g47 = resolveModelCapabilities('x-ai/grok-4.7:free');
            expect(g47.vendor).toBe('xai');
            expect(g47.params.presencePenalty).toBe('unsupported');
            expect(g47.params.stop).toBe('unsupported');
            expect(g47.params.logprobs).toBe('unsupported');
            expect(g47.reasoning.mode).toBe('effort');
            expect(resolveReasoningEffort('xhigh', g47)).toBe('xhigh');
            expect(g47.contextWindow).toBe(500000);

            const g4FastNon = resolveModelCapabilities('grok-4-1-fast-non-reasoning', { source: 'xai' });
            expect(g4FastNon.params.presencePenalty).toBe('unsupported');
            expect(g4FastNon.params.stop).toBe('supported');
            expect(g4FastNon.params.logprobs).toBe('supported');
            expect(g4FastNon.contextWindow).toBe(2000000);

            const g3Mini = resolveModelCapabilities('grok-3-mini', { source: 'xai' });
            expect(resolveReasoningEffort('medium', g3Mini)).toBe('high');
            expect(resolveReasoningEffort('low', g3Mini)).toBe('low');

            const g2 = resolveModelCapabilities('grok-2-vision-1212', { source: 'xai' });
            expect(g2.params.presencePenalty).toBe('supported');
            expect(g2.contextWindow).toBe(32768);

            // Regression checks: dated Grok 4.0 (-0709) and Grok 4.20* must not be shadowed by Grok 4.5+
            const g4Dated = resolveModelCapabilities('grok-4-0709', { source: 'xai' });
            expect(g4Dated.family).toBe('grok-4');
            expect(g4Dated.contextWindow).toBe(256000);
            expect(g4Dated.reasoning.mode).toBe('none');
            expect(g4Dated.params.logprobs).toBe('supported');

            const g420 = resolveModelCapabilities('grok-4.20', { source: 'xai' });
            expect(g420.family).toBe('grok-4.20');
            expect(g420.contextWindow).toBe(2000000);
            expect(g420.reasoning.mode).toBe('none');
            expect(g420.params.logprobs).toBe('unsupported');

            const g420Multi = resolveModelCapabilities('grok-4.20-multi-agent', { source: 'xai' });
            expect(g420Multi.contextWindow).toBe(2000000);
            expect(g420Multi.reasoning.mode).toBe('effort');

            const g5Future = resolveModelCapabilities('grok-5', { source: 'xai' });
            expect(resolveReasoningEffort('minimal', g5Future)).toBe('low');
            expect(resolveReasoningEffort('max', g5Future)).toBe('xhigh');
        });

        test('Cohere rejects simultaneous positive penalties and sets 256K for Command A', () => {
            expect(resolveModelCapabilities('command-a-reasoning-08-2025', { source: 'cohere' }).contextWindow).toBe(262144);
            expect(resolveModelCapabilities('command-a-plus-05-2026', { source: 'cohere' }).contextWindow).toBe(262144);
            expect(validateChatRequest({ source: 'cohere', model: 'command-a-03-2025', frequencyPenalty: 0.2, presencePenalty: 0.3 })?.conflictCode)
                .toBe('cohere_penalties_mutually_exclusive');
            expect(validateChatRequest({ source: 'cohere', model: 'command-a-03-2025', frequencyPenalty: 0.2, presencePenalty: 0 })).toBeNull();
        });

        test('Groq maps qwen3-32b to none/default, qwen3.8 to levels, gpt-oss to low/medium/high without reasoning_format', () => {
            const qwen3 = resolveModelCapabilities('qwen/qwen3-32b', { source: 'groq' });
            expect(resolveReasoningEffort('off', qwen3)).toBe('none');
            expect(resolveReasoningEffort('high', qwen3)).toBe('default');

            const qwen38 = resolveModelCapabilities('qwen/qwen3.8-27b', { source: 'groq' });
            expect(resolveReasoningEffort('off', qwen38)).toBe('none');
            expect(resolveReasoningEffort('medium', qwen38)).toBe('medium');

            const oss = resolveModelCapabilities('openai/gpt-oss-120b', { source: 'groq' });
            expect(oss.reasoning.supportsReasoningFormat).toBe(false);
            expect(resolveReasoningEffort('off', oss)).toBeUndefined();
            expect(resolveReasoningEffort('high', oss)).toBe('high');
        });

        test('Z.AI, Moonshot, MiniMax, DeepSeek, and Perplexity resolve accurately', () => {
            const glm53 = resolveModelCapabilities('glm-5.3', { source: 'zai' });
            expect(glm53.reasoning.alwaysOn).toBe(true);
            expect(glm53.contextWindow).toBe(1000000);
            expect(resolveModelCapabilities('glm-5.1', { source: 'zai' }).reasoning.mode).toBe('thinking_toggle');

            const k25 = resolveModelCapabilities('kimi-k2.5', { source: 'moonshot' });
            expect(k25.family).toBe('k2.5');
            expect(k25.params.temperature).toBe('unsupported');
            expect(k25.contextWindow).toBe(262144);
            expect(resolveReasoningEffort('medium', resolveModelCapabilities('kimi-k3', { source: 'moonshot' }))).toBe('high');

            const m31 = resolveModelCapabilities('MiniMax-M3.1-Flash', { source: 'minimax' });
            expect(m31.reasoning.alwaysOn).toBe(true);
            expect(m31.contextWindow).toBe(1000000);
            expect(resolveModelCapabilities('M2-her', { source: 'minimax' }).maxOutputTokens).toBe(2048);

            const dsr = resolveModelCapabilities('deepseek-reasoner', { source: 'deepseek' });
            expect(dsr.reasoning.alwaysOn).toBe(true);
            expect(dsr.params.logprobs).toBe('unsupported');

            expect(resolveModelCapabilities('sonar-pro', { source: 'perplexity' }).reasoning.mode).toBe('none');
            expect(resolveModelCapabilities('sonar-deep-research', { source: 'perplexity' }).reasoning.mode).toBe('effort');
        });
    });

    describe('Unified normalizeChatRequest and resolveModelContextWindow', () => {
        test('normalizeChatRequest enforces direct-source renames, stripping, clamping, and o1 system rewrite', () => {
            const o1Body = {
                model: 'o1',
                messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
                max_tokens: 256,
                temperature: 0.7,
                top_p: 0.9,
                presence_penalty: 0,
                frequency_penalty: 0,
                stop: ['END'],
                logit_bias: { '1': -5 },
                logprobs: true,
                top_logprobs: 5,
                n: 2,
            };
            normalizeChatRequest(o1Body, { source: 'openai', model: 'o1' });
            expect(o1Body.max_completion_tokens).toBe(256);
            expect(o1Body.max_tokens).toBeUndefined();
            expect(o1Body.messages[0].role).toBe('user');
            for (const key of ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty', 'stop', 'logit_bias', 'logprobs', 'top_logprobs', 'n']) {
                expect(key in o1Body).toBe(false);
            }
        });

        test('normalizeChatRequest enforces model-intrinsic restrictions across proxies without stripping open-weight hosts', () => {
            const grokProxy = {
                model: 'x-ai/grok-4.7:free',
                max_tokens: 512,
                presence_penalty: 0,
                frequency_penalty: 0,
                stop: ['END'],
                logprobs: true,
                top_logprobs: 3,
            };
            normalizeChatRequest(grokProxy, { source: 'openrouter', model: grokProxy.model });
            expect(grokProxy.max_tokens).toBe(512);
            expect('presence_penalty' in grokProxy).toBe(false);
            expect('frequency_penalty' in grokProxy).toBe(false);
            expect('stop' in grokProxy).toBe(false);
            expect('logprobs' in grokProxy).toBe(false);

            const kimiOnOpenRouter = {
                model: 'moonshotai/kimi-k2.5',
                temperature: 0.7,
                top_p: 0.9,
            };
            normalizeChatRequest(kimiOnOpenRouter, { source: 'openrouter', model: kimiOnOpenRouter.model });
            expect(kimiOnOpenRouter.temperature).toBe(0.7);
            expect(kimiOnOpenRouter.top_p).toBe(0.9);

            // Workers AI is a multi-vendor host: never apply Moonshot/ZAI/Gemma direct endpoint rules
            const workersKimi = { model: '@cf/moonshotai/kimi-k2.5', temperature: 0.7, top_p: 0.9, presence_penalty: 0.2 };
            normalizeChatRequest(workersKimi, { source: 'workers_ai', model: workersKimi.model });
            expect(workersKimi.temperature).toBe(0.7);
            expect(workersKimi.presence_penalty).toBe(0.2);

            // Dot-separated Claude IDs across proxy sources strip sampling params while preserving user reasoning params
            for (const proxySource of ['openrouter', 'custom', 'nanogpt', 'electronhub', 'aimlapi', 'chutes']) {
                const claudeDot = {
                    model: 'anthropic/claude-opus-4.7',
                    temperature: 0.7,
                    top_p: 0.9,
                    reasoning: { effort: 'high', exclude: true },
                    reasoning_effort: 'high',
                    enable_thinking: true,
                };
                normalizeChatRequest(claudeDot, { source: proxySource, model: claudeDot.model });
                expect('temperature' in claudeDot).toBe(false);
                expect('top_p' in claudeDot).toBe(false);
                expect(claudeDot.reasoning).toEqual({ effort: 'high', exclude: true });
                expect(claudeDot.reasoning_effort).toBe('high');
                expect(claudeDot.enable_thinking).toBe(true);
            }

            // GPT-6 Astra/Sol rewrites reasoning effort 'none' -> 'low' across proxies too
            const gpt6OpenRouter = { model: 'openai/gpt-6-astra', reasoning: { effort: 'none' }, reasoning_effort: 'none' };
            normalizeChatRequest(gpt6OpenRouter, { source: 'openrouter', model: gpt6OpenRouter.model });
            expect(gpt6OpenRouter.reasoning.effort).toBe('low');
            expect(gpt6OpenRouter.reasoning_effort).toBe('low');

            // Null/empty numeric inputs are never coerced into bounds.min
            const nullMinimax = { model: 'MiniMax-M3', temperature: null, max_tokens: null };
            normalizeChatRequest(nullMinimax, { source: 'minimax', model: 'MiniMax-M3' });
            expect(nullMinimax.temperature).toBeNull();
            expect(nullMinimax.max_tokens).toBeNull();

            // alwaysOn cannot be bypassed by reasoningActive: false
            const dsrOff = { model: 'deepseek-reasoner', tool_choice: 'required', logprobs: true };
            normalizeChatRequest(dsrOff, { source: 'chutes', model: 'deepseek-reasoner', reasoningActive: false });
            expect('tool_choice' in dsrOff).toBe(false);
            expect('logprobs' in dsrOff).toBe(false);

            // gpt-5.4-chat-latest keeps 1M ctx + xhigh, gemma-2 allows temp max 2.0, qwen3.5 matches toggle
            const gpt54Chat = resolveModelCapabilities('gpt-5.4-chat-latest', { source: 'openai' });
            expect(gpt54Chat.contextWindow).toBe(1000000);
            expect(resolveReasoningEffort('xhigh', gpt54Chat)).toBe('xhigh');
            expect(resolveModelCapabilities('gemma-2-27b-it', { source: 'makersuite' }).bounds.temperature.max).toBe(2.0);
            expect(resolveReasoningEffort('high', resolveModelCapabilities('qwen/qwen3.5-32b', { source: 'groq' }))).toBe('default');
        });

        test('resolveModelContextWindow prefers dynamic modelList metadata before falling back to table', () => {
            expect(resolveModelContextWindow('gpt-5.4', { source: 'openai' })).toBe(1000000);
            expect(resolveModelContextWindow('gpt-5.4', {
                source: 'openai',
                modelList: [{ id: 'gpt-5.4', context_length: 512000 }],
            })).toBe(512000);
            expect(resolveModelContextWindow('custom-unknown', { source: 'custom', defaultWindow: 65536 })).toBe(65536);
        });
    });

    describe('Response normalization and non-retryable capability conflicts', () => {
        test('normalizeResponse in json mode extracts OpenAI and Anthropic tool JSON and usage', () => {
            const res = normalizeResponse({
                requestApi: 'openai',
                mode: 'json',
                raw: {
                    choices: [{
                        message: {
                            content: null,
                            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'reply_schema', arguments: '{"ok":true,"count":3}' } }],
                        },
                        finish_reason: 'tool_calls',
                    }],
                    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                },
            });
            expect(res.jsonData).toEqual({ ok: true, count: 3 });

            const claudeRes = normalizeResponse({
                requestApi: 'openai',
                mode: 'json',
                raw: {
                    content: [{ type: 'tool_use', id: 'toolu_2', name: 'reply_schema', input: { ok: true } }],
                    usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 },
                },
            });
            expect(claudeRes.jsonData).toEqual({ ok: true });
            expect(claudeRes.usage).toEqual({ promptTokens: 120, completionTokens: 30, totalTokens: 150, cachedTokens: 40, cacheCreationTokens: 10 });
        });

        test('normalizeResponse in json mode prioritizes forced schema tool calls over preamble text', () => {
            const oaiRes = normalizeResponse({
                requestApi: 'openai',
                mode: 'json',
                raw: {
                    choices: [{
                        message: {
                            content: 'Sure, here is the JSON:',
                            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'reply_schema', arguments: '{"ok":true}' } }],
                        },
                        finish_reason: 'tool_calls',
                    }],
                },
            });
            expect(oaiRes.jsonData).toEqual({ ok: true });

            const claudeRes = normalizeResponse({
                requestApi: 'openai',
                mode: 'json',
                raw: {
                    content: [
                        { type: 'text', text: 'Here you go:' },
                        { type: 'tool_use', id: 'toolu_3', name: 'reply_schema', input: { ok: true, items: [1] } },
                    ],
                },
            });
            expect(claudeRes.jsonData).toEqual({ ok: true, items: [1] });
        });

        test('iter-tool-calling stops immediately on non-retryable capability conflicts without burning retries', async () => {
            const conflictErr = createCapabilityConflictError('conflict', {
                provider: 'claude',
                model: 'claude-opus-5-5',
                conflictCode: 'claude_adaptive_thinking_forced_tool_conflict',
            });
            const generateTask = jest.fn(async () => {
                throw conflictErr;
            });
            const ctx = { generateTask };
            const settings = { toolCallRetryMax: 3, rpmLimit: 0 };

            await expect(requestToolTurn(ctx, settings, {
                taskMessages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'function', function: { name: 'do_thing', parameters: { type: 'object' } } }],
                toolChoice: { type: 'function', function: { name: 'do_thing' } },
                requiredFunctionName: 'do_thing',
            })).rejects.toThrow('conflict');
            expect(generateTask).toHaveBeenCalledTimes(1);

            generateTask.mockClear();
            await expect(requestToolCallsWithRetry(ctx, settings, {
                taskMessages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'function', function: { name: 'do_thing', parameters: { type: 'object' } } }],
            })).rejects.toThrow('conflict');
            expect(generateTask).toHaveBeenCalledTimes(1);
        });
    });

    describe('custom endpoint capability resolution', () => {
        test('infers vendor from model name on custom endpoints instead of locking to source vendor', () => {
            const unknownCaps = resolveModelCapabilities('my-local-model', {
                source: 'openai',
                isCustomEndpoint: true,
            });
            expect(unknownCaps.vendor).toBe('unknown');

            const claudeOnOpenAIProxy = resolveModelCapabilities('claude-sonnet-4-5', {
                source: 'openai',
                isCustomEndpoint: true,
            });
            expect(claudeOnOpenAIProxy.vendor).toBe('claude');

            const body = { model: 'my-local-model', max_tokens: 1000, temperature: 0.7 };
            normalizeChatRequest(body, { source: 'openai', model: 'my-local-model', isCustomEndpoint: true });
            expect(body.max_tokens).toBe(1000);
            expect(body.temperature).toBe(0.7);
        });
    });
});
