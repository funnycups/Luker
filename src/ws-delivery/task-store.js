// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { redactText } from '../util/redact.js';
import { computeServerMemoryBudgets } from '../util/memory-budget.js';
import { dispatchLog as console, withDispatchLogging } from '../luker-dispatch/logging.js';
import {
    getRequestTransientSession,
    getTransientSessionForUser,
    TRANSIENT_SESSION_HEADER,
    TransientSessionError,
} from '../transient-sessions.js';

const taskHooks = new WeakMap();
const taskSettlePromises = new WeakMap();
const taskStoreByTask = new WeakMap();

// Terminal task retention bounds: expire idle completed/failed/cancelled task
// records after TTL, and bound total retained terminal replay payload bytes to
// protect Node.js V8 old-space heap memory from OOM caused by unconsumed
// terminal response buffers accumulating on long-running servers or mobile runtimes.
// Non-terminal tasks (running, awaiting_ack, persisting) are never evicted.
const DELIVERY_TASK_TTL_MS = 2 * 60 * 60 * 1000;
// Retain unconsumed pre-abort tombstones briefly so an orphaned /abort whose
// /generate never reaches the server cannot accumulate in V8 heap memory.
const PRE_ABORT_TOMBSTONE_TTL_MS = 60_000;

/**
 * Derive the default byte budget for retained terminal delivery replay buffers
 * from the process's effective memory ceiling.
 * @param {Parameters<typeof computeServerMemoryBudgets>[0]} [options]
 * @returns {number}
 */
export function resolveDefaultDeliveryTaskByteBudget(options) {
    return computeServerMemoryBudgets(options).deliveryTaskBytes;
}

export const TERMINAL_DELIVERY_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function preAbortTombstoneKey(requestId, owner, transientSessionId = '') {
    return `${String(owner || '')}\u0000${String(transientSessionId || '')}\u0000${String(requestId || '')}`;
}

function estimateEventBytes(rawData) {
    if (typeof rawData === 'string') {
        return rawData.length * 2;
    }
    if (rawData && typeof rawData === 'object') {
        const inner = rawData.data;
        if (Buffer.isBuffer(inner) || ArrayBuffer.isView(inner)) {
            return inner.byteLength + 64;
        }
        if (typeof inner === 'string') {
            return inner.length * 2 + 64;
        }
        return 128;
    }
    return 64;
}

function getOrCreateHookLists(task) {
    let lists = taskHooks.get(task);
    if (!lists) {
        lists = {
            onReset: [],
            onTerminal: [],
            onEvict: [],
            getStatusSnapshot: [],
            onDeferPersist: [],
            onReleaseDeferPersist: [],
        };
        taskHooks.set(task, lists);
    }
    return lists;
}

function invokeTaskHooks(task, hookName, ...args) {
    const lists = taskHooks.get(task);
    if (!lists) return [];
    const handlers = lists[hookName];
    if (!Array.isArray(handlers) || handlers.length === 0) return [];
    const results = [];
    for (const handler of [...handlers]) {
        try {
            results.push(handler(task, ...args));
        } catch (error) {
            console.warn(`[DeliveryTaskStore] ${hookName} hook threw`, error);
        }
    }
    return results;
}

export function registerTaskHooks(task, hooks = {}) {
    if (!task || typeof task !== 'object' || !hooks || typeof hooks !== 'object') {
        return;
    }
    const lists = getOrCreateHookLists(task);
    if (typeof hooks.onReset === 'function') lists.onReset.push(hooks.onReset);
    if (typeof hooks.onTerminal === 'function') lists.onTerminal.push(hooks.onTerminal);
    if (typeof hooks.onEvict === 'function') lists.onEvict.push(hooks.onEvict);
    if (typeof hooks.getStatusSnapshot === 'function') lists.getStatusSnapshot.push(hooks.getStatusSnapshot);
    if (typeof hooks.onDeferPersist === 'function') lists.onDeferPersist.push(hooks.onDeferPersist);
    if (typeof hooks.onReleaseDeferPersist === 'function') lists.onReleaseDeferPersist.push(hooks.onReleaseDeferPersist);
}

