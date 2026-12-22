// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import {
    applyToolCallReplayFields,
    applyToolRoundReplayExtra,
    extractToolRoundReplayExtra,
    formatOpenAIChatMessages,
    getOpenRouterReasoningSignatureFormat,
    isOpenRouterReasoningSignatureModel,
    isReasoningSignatureSupportedForSettings,
    resolveToolCallMessageReasoning,
    shouldMergeInvocationSummaryInPrompt,
} from '../../public/scripts/lib/tool-turn-replay.js';

const IGNORE = Symbol('ignore');
const CHARACTER_NAMES_BEHAVIOR = {
    NONE: -1,
    DEFAULT: 0,
    COMPLETION: 1,
    CONTENT: 2,
};
const SYSTEM_MESSAGE_TYPES = {
    NARRATOR: 'narrator',
};
const SOURCES = {
    OPENAI: 'openai',
    CLAUDE: 'claude',
    MAKERSUITE: 'makersuite',
    VERTEXAI: 'vertexai',
    OPENROUTER: 'openrouter',
    DEEPSEEK: 'deepseek',
};

function makeFormatContext(overrides = {}) {
    return {
        currentApi: 'openrouter',
        currentModel: 'anthropic/claude-sonnet-4',
        namesBehavior: CHARACTER_NAMES_BEHAVIOR.DEFAULT,
        selectedGroup: '',
        name1: 'User',
        name2: 'Alice',
        characterNamesBehavior: CHARACTER_NAMES_BEHAVIOR,
        systemMessageTypes: SYSTEM_MESSAGE_TYPES,
        ignoreSymbol: IGNORE,
        getMediaDisplay: () => 'list',
        getMediaIndex: () => 0,
        ...overrides,
    };
}

describe('extractToolRoundReplayExtra and applyToolRoundReplayExtra', () => {
    test('collects all 6 native replay fields plus reasoning metadata with streamProcessor precedence and clones arrays', () => {
        const streamBlocks = [{ type: 'thinking', thinking: 's', signature: 'sig-s' }];
        const extracted = extractToolRoundReplayExtra({
            streamProcessor: {
                reasoningHandler: { reasoning: '' },
                reasoningSignature: 'stream-sig',
                reasoningBlocks: streamBlocks,
                reasoningDetails: [{ type: 'reasoning.encrypted', id: 'rd1', data: 'd1' }],
                nativeParts: [{ functionCall: { name: 'a', args: {} }, thoughtSignature: 'g1' }],
                nativeContentBlocks: [{ type: 'tool_use', id: 'tc1', name: 'a', input: {} }],
                responsesOutputItems: [{ type: 'function_call', call_id: 'tc1', name: 'a', arguments: '{}' }],
            },
            messageExtra: {
                reasoning: 'fallback-reasoning',
                reasoning_type: 'model',
                reasoning_signature: 'old-sig',
            },
        });

        expect(extracted).toEqual({
            reasoning: 'fallback-reasoning',
            reasoning_type: 'model',
            reasoning_signature: 'stream-sig',
            reasoning_blocks: streamBlocks,
            reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd1', data: 'd1' }],
            native_parts: [{ functionCall: { name: 'a', args: {} }, thoughtSignature: 'g1' }],
            native_content_blocks: [{ type: 'tool_use', id: 'tc1', name: 'a', input: {} }],
            responses_output_items: [{ type: 'function_call', call_id: 'tc1', name: 'a', arguments: '{}' }],
        });
        expect(extracted.reasoning_blocks).not.toBe(streamBlocks);

        const extra = { isSmallSys: true };
        applyToolRoundReplayExtra(extra, {
            standaloneToolTurn: true,
            originName: 'Alice',
            replayExtra: extracted,
        });
        expect(extra.standalone_tool_turn).toBe(true);
        expect(extra.tool_origin_name).toBe('Alice');
        expect(extra.reasoning_signature).toBe('stream-sig');
        expect(extra.native_content_blocks).toEqual(extracted.native_content_blocks);
        expect(extra.native_content_blocks).not.toBe(extracted.native_content_blocks);
    });
});

