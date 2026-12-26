// SPDX-License-Identifier: AGPL-3.0-or-later
import http from 'node:http';
import { jest } from '@jest/globals';
import { dispatchSdFalai } from '../../../../../src/luker-dispatch/providers/sd/falai.js';

function fakeCtx({ body = {}, onFetch, onUntrustedFetch, secret = 'falai-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    return {
        body: { model: 'flux/schnell', prompt: 'a cat', width: 512, height: 512, steps: 20, guidance: 3, seed: 1, ...body },
        user: { handle: 'u', directories: {}, profile: { handle: 'u' } },
        signal: signal || ac.signal,
        fetch: onFetch,
        untrustedFetch: onUntrustedFetch,
        secrets: { read: jest.fn(() => secret) },
        generation: { startJob: jest.fn(() => null), appendEvent: jest.fn(), hasActiveKeepAliveJob: jest.fn(() => false) },
        inspection: {
            start: jest.fn(), attach: jest.fn(), fail: jest.fn(),
            startImage: jest.fn(), completeImage: jest.fn(), failImage: jest.fn(), abort: jest.fn(),
        },
        emit: {
            head: (h) => emitted.push({ kind: 'head', data: h }),
            chunk: (b) => emitted.push({ kind: 'chunk', data: b }),
            end: () => emitted.push({ kind: 'end' }),
            error: (e) => emitted.push({ kind: 'error', error: e }),
        },
        _emitted: emitted,
    };
}

const chunkToStr = (c) => Buffer.from(c.data).toString('utf8');
const FAST_POLL = { pollIntervalMs: 0 };

