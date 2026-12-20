// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';
import {
    abortDeliveryTaskForInspector,
    acknowledgeDeliveredTask,
    appendDeliveryEvent,
    attachTaskToRequest,
    cancelDeliveryTaskForRequest,
    completeDeliveryTask,
    createDeliveryTask,
    createDeliveryTaskStore,
    failDeliveryTask,
    getDeliveryTaskForRequest,
    getTaskByRequestId,
    getTaskFromRequest,
    markDeliveryTaskExternallyAcked,
    markDeliveryTaskPersisted,
    notifyTaskStatus,
    pruneDeliveryTasks,
    registerTaskHooks,
    releaseTaskPayloadBuffers,
    releaseTransientDeliveryTasks,
    setDeliveryTaskStatus,
    setTaskExternalAckRequired,
    setTaskSettlePromise,
    subscribeToTask,
} from '../../src/ws-delivery/task-store.js';
import {
    TRANSIENT_SESSION_HEADER,
    closeTransientSession,
    createTransientSession,
} from '../../src/transient-sessions.js';
import { currentScopeForResources } from '../harness/storage-scope.js';

function baseReq(overrides = {}) {
    return {
        user: { profile: { handle: 'task-store-alice' }, directories: { root: '/tmp/task-store-alice' } },
        body: {},
        headers: {},
        ...overrides,
    };
}

