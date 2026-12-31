// SPDX-License-Identifier: AGPL-3.0-or-later
import { WebSocketServer } from 'ws';
import { getUserDirectories } from './users.js';
import {
    closeTransientOwnerSessions,
    closeTransientSession,
    createTransientSession,
} from './transient-sessions.js';
import {
    acknowledgeDeliveredTask,
    acknowledgeExternalTaskPersistence,
    deferTaskPersistence,
    getTaskByRequestId,
    getTaskSettlePromise,
    releaseTaskPersistenceDeferral,
    subscribeToTask,
    TERMINAL_DELIVERY_STATUSES,
    waitForTaskSettle,
} from './ws-delivery/task-store.js';

const TICKET_PROTOCOL_PREFIX = 'luker-ws-ticket.';
const TERMINAL_JOB_STATUSES = TERMINAL_DELIVERY_STATUSES;

// App-level heartbeat cadence. We don't rely on TCP keepalive (Linux default
// 2h) or WebSocket protocol ping (browser doesn't expose the pong to JS,
// making it useless for client-side zombie detection). Values chosen so:
//   - PING_INTERVAL < the shortest common idle-kill window: mobile-carrier NAT
//     rebind ~30-300s, enterprise firewall ~60s, home router ~5min. 30s covers
//     the tightest realistic upstream reaper while keeping traffic minimal
//     (~24 bytes/frame × 2 = ~50 bytes / 30s per connection).
//   - PONG_TIMEOUT > 2× PING_INTERVAL so a single dropped ping doesn't kill a
//     good connection. If two consecutive pings go unanswered, TCP is dead
//     for practical purposes and we terminate the socket so the client's
//     reconnect + resume path kicks in.
const WS_SERVER_PING_INTERVAL_MS = 30_000;
const WS_SERVER_PONG_TIMEOUT_MS = 70_000;

// downstream-limit(protocol): /api/ws-delivery receives short JSON control frames only; bounds per-frame V8 buffer allocation
export const WS_DELIVERY_MAX_PAYLOAD_BYTES = 1 * 1024 * 1024;

function extractTicket(req) {
    const protoHeader = String(req.headers['sec-websocket-protocol'] || '');
    for (const part of protoHeader.split(',').map(s => s.trim())) {
        if (part.startsWith(TICKET_PROTOCOL_PREFIX)) {
            return part.slice(TICKET_PROTOCOL_PREFIX.length);
        }
    }
    return '';
}

function sendJson(ws, obj) {
    if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(obj));
    }
}

function parseOptionalAttempt(value) {
    if (value === undefined || value === null) {
        return null;
    }
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
}

function eventToFrame(requestId, entry, job = null) {
    const data = entry?.data;
    if (!data || typeof data !== 'object') {
        // Should not happen after commit 24a299d0e restored envelope shape.
        // Log because if it recurs, every WS delivery for this job silently
        // drops frames — exactly the "server dispatched OK, client hangs"
        // regression class we've already been bitten by.
        console.warn('[ws-delivery] eventToFrame got malformed entry for', requestId, entry);
        return null;
    }
    const attempt = Number(entry?.attempt || job?.attempt || 1);
    if (data.kind === 'head') {
        return { type: 'head', request_id: requestId, seq: entry.seq, attempt, headers: data.data?.headers, status: data.data?.status };
    }
    if (data.kind === 'chunk') {
        let payload = data.data;
        // Uint8Array/Buffer inputs (e.g. ctx.emit.chunk raw bytes) must be
        // base64-encoded before wire; JSON.stringify would otherwise serialize
        // them as {"0":.., "1":..} object literals. Pre-encoded strings pass
        // through unchanged.
        if (payload instanceof Uint8Array || Buffer.isBuffer(payload)) {
            payload = Buffer.from(payload).toString('base64');
        }
        return { type: 'chunk', request_id: requestId, seq: entry.seq, attempt, data: payload };
    }
    if (data.kind === 'meta') {
        const metaPayload = (data.data && typeof data.data === 'object') ? { ...data.data } : {};
        if (job && (!metaPayload.generation_id || metaPayload.generation_id === job.id)) {
            if (job.persisted) {
                metaPayload.persisted = true;
            }
            if (metaPayload.status === 'awaiting_ack' && TERMINAL_JOB_STATUSES.has(String(job.status || ''))) {
                metaPayload.status = job.status;
            }
        }
        return {
            type: 'meta',
            request_id: requestId,
            seq: entry.seq,
            attempt,
            meta: metaPayload,
        };
    }
    if (data.kind === 'end') {
        return { type: 'end', request_id: requestId, seq: entry.seq, attempt };
    }
    if (data.kind === 'error') {
        return { type: 'error', request_id: requestId, seq: entry.seq, attempt, code: data.data?.code || 'internal', message: data.data?.message || '' };
    }
    console.warn('[ws-delivery] eventToFrame unknown kind for', requestId, data.kind);
    return null;
}

