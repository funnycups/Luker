// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect } from '@jest/globals';
import {
    reconcileHookMutatedMessages,
    shapeChatMessagePayload,
    snapshotMessagesForHookReconciliation,
} from '../../public/scripts/chat-message-shape.js';
import { extractStreamingReply } from '../../public/scripts/lib/openai-streaming-reply.js';
import { isReasoningSignatureSupportedForSettings } from '../../public/scripts/lib/tool-turn-replay.js';
import { convertClaudeMessages, convertGooglePrompt } from '../../src/prompt-converters.js';
import { buildResponsesRequestBody } from '../../src/luker-dispatch/providers/chat-completions/openai-responses.js';

function makeMessage(overrides = {}) {
    return {
        role: 'assistant',
        content: 'hello',
        ...overrides,
    };
}

const ALL_REPLAY_FIELDS = {
    signature: 'sig',
    reasoning: 'thought-text',
    reasoning_blocks: [{ type: 'thinking', thinking: 't', signature: 's' }],
    reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd', data: 'enc' }],
    native_content_blocks: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text: 'hello' }],
    native_parts: [{ thought: true, text: 't' }, { text: 'hello', thoughtSignature: 'g-sig' }],
    responses_output_items: [
        { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc', summary: [{ type: 'summary_text', text: 't' }] },
        { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
    ],
};

describe('shapeChatMessagePayload', () => {
    test('routes Claude native/thinking envelopes and reasoning for claude without extra hidden keys', () => {
        const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'claude');
        expect(shaped.reasoning).toBe('thought-text');
        expect(shaped.reasoning_blocks).toEqual(ALL_REPLAY_FIELDS.reasoning_blocks);
        expect(shaped.native_content_blocks).toEqual(ALL_REPLAY_FIELDS.native_content_blocks);
        expect(shaped.signature).toBeUndefined();
        expect(shaped.reasoning_details).toBeUndefined();
        expect(shaped.native_parts).toBeUndefined();
        expect(shaped.responses_output_items).toBeUndefined();
        expect(Object.getOwnPropertyNames(shaped).sort()).toEqual([
            'content', 'native_content_blocks', 'reasoning', 'reasoning_blocks', 'role',
        ]);
        expect(Object.getOwnPropertySymbols(shaped)).toEqual([]);
    });

    test('routes signature, reasoning, and native_parts for makersuite and vertexai', () => {
        for (const source of ['makersuite', 'vertexai']) {
            const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), source);
            expect(shaped.signature).toBe('sig');
            expect(shaped.reasoning).toBe('thought-text');
            expect(shaped.native_parts).toEqual(ALL_REPLAY_FIELDS.native_parts);
            expect(shaped.reasoning_blocks).toBeUndefined();
            expect(shaped.reasoning_details).toBeUndefined();
            expect(shaped.native_content_blocks).toBeUndefined();
            expect(shaped.responses_output_items).toBeUndefined();
        }
    });

    test('routes reasoning and responses_output_items for openai_responses', () => {
        const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'openai_responses');
        expect(shaped.reasoning).toBe('thought-text');
        expect(shaped.responses_output_items).toEqual(ALL_REPLAY_FIELDS.responses_output_items);
        expect(shaped.signature).toBeUndefined();
        expect(shaped.reasoning_blocks).toBeUndefined();
        expect(shaped.reasoning_details).toBeUndefined();
        expect(shaped.native_parts).toBeUndefined();
        expect(shaped.native_content_blocks).toBeUndefined();
    });

    test('routes signature, reasoning, and reasoning_details for openrouter', () => {
        const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'openrouter');
        expect(shaped.signature).toBe('sig');
        expect(shaped.reasoning).toBe('thought-text');
        expect(shaped.reasoning_details).toEqual(ALL_REPLAY_FIELDS.reasoning_details);
        expect(shaped.reasoning_blocks).toBeUndefined();
        expect(shaped.native_parts).toBeUndefined();
        expect(shaped.native_content_blocks).toBeUndefined();
        expect(shaped.responses_output_items).toBeUndefined();
    });

    test('preserves reasoning while omitting top-level signature across non-OpenRouter openai-chat channels', () => {
        const toolCalls = [{
            id: 'tc_extra',
            type: 'function',
            function: { name: 'lookup', arguments: '{}' },
            extra_content: { google: { thought_signature: 'proxy-ts' } },
        }];
        for (const source of [
            'openai', 'azure_openai', 'deepseek', 'moonshot', 'zai', 'minimax',
            'groq', 'xai', 'perplexity', 'chutes', 'aimlapi', 'custom',
            'siliconflow', 'fireworks', 'electronhub', 'nanogpt', 'workers_ai', 'pollinations',
        ]) {
            const shaped = shapeChatMessagePayload(makeMessage({
                ...ALL_REPLAY_FIELDS,
                tool_calls: toolCalls,
            }), source);
            expect(shaped.reasoning).toBe('thought-text');
            expect(shaped.signature).toBeUndefined();
            expect(shaped.tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'proxy-ts' } });
            expect(shaped.reasoning_blocks).toBeUndefined();
            expect(shaped.reasoning_details).toBeUndefined();
            expect(shaped.native_parts).toBeUndefined();
            expect(shaped.native_content_blocks).toBeUndefined();
            expect(shaped.responses_output_items).toBeUndefined();
        }
    });

    test('omits name, tool_calls, and tool_call_id when absent and includes them when present', () => {
        const plain = shapeChatMessagePayload(makeMessage(), 'openai');
        expect('name' in plain).toBe(false);
        expect('tool_calls' in plain).toBe(false);
        expect('tool_call_id' in plain).toBe(false);

        const toolCalls = [{ id: 'tc1', function: { name: 'search', arguments: '{}' } }];
        const withTools = shapeChatMessagePayload(makeMessage({ name: 'Narrator', tool_calls: toolCalls }), 'openai');
        expect(withTools.name).toBe('Narrator');
        expect(withTools.tool_calls).toBe(toolCalls);

        const toolResult = shapeChatMessagePayload(makeMessage({ role: 'tool', content: 'result', identifier: 'tc_abc' }), 'openai');
        expect(toolResult.tool_call_id).toBe('tc_abc');
    });

    test('omits empty reasoning sidecars entirely', () => {
        const shaped = shapeChatMessagePayload(makeMessage({
            signature: null,
            reasoning: '',
            reasoning_blocks: [],
            reasoning_details: [],
        }), 'openrouter');
        expect('signature' in shaped).toBe(false);
        expect('reasoning' in shaped).toBe(false);
        expect('reasoning_blocks' in shaped).toBe(false);
        expect('reasoning_details' in shaped).toBe(false);
    });
});

