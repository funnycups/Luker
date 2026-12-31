// SPDX-License-Identifier: AGPL-3.0-or-later

import { runLukerDispatch } from '../../src/luker-dispatch/runner.js';
import { createTextDispatchPipeline } from '../../src/luker-dispatch/text-pipeline.js';
import {
    cancelDeliveryTaskForRequest,
    completeDeliveryTask,
    failDeliveryTask,
    getTaskByRequestId,
    getTaskFromRequest,
    markDeliveryTaskPersisted,
    subscribeToTask,
} from '../../src/ws-delivery/task-store.js';
import {
    getChatPersistenceState,
    getTaskDisplayText,
} from '../../src/luker-dispatch/chat-persistence.js';

function fakeRequest({ requestId, body = {}, handle = 'alice' } = {}) {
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

function chatPipeline(opts = {}) {
    return createTextDispatchPipeline({
        endpoint: 'chat-completions',
        enableCompatRewrite: true,
        enablePlainTextTools: true,
        ...opts,
    });
}

describe('runLukerDispatch', () => {
    test('missing x-luker-request-id header: server auto-mints and returns via x-luker-generation-id', async () => {
        const req = fakeRequest({ requestId: null });
        const res = fakeResponse();
        const select = () => async (ctx) => { ctx.emit.end(); };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        expect(res.state.statusCode).toBe(200);
        const mintedId = res.state.headers['x-luker-generation-id'];
        expect(typeof mintedId).toBe('string');
        expect(mintedId.length).toBeGreaterThan(10);
    });

    test('body.luker_generation.job_id overrides header (client-supplied uuid path)', async () => {
        const req = fakeRequest({ requestId: 'header-id-should-lose', body: { luker_generation: { job_id: 'body-id-wins' } } });
        const res = fakeResponse();
        const select = () => async (ctx) => { ctx.emit.end(); };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        expect(res.state.headers['x-luker-generation-id']).toBe('body-id-wins');
        await req.lukerGenerationJob.dispatchPromise;
        expect(getTaskByRequestId('body-id-wins', 'alice')).not.toBeNull();
    });

    test('400 when select throws', async () => {
        const req = fakeRequest({ requestId: 'select-err-1', body: { unknown: true } });
        const res = fakeResponse();
        const select = () => { throw new Error('unsupported provider'); };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        expect(res.state.statusCode).toBe(400);
        expect(res.state.body).toEqual({ error: 'unsupported provider' });
    });

    test('200 immediately with x-luker headers, dispatch runs in background', async () => {
        const req = fakeRequest({ requestId: 'ok-1' });
        const res = fakeResponse();
        let ranAt = null;
        const select = () => async (ctx) => {
            ranAt = 'dispatch-ran';
            ctx.emit.chunk(new Uint8Array([65]));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        expect(res.state.statusCode).toBe(200);
        expect(res.state.headers['x-luker-generation-id']).toBe('ok-1');
        expect(res.state.headers['x-luker-server-persisted']).toBe('0');
        expect(res.state.body).toEqual({});
        await new Promise(r => setImmediate(r));
        await new Promise(r => setImmediate(r));
        expect(ranAt).toBe('dispatch-ran');
    });

    test('ctx.abort() flips ctx.signal', async () => {
        const req = fakeRequest({ requestId: 'ctx-abort-signal-1' });
        const res = fakeResponse();
        let observedSignal = null;
        const select = () => async (ctx) => {
            observedSignal = ctx.signal;
            expect(ctx.signal.aborted).toBe(false);
            ctx.abort();
            expect(ctx.signal.aborted).toBe(true);
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'sd/comfy', select });
        await req.lukerGenerationJob.dispatchPromise;
        expect(observedSignal?.aborted).toBe(true);
    });

    test('background dispatch throw routed to emit.error and fails task', async () => {
        const req = fakeRequest({ requestId: 'err-in-dispatch-1' });
        const res = fakeResponse();
        const select = () => async () => { throw new Error('upstream 500'); };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        await req.lukerGenerationJob.dispatchPromise;
        const task = getTaskByRequestId('err-in-dispatch-1', 'alice');
        expect(task).not.toBeNull();
        expect(task.status).toBe('failed');
        expect(task.error).toContain('upstream 500');
    });

    test('non-persisted tasks (image and text without persist_target) complete directly to completed with zero persistence timers', async () => {
        const imgReq = fakeRequest({ requestId: 'complete-img-1', body: { prompt: 'sea' } });
        const imgRes = fakeResponse();
        await runLukerDispatch(imgReq, imgRes, {
            endpoint: 'sd/comfy',
            select: () => async (ctx) => {
                ctx.emit.head({ status: 200, headers: { 'content-type': 'application/json' } });
                ctx.emit.chunk(new TextEncoder().encode('{"format":"png","data":"AA=="}'));
                ctx.emit.end();
            },
        });

        const txtReq = fakeRequest({
            requestId: 'complete-quiet-txt-1',
            body: { chat_completion_source: 'openai', model: 'test-model', stream: false },
        });
        const txtRes = fakeResponse();
        await runLukerDispatch(txtReq, txtRes, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.emit.head({ status: 200, headers: { 'content-type': 'application/json' } });
                ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({
                    choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
                })));
                ctx.emit.end();
            },
        });

        await Promise.all([
            imgReq.lukerGenerationJob.dispatchPromise,
            txtReq.lukerGenerationJob.dispatchPromise,
        ]);

        const imgTask = getTaskByRequestId('complete-img-1', 'alice');
        expect(imgTask.status).toBe('completed');
        expect(imgTask.externalAckRequired).toBe(false);
        expect(imgTask.finishedAt).toBeGreaterThan(0);
        expect(getChatPersistenceState(imgTask)).toBeNull();

        const txtTask = getTaskByRequestId('complete-quiet-txt-1', 'alice');
        expect(txtTask.status).toBe('completed');
        expect(txtTask.externalAckRequired).toBe(false);
        expect(txtTask.finishedAt).toBeGreaterThan(0);
        expect(getChatPersistenceState(txtTask)).toBeNull();
    });

    test('text dispatch carrying persist_target enters awaiting_ack with auto-persist timer and populates display text', async () => {
        const req = fakeRequest({
            requestId: 'complete-persisted-1',
            body: {
                chat_completion_source: 'openai',
                model: 'test-model',
                stream: false,
                luker_generation: {
                    job_id: 'complete-persisted-1',
                    persist_target: { kind: 'group', id: 'runner-persist-g1', char_name: 'Aria' },
                },
            },
        });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.emit.head({ status: 200, headers: { 'content-type': 'application/json' } });
                ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({
                    choices: [{ message: { role: 'assistant', content: 'persisted reply' }, finish_reason: 'stop' }],
                })));
                ctx.emit.end();
            },
        });

        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('complete-persisted-1', 'alice');
        expect(task.status).toBe('awaiting_ack');
        expect(task.externalAckRequired).toBe(true);
        expect(getTaskDisplayText(task)).toBe('persisted reply');
        const state = getChatPersistenceState(task);
        expect(state?.persistenceTimer).not.toBeNull();
        expect(state?.modelName).toBe('test-model');
        if (state?.persistenceTimer) { clearTimeout(state.persistenceTimer); state.persistenceTimer = null; }
    });

    test('runner attaches task to request synchronously before response.json', async () => {
        const req = fakeRequest({ requestId: 'attach-job-1' });
        const res = fakeResponse();
        const select = () => async (ctx) => { ctx.emit.end(); };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        const attached = getTaskFromRequest(req);
        expect(attached).not.toBeNull();
        expect(attached.id).toBe('attach-job-1');
        expect(req.lukerGenerationJob).toBe(attached);
        await req.lukerGenerationJob.dispatchPromise;
    });

    test('runner completes chat request-inspector entry on dispatch success via text pipeline', async () => {
        const { getBufferForHandle } = await import('../../src/request-inspector.js');
        const req = fakeRequest({ requestId: 'inspect-success-1', body: { chat_completion_source: 'claude', model: 'claude-3', stream: true } });
        const res = fakeResponse();
        const select = () => async (ctx) => {
            ctx.inspection.start();
            ctx.emit.chunk(new TextEncoder().encode(
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
                + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n'
                + 'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
                + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'chat-completions', pipeline: chatPipeline(), select });
        await req.lukerGenerationJob.dispatchPromise;
        const entry = getBufferForHandle('alice').find(e => e.id === req.__inspectorId);
        expect(entry).toBeDefined();
        expect(entry.status).toBe('success');
        expect(entry.httpStatus).toBe(200);
        expect(typeof entry.durationMs).toBe('number');
    });

    test('text pipeline fails request-inspector entry when HTTP 200 streaming body contains no SSE frames', async () => {
        const { getBufferForHandle } = await import('../../src/request-inspector.js');
        const req = fakeRequest({ requestId: 'inspect-non-sse-1', body: { chat_completion_source: 'claude', model: 'claude-3', stream: true } });
        const res = fakeResponse();
        const select = () => async (ctx) => {
            ctx.inspection.start();
            ctx.emit.chunk(new TextEncoder().encode('<html>proxy error page</html>'));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'chat-completions', pipeline: chatPipeline(), select });
        await req.lukerGenerationJob.dispatchPromise;
        const entry = getBufferForHandle('alice').find(e => e.id === req.__inspectorId);
        expect(entry).toBeDefined();
        expect(entry.status).toBe('error');
        expect(entry.parseError?.stage).toBe('sse');
    });

    test('runner fails request-inspector entry and task on dispatch throw', async () => {
        const { getBufferForHandle } = await import('../../src/request-inspector.js');
        const req = fakeRequest({ requestId: 'inspect-fail-1', body: { chat_completion_source: 'claude', model: 'claude-3', stream: true } });
        const res = fakeResponse();
        const select = () => async (ctx) => {
            ctx.inspection.start();
            throw new Error('upstream 401');
        };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        await req.lukerGenerationJob.dispatchPromise;
        const entry = getBufferForHandle('alice').find(e => e.id === req.__inspectorId);
        expect(entry).toBeDefined();
        expect(entry.status).toBe('error');
        expect(entry.error).toContain('upstream 401');
        expect(entry.httpStatus).toBe(500);

        const task = getTaskByRequestId('inspect-fail-1', 'alice');
        expect(task.status).toBe('failed');
        expect(task.finishedAt).toBeGreaterThan(0);
    });

    test('runner emits out-of-band meta envelope before end without injecting synthetic luker bytes into chunks', async () => {
        const req = fakeRequest({ requestId: 'meta-test-1', body: { stream: true } });
        const res = fakeResponse();
        const emittedChunks = [];
        const emittedMeta = [];
        const select = () => async (ctx) => {
            const origChunk = ctx.emit.chunk;
            ctx.emit.chunk = (bytes) => {
                emittedChunks.push(bytes);
                origChunk(bytes);
            };
            const origMeta = ctx.emit.meta;
            ctx.emit.meta = (meta) => {
                emittedMeta.push(meta);
                origMeta(meta);
            };
            ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"hi"}\n\n'));
            ctx.emit.end();
        };
        await runLukerDispatch(req, res, { endpoint: 'test', select });
        await req.lukerGenerationJob.dispatchPromise;

        const decoded = emittedChunks.map(b => new TextDecoder().decode(b)).join('');
        expect(decoded).toBe('data: {"delta":"hi"}\n\n');
        expect(decoded).not.toContain('"luker":');
        expect(emittedMeta).toEqual([
            expect.objectContaining({
                generation_id: 'meta-test-1',
                persisted: false,
                status: 'completed',
            }),
        ]);

        const task = getTaskByRequestId('meta-test-1', 'alice');
        expect(task.events.map(e => e.data?.kind)).toEqual(['chunk', 'meta', 'end']);
    });

    test('text pipeline normalizes 2xx head content-type while image runner leaves head content-type untouched', async () => {
        const reqMissing = fakeRequest({ requestId: 'head-ct-nonstream-1', body: { stream: false } });
        const resMissing = fakeResponse();
        await runLukerDispatch(reqMissing, resMissing, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.emit.head({ status: 200, headers: {} });
                ctx.emit.chunk(new TextEncoder().encode('{"choices":[]}'));
                ctx.emit.end();
            },
        });

        const reqStream = fakeRequest({ requestId: 'head-ct-stream-1', body: { stream: true } });
        const resStream = fakeResponse();
        await runLukerDispatch(reqStream, resStream, {
            endpoint: 'text-completions',
            pipeline: createTextDispatchPipeline({ endpoint: 'text-completions' }),
            select: () => async (ctx) => {
                ctx.emit.head({ status: 200, headers: { 'content-type': 'application/x-ndjson' } });
                ctx.emit.chunk(new TextEncoder().encode('data: {"choices":[]}\n\n'));
                ctx.emit.end();
            },
        });

        const reqImg = fakeRequest({ requestId: 'head-ct-sd-1', body: { prompt: 'mountain' } });
        const resImg = fakeResponse();
        await runLukerDispatch(reqImg, resImg, {
            endpoint: 'sd/comfy',
            select: () => async (ctx) => {
                ctx.emit.head({ status: 200, headers: { 'content-type': 'image/png' } });
                ctx.emit.end();
            },
        });

        await Promise.all([
            reqMissing.lukerGenerationJob.dispatchPromise,
            reqStream.lukerGenerationJob.dispatchPromise,
            reqImg.lukerGenerationJob.dispatchPromise,
        ]);

        expect(getTaskByRequestId('head-ct-nonstream-1', 'alice').events.find(e => e.data?.kind === 'head').data.data.headers['content-type'])
            .toBe('application/json; charset=utf-8');
        expect(getTaskByRequestId('head-ct-stream-1', 'alice').events.find(e => e.data?.kind === 'head').data.data.headers['content-type'])
            .toBe('text/event-stream; charset=utf-8');
        expect(getTaskByRequestId('head-ct-sd-1', 'alice').events.find(e => e.data?.kind === 'head').data.data.headers['content-type'])
            .toBe('image/png');
    });

    test('fails task when provider emits ctx.emit.error without throwing', async () => {
        const req = fakeRequest({ requestId: 'emit-err-no-throw-1', body: { model: 'test-model' } });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.emit.error(new Error('network reset'));
            },
        });
        await req.lukerGenerationJob.dispatchPromise;
        const task = getTaskByRequestId('emit-err-no-throw-1', 'alice');
        expect(task).not.toBeNull();
        expect(task.status).toBe('failed');
        expect(task.error).toContain('network reset');
    });

    test('fails task and running inspector entry on non-2xx upstream head status', async () => {
        const { getBufferForHandle } = await import('../../src/request-inspector.js');
        const req = fakeRequest({
            requestId: 'upstream-429-1',
            body: { chat_completion_source: 'makersuite', model: 'gemini-2.5-flash', stream: true },
        });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.inspection.start();
                ctx.emit.head({ status: 429, headers: { 'content-type': 'application/json' } });
                ctx.emit.chunk(new TextEncoder().encode('{"error":{"message":"rate limited"}}'));
                ctx.emit.end();
            },
        });
        await req.lukerGenerationJob.dispatchPromise;
        const task = getTaskByRequestId('upstream-429-1', 'alice');
        expect(task.status).toBe('failed');
        expect(task.events.map(e => e.data?.kind)).toEqual(['head', 'chunk', 'meta', 'end']);
        expect(task.events.find(e => e.data?.kind === 'meta').data.data.status).toBe('failed');

        const entry = getBufferForHandle('alice').find(e => e.id === req.__inspectorId);
        expect(entry.status).toBe('error');
        expect(entry.httpStatus).toBe(429);
    });

    test('fails task and never arms auto-persist on HTTP 200 in-stream provider_error or malformed SSE', async () => {
        const { getBufferForHandle } = await import('../../src/request-inspector.js');

        const reqProviderErr = fakeRequest({
            requestId: 'stream-provider-err-1',
            body: {
                chat_completion_source: 'claude',
                model: 'claude-sonnet-4-6',
                stream: true,
                luker_generation: {
                    job_id: 'stream-provider-err-1',
                    persist_target: { kind: 'group', id: 'g-err-1' },
                },
            },
        });
        const resProviderErr = fakeResponse();
        await runLukerDispatch(reqProviderErr, resProviderErr, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.inspection.start();
                ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                ctx.emit.chunk(new TextEncoder().encode(
                    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
                    + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n'
                    + 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
                ));
                ctx.emit.end();
            },
        });

        const reqMalformedSse = fakeRequest({
            requestId: 'stream-malformed-sse-1',
            body: {
                chat_completion_source: 'claude',
                model: 'claude-sonnet-4-6',
                stream: true,
                luker_generation: {
                    job_id: 'stream-malformed-sse-1',
                    persist_target: { kind: 'group', id: 'g-err-2' },
                },
            },
        });
        const resMalformedSse = fakeResponse();
        await runLukerDispatch(reqMalformedSse, resMalformedSse, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.inspection.start();
                ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                ctx.emit.chunk(new TextEncoder().encode('<html>proxy error</html>'));
                ctx.emit.end();
            },
        });

        await Promise.all([
            reqProviderErr.lukerGenerationJob.dispatchPromise,
            reqMalformedSse.lukerGenerationJob.dispatchPromise,
        ]);

        const task1 = getTaskByRequestId('stream-provider-err-1', 'alice');
        expect(task1.status).toBe('failed');
        expect(getChatPersistenceState(task1).persistenceTimer).toBeNull();
        expect(task1.error).toContain('Overloaded');
        expect(task1.events.find(e => e.data?.kind === 'meta').data.data.status).toBe('failed');
        expect(getBufferForHandle('alice').find(e => e.id === reqProviderErr.__inspectorId).status).toBe('error');

        const task2 = getTaskByRequestId('stream-malformed-sse-1', 'alice');
        expect(task2.status).toBe('failed');
        expect(getChatPersistenceState(task2).persistenceTimer).toBeNull();
        expect(task2.events.find(e => e.data?.kind === 'meta').data.data.status).toBe('failed');
    });

    test('client-aborted persisted task never transitions from failed back to awaiting_ack even if dispatch returns normally', async () => {
        const { getBufferForHandle } = await import('../../src/request-inspector.js');

        const req = fakeRequest({
            requestId: 'client-abort-race-1',
            body: {
                chat_completion_source: 'openai',
                model: 'gpt-4o',
                stream: false,
                luker_generation: {
                    job_id: 'client-abort-race-1',
                    persist_target: { kind: 'group', id: 'g-abort-1' },
                },
            },
        });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.inspection.start();
                ctx.emit.head({ status: 200, headers: { 'content-type': 'application/json' } });
                ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({
                    choices: [{ message: { role: 'assistant', content: 'too late' }, finish_reason: 'stop' }],
                })));
                const activeTask = getTaskByRequestId('client-abort-race-1', 'alice');
                activeTask.abortController?.abort('client abort');
                failDeliveryTask(activeTask, 'aborted by client');
                ctx.emit.end();
            },
        });

        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('client-abort-race-1', 'alice');
        expect(task.status).toBe('failed');
        expect(task.error).toBe('aborted by client');
        expect(getChatPersistenceState(task).persistenceTimer).toBeNull();
        expect(task.events.find(e => e.data?.kind === 'meta').data.data.status).toBe('failed');
        expect(getBufferForHandle('alice').find(e => e.id === req.__inspectorId).status).toBe('aborted');
    });

    test('transient session with persist_target does NOT attach chat-persistence and completes directly (Review Focus #4)', async () => {
        const { createTransientSession, closeTransientSession, TRANSIENT_SESSION_HEADER } = await import('../../src/transient-sessions.js');
        const { currentScopeForResources } = await import('../harness/storage-scope.js');
        const fs = await import('node:fs/promises');
        const path = await import('node:path');

        const tmpDir = (await currentScopeForResources().directory('luker-runner-transient-no-persist')).path;
        const userImages = path.join(tmpDir, 'images');
        await fs.mkdir(userImages, { recursive: true });
        let session;
        try {
            session = await createTransientSession({ userHandle: 'alice', directories: { userImages }, owner: {} });
            const req = {
                headers: {
                    'x-luker-request-id': 'transient-ignore-persist-1',
                    [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id,
                },
                body: {
                    chat_completion_source: 'openai',
                    model: 'gpt-4o',
                    stream: false,
                    luker_generation: {
                        job_id: 'transient-ignore-persist-1',
                        persist_target: { kind: 'group', id: 'should-be-ignored' },
                    },
                },
                user: { profile: { handle: 'alice' }, directories: { userImages } },
            };
            const res = fakeResponse();
            await runLukerDispatch(req, res, {
                endpoint: 'chat-completions',
                pipeline: chatPipeline(),
                select: () => async (ctx) => {
                    ctx.emit.head({ status: 200, headers: { 'content-type': 'application/json' } });
                    ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({
                        choices: [{ message: { role: 'assistant', content: 'private reply' }, finish_reason: 'stop' }],
                    })));
                    ctx.emit.end();
                },
            });
            await req.lukerGenerationJob.dispatchPromise;
            const task = getTaskByRequestId('transient-ignore-persist-1', 'alice', session.id);
            expect(task.status).toBe('completed');
            expect(task.externalAckRequired).toBe(false);
            expect(getChatPersistenceState(task)).toBeNull();
        } finally {
            if (session) await closeTransientSession(session).catch(() => {});
        }
    });

    test('transient session malformed non-streaming JSON fails cleanly without running plain-text tool retries', async () => {
        const { createTransientSession, closeTransientSession, TRANSIENT_SESSION_HEADER } = await import('../../src/transient-sessions.js');
        const { currentScopeForResources } = await import('../harness/storage-scope.js');
        const fs = await import('node:fs/promises');
        const path = await import('node:path');

        const tmpDir = (await currentScopeForResources().directory('luker-runner-transient')).path;
        const userImages = path.join(tmpDir, 'images');
        await fs.mkdir(userImages, { recursive: true });
        let session;
        try {
            session = await createTransientSession({ userHandle: 'alice', directories: { userImages }, owner: {} });
            let dispatchCalls = 0;
            const req = {
                headers: {
                    'x-luker-request-id': 'transient-bad-json-1',
                    [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id,
                },
                body: {
                    chat_completion_source: 'openai',
                    model: 'gpt-4o',
                    stream: false,
                    messages: [{ role: 'user', content: 'hi' }],
                    luker_plain_text_tools: {
                        mode: 'prompt_xml',
                        tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
                        toolChoice: 'required',
                        triggerSignal: '<Function_Test_Start/>',
                        retry: { enabled: true, maxAttempts: 3 },
                    },
                },
                user: { profile: { handle: 'alice' }, directories: { userImages } },
            };
            const res = fakeResponse();
            await runLukerDispatch(req, res, {
                endpoint: 'chat-completions',
                pipeline: chatPipeline(),
                select: () => async (ctx) => {
                    dispatchCalls += 1;
                    ctx.inspection.start();
                    ctx.emit.head({ status: 200, headers: { 'content-type': 'application/json' } });
                    ctx.emit.chunk(new TextEncoder().encode('<html>malformed proxy body</html>'));
                    ctx.emit.end();
                },
            });

            await req.lukerGenerationJob.dispatchPromise;

            expect(dispatchCalls).toBe(1);
            const task = getTaskByRequestId('transient-bad-json-1', 'alice', session.id);
            expect(task.status).toBe('failed');
            expect(task.error).toContain('Malformed non-streaming JSON');
            const ptMetas = task.events
                .filter(e => e.data?.kind === 'meta' && e.data?.data?.plain_text_function_call)
                .map(e => e.data.data.plain_text_function_call);
            expect(ptMetas.every(m => m.status === 'pending')).toBe(true);
        } finally {
            if (session) await closeTransientSession(session).catch(() => {});
        }
    });

    test('AI21 forced non-streaming keeps JSON content-type, inspector state, and task completion consistent when client requested stream:true', async () => {
        const { dispatchAI21 } = await import('../../src/luker-dispatch/providers/chat-completions/ai21.js');
        const { getBufferForHandle } = await import('../../src/request-inspector.js');

        const req = fakeRequest({
            requestId: 'ai21-forced-nonstream-1',
            body: {
                chat_completion_source: 'ai21',
                model: 'jamba-1.5-large',
                stream: true,
                messages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
            },
        });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.secrets.read = () => 'ai21-key';
                ctx.fetch = async () => new Response(JSON.stringify({
                    id: 'ai21-nonstream',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'Forced JSON reply' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
                }), { status: 200, headers: { 'content-type': 'application/json' } });
                return dispatchAI21(ctx);
            },
        });

        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('ai21-forced-nonstream-1', 'alice');
        expect(task.status).toBe('completed');
        const head = task.events.find(e => e.data?.kind === 'head');
        expect(head.data.data.headers['content-type']).toBe('application/json');

        const entry = getBufferForHandle('alice').find(e => e.id === req.__inspectorId);
        expect(entry.status).toBe('success');
        expect(entry.stream).toBe(false);
        expect(entry.responseText).toBe('Forced JSON reply');
    });

    test('pipeResponseBodyToEmit / emit.error without throwing finalizes Request Inspector entry instead of leaving it running', async () => {
        const { relayUpstreamResponse } = await import('../../src/luker-dispatch/providers/chat-completions/upstream-relay.js');
        const { getBufferForHandle } = await import('../../src/request-inspector.js');

        const reqNoBody = fakeRequest({
            requestId: 'pipe-nobody-inspect-1',
            body: { chat_completion_source: 'openai', model: 'gpt-4o', stream: true },
        });
        const resNoBody = fakeResponse();
        await runLukerDispatch(reqNoBody, resNoBody, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.inspection.start();
                await relayUpstreamResponse(ctx, {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    headers: { 'content-type': 'text/event-stream' },
                    body: null,
                }, { label: 'OpenAI', stream: true });
            },
        });

        const reqDirectErr = fakeRequest({
            requestId: 'direct-emit-err-inspect-1',
            body: { chat_completion_source: 'openai', model: 'gpt-4o', stream: true },
        });
        const resDirectErr = fakeResponse();
        await runLukerDispatch(reqDirectErr, resDirectErr, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.inspection.start();
                ctx.emit.error(new Error('stream dropped'));
            },
        });

        await Promise.all([
            reqNoBody.lukerGenerationJob.dispatchPromise,
            reqDirectErr.lukerGenerationJob.dispatchPromise,
        ]);

        const entryNoBody = getBufferForHandle('alice').find(e => e.id === reqNoBody.__inspectorId);
        expect(entryNoBody.status).toBe('error');
        expect(entryNoBody.error).toContain('no body');

        const entryDirectErr = getBufferForHandle('alice').find(e => e.id === reqDirectErr.__inspectorId);
        expect(entryDirectErr.status).toBe('error');
        expect(entryDirectErr.error).toContain('stream dropped');
    });

    test('transient non-streaming HTTP 200 SSE-framed response fails with ProtocolParseError and does not complete', async () => {
        const { createTransientSession, closeTransientSession, TRANSIENT_SESSION_HEADER } = await import('../../src/transient-sessions.js');
        const { currentScopeForResources } = await import('../harness/storage-scope.js');
        const fs = await import('node:fs/promises');
        const path = await import('node:path');

        const tmpDir = (await currentScopeForResources().directory('luker-runner-transient-sse')).path;
        const userImages = path.join(tmpDir, 'images');
        await fs.mkdir(userImages, { recursive: true });
        let session;
        try {
            session = await createTransientSession({ userHandle: 'alice', directories: { userImages }, owner: {} });
            let dispatchCalls = 0;
            const sseBody = 'data: {"choices":[{"delta":{"content":"leaked sse text"}}]}\n\ndata: [DONE]\n\n';
            const req = {
                headers: {
                    'x-luker-request-id': 'transient-nonstream-sse-1',
                    [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id,
                },
                body: {
                    chat_completion_source: 'openai',
                    model: 'gpt-4o',
                    stream: false,
                    messages: [{ role: 'user', content: 'hi' }],
                    luker_plain_text_tools: {
                        mode: 'prompt_xml',
                        tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
                        toolChoice: 'required',
                        triggerSignal: '<Function_Test_Start/>',
                        retry: { enabled: true, maxAttempts: 3 },
                    },
                },
                user: { profile: { handle: 'alice' }, directories: { userImages } },
            };
            const res = fakeResponse();
            await runLukerDispatch(req, res, {
                endpoint: 'chat-completions',
                pipeline: chatPipeline(),
                select: () => async (ctx) => {
                    dispatchCalls += 1;
                    ctx.inspection.start();
                    ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                    ctx.emit.chunk(new TextEncoder().encode(sseBody));
                    ctx.emit.end();
                },
            });

            const reqLateFlip = {
                headers: {
                    'x-luker-request-id': 'transient-nonstream-sse-late-flip-1',
                    [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id,
                },
                body: {
                    chat_completion_source: 'openai',
                    model: 'gpt-4o',
                    stream: true,
                    messages: [{ role: 'user', content: 'hi' }],
                },
                user: { profile: { handle: 'alice' }, directories: { userImages } },
            };
            const resLateFlip = fakeResponse();
            await runLukerDispatch(reqLateFlip, resLateFlip, {
                endpoint: 'chat-completions',
                pipeline: chatPipeline(),
                select: () => async (ctx) => {
                    ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                    ctx.emit.chunk(new TextEncoder().encode(sseBody));
                    ctx.setStreamMode(false);
                    ctx.emit.end();
                },
            });

            await Promise.all([
                req.lukerGenerationJob.dispatchPromise,
                reqLateFlip.lukerGenerationJob.dispatchPromise,
            ]);

            expect(dispatchCalls).toBe(1);
            const task = getTaskByRequestId('transient-nonstream-sse-1', 'alice', session.id);
            expect(task.status).toBe('failed');
            expect(task.error).toContain('Malformed non-streaming JSON');
            const meta = task.events.find(e => e.data?.kind === 'meta' && !e.data?.data?.plain_text_function_call);
            expect(meta.data.data.status).toBe('failed');
            const ptMetas = task.events
                .filter(e => e.data?.kind === 'meta' && e.data?.data?.plain_text_function_call)
                .map(e => e.data.data.plain_text_function_call);
            expect(ptMetas.every(m => m.status === 'pending')).toBe(true);

            const lateTask = getTaskByRequestId('transient-nonstream-sse-late-flip-1', 'alice', session.id);
            expect(lateTask.status).toBe('failed');
            expect(lateTask.error).toContain('Malformed non-streaming JSON');
        } finally {
            if (session) await closeTransientSession(session).catch(() => {});
        }
    });

    test('runner outer catch finalizes running image Request Inspector entries on throw and abort', async () => {
        const { getBufferForHandle } = await import('../../src/request-inspector.js');

        const reqThrow = fakeRequest({ requestId: 'image-throw-inspect-1', body: { prompt: 'coastal lighthouse' } });
        const resThrow = fakeResponse();
        await runLukerDispatch(reqThrow, resThrow, {
            endpoint: 'sd/webui',
            select: () => async (ctx) => {
                ctx.inspection.startImage({ provider: 'webui', prompt: 'coastal lighthouse' });
                throw new Error('image backend crashed');
            },
        });

        const reqAbort = fakeRequest({ requestId: 'image-abort-inspect-1', body: { prompt: 'coastal lighthouse' } });
        const resAbort = fakeResponse();
        await runLukerDispatch(reqAbort, resAbort, {
            endpoint: 'sd/webui',
            select: () => async (ctx) => {
                ctx.inspection.startImage({ provider: 'webui', prompt: 'coastal lighthouse' });
                ctx.abort();
                const abortErr = new Error('The user aborted a request.');
                abortErr.name = 'AbortError';
                throw abortErr;
            },
        });

        await Promise.all([
            reqThrow.lukerGenerationJob.dispatchPromise,
            reqAbort.lukerGenerationJob.dispatchPromise,
        ]);

        const buf = getBufferForHandle('alice');
        const throwEntry = buf.find(e => e.id === reqThrow.__inspectorId);
        expect(throwEntry.type).toBe('image');
        expect(throwEntry.status).toBe('error');
        expect(throwEntry.httpStatus).toBe(500);
        expect(throwEntry.error).toContain('image backend crashed');
        expect(getTaskByRequestId('image-throw-inspect-1', 'alice').status).toBe('failed');

        const abortEntry = buf.find(e => e.id === reqAbort.__inspectorId);
        expect(abortEntry.type).toBe('image');
        expect(abortEntry.status).toBe('aborted');
        const abortedTask = getTaskByRequestId('image-abort-inspect-1', 'alice');
        expect(abortedTask.status).toBe('cancelled');
        expect(abortedTask.cancelledByUser).toBe(true);
        const errorEvents = abortedTask.events.filter(e => e.data?.kind === 'error');
        expect(errorEvents.length).toBeGreaterThan(0);
        for (const ev of errorEvents) {
            expect(ev.data.data.code).toBe('aborted');
        }
    });

    test('text pipeline strips luker_streaming_tool_reply from request.body before dispatch and exposes normalized ctx.streamingToolReply', async () => {
        let seenBody = null;
        let seenStreamingToolReply = null;
        const req = fakeRequest({
            requestId: 'strip-streaming-tool-reply-1',
            body: {
                chat_completion_source: 'openai',
                model: 'gpt-4o',
                stream: true,
                messages: [{ role: 'user', content: 'hi' }],
                luker_streaming_tool_reply: { name: ' reply ', argument: 'payload.body' },
            },
        });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: (body) => {
                expect(body).not.toHaveProperty('luker_streaming_tool_reply');
                return async (ctx) => {
                    seenBody = { ...ctx.body };
                    seenStreamingToolReply = ctx.streamingToolReply;
                    ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                    ctx.emit.chunk(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
                    ctx.emit.end();
                };
            },
        });
        await req.lukerGenerationJob.dispatchPromise;
        expect(seenBody).not.toHaveProperty('luker_streaming_tool_reply');
        expect(seenStreamingToolReply).toEqual({
            name: 'reply',
            argument: 'payload.body',
            path: ['payload', 'body'],
        });
    });

    test('superseded attempt-1 dispatch throwing on abort never pollutes recycled attempt-2 task state', async () => {
        const { findEntry } = await import('../../src/request-inspector.js');
        let releaseAttempt1Reject;
        const attempt1Started = new Promise((resolve) => {
            releaseAttempt1Reject = resolve;
        });
        let finishAttempt1;
        const attempt1Gate = new Promise((resolve) => {
            finishAttempt1 = resolve;
        });

        const req1 = fakeRequest({ requestId: 'recycled-attempt-isolation-1', body: { model: 'gpt-4o', stream: true } });
        const res1 = fakeResponse();
        await runLukerDispatch(req1, res1, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.inspection.start('openai', 'gpt-4o', { model: 'gpt-4o', stream: true });
                ctx.emit.head({ status: 502, headers: {} });
                releaseAttempt1Reject();
                await attempt1Gate;
                ctx.emit.chunk(Buffer.from('stale attempt-1 chunk', 'utf8'));
                throw new Error('attempt-1 aborted after supersede');
            },
        });
        const attempt1Done = req1.lukerGenerationJob.dispatchPromise;
        await attempt1Started;
        expect(res1.state.headers['x-luker-generation-attempt']).toBe('1');

        const req2 = fakeRequest({ requestId: 'recycled-attempt-isolation-1', body: { model: 'gpt-4o', stream: true } });
        const res2 = fakeResponse();
        await runLukerDispatch(req2, res2, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.inspection.start('openai', 'gpt-4o', { model: 'gpt-4o', stream: true });
                ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                ctx.emit.chunk(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"attempt-2 ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
                ctx.emit.end();
            },
        });
        expect(res2.state.headers['x-luker-generation-attempt']).toBe('2');
        await req2.lukerGenerationJob.dispatchPromise;

        finishAttempt1();
        await attempt1Done;

        const task = getTaskByRequestId('recycled-attempt-isolation-1', 'alice');
        expect(task).not.toBeNull();
        expect(task.attempt).toBe(2);
        expect(task.status).toBe('completed');
        expect(task.error).toBe('');
        expect(task.events.map(e => e.data?.kind)).toEqual(['head', 'chunk', 'meta', 'end']);
        expect(task.events.some(e => e.data?.kind === 'error')).toBe(false);
        expect(findEntry(req1)?.status).toBe('aborted');
        expect(findEntry(req2)?.status).toBe('success');
    });

    test('pre-head SecretResolutionError thrown by dispatch becomes non-retryable HTTP 400 response', async () => {
        const { findEntry } = await import('../../src/request-inspector.js');
        const { SecretResolutionError } = await import('../../src/secrets/manager.js');
        const req = fakeRequest({ requestId: 'prehead-secret-throw-1', body: { chat_completion_source: 'claude', model: 'claude-3' } });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            select: () => async (ctx) => {
                ctx.inspection.start();
                throw new SecretResolutionError(400, 'secret_not_found', 'Secret "missing-id" was not found for api_key_claude.');
            },
        });
        await req.lukerGenerationJob.dispatchPromise;
        const job = getTaskByRequestId('prehead-secret-throw-1', 'alice');
        expect(job).not.toBeNull();
        expect(job.status).toBe('failed');
        expect(job.events.map(e => e.data?.kind)).toEqual(['head', 'chunk', 'meta', 'end']);
        expect(job.events[0].data.data).toEqual({
            status: 400,
            headers: { 'content-type': 'application/json' },
        });
        const payload = JSON.parse(new TextDecoder().decode(job.events[1].data.data));
        expect(payload).toEqual({
            error: {
                code: 'secret_not_found',
                message: 'Secret "missing-id" was not found for api_key_claude.',
                non_retryable: true,
            },
        });
        expect(findEntry(req)?.httpStatus).toBe(400);
    });

    test('pre-head SecretResolutionError emitted via ctx.emit.error becomes non-retryable HTTP 400 response', async () => {
        const { findEntry } = await import('../../src/request-inspector.js');
        const { SecretResolutionError } = await import('../../src/secrets/manager.js');
        const req = fakeRequest({ requestId: 'prehead-secret-emit-1', body: { chat_completion_source: 'claude', model: 'claude-3' } });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            select: () => async (ctx) => {
                ctx.inspection.start();
                ctx.emit.error(new SecretResolutionError(400, 'invalid_secret_id', 'secret_id must be a string.'));
            },
        });
        await req.lukerGenerationJob.dispatchPromise;
        const job = getTaskByRequestId('prehead-secret-emit-1', 'alice');
        expect(job).not.toBeNull();
        expect(job.status).toBe('failed');
        expect(job.events.map(e => e.data?.kind)).toEqual(['head', 'chunk', 'meta', 'end']);
        expect(job.events[0].data.data).toEqual({
            status: 400,
            headers: { 'content-type': 'application/json' },
        });
        const payload = JSON.parse(new TextDecoder().decode(job.events[1].data.data));
        expect(payload).toEqual({
            error: {
                code: 'invalid_secret_id',
                message: 'secret_id must be a string.',
                non_retryable: true,
            },
        });
        expect(findEntry(req)?.httpStatus).toBe(400);
    });

    test('legacy reverse_proxy request with non-string secret_id is not rejected before dispatch runs', async () => {
        const req = fakeRequest({
            requestId: 'revproxy-noise-secret-1',
            body: {
                chat_completion_source: 'claude',
                model: 'claude-3',
                reverse_proxy: 'https://proxy.example/v1',
                proxy_password: 'pw',
                secret_id: 12345,
            },
        });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            select: () => async (ctx) => {
                ctx.emit.head({ status: 200, headers: { 'content-type': 'application/json' } });
                ctx.emit.chunk(new TextEncoder().encode('{"ok":true}'));
                ctx.emit.end();
            },
        });
        expect(res.state.statusCode).toBe(200);
        await req.lukerGenerationJob.dispatchPromise;
        const job = getTaskByRequestId('revproxy-noise-secret-1', 'alice');
        expect(job).not.toBeNull();
        expect(job.events[0].data.data.status).toBe(200);
    });

    test('post-end guard ignores duplicate error emit or throw after pre-head 4xx translation', async () => {
        const { SecretResolutionError } = await import('../../src/secrets/manager.js');
        const req = fakeRequest({ requestId: 'post-end-guard-1', body: { chat_completion_source: 'claude', model: 'claude-3' } });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            select: () => async (ctx) => {
                ctx.inspection.start();
                ctx.emit.error(new SecretResolutionError(400, 'invalid_secret_id', 'secret_id must be a string.'));
                ctx.emit.error(new Error('late secondary error'));
                throw new Error('late thrown error');
            },
        });
        await req.lukerGenerationJob.dispatchPromise;
        const job = getTaskByRequestId('post-end-guard-1', 'alice');
        expect(job).not.toBeNull();
        expect(job.status).toBe('failed');
        expect(job.events.map(e => e.data?.kind)).toEqual(['head', 'chunk', 'meta', 'end']);
    });

    test('non-prehead ctx.emit.error status propagates to request inspector', async () => {
        const { findEntry } = await import('../../src/request-inspector.js');
        const req = fakeRequest({ requestId: 'non-prehead-status-1', body: { chat_completion_source: 'claude', model: 'claude-3', stream: true } });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            select: () => async (ctx) => {
                ctx.inspection.start();
                ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                const err = Object.assign(new Error('upstream unavailable'), { status: 503 });
                ctx.emit.error(err);
            },
        });
        await req.lukerGenerationJob.dispatchPromise;
        expect(findEntry(req)?.httpStatus).toBe(503);
    });

    test('short-circuits before invoking dispatchFn when aborted before setImmediate fires', async () => {
        const req = fakeRequest({ requestId: 'pre-aborted-before-dispatch-1', body: { model: 'gpt-4o', stream: true } });
        const res = fakeResponse();
        let dispatchCalls = 0;
        const dispatchSpy = async () => { dispatchCalls += 1; };
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            select: () => dispatchSpy,
        });
        const task = getTaskByRequestId('pre-aborted-before-dispatch-1', 'alice');
        expect(task).not.toBeNull();
        task.abortController.abort();
        await task.dispatchPromise;

        expect(dispatchCalls).toBe(0);
        expect(task.events.some(e => e.data?.kind === 'error')).toBe(true);
    });

    test('text pipeline emits leading progress status frame AFTER appending the chunk event with matching last_seq (C4)', async () => {
        const requestId = 'text-progress-order-1';
        const seen = [];
        const unsub = subscribeToTask(requestId, (frame) => {
            seen.push(frame);
        });
        try {
            const req = fakeRequest({
                requestId,
                body: {
                    chat_completion_source: 'openai',
                    model: 'gpt-4o',
                    stream: true,
                    luker_generation: {
                        job_id: requestId,
                        persist_target: { kind: 'group', id: 'grp-order-1', char_name: 'Iris' },
                    },
                },
            });
            const res = fakeResponse();
            await runLukerDispatch(req, res, {
                endpoint: 'chat-completions',
                pipeline: chatPipeline(),
                select: () => async (ctx) => {
                    ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                    ctx.emit.chunk(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n'));
                    ctx.emit.chunk(Buffer.from('data: [DONE]\n\n'));
                    ctx.emit.end();
                },
            });
            await req.lukerGenerationJob.dispatchPromise;

            const chunkIdx = seen.findIndex(f => f.type === 'event' && f.entry?.data?.kind === 'chunk');
            const progressIdx = seen.findIndex(f => f.type === 'status' && f.status === 'running' && f.text === 'Hello');
            expect(chunkIdx).toBeGreaterThanOrEqual(0);
            expect(progressIdx).toBeGreaterThan(chunkIdx);
            expect(seen[progressIdx].last_seq).toBe(seen[chunkIdx].entry.seq);
        } finally {
            unsub();
        }
    });

    test('provider preflight 400 errors translate to non-retryable HTTP 400 responses instead of 502', async () => {
        const os = await import('node:os');
        const fs = await import('node:fs');
        const path = await import('node:path');
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-runner-preflight-'));
        const { dispatchAI21 } = await import('../../src/luker-dispatch/providers/chat-completions/ai21.js');
        const { dispatchClaude } = await import('../../src/luker-dispatch/providers/chat-completions/claude.js');
        const { dispatchOpenAICompatible } = await import('../../src/luker-dispatch/providers/chat-completions/openai-compatible.js');
        const { dispatchTextCompletions } = await import('../../src/luker-dispatch/providers/text-completions/dispatch.js');
        const { dispatchKobold } = await import('../../src/luker-dispatch/providers/kobold.js');
        const { dispatchNovelAI } = await import('../../src/luker-dispatch/providers/novelai.js');
        const { dispatchSdWorkersai } = await import('../../src/luker-dispatch/providers/sd/workersai.js');
        const { dispatchSdChatImage } = await import('../../src/luker-dispatch/providers/sd/chat-image.js');
        const { dispatchSdOpenrouterImage } = await import('../../src/luker-dispatch/providers/sd/openrouter-image.js');

        const cases = [
            { id: 'preflight-ai21', endpoint: 'chat-completions', body: { model: 'jamba', messages: [] }, fn: dispatchAI21 },
            { id: 'preflight-claude-url', endpoint: 'chat-completions', body: { model: 'claude-3', reverse_proxy: 'not a valid url', messages: [] }, fn: dispatchClaude },
            { id: 'preflight-oai-source', endpoint: 'chat-completions', body: { chat_completion_source: 'nonexistent_source', messages: [] }, fn: dispatchOpenAICompatible },
            { id: 'preflight-textgen', endpoint: 'text-completions', body: { api_type: 'koboldcpp', prompt: 'hi' }, fn: dispatchTextCompletions },
            { id: 'preflight-kobold', endpoint: 'kobold', body: { prompt: 'hi' }, fn: dispatchKobold },
            { id: 'preflight-novelai', endpoint: 'novelai', body: { prompt: 'hi' }, fn: dispatchNovelAI },
            { id: 'preflight-sd-workersai', endpoint: 'sd/workersai', body: { prompt: 'cat' }, fn: dispatchSdWorkersai },
            { id: 'preflight-sd-chat-image', endpoint: 'sd/chat-image', body: { api_url: 'https://example.com', prompt: 'cat' }, fn: dispatchSdChatImage },
            { id: 'preflight-sd-openrouter', endpoint: 'sd/openrouter', body: { model: '', prompt: '' }, fn: dispatchSdOpenrouterImage },
        ];

        try {
            for (const item of cases) {
                const req = fakeRequest({ requestId: item.id, body: item.body });
                req.user.directories = { root: tmpRoot };
                const res = fakeResponse();
                await runLukerDispatch(req, res, {
                    endpoint: item.endpoint,
                    select: () => item.fn,
                });
                await req.lukerGenerationJob.dispatchPromise;

                const task = getTaskByRequestId(item.id, 'alice');
                expect(task).not.toBeNull();
                const head = task.events.find(e => e.data?.kind === 'head');
                const chunk = task.events.find(e => e.data?.kind === 'chunk');
                const errorEv = task.events.find(e => e.data?.kind === 'error');
                expect(errorEv).toBeUndefined();
                expect(head?.data?.data?.status).toBe(400);
                const parsedBody = JSON.parse(Buffer.from(chunk.data.data).toString('utf8'));
                expect(parsedBody?.error?.non_retryable).toBe(true);
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('SD broad-catch image providers preserve retriable non-400 error semantics on ctx.fetch network failures', async () => {
        const { dispatchSdChatImage } = await import('../../src/luker-dispatch/providers/sd/chat-image.js');
        const { dispatchSdOpenaiImage } = await import('../../src/luker-dispatch/providers/sd/openai-image.js');
        const { dispatchSdOpenrouterImage } = await import('../../src/luker-dispatch/providers/sd/openrouter-image.js');
        const { dispatchSdGoogleImage } = await import('../../src/luker-dispatch/providers/sd/google-image.js');
        const { dispatchSdNovelImage } = await import('../../src/luker-dispatch/providers/sd/novel-image.js');

        const providers = [
            { name: 'chat-image', fn: dispatchSdChatImage, body: { api_url: 'https://example.com/v1', model: 'gpt-image-1', prompt: 'cat' } },
            { name: 'openai-image', fn: dispatchSdOpenaiImage, body: { model: 'gpt-image-1', prompt: 'cat' } },
            { name: 'openrouter-image', fn: dispatchSdOpenrouterImage, body: { model: 'google/gemini', prompt: 'cat' } },
            { name: 'google-image', fn: dispatchSdGoogleImage, body: { api: 'makersuite', model: 'gemini-2.5-flash-image', prompt: 'cat' } },
            { name: 'novel-image', fn: dispatchSdNovelImage, body: { model: 'nai-diffusion-3', prompt: 'cat', width: 512, height: 512 } },
        ];

        for (const p of providers) {
            const emitted = [];
            const failCalls = [];
            const netErr = new Error('ECONNRESET');
            await p.fn({
                body: p.body,
                user: { handle: 'alice', directories: {}, profile: { handle: 'alice' } },
                signal: new AbortController().signal,
                secrets: { read: () => 'fake-secret' },
                fetch: async () => { throw netErr; },
                inspection: {
                    startImage: () => {},
                    attach: () => {},
                    completeImage: () => {},
                    failImage: (err, status) => failCalls.push({ err, status }),
                    abort: () => {},
                },
                emit: {
                    head: (h) => emitted.push({ kind: 'head', data: h }),
                    chunk: (b) => emitted.push({ kind: 'chunk', data: b }),
                    end: () => emitted.push({ kind: 'end' }),
                    error: (e) => emitted.push({ kind: 'error', error: e }),
                },
            });

            const errEvent = emitted.find(e => e.kind === 'error');
            expect(errEvent).toBeDefined();
            expect(errEvent.error.status).toBeUndefined();
            expect(failCalls).toHaveLength(1);
            expect(failCalls[0].status).toBe(500);
        }
    });

    test('AbortError with code ABORT_ERR emits code aborted and marks task cancelled instead of failed', async () => {
        const { handleProviderDispatchError } = await import('../../src/luker-dispatch/providers/chat-completions/upstream-relay.js');
        const req = fakeRequest({
            requestId: 'abort-code-norm-1',
            body: { chat_completion_source: 'openai', model: 'gpt-4o' },
        });
        const res = fakeResponse();
        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            select: () => async (ctx) => {
                ctx.inspection.start();
                const abortErr = Object.assign(new Error('The operation was aborted.'), {
                    name: 'AbortError',
                    code: 'ABORT_ERR',
                });
                handleProviderDispatchError(ctx, abortErr, 'OpenAI');
            },
        });
        await req.lukerGenerationJob.dispatchPromise;

        const task = getTaskByRequestId('abort-code-norm-1', 'alice');
        expect(task.status).toBe('cancelled');
        expect(task.cancelledByUser).toBe(true);
        const errorEvents = task.events.filter(e => e.data?.kind === 'error');
        expect(errorEvents.length).toBeGreaterThan(0);
        expect(errorEvents.every(e => e.data.data.code === 'aborted')).toBe(true);
        expect(errorEvents.some(e => e.data.data.code === 'ABORT_ERR')).toBe(false);
    });

    test('streaming plain-text tool calls retain pre-trigger visible prose in task display text and across mid-stream cancellation', async () => {
        const requestId = 'pt-visible-prose-1';
        const triggerSignal = '<Function_AB12_Start/>';
        let releaseUpstream;
        const upstreamGate = new Promise((resolve) => { releaseUpstream = resolve; });
        let markUpstreamEntered;
        const upstreamEntered = new Promise((resolve) => { markUpstreamEntered = resolve; });

        const req = fakeRequest({
            requestId,
            body: {
                chat_completion_source: 'openai',
                model: 'gpt-4o',
                stream: true,
                messages: [{ role: 'user', content: 'Check the weather' }],
                luker_plain_text_tools: {
                    mode: 'prompt_xml',
                    triggerSignal,
                    tools: [{
                        type: 'function',
                        function: { name: 'get_weather', parameters: { type: 'object', properties: {} } },
                    }],
                },
                luker_generation: {
                    job_id: requestId,
                    persist_target: { kind: 'group', id: 'grp-pt-prose-1', char_name: 'Iris' },
                },
            },
        });
        const res = fakeResponse();

        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            pipeline: chatPipeline(),
            select: () => async (ctx) => {
                ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                ctx.emit.chunk(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"Sure, checking now.\\n<Function_"}}]}\n\n'));
                ctx.emit.chunk(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"AB12_Start/>\\n<Function_AB12_Call>\\n{\\"name\\":\\"get_weather\\""}}]}\n\n'));
                markUpstreamEntered();
                await upstreamGate;
                if (ctx.signal.aborted) {
                    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
                    ctx.emit.error(abortErr, { code: 'aborted' });
                    return;
                }
                ctx.emit.end();
            },
        });

        await upstreamEntered;
        const task = getTaskByRequestId(requestId, 'alice');
        expect(task).not.toBeNull();
        expect(getChatPersistenceState(task)?.plainTextMaskActive).toBe(true);
        expect(getTaskDisplayText(task)).toBe('Sure, checking now.\n');

        // Abort mid-tool-call and confirm pre-trigger prose survives while raw XML stays stripped.
        expect(await cancelDeliveryTaskForRequest(req, requestId)).toMatchObject({ ok: true, cancelled: true });
        releaseUpstream();
        await req.lukerGenerationJob.dispatchPromise;
        expect(task.status).toBe('cancelled');
        expect(getTaskDisplayText(task)).toBe('Sure, checking now.\n');
    });

    test('rejects an invalid network proxy before creating a generation job', async () => {
        const req = fakeRequest({
            requestId: null,
            handle: 'proxy-invalid-test',
            body: {
                model: 'test-model',
                network_proxy: 'ftp://127.0.0.1:21',
                luker_generation: { job_id: `proxy-invalid-${Date.now()}` },
            },
        });
        const res = fakeResponse();

        await runLukerDispatch(req, res, {
            endpoint: 'chat-completions',
            select: () => async () => {},
        });

        expect(res.state.statusCode).toBe(400);
        expect(res.state.body?.error).toMatch(/Unsupported proxy protocol/);
        expect(req.lukerGenerationJob).toBeUndefined();
    });

    test('emits dedicated out-of-band meta frame after chunks and strictly before end for streaming and non-streaming', async () => {
        const req = fakeRequest({ requestId: 'meta-order-1', handle: 'meta-alice', body: { stream: true } });
        const res = fakeResponse();
        const chunkFrames = [];
        await runLukerDispatch(req, res, {
            endpoint: 'test',
            select: () => async (ctx) => {
                const origChunk = ctx.emit.chunk;
                ctx.emit.chunk = (bytes) => { chunkFrames.push(bytes); origChunk(bytes); };
                ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"a"}\n\n'));
                ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"b"}\n\n'));
                ctx.emit.end();
            },
        });
        await req.lukerGenerationJob.dispatchPromise;

        expect(chunkFrames).toHaveLength(2);
        expect(new TextDecoder().decode(chunkFrames[0])).toBe('data: {"delta":"a"}\n\n');
        const task = getTaskByRequestId('meta-order-1', 'meta-alice');
        expect(task.events.map(e => e.data?.kind)).toEqual(['head', 'chunk', 'chunk', 'meta', 'end']);
        expect(task.events.find(e => e.data?.kind === 'meta').data.data).toEqual({
            generation_id: 'meta-order-1',
            persisted: false,
            status: 'completed',
        });

        const nsReq = fakeRequest({ requestId: 'meta-nonstream-1', handle: 'meta-alice', body: { stream: false } });
        const nsRes = fakeResponse();
        await runLukerDispatch(nsReq, nsRes, {
            endpoint: 'test',
            select: () => async (ctx) => {
                ctx.emit.chunk(new TextEncoder().encode('{"content":"non-stream body"}'));
                ctx.emit.end();
            },
        });
        await nsReq.lukerGenerationJob.dispatchPromise;
        const nsTask = getTaskByRequestId('meta-nonstream-1', 'meta-alice');
        expect(nsTask.events.map(e => e.data?.kind)).toEqual(['chunk', 'meta', 'end']);
        expect(new TextDecoder().decode(nsTask.events[0].data.data)).toBe('{"content":"non-stream body"}');
        expect(nsTask.events[1].data.data).toEqual({
            generation_id: 'meta-nonstream-1',
            persisted: false,
            status: 'completed',
        });
    });

    test('meta frame reads task.persisted AFTER pipeline completeTask finishes', async () => {
        const req = fakeRequest({ requestId: 'meta-persisted-1', handle: 'trailer-persisted-alice', body: { stream: true } });
        const res = fakeResponse();
        const metaFrames = [];
        const pipeline = {
            async finalizeSuccess(_runState, { task }) {
                return {
                    failedReason: null,
                    extraMeta: null,
                    async completeTask() {
                        markDeliveryTaskPersisted(task);
                        completeDeliveryTask(task);
                    },
                };
            },
        };
        await runLukerDispatch(req, res, {
            endpoint: 'test',
            pipeline,
            select: () => async (ctx) => {
                const orig = ctx.emit.meta;
                ctx.emit.meta = (metaObj) => { metaFrames.push(metaObj); orig(metaObj); };
                ctx.emit.chunk(new TextEncoder().encode('data: {"delta":"y"}\n\n'));
                ctx.emit.end();
            },
        });
        await req.lukerGenerationJob.dispatchPromise;
        expect(metaFrames).toEqual([{
            generation_id: 'meta-persisted-1',
            persisted: true,
            status: 'completed',
        }]);
        expect(req.lukerGenerationJob.events.map(e => e.data?.kind)).toEqual(['chunk', 'meta', 'end']);
    });
});