export function setTaskSettlePromise(task, promise) {
    if (!task || typeof task !== 'object') {
        return;
    }
    if (!promise || typeof promise.then !== 'function') {
        taskSettlePromises.delete(task);
        return;
    }
    const tracked = Promise.resolve(promise).catch(() => {});
    taskSettlePromises.set(task, tracked);
    void tracked.finally(() => {
        if (taskSettlePromises.get(task) === tracked) {
            taskSettlePromises.delete(task);
        }
    });
}

export function getTaskSettlePromise(task) {
    if (!task || typeof task !== 'object') {
        return null;
    }
    return taskSettlePromises.get(task) || null;
}

export async function waitForTaskSettle(task) {
    const pending = getTaskSettlePromise(task);
    if (pending) {
        await pending;
    }
}

export function deferTaskPersistence(task, ownerToken) {
    if (!task || typeof task !== 'object' || !ownerToken) {
        return false;
    }
    const results = invokeTaskHooks(task, 'onDeferPersist', ownerToken);
    return results.some(Boolean);
}

export function releaseTaskPersistenceDeferral(task, ownerToken) {
    if (!task || typeof task !== 'object' || !ownerToken) {
        return false;
    }
    const results = invokeTaskHooks(task, 'onReleaseDeferPersist', ownerToken);
    return results.some(Boolean);
}

export function attachTaskToRequest(request, task) {
    if (!request || typeof request !== 'object') {
        return;
    }
    request.lukerGenerationJob = task || null;
}

export function getTaskFromRequest(request) {
    return request?.lukerGenerationJob || null;
}

export function setTaskExternalAckRequired(task, required) {
    if (!task || typeof task !== 'object') {
        return;
    }
    task.externalAckRequired = Boolean(required);
}

export function setDeliveryTaskStatus(task, status) {
    if (!task || typeof task !== 'object') {
        return;
    }
    const nextStatus = String(status || '');
    task.status = nextStatus;
    task.updatedAt = Date.now();
    if (TERMINAL_DELIVERY_STATUSES.has(nextStatus)) {
        task.finishedAt = task.finishedAt || task.updatedAt;
        task.abortController = null;
        invokeTaskHooks(task, 'onTerminal');
    } else {
        task.finishedAt = null;
    }
}

export function markDeliveryTaskPersisted(task) {
    if (!task || typeof task !== 'object') {
        return;
    }
    task.persisted = true;
    task.updatedAt = Date.now();
}

