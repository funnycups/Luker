// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import { createDispatchContext } from '../../../src/luker-dispatch/context.js';
import { dispatchOpenAICompatible } from '../../../src/luker-dispatch/providers/chat-completions/openai-compatible.js';
import { SECRET_KEYS, SecretManager, SecretResolutionError } from '../../../src/secrets/manager.js';
import { CHAT_COMPLETION_SOURCES } from '../../../src/constants.js';

/**
 * Build a fake DispatchContext matching src/luker-dispatch/context.js shape.
 * Mirrors azure-openai.test.js.
 */
function fakeCtx({ body = {}, onFetch, secretMap = {}, signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const attachedInspections = [];
    const attachCalls = [];
    return {
        body: {
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'hi' }],
            stream: false,
            max_tokens: 128,
            temperature: 0.7,
            top_p: 1,
            chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
            ...body,
        },
        user: { handle: 'alice', directories: {}, profile: { handle: 'alice' } },
        signal: signal || ac.signal,
        fetch: onFetch || jest.fn(async () => new Response(JSON.stringify({
            id: 'oc-1',
            choices: [{ index: 0, message: { role: 'assistant', content: 'hello back' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })),
        secrets: {
            read: jest.fn((key /*, opts */) => secretMap[key] ?? ''),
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
        _attachCalls: attachCalls,
    };
}

describe('OpenRouter Gemini history cache wire requests', () => {
    function geminiCtx(overrides = {}) {
        const messages = [{ role: 'system', content: 'Rules' }, { role: 'assistant', content: '<summary>Old history</summary>' }];
        for (let i = 0; i < 5; i++) messages.push({ role: 'user', content: `User ${i}` }, { role: 'assistant', content: `Assistant ${i}` });
        messages.push({ role: 'user', content: 'Latest' });
        const onFetch = jest.fn(async url => {
            if (String(url).endsWith('/models')) {
                if (overrides.__modelsFail) return new Response('upstream unavailable', { status: 503 });
                return new Response(JSON.stringify({ data: [{ id: 'google/gemini-cache-test', pricing: { input_cache_write: '0' } }] }), { status: 200 });
            }
            return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Reply' } }] }), { status: 200 });
        });
        return fakeCtx({
            secretMap: { api_key_openrouter: 'or-test-key' }, onFetch,
            body: {
                chat_completion_source: CHAT_COMPLETION_SOURCES.OPENROUTER,
                model: 'google/gemini-cache-test', messages,
                gemini_enable_history_cache: true, gemini_enable_system_prompt_cache: true,
                gemini_cache_keep_recent_turns: 2, gemini_cache_session: 'private-chat-name',
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
                ...overrides,
            },
        });
    }
    function wire(ctx) {
        const call = ctx.fetch.mock.calls.find(([url]) => String(url).endsWith('/chat/completions'));
        return call ? JSON.parse(call[1].body) : null;
    }

    test('marks history after summaries once, preserves tools, and keeps local controls off the wire', async () => {
        const ctx = geminiCtx();
        await dispatchOpenAICompatible(ctx);
        const request = wire(ctx);
        expect(request.messages[7].content[0].cache_control).toEqual({ type: 'ephemeral' });
        expect(request.messages[0].content).toBe('Rules');
        expect(request.messages[1].content).toBe('<summary>Old history</summary>');
        expect(JSON.stringify(request).match(/cache_control/g)).toHaveLength(1);
        expect(request.tools).toEqual(ctx.body.tools);
        expect(JSON.stringify(request)).not.toContain('private-chat-name');
        expect(request.gemini_enable_history_cache).toBeUndefined();
        expect(ctx._emitted.filter(event => event.kind === 'error')).toHaveLength(0);
    });

    test('disabled history mode preserves existing system-only behavior', async () => {
        const ctx = geminiCtx({ gemini_enable_history_cache: false });
        await dispatchOpenAICompatible(ctx);
        expect(wire(ctx).messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
        expect(wire(ctx).messages[9].content).toBe('Assistant 3');
    });

    test('short requests use the separately selected system-cache fallback', async () => {
        const ctx = geminiCtx({ messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Question' }] });
        await dispatchOpenAICompatible(ctx);
        expect(wire(ctx).messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
    });

    test('invalid policy and models known to lack cache support fail before sending a generation', async () => {
        for (const overrides of [{ gemini_cache_keep_recent_turns: 0 }, { model: 'google/gemini-unsupported' }]) {
            const ctx = geminiCtx(overrides);
            await dispatchOpenAICompatible(ctx);
            expect(wire(ctx)).toBeNull();
            expect(ctx._emitted.some(event => event.kind === 'error')).toBe(true);
        }
    });

    test('unreachable models API degrades to an unmarked request instead of failing the generation', async () => {
        const ctx = geminiCtx({
            model: 'google/gemini-unreachable-check',
            __modelsFail: true,
        });
        await dispatchOpenAICompatible(ctx);
        const request = wire(ctx);
        expect(request).not.toBeNull();
        expect(JSON.stringify(request)).not.toContain('cache_control');
        expect(ctx._emitted.filter(event => event.kind === 'error')).toHaveLength(0);
    });

    test('other OpenRouter models ignore Gemini history settings', async () => {
        const ctx = geminiCtx({ model: 'openai/gpt-test' });
        await dispatchOpenAICompatible(ctx);
        expect(JSON.stringify(wire(ctx))).not.toContain('cache_control');
    });
});

describe('dispatchOpenAICompatible', () => {
    describe('resolveOpenAI', () => {
        test('default URL + Bearer + POST /chat/completions', async () => {
            const ctx = fakeCtx({ secretMap: { api_key_openai: 'oa-key' } });
            await dispatchOpenAICompatible(ctx);

            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://api.openai.com/v1/chat/completions');
            expect(init.method).toBe('POST');
            expect(init.headers['Authorization']).toBe('Bearer oa-key');
            expect(init.headers['Content-Type']).toBe('application/json');
            expect(init.signal).toBe(ctx.signal);
        });

        test('reverse_proxy overrides base URL, proxy_password overrides secret', async () => {
            const ctx = fakeCtx({
                body: {
                    reverse_proxy: 'https://proxy.example.com/v1',
                    proxy_password: 'proxy-pw',
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://proxy.example.com/v1/chat/completions');
            expect(init.headers['Authorization']).toBe('Bearer proxy-pw');
        });

        test.each([
            ['openai', CHAT_COMPLETION_SOURCES.OPENAI, 'api_key_openai'],
            ['moonshot', CHAT_COMPLETION_SOURCES.MOONSHOT, 'api_key_moonshot'],
            ['zai', CHAT_COMPLETION_SOURCES.ZAI, 'api_key_zai'],
        ])('%s keyless reverse_proxy preserves custom/v2 verbatim and never falls back to stored secret', async (_label, source, secretKey) => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: source,
                    reverse_proxy: 'https://proxy.example/custom/v2',
                    proxy_password: '',
                },
                secretMap: { [secretKey]: 'official-secret' },
            });
            await dispatchOpenAICompatible(ctx);
            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://proxy.example/custom/v2/chat/completions');
            expect(ctx.secrets.read).not.toHaveBeenCalled();
            expect(JSON.stringify(init.headers)).not.toContain('official-secret');
        });

        test.each([
            ['openai', CHAT_COMPLETION_SOURCES.OPENAI, 'api_key_openai'],
            ['moonshot', CHAT_COMPLETION_SOURCES.MOONSHOT, 'api_key_moonshot'],
            ['zai', CHAT_COMPLETION_SOURCES.ZAI, 'api_key_zai'],
        ])('%s base_url normalizes endpoint suffix, ignores stale proxy_password, and uses saved secret', async (_label, source, secretKey) => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: source,
                    base_url: 'https://gw.example/v1/chat/completions',
                    proxy_password: 'stale-pw',
                },
                secretMap: { [secretKey]: 'saved-key' },
            });
            await dispatchOpenAICompatible(ctx);
            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://gw.example/v1/chat/completions');
            expect(init.headers['Authorization']).toBe('Bearer saved-key');
        });

        test.each([
            ['openai', CHAT_COMPLETION_SOURCES.OPENAI, 'https://local-gw.example/v1/chat/completions'],
            ['moonshot', CHAT_COMPLETION_SOURCES.MOONSHOT, 'https://local-gw.example/v1/chat/completions'],
            ['zai', CHAT_COMPLETION_SOURCES.ZAI, 'https://local-gw.example/api/paas/v4/chat/completions'],
        ])('%s keyless base_url succeeds without 400 and omits Authorization header', async (_label, source, expectedUrl) => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: source,
                    base_url: 'https://local-gw.example',
                },
                secretMap: {},
            });
            await dispatchOpenAICompatible(ctx);
            expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe(expectedUrl);
            expect('Authorization' in init.headers).toBe(false);
        });

        test.each([
            ['invalid reverse_proxy', { reverse_proxy: 'not a url' }],
            ['invalid base_url', { base_url: 'not a url' }],
        ])('%s emits 400 error without calling fetch', async (_label, urlOverride) => {
            const ctx = fakeCtx({
                body: urlOverride,
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(ctx);
            expect(ctx.fetch).not.toHaveBeenCalled();
            expect(ctx.inspection.fail).toHaveBeenCalledWith(expect.any(Error), 400);
            expect(ctx._emitted.some(e => e.kind === 'error')).toBe(true);
        });
    });

    describe('resolveWorkersai', () => {
        test('constructs per-account URL, missing account_id emits error', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.WORKERS_AI,
                    workers_ai_account_id: 'acct-123',
                },
                secretMap: { api_key_workers_ai: 'wai-key' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://api.cloudflare.com/client/v4/accounts/acct-123/ai/v1/chat/completions');

            const ctx2 = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.WORKERS_AI,
                    workers_ai_account_id: '',
                },
                secretMap: { api_key_workers_ai: 'wai-key' },
            });
            await dispatchOpenAICompatible(ctx2);
            const errs = ctx2._emitted.filter(e => e.kind === 'error');
            expect(errs.length).toBeGreaterThan(0);
            expect(errs[0].error.message).toContain('Cloudflare Workers AI Account ID is missing');
            expect(ctx2.fetch).not.toHaveBeenCalled();
        });
    });

    describe('resolveCustom', () => {
        test('honors custom_url + merges custom_include_body/headers', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    custom_url: 'http://localhost:5001/v1',
                    custom_include_body: 'foo: bar\n',
                    custom_include_headers: 'X-Custom: yes\n',
                },
                secretMap: { api_key_custom: 'c-key' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('http://localhost:5001/v1/chat/completions');
            expect(init.headers['X-Custom']).toBe('yes');
            const parsed = JSON.parse(init.body);
            expect(parsed.foo).toBe('bar');
            expect(init.headers['Authorization']).toBe('Bearer c-key');
        });

        test('CUSTOM without API key still dispatches (local server exemption)', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    custom_url: 'http://localhost:5001/v1',
                },
                secretMap: {},
            });
            await dispatchOpenAICompatible(ctx);
            expect(ctx.fetch).toHaveBeenCalledTimes(1);
            const errs = ctx._emitted.filter(e => e.kind === 'error');
            expect(errs).toHaveLength(0);
        });

        test('inspector fingerprint reflects Authorization overridden by custom_include_headers', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    custom_url: 'http://localhost:5001/v1',
                    custom_include_headers: 'Authorization: Bearer plugin-proxy-key\n',
                },
                secretMap: { api_key_custom: 'c-key' },
            });
            await dispatchOpenAICompatible(ctx);

            const [, init] = ctx.fetch.mock.calls[0];
            expect(init.headers['Authorization']).toBe('Bearer plugin-proxy-key');

            expect(ctx._attachCalls).toHaveLength(1);
            const [, attachedKey] = ctx._attachCalls[0];
            expect(attachedKey).toBe('plugin-proxy-key');
        });
    });

    describe('reasoning effort forwarding', () => {
        function wireBody(ctx) {
            return JSON.parse(ctx.fetch.mock.calls[0][1].body);
        }

        test('CUSTOM maps off to none and forwards canonical levels', async () => {
            const off = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM, custom_url: 'http://127.0.0.1:8317/v1', model: 'x', reasoning_effort: 'off' },
                secretMap: { api_key_custom: 'c-key' },
            });
            await dispatchOpenAICompatible(off);
            expect(wireBody(off).reasoning_effort).toBe('none');

            const high = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM, custom_url: 'http://127.0.0.1:8317/v1', model: 'x', reasoning_effort: 'xhigh' },
                secretMap: { api_key_custom: 'c-key' },
            });
            await dispatchOpenAICompatible(high);
            expect(wireBody(high).reasoning_effort).toBe('xhigh');
        });

        test('OPENAI maps off to none and xhigh per model', async () => {
            const off = fakeCtx({ body: { model: 'gpt-5.4', reasoning_effort: 'off' }, secretMap: { api_key_openai: 'oa-key' } });
            await dispatchOpenAICompatible(off);
            expect(wireBody(off).reasoning_effort).toBe('none');

            const xhigh = fakeCtx({ body: { model: 'gpt-5.4', reasoning_effort: 'xhigh' }, secretMap: { api_key_openai: 'oa-key' } });
            await dispatchOpenAICompatible(xhigh);
            expect(wireBody(xhigh).reasoning_effort).toBe('xhigh');
        });

        test('CUSTOM forwards resolved effort for non-OpenAI model names', async () => {
            for (const effort of ['minimal', 'low', 'medium', 'high']) {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                        custom_url: 'http://127.0.0.1:8317/v1',
                        model: 'gemini-3.8-flash-high',
                        reasoning_effort: effort,
                    },
                    secretMap: { api_key_custom: 'c-key' },
                });
                await dispatchOpenAICompatible(ctx);
                expect(wireBody(ctx).reasoning_effort).toBe(effort);
            }

            const kobold = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    custom_url: 'http://127.0.0.1:5001/v1',
                    model: 'koboldcpp/local',
                    reasoning_effort: 'minimal',
                },
                secretMap: { api_key_custom: 'c-key' },
            });
            await dispatchOpenAICompatible(kobold);
            expect(wireBody(kobold).reasoning_effort).toBe('minimal');
        });

        test('CUSTOM omits reasoning_effort when the client did not set one', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    custom_url: 'http://127.0.0.1:8317/v1',
                    model: 'gemini-3.8-flash-high',
                },
                secretMap: { api_key_custom: 'c-key' },
            });
            await dispatchOpenAICompatible(ctx);
            expect(wireBody(ctx).reasoning_effort).toBeUndefined();
        });

        test('OPENAI still drops effort for models outside the allowlist', async () => {
            const ctx = fakeCtx({
                body: {
                    model: 'gemini-3.8-flash-high',
                    reasoning_effort: 'low',
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(ctx);
            expect(wireBody(ctx).reasoning_effort).toBeUndefined();
        });

        test('OPENAI still maps allowlisted models', async () => {
            const mapped = fakeCtx({
                body: {
                    model: 'gpt-5',
                    reasoning_effort: 'min',
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(mapped);
            expect(wireBody(mapped).reasoning_effort).toBe('minimal');

            const fixed = fakeCtx({
                body: {
                    model: 'gpt-5.3-chat-latest',
                    reasoning_effort: 'high',
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(fixed);
            expect(wireBody(fixed).reasoning_effort).toBe('medium');
        });

        test('CUSTOM custom_exclude_body can still remove reasoning_effort', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    custom_url: 'http://127.0.0.1:8317/v1',
                    model: 'gemini-3.8-flash-high',
                    reasoning_effort: 'high',
                    custom_exclude_body: 'reasoning_effort: true\n',
                },
                secretMap: { api_key_custom: 'c-key' },
            });
            await dispatchOpenAICompatible(ctx);
            expect(wireBody(ctx).reasoning_effort).toBeUndefined();
        });
    });

    describe('passthrough aggregator reasoning mapping', () => {
        function wireBody(ctx) {
            return JSON.parse(ctx.fetch.mock.calls[0][1].body);
        }
        function providerCtx(source, secretMap, extra = {}) {
            return fakeCtx({ body: { chat_completion_source: source, ...extra }, secretMap });
        }

        test('PERPLEXITY off→none, high→high, auto omitted', async () => {
            const off = providerCtx(CHAT_COMPLETION_SOURCES.PERPLEXITY, { api_key_perplexity: 'pk' }, { reasoning_effort: 'off' });
            await dispatchOpenAICompatible(off);
            expect(wireBody(off).reasoning_effort).toBe('none');

            const high = providerCtx(CHAT_COMPLETION_SOURCES.PERPLEXITY, { api_key_perplexity: 'pk' }, { reasoning_effort: 'high' });
            await dispatchOpenAICompatible(high);
            expect(wireBody(high).reasoning_effort).toBe('high');

            const auto = providerCtx(CHAT_COMPLETION_SOURCES.PERPLEXITY, { api_key_perplexity: 'pk' }, { reasoning_effort: 'auto' });
            await dispatchOpenAICompatible(auto);
            expect(wireBody(auto).reasoning_effort).toBeUndefined();
        });

        test('FIREWORKS off→none, high→high, auto omitted', async () => {
            const off = providerCtx(CHAT_COMPLETION_SOURCES.FIREWORKS, { api_key_fireworks: 'fk' }, { reasoning_effort: 'off' });
            await dispatchOpenAICompatible(off);
            expect(wireBody(off).reasoning_effort).toBe('none');

            const high = providerCtx(CHAT_COMPLETION_SOURCES.FIREWORKS, { api_key_fireworks: 'fk' }, { reasoning_effort: 'high' });
            await dispatchOpenAICompatible(high);
            expect(wireBody(high).reasoning_effort).toBe('high');

            const auto = providerCtx(CHAT_COMPLETION_SOURCES.FIREWORKS, { api_key_fireworks: 'fk' }, { reasoning_effort: 'auto' });
            await dispatchOpenAICompatible(auto);
            expect(wireBody(auto).reasoning_effort).toBeUndefined();
        });

        test('NANOGPT maps effort and include_reasoning to the reasoning object', async () => {
            const off = providerCtx(CHAT_COMPLETION_SOURCES.NANOGPT, { api_key_nanogpt: 'nk' }, { reasoning_effort: 'off', include_reasoning: true });
            await dispatchOpenAICompatible(off);
            expect(wireBody(off).reasoning).toEqual({ effort: 'none' });

            const high = providerCtx(CHAT_COMPLETION_SOURCES.NANOGPT, { api_key_nanogpt: 'nk' }, { reasoning_effort: 'high', include_reasoning: true });
            await dispatchOpenAICompatible(high);
            expect(wireBody(high).reasoning).toEqual({ effort: 'high' });

            const auto = providerCtx(CHAT_COMPLETION_SOURCES.NANOGPT, { api_key_nanogpt: 'nk' }, { reasoning_effort: 'auto', include_reasoning: true });
            await dispatchOpenAICompatible(auto);
            expect(wireBody(auto).reasoning).toBeUndefined();

            const excluded = providerCtx(CHAT_COMPLETION_SOURCES.NANOGPT, { api_key_nanogpt: 'nk' }, { reasoning_effort: 'high', include_reasoning: false });
            await dispatchOpenAICompatible(excluded);
            expect(wireBody(excluded).reasoning.exclude).toBe(true);
        });

        test('POLLINATIONS off→none, high→high, auto omitted (authenticated branch)', async () => {
            const off = providerCtx(CHAT_COMPLETION_SOURCES.POLLINATIONS, { api_key_pollinations: 'pk' }, { reasoning_effort: 'off' });
            await dispatchOpenAICompatible(off);
            expect(wireBody(off).reasoning_effort).toBe('none');

            const high = providerCtx(CHAT_COMPLETION_SOURCES.POLLINATIONS, { api_key_pollinations: 'pk' }, { reasoning_effort: 'high' });
            await dispatchOpenAICompatible(high);
            expect(wireBody(high).reasoning_effort).toBe('high');

            const auto = providerCtx(CHAT_COMPLETION_SOURCES.POLLINATIONS, { api_key_pollinations: 'pk' }, { reasoning_effort: 'auto' });
            await dispatchOpenAICompatible(auto);
            expect(wireBody(auto).reasoning_effort).toBeUndefined();
        });

        test('WORKERS_AI off→none, high→high, auto omitted', async () => {
            const base = { workers_ai_account_id: 'acct-1' };
            const off = providerCtx(CHAT_COMPLETION_SOURCES.WORKERS_AI, { api_key_workers_ai: 'wk' }, { ...base, reasoning_effort: 'off' });
            await dispatchOpenAICompatible(off);
            expect(wireBody(off).reasoning_effort).toBe('none');

            const high = providerCtx(CHAT_COMPLETION_SOURCES.WORKERS_AI, { api_key_workers_ai: 'wk' }, { ...base, reasoning_effort: 'high' });
            await dispatchOpenAICompatible(high);
            expect(wireBody(high).reasoning_effort).toBe('high');

            const auto = providerCtx(CHAT_COMPLETION_SOURCES.WORKERS_AI, { api_key_workers_ai: 'wk' }, { ...base, reasoning_effort: 'auto' });
            await dispatchOpenAICompatible(auto);
            expect(wireBody(auto).reasoning_effort).toBeUndefined();
        });

        test('GROQ maps qwen3-32b to none/default, qwen3.8 to levels, gpt-oss to levels, and strips penalties', async () => {
            const offUnknown = providerCtx(CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'gk' }, { reasoning_effort: 'off', presence_penalty: 0, frequency_penalty: 0 });
            await dispatchOpenAICompatible(offUnknown);
            expect(wireBody(offUnknown).reasoning_format).toBe('hidden');
            expect(wireBody(offUnknown).reasoning_effort).toBeUndefined();
            expect('presence_penalty' in wireBody(offUnknown)).toBe(false);
            expect('frequency_penalty' in wireBody(offUnknown)).toBe(false);

            const qwen3High = providerCtx(CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'gk' }, { model: 'qwen/qwen3-32b', reasoning_effort: 'high' });
            await dispatchOpenAICompatible(qwen3High);
            expect(wireBody(qwen3High).reasoning_effort).toBe('default');
            expect(wireBody(qwen3High).reasoning_format).toBeUndefined();

            const qwen3Off = providerCtx(CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'gk' }, { model: 'qwen/qwen3-32b', reasoning_effort: 'off' });
            await dispatchOpenAICompatible(qwen3Off);
            expect(wireBody(qwen3Off).reasoning_effort).toBe('none');
            expect(wireBody(qwen3Off).reasoning_format).toBeUndefined();

            const qwen38High = providerCtx(CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'gk' }, { model: 'qwen/qwen3.8-27b', reasoning_effort: 'high' });
            await dispatchOpenAICompatible(qwen38High);
            expect(wireBody(qwen38High).reasoning_effort).toBe('high');

            const gptOssHigh = providerCtx(CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'gk' }, { model: 'openai/gpt-oss-120b', reasoning_effort: 'high' });
            await dispatchOpenAICompatible(gptOssHigh);
            expect(wireBody(gptOssHigh).reasoning_effort).toBe('high');

            const auto = providerCtx(CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'gk' }, { reasoning_effort: 'auto' });
            await dispatchOpenAICompatible(auto);
            expect(wireBody(auto).reasoning_effort).toBeUndefined();
            expect(wireBody(auto).reasoning_format).toBeUndefined();
        });

        test('GROQ drops reasoning params on models outside the Qwen3 / GPT-OSS families', async () => {
            const llama = providerCtx(CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'gk' }, { model: 'llama-3.3-70b-versatile', reasoning_effort: 'high' });
            await dispatchOpenAICompatible(llama);
            expect(wireBody(llama).reasoning_effort).toBeUndefined();

            const gptOss = providerCtx(CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'gk' }, { model: 'openai/gpt-oss-120b', reasoning_effort: 'off' });
            await dispatchOpenAICompatible(gptOss);
            expect(wireBody(gptOss).reasoning_format).toBeUndefined();
            expect(wireBody(gptOss).reasoning_effort).toBeUndefined();
        });
    });

    test('non-streaming: emits chunk with JSON body then end', async () => {
        const ctx = fakeCtx({ secretMap: { api_key_openai: 'oa-key' } });
        await dispatchOpenAICompatible(ctx);
        const kinds = ctx._emitted.map(e => e.kind);
        expect(kinds).toContain('chunk');
        expect(kinds[kinds.length - 1]).toBe('end');
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const parsed = JSON.parse(Buffer.from(chunks[0].data).toString('utf8'));
        expect(parsed.choices[0].message.content).toBe('hello back');
    });

    test('streaming: forwards SSE chunks verbatim then end', async () => {
        const sseBody =
            'data: {"choices":[{"delta":{"content":"he"}}]}\n\n' +
            'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n' +
            'data: [DONE]\n\n';
        const ctx = fakeCtx({
            body: { stream: true },
            secretMap: { api_key_openai: 'oa-key' },
            onFetch: jest.fn(async () => new Response(sseBody, {
                status: 200, headers: { 'content-type': 'text/event-stream' },
            })),
        });
        await dispatchOpenAICompatible(ctx);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks.length).toBeGreaterThan(0);
        const decoded = chunks.map(c => Buffer.from(c.data).toString('utf8')).join('');
        expect(decoded).toContain('"content":"he"');
        expect(decoded).toContain('[DONE]');
        expect(ctx._emitted[ctx._emitted.length - 1].kind).toBe('end');
    });

    test('upstream non-2xx: surfaces status+body via head+chunk+end (no emit.error)', async () => {
        const ctx = fakeCtx({
            secretMap: { api_key_openai: 'oa-key' },
            onFetch: jest.fn(async () => new Response('{"error":{"message":"bad key"}}', {
                status: 401, headers: { 'content-type': 'application/json' },
            })),
        });
        await dispatchOpenAICompatible(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs).toHaveLength(0);

        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(401);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        expect(new TextDecoder().decode(chunks[0].data)).toBe('{"error":{"message":"bad key"}}');

        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.fail).toHaveBeenCalled();
    });

    test('missing apiKey (OPENAI, no proxy/base): emits error, no fetch', async () => {
        const ctx = fakeCtx({ secretMap: {} });
        await dispatchOpenAICompatible(ctx);
        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
        expect(errs[0].error.message).toContain('OpenAI API key is missing');
        expect(ctx.fetch).not.toHaveBeenCalled();
        expect(ctx.inspection.fail).toHaveBeenCalled();
    });

    test('ctx.signal abort: emits error, no chunk', async () => {
        const ac = new AbortController();
        const ctx = fakeCtx({
            signal: ac.signal,
            secretMap: { api_key_openai: 'oa-key' },
            onFetch: jest.fn((url, init) => new Promise((_, reject) => {
                init.signal.addEventListener('abort', () => {
                    const err = new Error('The user aborted a request.');
                    err.name = 'AbortError';
                    reject(err);
                });
            })),
        });
        const p = dispatchOpenAICompatible(ctx);
        setImmediate(() => ac.abort());
        await p;
        expect(ctx._emitted.filter(e => e.kind === 'chunk')).toHaveLength(0);
        expect(ctx._emitted.filter(e => e.kind === 'error').length).toBeGreaterThan(0);
    });

    test('unsupported source: emits error, no fetch', async () => {
        const ctx = fakeCtx({ body: { chat_completion_source: 'not-a-real-source' } });
        await dispatchOpenAICompatible(ctx);
        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs.length).toBeGreaterThan(0);
        expect(errs[0].error.message).toContain('unsupported source');
        expect(ctx.fetch).not.toHaveBeenCalled();
    });

    // Per-provider URL/key smoke tests.
    describe('per-provider URL/key smoke', () => {
        test('PERPLEXITY', async () => {
            const ctx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.PERPLEXITY },
                secretMap: { api_key_perplexity: 'pk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://api.perplexity.ai/chat/completions');
            expect(init.headers['Authorization']).toBe('Bearer pk');
        });

        test('GROQ', async () => {
            const ctx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.GROQ },
                secretMap: { api_key_groq: 'gk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://api.groq.com/openai/v1/chat/completions');
            expect(init.headers['Authorization']).toBe('Bearer gk');
        });

        test('FIREWORKS', async () => {
            const ctx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.FIREWORKS },
                secretMap: { api_key_fireworks: 'fk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://api.fireworks.ai/inference/v1/chat/completions');
        });

        test('NANOGPT + custom headers (X-Provider, X-Billing-Mode)', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.NANOGPT,
                    nanogpt_provider: 'anthropic',
                    nanogpt_payg_override: true,
                },
                secretMap: { api_key_nanogpt: 'nk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://nano-gpt.com/api/v1/chat/completions');
            expect(init.headers['X-Provider']).toBe('anthropic');
            expect(init.headers['X-Billing-Mode']).toBe('paygo');
            const parsed = JSON.parse(init.body);
            expect(parsed.billing_mode).toBe('paygo');
        });

        test('POLLINATIONS reads SECRET_KEYS.POLLINATIONS via ctx.secrets.read without manual secretId option', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.POLLINATIONS,
                    secret_id: 'user-scoped-id',
                },
                secretMap: { api_key_pollinations: 'pk-secret' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://gen.pollinations.ai/v1/chat/completions');
            expect(init.headers['Authorization']).toBe('Bearer pk-secret');
            expect(ctx.secrets.read).toHaveBeenCalledWith(SECRET_KEYS.POLLINATIONS);
        });

        test('POLLINATIONS and WORKERS_AI resolve non-active secret_id strictly via real DispatchContext', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-oai-compat-secret-'));
            try {
                const directories = { root: tmpDir, backups: tmpDir };
                const manager = new SecretManager(directories);
                const nonActivePollId = manager.writeSecret(SECRET_KEYS.POLLINATIONS, 'poll-slot-one', 'Poll One');
                manager.writeSecret(SECRET_KEYS.POLLINATIONS, 'poll-slot-active', 'Poll Active');
                const nonActiveWorkersId = manager.writeSecret(SECRET_KEYS.WORKERS_AI, 'workers-slot-one', 'Workers One');
                manager.writeSecret(SECRET_KEYS.WORKERS_AI, 'workers-slot-active', 'Workers Active');

                const pollFetch = jest.fn(async () => new Response(JSON.stringify({
                    id: 'p1', choices: [{ message: { role: 'assistant', content: 'ok' } }],
                }), { status: 200, headers: { 'content-type': 'application/json' } }));
                const pollCtx = {
                    ...createDispatchContext({
                        request: {
                            body: {
                                chat_completion_source: CHAT_COMPLETION_SOURCES.POLLINATIONS,
                                model: 'openai',
                                messages: [{ role: 'user', content: 'hi' }],
                                secret_id: nonActivePollId,
                            },
                            user: { handle: 'alice', directories, profile: { handle: 'alice' } },
                            headers: {},
                        },
                        abortController: new AbortController(),
                        onEmit: () => {},
                    }),
                    fetch: pollFetch,
                };
                await dispatchOpenAICompatible(pollCtx);
                expect(pollFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer poll-slot-one');

                const workersFetch = jest.fn(async () => new Response(JSON.stringify({
                    id: 'w1', choices: [{ message: { role: 'assistant', content: 'ok' } }],
                }), { status: 200, headers: { 'content-type': 'application/json' } }));
                const workersCtx = {
                    ...createDispatchContext({
                        request: {
                            body: {
                                chat_completion_source: CHAT_COMPLETION_SOURCES.WORKERS_AI,
                                workers_ai_account_id: 'acct-1',
                                model: '@cf/meta/llama-3',
                                messages: [{ role: 'user', content: 'hi' }],
                                secret_id: nonActiveWorkersId,
                            },
                            user: { handle: 'alice', directories, profile: { handle: 'alice' } },
                            headers: {},
                        },
                        abortController: new AbortController(),
                        onEmit: () => {},
                    }),
                    fetch: workersFetch,
                };
                await dispatchOpenAICompatible(workersCtx);
                expect(workersFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer workers-slot-one');

                const missingEmitted = [];
                const missingFetch = jest.fn();
                const missingCtx = {
                    ...createDispatchContext({
                        request: {
                            body: {
                                chat_completion_source: CHAT_COMPLETION_SOURCES.POLLINATIONS,
                                model: 'openai',
                                messages: [{ role: 'user', content: 'hi' }],
                                secret_id: 'deleted-poll-id',
                            },
                            user: { handle: 'alice', directories, profile: { handle: 'alice' } },
                            headers: {},
                        },
                        abortController: new AbortController(),
                        onEmit: (event) => missingEmitted.push(event),
                    }),
                    fetch: missingFetch,
                };
                missingCtx.inspection.fail = jest.fn();
                await dispatchOpenAICompatible(missingCtx);
                expect(missingFetch).not.toHaveBeenCalled();
                expect(missingEmitted.find(e => e.kind === 'error')?.data).toMatchObject({
                    status: 400,
                    code: 'secret_not_found',
                });
                expect(missingCtx.inspection.fail).toHaveBeenCalledWith(expect.any(SecretResolutionError), 400);
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        test('MOONSHOT (reverse_proxy honored with proxy_password)', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                    reverse_proxy: 'https://moonshot-proxy.example.com/v1',
                    proxy_password: 'mpw',
                },
                secretMap: { api_key_moonshot: 'mk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toContain('moonshot-proxy.example.com');
            expect(String(url)).toContain('/chat/completions');
            expect(init.headers['Authorization']).toBe('Bearer mpw');
            expect(ctx.secrets.read).not.toHaveBeenCalled();
        });

        test('MOONSHOT renames assistant `reasoning` to `reasoning_content` on wire', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                    model: 'kimi-k2.6',
                    messages: [
                        { role: 'user', content: 'q1' },
                        { role: 'assistant', content: 'a1', reasoning: 'think about q1' },
                        { role: 'user', content: 'q2' },
                    ],
                },
                secretMap: { api_key_moonshot: 'mk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [, init] = ctx.fetch.mock.calls[0];
            const wireBody = JSON.parse(init.body);
            const assistantMsg = wireBody.messages.find(m => m.role === 'assistant');
            expect(assistantMsg.reasoning_content).toBe('think about q1');
            expect(assistantMsg).not.toHaveProperty('reasoning');
        });

        test('MOONSHOT preserves pre-existing reasoning_content unchanged', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                    model: 'kimi-k2.6',
                    messages: [
                        { role: 'user', content: 'q' },
                        { role: 'assistant', content: 'a', reasoning: 'stray', reasoning_content: 'authoritative' },
                    ],
                },
                secretMap: { api_key_moonshot: 'mk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [, init] = ctx.fetch.mock.calls[0];
            const wireBody = JSON.parse(init.body);
            const assistantMsg = wireBody.messages.find(m => m.role === 'assistant');
            expect(assistantMsg.reasoning_content).toBe('authoritative');
            expect(assistantMsg.reasoning).toBeUndefined();
        });

        test('MOONSHOT does not add reasoning_content when reasoning is absent or empty', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                    model: 'kimi-k2.6',
                    messages: [
                        { role: 'user', content: 'q1' },
                        { role: 'assistant', content: 'no thinking here' },
                        { role: 'user', content: 'q2' },
                        { role: 'assistant', content: 'empty string reasoning', reasoning: '' },
                    ],
                },
                secretMap: { api_key_moonshot: 'mk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [, init] = ctx.fetch.mock.calls[0];
            const wireBody = JSON.parse(init.body);
            for (const m of wireBody.messages.filter(x => x.role === 'assistant')) {
                expect(m).not.toHaveProperty('reasoning_content');
            }
        });

        describe('moonshot partial prefill', () => {
            test('appends assistant partial message with name when last message is not assistant', async () => {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: [
                            { role: 'system', content: 's' },
                            { role: 'user', content: 'u' },
                        ],
                        kimi_partial: true,
                        kimi_partial_content: 'Her reply begins thus:',
                        kimi_partial_name: 'Seraphina',
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx);
                const [, init] = ctx.fetch.mock.calls[0];
                const wireBody = JSON.parse(init.body);
                expect(wireBody.messages).toHaveLength(3);
                expect(wireBody.messages[1].role).toBe('user');
                expect(wireBody.messages[2]).toEqual({
                    role: 'assistant',
                    content: 'Her reply begins thus:',
                    partial: true,
                    name: 'Seraphina',
                });
            });

            test('appends assistant partial with empty content and no name when name omitted', async () => {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: [
                            { role: 'system', content: 's' },
                            { role: 'user', content: 'u' },
                        ],
                        kimi_partial: true,
                        kimi_partial_content: '',
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx);
                const [, init] = ctx.fetch.mock.calls[0];
                const wireBody = JSON.parse(init.body);
                const last = wireBody.messages[wireBody.messages.length - 1];
                expect(last.content).toBe('');
                expect(last.partial).toBe(true);
                expect(last).not.toHaveProperty('name');
            });

            test('merges prefix into trailing assistant and drops name', async () => {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: [
                            { role: 'system', content: 's' },
                            { role: 'user', content: 'u' },
                            { role: 'assistant', content: 'Once upon' },
                        ],
                        kimi_partial: true,
                        kimi_partial_content: ' a time',
                        kimi_partial_name: 'ignored',
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx);
                const [, init] = ctx.fetch.mock.calls[0];
                const wireBody = JSON.parse(init.body);
                expect(wireBody.messages).toHaveLength(3);
                const last = wireBody.messages[wireBody.messages.length - 1];
                expect(last.content).toBe('Once upon a time');
                expect(last.partial).toBe(true);
                expect(last).not.toHaveProperty('name');
            });

            test('merges prefix into trailing assistant with null content', async () => {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: [
                            { role: 'user', content: 'u' },
                            { role: 'assistant', content: null },
                        ],
                        kimi_partial: true,
                        kimi_partial_content: 'goes on',
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx);
                const [, init] = ctx.fetch.mock.calls[0];
                const wireBody = JSON.parse(init.body);
                const last = wireBody.messages[wireBody.messages.length - 1];
                expect(last.content).toBe('goes on');
                expect(last.partial).toBe(true);
            });

            test('leaves messages untouched when tools are involved', async () => {
                const toolCallsMessages = [
                    { role: 'user', content: 'u' },
                    {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
                    },
                ];
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: toolCallsMessages,
                        kimi_partial: true,
                        kimi_partial_content: 'Her reply begins thus:',
                        kimi_partial_name: 'Seraphina',
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx);
                const [, init] = ctx.fetch.mock.calls[0];
                const wireBody = JSON.parse(init.body);
                expect(wireBody.messages).toEqual([
                    { role: 'user', content: 'u' },
                    {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
                    },
                ]);

                const toolRoleMessages = [
                    { role: 'user', content: 'u' },
                    { role: 'assistant', content: 'a', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
                    { role: 'tool', tool_call_id: 'c1', content: 'r' },
                ];
                const ctx2 = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: toolRoleMessages,
                        kimi_partial: true,
                        kimi_partial_content: 'Her reply begins thus:',
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx2);
                const [, init2] = ctx2.fetch.mock.calls[0];
                const wireBody2 = JSON.parse(init2.body);
                expect(wireBody2.messages).toHaveLength(3);
                expect(wireBody2.messages.some(m => 'partial' in m)).toBe(false);
            });

            test('json_schema takes priority over kimi_partial', async () => {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: [
                            { role: 'system', content: 's' },
                            { role: 'user', content: 'u' },
                        ],
                        json_schema: {
                            value: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
                            name: 'answer',
                            strict: true,
                        },
                        kimi_partial: true,
                        kimi_partial_content: 'Her reply begins thus:',
                        kimi_partial_name: 'Seraphina',
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx);
                const [, init] = ctx.fetch.mock.calls[0];
                const wireBody = JSON.parse(init.body);
                expect(wireBody.response_format).toEqual({ type: 'json_object' });
                expect(wireBody.messages).toHaveLength(3);
                const last = wireBody.messages[wireBody.messages.length - 1];
                expect(last.role).toBe('user');
                expect(last.content).toContain('JSON schema for the response:');
                expect(wireBody.messages.some(m => 'partial' in m)).toBe(false);
            });

            test('falls back to legacy addAssistantPrefix when kimi_partial is absent or false', async () => {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: [
                            { role: 'user', content: 'u' },
                            { role: 'assistant', content: 'a' },
                        ],
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx);
                const [, init] = ctx.fetch.mock.calls[0];
                const wireBody = JSON.parse(init.body);
                expect(wireBody.messages).toHaveLength(2);
                expect(wireBody.messages[1].partial).toBe(true);

                const ctx2 = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.6',
                        messages: [
                            { role: 'system', content: 's' },
                            { role: 'user', content: 'u' },
                        ],
                        kimi_partial: false,
                        kimi_partial_content: 'Her reply begins thus:',
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx2);
                const [, init2] = ctx2.fetch.mock.calls[0];
                const wireBody2 = JSON.parse(init2.body);
                expect(wireBody2.messages).toHaveLength(2);
                expect(wireBody2.messages.some(m => m.role === 'assistant')).toBe(false);
            });

            test('does not attach partial:true via addAssistantPrefix when tools are enabled', async () => {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        model: 'kimi-k2.5',
                        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
                        messages: [
                            { role: 'user', content: 'hi' },
                            { role: 'assistant', content: 'prefill' },
                        ],
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
                await dispatchOpenAICompatible(ctx);
                const wireBody = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(wireBody.messages[1].partial).toBeUndefined();
            });
        });

        describe('moonshot reasoning params by model', () => {
            function moonshotCtx(overrides = {}) {
                return fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                        messages: [
                            { role: 'system', content: 's' },
                            { role: 'user', content: 'u' },
                        ],
                        ...overrides,
                    },
                    secretMap: { api_key_moonshot: 'mk' },
                });
            }
            function wireBody(ctx) {
                const [url, init] = ctx.fetch.mock.calls[0];
                expect(String(url)).toContain('api.moonshot.ai');
                return JSON.parse(init.body);
            }

            test('kimi-k3 forwards reasoning_effort as top-level field, no thinking object', async () => {
                const ctx = moonshotCtx({ model: 'kimi-k3', reasoning_effort: 'low' });
                await dispatchOpenAICompatible(ctx);
                const body = wireBody(ctx);
                expect(body.reasoning_effort).toBe('low');
                expect(body.thinking).toBeUndefined();
            });

            test('vendor-prefixed model ids resolve to the same Kimi family', async () => {
                for (const model of ['moonshotai/kimi-k3', 'moonshot/kimi-k3']) {
                    const ctx = moonshotCtx({ model, reasoning_effort: 'low' });
                    await dispatchOpenAICompatible(ctx);
                    const body = wireBody(ctx);
                    expect(body.reasoning_effort).toBe('low');
                    expect(body.thinking).toBeUndefined();
                }

                const k26Ctx = moonshotCtx({ model: 'moonshotai/kimi-k2.6', reasoning_effort: 'high' });
                await dispatchOpenAICompatible(k26Ctx);
                expect(wireBody(k26Ctx).thinking).toEqual({ type: 'enabled', keep: 'all' });

                const k27Ctx = moonshotCtx({ model: 'moonshot/kimi-k2.7-code-highspeed' });
                await dispatchOpenAICompatible(k27Ctx);
                expect(wireBody(k27Ctx).thinking).toEqual({ type: 'enabled' });
            });

            test('kimi-k3 maps canonical efforts: minimal/low→low, medium/high/xhigh→high, max→max, off/auto omitted', async () => {
                for (const [effort, expected] of [
                    ['minimal', 'low'], ['low', 'low'],
                    ['medium', 'high'], ['high', 'high'],
                    ['xhigh', 'high'], ['max', 'max'],
                ]) {
                    const ctx = moonshotCtx({ model: 'kimi-k3', reasoning_effort: effort });
                    await dispatchOpenAICompatible(ctx);
                    expect(wireBody(ctx).reasoning_effort).toBe(expected);
                }
                for (const effort of ['auto', 'off']) {
                    const ctx = moonshotCtx({ model: 'kimi-k3', reasoning_effort: effort });
                    await dispatchOpenAICompatible(ctx);
                    expect(wireBody(ctx).reasoning_effort).toBeUndefined();
                }
            });

            test('kimi-k2.6 maps off→disabled, other efforts→enabled, absent/auto→enabled', async () => {
                const disabledCtx = moonshotCtx({ model: 'kimi-k2.6', reasoning_effort: 'off' });
                await dispatchOpenAICompatible(disabledCtx);
                expect(wireBody(disabledCtx).thinking).toEqual({ type: 'disabled', keep: 'all' });

                for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
                    const enabledCtx = moonshotCtx({ model: 'kimi-k2.6', reasoning_effort: effort });
                    await dispatchOpenAICompatible(enabledCtx);
                    expect(wireBody(enabledCtx).thinking).toEqual({ type: 'enabled', keep: 'all' });
                }

                const autoCtx = moonshotCtx({ model: 'kimi-k2.6', reasoning_effort: 'auto' });
                await dispatchOpenAICompatible(autoCtx);
                expect(wireBody(autoCtx).thinking).toEqual({ type: 'enabled', keep: 'all' });

                const absentCtx = moonshotCtx({ model: 'kimi-k2.6' });
                await dispatchOpenAICompatible(absentCtx);
                expect(wireBody(absentCtx).thinking).toEqual({ type: 'enabled', keep: 'all' });
            });

            test('kimi-k2.7-code sends thinking enabled for auto/levels, nothing for off', async () => {
                for (const effort of ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
                    const withEffort = moonshotCtx({ model: 'kimi-k2.7-code', reasoning_effort: effort });
                    await dispatchOpenAICompatible(withEffort);
                    expect(wireBody(withEffort).thinking).toEqual({ type: 'enabled' });
                }

                const withoutEffort = moonshotCtx({ model: 'kimi-k2.7-code' });
                await dispatchOpenAICompatible(withoutEffort);
                expect(wireBody(withoutEffort).thinking).toEqual({ type: 'enabled' });

                const offCtx = moonshotCtx({ model: 'kimi-k2.7-code', reasoning_effort: 'off' });
                await dispatchOpenAICompatible(offCtx);
                expect(wireBody(offCtx).thinking).toBeUndefined();
            });

            test('unknown/non-kimi-thinking model gets no reasoning params', async () => {
                const ctx = moonshotCtx({ model: 'kimi-latest', reasoning_effort: 'high' });
                await dispatchOpenAICompatible(ctx);
                const body = wireBody(ctx);
                expect(body.reasoning_effort).toBeUndefined();
                expect(body.thinking).toBeUndefined();
            });

            test('kimi-k2.5 toggles thinking and MOONSHOT strips fixed sampling params on backend', async () => {
                const offCtx = moonshotCtx({
                    model: 'kimi-k2.5',
                    reasoning_effort: 'off',
                    temperature: 0.7,
                    top_p: 0.9,
                    presence_penalty: 0,
                    frequency_penalty: 0,
                    n: 2,
                });
                await dispatchOpenAICompatible(offCtx);
                const offBody = wireBody(offCtx);
                expect(offBody.thinking).toEqual({ type: 'disabled' });
                expect('temperature' in offBody).toBe(false);
                expect('top_p' in offBody).toBe(false);
                expect('presence_penalty' in offBody).toBe(false);
                expect('frequency_penalty' in offBody).toBe(false);
                expect('n' in offBody).toBe(false);

                const highCtx = moonshotCtx({ model: 'moonshotai/kimi-k2.5', reasoning_effort: 'high' });
                await dispatchOpenAICompatible(highCtx);
                expect(wireBody(highCtx).thinking).toEqual({ type: 'enabled' });
            });
        });

        test('ZAI (adds Accept-Language, chooses common URL by default)', async () => {
            const ctx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toContain('api.z.ai/api/paas/v4');
            expect(init.headers['Accept-Language']).toBe('en-US,en');
            expect(init.headers['Authorization']).toBe('Bearer zk');
        });

        test('SILICONFLOW (default endpoint = COM, CN endpoint honored)', async () => {
            const ctx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.SILICONFLOW },
                secretMap: { api_key_siliconflow: 'sk' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://api.siliconflow.com/v1/chat/completions');

            const ctx2 = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.SILICONFLOW,
                    siliconflow_endpoint: 'cn',
                },
                secretMap: { api_key_siliconflow: 'sk' },
            });
            await dispatchOpenAICompatible(ctx2);
            const [url2] = ctx2.fetch.mock.calls[0];
            expect(String(url2)).toBe('https://api.siliconflow.cn/v1/chat/completions');
        });

        test('ZAI reasoning_effort toggles thinking and forwards the level, auto omitted', async () => {
            const offCtx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI, reasoning_effort: 'off' },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(offCtx);
            const offBody = JSON.parse(offCtx.fetch.mock.calls[0][1].body);
            expect(offBody.thinking).toEqual({ type: 'disabled' });
            expect(offBody.reasoning_effort).toBeUndefined();

            const highCtx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI, reasoning_effort: 'high' },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(highCtx);
            const highBody = JSON.parse(highCtx.fetch.mock.calls[0][1].body);
            expect(highBody.thinking).toEqual({ type: 'enabled' });
            expect(highBody.reasoning_effort).toBe('high');

            const lowCtx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI, reasoning_effort: 'low' },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(lowCtx);
            expect(JSON.parse(lowCtx.fetch.mock.calls[0][1].body).reasoning_effort).toBe('low');

            const maxCtx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI, reasoning_effort: 'max' },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(maxCtx);
            expect(JSON.parse(maxCtx.fetch.mock.calls[0][1].body).reasoning_effort).toBe('max');

            const autoCtx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI, reasoning_effort: 'auto' },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(autoCtx);
            const autoBody = JSON.parse(autoCtx.fetch.mock.calls[0][1].body);
            expect(autoBody.thinking).toBeUndefined();
            expect(autoBody.reasoning_effort).toBeUndefined();
        });

        test('SILICONFLOW reasoning_effort toggles enable_thinking, auto omitted', async () => {
            const offCtx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.SILICONFLOW, reasoning_effort: 'off' },
                secretMap: { api_key_siliconflow: 'sk' },
            });
            await dispatchOpenAICompatible(offCtx);
            expect(JSON.parse(offCtx.fetch.mock.calls[0][1].body).enable_thinking).toBe(false);

            const highCtx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.SILICONFLOW, reasoning_effort: 'high' },
                secretMap: { api_key_siliconflow: 'sk' },
            });
            await dispatchOpenAICompatible(highCtx);
            expect(JSON.parse(highCtx.fetch.mock.calls[0][1].body).enable_thinking).toBe(true);

            const autoCtx = fakeCtx({
                body: { chat_completion_source: CHAT_COMPLETION_SOURCES.SILICONFLOW, reasoning_effort: 'auto' },
                secretMap: { api_key_siliconflow: 'sk' },
            });
            await dispatchOpenAICompatible(autoCtx);
            expect(JSON.parse(autoCtx.fetch.mock.calls[0][1].body).enable_thinking).toBeUndefined();
        });

        test('OPENROUTER (URL, OPENROUTER_HEADERS present, transforms honored)', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.OPENROUTER,
                    model: 'openai/gpt-4o',
                    middleout: 'off',
                },
                secretMap: { api_key_openrouter: 'ok' },
            });
            await dispatchOpenAICompatible(ctx);
            const [url, init] = ctx.fetch.mock.calls[0];
            expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
            expect(init.headers['Authorization']).toBe('Bearer ok');
            // OPENROUTER_HEADERS include HTTP-Referer / X-Title.
            expect(init.headers['HTTP-Referer'] || init.headers['X-Title']).toBeDefined();
            const parsed = JSON.parse(init.body);
            expect(parsed.transforms).toEqual([]);
        });

        test('OPENAI streaming chat sets stream_options.include_usage=true; gpt-6.1-sol maps off->low and rejects Chat tools', async () => {
            const streamCtx = fakeCtx({
                body: { model: 'gpt-5.4', stream: true },
                secretMap: { api_key_openai: 'oa-key' },
                onFetch: jest.fn(async () => new Response('data: [DONE]\n\n', {
                    status: 200,
                    headers: { 'content-type': 'text/event-stream' },
                })),
            });
            await dispatchOpenAICompatible(streamCtx);
            const streamSent = JSON.parse(streamCtx.fetch.mock.calls[0][1].body);
            expect(streamSent.stream_options).toEqual({ include_usage: true });

            const solEffortCtx = fakeCtx({
                body: { model: 'gpt-6.1-sol', reasoning_effort: 'off' },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(solEffortCtx);
            const solSent = JSON.parse(solEffortCtx.fetch.mock.calls[0][1].body);
            expect(solSent.reasoning_effort).toBe('low');

            for (const model of ['gpt-6-astra', 'gpt-6.1-sol']) {
                const conflictCtx = fakeCtx({
                    body: {
                        model,
                        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
                    },
                    secretMap: { api_key_openai: 'oa-key' },
                });
                await dispatchOpenAICompatible(conflictCtx);
                expect(conflictCtx.fetch).not.toHaveBeenCalled();
                expect(conflictCtx._emitted.find(e => e.kind === 'head')?.data.status).toBe(400);
                const payload = JSON.parse(new TextDecoder().decode(conflictCtx._emitted.find(e => e.kind === 'chunk').data));
                expect(payload.error.code).toBe('openai_chat_tools_require_responses');
                expect(payload.error.non_retryable).toBe(true);
            }
        });

        test('strips internal cross-protocol replay metadata fields from outgoing Chat Completions messages', async () => {
            const ctx = fakeCtx({
                body: {
                    model: 'gpt-4o',
                    messages: [
                        { role: 'user', content: 'hi' },
                        {
                            role: 'assistant',
                            content: 'hello',
                            native_parts: [{ text: 'hello' }],
                            native_content_blocks: [{ type: 'text', text: 'hello' }],
                            responses_output_items: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
                            reasoning_blocks: [{ type: 'thinking', thinking: 't', signature: 's' }],
                        },
                    ],
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(ctx);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            const assistant = sent.messages[1];
            expect(assistant.native_parts).toBeUndefined();
            expect(assistant.native_content_blocks).toBeUndefined();
            expect(assistant.responses_output_items).toBeUndefined();
            expect(assistant.reasoning_blocks).toBeUndefined();
        });

        test('strips reasoning, signature, reasoning_details, and tool_calls[].signature on official OpenAI-compatible channels while preserving NanoGPT cache_control and Custom extension fields', async () => {
            const standardChannels = [
                [CHAT_COMPLETION_SOURCES.OPENAI, { api_key_openai: 'k' }, { model: 'gpt-4o' }],
                [CHAT_COMPLETION_SOURCES.GROQ, { api_key_groq: 'k' }, { model: 'llama-3.3-70b-versatile' }],
                [CHAT_COMPLETION_SOURCES.FIREWORKS, { api_key_fireworks: 'k' }, { model: 'accounts/fireworks/models/llama-v3' }],
                [CHAT_COMPLETION_SOURCES.POLLINATIONS, { api_key_pollinations: 'k' }, { model: 'openai' }],
                [CHAT_COMPLETION_SOURCES.NANOGPT, { api_key_nanogpt: 'k' }, { model: 'gpt-4o' }],
                [CHAT_COMPLETION_SOURCES.SILICONFLOW, { api_key_siliconflow: 'k' }, { model: 'Qwen/Qwen3-32B' }],
                [CHAT_COMPLETION_SOURCES.WORKERS_AI, { api_key_workers_ai: 'k' }, { model: '@cf/meta/llama-3', workers_ai_account_id: 'acc-1' }],
            ];

            for (const [source, secretMap, extraBody] of standardChannels) {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: source,
                        ...extraBody,
                        messages: [
                            { role: 'user', content: 'hi', cache_control: { type: 'ephemeral' } },
                            {
                                role: 'assistant',
                                content: 'hello',
                                reasoning: 'internal thought',
                                signature: 'sig-1',
                                reasoning_details: [{ type: 'reasoning.encrypted', id: 'r1', data: 'enc' }],
                                reasoning_blocks: [{ type: 'thinking', thinking: 't', signature: 's' }],
                                native_parts: [{ text: 'hello' }],
                                native_content_blocks: [{ type: 'text', text: 'hello' }],
                                responses_output_items: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
                                tool_calls: [{ id: 'tc1', index: 0, type: 'function', function: { name: 'f', arguments: '{}' }, signature: 'tc-sig' }],
                            },
                            { role: 'tool', tool_call_id: 'tc1', content: 'ok' },
                        ],
                    },
                    secretMap,
                });
                await dispatchOpenAICompatible(ctx);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(sent.messages[0].cache_control).toEqual({ type: 'ephemeral' });
                const assistant = sent.messages[1];
                expect(assistant.reasoning).toBeUndefined();
                expect(assistant.signature).toBeUndefined();
                expect(assistant.reasoning_details).toBeUndefined();
                expect(assistant.reasoning_blocks).toBeUndefined();
                expect(assistant.native_parts).toBeUndefined();
                expect(assistant.native_content_blocks).toBeUndefined();
                expect(assistant.responses_output_items).toBeUndefined();
                expect(assistant.tool_calls[0].signature).toBeUndefined();
                expect(assistant.tool_calls[0].index).toBe(0);
            }

            const customCtx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    model: 'gpt-4o',
                    custom_url: 'http://127.0.0.1:8317/v1',
                    messages: [
                        { role: 'user', content: 'hi', cache_control: { type: 'ephemeral' } },
                        {
                            role: 'assistant',
                            content: 'hello',
                            reasoning: 'internal thought',
                            signature: 'sig-1',
                            reasoning_details: [{ type: 'reasoning.encrypted', id: 'r1', data: 'enc' }],
                            reasoning_blocks: [{ type: 'thinking', thinking: 't', signature: 's' }],
                            native_parts: [{ text: 'hello' }],
                            native_content_blocks: [{ type: 'text', text: 'hello' }],
                            responses_output_items: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
                            audio: { id: 'aud-1' },
                            x_custom: 'keep-me',
                            tool_calls: [{
                                id: 'tc1',
                                index: 0,
                                type: 'function',
                                function: { name: 'f', arguments: '{}' },
                                signature: 'tc-sig',
                                extra_content: { google: { thought_signature: 'g-sig' } },
                                x_tc_meta: 'keep-tc',
                            }],
                        },
                        { role: 'tool', tool_call_id: 'tc1', content: 'ok' },
                    ],
                },
                secretMap: { api_key_custom: 'k' },
            });
            await dispatchOpenAICompatible(customCtx);
            const customSent = JSON.parse(customCtx.fetch.mock.calls[0][1].body);
            expect(customSent.messages[0].cache_control).toEqual({ type: 'ephemeral' });
            const customAssistant = customSent.messages[1];
            expect(customAssistant.reasoning).toBeUndefined();
            expect(customAssistant.reasoning_content).toBe('internal thought');
            expect(customAssistant.reasoning_details).toEqual([{ type: 'reasoning.encrypted', id: 'r1', data: 'enc' }]);
            expect(customAssistant.audio).toEqual({ id: 'aud-1' });
            expect(customAssistant.x_custom).toBe('keep-me');
            expect(customAssistant.signature).toBeUndefined();
            expect(customAssistant.reasoning_blocks).toBeUndefined();
            expect(customAssistant.native_parts).toBeUndefined();
            expect(customAssistant.native_content_blocks).toBeUndefined();
            expect(customAssistant.responses_output_items).toBeUndefined();
            expect(customAssistant.tool_calls[0]).toEqual({
                id: 'tc1',
                index: 0,
                type: 'function',
                function: { name: 'f', arguments: '{}' },
                extra_content: { google: { thought_signature: 'g-sig' } },
                x_tc_meta: 'keep-tc',
            });
        });

        test('ZAI maps assistant reasoning to reasoning_content and strips non-whitelisted internal fields', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI,
                    model: 'glm-5',
                    messages: [
                        { role: 'user', content: 'q1' },
                        {
                            role: 'assistant',
                            content: 'a1',
                            reasoning: 'glm thought',
                            signature: 'sig-1',
                            reasoning_details: [{ type: 'reasoning.encrypted', data: 'enc' }],
                            reasoning_blocks: [{ type: 'thinking', thinking: 't' }],
                        },
                        { role: 'user', content: 'q2' },
                    ],
                },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(ctx);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            const assistant = sent.messages[1];
            expect(assistant.reasoning_content).toBe('glm thought');
            expect(assistant.reasoning).toBeUndefined();
            expect(assistant.signature).toBeUndefined();
            expect(assistant.reasoning_details).toBeUndefined();
            expect(assistant.reasoning_blocks).toBeUndefined();
        });

        test('MOONSHOT strips stray reasoning, signature, and reasoning_details even when reasoning_content is already present', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.MOONSHOT,
                    model: 'kimi-k2.5',
                    messages: [
                        { role: 'user', content: 'q1' },
                        {
                            role: 'assistant',
                            content: 'a1',
                            reasoning: 'stray',
                            reasoning_content: 'authoritative',
                            signature: 'sig-1',
                            reasoning_details: [{ type: 'reasoning.encrypted', data: 'enc' }],
                        },
                        { role: 'user', content: 'q2' },
                    ],
                },
                secretMap: { api_key_moonshot: 'mk' },
            });
            await dispatchOpenAICompatible(ctx);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            const assistant = sent.messages[1];
            expect(assistant.reasoning_content).toBe('authoritative');
            expect(assistant.reasoning).toBeUndefined();
            expect(assistant.signature).toBeUndefined();
            expect(assistant.reasoning_details).toBeUndefined();
        });

        test('PERPLEXITY strips foreign replay fields before strict role-alternation merging', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.PERPLEXITY,
                    model: 'sonar',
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
                        { role: 'user', content: 'follow up' },
                    ],
                },
                secretMap: { api_key_perplexity: 'pk' },
            });
            await dispatchOpenAICompatible(ctx);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            expect(sent.messages).toEqual([
                { role: 'user', content: 'start' },
                { role: 'assistant', content: 'first part\n\nsecond part' },
                { role: 'user', content: 'follow up' },
            ]);
        });

        test('PERPLEXITY omits reasoning_effort on sonar/sonar-pro and drops penalties/stop on backend', async () => {
            for (const model of ['sonar', 'sonar-pro']) {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.PERPLEXITY,
                        model,
                        reasoning_effort: 'high',
                        presence_penalty: 0,
                        frequency_penalty: 0,
                        stop: ['END'],
                    },
                    secretMap: { api_key_perplexity: 'pk' },
                });
                await dispatchOpenAICompatible(ctx);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(sent.reasoning_effort).toBeUndefined();
                expect('presence_penalty' in sent).toBe(false);
                expect('frequency_penalty' in sent).toBe(false);
                expect('stop' in sent).toBe(false);
            }

            const deep = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.PERPLEXITY,
                    model: 'sonar-deep-research',
                    reasoning_effort: 'high',
                },
                secretMap: { api_key_perplexity: 'pk' },
            });
            await dispatchOpenAICompatible(deep);
            expect(JSON.parse(deep.fetch.mock.calls[0][1].body).reasoning_effort).toBe('high');
        });

        test('ZAI omits disabled thinking on glm-5.3, omits reasoning_effort on glm-4.7..5.1, and drops penalties', async () => {
            const glm53Off = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI,
                    model: 'glm-5.3',
                    reasoning_effort: 'off',
                    presence_penalty: 0,
                    frequency_penalty: 0,
                },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(glm53Off);
            const glm53OffBody = JSON.parse(glm53Off.fetch.mock.calls[0][1].body);
            expect(glm53OffBody.thinking).toBeUndefined();
            expect(glm53OffBody.reasoning_effort).toBeUndefined();
            expect('presence_penalty' in glm53OffBody).toBe(false);
            expect('frequency_penalty' in glm53OffBody).toBe(false);

            const glm47High = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI,
                    model: 'glm-4.7',
                    reasoning_effort: 'high',
                },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(glm47High);
            const glm47Body = JSON.parse(glm47High.fetch.mock.calls[0][1].body);
            expect(glm47Body.thinking).toEqual({ type: 'enabled' });
            expect(glm47Body.reasoning_effort).toBeUndefined();

            const glm53High = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.ZAI,
                    model: 'glm-5.3',
                    reasoning_effort: 'high',
                },
                secretMap: { api_key_zai: 'zk' },
            });
            await dispatchOpenAICompatible(glm53High);
            const glm53HighBody = JSON.parse(glm53High.fetch.mock.calls[0][1].body);
            expect(glm53HighBody.thinking).toEqual({ type: 'enabled' });
            expect(glm53HighBody.reasoning_effort).toBe('high');
        });

        test('CUSTOM and OPENROUTER strip unsupported xAI Grok penalties/stop/logprobs and Claude noSampling params', async () => {
            for (const [source, model] of [
                [CHAT_COMPLETION_SOURCES.CUSTOM, 'grok-4.7'],
                [CHAT_COMPLETION_SOURCES.OPENROUTER, 'x-ai/grok-4-1-fast-reasoning'],
            ]) {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: source,
                        custom_url: 'https://proxy.example.com/v1',
                        model,
                        presence_penalty: 0,
                        frequency_penalty: 0,
                        stop: ['END'],
                        logprobs: 5,
                    },
                    secretMap: { api_key_custom: 'ck', api_key_openrouter: 'ok' },
                });
                await dispatchOpenAICompatible(ctx);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect('presence_penalty' in sent).toBe(false);
                expect('frequency_penalty' in sent).toBe(false);
                expect('stop' in sent).toBe(false);
                if (model === 'grok-4.7') {
                    expect('logprobs' in sent).toBe(false);
                    expect('top_logprobs' in sent).toBe(false);
                }
            }

            const claudeCustom = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.CUSTOM,
                    custom_url: 'https://proxy.example.com/v1',
                    model: 'anthropic/claude-opus-5-5',
                    temperature: 0.7,
                    top_p: 0.9,
                    top_k: 40,
                    presence_penalty: 0,
                    frequency_penalty: 0,
                    verbosity: 'medium',
                    reasoning_effort: 'high',
                },
                secretMap: { api_key_custom: 'ck' },
            });
            await dispatchOpenAICompatible(claudeCustom);
            const claudeSent = JSON.parse(claudeCustom.fetch.mock.calls[0][1].body);
            expect('temperature' in claudeSent).toBe(false);
            expect('top_p' in claudeSent).toBe(false);
            expect('top_k' in claudeSent).toBe(false);
            expect('presence_penalty' in claudeSent).toBe(false);
            expect('frequency_penalty' in claudeSent).toBe(false);
            expect('verbosity' in claudeSent).toBe(false);
            expect(claudeSent.reasoning_effort).toBe('high');
        });

        test('OPENAI strips penalties, stop, logit_bias, logprobs, sampling, and max_tokens on gpt-6 and reasoning gpt-5', async () => {
            const gpt6Ctx = fakeCtx({
                body: {
                    model: 'gpt-6-astra',
                    max_tokens: 512,
                    temperature: 0.7,
                    top_p: 0.9,
                    presence_penalty: 0,
                    frequency_penalty: 0,
                    logit_bias: { '1': -10 },
                    stop: ['END'],
                    logprobs: 3,
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(gpt6Ctx);
            const gpt6Sent = JSON.parse(gpt6Ctx.fetch.mock.calls[0][1].body);
            expect(gpt6Sent.max_completion_tokens).toBe(512);
            expect('max_tokens' in gpt6Sent).toBe(false);
            expect('temperature' in gpt6Sent).toBe(false);
            expect('top_p' in gpt6Sent).toBe(false);
            expect('presence_penalty' in gpt6Sent).toBe(false);
            expect('frequency_penalty' in gpt6Sent).toBe(false);
            expect('logit_bias' in gpt6Sent).toBe(false);
            expect('stop' in gpt6Sent).toBe(false);
            expect('logprobs' in gpt6Sent).toBe(false);
            expect('top_logprobs' in gpt6Sent).toBe(false);

            const gpt54OffCtx = fakeCtx({
                body: {
                    model: 'gpt-5.4',
                    reasoning_effort: 'off',
                    max_tokens: 256,
                    temperature: 0.7,
                    top_p: 0.9,
                    presence_penalty: 0,
                    frequency_penalty: 0,
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(gpt54OffCtx);
            const gpt54OffSent = JSON.parse(gpt54OffCtx.fetch.mock.calls[0][1].body);
            expect(gpt54OffSent.temperature).toBe(0.7);
            expect(gpt54OffSent.top_p).toBe(0.9);
            expect('presence_penalty' in gpt54OffSent).toBe(false);
            expect('frequency_penalty' in gpt54OffSent).toBe(false);
        });

        test('explicit openai_token_limit_parameter preserves the selected token field after capability normalization', async () => {
            const maxTokensCtx = fakeCtx({
                body: {
                    model: 'gpt-6-astra',
                    max_tokens: 321,
                    max_completion_tokens: 999,
                    openai_token_limit_parameter: 'max_tokens',
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(maxTokensCtx);
            const maxTokensSent = JSON.parse(maxTokensCtx.fetch.mock.calls[0][1].body);
            expect(maxTokensSent.max_tokens).toBe(321);
            expect('max_completion_tokens' in maxTokensSent).toBe(false);

            const maxCompletionCtx = fakeCtx({
                body: {
                    model: 'gpt-4o',
                    max_tokens: 999,
                    max_completion_tokens: 321,
                    openai_token_limit_parameter: 'max_completion_tokens',
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(maxCompletionCtx);
            const maxCompletionSent = JSON.parse(maxCompletionCtx.fetch.mock.calls[0][1].body);
            expect(maxCompletionSent.max_completion_tokens).toBe(321);
            expect('max_tokens' in maxCompletionSent).toBe(false);
        });

        test('OpenRouter Gemini cache-support probe aborts immediately on ctx.signal and skips main completion request', async () => {
            const ac = new AbortController();
            const onFetch = jest.fn((url, init) => {
                if (String(url).endsWith('/models')) {
                    return new Promise((_resolve, reject) => {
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
                    });
                }
                return Promise.resolve(new Response(JSON.stringify({ choices: [] }), { status: 200 }));
            });

            const ctx = fakeCtx({
                signal: ac.signal,
                onFetch,
                secretMap: { api_key_openrouter: 'or-test-key' },
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.OPENROUTER,
                    model: 'google/gemini-abort-probe-test',
                    gemini_enable_history_cache: true,
                },
            });

            await dispatchOpenAICompatible(ctx);

            expect(onFetch).toHaveBeenCalledTimes(1);
            expect(String(onFetch.mock.calls[0][0])).toBe('https://openrouter.ai/api/v1/models');
            expect(onFetch.mock.calls[0][1].signal === ctx.signal).toBe(true);
            expect(ctx.inspection.abort).toHaveBeenCalledTimes(1);
            expect(ctx.inspection.fail).not.toHaveBeenCalled();
            expect(ctx._emitted.some(e => e.kind === 'error')).toBe(true);
        });

        test('maps assistant reasoning to reasoning_content on custom and aggregator OpenAI-compatible channels without injecting into official OpenAI/Groq', async () => {
            const aggregatorCases = [
                [CHAT_COMPLETION_SOURCES.CUSTOM, { api_key_custom: 'k' }, { model: 'deepseek-reasoner', custom_url: 'http://127.0.0.1:8317/v1' }],
                [CHAT_COMPLETION_SOURCES.SILICONFLOW, { api_key_siliconflow: 'k' }, { model: 'deepseek-ai/DeepSeek-V3' }],
                [CHAT_COMPLETION_SOURCES.FIREWORKS, { api_key_fireworks: 'k' }, { model: 'accounts/fireworks/models/deepseek-v3' }],
                [CHAT_COMPLETION_SOURCES.NANOGPT, { api_key_nanogpt: 'k' }, { model: 'deepseek-r1' }],
                [CHAT_COMPLETION_SOURCES.WORKERS_AI, { api_key_workers_ai: 'k' }, { model: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', workers_ai_account_id: 'acc-1' }],
            ];
            for (const [source, secretMap, extraBody] of aggregatorCases) {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: source,
                        ...extraBody,
                        messages: [
                            { role: 'user', content: 'run tool' },
                            {
                                role: 'assistant',
                                content: '',
                                reasoning: 'tool thought',
                                tool_calls: [{
                                    id: 'tc1',
                                    type: 'function',
                                    function: { name: 'lookup', arguments: '{}' },
                                    extra_content: { google: { thought_signature: 'g-sig' } },
                                }],
                            },
                            { role: 'tool', tool_call_id: 'tc1', content: 'done' },
                        ],
                    },
                    secretMap,
                });
                await dispatchOpenAICompatible(ctx);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(sent.messages[1].reasoning_content).toBe('tool thought');
                expect(sent.messages[1].reasoning).toBeUndefined();
                expect(sent.messages[1].tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'g-sig' } });
            }

            const officialOpenAI = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
                    model: 'gpt-4o',
                    messages: [
                        { role: 'user', content: 'run tool' },
                        {
                            role: 'assistant',
                            content: '',
                            reasoning: 'stray thought',
                            reasoning_content: 'stray cot',
                            tool_calls: [{
                                id: 'tc1',
                                type: 'function',
                                function: { name: 'lookup', arguments: '{}' },
                                extra_content: { google: { thought_signature: 'g-sig' } },
                            }],
                        },
                        { role: 'tool', tool_call_id: 'tc1', content: 'done' },
                    ],
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(officialOpenAI);
            const officialSent = JSON.parse(officialOpenAI.fetch.mock.calls[0][1].body);
            expect(officialSent.messages[1].reasoning_content).toBeUndefined();
            expect(officialSent.messages[1].tool_calls[0].extra_content).toBeUndefined();
        });

        test('OPENAI with custom base_url or reverse_proxy preserves tool_calls[].extra_content and tool-turn reasoning_content', async () => {
            for (const endpointOverride of [
                { base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' },
                { reverse_proxy: 'https://proxy.example.com/v1', proxy_password: 'pw' },
            ]) {
                const ctx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
                        model: 'gemini-3-pro-preview',
                        ...endpointOverride,
                        messages: [
                            { role: 'user', content: 'search' },
                            {
                                role: 'assistant',
                                content: '',
                                reasoning: 'proxy thought',
                                tool_calls: [{
                                    id: 'call_1',
                                    type: 'function',
                                    function: { name: 'lookup', arguments: '{}' },
                                    extra_content: { google: { thought_signature: 'sig_gemini3' } },
                                }],
                            },
                            { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
                        ],
                    },
                    secretMap: { api_key_openai: 'oa-key' },
                });
                await dispatchOpenAICompatible(ctx);
                const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
                expect(sent.messages[1].tool_calls[0].extra_content).toEqual({
                    google: { thought_signature: 'sig_gemini3' },
                });
                expect(sent.messages[1].reasoning_content).toBe('proxy thought');
                expect(sent.messages[1].reasoning).toBeUndefined();
            }
        });

        test('OPENAI with custom base_url or reverse_proxy preserves non-tool assistant reasoning_content across history', async () => {
            const ctx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
                    model: 'deepseek-reasoner',
                    base_url: 'https://custom-gw.example/v1',
                    messages: [
                        { role: 'user', content: 'first question' },
                        { role: 'assistant', content: 'first answer', reasoning: 'non-tool chain of thought' },
                        { role: 'user', content: 'follow up' },
                    ],
                },
                secretMap: { api_key_openai: 'oa-key' },
            });
            await dispatchOpenAICompatible(ctx);
            const sent = JSON.parse(ctx.fetch.mock.calls[0][1].body);
            expect(sent.messages[1].reasoning_content).toBe('non-tool chain of thought');
            expect(sent.messages[1].reasoning).toBeUndefined();
        });

        test('official OPENAI rejects native tools on gpt-6-sol and gpt-6-luna when reasoning is active and allows them when reasoning_effort is off', async () => {
            const sampleTools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];

            for (const model of ['gpt-6-sol', 'gpt-6-luna']) {
                for (const activeEffort of [undefined, 'auto', 'low', 'minimal']) {
                    const blockedCtx = fakeCtx({
                        body: {
                            chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
                            model,
                            reasoning_effort: activeEffort,
                            tools: sampleTools,
                        },
                        secretMap: { api_key_openai: 'oa-key' },
                    });
                    await dispatchOpenAICompatible(blockedCtx);
                    expect(blockedCtx.fetch).not.toHaveBeenCalled();
                    expect(blockedCtx._emitted.find((e) => e.kind === 'head')?.data.status).toBe(400);
                    const payload = JSON.parse(
                        new TextDecoder().decode(blockedCtx._emitted.find((e) => e.kind === 'chunk').data),
                    );
                    expect(payload.error.code).toBe('openai_chat_tools_require_reasoning_off');
                    expect(payload.error.non_retryable).toBe(true);
                }

                const allowedCtx = fakeCtx({
                    body: {
                        chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
                        model,
                        reasoning_effort: 'off',
                        tools: sampleTools,
                    },
                    secretMap: { api_key_openai: 'oa-key' },
                });
                await dispatchOpenAICompatible(allowedCtx);
                expect(allowedCtx.fetch).toHaveBeenCalledTimes(1);
                const sent = JSON.parse(allowedCtx.fetch.mock.calls[0][1].body);
                expect(sent.reasoning_effort).toBe('none');
                expect(sent.tools).toEqual(sampleTools);
            }
        });

        test('OPENROUTER skips /models cache probe when Gemini caching is disabled and uses configured apiUrl when enabled', async () => {
            const disabledCtx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.OPENROUTER,
                    model: 'google/gemini-2.5-cache-disabled-test',
                    gemini_enable_system_prompt_cache: false,
                    gemini_enable_history_cache: false,
                    messages: [{ role: 'user', content: 'hi' }],
                },
                secretMap: { api_key_openrouter: 'or-key' },
            });
            await dispatchOpenAICompatible(disabledCtx);
            expect(disabledCtx.fetch).toHaveBeenCalledTimes(1);
            expect(String(disabledCtx.fetch.mock.calls[0][0])).toBe('https://openrouter.ai/api/v1/chat/completions');

            const customGatewayCtx = fakeCtx({
                body: {
                    chat_completion_source: CHAT_COMPLETION_SOURCES.OPENROUTER,
                    model: 'google/gemini-2.5-cache-custom-gw-test',
                    base_url: 'https://or-gw.example/api/v1',
                    gemini_enable_system_prompt_cache: true,
                    gemini_enable_history_cache: false,
                    messages: [
                        { role: 'system', content: 'sys' },
                        { role: 'user', content: 'hi' },
                    ],
                },
                secretMap: { api_key_openrouter: 'or-key' },
            });
            customGatewayCtx.fetch.mockImplementation(async (url) => {
                if (String(url).endsWith('/models')) {
                    return {
                        ok: true,
                        status: 200,
                        headers: { get: () => 'application/json' },
                        json: async () => ({
                            data: [{ id: 'google/gemini-2.5-cache-custom-gw-test', pricing: { input_cache_write: '0.0001' } }],
                        }),
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => 'application/json' },
                    text: async () => JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
                    json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
                };
            });
            await dispatchOpenAICompatible(customGatewayCtx);
            expect(String(customGatewayCtx.fetch.mock.calls[0][0])).toBe('https://or-gw.example/api/v1/models');
            expect(String(customGatewayCtx.fetch.mock.calls[1][0])).toBe('https://or-gw.example/api/v1/chat/completions');
        });
    });
});
