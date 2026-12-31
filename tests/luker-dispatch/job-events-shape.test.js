// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression tests for the `task.events` envelope contract and persisted
// recovery text accumulation via Layer 2 text-pipeline + chat-persistence.

import { describe, test, expect } from '@jest/globals';
import { runLukerDispatch } from '../../src/luker-dispatch/runner.js';
import { createTextDispatchPipeline } from '../../src/luker-dispatch/text-pipeline.js';
import { getTaskByRequestId } from '../../src/ws-delivery/task-store.js';
import {
    getChatPersistenceState,
    getTaskDisplayText,
} from '../../src/luker-dispatch/chat-persistence.js';

function fakeRequest({ requestId, body = {}, handle = 'events-shape-alice' } = {}) {
    return {
        headers: requestId ? { 'x-luker-request-id': requestId } : {},
        body,
        user: { profile: { handle }, directories: {} },
    };
}

function fakeResponse() {
    const state = { statusCode: 200, headers: {}, body: null, ended: false };
    return {
        state,
        status(code) { state.statusCode = code; return this; },
        setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
        json(obj) { state.body = obj; state.ended = true; },
        send(obj) { state.body = obj; state.ended = true; },
    };
}

function cleanupTimer(task) {
    const st = getChatPersistenceState(task);
    if (st?.persistenceTimer) {
        clearTimeout(st.persistenceTimer);
        st.persistenceTimer = null;
    }
}