describe('formatOpenAIChatMessages tool-turn boundaries and replay preservation', () => {
    test('keeps consecutive pure tool rounds [User, S1, S2] separate for both tagged and legacy histories and restores all 6 native fields', () => {
        const makeSummary = (id, name, { standalone = true } = {}) => ({
            name: 'System',
            force_avatar: 'img/five.png',
            is_user: false,
            is_system: true,
            mes: `<details><summary>Tool calls: ${name}</summary></details>`,
            extra: {
                isSmallSys: true,
                ...(standalone ? { standalone_tool_turn: true } : {}),
                tool_origin_name: 'Alice',
                api: 'openrouter',
                model: 'anthropic/claude-sonnet-4',
                tool_invocations: [{ id, name, parameters: '{}', result: `res-${id}` }],
                reasoning: `plan-${id}`,
                reasoning_signature: `sig-${id}`,
                reasoning_blocks: [{ type: 'thinking', thinking: `plan-${id}`, signature: `bsig-${id}` }],
                reasoning_details: [{ type: 'reasoning.encrypted', id, data: `enc-${id}` }],
                native_parts: [{ functionCall: { name, args: {} }, thoughtSignature: `gsig-${id}` }],
                native_content_blocks: [{ type: 'tool_use', id, name, input: {} }],
                responses_output_items: [{ type: 'function_call', call_id: id, name, arguments: '{}' }],
            },
        });

        for (const standalone of [true, false]) {
            const chat = [
                { name: 'User', is_user: true, mes: 'Check both sources', extra: {} },
                makeSummary('tc1', 'step1', { standalone }),
                makeSummary('tc2', 'step2', { standalone }),
            ];

            // Verify both DEFAULT (force_avatar triggers prefix on regular messages) and CONTENT modes.
            for (const namesBehavior of [CHARACTER_NAMES_BEHAVIOR.DEFAULT, CHARACTER_NAMES_BEHAVIOR.CONTENT]) {
                const formatted = formatOpenAIChatMessages(chat, makeFormatContext({ namesBehavior }));
                // Output is reverse chronological: [S2, S1, User].
                expect(formatted).toHaveLength(3);
                const [s2, s1, user] = formatted;
                expect(user.role).toBe('user');

                expect(s1.role).toBe('assistant');
                expect(s1.content).toBe('');
                expect(s1.name).toBe('Alice');
                expect(s1.invocations).toEqual([{ id: 'tc1', name: 'step1', parameters: '{}', result: 'res-tc1' }]);
                expect(s1.reasoning).toBe('plan-tc1');
                expect(s1.signature).toBe('sig-tc1');
                expect(s1.reasoning_blocks).toEqual([{ type: 'thinking', thinking: 'plan-tc1', signature: 'bsig-tc1' }]);
                expect(s1.reasoning_details).toEqual([{ type: 'reasoning.encrypted', id: 'tc1', data: 'enc-tc1' }]);
                expect(s1.native_parts).toEqual([{ functionCall: { name: 'step1', args: {} }, thoughtSignature: 'gsig-tc1' }]);
                expect(s1.native_content_blocks).toEqual([{ type: 'tool_use', id: 'tc1', name: 'step1', input: {} }]);
                expect(s1.responses_output_items).toEqual([{ type: 'function_call', call_id: 'tc1', name: 'step1', arguments: '{}' }]);

                expect(s2.role).toBe('assistant');
                expect(s2.content).toBe('');
                expect(s2.invocations).toEqual([{ id: 'tc2', name: 'step2', parameters: '{}', result: 'res-tc2' }]);
                expect(s2.signature).toBe('sig-tc2');
                expect(s2.native_content_blocks).toEqual([{ type: 'tool_use', id: 'tc2', name: 'step2', input: {} }]);
                expect(s2.responses_output_items).toEqual([{ type: 'function_call', call_id: 'tc2', name: 'step2', arguments: '{}' }]);
            }
        }
    });

    test('merges non-standalone summary into preceding assistant turn without invocations, but refuses standalone or second summary', () => {
        const regularSummary = { extra: { isSmallSys: true, tool_invocations: [{ id: 'tc1' }] } };
        const standaloneSummary = { extra: { isSmallSys: true, standalone_tool_turn: true, tool_invocations: [{ id: 'tc2' }] } };

        expect(shouldMergeInvocationSummaryInPrompt(regularSummary, { role: 'assistant', invocations: undefined })).toBe(true);
        expect(shouldMergeInvocationSummaryInPrompt(regularSummary, { role: 'assistant', invocations: [{ id: 'tc0' }] })).toBe(false);
        expect(shouldMergeInvocationSummaryInPrompt(standaloneSummary, { role: 'assistant', invocations: undefined })).toBe(false);
        expect(shouldMergeInvocationSummaryInPrompt(regularSummary, { role: 'user' })).toBe(false);
    });
});

