// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import {
    ProtocolParseError,
    WIRE_PROTOCOLS,
    isParsedTurnEmpty,
    parseProtocolResponse,
} from '../../../public/scripts/lib/protocol-parser/index.js';
import { SECRET_KEYS, SecretManager, SecretResolutionError } from '../../../src/endpoints/secrets.js';
import { createDispatchContext } from '../../../src/luker-dispatch/context.js';

const tokenFetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ access_token: 'sa-access-token' }),
}));

jest.unstable_mockModule('../../../src/net/fetch.js', () => ({ default: tokenFetch }));

let dispatchMakerSuite;

beforeAll(async () => {
    ({ dispatchMakerSuite } = await import('../../../src/luker-dispatch/providers/chat-completions/makersuite.js'));
});

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors ai21.test.js. onFetch: async (url, init) => Response.
 *
 * `source` toggles MAKERSUITE vs VERTEXAI branch. `secret` seeds the primary
 * key (MAKERSUITE api key, VERTEXAI express key, or vertex service-account
 * JSON depending on branch); we route via `secretsReadImpl` for granular
 * per-key mocking.
 */
function fakeCtx({
    body = {},
    directories = {},
    onFetch,
    secret = 'gemini-fake-key',
    secretsReadImpl,
    signal,
    source = 'makersuite',
} = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];

    const defaultOkResponse = () => new Response(JSON.stringify({
        candidates: [{
            content: { role: 'model', parts: [{ text: 'hello back' }] },
            finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    return {
        body: {
            chat_completion_source: source,
            model: 'gemini-2.5-flash',
            messages: [
                { role: 'system', content: 'you are helpful' },
                { role: 'user', content: 'hi' },
            ],
            use_sysprompt: true,
            stream: false,
            max_tokens: 128,
            temperature: 0.7,
            top_p: 1,
            ...body,
        },
        user: {
            handle: 'alice',
            directories,
            profile: { handle: 'alice' },
        },
        signal: signal || ac.signal,
        fetch: onFetch || jest.fn(async () => defaultOkResponse()),
        secrets: {
            read: jest.fn((key) => {
                if (secretsReadImpl) return secretsReadImpl(key);
                return secret;
            }),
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
            abort: jest.fn(),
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

describe('dispatchMakerSuite', () => {
    test('MAKERSUITE non-streaming: relays verbatim native Gemini JSON then end', async () => {
        const ctx = fakeCtx();
        await dispatchMakerSuite(ctx);

        const kinds = ctx._emitted.map(e => e.kind);
        expect(kinds).toContain('chunk');
        expect(kinds[kinds.length - 1]).toBe('end');

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(Buffer.from(chunks[0].data).toString('utf8'));
        expect(parsed.choices).toBeUndefined();
        expect(Array.isArray(parsed.candidates)).toBe(true);
        expect(parsed.candidates[0].content.parts[0].text).toBe('hello back');

        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = ctx.fetch.mock.calls[0];
        expect(String(url)).toContain('generativelanguage.googleapis.com');
        expect(String(url)).toContain('gemini-2.5-flash:generateContent');
        expect(String(url)).toContain('key=gemini-fake-key');
        expect(init.method).toBe('POST');
        expect(init.headers['Content-Type']).toBe('application/json');
        expect(init.signal).toBe(ctx.signal);
    });

    test('MAKERSUITE non-streaming: replays tool call ids on functionCall and functionResponse parts', async () => {
        const ctx = fakeCtx({
            body: {
                messages: [
                    { role: 'user', content: 'do the thing' },
                    { role: 'assistant', content: '', tool_calls: [
                        { id: 'gemini-call-1', type: 'function', function: { name: 'do_thing', arguments: '{}' } },
                    ] },
                    { role: 'tool', content: 'thing done', tool_call_id: 'gemini-call-1' },
                ],
            },
        });
        await dispatchMakerSuite(ctx);

        const [, init] = ctx.fetch.mock.calls[0];
        const requestBody = JSON.parse(init.body);
        const parts = requestBody.contents.flatMap(content => content.parts);
        const funcCall = parts.find(part => part.functionCall);
        const funcResp = parts.find(part => part.functionResponse);
        expect(funcCall.functionCall.id).toBe('gemini-call-1');
        expect(funcResp.functionResponse.id).toBe('gemini-call-1');
    });

    test('MAKERSUITE non-streaming: relays verbatim Gemini body and feeds native JSON to inspector', async () => {
        const rawGemini = {
            candidates: [{
                content: {
                    role: 'model',
                    parts: [
                        { text: 'reasoning trace', thought: true, thoughtSignature: 'thought-sig-1' },
                        { text: 'final answer' },
                    ],
                },
                finishReason: 'STOP',
            }],
            usageMetadata: {
                promptTokenCount: 100,
                candidatesTokenCount: 20,
                cachedContentTokenCount: 60,
                totalTokenCount: 120,
            },
        };
        const rawText = JSON.stringify(rawGemini);
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(rawText, {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        expect(Buffer.from(chunks[0].data).toString('utf8')).toBe(rawText);

        expect(ctx.inspection.complete).toHaveBeenCalledTimes(1);
        const [payloadArg, rawArg] = ctx.inspection.complete.mock.calls[0];
        expect(payloadArg).toEqual(rawGemini);
        expect(rawArg).toEqual(rawGemini);
        expect(rawArg.usageMetadata.cachedContentTokenCount).toBe(60);
        expect(rawArg.candidates[0].content.parts[0].thoughtSignature).toBe('thought-sig-1');
    });

    test('MAKERSUITE missing API key (no base_url, no reverse_proxy): emits error, no fetch', async () => {
        const ctx = fakeCtx({ secret: '' });
        await dispatchMakerSuite(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
        expect(ctx.fetch).not.toHaveBeenCalled();
    });

    test('MAKERSUITE streaming: forwards upstream SSE chunks verbatim, URL contains alt=sse', async () => {
        const sseBody =
            'data: {"candidates":[{"content":{"parts":[{"text":"he"}]}}]}\n\n' +
            'data: {"candidates":[{"content":{"parts":[{"text":"llo"}]}}]}\n\n';

        const ctx = fakeCtx({
            body: { stream: true },
            onFetch: jest.fn(async () => new Response(sseBody, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
            })),
        });

        await dispatchMakerSuite(ctx);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks.length).toBeGreaterThan(0);
        const decoded = chunks.map(c => Buffer.from(c.data).toString('utf8')).join('');
        expect(decoded).toContain('"text":"he"');
        expect(decoded).toContain('"text":"llo"');
        expect(ctx._emitted[ctx._emitted.length - 1].kind).toBe('end');

        const [url] = ctx.fetch.mock.calls[0];
        expect(String(url)).toContain(':streamGenerateContent');
        expect(String(url)).toContain('alt=sse');
    });

    test('MAKERSUITE upstream non-2xx: surfaces status+body via head+chunk+end (no emit.error)', async () => {
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response('{"error":{"message":"bad key"}}', {
                status: 401,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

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

    test('MAKERSUITE HTTP 200 with top-level error object: forwards error payload verbatim instead of normalizing to empty choices', async () => {
        const rawError = {
            error: { code: 502, message: 'upstream stream closed', status: 'UNAVAILABLE' },
            extra: { detail: 'preserved' },
        };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawError), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(200);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(new TextDecoder().decode(chunks[0].data));
        expect(parsed).toEqual(rawError);
        expect(parsed.choices).toBeUndefined();

        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.complete).toHaveBeenCalledTimes(1);
        expect(ctx.inspection.complete).toHaveBeenCalledWith(rawError, rawError);
    });

    test('MAKERSUITE HTTP 200 with array-wrapped error object: relays native payload verbatim for protocol parser classification', async () => {
        const rawArrayError = [{
            error: { code: 503, message: 'service unavailable', status: 'UNAVAILABLE' },
        }];
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawArrayError), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(new TextDecoder().decode(chunks[0].data));
        expect(parsed).toEqual(rawArrayError);
        expect(parsed.choices).toBeUndefined();

        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.complete).toHaveBeenCalledTimes(1);
        expect(ctx.inspection.complete).toHaveBeenCalledWith(rawArrayError, rawArrayError);
    });

    test('MAKERSUITE 200 with empty candidates array + promptFeedback.blockReason: relays native Gemini JSON verbatim and shared parser classifies terminal provider_error', async () => {
        const rawPayload = {
            candidates: [],
            promptFeedback: { blockReason: 'SAFETY' },
        };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawPayload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs).toHaveLength(0);

        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(200);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(new TextDecoder().decode(chunks[0].data));
        expect(parsed).toEqual(rawPayload);
        expect(parsed.error).toBeUndefined();

        const ends = ctx._emitted.filter(e => e.kind === 'end');
        expect(ends).toHaveLength(1);

        expect(ctx.inspection.complete).toHaveBeenCalledTimes(1);
        const [payloadArg, rawArg] = ctx.inspection.complete.mock.calls[0];
        expect(payloadArg).toEqual(rawPayload);
        expect(rawArg).toEqual(rawPayload);

        // Shared parser classifies promptFeedback.blockReason as terminal provider_error.
        let blockedErr = null;
        try {
            parseProtocolResponse(WIRE_PROTOCOLS.GEMINI, parsed);
        } catch (err) {
            blockedErr = err;
        }
        expect(blockedErr).toBeInstanceOf(ProtocolParseError);
        expect(blockedErr.stage).toBe('provider_error');
        expect(blockedErr.message).toContain('SAFETY');
    });

    test('MAKERSUITE 200 with empty candidates array + NO blockReason: relays native Gemini JSON verbatim and shared parser classifies retriable empty turn', async () => {
        const rawPayload = { candidates: [] };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawPayload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(new TextDecoder().decode(chunks[0].data));
        expect(parsed).toEqual(rawPayload);

        const turn = parseProtocolResponse(WIRE_PROTOCOLS.GEMINI, parsed);
        expect(isParsedTurnEmpty(turn)).toBe(true);
    });

    test('MAKERSUITE 200 with candidate empty text AND deterministic blocked finishReason (BLOCKLIST): relays native Gemini JSON verbatim and shared parser classifies terminal provider_error', async () => {
        const rawPayload = {
            candidates: [{
                content: { role: 'model', parts: [] },
                finishReason: 'BLOCKLIST',
            }],
        };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawPayload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(new TextDecoder().decode(chunks[0].data));
        expect(parsed).toEqual(rawPayload);
        expect(parsed.error).toBeUndefined();
        expect(ctx.inspection.complete).toHaveBeenCalledTimes(1);

        let blocklistErr = null;
        try {
            parseProtocolResponse(WIRE_PROTOCOLS.GEMINI, parsed);
        } catch (err) {
            blocklistErr = err;
        }
        expect(blocklistErr).toBeInstanceOf(ProtocolParseError);
        expect(blocklistErr.stage).toBe('provider_error');
        expect(blocklistErr.message).toContain('BLOCKLIST');
    });

    test('MAKERSUITE 200 with candidate empty text and probabilistic filter (SAFETY): relays native Gemini JSON verbatim as retriable empty turn', async () => {
        const rawPayload = {
            candidates: [{
                content: { role: 'model', parts: [] },
                finishReason: 'SAFETY',
            }],
        };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawPayload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const parsed = JSON.parse(new TextDecoder().decode(ctx._emitted.find(e => e.kind === 'chunk').data));
        expect(parsed).toEqual(rawPayload);

        const turn = parseProtocolResponse(WIRE_PROTOCOLS.GEMINI, parsed);
        expect(isParsedTurnEmpty(turn)).toBe(true);
        expect(turn.finishReason).toBe('content_filter');
    });

    test('MAKERSUITE 200 with candidate empty text and probabilistic filter (PROHIBITED_CONTENT): relays native Gemini JSON verbatim as retriable empty turn', async () => {
        const rawPayload = {
            candidates: [{
                content: { role: 'model', parts: [] },
                finishReason: 'PROHIBITED_CONTENT',
            }],
        };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawPayload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        const parsed = JSON.parse(new TextDecoder().decode(ctx._emitted.find(e => e.kind === 'chunk').data));
        expect(parsed).toEqual(rawPayload);

        const turn = parseProtocolResponse(WIRE_PROTOCOLS.GEMINI, parsed);
        expect(isParsedTurnEmpty(turn)).toBe(true);
    });

    test('MAKERSUITE 200 with candidate empty text and finishReason=STOP: relays native Gemini JSON verbatim as retriable empty turn', async () => {
        const rawPayload = {
            candidates: [{
                content: { role: 'model', parts: [] },
                finishReason: 'STOP',
            }],
        };
        const ctx = fakeCtx({
            onFetch: jest.fn(async () => new Response(JSON.stringify(rawPayload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchMakerSuite(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const parsed = JSON.parse(new TextDecoder().decode(ctx._emitted.find(e => e.kind === 'chunk').data));
        expect(parsed).toEqual(rawPayload);

        const turn = parseProtocolResponse(WIRE_PROTOCOLS.GEMINI, parsed);
        expect(isParsedTurnEmpty(turn)).toBe(true);
        expect(turn.finishReason).toBe('stop');
    });

    test('MAKERSUITE ctx.signal aborted mid-request: fetch AbortError caught, emits error, no chunk', async () => {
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

        const dispatchPromise = dispatchMakerSuite(ctx);
        setImmediate(() => ac.abort());
        await dispatchPromise;

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(0);
        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
    });

    describe('reasoning_effort → thinkingConfig mapping', () => {
        function thinkingConfigFromCtx(ctx) {
            const [, init] = ctx.fetch.mock.calls[0];
            return JSON.parse(init.body).generationConfig.thinkingConfig;
        }

        test('gemini-2.5-flash + off → thinkingBudget === 0', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-2.5-flash', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingBudget).toBe(0);
        });

        test('gemini-2.5-pro + off → thinkingBudget not set to 0 (cannot disable)', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-2.5-pro', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            const cfg = thinkingConfigFromCtx(ctx);
            expect(cfg.thinkingBudget).not.toBe(0);
            expect('thinkingBudget' in cfg).toBe(false);
        });

        test('gemini-3-pro + off → thinkingLevel === low (Pro has no minimal support)', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-3-pro', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('low');
        });

        test('gemini-3.1-pro + off → thinkingLevel === low', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-3.1-pro', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('low');
        });

        test('gemini-3.1-pro + medium → thinkingLevel === medium', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-3.1-pro', reasoning_effort: 'medium' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('medium');
        });

        test('path-prefixed gemini-3-pro + off → thinkingLevel === low (family match tolerates prefix)', async () => {
            const ctx = fakeCtx({ body: { model: 'publishers/google/models/gemini-3-pro', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('low');
        });

        test('gemini-3.7-flash + off → thinkingLevel === low (no minimal support)', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-3.7-flash', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('low');
        });

        test('gemini-3.8-flash + off or minimal → thinkingLevel === low (minimal deprecated)', async () => {
            for (const effort of ['off', 'minimal']) {
                const ctx = fakeCtx({ body: { model: 'gemini-3.8-flash', reasoning_effort: effort } });
                await dispatchMakerSuite(ctx);
                expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('low');
            }
        });

        test('gemini-4-neon and gemini-4-hydrogen forward XHIGH while gemini-4-argon clamps xhigh to HIGH', async () => {
            for (const model of ['gemini-4-neon', 'gemini-4-hydrogen']) {
                const ctx = fakeCtx({ body: { model, reasoning_effort: 'xhigh' } });
                await dispatchMakerSuite(ctx);
                expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('XHIGH');
            }

            const argon = fakeCtx({ body: { model: 'gemini-4-argon', reasoning_effort: 'xhigh' } });
            await dispatchMakerSuite(argon);
            expect(thinkingConfigFromCtx(argon).thinkingLevel).toBe('HIGH');
        });

        test('gemini-5-pro uses thinkingLevel instead of legacy integer thinkingBudget', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-5-pro', reasoning_effort: 'high' } });
            await dispatchMakerSuite(ctx);
            const cfg = thinkingConfigFromCtx(ctx);
            expect(cfg.thinkingLevel).toBe('high');
            expect(cfg.thinkingBudget).toBeUndefined();
        });

        test('gemini-2.5-flash-lite + off → thinkingBudget === 0', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-2.5-flash-lite', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingBudget).toBe(0);
        });

        test('path-prefixed model id + off → thinkingBudget === 0 (family match tolerates prefix)', async () => {
            const ctx = fakeCtx({ body: { model: 'publishers/google/models/gemini-2.5-flash', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingBudget).toBe(0);
        });

        test('gemini-2.5-flash + minimal → thinkingBudget === 0', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-2.5-flash', reasoning_effort: 'minimal' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingBudget).toBe(0);
        });

        test('gemini-3-pro + xhigh → thinkingLevel === high', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-3-pro', reasoning_effort: 'xhigh' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('high');
        });

        test('gemini-4-argon + high → thinkingConfig carries includeThoughts and thinkingLevel === HIGH', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-4-argon', reasoning_effort: 'high', include_reasoning: true } });
            await dispatchMakerSuite(ctx);
            const cfg = thinkingConfigFromCtx(ctx);
            expect(cfg.includeThoughts).toBe(true);
            expect(cfg.thinkingLevel).toBe('HIGH');
        });

        test('gemini-4-argon + off → thinkingLevel === LOW (no minimal support)', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-4-argon', reasoning_effort: 'off' } });
            await dispatchMakerSuite(ctx);
            expect(thinkingConfigFromCtx(ctx).thinkingLevel).toBe('LOW');
        });

        test('gemini-4-argon drops deprecated sampling parameters', async () => {
            const ctx = fakeCtx({ body: { model: 'gemini-4-argon', reasoning_effort: 'medium', top_k: 40 } });
            await dispatchMakerSuite(ctx);
            const [, init] = ctx.fetch.mock.calls[0];
            const gc = JSON.parse(init.body).generationConfig;
            expect('temperature' in gc).toBe(false);
            expect('topP' in gc).toBe(false);
            expect('topK' in gc).toBe(false);
            expect('candidateCount' in gc).toBe(false);
        });
    });

    describe('additional parameters', () => {
        test('deep-merges generationConfig, keeps generated fields, and applies top-level overrides', async () => {
            const ctx = fakeCtx({
                body: {
                    custom_include_body: 'generationConfig:\n  topK: 64\n  thinkingConfig:\n    thinkingBudget: 1024\ncustomProbe: applied\n',
                    custom_exclude_body: 'safetySettings\n',
                    custom_include_headers: 'X-Additional-Parameter: applied\n',
                },
            });

            await dispatchMakerSuite(ctx);

            const [, init] = ctx.fetch.mock.calls[0];
            expect(init.headers['X-Additional-Parameter']).toBe('applied');

            const requestBody = JSON.parse(init.body);
            expect(requestBody.customProbe).toBe('applied');
            expect(requestBody.safetySettings).toBeUndefined();
            expect(requestBody.generationConfig.topK).toBe(64);
            // The generated sampling and token fields survive the merge.
            expect(requestBody.generationConfig.temperature).toBe(0.7);
            expect(requestBody.generationConfig.maxOutputTokens).toBe(128);
            // A nested object supplied by the user replaces the generated one
            // instead of accumulating stale fields.
            expect(requestBody.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 1024 });
        });
    });

    test('VERTEXAI reverse-proxy branch: /v1/publishers/google/models URL, Authorization header, no key= param', async () => {
        // Vertex express/full auth modes read secrets via readSecret (NOT
        // ctx.secrets.read) inside getVertexAIAuth; those paths need the
        // real filesystem-backed secret store to exercise. The reverse-proxy
        // branch is auth-mode-independent (short-circuits before secret
        // lookup) and exercises the Vertex-specific URL builder + auth
        // header path, so we cover the MAKERSUITE-vs-VERTEXAI distinction
        // through this path.
        const ctx = fakeCtx({
            source: 'vertexai',
            body: {
                chat_completion_source: 'vertexai',
                reverse_proxy: 'https://vertex-proxy.example.com',
                proxy_password: 'proxy-token-xyz',
                model: 'gemini-2.5-pro',
            },
        });

        await dispatchMakerSuite(ctx);

        expect(ctx.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = ctx.fetch.mock.calls[0];
        const urlStr = String(url);
        // Proxy mode: uses original apiUrl base + /v1/publishers/google/models/...
        expect(urlStr).toContain('vertex-proxy.example.com');
        expect(urlStr).toContain('/v1/publishers/google/models/gemini-2.5-pro:generateContent');
        // Vertex proxy mode uses Authorization header, NOT ?key= param.
        expect(urlStr).not.toContain('key=');
        expect(init.headers['Authorization']).toBe('Bearer proxy-token-xyz');

        // End-to-end: still emits chunk + end for the default OK response.
        const kinds = ctx._emitted.map(e => e.kind);
        expect(kinds[kinds.length - 1]).toBe('end');
    });

    describe('image mode, tools, and capability conflicts', () => {
        test('gemini-nano-banana-2.1 and gemini-3-pro-image preserve systemInstruction, imageConfig, and googleSearch in image mode', async () => {
            for (const model of ['gemini-nano-banana-2.1', 'gemini-3-pro-image', 'gemini-3.1-flash-image']) {
                const ctx = fakeCtx({
                    body: {
                        model,
                        request_images: true,
                        request_image_resolution: '2K',
                        request_image_aspect_ratio: '16:9',
                        use_sysprompt: true,
                        enable_web_search: true,
                    },
                });
                await dispatchMakerSuite(ctx);
                expect(ctx.fetch).toHaveBeenCalledTimes(1);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(sent.generationConfig.responseModalities).toEqual(['text', 'image']);
                expect(sent.generationConfig.imageConfig).toEqual({ imageSize: '2K', aspectRatio: '16:9' });
                expect(sent.systemInstruction?.parts?.[0]?.text).toBe('you are helpful');
                expect(sent.tools).toEqual([{ googleSearch: {} }]);
            }
        });

        test('gemini-2.5-flash-image preserves systemInstruction and aspectRatio while omitting unsupported imageSize', async () => {
            const ctx = fakeCtx({
                body: {
                    model: 'gemini-2.5-flash-image',
                    request_images: true,
                    request_image_resolution: '2K',
                    request_image_aspect_ratio: '1:1',
                    use_sysprompt: true,
                },
            });
            await dispatchMakerSuite(ctx);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            expect(sent.generationConfig.responseModalities).toEqual(['text', 'image']);
            expect(sent.generationConfig.imageConfig).toEqual({ aspectRatio: '1:1' });
            expect(sent.systemInstruction?.parts?.[0]?.text).toBe('you are helpful');
        });

        test('gemini-2.0-flash-exp and Gemini 2.0 image models allow image output and omit systemInstruction only in image mode', async () => {
            for (const model of ['gemini-2.0-flash-exp', 'gemini-2.0-flash-exp-image-generation', 'gemini-2.0-flash-preview-image-generation']) {
                const ctx = fakeCtx({
                    body: {
                        model,
                        request_images: true,
                        use_sysprompt: true,
                    },
                });
                await dispatchMakerSuite(ctx);
                expect(ctx.fetch).toHaveBeenCalledTimes(1);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(sent.generationConfig.responseModalities).toEqual(['text', 'image']);
                expect(sent.systemInstruction).toBeUndefined();
                expect(sent.contents[0].role).toBe('user');
                expect(sent.contents[0].parts[0].text).toBe('you are helpful');
            }

            // Text mode on gemini-2.0-flash-exp keeps systemInstruction
            const textCtx = fakeCtx({
                body: {
                    model: 'gemini-2.0-flash-exp',
                    request_images: false,
                    use_sysprompt: true,
                },
            });
            await dispatchMakerSuite(textCtx);
            expect(textCtx.fetch).toHaveBeenCalledTimes(1);
            const textSent = JSON.parse(textCtx.fetch.mock.calls[0][1].body);
            expect(textSent.systemInstruction?.parts?.[0]?.text).toBe('you are helpful');
        });

        test('unknown future model honors explicit request_images without requiring allowlist update', async () => {
            const ctx = fakeCtx({
                body: {
                    model: 'gemini-future-canvas-v9',
                    request_images: true,
                    use_sysprompt: true,
                },
            });
            await dispatchMakerSuite(ctx);
            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            expect(sent.generationConfig.responseModalities).toEqual(['text', 'image']);
            expect(sent.generationConfig.imageConfig).toBeUndefined();
            expect(sent.systemInstruction?.parts?.[0]?.text).toBe('you are helpful');
        });

        test('Gemini 3 and Gemini 4 allow combining functionDeclarations and googleSearch', async () => {
            for (const model of ['gemini-3.1-pro-preview', 'gemini-4-argon']) {
                const ctx = fakeCtx({
                    body: {
                        model,
                        enable_web_search: true,
                        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
                    },
                });
                await dispatchMakerSuite(ctx);
                expect(ctx.fetch).toHaveBeenCalledTimes(1);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(sent.tools).toHaveLength(2);
                expect(sent.tools[0].functionDeclarations[0].name).toBe('lookup');
                expect(sent.tools[1]).toEqual({ googleSearch: {} });
                expect(sent.toolConfig).toEqual({ includeServerSideToolInvocations: true });
            }
        });

        test('Gemini 3 and Gemini 4 tool combination replaces AUTO function calling mode with VALIDATED', async () => {
            for (const model of ['gemini-3.1-pro-preview', 'gemini-4-argon']) {
                const ctx = fakeCtx({
                    body: {
                        model,
                        enable_web_search: true,
                        tool_choice: 'auto',
                        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
                    },
                });
                await dispatchMakerSuite(ctx);
                expect(ctx.fetch).toHaveBeenCalledTimes(1);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(sent.toolConfig).toEqual({
                    functionCallingConfig: { mode: 'VALIDATED' },
                    includeServerSideToolInvocations: true,
                });
            }

            // Streaming argument preview defaults to AUTO on its own; tool
            // combinations must still land on VALIDATED.
            const streamCtx = fakeCtx({
                body: {
                    model: 'gemini-4-argon',
                    stream: true,
                    enable_web_search: true,
                    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
                    luker_streaming_tool_reply: { name: 'lookup', argument: 'q' },
                },
            });
            await dispatchMakerSuite(streamCtx);
            const streamed = JSON.parse(streamCtx.fetch.mock.calls[0][1].body);
            expect(streamed.toolConfig).toEqual({
                functionCallingConfig: { mode: 'VALIDATED', streamFunctionCallArguments: true },
                includeServerSideToolInvocations: true,
            });

            // Vertex AI rejects includeServerSideToolInvocations, so the same
            // combination must leave the Vertex request unchanged.
            const vertexCtx = fakeCtx({
                source: 'vertexai',
                body: {
                    reverse_proxy: 'https://vertex-proxy.example.com',
                    proxy_password: 'proxy-token-xyz',
                    model: 'gemini-3-flash-preview',
                    enable_web_search: true,
                    tool_choice: 'auto',
                    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
                },
            });
            await dispatchMakerSuite(vertexCtx);
            const vertexBody = JSON.parse(vertexCtx.fetch.mock.calls[0][1].body);
            expect(vertexBody.toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
        });

        test('emits explicit non-retryable HTTP 400 conflict without fetching on incompatible combinations', async () => {
            const cases = [
                {
                    body: { model: 'gemini-2.5-flash', request_images: true },
                    expectedCode: 'gemini_image_output_unsupported',
                },
                {
                    body: {
                        model: 'gemini-3-pro-image',
                        request_images: true,
                        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
                    },
                    expectedCode: 'gemini_function_calling_unsupported',
                },
                {
                    body: { model: 'gemini-3.1-flash-lite-image', request_images: true, enable_web_search: true },
                    expectedCode: 'gemini_web_search_unsupported',
                },
                {
                    body: {
                        model: 'gemini-2.5-flash',
                        enable_web_search: true,
                        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
                    },
                    expectedCode: 'gemini_builtin_and_function_tools_conflict',
                },
            ];

            for (const { body, expectedCode } of cases) {
                const ctx = fakeCtx({ body });
                await dispatchMakerSuite(ctx);
                expect(ctx.fetch).not.toHaveBeenCalled();
                const heads = ctx._emitted.filter(e => e.kind === 'head');
                expect(heads).toHaveLength(1);
                expect(heads[0].data.status).toBe(400);
                const payload = JSON.parse(new TextDecoder().decode(ctx._emitted.find(e => e.kind === 'chunk').data));
                expect(payload.error.type).toBe('capability_conflict');
                expect(payload.error.code).toBe(expectedCode);
                expect(payload.error.non_retryable).toBe(true);
                expect(ctx.inspection.fail).toHaveBeenCalledTimes(1);
            }
        });

        test('gemini-nano-banana-2.1 forwards thinkingLevel and strips unsupported text sampling and seed', async () => {
            const ctx = fakeCtx({
                body: {
                    model: 'gemini-nano-banana-2.1',
                    request_images: true,
                    request_image_resolution: '2K',
                    reasoning_effort: 'high',
                    include_reasoning: true,
                    temperature: 0.8,
                    top_p: 0.9,
                    top_k: 40,
                    seed: 42,
                },
            });
            await dispatchMakerSuite(ctx);
            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            expect(sent.generationConfig.thinkingConfig).toEqual({
                includeThoughts: true,
                thinkingLevel: 'high',
            });
            expect(sent.generationConfig.imageConfig).toEqual({ imageSize: '2K' });
            expect(sent.generationConfig.temperature).toBeUndefined();
            expect(sent.generationConfig.topP).toBeUndefined();
            expect(sent.generationConfig.topK).toBeUndefined();
            expect(sent.generationConfig.seed).toBeUndefined();
        });

        test('streaming non-2xx upstream response records inspection failure and relays error body', async () => {
            const ctx = fakeCtx({
                body: { model: 'gemini-2.5-flash', stream: true },
                onFetch: jest.fn(async () => new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), {
                    status: 429,
                    headers: { 'content-type': 'application/json' },
                })),
            });
            await dispatchMakerSuite(ctx);
            expect(ctx.inspection.fail).toHaveBeenCalledTimes(1);
            expect(ctx.inspection.fail.mock.calls[0][1]).toBe(429);
            const heads = ctx._emitted.filter(e => e.kind === 'head');
            expect(heads).toHaveLength(1);
            expect(heads[0].data.status).toBe(429);
            expect(ctx._emitted.some(e => e.kind === 'end')).toBe(true);
        });

        test.each([
            ['gemini-4-argon', true, { type: 'function', function: { name: 'reply' } }, 'body', true, { mode: 'ANY', allowedFunctionNames: ['reply'], streamFunctionCallArguments: true }],
            ['gemini-4-argon', true, 'required', 'body', true, { mode: 'ANY', streamFunctionCallArguments: true }],
            ['gemini-4-argon', true, 'auto', 'body', true, { mode: 'AUTO', streamFunctionCallArguments: true }],
            ['gemini-4-argon', true, undefined, 'body', true, { mode: 'AUTO', streamFunctionCallArguments: true }],
            ['gemini-4-argon', true, 'none', 'body', false, { mode: 'NONE' }],
            ['gemini-4-argon', true, { type: 'function', function: { name: 'reply' } }, 'payload.text', true, { mode: 'ANY', allowedFunctionNames: ['reply'], streamFunctionCallArguments: true }],
            ['gemini-3.1-pro-preview', true, 'auto', 'body', true, { mode: 'AUTO', streamFunctionCallArguments: true }],
            ['gemini-5-pro', true, 'auto', 'body', true, { mode: 'AUTO', streamFunctionCallArguments: true }],
            ['gemini-4-argon', true, 'auto', undefined, false, { mode: 'AUTO' }],
            ['gemini-4-argon', false, 'auto', 'body', false, { mode: 'AUTO' }],
            ['gemini-2.5-flash', true, 'auto', 'body', false, { mode: 'AUTO' }],
            ['gemini-3.1-flash-lite', true, 'auto', 'body', false, { mode: 'AUTO' }],
            ['custom-gemini-alias', true, 'auto', 'body', false, { mode: 'AUTO' }],
        ])('streamFunctionCallArguments for %s, stream=%s, tool_choice=%j, argument=%s', async (model, stream, toolChoice, argument, enabled, expectedConfig) => {
            const fn = {
                name: 'reply',
                parameters: {
                    type: 'object',
                    properties: {
                        body: { type: 'string' },
                        payload: { type: 'object', properties: { text: { type: 'string' } } },
                    },
                },
            };
            const ctx = fakeCtx({
                body: {
                    model,
                    stream,
                    tools: [{ type: 'function', function: fn }],
                    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
                    ...(argument ? { luker_streaming_tool_reply: { name: fn.name, argument } } : {}),
                },
            });
            await dispatchMakerSuite(ctx);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            expect(sent.toolConfig.functionCallingConfig).toEqual(expectedConfig);
            expect(Boolean(sent.toolConfig.functionCallingConfig.streamFunctionCallArguments)).toBe(enabled);
            expect(sent).not.toHaveProperty('luker_streaming_tool_reply');
        });
    });

    describe('base_url and reverse_proxy separation', () => {
        const tempDirs = [];

        function makeSecretsDir(entries = []) {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-makersuite-endpoint-test-'));
            tempDirs.push(root);
            const directories = { root, backups: root };
            if (entries.length > 0) {
                const manager = new SecretManager(directories);
                for (const [key, value, label] of entries) {
                    manager.writeSecret(key, value, label);
                }
            }
            return directories;
        }

        afterAll(() => {
            for (const dir of tempDirs) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('Vertex base_url with express mode sends x-goog-api-key header without query key', async () => {
            const directories = makeSecretsDir([
                [SECRET_KEYS.VERTEXAI, 'vertex-express-key', 'Express Key'],
            ]);
            const ctx = fakeCtx({
                source: 'vertexai',
                directories,
                body: {
                    chat_completion_source: 'vertexai',
                    model: 'gemini-2.5-pro',
                    vertexai_auth_mode: 'express',
                    vertexai_express_project_id: 'my-proj',
                    vertexai_region: 'global',
                    base_url: 'https://vertex-gw.example/v1/',
                    proxy_password: 'stale-proxy-password',
                },
            });

            await dispatchMakerSuite(ctx);

            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe(
                'https://vertex-gw.example/v1/projects/my-proj/locations/global/publishers/google/models/gemini-2.5-pro:generateContent',
            );
            expect(String(url)).not.toContain('key=');
            expect(init.headers['x-goog-api-key']).toBe('vertex-express-key');
            expect(init.headers).not.toHaveProperty('Authorization');
        });

        test('Vertex base_url with express mode supports keyless requests', async () => {
            const directories = makeSecretsDir();
            const ctx = fakeCtx({
                source: 'vertexai',
                directories,
                secret: '',
                body: {
                    chat_completion_source: 'vertexai',
                    model: 'gemini-2.5-pro',
                    vertexai_auth_mode: 'express',
                    base_url: 'https://vertex-gw.example/v1beta1',
                },
            });

            await dispatchMakerSuite(ctx);

            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe(
                'https://vertex-gw.example/v1/publishers/google/models/gemini-2.5-pro:generateContent',
            );
            expect(String(url)).not.toContain('key=');
            expect(init.headers).not.toHaveProperty('x-goog-api-key');
            expect(init.headers).not.toHaveProperty('Authorization');
        });

        test('Vertex base_url with full mode targets normalized base URL with Bearer access token', async () => {
            const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
            const serviceAccountJson = JSON.stringify({
                type: 'service_account',
                project_id: 'sa-project',
                client_email: 'sa@example.iam.gserviceaccount.com',
                private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            });
            const directories = makeSecretsDir([
                [SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, serviceAccountJson, 'SA'],
            ]);
            tokenFetch.mockClear();
            const ctx = fakeCtx({
                source: 'vertexai',
                directories,
                secretsReadImpl: (key) => (key === SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT ? serviceAccountJson : ''),
                body: {
                    chat_completion_source: 'vertexai',
                    model: 'gemini-2.5-pro',
                    vertexai_auth_mode: 'full',
                    vertexai_region: 'eu',
                    base_url: 'https://vertex-gw.example/gw/v1/',
                },
            });

            await dispatchMakerSuite(ctx);

            expect(tokenFetch).toHaveBeenCalledTimes(1);
            expect(tokenFetch.mock.calls[0][0]).toBe('https://oauth2.googleapis.com/token');
            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe(
                'https://vertex-gw.example/gw/v1/projects/sa-project/locations/eu/publishers/google/models/gemini-2.5-pro:generateContent',
            );
            expect(String(url)).not.toContain('aiplatform.googleapis.com');
            expect(init.headers.Authorization).toBe('Bearer sa-access-token');
        });

        test('Vertex reverse_proxy preserves path prefix and ignores stored Vertex secret', async () => {
            const directories = makeSecretsDir([
                [SECRET_KEYS.VERTEXAI, 'saved-vertex-key', 'Saved Vertex Key'],
            ]);
            const ctx = fakeCtx({
                source: 'vertexai',
                directories,
                secret: 'saved-vertex-key',
                body: {
                    chat_completion_source: 'vertexai',
                    model: 'gemini-2.5-pro',
                    reverse_proxy: 'https://vertex-proxy.example/custom/v1',
                    proxy_password: '',
                },
            });

            await dispatchMakerSuite(ctx);

            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe(
                'https://vertex-proxy.example/custom/v1/v1/publishers/google/models/gemini-2.5-pro:generateContent',
            );
            expect(init.headers.Authorization).toBe('Bearer ');
            expect(ctx.secrets.read).not.toHaveBeenCalled();
        });

        test('AI Studio reverse_proxy preserves path prefix and never falls back to stored secret', async () => {
            const ctx = fakeCtx({
                secret: 'saved-studio-key',
                body: {
                    model: 'gemini-2.5-pro',
                    reverse_proxy: 'https://studio-proxy.example/gw/v1beta',
                    proxy_password: '',
                },
            });

            await dispatchMakerSuite(ctx);

            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe(
                'https://studio-proxy.example/gw/v1beta/v1beta/models/gemini-2.5-pro:generateContent?key=',
            );
            expect(String(url)).not.toContain('saved-studio-key');
            expect(ctx.secrets.read).not.toHaveBeenCalled();
        });

        test('AI Studio base_url keyless normalizes path, omits query key, and ignores proxy_password', async () => {
            const ctx = fakeCtx({
                secret: '',
                body: {
                    model: 'gemini-2.5-pro',
                    base_url: 'https://studio-gw.example/gw/v1beta',
                    proxy_password: 'stale',
                },
            });

            await dispatchMakerSuite(ctx);

            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe(
                'https://studio-gw.example/gw/v1beta/models/gemini-2.5-pro:generateContent',
            );
            expect(String(url)).not.toContain('key=');
            expect(String(url)).not.toContain('stale');
        });

        test('MakerSuite with strict_secret_id false rejects deleted secret_id with 400 instead of falling back', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-makersuite-strict-'));
            try {
                const directories = { root: tmpDir, backups: tmpDir };
                new SecretManager(directories).writeSecret(SECRET_KEYS.MAKERSUITE, 'active-studio-key', 'Active');
                const emitted = [];
                const fetchSpy = jest.fn();
                const ctx = {
                    ...createDispatchContext({
                        request: {
                            body: {
                                chat_completion_source: 'makersuite',
                                model: 'gemini-2.5-flash',
                                messages: [{ role: 'user', content: 'hi' }],
                                strict_secret_id: false,
                                secret_id: 'deleted-studio-id',
                            },
                            user: { handle: 'alice', directories, profile: { handle: 'alice' } },
                            headers: {},
                        },
                        abortController: new AbortController(),
                        onEmit: (event) => emitted.push(event),
                    }),
                    fetch: fetchSpy,
                };
                ctx.inspection.fail = jest.fn();

                await dispatchMakerSuite(ctx);

                expect(fetchSpy).not.toHaveBeenCalled();
                const errEvent = emitted.find(e => e.kind === 'error');
                expect(errEvent).toBeDefined();
                expect(errEvent.data.status).toBe(400);
                expect(errEvent.data.code).toBe('secret_not_found');
                expect(errEvent.data.message).toContain('deleted-studio-id');
                expect(errEvent.data.message).not.toContain('upstream URL invalid');
                expect(ctx.inspection.fail).toHaveBeenCalledWith(expect.any(SecretResolutionError), 400);
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        test('Vertex AI Express and Full reject deleted secret_id with 400 instead of falling back', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vertex-strict-'));
            try {
                const directories = { root: tmpDir, backups: tmpDir };
                const manager = new SecretManager(directories);
                manager.writeSecret(SECRET_KEYS.VERTEXAI, 'active-vertex-key', 'Active Vertex');
                manager.writeSecret(
                    SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT,
                    JSON.stringify({ project_id: 'proj-active', client_email: 'a@b.c', private_key: 'unused' }),
                    'Active SA',
                );

                for (const authMode of ['express', 'full']) {
                    const emitted = [];
                    const fetchSpy = jest.fn();
                    const ctx = {
                        ...createDispatchContext({
                            request: {
                                body: {
                                    chat_completion_source: 'vertexai',
                                    vertexai_auth_mode: authMode,
                                    model: 'gemini-2.5-pro',
                                    messages: [{ role: 'user', content: 'hi' }],
                                    secret_id: 'deleted-vertex-id',
                                },
                                user: { handle: 'alice', directories, profile: { handle: 'alice' } },
                                headers: {},
                            },
                            abortController: new AbortController(),
                            onEmit: (event) => emitted.push(event),
                        }),
                        fetch: fetchSpy,
                    };
                    ctx.inspection.fail = jest.fn();

                    await dispatchMakerSuite(ctx);

                    expect(fetchSpy).not.toHaveBeenCalled();
                    const errEvent = emitted.find(e => e.kind === 'error');
                    expect(errEvent).toBeDefined();
                    expect(errEvent.data.status).toBe(400);
                    expect(errEvent.data.code).toBe('secret_not_found');
                    expect(errEvent.data.message).toContain('deleted-vertex-id');
                    expect(ctx.inspection.fail).toHaveBeenCalledWith(expect.any(SecretResolutionError), 400);
                }
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        test('Vertex AI reverse_proxy with stale secret_id succeeds using proxy_password', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vertex-proxy-stale-'));
            try {
                const directories = { root: tmpDir, backups: tmpDir };
                new SecretManager(directories).writeSecret(SECRET_KEYS.VERTEXAI, 'active-vertex-key', 'Active Vertex');
                const emitted = [];
                const fetchSpy = jest.fn(async () => new Response(JSON.stringify({
                    candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
                }), { status: 200, headers: { 'content-type': 'application/json' } }));
                const ctx = {
                    ...createDispatchContext({
                        request: {
                            body: {
                                chat_completion_source: 'vertexai',
                                vertexai_auth_mode: 'express',
                                model: 'gemini-2.5-pro',
                                messages: [{ role: 'user', content: 'hi' }],
                                reverse_proxy: 'https://vertex-proxy.example/custom/v1',
                                proxy_password: 'vp-pw',
                                secret_id: 'stale-vertex-id',
                            },
                            user: { handle: 'alice', directories, profile: { handle: 'alice' } },
                            headers: {},
                        },
                        abortController: new AbortController(),
                        onEmit: (event) => emitted.push(event),
                    }),
                    fetch: fetchSpy,
                };

                await dispatchMakerSuite(ctx);

                expect(fetchSpy).toHaveBeenCalledTimes(1);
                expect(fetchSpy.mock.calls[0][1].headers.Authorization).toBe('Bearer vp-pw');
                expect(emitted.find(e => e.kind === 'error')).toBeUndefined();
                expect(emitted.find(e => e.kind === 'head')?.data.status).toBe(200);
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        test('Vertex full mode forwards ctx.signal to token exchange and records abort instead of 400 fail', async () => {
            const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
            const serviceAccountJson = JSON.stringify({
                type: 'service_account',
                project_id: 'sa-project',
                client_email: 'sa@example.iam.gserviceaccount.com',
                private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            });
            const directories = makeSecretsDir([
                [SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, serviceAccountJson, 'SA'],
            ]);
            const ac = new AbortController();
            let observedSignal = null;
            tokenFetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
                observedSignal = init?.signal ?? null;
                const onAbort = () => {
                    const err = new Error('The operation was aborted.');
                    err.name = 'AbortError';
                    reject(err);
                };
                if (init?.signal?.aborted) {
                    onAbort();
                    return;
                }
                init?.signal?.addEventListener('abort', onAbort, { once: true });
                queueMicrotask(() => ac.abort());
            }));

            const ctx = fakeCtx({
                source: 'vertexai',
                directories,
                signal: ac.signal,
                secretsReadImpl: (key) => (key === SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT ? serviceAccountJson : ''),
                body: {
                    chat_completion_source: 'vertexai',
                    model: 'gemini-2.5-pro',
                    vertexai_auth_mode: 'full',
                    vertexai_region: 'us-central1',
                },
            });

            await dispatchMakerSuite(ctx);

            expect(observedSignal).toBe(ac.signal);
            expect(ctx.fetch).not.toHaveBeenCalled();
            expect(ctx.inspection.abort).toHaveBeenCalledTimes(1);
            expect(ctx.inspection.fail).not.toHaveBeenCalled();
            expect(ctx._emitted.some(e => e.kind === 'error')).toBe(true);
        });

        test('Vertex full mode aborts cleanly without calling ctx.fetch when signal aborts as token exchange resolves', async () => {
            const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
            const serviceAccountJson = JSON.stringify({
                type: 'service_account',
                project_id: 'sa-project',
                client_email: 'sa@example.iam.gserviceaccount.com',
                private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            });
            const directories = makeSecretsDir([
                [SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, serviceAccountJson, 'SA'],
            ]);
            const ac = new AbortController();
            tokenFetch.mockImplementationOnce(async () => {
                ac.abort();
                return {
                    ok: true,
                    json: async () => ({ access_token: 'sa-access-token' }),
                };
            });

            const ctx = fakeCtx({
                source: 'vertexai',
                directories,
                signal: ac.signal,
                secretsReadImpl: (key) => (key === SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT ? serviceAccountJson : ''),
                body: {
                    chat_completion_source: 'vertexai',
                    model: 'gemini-2.5-pro',
                    vertexai_auth_mode: 'full',
                    vertexai_region: 'us-central1',
                },
            });

            await dispatchMakerSuite(ctx);

            expect(ctx.fetch).not.toHaveBeenCalled();
            expect(ctx.inspection.abort).toHaveBeenCalledTimes(1);
            expect(ctx.inspection.fail).not.toHaveBeenCalled();
            expect(ctx._emitted.some(e => e.kind === 'error')).toBe(true);
        });

        test('encodes apiKey query strings and vertexai_express_project_id path segments in upstream URLs', async () => {
            const geminiCtx = fakeCtx({
                source: 'makersuite',
                secretsReadImpl: (key) => (key === SECRET_KEYS.MAKERSUITE ? 'key+with&special=chars#1' : ''),
                body: {
                    chat_completion_source: 'makersuite',
                    model: 'gemini-2.5-flash',
                    messages: [{ role: 'user', content: 'hi' }],
                },
            });
            await dispatchMakerSuite(geminiCtx);
            expect(String(geminiCtx.fetch.mock.calls[0][0])).toContain('?key=key%2Bwith%26special%3Dchars%231');

            const directories = makeSecretsDir([
                [SECRET_KEYS.VERTEXAI, 'vx+key&1=2#3', 'VX'],
            ]);
            const vertexCtx = fakeCtx({
                source: 'vertexai',
                directories,
                secretsReadImpl: (key) => (key === SECRET_KEYS.VERTEXAI ? 'vx+key&1=2#3' : ''),
                body: {
                    chat_completion_source: 'vertexai',
                    model: 'gemini-2.5-flash',
                    vertexai_auth_mode: 'express',
                    vertexai_region: 'us-central1',
                    vertexai_express_project_id: 'proj/with space?x=1',
                    messages: [{ role: 'user', content: 'hi' }],
                },
            });
            await dispatchMakerSuite(vertexCtx);
            const vertexUrl = String(vertexCtx.fetch.mock.calls[0][0]);
            expect(vertexUrl).toContain('/projects/proj%2Fwith%20space%3Fx%3D1/locations/us-central1/');
            expect(vertexUrl).toContain('?key=vx%2Bkey%261%3D2%233');
        });

        test('Vertex AI express mode uses multi-region hosts for eu/us with and without project id', async () => {
            const directories = makeSecretsDir([
                [SECRET_KEYS.VERTEXAI, 'vertex-express-key', 'VX'],
            ]);
            for (const [region, projectId, expectedUrl] of [
                ['eu', 'express-project', 'https://aiplatform.eu.rep.googleapis.com/v1/projects/express-project/locations/eu/publishers/google/models/gemini-2.5-pro:generateContent?key=vertex-express-key'],
                ['us', 'express-project', 'https://aiplatform.us.rep.googleapis.com/v1/projects/express-project/locations/us/publishers/google/models/gemini-2.5-pro:generateContent?key=vertex-express-key'],
                ['eu', undefined, 'https://aiplatform.eu.rep.googleapis.com/v1/publishers/google/models/gemini-2.5-pro:generateContent?key=vertex-express-key'],
            ]) {
                const ctx = fakeCtx({
                    source: 'vertexai',
                    directories,
                    body: {
                        chat_completion_source: 'vertexai',
                        model: 'gemini-2.5-pro',
                        vertexai_auth_mode: 'express',
                        vertexai_region: region,
                        ...(projectId ? { vertexai_express_project_id: projectId } : {}),
                    },
                });
                await dispatchMakerSuite(ctx);
                expect(String(ctx.fetch.mock.calls[0][0])).toBe(expectedUrl);
            }
        });

        test('Vertex AI full (service account) mode routes eu, us, global, and single regions to their exact hosts', async () => {
            const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
            const serviceAccountJson = JSON.stringify({
                type: 'service_account',
                project_id: 'sa-project',
                client_email: 'sa@example.iam.gserviceaccount.com',
                private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            });
            const directories = makeSecretsDir([
                [SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, serviceAccountJson, 'SA'],
            ]);
            for (const [region, expectedUrl] of [
                ['eu', 'https://aiplatform.eu.rep.googleapis.com/v1/projects/sa-project/locations/eu/publishers/google/models/gemini-2.5-pro:generateContent'],
                ['us', 'https://aiplatform.us.rep.googleapis.com/v1/projects/sa-project/locations/us/publishers/google/models/gemini-2.5-pro:generateContent'],
                ['global', 'https://aiplatform.googleapis.com/v1/projects/sa-project/locations/global/publishers/google/models/gemini-2.5-pro:generateContent'],
                ['europe-west2', 'https://europe-west2-aiplatform.googleapis.com/v1/projects/sa-project/locations/europe-west2/publishers/google/models/gemini-2.5-pro:generateContent'],
            ]) {
                const ctx = fakeCtx({
                    source: 'vertexai',
                    directories,
                    secretsReadImpl: (key) => (key === SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT ? serviceAccountJson : ''),
                    body: {
                        chat_completion_source: 'vertexai',
                        model: 'gemini-2.5-pro',
                        vertexai_auth_mode: 'full',
                        vertexai_region: region,
                    },
                });
                await dispatchMakerSuite(ctx);
                expect(String(ctx.fetch.mock.calls[0][0])).toBe(expectedUrl);
            }
        });
    });
});
