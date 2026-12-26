// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from '@jest/globals';
import {
    acknowledgeDeliveredTask,
    appendDeliveryEvent,
    completeDeliveryTask,
    createDeliveryTask,
    createDeliveryTaskStore,
    releaseTaskPayloadBuffers,
    subscribeToTask,
} from '../src/ws-delivery/task-store.js';
import {
    createTextStreamState,
    feedTextStreamChunk,
} from '../src/luker-dispatch/text-stream-parser.js';
import {
    acknowledgePersistedTasksById,
    attachChatPersistence,
    completePersistedTask,
    getChatPersistenceState,
    persistTaskIfUnacked,
} from '../src/luker-dispatch/chat-persistence.js';
import {
    TRANSIENT_SESSION_HEADER,
    closeTransientSession,
    createTransientSession,
} from '../src/transient-sessions.js';
import { currentScopeForResources } from './harness/storage-scope.js';

function baseReq(overrides = {}) {
    return {
        user: { profile: { handle: 'mem-alice' }, directories: { root: '/tmp/mem-alice' } },
        body: { model: 'test-model' },
        headers: {},
        ...overrides,
    };
}

describe('delivery task memory bounds and buffer release', () => {
    test('text-stream-parser clears sseBuffer on complete non-text JSON payloads', () => {
        const payload = JSON.stringify({ image: 'A'.repeat(256 * 1024) });
        const state = createTextStreamState({ api: '', isStream: false });
        feedTextStreamChunk(state, Buffer.from(payload, 'utf8'));
        expect(state.sseBuffer).toBe('');
        expect(state.text).toBe('');
    });

    test('acknowledgePersistedTasksById releases chunk buffers and parsedTurn while keeping completed metadata', async () => {
        const req = baseReq();
        const taskId = `ack-release-${randomUUID()}`;
        const task = createDeliveryTask(req, { taskId, endpoint: 'chat-completions' });
        attachChatPersistence(task, {
            request: req,
            persistTarget: { kind: 'group', id: 'mem-group-1' },
        });
        appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.alloc(128 * 1024, 65) });
        const statusUpdates = [];
        const unsub = subscribeToTask(taskId, (payload) => {
            if (payload?.type === 'status') statusUpdates.push(payload.status);
        });

        await completePersistedTask(task, {
            text: 'hello',
            parsedTurn: { text: 'hello' },
            toolCallPreview: 'stale preview',
        });
        const replayedBeforeAck = [];
        subscribeToTask(taskId, (payload) => {
            if (payload?.type === 'event') replayedBeforeAck.push(payload.entry);
        }, { fromSeq: 1 })();
        expect(replayedBeforeAck).toHaveLength(1);

        const acked = acknowledgePersistedTasksById(req, [taskId]);
        unsub();
        expect(acked).toEqual([taskId]);
        expect(task.status).toBe('completed');
        expect(task.acked).toBe(true);
        expect(task.events).toEqual([]);
        expect(getChatPersistenceState(task).parsedTurn).toBeNull();
        expect(statusUpdates).toContain('completed');
        const replayedAfterAck = [];
        subscribeToTask(taskId, (payload) => {
            if (payload?.type === 'event') replayedAfterAck.push(payload.entry);
        }, { fromSeq: 1 })();
        expect(replayedAfterAck).toEqual([]);
    });

    test('non-persisted image and LLM tasks retain bounded WS replay events until WS ack or byte-budget eviction', () => {
        const req = baseReq();
        const taskId = `sd-complete-${randomUUID()}`;
        const task = createDeliveryTask(req, { taskId, endpoint: 'sd/google' });
        appendDeliveryEvent(task, { kind: 'head', data: { status: 200, headers: {} } });
        appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.alloc(64 * 1024, 66) });
        appendDeliveryEvent(task, { kind: 'end', data: null });
        completeDeliveryTask(task);

        expect(task.status).toBe('completed');
        expect(task.events).toHaveLength(3);
        const replayedBeforeAck = [];
        subscribeToTask(taskId, (payload) => {
            if (payload?.type === 'event') replayedBeforeAck.push(payload.entry);
        }, { fromSeq: 1 })();
        expect(replayedBeforeAck).toHaveLength(3);

        expect(acknowledgeDeliveredTask(task, 3, 1)).toBe(true);
        expect(task.events).toEqual([]);
        const replayedAfterAck = [];
        subscribeToTask(taskId, (payload) => {
            if (payload?.type === 'event') replayedAfterAck.push(payload.entry);
        }, { fromSeq: 1 })();
        expect(replayedAfterAck).toEqual([]);
    });

    test('persistTaskIfUnacked retains bounded WS replay events for tool-only persisted tasks while releasing parsedTurn', async () => {
        const store = createDeliveryTaskStore({ byteBudgetBytes: 64 * 1024 });
        const req = baseReq();
        const taskId = `chat-tool-retain-${randomUUID()}`;
        const task = store.createDeliveryTask(req, { taskId, endpoint: 'chat-completions' });
        attachChatPersistence(task, {
            request: req,
            persistTarget: { kind: 'group', id: 'mem-group-2' },
        });
        store.appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 67) });
        await completePersistedTask(task, {
            text: '',
            parsedTurn: { text: '', images: ['data:image/png;base64,' + 'A'.repeat(1024)] },
        });

        const persisted = await persistTaskIfUnacked(task);
        expect(persisted).toBe(false);
        expect(task.status).toBe('completed');
        expect(getChatPersistenceState(task).parsedTurn).toBeNull();
        expect(task.events).toHaveLength(1);

        // Once store byte budget is exceeded by newer tasks, this completed task is evicted cleanly.
        const activeId = `active-push-${randomUUID()}`;
        const activeTask = store.createDeliveryTask(req, { taskId: activeId, endpoint: 'chat-completions' });
        store.appendDeliveryEvent(activeTask, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 68) });
        expect(store.getDeliveryTaskForRequest(req, taskId)).toBeNull();
        expect(store.getDeliveryTaskForRequest(req, activeId)?.id).toBe(activeId);

        store.completeDeliveryTask(activeTask);
        store.acknowledgeDeliveredTask(activeTask, activeTask.lastSeq, activeTask.attempt);
    });

    test('byte budget evicts oldest terminal tasks including completed transient-session tasks while protecting active tasks', async () => {
        const store = createDeliveryTaskStore({ byteBudgetBytes: 64 * 1024 });
        const tempRoot = (await currentScopeForResources().directory('luker-gen-budget')).path;
        const directories = { userImages: path.join(tempRoot, 'images') };
        await fs.mkdir(directories.userImages, { recursive: true });
        let session;
        try {
            session = await createTransientSession({ userHandle: 'mem-alice', directories, owner: {} });

            const transientReq = baseReq({
                headers: { [TRANSIENT_SESSION_HEADER.toLowerCase()]: session.id },
            });
            const oldTransientId = `transient-old-${randomUUID()}`;
            const oldTransient = store.createDeliveryTask(transientReq, { taskId: oldTransientId, endpoint: 'sd/google' });
            store.appendDeliveryEvent(oldTransient, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 67) });
            store.completeDeliveryTask(oldTransient);
            expect(oldTransient.status).toBe('completed');

            const activeReq = baseReq();
            const activeId = `active-keep-${randomUUID()}`;
            const activeTask = store.createDeliveryTask(activeReq, { taskId: activeId });
            store.appendDeliveryEvent(activeTask, { kind: 'chunk', data: Buffer.alloc(48 * 1024, 68) });
            expect(activeTask.status).toBe('running');

            // Triggering prune via another task pushes total bytes over 64 KB.
            const newestId = `newest-${randomUUID()}`;
            const newest = store.createDeliveryTask(activeReq, { taskId: newestId });
            store.appendDeliveryEvent(newest, { kind: 'chunk', data: Buffer.alloc(8 * 1024, 69) });

            expect(store.getDeliveryTaskForRequest(transientReq, oldTransientId)).toBeNull();
            expect(store.getDeliveryTaskForRequest(activeReq, activeId)?.id).toBe(activeId);

            store.completeDeliveryTask(activeTask);
            store.acknowledgeDeliveredTask(activeTask, activeTask.lastSeq, activeTask.attempt);
            store.completeDeliveryTask(newest);
            store.acknowledgeDeliveredTask(newest, newest.lastSeq, newest.attempt);
        } finally {
            if (session) {
                store.releaseTransientDeliveryTasks(session);
                await closeTransientSession(session).catch(() => {});
            }
        }
    });
});

describe('delivery event retention', () => {
    test.each([false, true])('private=%s retains full in-flight event stream without head truncation', isPrivate => {
        const task = {
            id: 'event-retention',
            events: [],
            lastSeq: 0,
            _payloadBytes: 0,
            ...(isPrivate ? { transientSessionId: 'owned-attempt' } : {}),
        };
        try {
            for (let sequence = 1; sequence <= 8001; sequence++) {
                appendDeliveryEvent(task, { kind: 'chunk', data: `event-${sequence}` });
            }
            expect(task.lastSeq).toBe(8001);
            expect(task.events).toHaveLength(8001);
            expect(task.events[0]).toMatchObject({ seq: 1 });
            expect(task.events.at(-1)).toMatchObject({ seq: 8001, data: { kind: 'chunk', data: 'event-8001' } });
        } finally {
            releaseTaskPayloadBuffers(task);
        }
    });
});
