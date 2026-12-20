import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {
    completeDeliveryTask,
    createDeliveryTask,
    getTaskByRequestId,
    markDeliveryTaskPersisted,
    setDeliveryTaskStatus,
    setTaskSettlePromise,
} from '../../src/ws-delivery/task-store.js';
import {
    attachChatPersistence,
    completePersistedTask,
    getChatPersistenceState,
} from '../../src/luker-dispatch/chat-persistence.js';
import { runLukerDispatch } from '../../src/luker-dispatch/runner.js';
import { generationControlRouter } from '../../src/endpoints/generation-control.js';
import { startInspection, findEntry } from '../../src/request-inspector.js';

function makeApp(handle) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle }, directories: {} };
        next();
    });
    app.use('/api/generation', generationControlRouter);
    return app;
}

function makeRequestForOwner(handle) {
    return { user: { profile: { handle }, directories: {} }, body: {} };
}

describe('POST /api/generation/:request_id/abort', () => {
    beforeEach(() => {});

    test('happy path: owner aborts existing task, returns 200 and sets status=cancelled', async () => {
        const req = makeRequestForOwner('alice');
        const task = createDeliveryTask(req, { taskId: 'abort-happy-1' });
        attachChatPersistence(task, {
            request: req,
            persistTarget: { avatar_url: 'alice.png', file_name: 'chat.jsonl' },
        });
        expect(task).not.toBeNull();
        expect(task.status).toBe('running');

        const app = makeApp('alice');
        const res = await request(app).post('/api/generation/abort-happy-1/abort').send();

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ aborted: true });
        expect(task.status).toBe('cancelled');
        expect(task.cancelledByUser).toBe(true);
        expect(task.error).toBe('Cancelled by user');
        expect(task.events.some(e => e.data?.kind === 'error' && e.data?.data?.code === 'aborted')).toBe(true);
    });

    test('non-owner receives 403', async () => {
        const req = makeRequestForOwner('alice');
        createDeliveryTask(req, { taskId: 'abort-owner-1' });

        const app = makeApp('mallory');
        const res = await request(app).post('/api/generation/abort-owner-1/abort').send();

        expect(res.status).toBe(403);
        expect(res.body).toEqual({ error: 'forbidden' });
        const task = getTaskByRequestId('abort-owner-1', 'alice');
        expect(task.status).toBe('running');
    });

    test('unknown request_id returns 404', async () => {
        const app = makeApp('alice');
        const res = await request(app).post('/api/generation/does-not-exist-xyz/abort').send();
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: 'not_found' });
    });

    test('calls task.abortController.abort() when present', async () => {
        const req = makeRequestForOwner('alice');
        const task = createDeliveryTask(req, { taskId: 'abort-ac-1' });
        const controller = new AbortController();
        task.abortController = controller;
        let abortReason = null;
        controller.signal.addEventListener('abort', () => {
            abortReason = controller.signal.reason;
        });

        const app = makeApp('alice');
        const res = await request(app).post('/api/generation/abort-ac-1/abort').send();

        expect(res.status).toBe(200);
        expect(controller.signal.aborted).toBe(true);
        expect(abortReason).toBe('Cancelled by user');
    });

    test('aborted task cannot transition back to awaiting_ack or arm auto-persist on late completion', async () => {
        const req = makeRequestForOwner('alice');
        const task = createDeliveryTask(req, { taskId: 'abort-no-reopen-1' });
        attachChatPersistence(task, {
            request: req,
            persistTarget: { avatar_url: 'alice.png', file_name: 'chat.jsonl' },
        });
        const app = makeApp('alice');
        const res = await request(app).post('/api/generation/abort-no-reopen-1/abort').send();
        expect(res.status).toBe(200);
        expect(task.status).toBe('cancelled');

        await completePersistedTask(task, { text: 'late assistant output', modelName: 'gpt-4o' });
        expect(task.status).toBe('cancelled');
        expect(getChatPersistenceState(task).persistenceTimer).toBeNull();
        expect(task.persisted).toBe(false);
    });

    test('aborting an awaiting_ack task returns alreadyCompleted without overwriting status or clearing persistenceTimer', async () => {
        const req = makeRequestForOwner('alice');
        const task = createDeliveryTask(req, { taskId: 'abort-awaiting-ack-1' });
        attachChatPersistence(task, {
            request: req,
            persistTarget: { avatar_url: 'alice.png', file_name: 'chat.jsonl' },
        });
        await completePersistedTask(task, { text: 'completed output', modelName: 'gpt-4o' });
        expect(task.status).toBe('awaiting_ack');
        const timerBefore = getChatPersistenceState(task).persistenceTimer;
        expect(timerBefore).not.toBeNull();

        const app = makeApp('alice');
        const res = await request(app).post('/api/generation/abort-awaiting-ack-1/abort').send();
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            ok: true,
            aborted: false,
            alreadyCompleted: true,
            status: 'awaiting_ack',
        });
        expect(task.status).toBe('awaiting_ack');
        expect(getChatPersistenceState(task).persistenceTimer).toBe(timerBefore);
        clearTimeout(timerBefore);
    });

    test('aborting an already-completed task returns aborted:false without clobbering status', async () => {
        const req = makeRequestForOwner('alice');
        const task = createDeliveryTask(req, { taskId: 'abort-already-done-1' });
        markDeliveryTaskPersisted(task);
        completeDeliveryTask(task);

        const app = makeApp('alice');
        const res = await request(app).post('/api/generation/abort-already-done-1/abort').send();
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ aborted: false });
        expect(task.status).toBe('completed');
        expect(task.persisted).toBe(true);
    });

    test('stale x-luker-generation-attempt header does not abort a newer retried attempt', async () => {
        const req = makeRequestForOwner('alice');
        createDeliveryTask(req, { taskId: 'abort-attempt-mismatch-1' });
        const taskAttempt2 = createDeliveryTask(req, { taskId: 'abort-attempt-mismatch-1' });
        const attempt2Controller = new AbortController();
        taskAttempt2.abortController = attempt2Controller;
        expect(taskAttempt2.attempt).toBe(2);

        const app = makeApp('alice');
        const staleRes = await request(app)
            .post('/api/generation/abort-attempt-mismatch-1/abort')
            .set('x-luker-generation-attempt', '1')
            .send();
        expect(staleRes.status).toBe(200);
        expect(staleRes.body).toEqual({ aborted: false });
        expect(attempt2Controller.signal.aborted).toBe(false);
        expect(taskAttempt2.status).toBe('running');

        const matchingRes = await request(app)
            .post('/api/generation/abort-attempt-mismatch-1/abort')
            .set('x-luker-generation-attempt', '2')
            .send();
        expect(matchingRes.status).toBe(200);
        expect(matchingRes.body).toEqual({ aborted: true });
        expect(attempt2Controller.signal.aborted).toBe(true);
        expect(taskAttempt2.status).toBe('cancelled');
    });

    test('pre-abort tombstone arriving before /generate prevents upstream dispatch from starting and scopes to owner', async () => {
        const aliceApp = makeApp('alice');
        const preRes = await request(aliceApp)
            .post('/api/generation/pre-tombstone-1/abort')
            .set('x-luker-pre-abort', '1')
            .send();
        expect(preRes.status).toBe(202);
        expect(preRes.body).toEqual({ aborted: true, pending: true });

        // Another user creating the same id must NOT be affected by alice's tombstone.
        const bobDispatch = jest.fn(async (ctx) => { ctx.emit.end(); });
        const bobReq = {
            headers: { 'x-luker-request-id': 'pre-tombstone-1' },
            body: {},
            user: { profile: { handle: 'bob' }, directories: {} },
        };
        const makeFakeRes = () => {
            const state = { statusCode: 200, headers: {}, body: null };
            return {
                state,
                status(c) { state.statusCode = c; return this; },
                setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
                json(obj) { state.body = obj; },
            };
        };
        // Use a distinct id for bob to avoid task-id collision with alice's task while verifying owner isolation.
        const bobPreRes = await request(aliceApp)
            .post('/api/generation/pre-tombstone-owner-iso/abort')
            .set('x-luker-pre-abort', '1')
            .send();
        expect(bobPreRes.status).toBe(202);
        const bobIsoReq = {
            headers: { 'x-luker-request-id': 'pre-tombstone-owner-iso' },
            body: {},
            user: { profile: { handle: 'bob' }, directories: {} },
        };
        await runLukerDispatch(bobIsoReq, makeFakeRes(), { endpoint: 'test', select: () => bobDispatch });
        await new Promise(r => setTimeout(r, 20));
        expect(bobDispatch).toHaveBeenCalledTimes(1);

        // Alice's own /generate hits the tombstone and NEVER invokes upstream dispatch.
        const aliceDispatch = jest.fn(async (ctx) => { ctx.emit.end(); });
        const aliceReq = {
            headers: { 'x-luker-request-id': 'pre-tombstone-1' },
            body: {},
            user: { profile: { handle: 'alice' }, directories: {} },
        };
        const aliceRes = makeFakeRes();
        await runLukerDispatch(aliceReq, aliceRes, { endpoint: 'test', select: () => aliceDispatch });
        await new Promise(r => setTimeout(r, 30));

        expect(aliceRes.state.statusCode).toBe(200);
        expect(aliceDispatch).not.toHaveBeenCalled();
        const aliceTask = getTaskByRequestId('pre-tombstone-1', 'alice');
        expect(aliceTask.status).toBe('cancelled');
        expect(aliceTask.cancelledByUser).toBe(true);
        expect(aliceTask.events.some(e => e.data?.kind === 'error' && e.data?.data?.code === 'aborted')).toBe(true);
        void bobReq;
    });

    test('abort during persisting waits for disk write to settle and reports accurate persisted truth instead of clobbering status', async () => {
        const req = makeRequestForOwner('alice');
        const task = createDeliveryTask(req, { taskId: 'abort-persisting-1' });
        setDeliveryTaskStatus(task, 'persisting');
        let resolvePersist;
        setTaskSettlePromise(task, new Promise((resolve) => { resolvePersist = resolve; }));

        const app = makeApp('alice');
        // Calling .then() kicks off supertest's lazy HTTP request immediately while status === 'persisting'.
        let abortSettled = false;
        const abortPromise = request(app)
            .post('/api/generation/abort-persisting-1/abort')
            .send()
            .then((res) => {
                abortSettled = true;
                return res;
            });
        await new Promise(r => setTimeout(r, 30));

        // Request must still be waiting on the persisting settle fence and never clobber task status.
        expect(abortSettled).toBe(false);
        expect(task.status).toBe('persisting');

        markDeliveryTaskPersisted(task);
        completeDeliveryTask(task);
        resolvePersist();

        const res = await abortPromise;
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            aborted: false,
            persisted: true,
            status: 'completed',
        });
        expect(task.status).toBe('completed');
        expect(task.persisted).toBe(true);
    });
});

