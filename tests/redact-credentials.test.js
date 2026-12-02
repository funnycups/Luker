// SPDX-License-Identifier: AGPL-3.0-or-later

import http from 'node:http';
import https from 'node:https';
import util from 'node:util';
import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { redactDebugExportValue, redactError, redactText, sanitizeUrl } from '../src/util/redact.js';
import { handleProviderDispatchError, relayUpstreamResponse } from '../src/luker-dispatch/providers/chat-completions/upstream-relay.js';
import { createDispatchContext } from '../src/luker-dispatch/context.js';
import { dispatchLog } from '../src/luker-dispatch/logging.js';
import { dispatchSdWebui } from '../src/luker-dispatch/providers/sd/webui.js';
import { dispatchSdDrawthings } from '../src/luker-dispatch/providers/sd/drawthings.js';
import { fetchGoogleModels, GoogleModelsResponseError } from '../src/endpoints/backends/google-models.js';
import { fetchVertexModels, VertexModelsResponseError } from '../src/endpoints/backends/vertex-models.js';
import {
    attachInspectionEndpoint,
    failEmbeddingInspection,
    failImageInspection,
    failInspection,
    getBufferForHandle,
    startEmbeddingInspection,
    startImageInspection,
    startInspection,
} from '../src/request-inspector.js';
import initRequestProxy from '../src/request-proxy.js';