describe('reconcileHookMutatedMessages', () => {
    test('leaves untouched assistant messages intact across Claude, OpenRouter, Gemini, and Responses', () => {
        const claudeMsg = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'claude');
        const orMsg = shapeChatMessagePayload(makeMessage({
            ...ALL_REPLAY_FIELDS,
            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'f', arguments: '{}' }, signature: 'tc-sig', extra_content: { google: { thought_signature: 'ts' } } }],
        }), 'openrouter');
        const geminiMsg = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'makersuite');
        const responsesMsg = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'openai_responses');

        reconcileHookMutatedMessages([claudeMsg, orMsg, geminiMsg, responsesMsg]);

        expect(claudeMsg.reasoning_blocks).toEqual(ALL_REPLAY_FIELDS.reasoning_blocks);
        expect(claudeMsg.native_content_blocks).toEqual(ALL_REPLAY_FIELDS.native_content_blocks);
        expect(orMsg.reasoning_details).toEqual(ALL_REPLAY_FIELDS.reasoning_details);
        expect(orMsg.signature).toBe('sig');
        expect(orMsg.tool_calls[0].signature).toBe('tc-sig');
        expect(orMsg.tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'ts' } });
        expect(geminiMsg.native_parts).toEqual(ALL_REPLAY_FIELDS.native_parts);
        expect(geminiMsg.signature).toBe('sig');
        expect(responsesMsg.responses_output_items).toEqual(ALL_REPLAY_FIELDS.responses_output_items);
    });

    test('strips all bound reasoning signatures and native envelopes when a hook deletes or empties msg.reasoning', () => {
        const claudeMsg = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'claude');
        const orMsg = shapeChatMessagePayload(makeMessage({
            ...ALL_REPLAY_FIELDS,
            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'f', arguments: '{}' }, signature: 'tc-sig', extra_content: { google: { thought_signature: 'ts' } } }],
        }), 'openrouter');
        const geminiMsg = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'makersuite');
        const responsesMsg = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'openai_responses');

        // Simulate frontend hooks deleting or emptying reasoning
        delete claudeMsg.reasoning;
        delete orMsg.reasoning;
        geminiMsg.reasoning = '';
        responsesMsg.reasoning = 'rewritten thought';

        reconcileHookMutatedMessages([claudeMsg, orMsg, geminiMsg, responsesMsg]);

        expect(claudeMsg.reasoning_blocks).toBeUndefined();
        expect(claudeMsg.native_content_blocks).toBeUndefined();
        expect(orMsg.reasoning_details).toBeUndefined();
        expect(orMsg.signature).toBeUndefined();
        expect(orMsg.tool_calls[0].signature).toBeUndefined();
        expect(orMsg.tool_calls[0].extra_content).toBeUndefined();
        expect(geminiMsg.native_parts).toBeUndefined();
        expect(geminiMsg.signature).toBeUndefined();
        expect(responsesMsg.responses_output_items).toBeUndefined();
    });

    test('strips stale envelopes when a hook edits content or replaces the message object', () => {
        const editedClaude = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'claude');
        editedClaude.content = 'edited reply';

        const replacedGemini = {
            ...shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'makersuite'),
            content: 'replaced object',
        };

        reconcileHookMutatedMessages([editedClaude, replacedGemini]);

        expect(editedClaude.native_content_blocks).toBeUndefined();
        expect(editedClaude.reasoning_blocks).toBeUndefined();
        expect(replacedGemini.native_parts).toBeUndefined();
    });

    test('strips all bound reasoning envelopes when a hook destructures away reasoning into a replacement object', () => {
        const claudeOriginal = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'claude');
        const orOriginal = shapeChatMessagePayload(makeMessage({
            ...ALL_REPLAY_FIELDS,
            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'f', arguments: '{}' }, signature: 'tc-sig', extra_content: { google: { thought_signature: 'ts' } } }],
        }), 'openrouter');
        const geminiOriginal = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'makersuite');

        const messages = [claudeOriginal, orOriginal, geminiOriginal];
        snapshotMessagesForHookReconciliation(messages);

        // Hooks destructure away `reasoning` and swap replacement objects into the array
        const { reasoning: r1, ...claudeRest } = messages[0];
        const { reasoning: r2, ...orRest } = messages[1];
        const { reasoning: r3, ...geminiRest } = messages[2];
        expect([r1, r2, r3]).toEqual(['thought-text', 'thought-text', 'thought-text']);
        messages[0] = claudeRest;
        messages[1] = orRest;
        messages[2] = geminiRest;

        // A second snapshot call on the same array reference must be a no-op
        snapshotMessagesForHookReconciliation(messages);
        reconcileHookMutatedMessages(messages);

        expect(messages[0].reasoning_blocks).toBeUndefined();
        expect(messages[0].native_content_blocks).toBeUndefined();
        expect(messages[1].reasoning_details).toBeUndefined();
        expect(messages[1].signature).toBeUndefined();
        expect(messages[1].tool_calls[0].signature).toBeUndefined();
        expect(messages[1].tool_calls[0].extra_content).toBeUndefined();
        expect(messages[2].native_parts).toBeUndefined();
        expect(messages[2].signature).toBeUndefined();
    });

    test('snapshotMessagesForHookReconciliation preserves untouched non-shaped messages passed directly to hooks', () => {
        const customTurn = {
            role: 'assistant',
            content: 'hello',
            native_parts: ALL_REPLAY_FIELDS.native_parts,
            native_content_blocks: ALL_REPLAY_FIELDS.native_content_blocks,
            responses_output_items: ALL_REPLAY_FIELDS.responses_output_items,
        };
        const messages = [customTurn];
        snapshotMessagesForHookReconciliation(messages);
        reconcileHookMutatedMessages(messages);

        expect(customTurn.native_parts).toEqual(ALL_REPLAY_FIELDS.native_parts);
        expect(customTurn.native_content_blocks).toEqual(ALL_REPLAY_FIELDS.native_content_blocks);
        expect(customTurn.responses_output_items).toEqual(ALL_REPLAY_FIELDS.responses_output_items);
    });

    test('backend native replay guards reject verbatim replay and reasoning_blocks fallback when message explicitly sets reasoning to empty string', () => {
        const claudeResult = convertClaudeMessages([
            { role: 'user', content: 'hi' },
            {
                role: 'assistant',
                content: 'hello',
                reasoning: '',
                reasoning_blocks: ALL_REPLAY_FIELDS.reasoning_blocks,
                native_content_blocks: ALL_REPLAY_FIELDS.native_content_blocks,
            },
        ], '', false, false, false, { userName: 'User', charName: 'Char' });
        const claudeAssistant = claudeResult.messages.find(m => m.role === 'assistant');
        expect(claudeAssistant.content.some(b => b.type === 'thinking')).toBe(false);

        const claudeFallbackOnly = convertClaudeMessages([
            { role: 'user', content: 'hi' },
            {
                role: 'assistant',
                content: 'hello',
                reasoning: '',
                reasoning_blocks: ALL_REPLAY_FIELDS.reasoning_blocks,
            },
        ], '', false, false, false, { userName: 'User', charName: 'Char' });
        const claudeFallbackAssistant = claudeFallbackOnly.messages.find(m => m.role === 'assistant');
        expect(Array.isArray(claudeFallbackAssistant.content)
            ? claudeFallbackAssistant.content.some(b => b.type === 'thinking')
            : false).toBe(false);

        const googleResult = convertGooglePrompt([
            { role: 'user', content: 'hi' },
            {
                role: 'assistant',
                content: 'hello',
                reasoning: '',
                native_parts: ALL_REPLAY_FIELDS.native_parts,
            },
        ], 'gemini-2.5-pro', false, false, { userName: 'User', charName: 'Char' });
        const googleModel = googleResult.contents.find(m => m.role === 'model');
        expect(googleModel.parts.some(p => p.thought)).toBe(false);

        const responsesReq = buildResponsesRequestBody({
            model: 'gpt-5.5',
            messages: [
                { role: 'user', content: 'hi' },
                {
                    role: 'assistant',
                    content: 'hello',
                    reasoning: '',
                    responses_output_items: ALL_REPLAY_FIELDS.responses_output_items,
                },
            ],
        });
        expect(responsesReq.input.some(i => i.type === 'reasoning')).toBe(false);
    });
});