export function createDeliveryTaskStore({
    byteBudgetBytes = undefined,
    ttlMs = DELIVERY_TASK_TTL_MS,
} = {}) {
    const resolvedByteBudget = Number.isFinite(byteBudgetBytes) && byteBudgetBytes > 0
        ? Math.max(1, Math.floor(byteBudgetBytes))
        : resolveDefaultDeliveryTaskByteBudget();
    const resolvedTtlMs = Number.isFinite(ttlMs) && ttlMs > 0
        ? Math.max(1, Math.floor(ttlMs))
        : DELIVERY_TASK_TTL_MS;

    const deliveryTasks = new Map();
    const taskSubscribers = new Map();
    const preAbortTombstones = new Map();
    let totalDeliveryTaskBytes = 0;

    function adjustTaskPayloadBytes(task, delta) {
        if (!task || !Number.isFinite(delta) || delta === 0) {
            return;
        }
        const prev = Number(task._payloadBytes || 0);
        const next = Math.max(0, prev + delta);
        task._payloadBytes = next;
        totalDeliveryTaskBytes = Math.max(0, totalDeliveryTaskBytes + (next - prev));
    }

    function storeReleaseTaskPayloadBuffers(task) {
        if (!task || typeof task !== 'object') {
            return;
        }
        const prev = Number(task._payloadBytes || 0);
        if (prev > 0) {
            task._payloadBytes = 0;
            totalDeliveryTaskBytes = Math.max(0, totalDeliveryTaskBytes - prev);
        }
        if (Array.isArray(task.events)) {
            task.events.length = 0;
        }
    }

    function deleteDeliveryTask(id, task) {
        if (task) {
            invokeTaskHooks(task, 'onEvict');
            taskHooks.delete(task);
            taskSettlePromises.delete(task);
            storeReleaseTaskPayloadBuffers(task);
        }
        taskSubscribers.delete(id);
        deliveryTasks.delete(id);
    }

    function evictTerminalTasksForByteBudget() {
        if (totalDeliveryTaskBytes <= resolvedByteBudget) {
            return;
        }
        for (const [key, task] of deliveryTasks.entries()) {
            if (totalDeliveryTaskBytes <= resolvedByteBudget) {
                break;
            }
            if (!TERMINAL_DELIVERY_STATUSES.has(String(task?.status || ''))) {
                continue;
            }
            deleteDeliveryTask(key, task);
        }
    }

    function storeRecordPreAbortTombstone(requestId, expectedOwner, transientSessionId = undefined, reason = 'aborted by client') {
        const id = String(requestId || '').trim();
        const owner = String(expectedOwner || '');
        if (!id || !owner) {
            return false;
        }
        const session = getTransientSessionForUser(transientSessionId, owner);
        const key = preAbortTombstoneKey(id, owner, session?.id || '');
        const previous = preAbortTombstones.get(key);
        if (previous?.timer) {
            clearTimeout(previous.timer);
        }
        const timer = setTimeout(() => {
            const current = preAbortTombstones.get(key);
            if (current && current.timer === timer) {
                preAbortTombstones.delete(key);
            }
        }, PRE_ABORT_TOMBSTONE_TTL_MS);
        timer.unref?.();
        preAbortTombstones.set(key, {
            reason: String(reason || 'aborted by client'),
            createdAt: Date.now(),
            timer,
        });
        return true;
    }

    function consumePreAbortTombstone(requestId, owner, transientSessionId = '') {
        const key = preAbortTombstoneKey(requestId, owner, transientSessionId);
        const entry = preAbortTombstones.get(key);
        if (!entry) {
            return null;
        }
        if (entry.timer) {
            clearTimeout(entry.timer);
        }
        preAbortTombstones.delete(key);
        return entry;
    }

    function storePruneDeliveryTasks() {
        const now = Date.now();
        for (const [key, task] of deliveryTasks.entries()) {
            if (task.transientSessionId) continue;
            if (!TERMINAL_DELIVERY_STATUSES.has(String(task?.status || ''))) continue;
            const updatedAt = Number(task?.updatedAt || task?.createdAt || 0);
            if (!updatedAt || (now - updatedAt) > resolvedTtlMs) {
                deleteDeliveryTask(key, task);
            }
        }

        evictTerminalTasksForByteBudget();
    }

    function storeGetTaskByRequestId(requestId, expectedOwner, transientSessionId) {
        const id = String(requestId || '');
        if (!id) return null;
        const task = deliveryTasks.get(id);
        if (!task) return null;
        if (String(expectedOwner || '') !== String(task.owner || '')) {
            throw new Error('forbidden');
        }
        const session = getTransientSessionForUser(transientSessionId, expectedOwner);
        if (task.transientSessionId !== session?.id) {
            throw new Error('forbidden');
        }
        return task;
    }

    function storeGetDeliveryTaskForRequest(request, taskId) {
        storePruneDeliveryTasks();
        const task = deliveryTasks.get(String(taskId || ''));
        if (!task || task.owner !== request?.user?.profile?.handle) {
            return null;
        }
        const sessionId = request.headers?.[TRANSIENT_SESSION_HEADER.toLowerCase()];
        const session = getTransientSessionForUser(sessionId, request.user.profile.handle);
        if (task.transientSessionId !== session?.id) {
            return null;
        }
        return task;
    }

    function notifyTaskSubscribers(task, payload) {
        if (!task) return;
        const set = taskSubscribers.get(String(task.id));
        if (!set || set.size === 0) return;
        for (const cb of Array.from(set)) {
            try {
                cb(payload, task);
            } catch (error) {
                console.warn('[DeliveryTaskStore] subscriber threw', error);
            }
        }
    }

    function storeNotifyTaskStatus(task) {
        if (!task) return;
        const payload = {
            type: 'status',
            status: task.status,
            attempt: Number(task.attempt || 1),
            text: '',
            last_seq: task.lastSeq,
            error: task.error || '',
            finished_at: task.finishedAt || null,
        };
        const lists = taskHooks.get(task);
        if (lists && lists.getStatusSnapshot.length > 0) {
            for (const fn of [...lists.getStatusSnapshot]) {
                try {
                    const extra = fn(task);
                    if (extra && typeof extra === 'object') {
                        Object.assign(payload, extra);
                    }
                } catch (error) {
                    console.warn('[DeliveryTaskStore] getStatusSnapshot hook threw', error);
                }
            }
        }
        notifyTaskSubscribers(task, payload);
    }

    const store = {
        get byteBudgetBytes() {
            return resolvedByteBudget;
        },
        recordPreAbortTombstone: storeRecordPreAbortTombstone,
        pruneDeliveryTasks: storePruneDeliveryTasks,
        getTaskByRequestId: storeGetTaskByRequestId,
        getDeliveryTaskForRequest: storeGetDeliveryTaskForRequest,
        notifyTaskStatus: storeNotifyTaskStatus,
        releaseTaskPayloadBuffers: storeReleaseTaskPayloadBuffers,

        createDeliveryTask(request, options) {
            if (!options || typeof options !== 'object') {
                return null;
            }

            const rawId = options.taskId ?? options.job_id;
            const taskId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : '';
            if (!taskId) {
                return null;
            }

            const now = Date.now();
            const owner = String(request?.user?.profile?.handle || '');
            const session = getRequestTransientSession(request);
            const existing = deliveryTasks.get(taskId);
            if (existing && (existing.owner !== owner || existing.transientSessionId !== session?.id)) {
                throw new TransientSessionError(409, 'TRANSIENT_JOB_SCOPE_CONFLICT', 'The generation job belongs to a different request scope.');
            }

            const task = existing || {
                id: taskId,
                attempt: 1,
                owner,
                endpoint: String(options.endpoint || ''),
                createdAt: now,
                updatedAt: now,
                finishedAt: null,
                status: 'running',
                error: '',
                cancelledByUser: false,
                abortController: null,
                events: [],
                lastSeq: 0,
                _payloadBytes: 0,
                externalAckRequired: false,
                persisted: false,
                acked: false,
                ackedAt: null,
                ...(session ? { transientSessionId: session.id } : {}),
            };
            taskStoreByTask.set(task, store);

            // A recycled taskId (client retry re-POSTing the same requestId) must
            // start from a clean stream state and isolate superseded attempt-bound WS
            // subscribers while keeping unbound recovery subscribers attached.
            if (existing) {
                try { existing.abortController?.abort('superseded by retry'); } catch { /* ignore */ }
                task.attempt = Number(task.attempt || 1) + 1;
                invokeTaskHooks(task, 'onReset');
                taskHooks.delete(task);
                taskSettlePromises.delete(task);
                storeReleaseTaskPayloadBuffers(task);
                task.events = [];
                task.lastSeq = 0;
            }

            task.endpoint = String(options.endpoint || task.endpoint || '');
            task.status = 'running';
            task.updatedAt = now;
            task.finishedAt = null;
            task.error = '';
            task.cancelledByUser = false;
            task.abortController = null;
            task.externalAckRequired = false;
            task.persisted = false;
            task.acked = false;
            task.ackedAt = null;
            if (!Array.isArray(task.events)) {
                task.events = [];
            }

            const preAbort = consumePreAbortTombstone(taskId, owner, session?.id || '');
            if (preAbort) {
                task.status = 'cancelled';
                task.cancelledByUser = true;
                task.error = preAbort.reason;
                task.finishedAt = now;
                task.persisted = false;
            }

            deliveryTasks.set(taskId, task);
            if (existing) {
                storeNotifyTaskStatus(task);
            }
            storePruneDeliveryTasks();
            return task;
        },

        appendDeliveryEvent(task, event) {
            if (!task) {
                return;
            }

            const now = Date.now();
            const nextSeq = Number(task.lastSeq || 0) + 1;
            task.lastSeq = nextSeq;
            const entry = { seq: nextSeq, attempt: Number(task.attempt || 1), data: event, ts: now };
            task.events.push(entry);
            adjustTaskPayloadBytes(task, estimateEventBytes(event));

            if (totalDeliveryTaskBytes > resolvedByteBudget) {
                evictTerminalTasksForByteBudget();
            }
            task.updatedAt = now;
            notifyTaskSubscribers(task, { type: 'event', entry });
        },

        subscribeToTask(taskId, callback, options = {}) {
            const id = String(taskId || '');
            if (!id || typeof callback !== 'function') {
                return () => {};
            }
            const fromSeq = Number(options.fromSeq || 0);
            const bindAttempt = Boolean(options.bindAttempt);
            const initialTask = deliveryTasks.get(id);
            const boundAttempt = bindAttempt ? Number(initialTask?.attempt || 1) : null;

            if (fromSeq > 0 && initialTask && Array.isArray(initialTask.events)) {
                for (const entry of initialTask.events) {
                    if (boundAttempt !== null && entry.attempt !== undefined && Number(entry.attempt) !== boundAttempt) {
                        continue;
                    }
                    if (entry.seq >= fromSeq) {
                        try {
                            callback({ type: 'event', entry });
                        } catch (error) {
                            console.warn('[DeliveryTaskStore] subscriber threw during replay', error);
                        }
                    }
                }
            }

            const subscriber = boundAttempt !== null
                ? (payload, task) => {
                    if (task && Number(task.attempt || 1) !== boundAttempt) {
                        return;
                    }
                    callback(payload);
                }
                : callback;

            let set = taskSubscribers.get(id);
            if (!set) {
                set = new Set();
                taskSubscribers.set(id, set);
            }
            set.add(subscriber);
            return () => {
                const current = taskSubscribers.get(id);
                if (current) {
                    current.delete(subscriber);
                    if (current.size === 0) taskSubscribers.delete(id);
                }
            };
        },

        completeDeliveryTask(task) {
            if (!task) {
                return false;
            }
            if (task.status === 'cancelled' || task.status === 'failed') {
                task.abortController = null;
                invokeTaskHooks(task, 'onTerminal');
                return false;
            }
            if (task.status === 'completed') {
                task.abortController = null;
                return true;
            }
            if (task.abortController?.signal?.aborted) {
                const reason = task.abortController.signal.reason;
                store.cancelDeliveryTask(task, reason instanceof Error ? reason.message : String(reason || 'Cancelled by user'));
                return false;
            }

            const now = Date.now();
            task.status = 'completed';
            task.error = '';
            task.updatedAt = now;
            task.finishedAt = now;
            task.abortController = null;
            invokeTaskHooks(task, 'onTerminal');
            storeNotifyTaskStatus(task);
            return true;
        },

        failDeliveryTask(task, errorMessage = 'Unknown error occurred', { allowFromPersisting = false } = {}) {
            if (!task) {
                return;
            }
            const currentStatus = String(task.status || '');
            if (currentStatus === 'awaiting_ack') {
                return;
            }
            if (currentStatus === 'persisting' && !allowFromPersisting) {
                return;
            }
            if (TERMINAL_DELIVERY_STATUSES.has(currentStatus)) {
                task.abortController = null;
                invokeTaskHooks(task, 'onTerminal');
                return;
            }
            const now = Date.now();
            task.status = 'failed';
            task.error = redactText(errorMessage || 'Unknown error occurred');
            task.updatedAt = now;
            task.finishedAt = now;
            task.abortController = null;
            invokeTaskHooks(task, 'onTerminal');
            storeNotifyTaskStatus(task);
        },

        cancelDeliveryTask(task, reason = 'Cancelled by user') {
            if (!task) return false;
            const currentStatus = String(task.status || '');
            if (currentStatus === 'awaiting_ack' || currentStatus === 'persisting' || TERMINAL_DELIVERY_STATUSES.has(currentStatus)) {
                return false;
            }

            const now = Date.now();
            task.status = 'cancelled';
            task.cancelledByUser = true;
            task.error = String(reason || 'Cancelled by user');
            task.updatedAt = now;
            task.finishedAt = now;
            task.persisted = false;

            store.appendDeliveryEvent(task, {
                kind: 'error',
                data: { message: task.error, code: 'aborted' },
            });

            if (task.abortController && !task.abortController.signal?.aborted) {
                try {
                    task.abortController.abort(task.error);
                } catch {
                    // ignore abort propagation failures
                }
            }
            task.abortController = null;
            invokeTaskHooks(task, 'onTerminal');
            storeNotifyTaskStatus(task);
            return true;
        },

        abortDeliveryTaskForInspector(task, reason = 'Aborted from request inspector') {
            if (!task) return false;
            if (!['running', 'queued'].includes(String(task.status || ''))) return false;
            return store.cancelDeliveryTask(task, reason || 'Aborted from request inspector');
        },

        async cancelDeliveryTaskForRequest(request, taskId, reason = 'Cancelled by user') {
            storePruneDeliveryTasks();
            const id = String(taskId || '').trim();
            if (!id) {
                return { ok: false, status: 400, message: 'Job id is required.' };
            }

            let task;
            try {
                task = storeGetDeliveryTaskForRequest(request, id);
            } catch (error) {
                if (error instanceof TransientSessionError) {
                    return { ok: false, status: error.status, message: error.message };
                }
                throw error;
            }
            if (!task) {
                return { ok: false, status: 404, message: 'Job not found.' };
            }

            if (task.transientSessionId) {
                const cancelled = withDispatchLogging(true, () => store.abortDeliveryTaskForInspector(task, reason));
                return { ok: true, status: 200, cancelled, persisted: false, job: task };
            }

            if (String(task.status || '') === 'awaiting_ack') {
                return {
                    ok: true,
                    status: 200,
                    cancelled: false,
                    alreadyCompleted: true,
                    persisted: Boolean(task.persisted),
                    job: task,
                };
            }

            if (String(task.status || '') === 'persisting') {
                await waitForTaskSettle(task);
                return {
                    ok: true,
                    status: 200,
                    cancelled: false,
                    alreadyCompleted: true,
                    persisted: Boolean(task.persisted),
                    job: task,
                };
            }

            if (TERMINAL_DELIVERY_STATUSES.has(String(task.status || ''))) {
                return {
                    ok: true,
                    status: 200,
                    cancelled: false,
                    persisted: Boolean(task.persisted),
                    job: task,
                };
            }

            const cancelled = store.cancelDeliveryTask(task, reason);
            return { ok: true, status: 200, cancelled, persisted: false, job: task };
        },

        acknowledgeDeliveredTask(task, expectedSeq, expectedAttempt = null) {
            if (!task || typeof task !== 'object') {
                return false;
            }
            if (task.externalAckRequired || task.persisted) {
                return false;
            }
            if (!TERMINAL_DELIVERY_STATUSES.has(String(task.status || ''))) {
                return false;
            }
            const seq = Number(expectedSeq);
            if (!Number.isInteger(seq) || seq <= 0 || seq !== Number(task.lastSeq || 0)) {
                return false;
            }
            if (expectedAttempt !== null && expectedAttempt !== undefined) {
                const attempt = Number(expectedAttempt);
                if (!Number.isInteger(attempt) || attempt <= 0 || attempt !== Number(task.attempt || 1)) {
                    return false;
                }
            }

            const now = Date.now();
            task.acked = true;
            task.ackedAt = now;
            task.updatedAt = now;
            storeReleaseTaskPayloadBuffers(task);
            return true;
        },

        markDeliveryTaskExternallyAcked(task, acknowledgedAt = Date.now()) {
            if (!task || typeof task !== 'object') {
                return false;
            }
            const shouldNotify = !task.acked || task.status !== 'completed';
            task.acked = true;
            task.ackedAt = acknowledgedAt;
            task.status = 'completed';
            task.error = '';
            task.updatedAt = acknowledgedAt;
            task.finishedAt = acknowledgedAt;
            task.abortController = null;
            storeReleaseTaskPayloadBuffers(task);
            invokeTaskHooks(task, 'onTerminal');
            if (shouldNotify) {
                storeNotifyTaskStatus(task);
            }
            return true;
        },

        acknowledgeExternalTaskPersistence(task, expectedAttempt = null) {
            if (!task || typeof task !== 'object') {
                return false;
            }
            if (!task.externalAckRequired || task.persisted) {
                return false;
            }
            if (String(task.status || '') !== 'awaiting_ack') {
                return false;
            }
            if (expectedAttempt !== null && expectedAttempt !== undefined) {
                const attempt = Number(expectedAttempt);
                if (!Number.isInteger(attempt) || attempt <= 0 || attempt !== Number(task.attempt || 1)) {
                    return false;
                }
            }
            return store.markDeliveryTaskExternallyAcked(task);
        },

        releaseTransientDeliveryTasks(session) {
            if (!session) return;
            for (const [id, task] of deliveryTasks.entries()) {
                if (task.transientSessionId !== session.id || task.owner !== session.userHandle) {
                    continue;
                }
                deleteDeliveryTask(id, task);
            }
        },
    };

    return store;
}

