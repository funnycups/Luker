// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { randomUUID } from 'node:crypto';
import {
    appendDeliveryEvent,
    attachTaskToRequest,
    cancelDeliveryTask,
    completeDeliveryTask,
    createDeliveryTask,
    failDeliveryTask,
    releaseTransientDeliveryTasks,
} from '../ws-delivery/task-store.js';
import { findEntry } from '../request-inspector.js';
import { createDispatchContext } from './context.js';
import { redactError } from '../util/redact.js';
import { createRequestProxyAgent } from '../request-proxy.js';
import { createFetchAbortError } from '../net/abort.js';
import { isAbortError } from '../endpoints/backends/model-list-probe-utils.js';
import {
    assertTransientMediaRead,
    getRequestTransientSession,
    registerTransientCleanup,
    trackTransientOperation,
} from '../transient-sessions.js';
import { dispatchLog as console, withDispatchLogging } from './logging.js';

/**
 * Endpoint-agnostic Layer 1 dispatcher. Validates request scope/proxy, creates
 * a DeliveryTask, responds immediately with HTTP 200 + correlation headers,
 * and runs `dispatchFn(ctx)` in the background. Domain-specific text protocol
 * handling and chat disconnect persistence attach solely via optional
 * `pipeline` hooks (Layer 2).
 *
 * @param {import('express').Request} request
 * @param {import('express').Response} response
 * @param {{ endpoint: string, select: (body: object, req: object) => Function, pipeline?: object | null }} options
 */
