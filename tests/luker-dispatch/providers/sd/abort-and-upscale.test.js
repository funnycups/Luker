// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';

import { dispatchKobold } from '../../../../src/luker-dispatch/providers/kobold.js';
import { dispatchNovelAI } from '../../../../src/luker-dispatch/providers/novelai.js';
import { dispatchTextCompletions } from '../../../../src/luker-dispatch/providers/text-completions/dispatch.js';
import { dispatchSdNovelImage } from '../../../../src/luker-dispatch/providers/sd/novel-image.js';
import { dispatchSdOpenaiImage } from '../../../../src/luker-dispatch/providers/sd/openai-image.js';
import { TEXTGEN_TYPES } from '../../../../src/constants.js';

function makeCtx({ body = {}, onFetch, secret = 'test-secret', signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    return {
        body,
        user: { handle: 'alice', directories: {}, profile: { handle: 'alice' } },
        signal: signal || ac.signal,
        fetch: onFetch,
        secrets: { read: jest.fn(() => secret) },
        inspection: {
            start: jest.fn(),
            attach: jest.fn(),
            complete: jest.fn(),
            fail: jest.fn(),
            startImage: jest.fn(),
            completeImage: jest.fn(),
            failImage: jest.fn(),
            abort: jest.fn(),
        },
        emit: {
            head: (h) => emitted.push({ kind: 'head', data: h }),
            chunk: (b) => emitted.push({ kind: 'chunk', data: b }),
            end: () => emitted.push({ kind: 'end' }),
            error: (e, opts) => emitted.push({ kind: 'error', error: e, opts }),
        },
        _emitted: emitted,
        _ac: ac,
    };
}

describe('Dispatch abort propagation and NovelAI upscale error surfacing', () => {
    test('Kobold 503 retry delay aborts immediately on ctx.signal and records inspection.abort', async () => {
        const ac = new AbortController();
        const fetchMock = jest.fn(async () => new Response('busy', { status: 503 }));
        const ctx = makeCtx({
            body: { api_server: 'http://127.0.0.1:5001', prompt: 'hi', max_length: 32, max_context_length: 1024 },
            onFetch: fetchMock,
            signal: ac.signal,
        });

        const runPromise = dispatchKobold(ctx);
        setTimeout(() => ac.abort(), 30);
        await runPromise;

        expect(ctx.inspection.abort).toHaveBeenCalledTimes(1);
        expect(ctx.inspection.fail).not.toHaveBeenCalled();
        const errEvt = ctx._emitted.find(e => e.kind === 'error');
        expect(errEvt?.opts?.code).toBe('aborted');
    });

    test('text-completions, novelai, and SD providers record inspection.abort with code aborted on AbortError', async () => {
        const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
        const rejectAbort = jest.fn(async () => { throw abortErr; });

        const tcCtx = makeCtx({
            body: { api_type: TEXTGEN_TYPES.OOBA, api_server: 'http://127.0.0.1:5000/v1', prompt: 'hi' },
            onFetch: rejectAbort,
        });
        await dispatchTextCompletions(tcCtx);
        expect(tcCtx.inspection.abort).toHaveBeenCalledTimes(1);
        expect(tcCtx.inspection.fail).not.toHaveBeenCalled();
        expect(tcCtx._emitted.find(e => e.kind === 'error')?.opts?.code).toBe('aborted');

        const naiCtx = makeCtx({
            body: { model: 'kayra-v1', input: 'hi' },
            onFetch: rejectAbort,
        });
        await dispatchNovelAI(naiCtx);
        expect(naiCtx.inspection.abort).toHaveBeenCalledTimes(1);
        expect(naiCtx.inspection.fail).not.toHaveBeenCalled();
        expect(naiCtx._emitted.find(e => e.kind === 'error')?.opts?.code).toBe('aborted');

        const sdCtx = makeCtx({
            body: { model: 'gpt-image-1', prompt: 'castle' },
            onFetch: rejectAbort,
        });
        await dispatchSdOpenaiImage(sdCtx);
        expect(sdCtx.inspection.abort).toHaveBeenCalledTimes(1);
        expect(sdCtx.inspection.failImage).not.toHaveBeenCalled();
        expect(sdCtx._emitted.find(e => e.kind === 'error')?.opts?.code).toBe('aborted');
    });

    test('NovelAI image upscale failure throws explicitly instead of silently returning un-upscaled image', async () => {
        // Minimal valid PNG signature header bytes so isDirectImageBuffer recognizes the response.
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
        const fetchMock = jest.fn(async (url) => {
            const s = String(url);
            if (s.endsWith('/ai/generate-image')) {
                return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
            }
            if (s.endsWith('/ai/upscale')) {
                return new Response('upscale backend overloaded', { status: 502, statusText: 'Bad Gateway' });
            }
            return new Response('unexpected', { status: 404 });
        });

        const ctx = makeCtx({
            body: {
                model: 'nai-diffusion-3',
                prompt: 'a forest',
                width: 512,
                height: 512,
                upscale_ratio: 2,
                base_url: 'https://nai-gw.example',
            },
            secret: '',
            onFetch: fetchMock,
        });
        await dispatchSdNovelImage(ctx);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://nai-gw.example/ai/generate-image');
        expect(String(fetchMock.mock.calls[1][0])).toBe('https://nai-gw.example/ai/upscale');
        expect(ctx.inspection.completeImage).not.toHaveBeenCalled();
        expect(ctx.inspection.failImage).toHaveBeenCalledTimes(1);
        const errEvt = ctx._emitted.find(e => e.kind === 'error');
        expect(errEvt?.error?.message).toMatch(/NovelAI upscale failed/);
        expect(ctx._emitted.filter(e => e.kind === 'chunk')).toHaveLength(0);
    });
});