describe('dispatchSdFalai', () => {
    test('happy path: submit → COMPLETED → emit {image}, uses Key auth scheme', async () => {
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (/queue\.fal\.run\/fal-ai\/flux\/schnell$/.test(s)) {
                return new Response(JSON.stringify({ status_url: 'https://queue.fal.run/status/1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://queue.fal.run/status/1') {
                return new Response(JSON.stringify({ status: 'COMPLETED', response_url: 'https://queue.fal.run/result/1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://queue.fal.run/result/1') {
                return new Response(JSON.stringify({ detail: null, images: [{ url: 'https://cdn.fal.ai/x.png' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://cdn.fal.ai/x.png') {
                return new Response(Buffer.from([7, 8, 9]), { status: 200 });
            }
            return new Response('nope', { status: 500 });
        });
        const untrustedFetch = jest.fn(async () => new Response(Buffer.from([7, 8, 9]), { status: 200 }));
        const ctx = fakeCtx({ onFetch: fetchMock, onUntrustedFetch: untrustedFetch });
        await dispatchSdFalai(ctx, FAST_POLL);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const payload = JSON.parse(chunkToStr(chunks[0]));
        expect(payload.image).toBe(Buffer.from([7, 8, 9]).toString('base64'));
        const [, firstInit] = fetchMock.mock.calls[0];
        expect(firstInit.headers.Authorization).toBe('Key falai-key');
        expect(firstInit.signal).toBeDefined();
        expect(untrustedFetch).toHaveBeenCalledTimes(1);
        expect(untrustedFetch.mock.calls[0][1].agent).toBeDefined();
        expect(untrustedFetch.mock.calls[0][1].headers?.Authorization).toBeUndefined();
    });

    test('multi-attempt: IN_QUEUE → IN_PROGRESS → COMPLETED', async () => {
        let statusCount = 0;
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (s.endsWith('flux/schnell')) {
                return new Response(JSON.stringify({ status_url: 'https://queue.fal.run/status/2' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://queue.fal.run/status/2') {
                statusCount++;
                if (statusCount === 1) return new Response(JSON.stringify({ status: 'IN_QUEUE' }), { status: 200, headers: { 'content-type': 'application/json' } });
                if (statusCount === 2) return new Response(JSON.stringify({ status: 'IN_PROGRESS' }), { status: 200, headers: { 'content-type': 'application/json' } });
                return new Response(JSON.stringify({ status: 'COMPLETED', response_url: 'https://queue.fal.run/result/2' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://queue.fal.run/result/2') {
                return new Response(JSON.stringify({ detail: null, images: [{ url: 'https://cdn.fal.ai/y.png' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(Buffer.from([1]), { status: 200 });
        });
        const untrustedFetch = jest.fn(async () => new Response(Buffer.from([1]), { status: 200 }));
        const ctx = fakeCtx({ onFetch: fetchMock, onUntrustedFetch: untrustedFetch });
        await dispatchSdFalai(ctx, FAST_POLL);
        expect(statusCount).toBeGreaterThanOrEqual(3);
        expect(ctx._emitted.filter(e => e.kind === 'chunk')).toHaveLength(1);
        expect(untrustedFetch).toHaveBeenCalledTimes(1);
        expect(untrustedFetch.mock.calls[0][1].headers?.Authorization).toBeUndefined();
    });

    test('missing API key → emit.error, no fetch', async () => {
        const fetchMock = jest.fn();
        const ctx = fakeCtx({ secret: '', onFetch: fetchMock });
        await dispatchSdFalai(ctx);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(ctx._emitted.filter(e => e.kind === 'error').length).toBeGreaterThan(0);
    });

    test('queue-submit HTTP 500 → head+chunk+end with raw error body (no emit.error)', async () => {
        const fetchMock = jest.fn(async () => new Response('falai blew up', { status: 500 }));
        const ctx = fakeCtx({ onFetch: fetchMock });
        await dispatchSdFalai(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(500);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        expect(new TextDecoder().decode(chunks[0].data)).toBe('falai blew up');
        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.failImage).toHaveBeenCalled();
        expect(ctx.inspection.failImage.mock.calls[0][1]).toBe(500);
    });

    test('abort during polling delay cancels immediately via inspection.abort with code aborted', async () => {
        const ac = new AbortController();
        const fetchMock = jest.fn(async () => new Response(JSON.stringify({ status_url: 'https://queue.fal.run/status/abort' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }));
        const emitted = [];
        const ctx = fakeCtx({ onFetch: fetchMock, signal: ac.signal });
        ctx.emit.error = (e, opts) => emitted.push({ kind: 'error', error: e, opts });

        const runPromise = dispatchSdFalai(ctx);
        setTimeout(() => ac.abort(), 30);
        await runPromise;

        expect(ctx.inspection.abort).toHaveBeenCalledTimes(1);
        expect(ctx.inspection.failImage).not.toHaveBeenCalled();
        expect(emitted[0]?.opts?.code).toBe('aborted');
    });

    test('supports custom base_url via resolveSdApiUrl with keyless access', async () => {
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (s === 'https://fal-gw.example/fal-ai/flux/schnell') {
                return new Response(JSON.stringify({ status_url: 'https://fal-gw.example/status/1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://fal-gw.example/status/1') {
                return new Response(JSON.stringify({ status: 'COMPLETED', response_url: 'https://fal-gw.example/result/1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://fal-gw.example/result/1') {
                return new Response(JSON.stringify({ detail: null, images: [{ url: 'https://fal-gw.example/img.png' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(Buffer.from([1, 2]), { status: 200 });
        });
        const ctx = fakeCtx({ body: { base_url: 'https://fal-gw.example/fal-ai' }, secret: '', onFetch: fetchMock });
        await dispatchSdFalai(ctx, FAST_POLL);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://fal-gw.example/fal-ai/flux/schnell');
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
        expect(ctx._emitted.filter(e => e.kind === 'chunk')).toHaveLength(1);
    });

    test('blocks cross-host private-network image URLs and never leaks Authorization header cross-host', async () => {
        let privateHits = 0;
        const privateServer = http.createServer((_req, res) => {
            privateHits += 1;
            res.writeHead(200, { 'content-type': 'image/png' });
            res.end(Buffer.from([9, 9, 9]));
        });
        await new Promise(resolve => privateServer.listen(0, '127.0.0.1', resolve));
        const { port } = privateServer.address();
        try {
            const fetchMock = jest.fn(async (url) => {
                const s = String(url);
                if (s.endsWith('flux/schnell')) {
                    return new Response(JSON.stringify({ status_url: 'https://queue.fal.run/status/ssrf' }), { status: 200, headers: { 'content-type': 'application/json' } });
                }
                if (s === 'https://queue.fal.run/status/ssrf') {
                    return new Response(JSON.stringify({ status: 'COMPLETED', response_url: 'https://queue.fal.run/result/ssrf' }), { status: 200, headers: { 'content-type': 'application/json' } });
                }
                return new Response(
                    JSON.stringify({ detail: null, images: [{ url: `http://127.0.0.1:${port}/secret.png` }] }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            });
            const ctx = fakeCtx({ onFetch: fetchMock });
            await dispatchSdFalai(ctx, FAST_POLL);
            expect(ctx._emitted.filter(e => e.kind === 'chunk')).toHaveLength(0);
            expect(ctx._emitted.filter(e => e.kind === 'error').length).toBeGreaterThan(0);
            expect(privateHits).toBe(0);
        } finally {
            privateServer.closeAllConnections?.();
            await new Promise(resolve => privateServer.close(resolve));
        }
    });

    test('strips Authorization header and attaches untrusted agent when status_url or response_url points to a third-party host', async () => {
        const fetchMock = jest.fn(async () => new Response(
            JSON.stringify({ status_url: 'https://thirdparty-status.example/status/1' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        ));
        const untrustedFetch = jest.fn(async (url) => {
            const s = String(url);
            if (s === 'https://thirdparty-status.example/status/1') {
                return new Response(
                    JSON.stringify({ status: 'COMPLETED', response_url: 'https://thirdparty-result.example/result/1' }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            if (s === 'https://thirdparty-result.example/result/1') {
                return new Response(
                    JSON.stringify({ detail: null, images: [{ url: 'https://cdn.fal.ai/z.png' }] }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            return new Response(Buffer.from([5, 6]), { status: 200 });
        });
        const ctx = fakeCtx({ onFetch: fetchMock, onUntrustedFetch: untrustedFetch });
        await dispatchSdFalai(ctx, FAST_POLL);
        expect(untrustedFetch).toHaveBeenCalledTimes(3);
        for (const [, init] of untrustedFetch.mock.calls) {
            expect(init.agent).toBeDefined();
            expect(init.headers?.Authorization).toBeUndefined();
        }
    });
});