export async function runLukerDispatch(request, response, { endpoint, select, pipeline = null }) {
    let session;
    try {
        session = getRequestTransientSession(request);
        if (Array.isArray(request.body?.references)) {
            for (const entry of request.body.references) {
                if (entry && typeof entry.imagePath === 'string' && entry.imagePath.trim()) {
                    assertTransientMediaRead(request, entry.imagePath);
                }
            }
        }
    } catch (error) {
        response.status(error.status || 500).json({ error: error.message, code: error.code });
        return;
    }

    const bodyJobId = String(request.body?.luker_generation?.job_id || '').trim();
    const headerId = String(request.headers?.['x-luker-request-id'] || '').trim();
    const requestId = bodyJobId || headerId || randomUUID();

    let prepared = { prepState: null, streamingToolReply: null };
    if (pipeline && typeof pipeline.prepareRequest === 'function') {
        try {
            prepared = (await pipeline.prepareRequest(request, { session })) || prepared;
        } catch (error) {
            response.status(error.status || 400).json({ error: error.message });
            return;
        }
    }

    let dispatchFn;
    try {
        dispatchFn = select(request.body || {}, request);
    } catch (err) {
        response.status(400).json({ error: err.message || 'select failed' });
        return;
    }
    if (typeof dispatchFn !== 'function') {
        response.status(400).json({ error: 'dispatch function not provided' });
        return;
    }

    // Validate before creating a task so malformed proxy URLs fail the HTTP
    // request cleanly instead of throwing inside background dispatch.
    try {
        createRequestProxyAgent(request.body?.network_proxy);
    } catch (error) {
        response.status(400).json({ error: error.message });
        return;
    }

    let task;
    try {
        task = createDeliveryTask(request, {
            taskId: requestId,
            endpoint,
        });
    } catch (error) {
        response.status(error.status || 500).json({ error: error.message, code: error.code });
        return;
    }
    if (!task) {
        response.status(500).json({ error: 'failed to create task' });
        return;
    }

    attachTaskToRequest(request, task);
    const dispatchAttempt = Number(task.attempt || 1);
    const isSupersededAttempt = () => Number(task.attempt || 1) !== dispatchAttempt;
    const abortController = new AbortController();

    if (task.status === 'cancelled' && task.cancelledByUser) {
        abortController.abort(task.error || 'aborted before dispatch');
        appendDeliveryEvent(task, {
            kind: 'error',
            data: { code: 'aborted', message: task.error || 'Aborted' },
        });
        response.status(200);
        response.setHeader('x-luker-generation-id', requestId);
        response.setHeader('x-luker-generation-attempt', String(dispatchAttempt));
        response.setHeader('x-luker-server-persisted', '0');
        response.json({});
        return;
    }

    task.abortController = abortController;

    const runState = pipeline && typeof pipeline.onTaskCreated === 'function'
        ? pipeline.onTaskCreated({ request, task, session, prepState: prepared.prepState })
        : null;

    response.status(200);
    response.setHeader('x-luker-generation-id', requestId);
    response.setHeader('x-luker-generation-attempt', String(dispatchAttempt));
    // Initial snapshot only — authoritative persisted/status metadata is
    // delivered over the dedicated WS `meta` channel before `end`.
    response.setHeader('x-luker-server-persisted', '0');
    response.json({});

    const dispatch = async () => {
        if (isSupersededAttempt()) return;

        let dispatchSawError = false;
        let dispatchErrorMessage = '';
        let dispatchErrorStatus = 500;
        let endEmitted = false;
        let headEmitted = false;
        let upstreamHeadStatus = 200;

        const ctx = createDispatchContext({
            request,
            abortController,
            streamingToolReply: prepared.streamingToolReply ?? null,
            onStreamMode: (streamMode) => {
                if (isSupersededAttempt()) return;
                if (pipeline && typeof pipeline.onStreamMode === 'function') {
                    pipeline.onStreamMode(runState, Boolean(streamMode));
                }
            },
            onEmit: (rawEvent) => {
                if (isSupersededAttempt()) return;
                if (endEmitted) return;
                if (rawEvent?.kind === 'end') {
                    // Defer appending terminal `end` envelope until finalization
                    // and terminal `meta` emission so wire ordering is always
                    // `head -> chunk* -> meta -> end`.
                    if (pipeline && typeof pipeline.onStreamEnd === 'function') {
                        pipeline.onStreamEnd(runState);
                    }
                    return;
                }
                if (rawEvent?.kind === 'error') {
                    if (pipeline && typeof pipeline.onEmitError === 'function') {
                        pipeline.onEmitError(runState, rawEvent);
                    }
                    dispatchSawError = true;
                    dispatchErrorMessage = String(rawEvent.data?.message || 'Dispatch error');
                    const isAbortEvent = rawEvent.data?.code === 'aborted'
                        || rawEvent.data?.code === 'ABORT_ERR'
                        || abortController.signal.aborted
                        || task.status === 'cancelled';
                    if (isAbortEvent) {
                        if (task.status !== 'cancelled') {
                            cancelDeliveryTask(task, dispatchErrorMessage || 'Cancelled by user');
                        }
                        return;
                    }
                    if (!headEmitted && Number.isInteger(rawEvent.data?.status) && rawEvent.data.status >= 400 && rawEvent.data.status < 500) {
                        // Translate pre-head 4xx errors into a non-retryable HTTP response frame
                        // sequence so WS delivery surfaces the real client status instead of 502.
                        dispatchErrorStatus = rawEvent.data.status;
                        upstreamHeadStatus = rawEvent.data.status;
                        headEmitted = true;
                        const errBody = JSON.stringify({
                            error: {
                                code: rawEvent.data.code || 'client_error',
                                message: dispatchErrorMessage,
                                non_retryable: true,
                            },
                        });
                        appendDeliveryEvent(task, {
                            kind: 'head',
                            data: { status: rawEvent.data.status, headers: { 'content-type': 'application/json' } },
                        });
                        appendDeliveryEvent(task, {
                            kind: 'chunk',
                            data: new TextEncoder().encode(errBody),
                        });
                        failDeliveryTask(task, dispatchErrorMessage);
                        appendDeliveryEvent(task, {
                            kind: 'meta',
                            data: {
                                generation_id: task.id,
                                persisted: false,
                                status: task.status,
                            },
                        });
                        if (!endEmitted) {
                            endEmitted = true;
                            appendDeliveryEvent(task, { kind: 'end', data: null });
                        }
                        return;
                    }
                    if (Number.isInteger(rawEvent.data?.status) && rawEvent.data.status >= 400 && rawEvent.data.status < 600) {
                        dispatchErrorStatus = rawEvent.data.status;
                    }
                    appendDeliveryEvent(task, rawEvent);
                    failDeliveryTask(task, dispatchErrorMessage);
                    return;
                }

                let event = rawEvent;
                let suppressAppend = false;
                let extraEvents = null;
                if (pipeline && typeof pipeline.onEmitEvent === 'function') {
                    const emitted = pipeline.onEmitEvent(runState, rawEvent);
                    if (emitted && typeof emitted === 'object') {
                        event = emitted.event ?? rawEvent;
                        suppressAppend = Boolean(emitted.suppressAppend);
                        extraEvents = Array.isArray(emitted.extraEvents) ? emitted.extraEvents : null;
                    }
                }

                if (event?.kind === 'head') {
                    headEmitted = true;
                    upstreamHeadStatus = Number(event.data?.status ?? 200);
                }
                if (!suppressAppend) {
                    appendDeliveryEvent(task, event);
                }
                if (extraEvents) {
                    for (const extra of extraEvents) {
                        appendDeliveryEvent(task, extra);
                    }
                }
                if (pipeline && typeof pipeline.onAfterEmitEvent === 'function') {
                    pipeline.onAfterEmitEvent(runState, event);
                }
            },
        });

        const finalizeSupersededInspection = () => {
            if (pipeline && typeof pipeline.onSuperseded === 'function') {
                pipeline.onSuperseded(runState, { request });
            }
            try {
                const entry = findEntry(request);
                if (entry && entry.status === 'running') {
                    ctx.inspection.abort();
                }
            } catch (e) { console.warn('[Runner] inspection.abort threw:', e); }
        };

        try {
            if (abortController.signal.aborted) {
                throw createFetchAbortError(abortController.signal.reason);
            }
            await dispatchFn(ctx);
            if (isSupersededAttempt()) {
                finalizeSupersededInspection();
                return;
            }
            if (dispatchSawError) {
                try {
                    const entry = findEntry(request);
                    if (entry && entry.status === 'running') {
                        if (abortController.signal.aborted) {
                            ctx.inspection.abort();
                        } else if (entry.type === 'image') {
                            ctx.inspection.failImage(new Error(dispatchErrorMessage || 'Dispatch error'), dispatchErrorStatus);
                        } else {
                            ctx.inspection.fail(new Error(dispatchErrorMessage || 'Dispatch error'), dispatchErrorStatus);
                        }
                    }
                } catch (err) {
                    console.error('[Runner] Failed to finalize errored request inspection:', err);
                }
                return;
            }

            // Flush providers that did not call ctx.emit.end() themselves.
            ctx.emit.end();

            const isSuccessStatus = upstreamHeadStatus >= 200 && upstreamHeadStatus < 300;
            const isAborted = abortController.signal.aborted || task.status === 'cancelled';

            const outcome = pipeline && typeof pipeline.finalizeSuccess === 'function'
                ? await pipeline.finalizeSuccess(runState, {
                    request,
                    task,
                    ctx,
                    select,
                    abortController,
                    upstreamHeadStatus,
                    isSuccessStatus,
                    isAborted,
                    isSuperseded: isSupersededAttempt,
                })
                : null;

            if (isSupersededAttempt()) {
                finalizeSupersededInspection();
                return;
            }

            const abortedNow = isAborted || abortController.signal.aborted || task.status === 'cancelled';
            try {
                if (abortedNow) {
                    if (task.status !== 'cancelled' && task.status !== 'failed') {
                        const reason = abortController.signal.reason;
                        cancelDeliveryTask(task, reason instanceof Error ? reason.message : String(reason || 'Cancelled by user'));
                    }
                } else if (task.status === 'failed') {
                    // Already failed
                } else if (!isSuccessStatus) {
                    failDeliveryTask(task, `Upstream returned HTTP ${upstreamHeadStatus}`);
                } else if (outcome?.failedReason) {
                    failDeliveryTask(task, outcome.failedReason);
                } else if (typeof outcome?.completeTask === 'function') {
                    await outcome.completeTask();
                } else {
                    completeDeliveryTask(task);
                }
            } catch (err) {
                console.error('[Runner] Failed to update delivery task state:', err);
            }

            ctx.emit.meta({
                generation_id: task.id,
                persisted: Boolean(task.persisted),
                status: task.status,
                ...(outcome?.extraMeta || {}),
            });
            if (!endEmitted) {
                endEmitted = true;
                appendDeliveryEvent(task, { kind: 'end', data: null });
            }
        } catch (err) {
            if (isSupersededAttempt()) {
                finalizeSupersededInspection();
                return;
            }
            const safeErr = redactError(err);
            const isAbort = isAbortError(err) || isAbortError(safeErr) || abortController.signal.aborted || task.status === 'cancelled';
            if (pipeline && typeof pipeline.onDispatchError === 'function') {
                try {
                    pipeline.onDispatchError(runState, { request, error: safeErr, isAbort });
                } catch (pipeErr) {
                    console.error('[Runner] pipeline.onDispatchError threw:', pipeErr);
                }
            }
            if (isAbort) {
                try {
                    if (task.status !== 'cancelled') {
                        cancelDeliveryTask(task, safeErr?.message || 'Cancelled by user');
                    }
                } catch (e) { console.warn('[Runner] cancelDeliveryTask threw:', e); }
            } else {
                // Order matters: (1) surface error over WS delivery, (2) mark task
                // failed, (3) finalize running Request Inspector entry. Each step
                // has its own try/catch so one failure cannot skip the others.
                try { ctx.emit.error(safeErr); } catch (e) { console.warn('[Runner] emit.error threw:', e); }
                try { failDeliveryTask(task, safeErr?.message || String(safeErr)); } catch (e) { console.warn('[Runner] failDeliveryTask threw:', e); }
            }
            try {
                const entry = findEntry(request);
                if (entry && entry.status === 'running') {
                    const httpStatus = Number.isInteger(safeErr?.status) ? safeErr.status : 500;
                    if (isAbort) {
                        ctx.inspection.abort();
                    } else if (entry.type === 'image') {
                        ctx.inspection.failImage(safeErr, httpStatus);
                    } else {
                        // Preserve explicit client status (e.g. SecretResolutionError 400);
                        // default unhandled dispatch throws to 500 so the inspector UI
                        // never renders a blank status column.
                        ctx.inspection.fail(safeErr, httpStatus);
                    }
                }
            } catch (e) { console.warn('[Runner] inspection.fail threw:', e); }
        }
    };

    const operation = new Promise((resolve, reject) => {
        setImmediate(() => { withDispatchLogging(Boolean(session), dispatch).then(resolve, reject); });
    });
    if (session) {
        trackTransientOperation(session, operation, {
            abort: () => withDispatchLogging(true, () => abortController.abort('Temporary session closed.')),
        });
        registerTransientCleanup(session, () => releaseTransientDeliveryTasks(session));
    }
    const dispatchSettled = operation.catch(error => {
        if (isSupersededAttempt()) return;
        appendDeliveryEvent(task, {
            kind: 'error',
            data: { code: 'internal', message: error.message },
        });
        failDeliveryTask(task, error.message);
    });
    task.dispatchPromise = dispatchSettled;
}