describe('src/util/redact', () => {
    describe('sanitizeUrl', () => {
        test('redacts sensitive query parameters while preserving safe parameters', () => {
            const url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?key=AIzaSySecretKey1234567890&alt=sse&pageToken=next-page';
            const result = sanitizeUrl(url);

            expect(result).not.toContain('AIzaSySecretKey1234567890');
            expect(result).toContain('key=***');
            expect(result).toContain('alt=sse');
            expect(result).toContain('pageToken=next-page');
        });

        test('redacts api_key and userinfo across http and socks URLs', () => {
            expect(sanitizeUrl('https://serpapi.com/search.json?engine=google&q=weather&api_key=serp-secret-value'))
                .toBe('https://serpapi.com/search.json?engine=google&q=weather&api_key=***');

            const httpProxy = sanitizeUrl('http://proxy-user:proxy-pass@127.0.0.1:7890/v1');
            expect(httpProxy).not.toContain('proxy-user');
            expect(httpProxy).not.toContain('proxy-pass');
            expect(httpProxy).toBe('http://***:***@127.0.0.1:7890/v1');

            const socksProxy = sanitizeUrl('socks5://alice:s3cr3t@127.0.0.1:1080');
            expect(socksProxy).not.toContain('alice');
            expect(socksProxy).not.toContain('s3cr3t');
            expect(socksProxy).toContain('127.0.0.1:1080');

            const userOnly = sanitizeUrl('https://token-only@example.com/v1');
            expect(userOnly).toBe('https://***@example.com/v1');
        });

        test('returns clean URLs verbatim without changing formatting', () => {
            const clean = 'https://api.openai.com/v1/chat/completions';
            expect(sanitizeUrl(clean)).toBe(clean);
            expect(sanitizeUrl('https://example.com')).toBe('https://example.com');
        });

        test('redacts sensitive query parameters in partial unparseable URL strings', () => {
            expect(sanitizeUrl('/v1beta/models?key=my-secret&pageSize=1000'))
                .toBe('/v1beta/models?key=***&pageSize=1000');
        });
    });

    describe('redactText', () => {
        test('redacts node-fetch FetchError messages while preserving actionable diagnostics', () => {
            const geminiErr = 'request to https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?key=AIzaSyTestSecretKey9876543210&alt=sse failed, reason: connect ETIMEDOUT 142.250.1.95:443';
            const safeGemini = redactText(geminiErr);

            expect(safeGemini).not.toContain('AIzaSyTestSecretKey9876543210');
            expect(safeGemini).toContain('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?key=***&alt=sse');
            expect(safeGemini).toContain('connect ETIMEDOUT 142.250.1.95:443');

            const serpErr = 'request to https://serpapi.com/search.json?engine=google&q=cats&api_key=serp_secret_999 failed, reason: socket hang up';
            const safeSerp = redactText(serpErr);
            expect(safeSerp).not.toContain('serp_secret_999');
            expect(safeSerp).toContain('engine=google&q=cats&api_key=***');
            expect(safeSerp).toContain('socket hang up');
        });

        test('redacts Bearer tokens, Authorization Basic headers, and provider key formats', () => {
            const samples = [
                'Authorization: Bearer my_super_secret_token_value',
                '{"Authorization":"Basic dXNlcjpwYXNz"}',
                'invalid key sk-proj-abc1234567890_defghijklm',
                'invalid key sk-ant-api03-abcdef1234567890XYZ',
                'invalid key sk-or-v1-1234567890abcdef123456',
                'rejected AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz',
                'rejected xai-1234567890abcdefghijklmno',
                'rejected gsk_1234567890abcdefghijklmno',
                'rejected hf_1234567890abcdefghijklmno',
            ];
            const out = redactText(samples.join('\n'));
            expect(out).not.toContain('my_super_secret_token_value');
            expect(out).not.toContain('dXNlcjpwYXNz');
            expect(out).not.toContain('sk-proj-abc1234567890_defghijklm');
            expect(out).not.toContain('sk-ant-api03-abcdef1234567890XYZ');
            expect(out).not.toContain('sk-or-v1-1234567890abcdef123456');
            expect(out).not.toContain('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz');
            expect(out).not.toContain('xai-1234567890abcdefghijklmno');
            expect(out).not.toContain('gsk_1234567890abcdefghijklmno');
            expect(out).not.toContain('hf_1234567890abcdefghijklmno');
            expect(out).toContain('Bearer ***');
            expect(out).toContain('Basic ***');
            expect(out).toContain('sk-***');
            expect(out).toContain('AIza***');
        });

        test('leaves normal non-secret error messages unchanged and is idempotent', () => {
            const clean = 'Basic configuration check failed: rate limit exceeded (pageToken=abc123)';
            expect(redactText(clean)).toBe(clean);

            const dirty = 'request to https://example.com/v1?key=secret-123 failed.';
            const once = redactText(dirty);
            expect(once).toBe('request to https://example.com/v1?key=*** failed.');
            expect(redactText(once)).toBe(once);
        });
    });

    describe('redactError', () => {
        test('sanitizes message, stack, own string props, and cause chain on a native Error clone', () => {
            const inner = Object.assign(
                new Error('request to https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyInnerSecret1234567890 failed, reason: ETIMEDOUT'),
                { name: 'FetchError', code: 'ETIMEDOUT', type: 'system', errno: 'ETIMEDOUT' },
            );
            const outer = new Error('Wrapper failed for https://user:pass@proxy.example.com:8080', { cause: inner });

            const safe = redactError(outer);
            expect(safe).not.toBe(outer);
            expect(util.types.isNativeError(safe)).toBe(true);
            expect(safe.message).toBe('Wrapper failed for https://***:***@proxy.example.com:8080/');
            expect(safe.stack).not.toContain('user:pass');
            expect(util.types.isNativeError(safe.cause)).toBe(true);
            expect(safe.cause.name).toBe('FetchError');
            expect(safe.cause.code).toBe('ETIMEDOUT');
            expect(safe.cause.type).toBe('system');
            expect(safe.cause.message).not.toContain('AIzaSyInnerSecret1234567890');
            expect(safe.cause.stack).not.toContain('AIzaSyInnerSecret1234567890');
            // Original error object is not mutated
            expect(inner.message).toContain('AIzaSyInnerSecret1234567890');
        });

        test('returns clean errors untouched and tolerates cyclic causes', () => {
            const clean = new Error('rate limit exceeded');
            expect(redactError(clean)).toBe(clean);

            const cyclic = new Error('request to https://example.com?key=cyclic-secret failed');
            cyclic.cause = cyclic;
            const safe = redactError(cyclic);
            expect(safe.message).not.toContain('cyclic-secret');
        });
    });
});

