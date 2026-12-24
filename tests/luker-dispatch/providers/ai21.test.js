// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchAI21 } from '../../../src/luker-dispatch/providers/chat-completions/ai21.js';

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors the CLAUDE test harness (tests/luker-dispatch/providers/claude.test.js)
 * so future providers reuse the same structural conventions.
 * onFetch: async (url, init) => Response.
 */
function fakeCtx({ body = {}, onFetch, secret = 'ai21-fake-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];
    return {
        body: {
            model: 'jamba-1.5-large',
            messages: [{ role: 'user', content: 'hi' }],
            stream: false,
            max_tokens: 128,
            temperature: 0.7,
            top_p: 1,
            ...body,
        },
        user: {
            handle: 'alice',
            directories: {},
            profile: { handle: 'alice' },
        },
        signal: signal || ac.signal,
        fetch: onFetch || jest.fn(async () => new Response(JSON.stringify({
            id: 'ai21-1',
            choices: [
                {
                    index: 0,
                    message: { role: 'assistant', content: 'hello back' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })),
        secrets: {
            read: jest.fn(() => secret),
        },
        generation: {
            startJob: jest.fn(() => null),
            appendEvent: jest.fn(),
            hasActiveKeepAliveJob: jest.fn(() => false),
        },
        inspection: {
            start: jest.fn(),
            attach: jest.fn((url) => attachedInspections.push(url)),
            fail: jest.fn(),
        },
        emit: {
            head: (h) => emitted.push({ kind: 'head', data: h }),
            chunk: (b) => emitted.push({ kind: 'chunk', data: b }),
            end: () => emitted.push({ kind: 'end' }),
            error: (e) => emitted.push({ kind: 'error', error: e }),
        },
        _emitted: emitted,
        _abortController: ac,
        _attachedInspections: attachedInspections,
    };
}

describe('dispatchAI21', () => {
    test('non-streaming: emits single chunk containing upstream JSON body then end', async () => {
        const ctx = fakeCtx();
        await dispatchAI21(ctx);

        const kinds = ctx._emitted.map(e => e.kind);
        expect(kinds).toContain('chunk');
        expect(kinds[kinds.length - 1]).toBe('end');

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const text = Buffer.from(chunks[0].data).toString('utf8');
        const parsed = JSON.parse(text);
        expect(parsed.choices[0].message.content).toBe('hello back');

        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = ctx.fetch.mock.calls[0];
        expect(String(url)).toContain('api.ai21.com/studio/v1/chat/completions');
        expect(init.method).toBe('POST');
        expect(init.headers['Authorization']).toBe('Bearer ai21-fake-key');
        expect(init.signal).toBe(ctx.signal);
    });

    test('missing API key: emits error, no fetch', async () => {
        const ctx = fakeCtx({ secret: '' });
        await dispatchAI21(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
        expect(ctx.fetch).not.toHaveBeenCalled();
    });

    test('streaming: forwards upstream SSE chunks verbatim then end', async () => {
        const sseBody =
            'data: {"choices":[{"delta":{"content":"he"}}]}\n\n' +
            'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n' +
            'data: [DONE]\n\n';

        const ctx = fakeCtx({
            body: { stream: true },
            onFetch: jest.fn(async () => new Response(sseBody, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
            })),
        });

        await dispatchAI21(ctx);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks.length).toBeGreaterThan(0);
        const decoded = chunks.map(c => Buffer.from(c.data).toString('utf8')).join('');
        expect(decoded).toContain('"content":"he"');
        expect(decoded).toContain('"content":"llo"');
        expect(decoded).toContain('[DONE]');
        expect(ctx._emitted[ctx._emitted.length - 1].kind).toBe('end');
    });

    test('upstream non-2xx: surfaces status+body via head+chunk+end (no emit.error)', async () => {
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response('{"error":{"message":"bad key"}}', {
                status: 401,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchAI21(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs).toHaveLength(0);

        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(401);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const decoded = new TextDecoder().decode(chunks[0].data);
        expect(decoded).toBe('{"error":{"message":"bad key"}}');

        const ends = ctx._emitted.filter(e => e.kind === 'end');
        expect(ends).toHaveLength(1);

        expect(ctx.inspection.fail).toHaveBeenCalledTimes(1);
    });

    test('ctx.signal aborted mid-request: fetch AbortError caught, emits error, no chunk', async () => {
        const ac = new AbortController();
        const ctx = fakeCtx({
            signal: ac.signal,
            onFetch: jest.fn((url, init) => new Promise((_, reject) => {
                init.signal.addEventListener('abort', () => {
                    const err = new Error('The user aborted a request.');
                    err.name = 'AbortError';
                    reject(err);
                });
            })),
        });

        const dispatchPromise = dispatchAI21(ctx);
        setImmediate(() => ac.abort());
        await dispatchPromise;

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(0);
        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
    });

    test('forces stream:false and notifies ctx.setStreamMode(false) when tools or n > 1 are sent', async () => {
        for (const extra of [
            { tools: [{ type: 'function', function: { name: 'fn', parameters: { type: 'object' } } }] },
            { n: 2 },
        ]) {
            const setStreamMode = jest.fn();
            const ctx = fakeCtx({ body: { stream: true, ...extra } });
            ctx.setStreamMode = setStreamMode;
            await dispatchAI21(ctx);

            const sentBody = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            expect(sentBody.stream).toBe(false);
            expect(setStreamMode).toHaveBeenCalledWith(false);
            expect(ctx.inspection.attach.mock.calls[0][2].stream).toBe(false);
            const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
            expect(chunks).toHaveLength(1);
            expect(JSON.parse(Buffer.from(chunks[0].data).toString('utf8')).choices[0].message.content).toBe('hello back');
        }
    });

    test('hoists toolResult image parts out of tool messages without sending raw private image blocks', async () => {
        const originalMessages = [
            { role: 'user', content: 'capture' },
            {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
            },
            {
                role: 'tool',
                tool_call_id: 'tc_1',
                content: [
                    { type: 'text', text: 'captured ok' },
                    { type: 'image', data: 'BBBB', mimeType: 'image/jpeg' },
                ],
            },
        ];
        const ctx = fakeCtx({
            body: {
                tools: [{ type: 'function', function: { name: 'capture', parameters: { type: 'object' } } }],
                messages: originalMessages,
            },
        });
        await dispatchAI21(ctx);

        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
        const toolMsg = sent.messages.find(m => m.role === 'tool');
        expect(toolMsg).toEqual({ role: 'tool', tool_call_id: 'tc_1', content: 'captured ok' });
        expect(sent.messages[sent.messages.length - 1]).toEqual({
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } }],
        });
        expect(JSON.stringify(sent.messages)).not.toContain('"type":"image"');
    });

    test('isCustomEndpoint preserves extension fields, reasoning_details, and tool_calls[].extra_content while stripping internal replay fields', async () => {
        const ctx = fakeCtx({
            body: {
                base_url: 'https://ai21-proxy.example/v1',
                messages: [
                    { role: 'user', content: 'hi', cache_control: { type: 'ephemeral' } },
                    {
                        role: 'assistant',
                        content: 'ok',
                        reasoning_content: 'ai21-cot',
                        reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd1', data: 'enc' }],
                        x_custom: 'keep-ai21',
                        signature: 'strip-sig',
                        native_content_blocks: [{ type: 'text', text: 'strip' }],
                        tool_calls: [{
                            id: 'tc_a1',
                            index: 0,
                            type: 'function',
                            function: { name: 'fn', arguments: '{}' },
                            signature: 'strip-tc-sig',
                            extra_content: { google: { thought_signature: 'g-sig' } },
                        }],
                    },
                    { role: 'tool', tool_call_id: 'tc_a1', content: 'done' },
                ],
            },
        });
        await dispatchAI21(ctx);

        const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
        expect(sent.messages[0].cache_control).toEqual({ type: 'ephemeral' });
        const assistant = sent.messages[1];
        expect(assistant.reasoning_content).toBe('ai21-cot');
        expect(assistant.reasoning_details).toEqual([{ type: 'reasoning.encrypted', id: 'rd1', data: 'enc' }]);
        expect(assistant.x_custom).toBe('keep-ai21');
        expect(assistant.signature).toBeUndefined();
        expect(assistant.native_content_blocks).toBeUndefined();
        expect(assistant.tool_calls[0].signature).toBeUndefined();
        expect(assistant.tool_calls[0].index).toBe(0);
        expect(assistant.tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'g-sig' } });
    });
});