const defaultStore = createDeliveryTaskStore();

function resolveStoreForTask(task) {
    return (task && typeof task === 'object' ? taskStoreByTask.get(task) : null) || defaultStore;
}

export function recordPreAbortTombstone(requestId, expectedOwner, transientSessionId = undefined, reason = 'aborted by client') {
    return defaultStore.recordPreAbortTombstone(requestId, expectedOwner, transientSessionId, reason);
}

export function releaseTaskPayloadBuffers(task) {
    return resolveStoreForTask(task).releaseTaskPayloadBuffers(task);
}

export function pruneDeliveryTasks() {
    return defaultStore.pruneDeliveryTasks();
}

export function getTaskByRequestId(requestId, expectedOwner, transientSessionId) {
    return defaultStore.getTaskByRequestId(requestId, expectedOwner, transientSessionId);
}

export function getDeliveryTaskForRequest(request, taskId) {
    return defaultStore.getDeliveryTaskForRequest(request, taskId);
}

export function createDeliveryTask(request, options) {
    return defaultStore.createDeliveryTask(request, options);
}

export function notifyTaskStatus(task) {
    return resolveStoreForTask(task).notifyTaskStatus(task);
}

export function appendDeliveryEvent(task, event) {
    return resolveStoreForTask(task).appendDeliveryEvent(task, event);
}