describe('cross-source streaming reasoning and signature support', () => {
    test('extractStreamingReply reads delta.reasoning_content across all openai-chat sources', () => {
        for (const source of ['openai', 'azure_openai', 'groq', 'perplexity']) {
            const state = {};
            const reply = extractStreamingReply(
                { choices: [{ delta: { reasoning_content: 'step 1', content: 'ans' } }] },
                state,
                { chatCompletionSource: source, showThoughts: true },
            );
            expect(state.reasoning).toBe('step 1');
            expect(reply).toBe('ans');
        }
    });

    test('isReasoningSignatureSupportedForSettings enables signatures only for Google and signature-capable OpenRouter models', () => {
        const sources = { VERTEXAI: 'vertexai', MAKERSUITE: 'makersuite', OPENROUTER: 'openrouter', CUSTOM: 'custom', OPENAI: 'openai' };
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: 'makersuite' }, sources)).toBe(true);
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: 'vertexai' }, sources)).toBe(true);
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: 'openrouter', openrouter_model: 'anthropic/claude-sonnet-4' }, sources)).toBe(true);
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: 'openrouter', openrouter_model: 'deepseek/deepseek-r1' }, sources)).toBe(false);
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: 'custom' }, sources)).toBe(false);
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: 'openai', base_url: 'https://proxy.example/v1' }, sources)).toBe(false);
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: 'openai', reverse_proxy: 'https://proxy.example/v1' }, sources)).toBe(false);
        expect(isReasoningSignatureSupportedForSettings({ chat_completion_source: 'openai' }, sources)).toBe(false);
    });
});
