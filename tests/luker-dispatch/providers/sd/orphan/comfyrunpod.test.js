// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { dispatchSdComfyRunPod } from '../../../../../src/luker-dispatch/providers/sd/comfyrunpod.js';

function fakeCtx({ body = {}, onFetch, secret = 'sk-runpod-x', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    return {
        body: {
            url: 'https://api.runpod.ai/v2/xyz',
            prompt: JSON.stringify({ prompt: { foo: 'bar' } }),
            ...body,
        },
        user: { handle: 'u', directories: {}, profile: { handle: 'u' } },
        signal: signal || ac.signal,
        fetch: onFetch || jest.fn(async (url, init) => {
            const s = String(url);
            if (s.endsWith('/run')) {
                return new Response(JSON.stringify({ id: 'job-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s.includes('/status/')) {
                return new Response(JSON.stringify({ output: { images: [{ filename: 'x.png', data: 'ZmFrZQ==' }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response('nope', { status: 500 });
        }),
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
        _abortController: ac,
    };
}

/** Answers /run with job-1, each /status poll with the next entry, and /cancel. Rejects any further poll. */
function jobFetch(...statuses) {
    return jest.fn(async (url) => {
        const s = String(url);
        if (s.endsWith('/run')) return Response.json({ id: 'job-1', status: 'IN_QUEUE' });
        if (s.endsWith('/status/job-1') && statuses.length > 0) return Response.json({ id: 'job-1', ...statuses.shift() });
        if (s.endsWith('/cancel/job-1')) return Response.json({ id: 'job-1', status: 'CANCELLED' });
        throw new Error(`unexpected: ${s}`);
    });
}

const chunkToStr = (c) => Buffer.from(c.data).toString('utf8');

describe('dispatchSdComfyRunPod', () => {
    test('happy path: submits run, polls status, emits {format,data}', async () => {
        const ctx = fakeCtx();
        await dispatchSdComfyRunPod(ctx);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const payload = JSON.parse(chunkToStr(chunks[0]));
        expect(payload.format).toBe('png');
        expect(payload.data).toBe('ZmFrZQ==');
        expect(ctx._emitted[ctx._emitted.length - 1].kind).toBe('end');
        expect(ctx.inspection.completeImage).toHaveBeenCalledWith({ format: 'png', data: 'ZmFrZQ==' });

        const [, init] = ctx.fetch.mock.calls[0];
        expect(init.headers.Authorization).toBe('Bearer sk-runpod-x');
        expect(init.signal).toBeDefined();
    });

    test('missing API key → emit.error, no fetch', async () => {
        const fetchMock = jest.fn();
        const ctx = fakeCtx({ secret: '', onFetch: fetchMock });
        await dispatchSdComfyRunPod(ctx);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(ctx._emitted.filter(e => e.kind === 'error').length).toBeGreaterThan(0);
    });

    test('polls multiple times until output arrives', async () => {
        let statusCalls = 0;
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (s.endsWith('/run')) {
                return new Response(JSON.stringify({ id: 'job-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s.includes('/status/')) {
                statusCalls++;
                if (statusCalls === 1) return Response.json({ status: 'IN_PROGRESS', output: 'step 1 of 20' });
                if (statusCalls < 3) return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
                return new Response(JSON.stringify({ output: { images: [{ filename: 'x.jpg', data: 'aGVsbG8=' }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response('nope', { status: 500 });
        });
        const ctx = fakeCtx({ onFetch: fetchMock });
        await dispatchSdComfyRunPod(ctx);
        expect(statusCalls).toBeGreaterThanOrEqual(3);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        const payload = JSON.parse(chunkToStr(chunks[0]));
        expect(payload.format).toBe('jpg');
    });

    test.each([
        ['FAILED with a message', { status: 'FAILED', error: 'CUDA out of memory' }, 'RunPod could not finish the ComfyUI job.', 'CUDA out of memory'],
        ['FAILED with other output', { status: 'FAILED', error: 'Job failed', output: { details: ['x'] } }, 'RunPod could not finish the ComfyUI job.', 'Job failed'],
        ['FAILED without a message', { status: 'FAILED' }, 'RunPod could not finish the ComfyUI job.', 'FAILED'],
        ['CANCELLED', { status: 'CANCELLED' }, 'RunPod could not finish the ComfyUI job.', 'CANCELLED'],
        ['TIMED_OUT', { status: 'TIMED_OUT' }, 'RunPod could not finish the ComfyUI job.', 'TIMED_OUT'],
        ['COMPLETED without images', { status: 'COMPLETED', output: { status: 'success_no_images', images: [] } }, 'The RunPod ComfyUI job returned no image.', undefined],
        ['COMPLETED without output', { status: 'COMPLETED' }, 'The RunPod ComfyUI job returned no image.', undefined],
    ])('a job that ends as %s → emit.error, no further polls', async (_name, finalStatus, message, cause) => {
        const ctx = fakeCtx({ onFetch: jobFetch({ status: 'IN_QUEUE' }, finalStatus) });
        await dispatchSdComfyRunPod(ctx);

        expect(ctx._emitted.map(e => e.kind)).toEqual(['head', 'error']);
        expect(ctx._emitted[1].error.message).toBe(message);
        expect(ctx._emitted[1].error.cause).toBe(cause);
        expect(ctx.fetch.mock.calls.map(([url]) => String(url).split('/xyz')[1])).toEqual(['/run', '/status/job-1', '/status/job-1']);
        expect(ctx.inspection.failImage).toHaveBeenCalledTimes(1);
    });

    test('/run HTTP 500 → head+chunk+end with raw error body (no emit.error)', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (String(url).endsWith('/run')) {
                return new Response('bad workflow', { status: 500 });
            }
            throw new Error(`unexpected: ${url}`);
        });
        const ctx = fakeCtx({ onFetch: fetchMock });
        await dispatchSdComfyRunPod(ctx);

        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);
        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(500);
        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        expect(new TextDecoder().decode(chunks[0].data)).toBe('bad workflow');
        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.failImage).toHaveBeenCalled();
        expect(ctx.inspection.failImage.mock.calls[0][1]).toBe(500);
    });

    test('abort mid-request: emit.error, no chunk', async () => {
        const ac = new AbortController();
        const fetchMock = jest.fn((_url, init) => new Promise((_r, reject) => {
            init.signal?.addEventListener?.('abort', () => {
                const err = new Error('aborted'); err.name = 'AbortError'; reject(err);
            });
        }));
        const ctx = fakeCtx({ signal: ac.signal, onFetch: fetchMock });
        const p = dispatchSdComfyRunPod(ctx);
        setImmediate(() => ac.abort());
        await p;
        expect(ctx._emitted.filter(e => e.kind === 'chunk')).toHaveLength(0);
        expect(ctx._emitted.filter(e => e.kind === 'error').length).toBeGreaterThan(0);
    });

    test('abort while polling: cancels the job on RunPod and stops', async () => {
        const answer = jobFetch({ status: 'IN_PROGRESS' });
        const ctx = fakeCtx({
            onFetch: jest.fn(async (url) => {
                if (String(url).includes('/status/')) setImmediate(() => ctx._abortController.abort());
                return answer(url);
            }),
        });
        await dispatchSdComfyRunPod(ctx);

        expect(ctx._emitted.map(e => e.kind)).toEqual(['head', 'error']);
        const [cancelUrl, cancelInit] = ctx.fetch.mock.calls.at(-1);
        expect(String(cancelUrl)).toBe('https://api.runpod.ai/v2/xyz/cancel/job-1');
        expect(cancelInit).toEqual({ method: 'POST', headers: { Authorization: 'Bearer sk-runpod-x' } });
        expect(ctx.fetch).toHaveBeenCalledTimes(3);
        expect(ctx.inspection.failImage).not.toHaveBeenCalled();
    });
});