export function subscribeToTask(taskId, callback, options = {}) {
    return defaultStore.subscribeToTask(taskId, callback, options);
}

export function completeDeliveryTask(task) {
    return resolveStoreForTask(task).completeDeliveryTask(task);
}

export function failDeliveryTask(task, errorMessage = 'Unknown error occurred', options = {}) {
    return resolveStoreForTask(task).failDeliveryTask(task, errorMessage, options);
}

export function cancelDeliveryTask(task, reason = 'Cancelled by user') {
    return resolveStoreForTask(task).cancelDeliveryTask(task, reason);
}

export function abortDeliveryTaskForInspector(task, reason = 'Aborted from request inspector') {
    return resolveStoreForTask(task).abortDeliveryTaskForInspector(task, reason);
}

export function cancelDeliveryTaskForRequest(request, taskId, reason = 'Cancelled by user') {
    return defaultStore.cancelDeliveryTaskForRequest(request, taskId, reason);
}

export function acknowledgeDeliveredTask(task, expectedSeq, expectedAttempt = null) {
    return resolveStoreForTask(task).acknowledgeDeliveredTask(task, expectedSeq, expectedAttempt);
}

export function markDeliveryTaskExternallyAcked(task, acknowledgedAt = Date.now()) {
    return resolveStoreForTask(task).markDeliveryTaskExternallyAcked(task, acknowledgedAt);
}

export function acknowledgeExternalTaskPersistence(task, expectedAttempt = null) {
    return resolveStoreForTask(task).acknowledgeExternalTaskPersistence(task, expectedAttempt);
}

export function releaseTransientDeliveryTasks(session) {
    return defaultStore.releaseTransientDeliveryTasks(session);
}