describe('POST /api/generation/:request_id/abort with source=inspector', () => {
    function makeInspectorRequest(handle, task) {
        const req = {
            user: { profile: { handle }, directories: {} },
            body: { model: 'test-model' },
            lukerGenerationJob: task,
        };
        startInspection(req);
        return req;
    }

    test('cancels the task and marks the inspector entry aborted', async () => {
        const handle = 'inspector-abort-owner';
        const req = makeRequestForOwner(handle);
        const task = createDeliveryTask(req, { taskId: 'inspector-abort-job-1' });
        const controller = new AbortController();
        task.abortController = controller;
        const inspectorReq = makeInspectorRequest(handle, task);
        const entry = findEntry(inspectorReq);
        expect(entry?.generationJobId).toBe('inspector-abort-job-1');

        const app = makeApp(handle);
        const res = await request(app)
            .post('/api/generation/inspector-abort-job-1/abort')
            .send({ source: 'inspector' });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ aborted: true });
        expect(task.status).toBe('cancelled');
        expect(task.cancelledByUser).toBe(true);
        expect(controller.signal.aborted).toBe(true);
        expect(entry.status).toBe('aborted');
    });

    test('returns 409 when the task already finished', async () => {
        const handle = 'inspector-abort-finished';
        const req = makeRequestForOwner(handle);
        const task = createDeliveryTask(req, { taskId: 'inspector-abort-job-2' });
        completeDeliveryTask(task);
        makeInspectorRequest(handle, task);

        const app = makeApp(handle);
        const res = await request(app)
            .post('/api/generation/inspector-abort-job-2/abort')
            .send({ source: 'inspector' });

        expect(res.status).toBe(409);
        expect(res.body).toEqual({ aborted: false, error: 'not_running' });
    });
});