describe('backend error and logging boundaries', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('handleProviderDispatchError redacts console.error, inspector failure, and emitted error', () => {
        const errorSpy = jest.spyOn(globalThis.console, 'error').mockImplementation(() => {});
        const inspectionFail = jest.fn();
        const emitted = [];
        const ctx = {
            signal: new AbortController().signal,
            inspection: { fail: inspectionFail, abort: jest.fn() },
            emit: { error: (e) => emitted.push(e) },
        };
        const fetchErr = Object.assign(
            new Error('request to https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?key=AIzaSyDispatchSecret1234567890 failed, reason: ECONNRESET'),
            { name: 'FetchError', code: 'ECONNRESET' },
        );

        handleProviderDispatchError(ctx, fetchErr, 'Google AI Studio');

        const loggedText = util.format(...errorSpy.mock.calls[0]);
        expect(loggedText).not.toContain('AIzaSyDispatchSecret1234567890');
        expect(loggedText).toContain('key=***');

        expect(inspectionFail).toHaveBeenCalledTimes(1);
        expect(inspectionFail.mock.calls[0][0].message).not.toContain('AIzaSyDispatchSecret1234567890');

        expect(emitted).toHaveLength(1);
        expect(emitted[0].message).not.toContain('AIzaSyDispatchSecret1234567890');
        expect(emitted[0].message).toContain('key=***');
    });

    test('relayUpstreamResponse redacts upstream error bodies that echo keys', async () => {
        const warnSpy = jest.spyOn(globalThis.console, 'warn').mockImplementation(() => {});
        const inspectionFail = jest.fn();
        const chunks = [];
        const ctx = {
            inspection: { fail: inspectionFail },
            emit: {
                head: jest.fn(),
                chunk: (b) => chunks.push(Buffer.from(b).toString('utf8')),
                end: jest.fn(),
            },
        };
        const upstreamBody = JSON.stringify({
            error: { message: 'Upstream rejected request to https://proxy.example/v1beta/models?key=AIzaSyEchoSecret1234567890' },
        });
        const resp = new Response(upstreamBody, { status: 400, statusText: 'Bad Request' });

        await relayUpstreamResponse(ctx, resp, { label: 'Google AI Studio', stream: false });

        expect(warnSpy.mock.calls[0].join(' ')).not.toContain('AIzaSyEchoSecret1234567890');
        expect(inspectionFail.mock.calls[0][0].message).not.toContain('AIzaSyEchoSecret1234567890');
        expect(chunks.join('')).not.toContain('AIzaSyEchoSecret1234567890');
        expect(JSON.parse(chunks.join('')).error.message).toContain('key=***');
    });

    test('createDispatchContext emit.error redacts credentials in message and cause', () => {
        const events = [];
        const ctx = createDispatchContext({
            request: { body: {}, user: { directories: {}, profile: { handle: 'ctx-redact-user' } } },
            abortController: new AbortController(),
            onEmit: (ev) => events.push(ev),
        });

        const err = new Error('Fetch failed', {
            cause: new Error('request to https://aiplatform.googleapis.com/v1/models:generateContent?key=AIzaSyCtxSecret1234567890 failed'),
        });
        ctx.emit.error(err);

        expect(events).toHaveLength(1);
        expect(events[0].kind).toBe('error');
        expect(events[0].data.message).not.toContain('AIzaSyCtxSecret1234567890');
        expect(events[0].data.message).toContain('key=***');
    });

    test('redactDebugExportValue redacts query keys, hyphenated sk keys, AIza keys, proxy userinfo, JWTs, and hex tokens', () => {
        const payload = {
            backendLogs: [
                'request to https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent?key=AIzaSyDebugExportKey1234567890 failed',
                'Proxy URL is used: http://admin:secretpw@127.0.0.1:7890',
                'key sk-ant-api03-abcdef1234567890XYZ and sk-proj-1234567890_abcdefghij and sk-or-v1-1234567890abcdef123456',
                'jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwMTIzNDU2Nzg5MCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
                'hex 0123456789abcdef0123456789abcdef01234567',
            ],
            nested: { message: 'password=my_secret_pw' },
        };

        const cleaned = redactDebugExportValue(payload);
        const serialized = JSON.stringify(cleaned);
        expect(serialized).not.toContain('AIzaSyDebugExportKey1234567890');
        expect(serialized).not.toContain('admin:secretpw');
        expect(serialized).not.toContain('sk-ant-api03-abcdef1234567890XYZ');
        expect(serialized).not.toContain('sk-proj-1234567890_abcdefghij');
        expect(serialized).not.toContain('sk-or-v1-1234567890abcdef123456');
        expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
        expect(serialized).not.toContain('0123456789abcdef0123456789abcdef01234567');
        expect(serialized).not.toContain('my_secret_pw');
        expect(serialized).toContain('key=***');
        expect(serialized).toContain('***JWT-REDACTED***');
        expect(serialized).toContain('***HEX-TOKEN-REDACTED***');
    });

    test('dispatchLog sanitizes Error arguments before forwarding to console', () => {
        const errorSpy = jest.spyOn(globalThis.console, 'error').mockImplementation(() => {});
        const err = new Error('request to https://example.com/v1?key=secret-dispatch-log failed');

        dispatchLog.error('Dispatch failed:', err);

        const logged = util.format(...errorSpy.mock.calls[0]);
        expect(logged).not.toContain('secret-dispatch-log');
        expect(logged).toContain('key=***');
    });

    test('request-inspector redacts endpoints and error strings across chat, image, and embedding entries', () => {
        const chatReq = {
            user: { profile: { handle: 'ri-redact-chat' } },
            body: { chat_completion_source: 'makersuite', model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }] },
        };
        startInspection(chatReq);
        attachInspectionEndpoint(chatReq, 'https://alice:pw@proxy.example.com/v1beta/models?key=AIzaSyInspectorSecret1234567890', 'AIzaSyInspectorSecret1234567890');
        failInspection(chatReq, 'request to https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyInspectorSecret1234567890 failed', 500);

        const chatEntry = getBufferForHandle('ri-redact-chat')[0];
        expect(chatEntry.endpoint).not.toContain('alice');
        expect(chatEntry.endpoint).not.toContain('pw');
        expect(chatEntry.endpoint).not.toContain('AIzaSyInspectorSecret1234567890');
        expect(chatEntry.error).not.toContain('AIzaSyInspectorSecret1234567890');
        expect(chatEntry.error).toContain('key=***');

        const imgReq = { user: { profile: { handle: 'ri-redact-img' } }, body: {} };
        startImageInspection(imgReq, { source: 'sd_webui', prompt: 'cat' });
        failImageInspection(imgReq, 'request to http://u:p@127.0.0.1:7860/sdapi/v1/txt2img failed', 500);
        const imgEntry = getBufferForHandle('ri-redact-img')[0];
        expect(imgEntry.error).not.toContain('u:p');
        expect(imgEntry.error).toContain('http://***:***@127.0.0.1:7860/sdapi/v1/txt2img');

        const embReq = { user: { profile: { handle: 'ri-redact-emb' } }, body: {} };
        startEmbeddingInspection(embReq, { source: 'makersuite', operation: 'query' });
        failEmbeddingInspection(embReq, 'request to https://example.com/embed?key=emb-secret-999 failed', 500);
        const embEntry = getBufferForHandle('ri-redact-emb')[0];
        expect(embEntry.error).not.toContain('emb-secret-999');
        expect(embEntry.error).toContain('key=***');
    });

    test('fetchGoogleModels and fetchVertexModels redact keys in wrapped network error causes', async () => {
        const googleFetch = jest.fn(async (url) => {
            throw new Error(`request to ${url} failed, reason: ETIMEDOUT`);
        });
        let googleErr;
        try {
            await fetchGoogleModels('https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyModelsSecret1234567890', googleFetch);
        } catch (err) {
            googleErr = err;
        }
        expect(googleErr).toBeInstanceOf(GoogleModelsResponseError);
        expect(googleErr.cause.message).not.toContain('AIzaSyModelsSecret1234567890');
        expect(googleErr.cause.stack).not.toContain('AIzaSyModelsSecret1234567890');
        expect(googleErr.cause.message).toContain('key=***');

        const vertexFetch = jest.fn(async (url) => {
            throw new Error(`request to ${url} failed, reason: ECONNREFUSED`);
        });
        let vertexErr;
        try {
            await fetchVertexModels('https://aiplatform.googleapis.com/v1beta1/publishers/google/models?key=AIzaSyVertexSecret1234567890', { fetchImpl: vertexFetch });
        } catch (err) {
            vertexErr = err;
        }
        expect(vertexErr).toBeInstanceOf(VertexModelsResponseError);
        expect(vertexErr.cause.message).not.toContain('AIzaSyVertexSecret1234567890');
        expect(vertexErr.cause.stack).not.toContain('AIzaSyVertexSecret1234567890');
        expect(vertexErr.cause.message).toContain('key=***');
    });

    test('SD WebUI and DrawThings do not log plaintext auth credentials', async () => {
        const debugSpy = jest.spyOn(globalThis.console, 'debug').mockImplementation(() => {});
        const secretAuth = 'sd-admin:top-secret-sd-pass';

        const webuiFetch = jest.fn(async (url) => {
            if (String(url).endsWith('/sdapi/v1/options')) {
                return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(JSON.stringify({ images: ['abc'] }), { status: 200, headers: { 'content-type': 'application/json' } });
        });
        await dispatchSdWebui({
            body: { url: 'http://127.0.0.1:7860', prompt: 'cat', auth: secretAuth },
            user: { handle: 'sd-redact-u1', directories: {}, profile: { handle: 'sd-redact-u1' } },
            signal: new AbortController().signal,
            fetch: webuiFetch,
            inspection: { startImage: jest.fn(), attach: jest.fn(), completeImage: jest.fn(), failImage: jest.fn(), abort: jest.fn() },
            emit: { head: jest.fn(), chunk: jest.fn(), end: jest.fn(), error: jest.fn() },
        });

        const txt2imgCall = webuiFetch.mock.calls.find(([u]) => String(u).endsWith('/sdapi/v1/txt2img'));
        expect(String(txt2imgCall[1].headers.Authorization)).toMatch(/^Basic /);
        expect(JSON.parse(txt2imgCall[1].body).auth).toBeUndefined();
        expect(JSON.parse(txt2imgCall[1].body).url).toBeUndefined();

        await dispatchSdDrawthings({
            body: { url: 'http://127.0.0.1:7860', prompt: 'cat', auth: secretAuth },
            user: { handle: 'sd-redact-u2', directories: {}, profile: { handle: 'sd-redact-u2' } },
            signal: new AbortController().signal,
            fetch: jest.fn(async () => new Response(JSON.stringify({ images: ['abc'] }), { status: 200, headers: { 'content-type': 'application/json' } })),
            inspection: { startImage: jest.fn(), attach: jest.fn(), completeImage: jest.fn(), failImage: jest.fn(), abort: jest.fn() },
            emit: { head: jest.fn(), chunk: jest.fn(), end: jest.fn(), error: jest.fn() },
        });

        const allDebug = debugSpy.mock.calls.map(args => util.format(...args)).join('\n');
        expect(allDebug).not.toContain(secretAuth);
    });

    test('initRequestProxy redacts proxy userinfo in startup console.info output', () => {
        const origHttp = http.globalAgent;
        const origHttps = https.globalAgent;
        const origAllProxy = process.env.all_proxy;
        const origNoProxy = process.env.no_proxy;
        const infoSpy = jest.spyOn(globalThis.console, 'info').mockImplementation(() => {});

        try {
            initRequestProxy({
                enabled: true,
                url: 'http://proxy-admin:proxy-super-secret@127.0.0.1:3128',
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
            });
            const logged = infoSpy.mock.calls.map(args => util.format(...args)).join('\n');
            expect(logged).toContain('Proxy URL is used:');
            expect(logged).not.toContain('proxy-admin');
            expect(logged).not.toContain('proxy-super-secret');
            expect(logged).toContain('http://***:***@127.0.0.1:3128/');
        } finally {
            try { http.globalAgent?.destroy?.(); } catch { /* ignore */ }
            if (https.globalAgent !== http.globalAgent) {
                try { https.globalAgent?.destroy?.(); } catch { /* ignore */ }
            }
            http.globalAgent = origHttp;
            https.globalAgent = origHttps;
            if (origAllProxy === undefined) delete process.env.all_proxy; else process.env.all_proxy = origAllProxy;
            if (origNoProxy === undefined) delete process.env.no_proxy; else process.env.no_proxy = origNoProxy;
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false });
        }
    });
});
