// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchAimlapi } from '../../../src/luker-dispatch/providers/chat-completions/aimlapi.js';

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors the AI21 test harness (tests/luker-dispatch/providers/ai21.test.js).
 * onFetch: async (url, init) => Response.
 */
function fakeCtx({ body = {}, onFetch, secret = 'aimlapi-fake-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];
    return {
        body: {
            model: 'gpt-4o',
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
            id: 'aimlapi-1',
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

describe('dispatchAimlapi', () => {
    test('non-streaming: emits single chunk containing upstream JSON body then end', async () => {
        const ctx = fakeCtx();
        await dispatchAimlapi(ctx);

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
        expect(String(url)).toContain('api.aimlapi.com/v1/chat/completions');
        expect(init.method).toBe('POST');
        expect(init.headers['Authorization']).toBe('Bearer aimlapi-fake-key');
        expect(init.headers['HTTP-Referer']).toBe('https://sillytavern.app');
        expect(init.headers['X-Title']).toBe('Luker');
        expect(init.signal).toBe(ctx.signal);
    });

    test('missing API key: emits error, no fetch', async () => {
        const ctx = fakeCtx({ secret: '' });
        await dispatchAimlapi(ctx);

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

        await dispatchAimlapi(ctx);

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
        await dispatchAimlapi(ctx);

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

        const dispatchPromise = dispatchAimlapi(ctx);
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
            await dispatchAimlapi(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('none');
        });

        test('high maps to high', async () => {
            const ctx = fakeCtx({ body: { reasoning_effort: 'high' } });
            await dispatchAimlapi(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('high');
        });

        test('auto omits reasoning_effort', async () => {
            const ctx = fakeCtx({ body: { reasoning_effort: 'auto' } });
            await dispatchAimlapi(ctx);
            expect(wireBody(ctx).reasoning_effort).toBeUndefined();
        });

        test('strips unsupported model-intrinsic params across xAI Grok, Claude noSampling, and OpenAI GPT-6', async () => {
            const grokCtx = fakeCtx({
                body: { model: 'x-ai/grok-4.7', presence_penalty: 0, frequency_penalty: 0, stop: ['END'], logprobs: 3 },
            });
            await dispatchAimlapi(grokCtx);
            const grokSent = wireBody(grokCtx);
            expect('presence_penalty' in grokSent).toBe(false);
            expect('frequency_penalty' in grokSent).toBe(false);
            expect('stop' in grokSent).toBe(false);
            expect('logprobs' in grokSent).toBe(false);

            const gpt6Ctx = fakeCtx({
                body: { model: 'openai/gpt-6-astra', temperature: 0.7, top_p: 0.9, presence_penalty: 0, stop: ['END'], logprobs: 3 },
            });
            await dispatchAimlapi(gpt6Ctx);
            const gpt6Sent = wireBody(gpt6Ctx);
            expect('temperature' in gpt6Sent).toBe(false);
            expect('top_p' in gpt6Sent).toBe(false);
            expect('presence_penalty' in gpt6Sent).toBe(false);
            expect('stop' in gpt6Sent).toBe(false);
            expect('logprobs' in gpt6Sent).toBe(false);
        });

        test('maps assistant reasoning to reasoning_content on outbound wire messages', async () => {
            const ctx = fakeCtx({
                body: {
                    model: 'deepseek/deepseek-r1',
                    messages: [
                        { role: 'user', content: 'hi' },
                        {
                            role: 'assistant',
                            content: '',
                            reasoning: 'aiml tool thought',
                            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'f', arguments: '{}' } }],
                        },
                        { role: 'tool', tool_call_id: 'tc1', content: 'ok' },
                    ],
                },
            });
            await dispatchAimlapi(ctx);
            const sent = wireBody(ctx);
            expect(sent.messages[1].reasoning_content).toBe('aiml tool thought');
            expect(sent.messages[1].reasoning).toBeUndefined();
        });
    });
});