describe('GET /api/generation/active', () => {
    test('returns the caller\'s active persisted tasks for the given chat', async () => {
        const alice = makeRequestForOwner('alice');
        const task = createDeliveryTask(alice, { taskId: 'active-list-1' });
        attachChatPersistence(task, {
            request: alice,
            persistTarget: { avatar_url: 'alice.png', file_name: 'chatA.jsonl' },
        });
        expect(task.status).toBe('running');

        const app = makeApp('alice');
        const res = await request(app)
            .get('/api/generation/active')
            .query({ avatar_url: 'alice.png', file_name: 'chatA.jsonl' });

        expect(res.status).toBe(200);
        const ids = res.body.jobs.map(j => j.id);
        expect(ids).toContain('active-list-1');
    });

    test('returns empty list when nothing matches the chat key', async () => {
        const alice = makeRequestForOwner('alice');
        const task = createDeliveryTask(alice, { taskId: 'active-empty-src' });
        attachChatPersistence(task, {
            request: alice,
            persistTarget: { avatar_url: 'alice.png', file_name: 'chatA.jsonl' },
        });

        const app = makeApp('alice');
        const res = await request(app)
            .get('/api/generation/active')
            .query({ avatar_url: 'alice.png', file_name: 'other-chat.jsonl' });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ jobs: [] });
    });
});
