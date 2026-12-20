// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchMinimax } from '../../../src/luker-dispatch/providers/chat-completions/minimax.js';

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors the AI21 test harness (tests/luker-dispatch/providers/ai21.test.js)
 * so future providers reuse the same structural conventions.
 * onFetch: async (url, init) => Response.
 */
function fakeCtx({ body = {}, onFetch, secret = 'minimax-fake-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];
    return {
        body: {
            model: 'MiniMax-Text-01',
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
            id: 'minimax-1',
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

describe('dispatchMinimax', () => {
    test('non-streaming: emits single chunk containing upstream JSON body then end; uses global endpoint by default', async () => {
        const ctx = fakeCtx();
        await dispatchMinimax(ctx);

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
        expect(String(url)).toBe('https://api.minimax.io/v1/chat/completions');
        expect(init.method).toBe('POST');
        expect(init.headers['Authorization']).toBe('Bearer minimax-fake-key');
        expect(init.signal).toBe(ctx.signal);
    });

    test('missing API key: emits error, no fetch', async () => {
        const ctx = fakeCtx({ secret: '' });
        await dispatchMinimax(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
        expect(ctx.fetch).not.toHaveBeenCalled();
    });

    test('streaming: forwards upstream SSE chunks verbatim then end; cn endpoint honored', async () => {
        const sseBody =
            'data: {"choices":[{"delta":{"content":"he"}}]}\n\n' +
            'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n' +
            'data: [DONE]\n\n';

        const ctx = fakeCtx({
            body: { stream: true, minimax_endpoint: 'cn' },
            onFetch: jest.fn(async () => new Response(sseBody, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
            })),
        });

        await dispatchMinimax(ctx);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks.length).toBeGreaterThan(0);
        const decoded = chunks.map(c => Buffer.from(c.data).toString('utf8')).join('');
        expect(decoded).toContain('"content":"he"');
        expect(decoded).toContain('"content":"llo"');
        expect(decoded).toContain('[DONE]');
        expect(ctx._emitted[ctx._emitted.length - 1].kind).toBe('end');

        const [url] = ctx.fetch.mock.calls[0];
        expect(String(url)).toBe('https://api.minimaxi.com/v1/chat/completions');
    });

    test('upstream non-2xx: surfaces status+body via head+chunk+end (no emit.error)', async () => {
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response('{"error":{"message":"bad key"}}', {
                status: 401,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMinimax(ctx);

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

        const dispatchPromise = dispatchMinimax(ctx);
        setImmediate(() => ac.abort());
        await dispatchPromise;

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(0);
        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
    });

    test('reasoning_effort off disables thinking and omits the effort field', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'off' } });
        await dispatchMinimax(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toEqual({ type: 'disabled' });
        expect(body.reasoning_effort).toBeUndefined();
    });

    test('reasoning_effort high enables thinking and forwards the effort', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'high' } });
        await dispatchMinimax(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toEqual({ type: 'enabled' });
        expect(body.reasoning_effort).toBe('high');
    });

    test('reasoning_effort auto omits all reasoning params', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'auto' } });
        await dispatchMinimax(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toBeUndefined();
        expect(body.reasoning_effort).toBeUndefined();
    });

    test('applies documented 2048 max_tokens cap only to M2-her and forwards higher max_tokens for MiniMax-M3', async () => {
        const m2HerCtx = fakeCtx({ body: { model: 'M2-her', max_tokens: 8192 } });
        await dispatchMinimax(m2HerCtx);
        expect(JSON.parse(m2HerCtx.fetch.mock.calls[0][1].body).max_tokens).toBe(2048);

        const m3Ctx = fakeCtx({ body: { model: 'MiniMax-M3', max_tokens: 8192 } });
        await dispatchMinimax(m3Ctx);
        expect(JSON.parse(m3Ctx.fetch.mock.calls[0][1].body).max_tokens).toBe(8192);
    });

    test('MiniMax-M3.1-Flash omits disabled thinking on off and backend clamps temperature to (0, 1]', async () => {
        const m31Off = fakeCtx({ body: { model: 'MiniMax-M3.1-Flash', reasoning_effort: 'off', temperature: 0 } });
        await dispatchMinimax(m31Off);
        const m31Body = JSON.parse(m31Off.fetch.mock.calls[0][1].body);
        expect(m31Body.thinking).toBeUndefined();
        expect(m31Body.reasoning_effort).toBeUndefined();
        expect(m31Body.temperature).toBeGreaterThan(0);
        expect(m31Body.temperature).toBeLessThanOrEqual(1);

        const highTemp = fakeCtx({ body: { model: 'MiniMax-M3', temperature: 1.8 } });
        await dispatchMinimax(highTemp);
        expect(JSON.parse(highTemp.fetch.mock.calls[0][1].body).temperature).toBe(1);
    });

    test('strips foreign replay fields before merging consecutive same-role assistant messages', async () => {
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
        await dispatchMinimax(ctx);

        const wireBody = JSON.parse(ctx.fetch.mock.calls[0][1].body);
        expect(wireBody.messages).toHaveLength(2);
        expect(wireBody.messages[0]).toEqual({ role: 'user', content: 'start' });
        expect(wireBody.messages[1]).toEqual({ role: 'assistant', content: 'first part\n\nsecond part' });
    });

    test('maps assistant reasoning to reasoning_content and strips non-whitelisted replay fields', async () => {
        const ctx = fakeCtx({
            body: {
                model: 'MiniMax-M2.5',
                messages: [
                    { role: 'user', content: 'q1' },
                    {
                        role: 'assistant',
                        content: 'a1',
                        reasoning: 'minimax thought',
                        signature: 'sig-1',
                        reasoning_details: [{ type: 'reasoning.encrypted', data: 'enc' }],
                        reasoning_blocks: [{ type: 'thinking', thinking: 't' }],
                    },
                    { role: 'user', content: 'q2' },
                ],
            },
        });
        await dispatchMinimax(ctx);

        const wireBody = JSON.parse(ctx.fetch.mock.calls[0][1].body);
        expect(wireBody.messages[1]).toEqual({
            role: 'assistant',
            content: 'a1',
            reasoning_content: 'minimax thought',
        });
    });
});
