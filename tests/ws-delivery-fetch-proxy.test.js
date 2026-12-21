// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest } from '@jest/globals';

const PROXY_URL = '/api/backends/chat-completions/generate';

describe('installFetchProxy', () => {
    let mockDelivery;
    let originalFetch;

    beforeEach(() => {
        mockDelivery = {
            subscribe: jest.fn((requestId) => {
                const encoder = new TextEncoder();
                return {
                    stream: new ReadableStream({
                        start(c) {
                            c.enqueue(encoder.encode('data: hello\n\n'));
                            c.close();
                        },
                    }),
                    headPromise: Promise.resolve({ status: 200, headers: {} }),
                    unsubscribe: jest.fn(),
                };
            }),
        };
        originalFetch = jest.fn(async (url, init) => {
            const requestId = init?.headers?.['x-luker-request-id'];
            return new Response(JSON.stringify({}), {
                status: 200,
                headers: {
                    'content-type': 'application/json',
                    'x-luker-generation-id': requestId,
                    'x-luker-server-persisted': '0',
                },
            });
        });
        global.crypto = { randomUUID: () => 'test-uuid-fixed' };
        global.window = { Response, Headers, DOMException };
    });

    test('passes through non-proxied URLs untouched', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });
        await window.fetch('/api/user/profile');
        expect(originalFetch).toHaveBeenCalledWith('/api/user/profile', undefined);
        expect(mockDelivery.subscribe).not.toHaveBeenCalled();
    });

    test('proxies /api/backends/chat-completions/generate through delivery', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });
        const resp = await window.fetch(PROXY_URL, {
            method: 'POST', headers: {}, body: '{}',
        });
        expect(originalFetch).toHaveBeenCalledTimes(1);
        const [calledUrl, calledInit] = originalFetch.mock.calls[0];
        expect(calledUrl).toBe(PROXY_URL);
        expect(calledInit.headers['x-luker-request-id']).toBe('test-uuid-fixed');
        expect(mockDelivery.subscribe).toHaveBeenCalledWith('test-uuid-fixed', expect.any(Object), expect.any(Object));
        // Fake response carries x-luker-* headers
        expect(resp.headers.get('x-luker-generation-id')).toBe('test-uuid-fixed');
        expect(resp.status).toBe(200);
        // Body from stream
        const text = await new Response(resp.body).text();
        expect(text).toBe('data: hello\n\n');
    });

    test('non-2xx HTTP response passes through unchanged (no subscribe)', async () => {
        const failFetch = jest.fn(async () => new Response('bad', { status: 400 }));
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch: failFetch });
        const resp = await window.fetch(PROXY_URL, { method: 'POST' });
        expect(resp.status).toBe(400);
        expect(mockDelivery.subscribe).not.toHaveBeenCalled();
    });

    test('forwards luker_generation.request_timeout_ms to subscribe options and wires abort notification as onTimeout', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });
        let capturedOptions = null;
        mockDelivery.subscribe.mockImplementation((requestId, headers, options) => {
            capturedOptions = options;
            return {
                stream: new ReadableStream({ start(c) { c.close(); } }),
                headPromise: Promise.resolve({ status: 200, headers: {} }),
                unsubscribe: jest.fn(),
            };
        });
        await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: {},
            body: JSON.stringify({ luker_generation: { job_id: 'job-t', request_timeout_ms: 1500 } }),
        });
        expect(capturedOptions.timeoutMs).toBe(1500);
        originalFetch.mockClear();
        capturedOptions.onTimeout('job-t');
        expect(originalFetch).toHaveBeenCalledWith(
            '/api/generation/job-t/abort',
            expect.objectContaining({ method: 'POST' }),
        );
    });

    test('defaults the timeout option to 0 when the body carries none', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });
        let capturedOptions = null;
        mockDelivery.subscribe.mockImplementation((requestId, headers, options) => {
            capturedOptions = options;
            return {
                stream: new ReadableStream({ start(c) { c.close(); } }),
                headPromise: Promise.resolve({ status: 200, headers: {} }),
                unsubscribe: jest.fn(),
            };
        });
        await window.fetch(PROXY_URL, { method: 'POST', headers: {}, body: '{}' });
        expect(capturedOptions.timeoutMs).toBe(0);
    });

    test('defaults content-type to application/json for non-streaming requests when head omits content-type', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });
        const resp = await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: {},
            body: JSON.stringify({ stream: false }),
        });
        expect(resp.headers.get('content-type')).toBe('application/json; charset=utf-8');
    });

    test('defaults content-type to text/event-stream for streaming requests when head omits content-type', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });
        const streamResp = await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: {},
            body: JSON.stringify({ stream: true }),
        });
        expect(streamResp.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');

        delete window.__lukerFetchProxyDisposer;
        installFetchProxy(mockDelivery, { originalFetch });
        const legacyStreamingResp = await window.fetch('/api/backends/kobold/generate', {
            method: 'POST',
            headers: {},
            body: JSON.stringify({ streaming: true }),
        });
        expect(legacyStreamingResp.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    });

    test('preserves explicit content-type supplied by head headers', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        mockDelivery.subscribe.mockImplementation(() => ({
            stream: new ReadableStream({ start(c) { c.close(); } }),
            headPromise: Promise.resolve({ status: 200, headers: { 'content-type': 'image/png' } }),
            unsubscribe: jest.fn(),
        }));
        installFetchProxy(mockDelivery, { originalFetch });
        const resp = await window.fetch('/api/sd/generate', {
            method: 'POST',
            headers: {},
            body: JSON.stringify({ prompt: 'scenic landscape' }),
        });
        expect(resp.headers.get('content-type')).toBe('image/png');
    });

    test('surfaces WS meta frames via getLukerResponseMeta and onLukerResponseMeta without mutating response.body', async () => {
        const {
            installFetchProxy,
            getLukerResponseMeta,
            onLukerResponseMeta,
        } = await import('../public/scripts/ws-delivery.js');
        let capturedOnMeta = null;
        let closeStream = null;
        mockDelivery.subscribe.mockImplementation((_id, _headers, opts) => {
            capturedOnMeta = opts.onMeta;
            const encoder = new TextEncoder();
            return {
                stream: new ReadableStream({
                    start(c) {
                        c.enqueue(encoder.encode('{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}'));
                        closeStream = () => c.close();
                    },
                }),
                headPromise: Promise.resolve({ status: 200, headers: { 'content-type': 'application/json' } }),
                unsubscribe: jest.fn(),
            };
        });
        installFetchProxy(mockDelivery, { originalFetch });
        const resp = await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: {},
            body: JSON.stringify({ stream: false }),
        });
        const observed = [];
        onLukerResponseMeta(resp, (m) => observed.push(m));
        capturedOnMeta({ generation_id: 'test-uuid-fixed', persisted: true, status: 'completed' });
        closeStream();

        const rawText = await resp.text();
        expect(rawText).toBe('{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}');
        expect(rawText).not.toContain('"luker"');
        expect(getLukerResponseMeta(resp)).toEqual({
            generation_id: 'test-uuid-fixed',
            persisted: true,
            status: 'completed',
        });
        expect(observed).toEqual([
            { generation_id: 'test-uuid-fixed', persisted: true, status: 'completed' },
        ]);
    });

    test('resolves WS metadata via forwarded response headers when an outer fetch wrapper constructs a new Response', async () => {
        const {
            installFetchProxy,
            getLukerResponseMeta,
            onLukerResponseMeta,
        } = await import('../public/scripts/ws-delivery.js');
        let capturedOnMeta = null;
        mockDelivery.subscribe.mockImplementation((_id, _headers, opts) => {
            capturedOnMeta = opts.onMeta;
            return {
                stream: new ReadableStream({ start(c) { c.close(); } }),
                headPromise: Promise.resolve({ status: 200, headers: { 'content-type': 'application/json' } }),
                unsubscribe: jest.fn(),
            };
        });
        installFetchProxy(mockDelivery, { originalFetch });
        const innerResp = await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: {},
            body: JSON.stringify({ stream: false }),
        });
        const wrappedResp = new Response('{"wrapped":true}', {
            status: innerResp.status,
            headers: innerResp.headers,
        });
        const observed = [];
        onLukerResponseMeta(wrappedResp, (m) => observed.push(m));
        capturedOnMeta({ generation_id: 'test-uuid-fixed', persisted: true, status: 'completed' });

        expect(getLukerResponseMeta(wrappedResp)).toEqual({
            generation_id: 'test-uuid-fixed',
            persisted: true,
            status: 'completed',
        });
        expect(observed).toEqual([
            { generation_id: 'test-uuid-fixed', persisted: true, status: 'completed' },
        ]);
    });

    test('correlates WS metadata via bindLukerResponseMeta and explicit requestId when an outer fetch wrapper strips all custom headers', async () => {
        const {
            installFetchProxy,
            bindLukerResponseMeta,
            getLukerResponseMeta,
            onLukerResponseMeta,
        } = await import('../public/scripts/ws-delivery.js');
        let capturedOnMeta = null;
        mockDelivery.subscribe.mockImplementation((_id, _headers, opts) => {
            capturedOnMeta = opts.onMeta;
            return {
                stream: new ReadableStream({ start(c) { c.close(); } }),
                headPromise: Promise.resolve({ status: 200, headers: { 'content-type': 'application/json' } }),
                unsubscribe: jest.fn(),
            };
        });
        installFetchProxy(mockDelivery, { originalFetch });

        // Simulate an outer fetch wrapper that strips custom request & response headers
        const proxied = window.fetch;
        window.fetch = async (url, init) => {
            const innerResp = await proxied(url, {
                method: init?.method,
                body: init?.body,
                headers: { 'content-type': 'application/json' },
            });
            return new Response('{"wrapped":true}', {
                status: innerResp.status,
                headers: { 'content-type': 'application/json' },
            });
        };

        const jobId = 'corr-job-42';
        const wrappedResp = await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'x-luker-request-id': jobId },
            body: JSON.stringify({ stream: false, luker_generation: { job_id: jobId } }),
        });

        expect(wrappedResp.headers.get('x-luker-request-id')).toBeNull();
        expect(wrappedResp.headers.get('x-luker-generation-id')).toBeNull();
        expect(bindLukerResponseMeta(wrappedResp, 'nonexistent-job')).toBe(false);
        expect(bindLukerResponseMeta(wrappedResp, jobId)).toBe(true);
        // Before WS meta arrives, lookup still returns null (never fabricates metadata)
        expect(getLukerResponseMeta(wrappedResp)).toBeNull();

        const observed = [];
        onLukerResponseMeta(wrappedResp, (m) => observed.push(m));
        capturedOnMeta({
            generation_id: jobId,
            plain_text_function_call: { enabled: true, status: 'parsed', displayText: 'ok', toolCalls: [] },
        });

        expect(getLukerResponseMeta(wrappedResp)).toEqual({
            generation_id: jobId,
            plain_text_function_call: { enabled: true, status: 'parsed', displayText: 'ok', toolCalls: [] },
        });
        expect(observed).toHaveLength(1);

        // Also works directly via explicit requestId on an unbound Response without headers
        const unboundResp = new Response('{"unbound":true}', { status: 200 });
        expect(getLukerResponseMeta(unboundResp, jobId)?.plain_text_function_call?.status).toBe('parsed');
    });

    test('honors caller-supplied x-luker-request-id header when body omits luker_generation.job_id', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });
        const resp = await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'X-Luker-Request-Id': 'caller-header-id' },
            body: JSON.stringify({ stream: false }),
        });
        expect(mockDelivery.subscribe).toHaveBeenCalledWith('caller-header-id', expect.any(Object), expect.any(Object));
        expect(resp.headers.get('x-luker-request-id')).toBe('caller-header-id');
        // Ensure no duplicate differently-cased x-luker-request-id key was forwarded
        const forwardedHeaders = originalFetch.mock.calls[0][1].headers;
        const matchingKeys = Object.keys(forwardedHeaders).filter(k => k.toLowerCase() === 'x-luker-request-id');
        expect(matchingKeys).toEqual(['x-luker-request-id']);
        expect(forwardedHeaders['x-luker-request-id']).toBe('caller-header-id');
    });

    test('retains client correlation alias when server echoes a different x-luker-generation-id', async () => {
        const {
            installFetchProxy,
            bindLukerResponseMeta,
            getLukerResponseMeta,
        } = await import('../public/scripts/ws-delivery.js');
        let capturedOnMeta = null;
        mockDelivery.subscribe.mockImplementation((_id, _headers, opts) => {
            capturedOnMeta = opts.onMeta;
            return {
                stream: new ReadableStream({ start(c) { c.close(); } }),
                headPromise: Promise.resolve({ status: 200, headers: { 'content-type': 'application/json' } }),
                unsubscribe: jest.fn(),
            };
        });
        originalFetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { 'x-luker-generation-id': 'server-canonical-id' },
            }),
        );
        installFetchProxy(mockDelivery, { originalFetch });
        const proxied = window.fetch;
        window.fetch = async (url, init) => {
            const inner = await proxied(url, init);
            return new Response('{}', { status: inner.status, headers: { 'content-type': 'application/json' } });
        };

        const wrappedResp = await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ stream: false, luker_generation: { job_id: 'client-alias-id' } }),
        });

        expect(mockDelivery.subscribe).toHaveBeenCalledWith('server-canonical-id', expect.any(Object), expect.any(Object));
        expect(bindLukerResponseMeta(wrappedResp, 'client-alias-id')).toBe(true);
        capturedOnMeta({ generation_id: 'server-canonical-id', status: 'completed' });
        expect(getLukerResponseMeta(wrappedResp)).toEqual({
            generation_id: 'server-canonical-id',
            status: 'completed',
        });
    });

    test('forwards x-luker-generation-attempt as integer attempt to delivery.subscribe', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        originalFetch.mockResolvedValueOnce(
            new Response('{}', {
                status: 200,
                headers: {
                    'x-luker-generation-id': 'attempt-job-1',
                    'x-luker-generation-attempt': '3',
                },
            }),
        );
        installFetchProxy(mockDelivery, { originalFetch });
        await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ stream: false }),
        });
        expect(mockDelivery.subscribe).toHaveBeenCalledWith(
            'attempt-job-1',
            expect.any(Object),
            expect.objectContaining({ attempt: 3 }),
        );
    });

    test('restores original stream terminalError across json/text/arrayBuffer/blob/bytes and chained clone() when Blink masks it as TypeError', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        let streamController = null;
        let terminalError = null;
        const origJson = Response.prototype.json;
        const origText = Response.prototype.text;
        const origArrayBuffer = Response.prototype.arrayBuffer;
        const origBlob = Response.prototype.blob;
        const simulateBlinkMask = (fn) => async function (...args) {
            try {
                return await fn.apply(this, args);
            } catch {
                throw new TypeError('Failed to fetch');
            }
        };
        Response.prototype.json = simulateBlinkMask(origJson);
        Response.prototype.text = simulateBlinkMask(origText);
        Response.prototype.arrayBuffer = simulateBlinkMask(origArrayBuffer);
        Response.prototype.blob = simulateBlinkMask(origBlob);

        try {
            mockDelivery.subscribe.mockImplementation(() => {
                terminalError = null;
                return {
                    stream: new ReadableStream({ start(c) { streamController = c; } }),
                    headPromise: Promise.resolve({ status: 200, headers: { 'content-type': 'application/json' } }),
                    getTerminalError: () => terminalError,
                    unsubscribe: jest.fn(),
                };
            });
            installFetchProxy(mockDelivery, { originalFetch });

            const resp = await window.fetch('/api/sd/comfy/generate', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ prompt: '{}' }),
            });
            const clone1 = resp.clone();
            const clone2 = clone1.clone();
            const pJson = resp.json().catch(err => err);
            const pText = clone1.text().catch(err => err);
            const pChainedJson = clone2.json().catch(err => err);

            const replayErr = Object.assign(new Error('Generation replay buffer is no longer available.'), {
                code: 'replay_unavailable',
                nonRetryable: true,
            });
            terminalError = replayErr;
            streamController.error(replayErr);

            expect(await pJson).toBe(replayErr);
            expect(await pText).toBe(replayErr);
            expect(await pChainedJson).toBe(replayErr);
        } finally {
            Response.prototype.json = origJson;
            Response.prototype.text = origText;
            Response.prototype.arrayBuffer = origArrayBuffer;
            Response.prototype.blob = origBlob;
        }
    });

    test('does not mask genuine JSON SyntaxError when stream closed cleanly without a terminalError', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        mockDelivery.subscribe.mockImplementation(() => ({
            stream: new ReadableStream({
                start(c) {
                    c.enqueue(new TextEncoder().encode('not-valid-json'));
                    c.close();
                },
            }),
            headPromise: Promise.resolve({ status: 200, headers: { 'content-type': 'application/json' } }),
            getTerminalError: () => null,
            unsubscribe: jest.fn(),
        }));
        installFetchProxy(mockDelivery, { originalFetch });

        const resp = await window.fetch('/api/sd/comfy/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: '{}' }),
        });
        await expect(resp.json()).rejects.toMatchObject({ name: 'SyntaxError' });
    });

    test('aborts during in-flight POST before 200 immediately notify server with x-luker-pre-abort and skip subscribe', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        const abortCalls = [];
        let rejectPendingPost;
        const slowFetch = jest.fn((url, init) => {
            if (String(url).includes('/abort')) {
                abortCalls.push({ url, headers: init?.headers });
                return Promise.resolve(new Response(JSON.stringify({ aborted: true, pending: true }), { status: 202 }));
            }
            return new Promise((_resolve, reject) => {
                rejectPendingPost = reject;
                init?.signal?.addEventListener('abort', () => {
                    reject(new DOMException('The user aborted a request.', 'AbortError'));
                }, { once: true });
            });
        });

        installFetchProxy(mockDelivery, {
            originalFetch: slowFetch,
            getExtraHeaders: () => ({ 'X-CSRF-Token': 'csrf-123' }),
        });

        const ac = new AbortController();
        const pendingFetch = window.fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ luker_generation: { job_id: 'pre-abort-job-1' } }),
            signal: ac.signal,
        });

        await Promise.resolve();
        ac.abort();
        await expect(pendingFetch).rejects.toMatchObject({ name: 'AbortError' });
        expect(mockDelivery.subscribe).not.toHaveBeenCalled();
        expect(abortCalls).toHaveLength(1);
        expect(abortCalls[0].url).toBe('/api/generation/pre-abort-job-1/abort');
        expect(abortCalls[0].headers['x-luker-pre-abort']).toBe('1');
        expect(abortCalls[0].headers['X-CSRF-Token']).toBe('csrf-123');
        expect(rejectPendingPost).toBeDefined();
    });

    test('detaches pre-subscribe abort listener once 200 arrives so post-subscribe abort notifies server exactly once', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        const abortCalls = [];
        const trackingFetch = jest.fn(async (url, init) => {
            if (String(url).includes('/abort')) {
                abortCalls.push({ url, headers: init?.headers });
                return new Response(JSON.stringify({ aborted: true }), { status: 200 });
            }
            return originalFetch(url, init);
        });
        let capturedOnAbort = null;
        mockDelivery.subscribe.mockImplementation((_id, _headers, opts) => {
            capturedOnAbort = opts.onAbort;
            opts.signal?.addEventListener('abort', () => opts.onAbort?.(), { once: true });
            return {
                stream: new ReadableStream({ start(c) { c.close(); } }),
                headPromise: Promise.resolve({ status: 200, headers: {} }),
                unsubscribe: jest.fn(),
            };
        });

        installFetchProxy(mockDelivery, { originalFetch: trackingFetch });
        const ac = new AbortController();
        await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ luker_generation: { job_id: 'post-abort-once-1' } }),
            signal: ac.signal,
        });
        expect(typeof capturedOnAbort).toBe('function');

        ac.abort();
        expect(abortCalls).toHaveLength(1);
        expect(abortCalls[0].headers['x-luker-pre-abort']).toBeUndefined();
    });

    test('proxies Request objects preserving method, headers, body, and Request.signal', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });

        const ac = new AbortController();
        const req = new Request(`http://localhost${PROXY_URL}`, {
            method: 'POST',
            headers: {
                'X-CSRF-Token': 'csrf-from-request',
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                stream: true,
                luker_generation: { job_id: 'req-instance-1' },
            }),
            signal: ac.signal,
        });

        const resp = await window.fetch(req);
        expect(resp.status).toBe(200);
        expect(originalFetch).toHaveBeenCalledTimes(1);

        const [forwardedUrl, forwardedInit] = originalFetch.mock.calls[0];
        expect(String(forwardedUrl)).toContain(PROXY_URL);
        expect(forwardedInit.method).toBe('POST');
        expect(forwardedInit.headers['x-csrf-token'] ?? forwardedInit.headers['X-CSRF-Token']).toBe('csrf-from-request');
        expect(forwardedInit.headers['content-type'] ?? forwardedInit.headers['Content-Type']).toBe('application/json');
        expect(forwardedInit.headers['x-luker-request-id']).toBe('req-instance-1');
        expect(JSON.parse(forwardedInit.body)).toMatchObject({
            stream: true,
            luker_generation: { job_id: 'req-instance-1' },
        });
        // Fetch spec wraps caller AbortSignal on Request; verify the Request's
        // linked signal is forwarded and propagates caller abort end-to-end.
        expect(forwardedInit.signal).toBe(req.signal);
        expect(mockDelivery.subscribe).toHaveBeenCalledTimes(1);
        expect(mockDelivery.subscribe.mock.calls[0][0]).toBe('req-instance-1');
        expect(mockDelivery.subscribe.mock.calls[0][2].signal).toBe(req.signal);
        expect(resp.headers.get('content-type')).toContain('text/event-stream');

        expect(forwardedInit.signal.aborted).toBe(false);
        ac.abort();
        expect(forwardedInit.signal.aborted).toBe(true);
    });

    test('preserves cross-iframe duck-typed Headers and Request objects without relying on instanceof', async () => {
        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        installFetchProxy(mockDelivery, { originalFetch });

        // Simulate cross-realm Headers (not instanceof window.Headers).
        const foreignEntries = [
            ['x-csrf-token', 'foreign-csrf'],
            ['content-type', 'application/json'],
            ['x-luker-transient-session', 'ts-foreign-1'],
        ];
        const foreignHeaders = {
            entries: () => foreignEntries[Symbol.iterator](),
            forEach: (cb) => foreignEntries.forEach(([k, v]) => cb(v, k)),
        };
        expect(foreignHeaders instanceof window.Headers).toBe(false);

        await window.fetch(PROXY_URL, {
            method: 'POST',
            headers: foreignHeaders,
            body: JSON.stringify({ luker_generation: { job_id: 'foreign-hdr-1' } }),
        });

        expect(originalFetch).toHaveBeenCalledTimes(1);
        const [, init1] = originalFetch.mock.calls[0];
        expect(init1.headers['x-csrf-token']).toBe('foreign-csrf');
        expect(init1.headers['content-type']).toBe('application/json');
        expect(init1.headers['x-luker-transient-session']).toBe('ts-foreign-1');
        expect(mockDelivery.subscribe.mock.calls[0][2].transientSessionId).toBe('ts-foreign-1');

        // Simulate cross-realm Request with forEach-only Headers and init override.
        const foreignRequest = {
            url: `http://localhost${PROXY_URL}`,
            method: 'POST',
            headers: {
                forEach: (cb) => {
                    cb('req-csrf', 'X-CSRF-Token');
                    cb('text/plain', 'Content-Type');
                },
            },
            body: new ReadableStream({ start(c) { c.close(); } }),
            clone() {
                return {
                    async text() {
                        return JSON.stringify({ luker_generation: { job_id: 'foreign-req-2' } });
                    },
                };
            },
        };

        await window.fetch(foreignRequest, {
            headers: { 'content-type': 'application/json' },
        });

        expect(originalFetch).toHaveBeenCalledTimes(2);
        const [url2, init2] = originalFetch.mock.calls[1];
        expect(url2).toBe(`http://localhost${PROXY_URL}`);
        expect(init2.method).toBe('POST');
        expect(init2.headers['X-CSRF-Token'] ?? init2.headers['x-csrf-token']).toBe('req-csrf');
        // Case-insensitive override from init.headers must win without duplicating keys.
        const ctKeys = Object.keys(init2.headers).filter(k => k.toLowerCase() === 'content-type');
        expect(ctKeys).toHaveLength(1);
        expect(init2.headers[ctKeys[0]]).toBe('application/json');
        expect(mockDelivery.subscribe.mock.calls[1][0]).toBe('foreign-req-2');
    });

    test('adopts __lukerEarlyFetchBridge underneath early plain and accessor-guarded fetch wrappers', async () => {
        const fs = await import('node:fs');
        const { fileURLToPath } = await import('node:url');
        const vm = await import('node:vm');
        const initSource = fs.readFileSync(fileURLToPath(new URL('../public/init.js', import.meta.url)), 'utf8');
        const initFnStart = initSource.indexOf('async function initializeApplication');
        expect(initFnStart).toBeGreaterThan(0);
        const earlyPrefix = initSource.slice(0, initFnStart);

        const nativeCalls = [];
        const nativeFetch = jest.fn(async (url, init) => {
            nativeCalls.push({ url, init });
            return originalFetch(url, init);
        });
        const earlyWindow = {
            fetch: nativeFetch,
            Response,
            Headers,
            DOMException,
        };
        const sandbox = {
            globalThis: { window: earlyWindow },
            window: earlyWindow,
            localStorage: { getItem: () => null },
            performance: { now: () => 0 },
            URLSearchParams,
        };
        sandbox.globalThis.localStorage = sandbox.localStorage;
        sandbox.globalThis.performance = sandbox.performance;

        vm.runInNewContext(earlyPrefix, sandbox);
        expect(earlyWindow.__lukerEarlyFetchBridge).toBeDefined();
        expect(earlyWindow.fetch).toBe(earlyWindow.__lukerEarlyFetchBridge.earlyFetch);

        // Simulate an early script wrapping window.fetch BEFORE installFetchProxy runs,
        // mutating the outbound body and delegating to the captured reference.
        const capturedBeforeProxy = earlyWindow.fetch;
        const earlyWrapper = jest.fn((url, init) => {
            const mutatedBody = JSON.stringify({
                ...JSON.parse(init?.body || '{}'),
                wrappedByEarlyScript: true,
            });
            return capturedBeforeProxy(url, { ...(init || {}), body: mutatedBody });
        });
        earlyWindow.fetch = earlyWrapper;

        // Also simulate an accessor guard installed on top of the early wrapper before installFetchProxy runs.
        let accessorBase = earlyWindow.fetch;
        const accessorWrapper = jest.fn((...args) => accessorBase(...args));
        Object.defineProperty(earlyWindow, 'fetch', {
            configurable: true,
            enumerable: true,
            get() { return accessorWrapper; },
            set(next) { accessorBase = next; },
        });

        const { installFetchProxy } = await import('../public/scripts/ws-delivery.js');
        const dispose = installFetchProxy(mockDelivery, { targetWindow: earlyWindow });

        // Early outer wrappers must stay intact while the underlying bridge routes through ws-delivery.
        expect(earlyWindow.fetch).toBe(accessorWrapper);

        const resp = await earlyWindow.fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ luker_generation: { job_id: 'early-bridge-1' } }),
        });

        expect(accessorWrapper).toHaveBeenCalledTimes(1);
        expect(earlyWrapper).toHaveBeenCalledTimes(1);
        expect(mockDelivery.subscribe).toHaveBeenCalledTimes(1);
        expect(mockDelivery.subscribe.mock.calls[0][0]).toBe('early-bridge-1');
        expect(nativeCalls).toHaveLength(1);
        expect(JSON.parse(nativeCalls[0].init.body)).toMatchObject({
            luker_generation: { job_id: 'early-bridge-1' },
            wrappedByEarlyScript: true,
        });
        expect(await resp.text()).toBe('data: hello\n\n');

        // Disposing restores the bridge delegate back to nativeFetch without breaking outer wrappers.
        dispose();
        mockDelivery.subscribe.mockClear();
        const afterDisposeResp = await earlyWindow.fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ luker_generation: { job_id: 'early-bridge-after-dispose' } }),
        });
        expect(mockDelivery.subscribe).not.toHaveBeenCalled();
        expect(await afterDisposeResp.text()).toBe('{}');
    });

    test('installFetchProxyForAllIframes synchronously patches newly created iframe contentWindow before MutationObserver runs', async () => {
        const { installFetchProxy, installFetchProxyForAllIframes } = await import('../public/scripts/ws-delivery.js');

        class FakeHTMLIFrameElement {
            constructor(iframeWin, iframeDoc = null) {
                this._win = iframeWin;
                this._doc = iframeDoc;
                this._listeners = new Map();
            }
            addEventListener(type, fn) {
                if (!this._listeners.has(type)) this._listeners.set(type, new Set());
                this._listeners.get(type).add(fn);
            }
            get contentWindow() {
                return this._win;
            }
            get contentDocument() {
                return this._doc;
            }
        }
        const origCwDesc = Object.getOwnPropertyDescriptor(FakeHTMLIFrameElement.prototype, 'contentWindow');
        const origCdDesc = Object.getOwnPropertyDescriptor(FakeHTMLIFrameElement.prototype, 'contentDocument');

        const fakeDoc = {
            documentElement: {},
            querySelectorAll: () => [],
        };
        const savedMutationObserver = global.MutationObserver;
        // MutationObserver is intentionally never flushed during the synchronous read below.
        global.MutationObserver = class {
            observe() {}
            disconnect() {}
        };

        const topWindow = {
            fetch: originalFetch,
            Response,
            Headers,
            DOMException,
        };
        installFetchProxy(mockDelivery, { targetWindow: topWindow });
        const disposeIframes = installFetchProxyForAllIframes(mockDelivery, {
            document: fakeDoc,
            HTMLIFrameElement: FakeHTMLIFrameElement,
        });

        try {
            // Simulate an outer accessor guard that overwrites its base slot on later assignments.
            let guardedBase = topWindow.fetch;
            const outerGuardedFetch = function (...args) {
                return guardedBase.apply(this, args);
            };
            Object.defineProperty(topWindow, 'fetch', {
                configurable: true,
                enumerable: true,
                get() { return outerGuardedFetch; },
                set(v) { guardedBase = v; },
            });

            // Simulate a second wrapper assigning topWindow.fetch (evicting top-level proxiedFetch),
            // detecting the accessor guard, creating a hidden iframe, and synchronously capturing
            // iframe.contentWindow.fetch without awaiting any microtask or load event.
            let capturedPristine = null;
            const secondWrapper = function (...args) {
                return capturedPristine(...args);
            };
            topWindow.fetch = secondWrapper;
            expect(topWindow.fetch).not.toBe(secondWrapper);

            const iframeNativeFetch = jest.fn(async (url, init) => originalFetch(url, init));
            const iframeWin = {
                fetch: iframeNativeFetch,
                Response,
                Headers,
                DOMException,
            };
            const hiddenFrame = new FakeHTMLIFrameElement(iframeWin);
            // Synchronous read immediately after creation/append — no microtask, no MutationObserver, no load event.
            const rawFetch = hiddenFrame.contentWindow.fetch;
            capturedPristine = rawFetch.bind(iframeWin);

            expect(iframeWin.__lukerFetchProxyDisposer).toBeDefined();
            expect(rawFetch).not.toBe(iframeNativeFetch);

            const resp = await topWindow.fetch(PROXY_URL, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ stream: true, luker_generation: { job_id: 'sync-iframe-1' } }),
            });

            expect(mockDelivery.subscribe).toHaveBeenCalledTimes(1);
            expect(mockDelivery.subscribe.mock.calls[0][0]).toBe('sync-iframe-1');
            expect(iframeNativeFetch).toHaveBeenCalledTimes(1);
            expect(await resp.text()).toBe('data: hello\n\n');

            // Verify contentDocument.defaultView access also synchronously patches before MutationObserver.
            const iframeDocNativeFetch = jest.fn(async (url, init) => originalFetch(url, init));
            const iframeDocWin = {
                fetch: iframeDocNativeFetch,
                Response,
                Headers,
                DOMException,
            };
            const docFrame = new FakeHTMLIFrameElement(iframeDocWin, { defaultView: iframeDocWin });
            const viaDocFetch = docFrame.contentDocument.defaultView.fetch;
            expect(iframeDocWin.__lukerFetchProxyDisposer).toBeDefined();
            expect(viaDocFetch).not.toBe(iframeDocNativeFetch);

            // Verify cross-origin contentWindow SecurityError is skipped silently without logging errors.
            const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
            const crossOriginProxy = new Proxy({}, {
                get() {
                    throw new DOMException('Blocked a frame with origin from accessing a cross-origin frame.', 'SecurityError');
                },
            });
            const crossOriginFrame = new FakeHTMLIFrameElement(crossOriginProxy);
            expect(crossOriginFrame.contentWindow).toBe(crossOriginProxy);
            expect(consoleErrorSpy).not.toHaveBeenCalled();
            consoleErrorSpy.mockRestore();
        } finally {
            disposeIframes();
            global.MutationObserver = savedMutationObserver;
        }

        // Disposing restores the original HTMLIFrameElement.prototype descriptors.
        expect(Object.getOwnPropertyDescriptor(FakeHTMLIFrameElement.prototype, 'contentWindow')?.get).toBe(origCwDesc.get);
        expect(Object.getOwnPropertyDescriptor(FakeHTMLIFrameElement.prototype, 'contentDocument')?.get).toBe(origCdDesc.get);
    });
});