describe('runLukerDispatch — task.events envelope shape (WS delivery contract)', () => {
    test('every chunk emitted by dispatch lands as a `{kind:"chunk", data:<bytes>}` envelope entry', async () => {
        const req = fakeRequest({ requestId: 'events-envelope-chunk-1', body: { stream: true } });
        const res = fakeResponse();
        const select = () => async (ctx) => {
            ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"a"}\n\n'));
            ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"b"}\n\n'));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('events-envelope-chunk-1', 'events-shape-alice');
        expect(task).not.toBeNull();

        const kinds = task.events.map(e => e?.data?.kind);
        expect(kinds).toEqual(['chunk', 'chunk', 'meta', 'end']);

        for (const entry of task.events.filter(e => e.data.kind === 'chunk')) {
            const payload = entry.data.data;
            const isBytes = payload instanceof Uint8Array || Buffer.isBuffer(payload);
            expect(isBytes).toBe(true);
        }
    });

    test('emit.end lands as a `{kind:"end", data:null}` envelope entry', async () => {
        const req = fakeRequest({ requestId: 'events-envelope-end-1', body: { stream: true } });
        const res = fakeResponse();
        const select = () => async (ctx) => {
            ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"x"}\n\n'));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('events-envelope-end-1', 'events-shape-alice');
        const endEntry = task.events[task.events.length - 1];
        expect(endEntry?.data?.kind).toBe('end');
        expect(endEntry.data.data).toBeNull();
    });

    test('emit.head lands as a `{kind:"head", data:{status, headers}}` envelope entry', async () => {
        const req = fakeRequest({ requestId: 'events-envelope-head-1', body: { stream: true } });
        const res = fakeResponse();
        const select = () => async (ctx) => {
            ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
            ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"h"}\n\n'));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('events-envelope-head-1', 'events-shape-alice');
        const headEntry = task.events.find(e => e?.data?.kind === 'head');
        expect(headEntry).toBeDefined();
        expect(headEntry.data.data.status).toBe(200);
        expect(headEntry.data.data.headers['content-type']).toBe('text/event-stream');
    });

    test('every stored envelope entry matches ws-delivery wire frame kinds', async () => {
        function eventToFrameGuardMirror(entry) {
            const data = entry?.data;
            if (!data || typeof data !== 'object') return null;
            if (!['head', 'chunk', 'meta', 'end', 'error'].includes(data.kind)) return null;
            return { type: data.kind };
        }

        const req = fakeRequest({ requestId: 'events-envelope-wsguard-1', body: { stream: true } });
        const res = fakeResponse();
        const select = () => async (ctx) => {
            ctx.emit.head({ status: 200, headers: {} });
            ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"1"}\n\n'));
            ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"2"}\n\n'));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('events-envelope-wsguard-1', 'events-shape-alice');
        const survived = task.events.map(e => eventToFrameGuardMirror(e));
        expect(survived.every(Boolean)).toBe(true);
        const types = new Set(survived.map(f => f.type));
        expect(types.has('head')).toBe(true);
        expect(types.has('chunk')).toBe(true);
        expect(types.has('end')).toBe(true);
    });

    test('persisted streaming text accumulates into chat-persistence recovery text across split chunks and CRLF endings', async () => {
        const persistTarget = { kind: 'group', id: 'events-shape-g1' };
        const pipeline = createTextDispatchPipeline({ endpoint: 'chat-completions', enableCompatRewrite: true });

        const req1 = fakeRequest({
            requestId: 'events-envelope-text-1',
            body: {
                stream: true,
                chat_completion_source: 'openai',
                luker_generation: { job_id: 'events-envelope-text-1', persist_target: persistTarget },
            },
        });
        await runLukerDispatch(req1, fakeResponse(), {
            endpoint: 'chat-completions',
            pipeline,
            select: () => async (ctx) => {
                ctx.emit.chunk(new TextEncoder().encode(
                    'data: {"choices":[{"delta":{"content":"Hello, "}}]}\n\n' +
                    'data: {"choices":[{"delta":{"content":"world!"},"finish_reason":"stop"}]}\n\n',
                ));
                ctx.emit.end();
            },
        });

        const req2 = fakeRequest({
            requestId: 'events-envelope-split-1',
            body: {
                stream: true,
                chat_completion_source: 'openai',
                luker_generation: { job_id: 'events-envelope-split-1', persist_target: persistTarget },
            },
        });
        await runLukerDispatch(req2, fakeResponse(), {
            endpoint: 'chat-completions',
            pipeline,
            select: () => async (ctx) => {
                ctx.emit.chunk(new TextEncoder().encode('data: {"choices":[{"delta":{"conte'));
                ctx.emit.chunk(new TextEncoder().encode('nt":"reassembled"},"finish_reason":"stop"}]}\n\n'));
                ctx.emit.end();
            },
        });

        const req3 = fakeRequest({
            requestId: 'events-envelope-crlf-1',
            body: {
                stream: true,
                chat_completion_source: 'openai',
                luker_generation: { job_id: 'events-envelope-crlf-1', persist_target: persistTarget },
            },
        });
        await runLukerDispatch(req3, fakeResponse(), {
            endpoint: 'chat-completions',
            pipeline,
            select: () => async (ctx) => {
                ctx.emit.chunk(new TextEncoder().encode(
                    'data: {"choices":[{"delta":{"content":"crlf"},"finish_reason":"stop"}]}\r\n\r\n',
                ));
                ctx.emit.end();
            },
        });

        await Promise.all([
            req1.lukerGenerationJob.dispatchPromise,
            req2.lukerGenerationJob.dispatchPromise,
            req3.lukerGenerationJob.dispatchPromise,
        ]);

        const t1 = getTaskByRequestId('events-envelope-text-1', 'events-shape-alice');
        const t2 = getTaskByRequestId('events-envelope-split-1', 'events-shape-alice');
        const t3 = getTaskByRequestId('events-envelope-crlf-1', 'events-shape-alice');
        try {
            expect(getTaskDisplayText(t1)).toBe('Hello, world!');
            expect(getTaskDisplayText(t2)).toBe('reassembled');
            expect(t2.events.filter(e => e?.data?.kind === 'chunk').length).toBeGreaterThanOrEqual(2);
            expect(getTaskDisplayText(t3)).toBe('crlf');
        } finally {
            cleanupTimer(t1);
            cleanupTimer(t2);
            cleanupTimer(t3);
        }
    });

    test('non-streaming persisted request stores verbatim JSON chunk + meta + end and extracts recovery text', async () => {
        const req = fakeRequest({
            requestId: 'events-envelope-nonstream-1',
            body: {
                stream: false,
                chat_completion_source: 'openai',
                luker_generation: {
                    job_id: 'events-envelope-nonstream-1',
                    persist_target: { kind: 'group', id: 'events-shape-g2' },
                },
            },
        });
        const nonStreamBody = JSON.stringify({
            choices: [{ message: { content: 'the whole message at once' } }],
            usage: { total_tokens: 7 },
        });
        await runLukerDispatch(req, fakeResponse(), {
            endpoint: 'chat-completions',
            pipeline: createTextDispatchPipeline({ endpoint: 'chat-completions', enableCompatRewrite: true }),
            select: () => async (ctx) => {
                ctx.emit.chunk(new TextEncoder().encode(nonStreamBody));
                ctx.emit.end();
            },
        });
        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('events-envelope-nonstream-1', 'events-shape-alice');
        try {
            expect(task.events.map(e => e.data?.kind)).toEqual(['chunk', 'meta', 'end']);
            expect(new TextDecoder().decode(task.events[0].data.data)).toBe(nonStreamBody);
            expect(getTaskDisplayText(task)).toBe('the whole message at once');
        } finally {
            cleanupTimer(task);
        }
    });
});
