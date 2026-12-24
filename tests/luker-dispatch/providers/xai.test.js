// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchXai } from '../../../src/luker-dispatch/providers/chat-completions/xai.js';

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors the AI21 test harness (tests/luker-dispatch/providers/ai21.test.js).
 * onFetch: async (url, init) => Response.
 */
function fakeCtx({ body = {}, onFetch, secret = 'xai-fake-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];
    return {
        body: {
            model: 'grok-2-latest',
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
            id: 'xai-1',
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

describe('dispatchXai', () => {
    test('non-streaming: emits single chunk containing upstream JSON body then end', async () => {
        const ctx = fakeCtx();
        await dispatchXai(ctx);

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
        expect(String(url)).toContain('api.x.ai/v1/chat/completions');
        expect(init.method).toBe('POST');
        expect(init.headers['Authorization']).toBe('Bearer xai-fake-key');
        expect(init.signal).toBe(ctx.signal);
    });

    test('missing API key with no reverse_proxy/base_url: emits error, no fetch', async () => {
        const ctx = fakeCtx({ secret: '' });
        await dispatchXai(ctx);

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
        await dispatchXai(ctx);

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
        await dispatchXai(ctx);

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
        await dispatchXai(ctx);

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

        await dispatchXai(ctx);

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
        await dispatchXai(ctx);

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

        const dispatchPromise = dispatchXai(ctx);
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

        test('off and auto omit reasoning_effort', async () => {
            for (const effort of ['off', 'auto']) {
                const ctx = fakeCtx({ body: { model: 'grok-3-mini', reasoning_effort: effort } });
                await dispatchXai(ctx);
                expect(wireBody(ctx).reasoning_effort).toBeUndefined();
            }
        });

        test('omits reasoning_effort on models that reject it (grok-2, grok-3, grok-4)', async () => {
            for (const model of ['grok-2-latest', 'grok-3', 'grok-4', 'grok-4-fast']) {
                const ctx = fakeCtx({ body: { model, reasoning_effort: 'high' } });
                await dispatchXai(ctx);
                expect(wireBody(ctx).reasoning_effort).toBeUndefined();
            }
        });

        test('low maps to low on supported reasoning models', async () => {
            const ctx = fakeCtx({ body: { model: 'grok-3-mini', reasoning_effort: 'low' } });
            await dispatchXai(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('low');
        });

        test('high and xhigh pass through on supported reasoning models', async () => {
            for (const effort of ['high', 'xhigh']) {
                const ctx = fakeCtx({ body: { model: 'grok-4.5', reasoning_effort: effort } });
                await dispatchXai(ctx);
                expect(wireBody(ctx).reasoning_effort).toBe(effort);
            }
        });

        test('medium passes through on supported reasoning models', async () => {
            const ctx = fakeCtx({ body: { model: 'grok-4.5', reasoning_effort: 'medium' } });
            await dispatchXai(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('medium');
        });

        test('minimal falls back to low on supported reasoning models', async () => {
            const ctx = fakeCtx({ body: { model: 'grok-3-mini', reasoning_effort: 'minimal' } });
            await dispatchXai(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('low');
        });

        test('max falls back to xhigh on supported reasoning models', async () => {
            const ctx = fakeCtx({ body: { model: 'grok-4.5', reasoning_effort: 'max' } });
            await dispatchXai(ctx);
            expect(wireBody(ctx).reasoning_effort).toBe('xhigh');
        });

        test('grok-4.6 and grok-4.7 forward reasoning_effort including xhigh', async () => {
            for (const model of ['grok-4.6', 'grok-4.7']) {
                const ctx = fakeCtx({ body: { model, reasoning_effort: 'xhigh' } });
                await dispatchXai(ctx);
                expect(wireBody(ctx).reasoning_effort).toBe('xhigh');
            }
        });

        test('grok-3-mini clamps medium/xhigh/max to high so xAI does not reject unsupported effort tiers', async () => {
            for (const effort of ['medium', 'high', 'xhigh', 'max']) {
                const ctx = fakeCtx({ body: { model: 'grok-3-mini', reasoning_effort: effort } });
                await dispatchXai(ctx);
                expect(wireBody(ctx).reasoning_effort).toBe('high');
            }
        });
    });

    describe('per-model unsupported parameter stripping', () => {
        function wireBody(ctx) {
            return JSON.parse(ctx.fetch.mock.calls[0][1].body);
        }

        test('strips presence_penalty, frequency_penalty, and stop on grok-3, grok-4, grok-code, and grok-4.7', async () => {
            for (const model of ['grok-3', 'grok-4', 'grok-4-1-fast-reasoning', 'grok-4.6', 'grok-4.7', 'grok-code-fast-1', 'x-ai/Grok-4']) {
                const ctx = fakeCtx({
                    body: {
                        model,
                        presence_penalty: 0,
                        frequency_penalty: 0,
                        stop: ['END'],
                        logprobs: 5,
                    },
                });
                await dispatchXai(ctx);
                const sent = wireBody(ctx);
                expect('presence_penalty' in sent).toBe(false);
                expect('frequency_penalty' in sent).toBe(false);
                expect('stop' in sent).toBe(false);
            }
        });

        test('preserves stop on grok-4 non-reasoning variants while still dropping penalties', async () => {
            for (const model of ['grok-4-fast-non-reasoning', 'grok-4-1-fast-non-reasoning', 'grok-4.20-non-reasoning']) {
                const ctx = fakeCtx({
                    body: {
                        model,
                        presence_penalty: 0,
                        frequency_penalty: 0.2,
                        stop: ['END'],
                    },
                });
                await dispatchXai(ctx);
                const sent = wireBody(ctx);
                expect('presence_penalty' in sent).toBe(false);
                expect('frequency_penalty' in sent).toBe(false);
                expect(sent.stop).toEqual(['END']);
            }
        });

        test('drops logprobs on grok-4.20+ while preserving penalties and stop on legacy grok-2', async () => {
            const g47 = fakeCtx({ body: { model: 'grok-4.7', logprobs: 5 } });
            await dispatchXai(g47);
            const g47Sent = wireBody(g47);
            expect('logprobs' in g47Sent).toBe(false);
            expect('top_logprobs' in g47Sent).toBe(false);

            const g2 = fakeCtx({
                body: {
                    model: 'grok-2-latest',
                    presence_penalty: 0.3,
                    frequency_penalty: 0.4,
                    stop: ['STOP'],
                    logprobs: 3,
                },
            });
            await dispatchXai(g2);
            const g2Sent = wireBody(g2);
            expect(g2Sent.presence_penalty).toBe(0.3);
            expect(g2Sent.frequency_penalty).toBe(0.4);
            expect(g2Sent.stop).toEqual(['STOP']);
            expect(g2Sent.logprobs).toBe(true);
            expect(g2Sent.top_logprobs).toBe(3);
        });

        test('isCustomEndpoint (base_url / reverse_proxy) serializes messages once and preserves tool_calls[].extra_content, reasoning_content, reasoning_details, cache_control, and extension fields', async () => {
            const ctx = fakeCtx({
                secret: 'proxy-saved-key',
                body: {
                    model: 'grok-4.5',
                    base_url: 'https://xai-proxy.example/v1',
                    messages: [
                        { role: 'user', content: 'search', cache_control: { type: 'ephemeral' } },
                        {
                            role: 'assistant',
                            name: 'Grok',
                            content: 'looking up',
                            reasoning: 'xai proxy thought',
                            reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd-x', data: 'enc-x' }],
                            x_custom: 'keep-xai-ext',
                            signature: 'strip-sig',
                            native_parts: [{ text: 'strip-native' }],
                            tool_calls: [{
                                id: 'call_x1',
                                index: 0,
                                type: 'function',
                                function: { name: 'lookup', arguments: '{}' },
                                signature: 'strip-tc-sig',
                                extra_content: { google: { thought_signature: 'keep-g-sig' } },
                                x_tc_ext: 'keep-tc-ext',
                            }],
                        },
                        { role: 'tool', tool_call_id: 'call_x1', content: 'done' },
                    ],
                },
            });
            await dispatchXai(ctx);

            const sent = wireBody(ctx);
            expect(sent.messages[0].cache_control).toEqual({ type: 'ephemeral' });
            const assistant = sent.messages[1];
            expect(assistant.reasoning).toBeUndefined();
            expect(assistant.reasoning_content).toBe('xai proxy thought');
            expect(assistant.reasoning_details).toEqual([{ type: 'reasoning.encrypted', id: 'rd-x', data: 'enc-x' }]);
            expect(assistant.x_custom).toBe('keep-xai-ext');
            expect(assistant.signature).toBeUndefined();
            expect(assistant.native_parts).toBeUndefined();
            expect(assistant.tool_calls[0]).toEqual({
                id: 'call_x1',
                index: 0,
                type: 'function',
                function: { name: 'lookup', arguments: '{}' },
                extra_content: { google: { thought_signature: 'keep-g-sig' } },
                x_tc_ext: 'keep-tc-ext',
            });
        });
    });
});