describe('Layer 1 delivery task store', () => {
    test('creates a pure transport task without chat or parser properties and binds to request', () => {
        const req = baseReq();
        const task = createDeliveryTask(req, { taskId: 'ts-pure-1', endpoint: 'sd/comfy' });
        expect(task).not.toBeNull();
        expect(task.id).toBe('ts-pure-1');
        expect(task.attempt).toBe(1);
        expect(task.owner).toBe('task-store-alice');
        expect(task.endpoint).toBe('sd/comfy');
        expect(task.status).toBe('running');
        expect(task.externalAckRequired).toBe(false);
        expect(task.persisted).toBe(false);
        expect(task.acked).toBe(false);
        expect(task.events).toEqual([]);
        expect(task.lastSeq).toBe(0);
        // Zero chat-domain or protocol-parser properties on DeliveryTask.
        expect('persistTarget' in task).toBe(false);
        expect('chatKey' in task).toBe(false);
        expect('text' in task).toBe(false);
        expect('parsedTurn' in task).toBe(false);
        expect('persistenceTimer' in task).toBe(false);
        expect('_sseBuffer' in task).toBe(false);

        attachTaskToRequest(req, task);
        expect(getTaskFromRequest(req)).toBe(task);
        expect(req.lukerGenerationJob).toBe(task);
    });

    test('enforces owner lookup and returns null for missing task', () => {
        const req = baseReq();
        const task = createDeliveryTask(req, { taskId: 'ts-owner-1', endpoint: 'chat-completions' });
        expect(getTaskByRequestId('ts-owner-1', 'task-store-alice')).toBe(task);
        expect(() => getTaskByRequestId('ts-owner-1', 'task-store-bob')).toThrow('forbidden');
        expect(getTaskByRequestId('ts-does-not-exist', 'task-store-alice')).toBeNull();
        expect(getDeliveryTaskForRequest(req, 'ts-owner-1')).toBe(task);
        expect(getDeliveryTaskForRequest(baseReq({ user: { profile: { handle: 'task-store-bob' }, directories: {} } }), 'ts-owner-1')).toBeNull();
    });

    test('completeDeliveryTask transitions straight to completed with zero timers', () => {
        const task = createDeliveryTask(baseReq(), { taskId: 'ts-complete-1', endpoint: 'sd/comfy' });
        const statuses = [];
        const unsub = subscribeToTask(task.id, (payload) => {
            if (payload.type === 'status') statuses.push(payload);
        });
        try {
            appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from('img-bytes') });
            completeDeliveryTask(task);
            expect(task.status).toBe('completed');
            expect(task.finishedAt).toBeGreaterThan(0);
            expect(task.events).toHaveLength(1);
            expect(statuses.at(-1)).toMatchObject({ status: 'completed', text: '', last_seq: 1 });
        } finally {
            unsub();
        }
    });

    test('acknowledgeDeliveredTask releases buffers on completed and failed tasks with matching seq and attempt', () => {
        const completedTask = createDeliveryTask(baseReq(), { taskId: 'ts-ack-ok-1', endpoint: 'sd/comfy' });
        appendDeliveryEvent(completedTask, { kind: 'head', data: { status: 200, headers: {} } });
        appendDeliveryEvent(completedTask, { kind: 'chunk', data: Buffer.alloc(64 * 1024, 65) });
        appendDeliveryEvent(completedTask, { kind: 'end', data: null });
        // Running task must reject WS ack.
        expect(acknowledgeDeliveredTask(completedTask, 3, 1)).toBe(false);
        expect(completedTask.events).toHaveLength(3);

        completeDeliveryTask(completedTask);
        // Wrong seq rejected.
        expect(acknowledgeDeliveredTask(completedTask, 2, 1)).toBe(false);
        expect(completedTask.events).toHaveLength(3);
        // Wrong attempt rejected (Review Focus #1).
        expect(acknowledgeDeliveredTask(completedTask, 3, 2)).toBe(false);
        expect(completedTask.events).toHaveLength(3);
        // Exact seq + attempt releases buffer.
        expect(acknowledgeDeliveredTask(completedTask, 3, 1)).toBe(true);
        expect(completedTask.acked).toBe(true);
        expect(completedTask.events).toHaveLength(0);
        expect(completedTask._payloadBytes).toBe(0);

        // Upstream 5xx failed task whose error body + end reached client (Review Focus #2).
        const failedTask = createDeliveryTask(baseReq(), { taskId: 'ts-ack-fail-1', endpoint: 'chat-completions' });
        appendDeliveryEvent(failedTask, { kind: 'head', data: { status: 502, headers: {} } });
        appendDeliveryEvent(failedTask, { kind: 'chunk', data: Buffer.from('bad gateway') });
        appendDeliveryEvent(failedTask, { kind: 'end', data: null });
        failDeliveryTask(failedTask, 'Upstream returned HTTP 502');
        expect(acknowledgeDeliveredTask(failedTask, 3, 1)).toBe(true);
        expect(failedTask.events).toHaveLength(0);
        expect(failedTask._payloadBytes).toBe(0);
    });

    test('acknowledgeDeliveredTask ignores tasks requiring external persistence ack or already persisted (Review Focus #3)', () => {
        const persistedCandidate = createDeliveryTask(baseReq(), { taskId: 'ts-ext-ack-1', endpoint: 'chat-completions' });
        setTaskExternalAckRequired(persistedCandidate, true);
        appendDeliveryEvent(persistedCandidate, { kind: 'chunk', data: Buffer.from('chat reply') });
        appendDeliveryEvent(persistedCandidate, { kind: 'end', data: null });
        setDeliveryTaskStatus(persistedCandidate, 'awaiting_ack');

        expect(acknowledgeDeliveredTask(persistedCandidate, 2, 1)).toBe(false);
        expect(persistedCandidate.acked).toBe(false);
        expect(persistedCandidate.events).toHaveLength(2);

        // Even after transitioning to completed & persisted, WS ack must not wipe retained replay frames.
        markDeliveryTaskPersisted(persistedCandidate);
        completeDeliveryTask(persistedCandidate);
        expect(acknowledgeDeliveredTask(persistedCandidate, 2, 1)).toBe(false);
        expect(persistedCandidate.events).toHaveLength(2);

        // Explicit external ack (chat-write path) releases buffers cleanly.
        const unpersisted = createDeliveryTask(baseReq(), { taskId: 'ts-ext-ack-2', endpoint: 'chat-completions' });
        setTaskExternalAckRequired(unpersisted, true);
        appendDeliveryEvent(unpersisted, { kind: 'chunk', data: Buffer.from('chat reply 2') });
        setDeliveryTaskStatus(unpersisted, 'awaiting_ack');
        expect(markDeliveryTaskExternallyAcked(unpersisted, Date.now())).toBe(true);
        expect(unpersisted.status).toBe('completed');
        expect(unpersisted.acked).toBe(true);
        expect(unpersisted.events).toHaveLength(0);
    });

    test('recycled taskId bumps attempt, aborts prior controller, runs composable hooks, and isolates bindAttempt subscribers', () => {
        const req = baseReq();
        const task1 = createDeliveryTask(req, { taskId: 'ts-recycle-1', endpoint: 'sd/comfy' });
        const ac1 = new AbortController();
        task1.abortController = ac1;
        setTaskExternalAckRequired(task1, true);

        const hookCalls = [];
        registerTaskHooks(task1, {
            onReset: () => hookCalls.push('reset-1'),
            getStatusSnapshot: () => ({ text: 'from-hook-1' }),
        });
        registerTaskHooks(task1, {
            onReset: () => hookCalls.push('reset-2'),
            getStatusSnapshot: () => ({ extraField: 42 }),
        });

        const boundEvents = [];
        const unboundEvents = [];
        const unsubBound = subscribeToTask(task1.id, (p) => boundEvents.push(p), { fromSeq: 1, bindAttempt: true });
        const unsubUnbound = subscribeToTask(task1.id, (p) => unboundEvents.push(p));

        try {
            appendDeliveryEvent(task1, { kind: 'chunk', data: Buffer.from('attempt-1') });
            notifyTaskStatus(task1);
            expect(unboundEvents.at(-1)).toMatchObject({ type: 'status', text: 'from-hook-1', extraField: 42 });

            const task2 = createDeliveryTask(req, { taskId: 'ts-recycle-1', endpoint: 'sd/comfy' });
            expect(task2).toBe(task1);
            expect(task2.attempt).toBe(2);
            expect(ac1.signal.aborted).toBe(true);
            expect(task2.externalAckRequired).toBe(false);
            expect(task2.events).toEqual([]);
            expect(task2.lastSeq).toBe(0);
            expect(hookCalls).toEqual(['reset-1', 'reset-2']);

            // Attempt-1 bound subscriber receives nothing from attempt 2; hooks were cleared on reset.
            const beforeBound = boundEvents.length;
            appendDeliveryEvent(task2, { kind: 'chunk', data: Buffer.from('attempt-2') });
            notifyTaskStatus(task2);
            expect(boundEvents).toHaveLength(beforeBound);
            expect(unboundEvents.at(-1)).toMatchObject({ type: 'status', text: '', last_seq: 1 });
            expect(unboundEvents.at(-1).extraField).toBeUndefined();

            // Delayed attempt-1 WS ack matching seq=1 must be rejected on attempt 2 (Review Focus #1).
            completeDeliveryTask(task2);
            expect(acknowledgeDeliveredTask(task2, 1, 1)).toBe(false);
            expect(task2.events).toHaveLength(1);
            expect(acknowledgeDeliveredTask(task2, 1, 2)).toBe(true);
            expect(task2.events).toHaveLength(0);
        } finally {
            unsubBound();
            unsubUnbound();
        }
    });

    test('abortDeliveryTaskForInspector appends code=aborted event BEFORE aborting controller', () => {
        const task = createDeliveryTask(baseReq(), { taskId: 'ts-abort-1', endpoint: 'sd/comfy' });
        const ac = new AbortController();
        task.abortController = ac;
        const order = [];
        const onTerminal = jest.fn(() => order.push('onTerminal'));
        registerTaskHooks(task, { onTerminal });
        ac.signal.addEventListener('abort', () => {
            order.push(`abort:events=${task.events.length}:${task.events.at(-1)?.data?.data?.code}`);
        });

        const ok = abortDeliveryTaskForInspector(task, 'Inspector stopped');
        expect(ok).toBe(true);
        expect(task.status).toBe('cancelled');
        expect(task.cancelledByUser).toBe(true);
        expect(order[0]).toBe('abort:events=1:aborted');
        expect(onTerminal).toHaveBeenCalledTimes(1);
        expect(abortDeliveryTaskForInspector(task, 'again')).toBe(false);
    });

    test('cancelDeliveryTaskForRequest validates id, ownership, cancels running tasks, and awaits persisting tasks without lying', async () => {
        const req = baseReq();
        expect(await cancelDeliveryTaskForRequest(req, '')).toMatchObject({ ok: false, status: 400 });
        expect(await cancelDeliveryTaskForRequest(req, 'missing-cancel')).toMatchObject({ ok: false, status: 404 });

        const task = createDeliveryTask(req, { taskId: 'ts-cancel-1', endpoint: 'chat-completions' });
        const ac = new AbortController();
        task.abortController = ac;
        const res = await cancelDeliveryTaskForRequest(req, 'ts-cancel-1', 'User stopped');
        expect(res).toMatchObject({ ok: true, status: 200, cancelled: true });
        expect(task.status).toBe('cancelled');
        expect(ac.signal.aborted).toBe(true);

        const second = await cancelDeliveryTaskForRequest(req, 'ts-cancel-1');
        expect(second).toMatchObject({ ok: true, status: 200, cancelled: false });

        // Persisting mutex fence: external failDeliveryTask cannot clobber persisting,
        // and cancelDeliveryTaskForRequest waits for settlement and reports accurate truth.
        const persistingTask = createDeliveryTask(req, { taskId: 'ts-cancel-persisting-1', endpoint: 'chat-completions' });
        setDeliveryTaskStatus(persistingTask, 'persisting');
        let releasePersist;
        setTaskSettlePromise(persistingTask, new Promise((resolve) => { releasePersist = resolve; }));

        failDeliveryTask(persistingTask, 'should be blocked during persisting');
        expect(persistingTask.status).toBe('persisting');

        const cancelPromise = cancelDeliveryTaskForRequest(req, 'ts-cancel-persisting-1', 'User stopped mid-persist');
        await new Promise(r => setTimeout(r, 25));
        expect(persistingTask.status).toBe('persisting');

        markDeliveryTaskPersisted(persistingTask);
        completeDeliveryTask(persistingTask);
        releasePersist();

        const cancelOutcome = await cancelPromise;
        expect(cancelOutcome).toMatchObject({
            ok: true,
            status: 200,
            cancelled: false,
            persisted: true,
        });
        expect(persistingTask.status).toBe('completed');
        expect(persistingTask.persisted).toBe(true);
    });

    test('byte budget evicts oldest terminal tasks (including transient) while protecting active tasks and running onEvict hooks', async () => {
        const store = createDeliveryTaskStore({ byteBudgetBytes: 96 * 1024 });
        const dir = (await currentScopeForResources().directory('ts-budget')).path;
        const session = await createTransientSession({
            userHandle: 'task-store-alice',
            directories: { root: dir, userImages: dir },
            owner: { id: 'owner-1' },
        });
        const evictedIds = [];
        try {
            const transientTask = store.createDeliveryTask(baseReq({
                headers: { [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id },
            }), { taskId: 'ts-budget-transient', endpoint: 'chat-completions' });
            registerTaskHooks(transientTask, { onEvict: (t) => evictedIds.push(t.id) });
            store.appendDeliveryEvent(transientTask, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 65) });
            store.completeDeliveryTask(transientTask);

            const activeTask = store.createDeliveryTask(baseReq(), { taskId: 'ts-budget-active', endpoint: 'sd/comfy' });
            store.appendDeliveryEvent(activeTask, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 66) });

            const triggerTask = store.createDeliveryTask(baseReq(), { taskId: 'ts-budget-trigger', endpoint: 'sd/comfy' });
            store.appendDeliveryEvent(triggerTask, { kind: 'chunk', data: Buffer.alloc(16 * 1024, 67) });

            expect(evictedIds).toContain('ts-budget-transient');
            expect(store.getTaskByRequestId('ts-budget-transient', 'task-store-alice', session.id)).toBeNull();
            expect(store.getTaskByRequestId('ts-budget-active', 'task-store-alice')).toBe(activeTask);
            expect(store.getTaskByRequestId('ts-budget-trigger', 'task-store-alice')).toBe(triggerTask);

            store.releaseTaskPayloadBuffers(activeTask);
            store.releaseTaskPayloadBuffers(triggerTask);
        } finally {
            await closeTransientSession(session);
        }
    });

    test('releaseTransientDeliveryTasks fires onEvict only for that transient session and enforces scope conflict 409', async () => {
        const dir = (await currentScopeForResources().directory('ts-transient')).path;
        const session = await createTransientSession({
            userHandle: 'task-store-alice',
            directories: { root: dir, userImages: dir },
            owner: { id: 'owner-2' },
        });
        const evicted = [];
        try {
            const ordinary = createDeliveryTask(baseReq(), { taskId: 'ts-ord-1', endpoint: 'chat-completions' });
            const privateTask = createDeliveryTask(baseReq({
                headers: { [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id },
            }), { taskId: 'ts-priv-1', endpoint: 'chat-completions' });
            registerTaskHooks(privateTask, { onEvict: (t) => evicted.push(t.id) });

            // Reusing private task id in ordinary scope must throw 409 TRANSIENT_JOB_SCOPE_CONFLICT.
            expect(() => createDeliveryTask(baseReq(), { taskId: 'ts-priv-1', endpoint: 'chat-completions' }))
                .toThrow(/different request scope/);

            releaseTransientDeliveryTasks(session);
            expect(evicted).toEqual(['ts-priv-1']);
            expect(getTaskByRequestId('ts-priv-1', 'task-store-alice', session.id)).toBeNull();
            expect(getTaskByRequestId('ts-ord-1', 'task-store-alice')).toBe(ordinary);
        } finally {
            await closeTransientSession(session);
        }
    });

    test('throwing subscriber does not break sibling subscribers and invalid subscribe args return no-op disposers', () => {
        const task = createDeliveryTask(baseReq(), { taskId: 'ts-sub-err-1' });
        const survivor = [];
        const unsubBad = subscribeToTask(task.id, () => { throw new Error('bad subscriber'); });
        const unsubGood = subscribeToTask(task.id, (p) => survivor.push(p));
        try {
            expect(() => appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from('ok') })).not.toThrow();
            expect(survivor).toHaveLength(1);
            expect(survivor[0].entry.seq).toBe(1);
        } finally {
            unsubBad();
            unsubGood();
        }
        expect(() => subscribeToTask('', () => {})()).not.toThrow();
        expect(() => subscribeToTask('any', null)()).not.toThrow();
    });

    test('pruneDeliveryTasks never evicts non-terminal tasks across TTL or >128 task creations while reaping expired terminal tasks', () => {
        const req = baseReq();
        const expiredTs = Date.now() - (3 * 60 * 60 * 1000);

        const runningTask = createDeliveryTask(req, { taskId: 'ts-prune-running' });
        runningTask.createdAt = expiredTs;
        runningTask.updatedAt = expiredTs;
        const liveFrames = [];
        const unsubRunning = subscribeToTask(runningTask.id, (p) => liveFrames.push(p));

        const awaitingAckTask = createDeliveryTask(req, { taskId: 'ts-prune-awaiting-ack' });
        setTaskExternalAckRequired(awaitingAckTask, true);
        setDeliveryTaskStatus(awaitingAckTask, 'awaiting_ack');
        awaitingAckTask.createdAt = expiredTs;
        awaitingAckTask.updatedAt = expiredTs;

        const persistingTask = createDeliveryTask(req, { taskId: 'ts-prune-persisting' });
        setDeliveryTaskStatus(persistingTask, 'persisting');
        persistingTask.createdAt = expiredTs;
        persistingTask.updatedAt = expiredTs;

        const expiredTerminalTask = createDeliveryTask(req, { taskId: 'ts-prune-expired-terminal' });
        completeDeliveryTask(expiredTerminalTask);
        expiredTerminalTask.createdAt = expiredTs;
        expiredTerminalTask.updatedAt = expiredTs;

        const batchTasks = [];
        for (let i = 0; i < 160; i++) {
            const batchTask = createDeliveryTask(req, { taskId: `ts-prune-batch-${i}` });
            completeDeliveryTask(batchTask);
            batchTasks.push(batchTask);
        }

        try {
            pruneDeliveryTasks();

            expect(getTaskByRequestId('ts-prune-running', 'task-store-alice')).toBe(runningTask);
            expect(getTaskByRequestId('ts-prune-awaiting-ack', 'task-store-alice')).toBe(awaitingAckTask);
            expect(getTaskByRequestId('ts-prune-persisting', 'task-store-alice')).toBe(persistingTask);
            expect(getTaskByRequestId('ts-prune-expired-terminal', 'task-store-alice')).toBeNull();
            expect(getTaskByRequestId('ts-prune-batch-0', 'task-store-alice')).toBe(batchTasks[0]);
            expect(getTaskByRequestId('ts-prune-batch-159', 'task-store-alice')).toBe(batchTasks[159]);

            // Subscriber on the long-running task must remain attached and receive subsequent chunks.
            appendDeliveryEvent(runningTask, { kind: 'chunk', data: 'ok' });
            expect(liveFrames).toHaveLength(1);
            expect(runningTask.updatedAt).toBeGreaterThan(expiredTs);
        } finally {
            unsubRunning();
            completeDeliveryTask(runningTask);
            markDeliveryTaskExternallyAcked(awaitingAckTask);
            completeDeliveryTask(persistingTask);
        }
    });

    test('retains full streaming replay buffer past 8000 chunks without head truncation and releases cancelled task buffers on ws ack', () => {
        const req = baseReq();
        const streamTask = createDeliveryTask(req, { taskId: 'ts-long-stream-replay' });
        try {
            for (let i = 1; i <= 8500; i++) {
                appendDeliveryEvent(streamTask, { kind: 'chunk', data: 'x' });
            }
            expect(streamTask.events).toHaveLength(8500);
            expect(streamTask.events[0].seq).toBe(1);
            expect(streamTask.events.at(-1).seq).toBe(8500);

            const replayedSeqs = [];
            const unsub = subscribeToTask(streamTask.id, (payload) => {
                if (payload.type === 'event') replayedSeqs.push(payload.entry.seq);
            }, { fromSeq: 1, bindAttempt: true });
            unsub();
            expect(replayedSeqs).toHaveLength(8500);
            expect(replayedSeqs[0]).toBe(1);
            expect(replayedSeqs.at(-1)).toBe(8500);
        } finally {
            completeDeliveryTask(streamTask);
            releaseTaskPayloadBuffers(streamTask);
        }

        const cancelledTask = createDeliveryTask(req, { taskId: 'ts-ack-cancelled-1' });
        appendDeliveryEvent(cancelledTask, { kind: 'chunk', data: Buffer.alloc(16 * 1024, 65) });
        abortDeliveryTaskForInspector(cancelledTask, 'Stopped');
        expect(cancelledTask.status).toBe('cancelled');
        expect(cancelledTask.events).toHaveLength(2);
        expect(acknowledgeDeliveredTask(cancelledTask, 2, 1)).toBe(true);
        expect(cancelledTask.events).toHaveLength(0);
        expect(cancelledTask._payloadBytes).toBe(0);
    });
});