export function createDeliveryServer({
    httpServer,
    verifyTicket,
    path = '/api/ws-delivery',
    onKernelSocketShutdown = null,
    maxPayload = WS_DELIVERY_MAX_PAYLOAD_BYTES,
}) {
    const wss = new WebSocketServer({ noServer: true, maxPayload });

    function handleTransportError(err) {
        if (err?.code === 'ENOTCONN' && typeof onKernelSocketShutdown === 'function') {
            Promise.resolve()
                .then(() => onKernelSocketShutdown(err))
                .catch((recoveryErr) => {
                    console.error('[ws-delivery] kernel socket shutdown recovery failed:', recoveryErr);
                });
        }
    }

    // Per-(user_handle, request_id) → { ws, unsub }. Enforces at most one
    // live server-side subscription per (user, job) tuple across ALL of that
    // user's open sockets. Rationale: a network flap gives the client a
    // fresh WS while the server hasn't yet reaped the old one (pong-timeout
    // is 70s). Without cross-socket dedup, both sockets hold live callbacks
    // in jobSubscribers, and every new chunk fans out to both — a source of
    // the "你你你好好好" text-triplication class of bug. Client-side has
    // its own concurrent-reconnect guard; this is defense in depth for the
    // window where the server has zombie subscribers the client couldn't
    // help cleaning up.
    const activeSubscriptions = new Map();

    function openMediaSession(ws) {
        if (ws.readyState !== ws.OPEN) {
            return;
        }
        ws.transientSessionOpenQueue = ws.transientSessionOpenQueue.then(async () => {
            if (ws.readyState !== ws.OPEN) {
                return;
            }
            let session;
            try {
                session = await createTransientSession({
                    userHandle: ws.userHandle,
                    directories: getUserDirectories(ws.userHandle),
                    owner: ws,
                });
            } catch (error) {
                console.error('Cannot open temporary media session:', error);
                sendJson(ws, { type: 'session_error', code: error.code || 'TRANSIENT_SESSION_FAILED', message: error.message });
                return;
            }
            if (ws.readyState !== ws.OPEN) {
                try {
                    await closeTransientSession(session);
                } catch (cleanupError) {
                    console.error('Temporary media cleanup after socket close failed:', cleanupError);
                }
                return;
            }
            sendJson(ws, { type: 'session_opened', session_id: session.id });
        });
    }

    function activeSubsKey(userHandle, requestId) {
        return `${userHandle}\u0000${requestId}`;
    }

    function onUpgrade(req, socket, head) {
        if (req.url !== path && !req.url.startsWith(path + '?')) return;
        // Pre-upgrade net.Socket has no default 'error' listener; a client RST
        // (mobile browser tab close / network switch / reload during handshake)
        // surfaces as ECONNRESET at TCP.onStreamRead and, without this handler,
        // bubbles to process.uncaughtException in server-main.js which then
        // exits the whole server. Log the code + peer once and let socket
        // teardown proceed normally.
        socket.on('error', (err) => {
            console.warn('[ws-delivery] upgrade socket error:', err?.code || err?.message || err);
            handleTransportError(err);
        });
        let userInfo;
        try { userInfo = verifyTicket(extractTicket(req)); } catch (err) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
        }
        if (!userInfo || !userInfo.user_handle) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            ws.userHandle = userInfo.user_handle;
            ws.subscriptions = new Map();
            ws.deferredPersistTasks = new Map();
            ws.subscribeSeq = new Map();
            ws.pendingSubscribeAttempt = new Map();
            ws.transientSessionOpenQueue = Promise.resolve();
            ws.lastPongAt = Date.now();
            wss.emit('connection', ws, req);
        });
    }

    httpServer.on('upgrade', onUpgrade);

    wss.on('connection', (ws, req) => {
        const peer = req?.socket?.remoteAddress || '?';
        console.info(`[ws-delivery] connection user=${ws.userHandle} peer=${peer}`);
        // ws.WebSocket is an EventEmitter; per the `ws` docs an unlistened
        // 'error' event bubbles to process. The most common trigger is a
        // client-side connection RST after upgrade (browser reload, tab
        // close, mobile network switch) or a malformed frame from a broken
        // client. Without this handler the error takes down the server via
        // the uncaughtException path in server-main.js.
        ws.on('error', (err) => {
            console.warn('[ws-delivery] ws error for user', ws.userHandle, err?.code || err?.message || err);
            handleTransportError(err);
        });
        async function handleSubscribeOrResume(msg) {
            const requestId = String(msg.request_id || '');
            if (!requestId) return;
            const requestedAttempt = parseOptionalAttempt(msg.attempt);
            if (Number.isNaN(requestedAttempt)) {
                return;
            }
            const attemptEcho = requestedAttempt !== null ? { attempt: requestedAttempt } : {};
            let job;
            try { job = getTaskByRequestId(requestId, ws.userHandle, msg.transient_session_id); } catch (err) {
                console.warn(`[ws-delivery] subscribe forbidden user=${ws.userHandle} request_id=${requestId}`);
                sendJson(ws, { type: 'error', request_id: requestId, ...attemptEcho, code: 'forbidden', message: 'access denied' });
                return;
            }
            if (!job) {
                console.warn(`[ws-delivery] subscribe not_found user=${ws.userHandle} request_id=${requestId}`);
                sendJson(ws, { type: 'error', request_id: requestId, ...attemptEcho, code: 'not_found', message: 'task not found' });
                return;
            }
            if (requestedAttempt !== null && requestedAttempt !== Number(job.attempt || 1)) {
                console.info(`[ws-delivery] ignoring stale-attempt ${msg.type} user=${ws.userHandle} request_id=${requestId} got=${requestedAttempt} current=${job.attempt}`);
                return;
            }
            const subToken = (ws.subscribeSeq.get(requestId) || 0) + 1;
            ws.subscribeSeq.set(requestId, subToken);

            // Wait for any in-flight server fallback persistence to settle before
            // replaying frames so a reconnecting client never receives a stale
            // `persisted: false, status: 'awaiting_ack'` frame while disk write
            // is actively running.
            if (String(job.status || '') === 'persisting' || getTaskSettlePromise(job)) {
                ws.pendingSubscribeAttempt.set(requestId, Number(job.attempt || 1));
                await waitForTaskSettle(job);
                if (ws.subscribeSeq.get(requestId) === subToken) {
                    ws.pendingSubscribeAttempt.delete(requestId);
                }
                if (ws.readyState !== ws.OPEN || ws.subscribeSeq.get(requestId) !== subToken) {
                    return;
                }
                try { job = getTaskByRequestId(requestId, ws.userHandle, msg.transient_session_id); } catch {
                    sendJson(ws, { type: 'error', request_id: requestId, ...attemptEcho, code: 'forbidden', message: 'access denied' });
                    return;
                }
                if (!job) {
                    sendJson(ws, { type: 'error', request_id: requestId, ...attemptEcho, code: 'not_found', message: 'task not found' });
                    return;
                }
                if (requestedAttempt !== null && requestedAttempt !== Number(job.attempt || 1)) {
                    return;
                }
            }

            const currentAttempt = Number(job.attempt || 1);
            const key = activeSubsKey(ws.userHandle, requestId);
            // Retire any existing subscription on this socket so recycled
            // job_ids (retry loops) and explicit re-resumes never stall
            // behind a stale entry in ws.subscriptions.
            const existingOnSocket = ws.subscriptions.get(requestId);
            if (existingOnSocket) {
                try { existingOnSocket.unsub(); } catch { /* ignore */ }
                ws.subscriptions.delete(requestId);
                const current = activeSubscriptions.get(key);
                if (current && current.ws === ws) activeSubscriptions.delete(key);
            }
            // Cross-socket dedup: if another socket owned by the SAME
            // user already holds a live subscription for this request,
            // retire it before registering ours. See activeSubscriptions
            // comment above for the class of bug this prevents.
            const prior = activeSubscriptions.get(key);
            if (prior && prior.ws !== ws) {
                console.info(`[ws-delivery] evicting older subscription user=${ws.userHandle} request_id=${requestId}`);
                try { prior.unsub(); } catch { /* subscriber already gone */ }
                prior.ws.subscriptions.delete(requestId);
                activeSubscriptions.delete(key);
            }
            const fromSeq = msg.type === 'resume' ? Number(msg.from_seq || 0) : 0;
            console.info(`[ws-delivery] ${msg.type} user=${ws.userHandle} request_id=${requestId} attempt=${currentAttempt} from_seq=${fromSeq}`);

            // Detect released/evicted replay buffers before subscribing so
            // neither `resume` nor `subscribe` on a released terminal job
            // parks the client stream indefinitely or emits an empty `end`.
            const events = Array.isArray(job.events) ? job.events : [];
            const lastSeq = Number(job.lastSeq || 0);
            const status = String(job.status || '');
            const firstBufferedSeq = events.length > 0 ? Number(events[0].seq || 0) : null;
            const hasReplayGap = fromSeq > 0
                ? (lastSeq > 0
                    && fromSeq <= lastSeq
                    && (events.length === 0 || (firstBufferedSeq !== null && fromSeq < firstBufferedSeq)))
                : (TERMINAL_JOB_STATUSES.has(status) && lastSeq > 0 && events.length === 0);
            if (hasReplayGap) {
                if (job.persisted) {
                    sendJson(ws, {
                        type: 'meta',
                        request_id: requestId,
                        attempt: currentAttempt,
                        meta: {
                            generation_id: job.id,
                            persisted: true,
                            status: status || 'completed',
                        },
                    });
                    sendJson(ws, {
                        type: 'error',
                        request_id: requestId,
                        seq: lastSeq,
                        attempt: currentAttempt,
                        code: 'replay_persisted',
                        message: 'Generation completed and persisted on server; reload chat to sync.',
                    });
                    return;
                }
                if (status === 'cancelled') {
                    sendJson(ws, {
                        type: 'error',
                        request_id: requestId,
                        seq: lastSeq,
                        attempt: currentAttempt,
                        code: 'aborted',
                        message: job.error || 'Cancelled',
                    });
                    return;
                }
                if (status === 'failed') {
                    sendJson(ws, {
                        type: 'error',
                        request_id: requestId,
                        seq: lastSeq,
                        attempt: currentAttempt,
                        code: 'failed',
                        message: job.error || 'Generation failed',
                    });
                    return;
                }
                sendJson(ws, {
                    type: 'error',
                    request_id: requestId,
                    seq: lastSeq,
                    attempt: currentAttempt,
                    code: 'replay_unavailable',
                    message: 'Generation replay buffer is no longer available.',
                });
                return;
            }

            let deliveredTerminal = false;
            let sentPersistedMeta = false;
            let rawUnsub = null;
            let subRecord = null;
            const cleanupSub = () => {
                if (rawUnsub) {
                    const fn = rawUnsub;
                    rawUnsub = null;
                    try { fn(); } catch { /* subscriber already gone */ }
                }
                if (ws.subscriptions.get(requestId) === subRecord) {
                    ws.subscriptions.delete(requestId);
                }
                const current = activeSubscriptions.get(key);
                if (current && current.ws === ws && current.unsub === cleanupSub) {
                    activeSubscriptions.delete(key);
                }
            };
            subRecord = { unsub: cleanupSub, attempt: currentAttempt };
            rawUnsub = subscribeToTask(requestId, (payload) => {
                if (deliveredTerminal) return;
                if (payload.type !== 'event') return;
                const frame = eventToFrame(requestId, payload.entry, job);
                if (!frame) return;
                if (frame.type === 'meta'
                    && frame.meta?.persisted === true
                    && (!frame.meta.generation_id || frame.meta.generation_id === job.id)) {
                    sentPersistedMeta = true;
                }
                if (frame.type === 'end' && job.persisted && !sentPersistedMeta) {
                    // A client resuming past the pre-persistence `meta` frame
                    // (e.g. missed only `end`) still needs an un-sequenced
                    // `meta.persisted: true` refresh before `end`.
                    sendJson(ws, {
                        type: 'meta',
                        request_id: requestId,
                        attempt: currentAttempt,
                        meta: {
                            generation_id: job.id,
                            persisted: true,
                            status: 'completed',
                        },
                    });
                    sentPersistedMeta = true;
                }
                sendJson(ws, frame);
                if (frame.type === 'end' || frame.type === 'error') {
                    deliveredTerminal = true;
                    cleanupSub();
                }
            }, { fromSeq, bindAttempt: true });

            if (deliveredTerminal) {
                cleanupSub();
                return;
            }

            // If the job is already terminal and replay emitted no terminal
            // frame (e.g. failed/cancelled without appending an error event,
            // or `fromSeq > lastSeq`), terminate the client deterministically.
            const postStatus = String(job.status || '');
            if (TERMINAL_JOB_STATUSES.has(postStatus)) {
                cleanupSub();
                const postLastSeq = Number(job.lastSeq || 0);
                if (postStatus === 'cancelled') {
                    sendJson(ws, {
                        type: 'error',
                        request_id: requestId,
                        seq: postLastSeq,
                        attempt: currentAttempt,
                        code: 'aborted',
                        message: job.error || 'Cancelled',
                    });
                } else if (postStatus === 'failed') {
                    sendJson(ws, {
                        type: 'error',
                        request_id: requestId,
                        seq: postLastSeq,
                        attempt: currentAttempt,
                        code: 'failed',
                        message: job.error || 'Generation failed',
                    });
                } else {
                    if (job.persisted && !sentPersistedMeta) {
                        sendJson(ws, {
                            type: 'meta',
                            request_id: requestId,
                            attempt: currentAttempt,
                            meta: {
                                generation_id: job.id,
                                persisted: true,
                                status: 'completed',
                            },
                        });
                    }
                    sendJson(ws, { type: 'end', request_id: requestId, seq: postLastSeq, attempt: currentAttempt });
                }
                return;
            }

            ws.subscriptions.set(requestId, subRecord);
            activeSubscriptions.set(key, { ws, unsub: cleanupSub, attempt: currentAttempt });
        }

        ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(String(raw)); } catch { return; }
            if (!msg || typeof msg !== 'object') return;

            // App-level heartbeat: client echoes back our ping, or sends a
            // client-initiated liveness probe which we answer immediately.
            if (msg.type === 'pong') {
                ws.lastPongAt = Date.now();
                return;
            }

            if (msg.type === 'ping') {
                ws.lastPongAt = Date.now();
                sendJson(ws, { type: 'pong', ts: msg.ts });
                return;
            }

            if (msg.type === 'session_open') {
                void openMediaSession(ws);
                return;
            }

            if (msg.type === 'subscribe' || msg.type === 'resume') {
                void handleSubscribeOrResume(msg);
            } else if (msg.type === 'defer_persist') {
                const requestId = String(msg.request_id || '');
                if (!requestId) return;
                let task;
                try {
                    task = getTaskByRequestId(requestId, ws.userHandle, msg.transient_session_id);
                } catch {
                    return;
                }
                if (!task) return;
                if (msg.attempt !== undefined && msg.attempt !== null) {
                    const attempt = Number(msg.attempt);
                    if (!Number.isInteger(attempt) || attempt <= 0 || attempt !== Number(task.attempt || 1)) {
                        return;
                    }
                }
                if (deferTaskPersistence(task, ws)) {
                    ws.deferredPersistTasks.set(requestId, task);
                }
                return;
            } else if (msg.type === 'resume_persist') {
                const requestId = String(msg.request_id || '');
                if (!requestId) return;
                let task = ws.deferredPersistTasks.get(requestId) || null;
                if (!task) {
                    try {
                        task = getTaskByRequestId(requestId, ws.userHandle, msg.transient_session_id);
                    } catch {
                        return;
                    }
                }
                if (!task) return;
                if (msg.attempt !== undefined && msg.attempt !== null) {
                    const attempt = Number(msg.attempt);
                    if (!Number.isInteger(attempt) || attempt <= 0 || attempt !== Number(task.attempt || 1)) {
                        return;
                    }
                }
                ws.deferredPersistTasks.delete(requestId);
                releaseTaskPersistenceDeferral(task, ws);
                return;
            } else if (msg.type === 'ack_persist') {
                const requestId = String(msg.request_id || '');
                const attempt = parseOptionalAttempt(msg.attempt);
                if (!requestId || Number.isNaN(attempt)) return;
                let task;
                try {
                    task = getTaskByRequestId(requestId, ws.userHandle, msg.transient_session_id);
                } catch {
                    return;
                }
                if (!task) return;
                ws.deferredPersistTasks.delete(requestId);
                acknowledgeExternalTaskPersistence(task, attempt);
                return;
            } else if (msg.type === 'ack') {
                const requestId = String(msg.request_id || '');
                const seq = Number(msg.seq || 0);
                const attempt = parseOptionalAttempt(msg.attempt);
                if (!requestId || !Number.isInteger(seq) || seq <= 0 || Number.isNaN(attempt)) return;
                let task;
                try {
                    task = getTaskByRequestId(requestId, ws.userHandle, msg.transient_session_id);
                } catch {
                    return;
                }
                if (!task) return;
                acknowledgeDeliveredTask(task, seq, attempt);
                return;
            } else if (msg.type === 'unsubscribe') {
                const requestId = String(msg.request_id || '');
                const requestedAttempt = parseOptionalAttempt(msg.attempt);
                if (Number.isNaN(requestedAttempt)) return;
                const pendingAttempt = ws.pendingSubscribeAttempt.get(requestId);
                if (pendingAttempt !== undefined && (requestedAttempt === null || pendingAttempt === requestedAttempt)) {
                    ws.subscribeSeq.set(requestId, (ws.subscribeSeq.get(requestId) || 0) + 1);
                    ws.pendingSubscribeAttempt.delete(requestId);
                }
                const sub = ws.subscriptions.get(requestId);
                if (sub) {
                    if (requestedAttempt !== null && sub.attempt !== requestedAttempt) {
                        return;
                    }
                    ws.subscribeSeq.set(requestId, (ws.subscribeSeq.get(requestId) || 0) + 1);
                    sub.unsub();
                    ws.subscriptions.delete(requestId);
                    // Only clear activeSubscriptions if we're the current
                    // owner — a newer socket may have already replaced us.
                    const key = activeSubsKey(ws.userHandle, requestId);
                    const current = activeSubscriptions.get(key);
                    if (current && current.ws === ws) activeSubscriptions.delete(key);
                }
            }
        });

        ws.on('close', (code, reason) => {
            console.info(`[ws-delivery] closed user=${ws.userHandle} code=${code} reason="${String(reason || '')}" subs=${ws.subscriptions.size}`);
            for (const [requestId, sub] of ws.subscriptions.entries()) {
                try { sub.unsub(); } catch { /* ignore */ }
                // Only release the active-subscriptions slot if we still own
                // it — a newer socket may have already evicted us above.
                const key = activeSubsKey(ws.userHandle, requestId);
                const current = activeSubscriptions.get(key);
                if (current && current.ws === ws) activeSubscriptions.delete(key);
            }
            ws.subscriptions.clear();
            for (const task of ws.deferredPersistTasks.values()) {
                try { releaseTaskPersistenceDeferral(task, ws); } catch { /* ignore */ }
            }
            ws.deferredPersistTasks.clear();
            ws.subscribeSeq.clear();
            ws.pendingSubscribeAttempt.clear();
            void closeTransientOwnerSessions(ws).catch(error => {
                console.error('Temporary media cleanup after socket close failed:', error);
            });
        });
    });

    // Heartbeat reaper: iterate all live connections, send an app-level ping,
    // terminate any connection that hasn't responded to one in
    // WS_SERVER_PONG_TIMEOUT_MS. This is the primary zombie-TCP defense on
    // the server side; the client's own stale-check timer covers the reverse
    // direction (server->client bytes stopped flowing).
    const heartbeatTimer = setInterval(() => {
        const now = Date.now();
        for (const ws of wss.clients) {
            if (ws.readyState !== ws.OPEN) continue;
            if (now - (ws.lastPongAt || 0) > WS_SERVER_PONG_TIMEOUT_MS) {
                console.warn(`[ws-delivery] pong timeout user=${ws.userHandle} — terminating`);
                try { ws.terminate(); } catch { /* already gone */ }
                continue;
            }
            try { ws.send(JSON.stringify({ type: 'ping', ts: now })); } catch { /* send failure will surface via ws error/close */ }
        }
    }, WS_SERVER_PING_INTERVAL_MS);
    // Don't let the reaper keep the process alive on shutdown (tests, SIGTERM
    // handlers). The close() disposer also clearInterval-s it explicitly.
    if (typeof heartbeatTimer?.unref === 'function') heartbeatTimer.unref();

    return {
        close() {
            clearInterval(heartbeatTimer);
            httpServer.off('upgrade', onUpgrade);
            const closing = [];
            for (const client of wss.clients) {
                if (client.readyState !== client.CLOSED) {
                    closing.push(new Promise((resolve) => client.once('close', resolve)));
                    client.terminate();
                }
            }
            return Promise.all([
                new Promise((resolve) => wss.close(resolve)),
                ...closing,
            ]);
        },
    };
}
