// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchCohere } from '../../../src/luker-dispatch/providers/chat-completions/cohere.js';

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors the AI21 / CLAUDE test harnesses.
 * onFetch: async (url, init) => Response.
 */
function fakeCtx({ body = {}, onFetch, secret = 'cohere-fake-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];
    return {
        body: {
            model: 'command-r-plus',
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
        // Default upstream JSON is COHERE-native (message + finish_reason at top level)
        // so the provider's normalization path can be exercised.
        fetch: onFetch || jest.fn(async () => new Response(JSON.stringify({
            id: 'cohere-1',
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'hello back' }],
            },
            finish_reason: 'complete',
            usage: {
                billed_units: { input_tokens: 5, output_tokens: 3 },
                tokens: { input_tokens: 5, output_tokens: 3 },
            },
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
            complete: jest.fn(),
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

describe('dispatchCohere', () => {
    test('non-streaming: emits single chunk with verbatim native Cohere v2 JSON then end', async () => {
        const ctx = fakeCtx();
        await dispatchCohere(ctx);

        const kinds = ctx._emitted.map(e => e.kind);
        expect(kinds).toContain('chunk');
        expect(kinds[kinds.length - 1]).toBe('end');

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const text = Buffer.from(chunks[0].data).toString('utf8');
        const parsed = JSON.parse(text);
        expect(parsed.choices).toBeUndefined();
        expect(parsed.id).toBe('cohere-1');
        expect(parsed.message.role).toBe('assistant');
        expect(parsed.message.content[0].text).toBe('hello back');
        expect(parsed.finish_reason).toBe('complete');

        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = ctx.fetch.mock.calls[0];
        expect(String(url)).toContain('api.cohere.ai/v2/chat');
        expect(init.method).toBe('POST');
        expect(init.headers['Authorization']).toBe('Bearer cohere-fake-key');
        expect(init.signal).toBe(ctx.signal);
    });

    test('non-streaming: relays verbatim Cohere body and feeds native JSON to inspector', async () => {
        const rawCohere = {
            id: 'cohere-raw-1',
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'raw answer' }],
                tool_plan: 'i will call the search tool',
            },
            finish_reason: 'complete',
            usage: {
                billed_units: { input_tokens: 42, output_tokens: 7 },
                tokens: { input_tokens: 42, output_tokens: 7 },
            },
        };
        const rawText = JSON.stringify(rawCohere);
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(rawText, {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchCohere(ctx);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        expect(Buffer.from(chunks[0].data).toString('utf8')).toBe(rawText);

        expect(ctx.inspection.complete).toHaveBeenCalledTimes(1);
        const [payloadArg, rawArg] = ctx.inspection.complete.mock.calls[0];
        expect(payloadArg).toEqual(rawCohere);
        expect(rawArg).toEqual(rawCohere);
        expect(rawArg.usage.tokens.input_tokens).toBe(42);
        expect(rawArg.usage.billed_units.output_tokens).toBe(7);
        expect(rawArg.message.tool_plan).toBe('i will call the search tool');
    });

    test('missing API key: emits error, no fetch', async () => {
        const ctx = fakeCtx({ secret: '' });
        await dispatchCohere(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
        expect(ctx.fetch).not.toHaveBeenCalled();
    });

    test('streaming: forwards upstream SSE chunks verbatim then end', async () => {
        const sseBody =
            'data: {"type":"content-delta","delta":{"message":{"content":{"text":"he"}}}}\n\n' +
            'data: {"type":"content-delta","delta":{"message":{"content":{"text":"llo"}}}}\n\n' +
            'data: {"type":"message-end"}\n\n';

        const ctx = fakeCtx({
            body: { stream: true },
            onFetch: jest.fn(async () => new Response(sseBody, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
            })),
        });

        await dispatchCohere(ctx);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks.length).toBeGreaterThan(0);
        const decoded = chunks.map(c => Buffer.from(c.data).toString('utf8')).join('');
        expect(decoded).toContain('"text":"he"');
        expect(decoded).toContain('"text":"llo"');
        expect(decoded).toContain('message-end');
        expect(ctx._emitted[ctx._emitted.length - 1].kind).toBe('end');

        // Streaming request body must carry stream:true so upstream honors SSE.
        const [, init] = ctx.fetch.mock.calls[0];
        const reqBody = JSON.parse(init.body);
        expect(reqBody.stream).toBe(true);
    });

    test('upstream non-2xx: surfaces status+body via head+chunk+end (no emit.error)', async () => {
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response('{"message":"invalid api token"}', {
                status: 401,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchCohere(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs).toHaveLength(0);

        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(401);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const decoded = new TextDecoder().decode(chunks[0].data);
        expect(decoded).toBe('{"message":"invalid api token"}');

        const ends = ctx._emitted.filter(e => e.kind === 'end');
        expect(ends).toHaveLength(1);

        expect(ctx.inspection.fail).toHaveBeenCalledTimes(1);
    });

    test('non-streaming HTTP 200 with error payload: forwards error object verbatim instead of normalizing to empty choices', async () => {
        const rawError = {
            error: { code: 502, message: 'upstream gateway timeout' },
        };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawError), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchCohere(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(new TextDecoder().decode(chunks[0].data));
        expect(parsed).toEqual(rawError);
        expect(parsed.choices).toBeUndefined();

        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.complete).toHaveBeenCalledTimes(1);
        expect(ctx.inspection.complete).toHaveBeenCalledWith(rawError, rawError);
    });

    test('non-streaming HTTP 200 with native string message error: forwards raw payload verbatim instead of normalizing to empty choices', async () => {
        const rawError = { message: 'invalid api token' };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawError), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchCohere(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(new TextDecoder().decode(chunks[0].data));
        expect(parsed).toEqual(rawError);
        expect(parsed.choices).toBeUndefined();

        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.complete).toHaveBeenCalledTimes(1);
        expect(ctx.inspection.complete).toHaveBeenCalledWith(rawError, rawError);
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

        const dispatchPromise = dispatchCohere(ctx);
        setImmediate(() => ac.abort());
        await dispatchPromise;

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(0);
        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
    });

    test('reasoning_effort off disables thinking', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'off' } });
        await dispatchCohere(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toEqual({ type: 'disabled' });
    });

    test('reasoning_effort high enables thinking', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'high' } });
        await dispatchCohere(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toEqual({ type: 'enabled' });
    });

    test('reasoning_effort auto omits thinking', async () => {
        const ctx = fakeCtx({ body: { reasoning_effort: 'auto' } });
        await dispatchCohere(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body.thinking).toBeUndefined();
    });

    test('omits zero penalties, forwards single positive penalty clamped to [0, 1], and rejects simultaneous positive penalties', async () => {
        const bothZero = fakeCtx({ body: { model: 'command-a-03-2025', frequency_penalty: 0, presence_penalty: 0 } });
        await dispatchCohere(bothZero);
        const bothZeroBody = JSON.parse(bothZero.fetch.mock.calls[0][1].body);
        expect('frequency_penalty' in bothZeroBody).toBe(false);
        expect('presence_penalty' in bothZeroBody).toBe(false);

        const freqOnly = fakeCtx({ body: { model: 'command-a-03-2025', frequency_penalty: 1.5, presence_penalty: 0 } });
        await dispatchCohere(freqOnly);
        const freqBody = JSON.parse(freqOnly.fetch.mock.calls[0][1].body);
        expect(freqBody.frequency_penalty).toBe(1);
        expect('presence_penalty' in freqBody).toBe(false);

        const bothPositive = fakeCtx({ body: { model: 'command-a-03-2025', frequency_penalty: 0.4, presence_penalty: 0.2 } });
        await dispatchCohere(bothPositive);
        expect(bothPositive.fetch).not.toHaveBeenCalled();
        expect(bothPositive._emitted.find(e => e.kind === 'head')?.data.status).toBe(400);
        const payload = JSON.parse(new TextDecoder().decode(bothPositive._emitted.find(e => e.kind === 'chunk').data));
        expect(payload.error.code).toBe('cohere_penalties_mutually_exclusive');
        expect(payload.error.non_retryable).toBe(true);
    });

    test('hoists toolResult image parts out of tool messages into a following user image_url message', async () => {
        const ctx = fakeCtx({
            body: {
                model: 'command-a-vision-07-2025',
                tools: [{ type: 'function', function: { name: 'capture', parameters: { type: 'object' } } }],
                messages: [
                    { role: 'user', content: 'take a screenshot' },
                    {
                        role: 'assistant',
                        content: 'Capturing screen.',
                        tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
                    },
                    {
                        role: 'tool',
                        tool_call_id: 'tc_1',
                        content: [
                            { type: 'text', text: 'captured ok' },
                            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                        ],
                    },
                ],
            },
        });
        await dispatchCohere(ctx);

        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
        expect(sent.messages).toEqual([
            { role: 'user', content: 'take a screenshot' },
            {
                role: 'assistant',
                content: 'Capturing screen.',
                tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
            },
            { role: 'tool', tool_call_id: 'tc_1', content: 'captured ok' },
            {
                role: 'user',
                content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
            },
        ]);
    });

    test('isCustomEndpoint preserves extension fields, reasoning_details, and tool_calls[].extra_content while stripping internal replay fields', async () => {
        const ctx = fakeCtx({
            body: {
                base_url: 'https://cohere-proxy.example/v2',
                messages: [
                    { role: 'user', content: 'hi', cache_control: { type: 'ephemeral' } },
                    {
                        role: 'assistant',
                        content: 'Calling fn.',
                        tool_plan: 'plan',
                        reasoning_content: 'cohere-cot',
                        reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd1', data: 'enc' }],
                        x_custom: 'keep-cohere',
                        signature: 'strip-sig',
                        responses_output_items: [{ type: 'message' }],
                        tool_calls: [{
                            id: 'tc_c1',
                            index: 0,
                            type: 'function',
                            function: { name: 'fn', arguments: '{}' },
                            signature: 'strip-tc-sig',
                            extra_content: { google: { thought_signature: 'g-sig' } },
                        }],
                    },
                    { role: 'tool', tool_call_id: 'tc_c1', content: 'done' },
                ],
            },
        });
        await dispatchCohere(ctx);

        const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
        expect(sent.messages[0].cache_control).toEqual({ type: 'ephemeral' });
        const assistant = sent.messages[1];
        expect(assistant.tool_plan).toBe('plan');
        expect(assistant.reasoning_content).toBe('cohere-cot');
        expect(assistant.reasoning_details).toEqual([{ type: 'reasoning.encrypted', id: 'rd1', data: 'enc' }]);
        expect(assistant.x_custom).toBe('keep-cohere');
        expect(assistant.signature).toBeUndefined();
        expect(assistant.responses_output_items).toBeUndefined();
        expect(assistant.tool_calls[0].signature).toBeUndefined();
        expect(assistant.tool_calls[0].index).toBe(0);
        expect(assistant.tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'g-sig' } });
    });
});
