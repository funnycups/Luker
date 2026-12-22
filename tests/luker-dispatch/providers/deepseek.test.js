// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchDeepSeek } from '../../../src/luker-dispatch/providers/chat-completions/deepseek.js';

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors the AI21 test harness (tests/luker-dispatch/providers/ai21.test.js)
 * so future providers reuse the same structural conventions.
 * onFetch: async (url, init) => Response.
 */
function fakeCtx({ body = {}, onFetch, secret = 'deepseek-fake-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];
    const attachCalls = [];
    return {
        body: {
            model: 'deepseek-chat',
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
            id: 'ds-1',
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
            attach: jest.fn((...args) => {
                attachedInspections.push(args[0]);
                attachCalls.push(args);
            }),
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
        _attachCalls: attachCalls,
    };
}

describe('dispatchDeepSeek', () => {
    test('non-streaming: emits single chunk containing upstream JSON body then end', async () => {
        const ctx = fakeCtx();
        await dispatchDeepSeek(ctx);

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
        expect(String(url)).toContain('api.deepseek.com/beta');
        expect(String(url)).toContain('/chat/completions');
        expect(init.method).toBe('POST');
        expect(init.headers['Authorization']).toBe('Bearer deepseek-fake-key');
        expect(init.signal).toBe(ctx.signal);
    });

    test('missing API key without proxy: emits error, no fetch', async () => {
        const ctx = fakeCtx({ secret: '' });
        await dispatchDeepSeek(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
        expect(ctx.fetch).not.toHaveBeenCalled();
    });

    test('keyless reverse_proxy preserves /custom/v2 verbatim and never falls back to stored secret', async () => {
        const ctx = fakeCtx({
            secret: 'official-secret',
            body: {
                reverse_proxy: 'https://proxy.example/custom/v2',
                proxy_password: '',
            },
        });
        await dispatchDeepSeek(ctx);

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
        await dispatchDeepSeek(ctx);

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
        await dispatchDeepSeek(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = ctx.fetch.mock.calls[0];
        expect(String(url)).toBe('https://local-gw.example/chat/completions');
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

        await dispatchDeepSeek(ctx);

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
        await dispatchDeepSeek(ctx);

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

        const dispatchPromise = dispatchDeepSeek(ctx);
        setImmediate(() => ac.abort());
        await dispatchPromise;

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(0);
        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
    });

    test('inspector fingerprint reflects Authorization overridden by custom_include_headers', async () => {
        const ctx = fakeCtx({
            secret: 'deepseek-stored-key',
            body: {
                custom_include_headers: 'Authorization: Bearer plugin-proxy-key\n',
            },
        });
        await dispatchDeepSeek(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        expect(init.headers['Authorization']).toBe('Bearer plugin-proxy-key');

        expect(ctx._attachCalls).toHaveLength(1);
        const [, attachedKey] = ctx._attachCalls[0];
        expect(attachedKey).toBe('plugin-proxy-key');
    });

    test('reasoning_effort off disables thinking and omits the effort field', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'off' } });
        await dispatchDeepSeek(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toEqual({ type: 'disabled' });
        expect(body.reasoning_effort).toBeUndefined();
    });

    test('reasoning_effort high enables thinking and forwards the effort', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'high' } });
        await dispatchDeepSeek(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toEqual({ type: 'enabled' });
        expect(body.reasoning_effort).toBe('high');
    });

    test('reasoning_effort auto omits all reasoning params', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'auto' } });
        await dispatchDeepSeek(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toBeUndefined();
        expect(body.reasoning_effort).toBeUndefined();
    });

    test('drops logprobs and tool_choice in thinking/deepseek-reasoner mode and omits deprecated penalties', async () => {
        const reasoner = fakeCtx({
            body: {
                model: 'deepseek-reasoner',
                logprobs: 5,
                presence_penalty: 0,
                frequency_penalty: 0,
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
                tool_choice: { type: 'function', function: { name: 'lookup' } },
            },
        });
        await dispatchDeepSeek(reasoner);
        const reasonerBody = JSON.parse(reasoner.fetch.mock.calls[0][1].body);
        expect('logprobs' in reasonerBody).toBe(false);
        expect('top_logprobs' in reasonerBody).toBe(false);
        expect('tool_choice' in reasonerBody).toBe(false);
        expect('presence_penalty' in reasonerBody).toBe(false);
        expect('frequency_penalty' in reasonerBody).toBe(false);

        const chatThinking = fakeCtx({
            body: {
                model: 'deepseek-chat',
                reasoning_effort: 'high',
                logprobs: 5,
            },
        });
        await dispatchDeepSeek(chatThinking);
        const chatThinkingBody = JSON.parse(chatThinking.fetch.mock.calls[0][1].body);
        expect('logprobs' in chatThinkingBody).toBe(false);
        expect('top_logprobs' in chatThinkingBody).toBe(false);

        const chatNonThinking = fakeCtx({
            body: {
                model: 'deepseek-chat',
                reasoning_effort: 'off',
                logprobs: 5,
            },
        });
        await dispatchDeepSeek(chatNonThinking);
        const chatBody = JSON.parse(chatNonThinking.fetch.mock.calls[0][1].body);
        expect(chatBody.logprobs).toBe(true);
        expect(chatBody.top_logprobs).toBe(5);
    });

    test('strips foreign replay fields before post-processing consecutive assistant messages', async () => {
        const ctx = fakeCtx({
            body: {
                messages: [
                    { role: 'user', content: 'start' },
                    {
                        role: 'assistant',
                        content: 'first part',
                        native_content_blocks: [{ type: 'text', text: 'first part' }],
                        reasoning_blocks: [{ type: 'thinking', thinking: 't1', signature: 's1' }],
                    },
                    {
                        role: 'assistant',
                        content: 'second part',
                        native_parts: [{ text: 'second part' }],
                        responses_output_items: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'second part' }] }],
                    },
                ],
            },
        });
        await dispatchDeepSeek(ctx);

        const wireBody = JSON.parse(ctx.fetch.mock.calls[0][1].body);
        expect(wireBody.messages).toHaveLength(2);
        expect(wireBody.messages[0]).toEqual({ role: 'user', content: 'start' });
        expect(wireBody.messages[1]).toEqual({
            role: 'assistant',
            content: 'first part\n\nsecond part',
            prefix: true,
            reasoning_content: ' ',
        });
    });

    test('hoists image_url tool results before stripping non-user images, preserves assistant tool_calls and tool messages, and avoids mutating body.messages on json_schema', async () => {
        const originalMessages = [
            { role: 'user', content: 'inspect image tool' },
            {
                role: 'assistant',
                content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
                tool_calls: [{ id: 'call_img', type: 'function', function: { name: 'snap', arguments: '{}' } }],
            },
            {
                role: 'tool',
                tool_call_id: 'call_img',
                content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }],
            },
        ];
        const ctx = fakeCtx({
            body: {
                tools: [{ type: 'function', function: { name: 'snap', parameters: { type: 'object', required: [] } } }],
                json_schema: { value: { type: 'object', properties: { ok: { type: 'boolean' } } } },
                messages: originalMessages,
            },
        });

        await dispatchDeepSeek(ctx);

        expect(originalMessages).toHaveLength(3);
        const wireBody = JSON.parse(ctx.fetch.mock.calls[0][1].body);
        expect(wireBody.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
        expect(wireBody.messages[1]).toMatchObject({
            role: 'assistant',
            content: '',
            reasoning_content: ' ',
            tool_calls: [{ id: 'call_img', type: 'function', function: { name: 'snap', arguments: '{}' } }],
        });
        expect(wireBody.messages[2]).toEqual({
            role: 'tool',
            tool_call_id: 'call_img',
            content: '',
        });
        expect(wireBody.messages[3].role).toBe('user');
        expect(wireBody.messages[3].content).toEqual([
            { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
            expect.objectContaining({ type: 'text', text: expect.stringContaining('JSON schema for the response:') }),
        ]);
    });
});
