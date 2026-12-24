// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchMistralAI } from '../../../src/luker-dispatch/providers/chat-completions/mistralai.js';

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors the AI21 test harness (tests/luker-dispatch/providers/ai21.test.js)
 * so future providers reuse the same structural conventions.
 * onFetch: async (url, init) => Response.
 */
function fakeCtx({ body = {}, onFetch, secret = 'mistral-fake-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];
    return {
        body: {
            model: 'mistral-large-latest',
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
            id: 'mistral-1',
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

describe('dispatchMistralAI', () => {
    test('non-streaming: emits single chunk containing upstream JSON body then end', async () => {
        const ctx = fakeCtx();
        await dispatchMistralAI(ctx);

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
        expect(String(url)).toContain('api.mistral.ai/v1/chat/completions');
        expect(init.method).toBe('POST');
        expect(init.headers['Authorization']).toBe('Bearer mistral-fake-key');
        expect(init.signal).toBe(ctx.signal);
    });

    test('missing API key (no reverse_proxy): emits error, no fetch', async () => {
        const ctx = fakeCtx({ secret: '' });
        await dispatchMistralAI(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
        expect(ctx.fetch).not.toHaveBeenCalled();
    });

    test('missing API key with reverse_proxy or custom base_url succeeds and omits empty Authorization header', async () => {
        for (const body of [
            { reverse_proxy: 'https://proxy.example.com/v1' },
            { base_url: 'https://custom-mistral.example.com/v1' },
        ]) {
            const ctx = fakeCtx({ secret: '', body });
            await dispatchMistralAI(ctx);

            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toMatch(/\/v1\/chat\/completions$/);
            expect('Authorization' in init.headers).toBe(false);
            expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
            expect(ctx._emitted.find(e => e.kind === 'head')?.data.status).toBe(200);
        }
    });

    test('keyless reverse_proxy preserves /custom/v2 verbatim and never falls back to stored secret', async () => {
        const ctx = fakeCtx({
            secret: 'official-secret',
            body: {
                reverse_proxy: 'https://proxy.example/custom/v2',
                proxy_password: '',
            },
        });
        await dispatchMistralAI(ctx);

        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = ctx.fetch.mock.calls[0];
        expect(String(url)).toBe('https://proxy.example/custom/v2/chat/completions');
        expect(ctx.secrets.read).not.toHaveBeenCalled();
        expect(JSON.stringify(init.headers)).not.toContain('official-secret');
    });

    test('base_url normalizes /v1/chat/completions, ignores stale proxy_password, and uses saved secret', async () => {
        const ctx = fakeCtx({
            secret: 'saved-key',
            body: {
                base_url: 'https://gw.example/v1/chat/completions',
                proxy_password: 'stale-pw',
            },
        });
        await dispatchMistralAI(ctx);

        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = ctx.fetch.mock.calls[0];
        expect(String(url)).toBe('https://gw.example/v1/chat/completions');
        expect(init.headers['Authorization']).toBe('Bearer saved-key');
    });

    test('keyless base_url succeeds without 400 and omits Authorization header', async () => {
        const ctx = fakeCtx({
            secret: '',
            body: {
                base_url: 'https://local-gw.example',
            },
        });
        await dispatchMistralAI(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = ctx.fetch.mock.calls[0];
        expect(String(url)).toBe('https://local-gw.example/v1/chat/completions');
        expect('Authorization' in init.headers).toBe(false);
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

        await dispatchMistralAI(ctx);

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
        await dispatchMistralAI(ctx);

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

        const dispatchPromise = dispatchMistralAI(ctx);
        setImmediate(() => ac.abort());
        await dispatchPromise;

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(0);
        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
    });

    describe('reasoning_effort mapping', () => {
        function wireBody(ctx) {
            return JSON.parse(ctx.fetch.mock.calls[0][1].body);
        }

        test('off maps to none', async () => {
            const ctx = fakeCtx({ body: { reasoning_effort: 'off' } });
            await dispatchMistralAI(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('none');
        });

        test('high maps to high', async () => {
            const ctx = fakeCtx({ body: { reasoning_effort: 'high' } });
            await dispatchMistralAI(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('high');
        });

        test('medium maps to high', async () => {
            const ctx = fakeCtx({ body: { reasoning_effort: 'medium' } });
            await dispatchMistralAI(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('high');
        });

        test('auto omits reasoning_effort', async () => {
            const ctx = fakeCtx({ body: { reasoning_effort: 'auto' } });
            await dispatchMistralAI(ctx);
            expect(wireBody(ctx).reasoning_effort).toBeUndefined();
        });

        test('keeps hoisted tool media strictly after the tool turn via an assistant bridge without tool->user ordering violation', async () => {
            const ctx = fakeCtx({
                body: {
                    tools: [{ type: 'function', function: { name: 'capture', parameters: { type: 'object' } } }],
                    messages: [
                        { role: 'user', content: 'Take screenshot now' },
                        {
                            role: 'assistant',
                            content: '',
                            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
                        },
                        {
                            role: 'tool',
                            tool_call_id: 'call_1',
                            content: [
                                { type: 'text', text: 'screenshot captured' },
                                { type: 'image', data: 'CCCC', mimeType: 'image/png' },
                            ],
                        },
                    ],
                },
            });
            await dispatchMistralAI(ctx);

            const sent = wireBody(ctx);
            expect(sent.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user']);
            expect(sent.messages[0].content).toBe('Take screenshot now');
            expect(sent.messages[2].content).toBe('screenshot captured');
            expect(typeof sent.messages[3].content).toBe('string');
            expect(sent.messages[3].content.trim().length).toBeGreaterThan(0);
            expect(sent.messages[4].content).toEqual([
                { type: 'image_url', image_url: { url: 'data:image/png;base64,CCCC' } },
            ]);
        });

        test('isCustomEndpoint forwards extension fields, cache_control, reasoning_details, and tool_calls[].extra_content while stripping internal replay fields', async () => {
            const ctx = fakeCtx({
                secret: 'proxy-key',
                body: {
                    base_url: 'https://mistral-proxy.example/v1',
                    messages: [
                        { role: 'user', content: 'hi', cache_control: { type: 'ephemeral' } },
                        {
                            role: 'assistant',
                            content: 'ok',
                            reasoning_content: 'mistral-cot',
                            reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd1', data: 'enc' }],
                            x_custom: 'keep-mistral-ext',
                            signature: 'strip-sig',
                            native_parts: [{ text: 'strip' }],
                            tool_calls: [{
                                id: 'call_m1',
                                index: 0,
                                type: 'function',
                                function: { name: 'fn', arguments: '{}' },
                                signature: 'strip-tc-sig',
                                extra_content: { google: { thought_signature: 'g-sig' } },
                            }],
                        },
                        { role: 'tool', tool_call_id: 'call_m1', content: 'res' },
                    ],
                },
            });
            await dispatchMistralAI(ctx);

            const sent = wireBody(ctx);
            expect(sent.messages[0].cache_control).toEqual({ type: 'ephemeral' });
            const assistant = sent.messages[1];
            expect(assistant.reasoning_content).toBe('mistral-cot');
            expect(assistant.reasoning_details).toEqual([{ type: 'reasoning.encrypted', id: 'rd1', data: 'enc' }]);
            expect(assistant.x_custom).toBe('keep-mistral-ext');
            expect(assistant.signature).toBeUndefined();
            expect(assistant.native_parts).toBeUndefined();
            expect(assistant.tool_calls[0].signature).toBeUndefined();
            expect(assistant.tool_calls[0].index).toBe(0);
            expect(assistant.tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'g-sig' } });
        });
    });
});