describe('toolCallMessage reconstruction helpers', () => {
    test('resolveToolCallMessageReasoning honors toolReasoningMode for OpenRouter/Custom and preserves own reasoning for DeepSeek/Moonshot', () => {
        const chatMessage = { reasoning: 'own-cot' };
        const invocations = [{ id: 'tc1', reasoning: 'inv-cot' }];

        expect(resolveToolCallMessageReasoning({
            chatMessage,
            invocations,
            isToolReasoningProvider: true,
            reasoningIsEligible: true,
            includeToolReasoning: true,
        })).toBe('inv-cot');

        expect(resolveToolCallMessageReasoning({
            chatMessage,
            invocations: [{ id: 'tc1' }],
            isToolReasoningProvider: true,
            reasoningIsEligible: true,
            includeToolReasoning: true,
        })).toBe('own-cot');

        expect(resolveToolCallMessageReasoning({
            chatMessage,
            invocations,
            isToolReasoningProvider: true,
            reasoningIsEligible: false,
            includeToolReasoning: false,
        })).toBeNull();

        expect(resolveToolCallMessageReasoning({
            chatMessage,
            invocations: [{ id: 'tc1' }],
            isToolReasoningProvider: false,
            reasoningIsEligible: false,
            includeToolReasoning: false,
        })).toBe('own-cot');
    });

    test('applyToolCallReplayFields copies name, signature (gated), and all 5 structured replay envelopes', () => {
        const source = {
            name: 'Alice',
            signature: 'sig-1',
            reasoning_blocks: [{ type: 'thinking', thinking: 't', signature: 's' }],
            reasoning_details: [{ type: 'reasoning.encrypted', id: 'r1', data: 'd1' }],
            native_parts: [{ text: 'hi' }],
            native_content_blocks: [{ type: 'tool_use', id: 'tc1', name: 'f', input: {} }],
            responses_output_items: [{ type: 'function_call', call_id: 'tc1', name: 'f', arguments: '{}' }],
        };

        const withSig = applyToolCallReplayFields({}, source, { includeSignature: true });
        expect(withSig).toEqual(source);

        const withoutSig = applyToolCallReplayFields({}, source, { includeSignature: false });
        expect(withoutSig.signature).toBeNull();
        expect(withoutSig.reasoning_blocks).toEqual(source.reasoning_blocks);
        expect(withoutSig.reasoning_details).toEqual(source.reasoning_details);
        expect(withoutSig.native_parts).toEqual(source.native_parts);
        expect(withoutSig.native_content_blocks).toEqual(source.native_content_blocks);
        expect(withoutSig.responses_output_items).toEqual(source.responses_output_items);
    });
});

describe('isReasoningSignatureSupportedForSettings (OpenRouter alignment)', () => {
    test('allows Google sources and all 4 OpenRouter signature families (Gemini, Claude, OpenAI, xAI)', () => {
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: SOURCES.MAKERSUITE }, SOURCES)).toBe(true);
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: SOURCES.VERTEXAI }, SOURCES)).toBe(true);

        const supportedOpenRouterModels = [
            'google/gemini-2.5-pro',
            'anthropic/claude-sonnet-4',
            'anthropic/claude-opus-4.6',
            'openai/gpt-5',
            'openai/o3-mini',
            'x-ai/grok-4',
        ];
        for (const model of supportedOpenRouterModels) {
            expect(isOpenRouterReasoningSignatureModel(model)).toBe(true);
            expect(isReasoningSignatureSupportedForSettings({
                chat_completion_source: SOURCES.OPENROUTER,
                openrouter_model: model,
            }, SOURCES)).toBe(true);
        }

        expect(getOpenRouterReasoningSignatureFormat('anthropic/claude-sonnet-4')).toBe('anthropic-claude-v1');
        expect(getOpenRouterReasoningSignatureFormat('openai/o4-mini')).toBe('openai-responses-v1');
        expect(getOpenRouterReasoningSignatureFormat('x-ai/grok-4')).toBe('xai-responses-v1');
        expect(getOpenRouterReasoningSignatureFormat('gemini-2.5-pro')).toBe('google-gemini-v1');
        expect(getOpenRouterReasoningSignatureFormat('claude-sonnet-4')).toBe('anthropic-claude-v1');
        expect(getOpenRouterReasoningSignatureFormat('custom/claude-opus-4')).toBe('anthropic-claude-v1');
        expect(getOpenRouterReasoningSignatureFormat('gpt-5')).toBe('openai-responses-v1');
        expect(getOpenRouterReasoningSignatureFormat('o3-mini')).toBe('openai-responses-v1');
        expect(getOpenRouterReasoningSignatureFormat('grok-4')).toBe('xai-responses-v1');
        expect(getOpenRouterReasoningSignatureFormat('deepseek/deepseek-r1')).toBe('unknown');

        expect(isReasoningSignatureSupportedForSettings({
            chat_completion_source: SOURCES.OPENROUTER,
            openrouter_model: 'deepseek/deepseek-r1',
        }, SOURCES)).toBe(false);
        expect(isReasoningSignatureSupportedForSettings({
            chat_completion_source: SOURCES.OPENAI,
        }, SOURCES)).toBe(false);
        expect(isReasoningSignatureSupportedForSettings({
            chat_completion_source: SOURCES.OPENAI,
            base_url: 'https://proxy.example/v1',
        }, SOURCES)).toBe(false);
        expect(isReasoningSignatureSupportedForSettings({
            chat_completion_source: 'custom',
            custom_url: 'https://proxy.example/v1',
        }, { ...SOURCES, CUSTOM: 'custom' })).toBe(false);
    });
});
