// SPDX-License-Identifier: AGPL-3.0-or-later
import http from 'node:http';
import { jest } from '@jest/globals';
import { dispatchSdBfl } from '../../../../../src/luker-dispatch/providers/sd/bfl.js';

function fakeCtx({ body = {}, onFetch, onUntrustedFetch, secret = 'bfl-key', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    return {
        body: { model: 'flux-pro', prompt: 'a cat', width: 1024, height: 1024, steps: 20, guidance: 3, seed: 42, ...body },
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

// jest.useFakeTimers doesn't play well with node-fetch Response promises;
// tests use a small number of real 2500ms polls. testTimeout=15000 gives
// ~5 polls of headroom which is plenty.

describe('dispatchSdBfl', () => {
    test('happy path: submit → poll → Ready → emit {image}', async () => {
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (/api\.bfl\.ai\/v1\/flux-pro$/.test(s)) {
                return new Response(JSON.stringify({ id: 'task-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s.includes('/get_result')) {
                return new Response(JSON.stringify({ status: 'Ready', result: { sample: 'https://cdn.bfl.ml/x.jpg' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://cdn.bfl.ml/x.jpg') {
                return new Response(Buffer.from([1, 2, 3]), { status: 200 });
            }
            return new Response('nope', { status: 500 });
        });
        const untrustedFetch = jest.fn(async () => new Response(Buffer.from([1, 2, 3]), { status: 200 }));
        const ctx = fakeCtx({ onFetch: fetchMock, onUntrustedFetch: untrustedFetch });
        await dispatchSdBfl(ctx);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const payload = JSON.parse(chunkToStr(chunks[0]));
        expect(payload.image).toBe(Buffer.from([1, 2, 3]).toString('base64'));
        expect(untrustedFetch).toHaveBeenCalledTimes(1);
        expect(untrustedFetch.mock.calls[0][1].agent).toBeDefined();
        const [firstUrl, firstInit] = fetchMock.mock.calls[0];
        expect(String(firstUrl)).toBe('https://api.bfl.ai/v1/flux-pro');
        expect(firstInit.headers['x-key']).toBe('bfl-key');
        expect(firstInit.signal).toBeDefined();
    }, 15000);

    test('multi-attempt: Pending → Ready', async () => {
        let pollCount = 0;
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (/api\.bfl\.ai\/v1\/flux-pro$/.test(s)) {
                return new Response(JSON.stringify({ id: 'task-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s.includes('/get_result')) {
                pollCount++;
                if (pollCount === 1) return new Response(JSON.stringify({ status: 'Pending' }), { status: 200, headers: { 'content-type': 'application/json' } });
                return new Response(JSON.stringify({ status: 'Ready', result: { sample: 'https://cdn.bfl.ml/y.jpg' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://cdn.bfl.ml/y.jpg') {
                return new Response(Buffer.from([4, 5, 6]), { status: 200 });
            }
            return new Response('nope', { status: 500 });
        });
        const untrustedFetch = jest.fn(async () => new Response(Buffer.from([4, 5, 6]), { status: 200 }));
        const ctx = fakeCtx({ onFetch: fetchMock, onUntrustedFetch: untrustedFetch });
        await dispatchSdBfl(ctx);
        expect(pollCount).toBeGreaterThanOrEqual(2);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
    }, 15000);

    test('missing API key → emit.error, no fetch', async () => {
        const fetchMock = jest.fn();
        const ctx = fakeCtx({ secret: '', onFetch: fetchMock });
        await dispatchSdBfl(ctx);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(ctx._emitted.filter(e => e.kind === 'error').length).toBeGreaterThan(0);
    });

    test('-ultra model: adds aspect_ratio, drops steps/guidance/width/height', async () => {
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (s.endsWith('flux-pro-1.1-ultra')) {
                return new Response(JSON.stringify({ id: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s.includes('/get_result')) {
                return new Response(JSON.stringify({ status: 'Ready', result: { sample: 'https://cdn.bfl.ml/u.jpg' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(Buffer.from([1]), { status: 200 });
        });
        const untrustedFetch = jest.fn(async () => new Response(Buffer.from([1]), { status: 200 }));
        const ctx = fakeCtx({ body: { model: 'flux-pro-1.1-ultra', width: 1024, height: 768 }, onFetch: fetchMock, onUntrustedFetch: untrustedFetch });
        await dispatchSdBfl(ctx);
        const [, firstInit] = fetchMock.mock.calls[0];
        const sent = JSON.parse(firstInit.body);
        expect(sent.aspect_ratio).toBeDefined();
        expect(sent.steps).toBeUndefined();
        expect(sent.guidance).toBeUndefined();
        expect(sent.width).toBeUndefined();
        expect(sent.height).toBeUndefined();
    }, 15000);

    test('-ultra model prefers explicit body.aspect_ratio over width/height', async () => {
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (s.endsWith('flux-pro-1.1-ultra')) {
                return new Response(JSON.stringify({ id: 'x2' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s.includes('/get_result')) {
                return new Response(JSON.stringify({ status: 'Ready', result: { sample: 'https://cdn.bfl.ml/u2.jpg' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(Buffer.from([1]), { status: 200 });
        });
        const untrustedFetch = jest.fn(async () => new Response(Buffer.from([1]), { status: 200 }));
        const ctx = fakeCtx({ body: { model: 'flux-pro-1.1-ultra', width: 1920, height: 1088, aspect_ratio: '2:3' }, onFetch: fetchMock, onUntrustedFetch: untrustedFetch });
        await dispatchSdBfl(ctx);
        const [, firstInit] = fetchMock.mock.calls[0];
        const sent = JSON.parse(firstInit.body);
        expect(sent.aspect_ratio).toBe('2:3');
        expect(sent.width).toBeUndefined();
        expect(sent.height).toBeUndefined();
    }, 15000);

    test('task-submit HTTP 500 → head+chunk+end with raw error body (no emit.error)', async () => {
        const fetchMock = jest.fn(async () => new Response('bfl blew up', { status: 500 }));
        const ctx = fakeCtx({ onFetch: fetchMock });
        await dispatchSdBfl(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(500);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        expect(new TextDecoder().decode(chunks[0].data)).toBe('bfl blew up');
        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.failImage).toHaveBeenCalled();
        expect(ctx.inspection.failImage.mock.calls[0][1]).toBe(500);
    });

    test('abort during polling delay cancels immediately via inspection.abort with code aborted', async () => {
        const ac = new AbortController();
        const fetchMock = jest.fn(async () => new Response(JSON.stringify({ id: 'task-abort' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }));
        const emitted = [];
        const ctx = fakeCtx({ onFetch: fetchMock, signal: ac.signal });
        ctx.emit.error = (e, opts) => emitted.push({ kind: 'error', error: e, opts });

        const runPromise = dispatchSdBfl(ctx);
        setTimeout(() => ac.abort(), 30);
        await runPromise;

        expect(ctx.inspection.abort).toHaveBeenCalledTimes(1);
        expect(ctx.inspection.failImage).not.toHaveBeenCalled();
        expect(emitted[0]?.opts?.code).toBe('aborted');
    });

    test('supports custom base_url via resolveSdApiUrl with keyless access', async () => {
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (s === 'https://bfl-gw.example/v1/flux-pro') {
                return new Response(JSON.stringify({ id: 'gw-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s === 'https://bfl-gw.example/v1/get_result?id=gw-1') {
                return new Response(JSON.stringify({ status: 'Ready', result: { sample: 'https://bfl-gw.example/out.jpg' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(Buffer.from([9, 9]), { status: 200 });
        });
        const ctx = fakeCtx({ body: { base_url: 'https://bfl-gw.example/v1' }, secret: '', onFetch: fetchMock });
        await dispatchSdBfl(ctx);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://bfl-gw.example/v1/flux-pro');
        expect(fetchMock.mock.calls[0][1].headers['x-key']).toBeUndefined();
        expect(ctx._emitted.filter(e => e.kind === 'chunk')).toHaveLength(1);
    }, 15000);

    test('blocks cross-host private-network sample URLs with getUntrustedRequestAgent', async () => {
        let privateHits = 0;
        const privateServer = http.createServer((_req, res) => {
            privateHits += 1;
            res.writeHead(200, { 'content-type': 'image/jpeg' });
            res.end(Buffer.from([9, 9, 9]));
        });
        await new Promise(resolve => privateServer.listen(0, '127.0.0.1', resolve));
        const { port } = privateServer.address();
        try {
            const fetchMock = jest.fn(async (url) => {
                const s = String(url);
                if (/api\.bfl\.ai\/v1\/flux-pro$/.test(s)) {
                    return new Response(JSON.stringify({ id: 'task-ssrf' }), { status: 200, headers: { 'content-type': 'application/json' } });
                }
                return new Response(
                    JSON.stringify({ status: 'Ready', result: { sample: `http://127.0.0.1:${port}/secret.jpg` } }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            });
            const ctx = fakeCtx({ onFetch: fetchMock });
            await dispatchSdBfl(ctx);
            expect(ctx._emitted.filter(e => e.kind === 'chunk')).toHaveLength(0);
            expect(ctx._emitted.filter(e => e.kind === 'error').length).toBeGreaterThan(0);
            expect(privateHits).toBe(0);
        } finally {
            privateServer.closeAllConnections?.();
            await new Promise(resolve => privateServer.close(resolve));
        }
    }, 15000);

    test('polling_url keeps x-key on official *.bfl.ai regional subdomains with untrusted agent, strips x-key on third-party hosts, and blocks private-IP polling SSRF', async () => {
        // 1. Official regional polling host (api.us1.bfl.ai) receives x-key AND untrusted agent
        const fetchMock1 = jest.fn(async () => new Response(
            JSON.stringify({ id: 'reg-1', polling_url: 'https://api.us1.bfl.ai/v1/get_result?id=reg-1' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        ));
        const untrustedFetch1 = jest.fn(async (url) => {
            if (String(url).includes('api.us1.bfl.ai')) {
                return new Response(JSON.stringify({ status: 'Ready', result: { sample: 'https://cdn.bfl.ml/reg.jpg' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(Buffer.from([1, 2]), { status: 200 });
        });
        const ctx1 = fakeCtx({ onFetch: fetchMock1, onUntrustedFetch: untrustedFetch1 });
        await dispatchSdBfl(ctx1);
        expect(untrustedFetch1.mock.calls[0][0]).toBe('https://api.us1.bfl.ai/v1/get_result?id=reg-1');
        expect(untrustedFetch1.mock.calls[0][1].headers['x-key']).toBe('bfl-key');
        expect(untrustedFetch1.mock.calls[0][1].agent).toBeDefined();
        expect(untrustedFetch1.mock.calls[1][1].headers).toBeUndefined();

        // 2. Untrusted third-party polling_url never receives x-key
        const fetchMock2 = jest.fn(async () => new Response(
            JSON.stringify({ id: 'ext-1', polling_url: 'https://untrusted-poll.example/get_result?id=ext-1' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        ));
        const untrustedFetch2 = jest.fn(async (url) => {
            if (String(url).includes('untrusted-poll.example')) {
                return new Response(JSON.stringify({ status: 'Ready', result: { sample: 'https://cdn.bfl.ml/ext.jpg' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(Buffer.from([3, 4]), { status: 200 });
        });
        const ctx2 = fakeCtx({ onFetch: fetchMock2, onUntrustedFetch: untrustedFetch2 });
        await dispatchSdBfl(ctx2);
        expect(untrustedFetch2.mock.calls[0][1].headers).toBeUndefined();
        expect(untrustedFetch2.mock.calls[0][1].agent).toBeDefined();
    }, 15000);
});
