// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect } from '@jest/globals';
import { shapeChatMessagePayload } from '../../public/scripts/chat-message-shape.js';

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
    native_parts: [{ text: 'hello', thoughtSignature: 'g-sig' }],
    responses_output_items: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'enc', summary: [] }],
};

describe('shapeChatMessagePayload', () => {
    test('routes only Claude native/thinking envelopes for claude', () => {
        const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'claude');
        expect(shaped.reasoning_blocks).toEqual(ALL_REPLAY_FIELDS.reasoning_blocks);
        expect(shaped.native_content_blocks).toEqual(ALL_REPLAY_FIELDS.native_content_blocks);
        expect(shaped.signature).toBeUndefined();
        expect(shaped.reasoning).toBeUndefined();
        expect(shaped.reasoning_details).toBeUndefined();
        expect(shaped.native_parts).toBeUndefined();
        expect(shaped.responses_output_items).toBeUndefined();
    });

    test('routes only signature and native_parts for makersuite and vertexai', () => {
        for (const source of ['makersuite', 'vertexai']) {
            const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), source);
            expect(shaped.signature).toBe('sig');
            expect(shaped.native_parts).toEqual(ALL_REPLAY_FIELDS.native_parts);
            expect(shaped.reasoning).toBeUndefined();
            expect(shaped.reasoning_blocks).toBeUndefined();
            expect(shaped.reasoning_details).toBeUndefined();
            expect(shaped.native_content_blocks).toBeUndefined();
            expect(shaped.responses_output_items).toBeUndefined();
        }
    });

    test('routes only responses_output_items for openai_responses', () => {
        const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'openai_responses');
        expect(shaped.responses_output_items).toEqual(ALL_REPLAY_FIELDS.responses_output_items);
        expect(shaped.signature).toBeUndefined();
        expect(shaped.reasoning).toBeUndefined();
        expect(shaped.reasoning_blocks).toBeUndefined();
        expect(shaped.reasoning_details).toBeUndefined();
        expect(shaped.native_parts).toBeUndefined();
        expect(shaped.native_content_blocks).toBeUndefined();
    });

    test('routes only signature, reasoning, and reasoning_details for openrouter', () => {
        const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), 'openrouter');
        expect(shaped.signature).toBe('sig');
        expect(shaped.reasoning).toBe('thought-text');
        expect(shaped.reasoning_details).toEqual(ALL_REPLAY_FIELDS.reasoning_details);
        expect(shaped.reasoning_blocks).toBeUndefined();
        expect(shaped.native_parts).toBeUndefined();
        expect(shaped.native_content_blocks).toBeUndefined();
        expect(shaped.responses_output_items).toBeUndefined();
    });

    test('routes only reasoning for reasoning_content channels (deepseek, moonshot, zai, minimax)', () => {
        for (const source of ['deepseek', 'moonshot', 'zai', 'minimax']) {
            const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), source);
            expect(shaped.reasoning).toBe('thought-text');
            expect(shaped.signature).toBeUndefined();
            expect(shaped.reasoning_blocks).toBeUndefined();
            expect(shaped.reasoning_details).toBeUndefined();
            expect(shaped.native_parts).toBeUndefined();
            expect(shaped.native_content_blocks).toBeUndefined();
            expect(shaped.responses_output_items).toBeUndefined();
        }
    });

    test('drops all internal replay envelopes on standard OpenAI-compatible channels without tool_calls', () => {
        for (const source of ['openai', 'azure_openai', 'groq', 'xai', 'perplexity', 'chutes', 'aimlapi', 'custom', 'siliconflow', 'fireworks', 'electronhub', 'nanogpt', 'workers_ai']) {
            const shaped = shapeChatMessagePayload(makeMessage(ALL_REPLAY_FIELDS), source);
            expect(shaped).toEqual({ role: 'assistant', content: 'hello' });
        }
    });

    test('preserves reasoning on tool-call assistant messages across custom and aggregator OpenAI-compatible channels', () => {
        const toolCalls = [{ id: 'tc1', type: 'function', function: { name: 'search', arguments: '{}' } }];
        for (const source of ['custom', 'siliconflow', 'chutes', 'fireworks', 'electronhub', 'nanogpt', 'aimlapi', 'workers_ai']) {
            const shaped = shapeChatMessagePayload(makeMessage({
                ...ALL_REPLAY_FIELDS,
                tool_calls: toolCalls,
            }), source);
            expect(shaped.reasoning).toBe('thought-text');
            expect(shaped.tool_calls).toBe(toolCalls);
            expect(shaped.signature).toBeUndefined();
            expect(shaped.reasoning_details).toBeUndefined();
            expect(shaped.reasoning_blocks).toBeUndefined();
            expect(shaped.native_parts).toBeUndefined();
            expect(shaped.native_content_blocks).toBeUndefined();
            expect(shaped.responses_output_items).toBeUndefined();
        }

        for (const strictSource of ['openai', 'azure_openai', 'groq', 'xai', 'perplexity']) {
            const shaped = shapeChatMessagePayload(makeMessage({
                ...ALL_REPLAY_FIELDS,
                tool_calls: toolCalls,
            }), strictSource);
            expect(shaped.reasoning).toBeUndefined();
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
