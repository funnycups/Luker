// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchOpenAICompatible } from '../../../src/luker-dispatch/providers/chat-completions/openai-compatible.js';
import { dispatchMinimax } from '../../../src/luker-dispatch/providers/chat-completions/minimax.js';
import { dispatchDeepSeek } from '../../../src/luker-dispatch/providers/chat-completions/deepseek.js';
import { dispatchMistralAI } from '../../../src/luker-dispatch/providers/chat-completions/mistralai.js';
import { CHAT_COMPLETION_SOURCES } from '../../../src/constants.js';

function fakeCtx({ body, onFetch }) {
    const ac = new AbortController();
    const emitted = [];
    return {
        body,
        user: { handle: 'alice', directories: {}, profile: { handle: 'alice' } },
        signal: ac.signal,
        fetch: onFetch,
        secrets: { read: jest.fn(() => 'test-key') },
        generation: {
            startJob: jest.fn(() => null),
            appendEvent: jest.fn(),
            hasActiveKeepAliveJob: jest.fn(() => false),
        },
        inspection: {
            start: jest.fn(),
            attach: jest.fn(),
            fail: jest.fn(),
        },
        emit: {
            head: (frame) => emitted.push({ kind: 'head', frame }),
            chunk: (bytes) => emitted.push({ kind: 'chunk', bytes }),
            end: () => emitted.push({ kind: 'end' }),
            error: (error) => emitted.push({ kind: 'error', error }),
        },
        _emitted: emitted,
    };
}

function okResponse() {
    return new Response(JSON.stringify({
        id: 'resp-1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('Chat-completions provider tool media wire format', () => {
    test('OpenAI-compatible moves tool result images into a user message after the tool run', async () => {
        const onFetch = jest.fn(async () => okResponse());
        const ctx = fakeCtx({
            onFetch,
            body: {
                chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
                model: 'gpt-4o',
                stream: false,
                messages: [
                    { role: 'user', content: 'take a screenshot' },
                    {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
                    },
                    {
                        role: 'tool',
                        tool_call_id: 'call_1',
                        content: [
                            { type: 'text', text: 'captured' },
                            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                        ],
                    },
                ],
            },
        });

        await dispatchOpenAICompatible(ctx);

        const wireBody = JSON.parse(onFetch.mock.calls[0][1].body);
        expect(wireBody.messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'captured' });
        expect(wireBody.messages[3]).toEqual({
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
        });
    });

    test('MiniMax hoists tool images before MERGE so a following user turn never creates consecutive user messages', async () => {
        const onFetch = jest.fn(async () => okResponse());
        const ctx = fakeCtx({
            onFetch,
            body: {
                model: 'MiniMax-Text-01',
                stream: false,
                tools: [{ type: 'function', function: { name: 'capture', parameters: { type: 'object' } } }],
                messages: [
                    { role: 'user', content: 'take a screenshot' },
                    {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
                    },
                    {
                        role: 'tool',
                        tool_call_id: 'call_1',
                        content: [
                            { type: 'text', text: 'captured' },
                            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                        ],
                    },
                    { role: 'user', content: 'now describe it' },
                ],
            },
        });

        await dispatchMinimax(ctx);

        const wireBody = JSON.parse(onFetch.mock.calls[0][1].body);
        for (let i = 1; i < wireBody.messages.length; i += 1) {
            expect(wireBody.messages[i].role === 'user' && wireBody.messages[i - 1].role === 'user').toBe(false);
        }
        const mergedUser = wireBody.messages[wireBody.messages.length - 1];
        expect(mergedUser.role).toBe('user');
        expect(mergedUser.content).toEqual([
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            { type: 'text', text: 'now describe it' },
        ]);
    });

    test('DeepSeek hoists tool images before SEMI post-processing and merges an adjacent user turn', async () => {
        const onFetch = jest.fn(async () => okResponse());
        const ctx = fakeCtx({
            onFetch,
            body: {
                model: 'deepseek-chat',
                stream: false,
                tools: [{ type: 'function', function: { name: 'capture', parameters: { type: 'object' } } }],
                messages: [
                    { role: 'user', content: 'take a screenshot' },
                    {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
                    },
                    {
                        role: 'tool',
                        tool_call_id: 'call_1',
                        content: [
                            { type: 'text', text: 'captured' },
                            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                        ],
                    },
                    { role: 'user', content: 'describe it' },
                ],
            },
        });

        await dispatchDeepSeek(ctx);

        const wireBody = JSON.parse(onFetch.mock.calls[0][1].body);
        const toolMsg = wireBody.messages.find(m => m.role === 'tool');
        expect(toolMsg).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'captured' });
        const lastMsg = wireBody.messages[wireBody.messages.length - 1];
        expect(lastMsg.role).toBe('user');
        expect(lastMsg.content).toEqual([
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            { type: 'text', text: 'describe it' },
        ]);
    });

    test('MistralAI hoists tool images after the tool turn using a synthetic assistant bridge instead of folding backward', async () => {
        const onFetch = jest.fn(async () => okResponse());
        const ctx = fakeCtx({
            onFetch,
            body: {
                model: 'mistral-large-latest',
                stream: false,
                tools: [{ type: 'function', function: { name: 'capture', parameters: { type: 'object' } } }],
                messages: [
                    { role: 'user', content: 'take a screenshot' },
                    {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
                    },
                    {
                        role: 'tool',
                        tool_call_id: 'call_1',
                        name: 'capture',
                        content: [
                            { type: 'text', text: 'captured' },
                            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                        ],
                    },
                ],
            },
        });

        await dispatchMistralAI(ctx);

        const wireBody = JSON.parse(onFetch.mock.calls[0][1].body);
        expect(wireBody.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user']);
        expect(wireBody.messages[0].content).toBe('take a screenshot');
        expect(wireBody.messages[2].content).toBe('captured');
        expect(wireBody.messages[2].name).toBeUndefined();
        expect(wireBody.messages[4].content).toEqual([
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ]);
    });
});
