// SPDX-License-Identifier: AGPL-3.0-or-later

const TICKET_PROTOCOL_PREFIX = 'luker-ws-ticket.';
const TRANSIENT_SESSION_HEADER = 'X-Luker-Transient-Session';
const RESPONSE_META_REQUEST_ID_HEADER = 'x-luker-request-id';
const RESPONSE_META_GENERATION_ID_HEADER = 'x-luker-generation-id';
const DEFAULT_RECONNECT_BACKOFF_MS = 500;
// Retain request-id metadata lookup briefly after stream settle so outer fetch
// wrappers that asynchronously construct a new Response from the drained body
// can still resolve WS metadata via forwarded response headers.
const SETTLED_META_RETENTION_MS = 60_000;

/**
 * Out-of-band Luker metadata store keyed by proxied `Response` instances.
 * Internal server metadata (`generation_id`, `persisted`, `status`,
 * `plain_text_function_call`, etc.) arrives on dedicated WS `meta` frames and
 * is never mixed into `response.body`.
 * @type {WeakMap<object, { latest: object | null, listeners: Set<(meta: object) => void> }>}
 */
const responseMetaStore = new WeakMap();

/**
 * Request-ID index (`requestId -> metaSlot`) used when an outer `window.fetch`
 * wrapper returns a newly constructed `Response` (either preserving the
 * `x-luker-request-id` / `x-luker-generation-id` headers, or correlated via
 * `bindLukerResponseMeta` / explicit `requestId`).
 * @type {Map<string, { latest: object | null, listeners: Set<(meta: object) => void> }>}
 */
const responseMetaByRequestId = new Map();

function resolveResponseMetaSlot(response, requestId = '') {
    const isObjectResponse = Boolean(response && (typeof response === 'object' || typeof response === 'function'));
    if (isObjectResponse) {
        const direct = responseMetaStore.get(response);
        if (direct) return direct;
        const headers = response.headers;
        if (headers && typeof headers.get === 'function') {
            const reqId = String(
                headers.get(RESPONSE_META_REQUEST_ID_HEADER)
                || headers.get(RESPONSE_META_GENERATION_ID_HEADER)
                || '',
            ).trim();
            if (reqId) {
                const byId = responseMetaByRequestId.get(reqId);
                if (byId) {
                    responseMetaStore.set(response, byId);
                    return byId;
                }
            }
        }
    }
    const explicitId = String(requestId || '').trim();
    if (explicitId) {
        const byExplicitId = responseMetaByRequestId.get(explicitId);
        if (byExplicitId) {
            if (isObjectResponse) {
                responseMetaStore.set(response, byExplicitId);
            }
            return byExplicitId;
        }
    }
    return null;
}

/**
 * Bind an externally constructed `Response` (e.g., returned by an outer
 * `window.fetch` wrapper that stripped custom headers) to an active or
 * recently settled WS metadata slot using its request correlation ID.
 * Returns `false` when no matching metadata slot exists.
 * @param {Response|null|undefined} response
 * @param {string} requestId
 * @returns {boolean}
 */
export function bindLukerResponseMeta(response, requestId) {
    if (!response || (typeof response !== 'object' && typeof response !== 'function')) return false;
    const normalizedId = String(requestId || '').trim();
    if (!normalizedId) return false;
    const slot = responseMetaByRequestId.get(normalizedId);
    if (!slot) return false;
    responseMetaStore.set(response, slot);
    return true;
}

/**
 * Read the latest out-of-band Luker metadata received for a proxied Response.
 * @param {Response|null|undefined} response
 * @param {string} [requestId] Optional correlation request ID fallback when custom headers were stripped
 * @returns {object|null}
 */
export function getLukerResponseMeta(response, requestId = '') {
    const slot = resolveResponseMetaSlot(response, requestId);
    return slot?.latest ? { ...slot.latest } : null;
}

/**
 * Subscribe to out-of-band Luker metadata frames received for a proxied
 * Response. Invokes `listener` immediately when metadata has already arrived.
 * @param {Response|null|undefined} response
 * @param {(meta: object) => void} listener
 * @param {string} [requestId] Optional correlation request ID fallback when custom headers were stripped
 * @returns {() => void} Disposer
 */
export function onLukerResponseMeta(response, listener, requestId = '') {
    if ((!response && !requestId) || typeof listener !== 'function') return () => {};
    const slot = resolveResponseMetaSlot(response, requestId);
    if (!slot) return () => {};
    if (slot.latest) {
        try {
            listener({ ...slot.latest });
        } catch (err) {
            console.error('[ws-delivery] onLukerResponseMeta listener threw:', err);
        }
    }
    slot.listeners.add(listener);
    return () => { slot.listeners.delete(listener); };
}

function readHeaderCaseInsensitive(headers, targetName) {
    if (!headers || typeof headers !== 'object') return undefined;
    const targetLower = String(targetName || '').toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (String(key).toLowerCase() === targetLower) {
            const normalized = String(value ?? '').trim();
            return normalized || undefined;
        }
    }
    return undefined;
}

function readTransientSessionHeader(headers) {
    return readHeaderCaseInsensitive(headers, TRANSIENT_SESSION_HEADER);
}
// Client-side stale-connection detector. The server pings on a fixed cadence
// (see src/ws-delivery.js WS_SERVER_PING_INTERVAL_MS = 30_000). If we haven't
// heard *anything* — ping frames, real data frames — from the server for
// longer than this window, the TCP is almost certainly a zombie (mobile
// suspend / laptop sleep / NAT rebind / wifi→cellular handoff) and we force
// a reconnect. Set to 3× the server ping interval so a single dropped ping
// plus normal jitter doesn't trigger a false teardown.
const CLIENT_STALE_THRESHOLD_MS = 90_000;
// Active liveness probe window: the server pings every 30s, so 35s of silence
// while requests are pending means one full ping interval plus 5s jitter has
// elapsed without any inbound bytes; a 5s pong timeout tears down half-open
// sockets instead of waiting out the full 90s stale threshold.
const CLIENT_PROBE_IDLE_MS = 35_000;
const CLIENT_PROBE_TIMEOUT_MS = 5_000;
// Bound ticket minting + WebSocket handshake strictly below the server's 30s
// ws-ticket TTL so a socket stuck in CONNECTING across background suspend or
// network handoff cannot pin `connectInFlight` until OS TCP timeout (~100s).
const CLIENT_CONNECT_TIMEOUT_MS = 10_000;
// Coalesce bursty simultaneous online + visibilitychange triggers while letting
// foreground return abort a CONNECTING handshake that has already stalled.
const CLIENT_CONNECT_STALE_FOR_FORCE_MS = 3_000;
// How often the client polls its own last-recv timestamp to detect the
// zombie condition. Cheap timer; 10s cadence catches zombies within one
// window without wasting cycles.
const CLIENT_STALE_CHECK_INTERVAL_MS = 10_000;

// requestId is a routing correlation id (not a security primitive), so a
// Math.random fallback is fine when crypto.randomUUID is unavailable —
// which happens in insecure contexts (HTTP served from non-localhost).
function uuidv4() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

export function createLukerDelivery({
    reconnectBackoffMs = DEFAULT_RECONNECT_BACKOFF_MS,
    staleThresholdMs = CLIENT_STALE_THRESHOLD_MS,
    probeIdleMs = CLIENT_PROBE_IDLE_MS,
    probeTimeoutMs = CLIENT_PROBE_TIMEOUT_MS,
    staleCheckIntervalMs = CLIENT_STALE_CHECK_INTERVAL_MS,
    connectTimeoutMs = CLIENT_CONNECT_TIMEOUT_MS,
    connectStaleForForceMs = CLIENT_CONNECT_STALE_FOR_FORCE_MS,
} = {}) {
    let ws = null;
    let ticketProvider = null;
    let closed = false;
    const pending = new Map();  // request_id → { controller, lastSeq, initialHeaders }
    const deferredPersists = new Map(); // request_id → { attempt, refCount }
    const pendingPersistAcks = new Map(); // request_id → { attempt }
    // Timestamp of the last frame received from the server (ping, chunk, head,
    // anything). Used by the stale-check timer to detect zombie TCP where
    // ws.readyState === OPEN in the browser but no bytes actually flow.
    let lastServerFrameAt = 0;
    let staleCheckTimer = null;
    let probeTimer = null;
    // Concurrency guards for scheduleReconnect. Historically the reconnect
    // path could fire from FOUR independent sources (socket.onclose from a
    // network flap, `online` browser event, `visibilitychange:visible`, and
    // the stale-check timer's forced close cascading into onclose). Each
    // unguarded call would set its own setTimeout → its own `new WebSocket`
    // → its own resume for every pending request. The server then attached
    // N subscriber callbacks per (jobId), and each future chunk fanned out
    // to all N sockets. Downstream (`text += replyDelta` in openai.js) that
    // produces `"你你你好好好"`-style character multiplication of streaming
    // replies. Enforce at most one scheduled + one in-flight reconnect at
    // any moment; extra calls collapse to no-ops.
    let reconnectTimer = null;
    let connectInFlight = null;
    let connectGeneration = 0;
    let connectingSocket = null;
    let connectStartedAt = 0;
    let connectTimer = null;
    let abortCurrentConnect = null;

    function clearConnectTimer() {
        if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = null;
        }
    }

    function abortInFlightConnect(reason) {
        clearConnectTimer();
        connectGeneration += 1;
        const staleConnecting = connectingSocket;
        connectingSocket = null;
        if (staleConnecting) {
            staleConnecting.onopen = null;
            staleConnecting.onmessage = null;
            staleConnecting.onerror = null;
            staleConnecting.onclose = null;
            try { staleConnecting.close(4001, reason); } catch { /* already closed */ }
        }
        const abortFn = abortCurrentConnect;
        abortCurrentConnect = null;
        connectInFlight = null;
        connectStartedAt = 0;
        if (typeof abortFn === 'function') {
            abortFn(new Error(`ws connect aborted: ${reason}`));
        }
    }

    function clearProbeTimer() {
        if (probeTimer) {
            clearTimeout(probeTimer);
            probeTimer = null;
        }
    }

    function noteServerFrame() {
        lastServerFrameAt = Date.now();
        clearProbeTimer();
    }

    function detachSocketAndReconnect(reason, closeCode = 4001) {
        clearProbeTimer();
        stopStaleCheck();
        const oldSocket = ws;
        ws = null;
        if (oldSocket) {
            // Detach listeners BEFORE closing so a half-open zombie socket
            // stuck in WebSocket.CLOSING cannot stall reconnection or deliver
            // late frames after we have moved on to a fresh socket.
            oldSocket.onopen = null;
            oldSocket.onmessage = null;
            oldSocket.onerror = null;
            oldSocket.onclose = null;
            try { oldSocket.close(closeCode, reason); } catch { /* already closed */ }
        }
        if (!closed) {
            scheduleReconnect();
        }
    }

    function probeConnection(reason = 'probe') {
        if (closed) return;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            if (!ws || pending.size > 0) {
                forceReconnect(reason);
            }
            return;
        }
        if (probeTimer) return;
        try {
            ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        } catch {
            detachSocketAndReconnect(`${reason}:send-failed`, 4000);
            return;
        }
        probeTimer = setTimeout(() => {
            probeTimer = null;
            if (closed) return;
            console.warn(`[ws-delivery] probe timed out (${reason}) — force reconnect`);
            detachSocketAndReconnect(`${reason}:probe-timeout`, 4000);
        }, probeTimeoutMs);
        if (typeof probeTimer?.unref === 'function') probeTimer.unref();
    }

    function startStaleCheck() {
        if (staleCheckTimer) return;
        staleCheckTimer = setInterval(() => {
            if (closed) return;
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            const age = Date.now() - lastServerFrameAt;
            if (age > staleThresholdMs) {
                console.warn(`[ws-delivery] no server frame for ${age}ms — force reconnect`);
                detachSocketAndReconnect('stale', 4000);
            } else if (pending.size > 0 && age > probeIdleMs) {
                probeConnection('stale-probe');
            }
        }, staleCheckIntervalMs);
        // Node's setInterval returns a Timeout with .unref(); browsers'
        // returns a number. In Jest (Node runtime) this prevents the interval
        // from keeping the event loop alive after tests finish. In the
        // browser this line is a harmless no-op.
        if (typeof staleCheckTimer?.unref === 'function') staleCheckTimer.unref();
    }

    function stopStaleCheck() {
        if (staleCheckTimer) {
            clearInterval(staleCheckTimer);
            staleCheckTimer = null;
        }
    }

    // Per-request inactivity timer. Armed when a proxied generation
    // subscribes with { timeoutMs } (see proxiedFetch); reset on every
    // head/chunk frame; cleared on end/error/unsubscribe/close. When it
    // fires we reuse the user-abort teardown: unsubscribe with a
    // TimeoutError (rejects headPromise pre-head, errors the stream
    // post-head) and let the caller's onTimeout notify the server.
    function disarmEntryTimer(entry) {
        if (entry && entry.timeoutTimer) {
            clearTimeout(entry.timeoutTimer);
            entry.timeoutTimer = null;
        }
    }

    // Remove the caller-signal abort listener wired at subscribe time. Must
    // run on every entry teardown (unsubscribe / end / error / close): a
    // timeout tears the entry down, then the caller's own error handling
    // aborts the same signal, and a still-attached listener would re-send
    // the abort notification for a request that is already gone.
    function detachAbortListener(entry) {
        if (entry && typeof entry.detachAbort === 'function') {
            try { entry.detachAbort(); } catch { /* ignore */ }
            entry.detachAbort = null;
        }
    }

    function handleEntryTimeout(requestId, entry) {
        entry.timeoutTimer = null;
        if (pending.get(requestId) !== entry) return;
        const secondsText = String(Math.round((entry.timeoutMs / 1000) * 10) / 10);
        const err = new DOMException(`No upstream activity for ${secondsText}s (request timed out)`, 'TimeoutError');
        console.warn(`[ws-delivery] request timed out request_id=${requestId} timeout_ms=${entry.timeoutMs}`);
        unsubscribe(requestId, err, entry);
        try {
            if (typeof entry.onTimeout === 'function') entry.onTimeout(requestId);
        } catch (cbErr) {
            console.error('[ws-delivery] onTimeout callback threw:', cbErr);
        }
    }

    function armEntryTimer(requestId, entry) {
        disarmEntryTimer(entry);
        const ms = Number(entry?.timeoutMs);
        if (!Number.isFinite(ms) || ms <= 0) return;
        entry.timeoutTimer = setTimeout(() => handleEntryTimeout(requestId, entry), ms);
        if (typeof entry.timeoutTimer?.unref === 'function') entry.timeoutTimer.unref();
    }

    async function connectOnce() {
        // Coalesce concurrent connect attempts (initial connect + reconnect
        // + forceReconnect can all race). Without this the socket slot `ws`
        // gets overwritten by whichever onopen wins the race, but every
        // socket's onmessage handler stays wired up and delivers frames
        // into the same `pending` Map → chunk duplication.
        if (connectInFlight) return connectInFlight;
        const myGen = ++connectGeneration;
        connectStartedAt = Date.now();
        let rejectAttempt = null;
        const attemptAbortPromise = new Promise((_, reject) => {
            rejectAttempt = reject;
        });
        attemptAbortPromise.catch(() => {});
        abortCurrentConnect = (err) => {
            const rej = rejectAttempt;
            rejectAttempt = null;
            if (rej) rej(err);
        };
        if (Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0) {
            clearConnectTimer();
            connectTimer = setTimeout(() => {
                connectTimer = null;
                if (closed || connectGeneration !== myGen) return;
                console.warn(`[ws-delivery] connect timed out after ${connectTimeoutMs}ms — aborting stalled handshake`);
                abortInFlightConnect('connect-timeout');
            }, connectTimeoutMs);
            if (typeof connectTimer?.unref === 'function') connectTimer.unref();
        }
        const runConnect = (async () => {
            const ticket = await Promise.race([ticketProvider(), attemptAbortPromise]);
            if (closed || connectGeneration !== myGen) {
                throw new Error('ws connect superseded');
            }
            return new Promise((resolve, reject) => {
                const proto = `${TICKET_PROTOCOL_PREFIX}${ticket}`;
                const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
                const socket = new WebSocket(`${wsProto}//${location.host}/api/ws-delivery`, [proto]);
                connectingSocket = socket;
                let settled = false;
                const failHandshake = (err) => {
                    if (settled) return;
                    settled = true;
                    socket.onopen = null;
                    socket.onmessage = null;
                    socket.onerror = null;
                    socket.onclose = null;
                    if (connectGeneration === myGen) clearConnectTimer();
                    if (connectingSocket === socket) connectingSocket = null;
                    reject(err);
                };
                abortCurrentConnect = (err) => {
                    failHandshake(err);
                };
                socket.onopen = () => {
                    if (closed || connectGeneration !== myGen) {
                        socket.onopen = null;
                        socket.onmessage = null;
                        socket.onerror = null;
                        socket.onclose = null;
                        try { socket.close(4001, 'superseded'); } catch { /* ignore */ }
                        failHandshake(new Error('ws connect superseded'));
                        return;
                    }
                    settled = true;
                    clearConnectTimer();
                    if (connectingSocket === socket) connectingSocket = null;
                    abortCurrentConnect = null;
                    ws = socket;
                    noteServerFrame();
                    setupHandlers(socket);
                    startStaleCheck();
                    console.info('[ws-delivery] connected');
                    resolve();
                };
                socket.onerror = (evt) => {
                    // Both used during initial connect (below) AND kept as the
                    // long-lived error listener after onopen — setupHandlers no
                    // longer clobbers this so mid-life protocol errors are logged
                    // instead of silently vanishing.
                    if (!settled) {
                        console.warn('[ws-delivery] connect failed');
                        failHandshake(new Error('ws connection failed'));
                    } else {
                        console.warn('[ws-delivery] socket error', evt?.message || '');
                    }
                };
                socket.onclose = (evt) => {
                    if (!settled) {
                        console.warn(`[ws-delivery] closed before open code=${evt?.code} reason="${evt?.reason || ''}"`);
                        failHandshake(new Error(`ws closed before open (${evt?.code || 0})`));
                        return;
                    }
                    if (ws !== socket) return;
                    ws = null;
                    clearProbeTimer();
                    stopStaleCheck();
                    console.warn(`[ws-delivery] closed code=${evt?.code} reason="${evt?.reason || ''}" wasClean=${evt?.wasClean}`);
                    if (!closed) scheduleReconnect();
                };
            });
        })().finally(() => {
            if (connectGeneration === myGen) {
                clearConnectTimer();
                connectingSocket = null;
                abortCurrentConnect = null;
                connectInFlight = null;
                connectStartedAt = 0;
            }
        });
        connectInFlight = runConnect;
        return runConnect;
    }

    function sendDeliveryAck(socket, msg, entry) {
        if (socket.readyState !== WebSocket.OPEN || typeof msg.seq !== 'number' || msg.seq <= 0) {
            return;
        }
        const frameAttempt = Number(msg.attempt);
        const ackAttempt = entry.attempt ?? (Number.isInteger(frameAttempt) && frameAttempt > 0 ? frameAttempt : null);
        try {
            socket.send(JSON.stringify({
                type: 'ack',
                request_id: msg.request_id,
                seq: msg.seq,
                ...(ackAttempt ? { attempt: ackAttempt } : {}),
                ...(entry.transientSessionId ? { transient_session_id: entry.transientSessionId } : {}),
            }));
        } catch { /* best-effort delivery ack */ }
    }

    function setupHandlers(socket) {
        socket.onmessage = (evt) => {
            noteServerFrame();
            let msg;
            try { msg = JSON.parse(evt.data); } catch { return; }
            // App-level heartbeat: server pings on a fixed cadence, we reply
            // immediately. Handled BEFORE the pending lookup because pings
            // carry no request_id.
            if (msg.type === 'ping') {
                try {
                    socket.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
                } catch { /* socket died mid-reply; onclose will fire */ }
                return;
            }
            if (msg.type === 'pong') {
                return;
            }
            const entry = pending.get(msg.request_id);
            if (!entry) {
                // Late frame for a request_id we've already GC'd (unsubscribed
                // or ended). Log at debug loudness so long-open pages don't
                // fill the console but a real bug (frame for never-subscribed
                // id) still shows up on inspection.
                if (msg.request_id) {
                    console.debug(`[ws-delivery] frame for unknown request_id=${msg.request_id} type=${msg.type}`);
                }
                return;
            }
            if (entry.attempt !== null && msg.attempt != null) {
                const frameAttempt = Number(msg.attempt);
                if (!Number.isInteger(frameAttempt) || frameAttempt !== entry.attempt) {
                    console.debug(`[ws-delivery] ignoring stale attempt frame request_id=${msg.request_id} type=${msg.type} got=${msg.attempt} expected=${entry.attempt}`);
                    return;
                }
            }
            if (msg.type === 'head') {
                if (typeof msg.seq === 'number') {
                    if (msg.seq <= entry.lastSeq && entry.headResolved) return;
                    if (msg.seq > entry.lastSeq) entry.lastSeq = msg.seq;
                }
                // Upstream status/headers passthrough. Resolves the promise
                // proxiedFetch is awaiting so it can construct `new Response`
                // with correct status. Server dispatch contract: always emit
                // head once, immediately after the upstream fetch resolves.
                if (!entry.headResolved) {
                    entry.headResolved = true;
                    const status = Number.isFinite(msg.status) ? Number(msg.status) : 200;
                    const headers = (msg.headers && typeof msg.headers === 'object') ? msg.headers : {};
                    entry.resolveHead({ status, headers });
                }
                armEntryTimer(msg.request_id, entry);
            } else if (msg.type === 'chunk') {
                if (typeof msg.seq === 'number') {
                    if (msg.seq <= entry.lastSeq) return;
                    entry.lastSeq = msg.seq;
                }
                armEntryTimer(msg.request_id, entry);
                // Fallback: if head frame never arrived (dispatch bug / very
                // old server), resolve with 200 so the caller doesn't hang.
                if (!entry.headResolved) {
                    entry.headResolved = true;
                    entry.resolveHead({ status: 200, headers: {} });
                }
                const bytes = Uint8Array.from(atob(msg.data), c => c.charCodeAt(0));
                try { entry.controller.enqueue(bytes); } catch { /* ignore */ }
            } else if (msg.type === 'meta') {
                if (typeof msg.seq === 'number') {
                    if (msg.seq <= entry.lastSeq) return;
                    entry.lastSeq = msg.seq;
                }
                armEntryTimer(msg.request_id, entry);
                const incoming = (msg.meta && typeof msg.meta === 'object') ? msg.meta : {};
                entry.meta = { ...(entry.meta || {}), ...incoming };
                if (typeof entry.onMeta === 'function') {
                    try { entry.onMeta({ ...entry.meta }); } catch (cbErr) {
                        console.error('[ws-delivery] onMeta callback threw:', cbErr);
                    }
                }
            } else if (msg.type === 'end') {
                disarmEntryTimer(entry);
                detachAbortListener(entry);
                if (typeof msg.seq === 'number') entry.lastSeq = msg.seq;
                if (!entry.headResolved) {
                    entry.headResolved = true;
                    entry.resolveHead({ status: 200, headers: {} });
                }
                try { entry.controller.close(); } catch { /* ignore */ }
                pending.delete(msg.request_id);
                entry.onSettle?.();
                sendDeliveryAck(socket, msg, entry);
            } else if (msg.type === 'error') {
                disarmEntryTimer(entry);
                detachAbortListener(entry);
                // Explicit server-side abort (request inspector). This must
                // be a real AbortError, not a plain Error: request-retry.js
                // only short-circuits on `name === 'AbortError'` / `code ===
                // 20`, and a generic error would be retried as a network
                // failure. Pre-head, reject headPromise so withRetry never
                // sees a retriable 5xx Response.
                if (msg.code === 'aborted') {
                    const abortErr = new DOMException(msg.message || 'Aborted', 'AbortError');
                    entry.terminalError = abortErr;
                    if (!entry.headResolved) {
                        entry.headResolved = true;
                        entry.rejectHead(abortErr);
                    }
                    try { entry.controller.error(abortErr); } catch { /* ignore */ }
                    pending.delete(msg.request_id);
                    entry.onSettle?.();
                    sendDeliveryAck(socket, msg, entry);
                    if (typeof entry.onServerAbort === 'function') {
                        try { entry.onServerAbort(msg.request_id, msg); } catch (cbErr) {
                            console.error('[ws-delivery] onServerAbort callback threw:', cbErr);
                        }
                    }
                    return;
                }
                // Replay buffer was released after server persisted the reply
                // to chat storage. Surface as a tagged AbortError so retry loops
                // never duplicate the generation, and notify the page to finalize
                // the recovered message cleanly.
                if (msg.code === 'replay_persisted') {
                    const persistedErr = new DOMException(
                        msg.message || 'Generation completed and persisted on server',
                        'AbortError',
                    );
                    persistedErr.lukerReplayPersisted = true;
                    entry.terminalError = persistedErr;
                    if (!entry.headResolved) {
                        entry.headResolved = true;
                        entry.rejectHead(persistedErr);
                    }
                    try { entry.controller.error(persistedErr); } catch { /* ignore */ }
                    pending.delete(msg.request_id);
                    entry.onSettle?.();
                    if (typeof entry.onReplayPersisted === 'function') {
                        try { entry.onReplayPersisted(msg.request_id, msg); } catch (cbErr) {
                            console.error('[ws-delivery] onReplayPersisted callback threw:', cbErr);
                        }
                    }
                    return;
                }
                // Replay buffer was released/evicted without server persistence
                // (e.g. already ACKed or evicted). Mark non-retriable so
                // withProfileRetry never replays the whole generation request.
                if (msg.code === 'replay_unavailable') {
                    const unavailableErr = new Error(msg.message || 'Generation replay buffer is no longer available.');
                    unavailableErr.code = 'replay_unavailable';
                    unavailableErr.nonRetryable = true;
                    entry.terminalError = unavailableErr;
                    if (!entry.headResolved) {
                        entry.headResolved = true;
                        entry.rejectHead(unavailableErr);
                    }
                    try { entry.controller.error(unavailableErr); } catch { /* ignore */ }
                    pending.delete(msg.request_id);
                    entry.onSettle?.();
                    return;
                }
                // Task missing or evicted on the server. Reject explicitly as
                // non-retryable instead of synthesizing HTTP 502 so retry
                // wrappers never replay an evicted or already-reaped request.
                if (msg.code === 'not_found') {
                    const notFoundErr = new Error(msg.message || 'Generation task not found.');
                    notFoundErr.code = 'not_found';
                    notFoundErr.nonRetryable = true;
                    entry.terminalError = notFoundErr;
                    if (!entry.headResolved) {
                        entry.headResolved = true;
                        entry.rejectHead(notFoundErr);
                    }
                    try { entry.controller.error(notFoundErr); } catch { /* ignore */ }
                    pending.delete(msg.request_id);
                    entry.onSettle?.();
                    return;
                }
                // Structured error frame from dispatch (thrown Error path).
                // If head hasn't resolved, surface as HTTP 502 with the
                // legacy handler's JSON error body so every backend client
                // (chat-completion, kobold, text-generation) can parse the
                // message and show the user-visible failure. If head already
                // resolved (error mid-stream), error the caller's stream so
                // `for await response.body` throws.
                if (!entry.headResolved) {
                    entry.headResolved = true;
                    const errMsg = msg.message || msg.code || 'ws delivery error';
                    const body = JSON.stringify({ error: { message: errMsg } });
                    entry.resolveHead({ status: 502, headers: { 'content-type': 'application/json' } });
                    try { entry.controller.enqueue(new TextEncoder().encode(body)); } catch { /* ignore */ }
                    try { entry.controller.close(); } catch { /* ignore */ }
                } else {
                    const streamErr = new Error(msg.message || msg.code || 'ws delivery error');
                    entry.terminalError = streamErr;
                    try { entry.controller.error(streamErr); } catch { /* ignore */ }
                }
                pending.delete(msg.request_id);
                entry.onSettle?.();
                sendDeliveryAck(socket, msg, entry);
            }
        };
        // NOTE: onclose and onerror are intentionally NOT re-installed here.
        // connectOnce() attaches them and they remain active for the whole
        // socket lifetime, so mid-life errors and closes reach the same
        // logging + reconnect path as connect-time ones.
    }

    function flushPendingPersistAcks() {
        if (closed || !ws || ws.readyState !== WebSocket.OPEN || pendingPersistAcks.size === 0) {
            return;
        }
        for (const [requestId, ackEntry] of [...pendingPersistAcks.entries()]) {
            if (closed || !ws || ws.readyState !== WebSocket.OPEN) break;
            try {
                ws.send(JSON.stringify({
                    type: 'ack_persist',
                    request_id: requestId,
                    ...(ackEntry?.attempt ? { attempt: ackEntry.attempt } : {}),
                }));
                pendingPersistAcks.delete(requestId);
            } catch {
                break;
            }
        }
    }

    function flushOpenSocketState() {
        if (closed || !ws || ws.readyState !== WebSocket.OPEN) {
            return;
        }
        // Re-subscribe / resume all pending. Always use `resume` with
        // `from_seq >= 1` so the server replays any events that were
        // emitted (and lost) while disconnected or before initial connect.
        // Bare `subscribe` is live-only on the server and would miss the
        // head/first-chunk frame if it landed before the socket opened.
        for (const [requestId, entry] of pending.entries()) {
            if (closed || !ws || ws.readyState !== WebSocket.OPEN) break;
            const fromSeq = entry.lastSeq > 0 ? entry.lastSeq + 1 : 1;
            console.info(`[ws-delivery] resume request_id=${requestId} from_seq=${fromSeq}`);
            ws.send(JSON.stringify({
                type: 'resume',
                request_id: requestId,
                from_seq: fromSeq,
                ...(entry.attempt ? { attempt: entry.attempt } : {}),
                ...(entry.transientSessionId ? { transient_session_id: entry.transientSessionId } : {}),
            }));
        }
        for (const [requestId, deferEntry] of deferredPersists.entries()) {
            if (closed || !ws || ws.readyState !== WebSocket.OPEN) break;
            ws.send(JSON.stringify({
                type: 'defer_persist',
                request_id: requestId,
                ...(deferEntry.attempt ? { attempt: deferEntry.attempt } : {}),
            }));
        }
        flushPendingPersistAcks();
    }

    function scheduleReconnect() {
        // Idempotent: any reconnect trigger source (socket.onclose /
        // forceReconnect from `online` / `visibilitychange:visible` /
        // stale-check → close → onclose cascade) can call this. Skip if a
        // timer is already scheduled or a connect is in flight — otherwise
        // we open one WebSocket per trigger, each sends resume for every
        // pending request, server registers N callbacks per job, and every
        // chunk fans out N times → `text += replyDelta` triplicates
        // streaming text (`"你你你好好好"` bug).
        if (closed) return;
        if (ws && ws.readyState === WebSocket.OPEN) return;
        if (reconnectTimer || connectInFlight) return;
        reconnectTimer = setTimeout(async () => {
            reconnectTimer = null;
            if (closed) return;
            if (ws && ws.readyState === WebSocket.OPEN) return;
            try {
                await connectOnce();
                flushOpenSocketState();
            } catch (err) {
                console.warn('[ws-delivery] reconnect failed, retrying:', err?.message || err);
                scheduleReconnect();
            }
        }, reconnectBackoffMs);
        if (typeof reconnectTimer?.unref === 'function') reconnectTimer.unref();
    }

    // Force a reconnect from outside the socket lifecycle (visibilitychange /
    // online events). Idempotent: if the socket is already dead/closing, the
    // scheduled reconnect will pick up; if it's alive, we tear it so onclose
    // fires and reconnect runs the resume loop with pending intact.
    function forceReconnect(reason) {
        if (closed) return;
        if (ws) {
            console.info(`[ws-delivery] force reconnect: ${reason}`);
            detachSocketAndReconnect(reason, 4001);
        } else if (connectInFlight) {
            const connectAge = connectStartedAt > 0 ? Date.now() - connectStartedAt : 0;
            if (connectAge >= connectStaleForForceMs) {
                console.warn(`[ws-delivery] aborting stalled connect (${connectAge}ms): ${reason}`);
                abortInFlightConnect(reason);
                scheduleReconnect();
            }
        } else {
            // No live socket and none in-flight — kick off a reconnect
            // immediately instead of waiting for the next backoff tick.
            console.info(`[ws-delivery] force reconnect (no live socket): ${reason}`);
            scheduleReconnect();
        }
    }

    function subscribeInternal(requestId, initialHeaders, fromSeq, options = {}) {
        let controller;
        let entry = null;
        const stream = new ReadableStream({
            start(c) { controller = c; },
            cancel() {
                if (!entry || pending.get(requestId) !== entry) return;
                unsubscribe(requestId, null, entry);
            },
        });
        // headPromise resolves with upstream {status, headers} from the
        // dispatch's `head` frame. proxiedFetch awaits this before
        // constructing `new Response` so the caller sees the real upstream
        // status (401/429/500/etc), not a synthetic 200. See setupHandlers
        // for fallbacks when head never arrives.
        // Rejected (via `rejectHead` on the entry) when unsubscribe/close
        // fires before any head/chunk/end/error frame arrives. Without
        // that reject, the caller's `await headPromise` hangs forever;
        // if the caller is a fire-and-forget async chain (e.g. a jQuery
        // `async` click handler), V8 GCs the whole continuation and any
        // `finally` in the chain — including mutex/lock resets — never
        // runs.
        let resolveHead;
        let rejectHead;
        const headPromise = new Promise((res, rej) => { resolveHead = res; rejectHead = rej; });
        const transientSessionId = typeof options.transientSessionId === 'string' && options.transientSessionId.trim()
            ? options.transientSessionId.trim()
            : undefined;
        const parsedAttempt = Number(options.attempt);
        const attempt = Number.isInteger(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : null;
        entry = {
            controller,
            lastSeq: fromSeq > 0 ? fromSeq - 1 : 0,
            initialHeaders,
            transientSessionId,
            attempt,
            terminalError: null,
            resolveHead,
            rejectHead,
            headResolved: false,
            timeoutMs: Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
                ? Math.floor(Number(options.timeoutMs))
                : 0,
            onTimeout: typeof options.onTimeout === 'function' ? options.onTimeout : null,
            // Fired when the server terminates the request with an explicit
            // abort frame (`code: 'aborted'`). The caller uses this to abort
            // its own AbortController so retry / auto-continue paths see a
            // user-style stop, not a retriable transport failure.
            onServerAbort: typeof options.onServerAbort === 'function' ? options.onServerAbort : null,
            onReplayPersisted: typeof options.onReplayPersisted === 'function' ? options.onReplayPersisted : null,
            onMeta: typeof options.onMeta === 'function' ? options.onMeta : null,
            onSettle: typeof options.onSettle === 'function' ? options.onSettle : null,
            meta: null,
            timeoutTimer: null,
            detachAbort: null,
        };
        // Register the new entry BEFORE settling any superseded attempt so a
        // re-entrant unsubscribe inside previousEntry.onSettle cannot touch us.
        const previousEntry = pending.get(requestId);
        pending.set(requestId, entry);
        if (previousEntry && previousEntry !== entry) {
            disarmEntryTimer(previousEntry);
            detachAbortListener(previousEntry);
            if (!previousEntry.headResolved) {
                previousEntry.headResolved = true;
                previousEntry.rejectHead(new DOMException('ws-delivery: subscription superseded', 'AbortError'));
            }
            try { previousEntry.controller?.close(); } catch { /* ignore */ }
            previousEntry.onSettle?.();
        }
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(fromSeq > 0
                ? {
                    type: 'resume',
                    request_id: requestId,
                    from_seq: fromSeq,
                    ...(attempt ? { attempt } : {}),
                    ...(transientSessionId ? { transient_session_id: transientSessionId } : {}),
                }
                : {
                    type: 'subscribe',
                    request_id: requestId,
                    ...(attempt ? { attempt } : {}),
                    ...(transientSessionId ? { transient_session_id: transientSessionId } : {}),
                }));
        } else {
            // Queued: pending is populated so reconnect's resume loop will
            // pick this up. Log so a hung request in this state is diagnosable.
            console.warn(`[ws-delivery] subscribe queued (ws not open, readyState=${ws?.readyState ?? 'null'}) request_id=${requestId}`);
        }
        armEntryTimer(requestId, entry);
        // Wire the caller-supplied AbortSignal here (not in proxiedFetch) so
        // the listener is owned by the entry and removed on every teardown
        // path. A timeout already unsubscribed the entry; without detaching,
        // the caller's later `abortController.abort()` in its own error
        // handler fires this listener again and re-sends the abort
        // notification (duplicate `POST /api/generation/:id/abort`).
        const callerSignal = options.signal;
        if (callerSignal && typeof callerSignal.addEventListener === 'function') {
            const onAbort = () => {
                if (pending.get(requestId) !== entry) return;
                const abortErr = new DOMException('The user aborted a request.', 'AbortError');
                unsubscribe(requestId, abortErr, entry);
                if (typeof options.onAbort === 'function') {
                    try { options.onAbort(requestId); } catch (cbErr) {
                        console.error('[ws-delivery] onAbort callback threw:', cbErr);
                    }
                }
            };
            if (callerSignal.aborted) {
                onAbort();
            } else {
                callerSignal.addEventListener('abort', onAbort, { once: true });
                entry.detachAbort = () => callerSignal.removeEventListener('abort', onAbort);
            }
        }
        return {
            stream,
            headPromise,
            getTerminalError: () => entry.terminalError,
            unsubscribe: (reason) => unsubscribe(requestId, reason, entry),
        };
    }

    function unsubscribe(requestId, reason = null, expectedEntry = null) {
        const entry = pending.get(requestId);
        if (expectedEntry && entry !== expectedEntry) {
            disarmEntryTimer(expectedEntry);
            detachAbortListener(expectedEntry);
            return;
        }
        disarmEntryTimer(entry);
        detachAbortListener(entry);
        if (ws && ws.readyState === WebSocket.OPEN) {
            try {
                ws.send(JSON.stringify({
                    type: 'unsubscribe',
                    request_id: requestId,
                    ...(entry?.attempt ? { attempt: entry.attempt } : {}),
                }));
            } catch { /* ignore */ }
        }
        if (entry) {
            // Reject headPromise if it never resolved, so a caller doing
            // `await headPromise` (proxiedFetch) throws instead of hanging.
            // A hung await leaves the whole async chain orphaned; V8 then
            // GCs the continuation and any downstream `finally` (e.g.
            // SimpleMutex.isBusy reset) is silently skipped.
            if (!entry.headResolved) {
                entry.headResolved = true;
                const err = reason instanceof Error || (reason && typeof reason.message === 'string')
                    ? reason
                    : new Error('ws-delivery: subscription cancelled before head');
                entry.rejectHead(err);
            }
            // Terminate the caller's ReadableStream so any pending
            // `reader.read()` resolves. Without this, callers looping on
            // `for await (const chunk of response.body)` hang forever after
            // an abort. `controller.error` propagates as AbortError-shaped
            // exception; `controller.close` is used when the caller is
            // shutting down cleanly (no explicit reason).
            if (entry.controller) {
                try {
                    if (reason instanceof Error || (reason && typeof reason.message === 'string')) {
                        entry.terminalError = reason;
                        entry.controller.error(reason);
                    } else {
                        entry.controller.close();
                    }
                } catch { /* controller may already be closed */ }
            }
        }
        pending.delete(requestId);
        entry?.onSettle?.();
    }

    return {
        async connect(provider) {
            ticketProvider = provider;
            try {
                await connectOnce();
                flushOpenSocketState();
            } catch (err) {
                // Keep retrying in the background even if the initial handshake
                // fails or hits connectTimeoutMs (which detaches socket.onclose).
                if (!closed) {
                    scheduleReconnect();
                }
                throw err;
            }
        },
        subscribe(requestId, initialHeaders, options = {}) {
            // Always request replay from seq 1 to avoid a race: server-side
            // runLukerDispatch uses setImmediate, so dispatch may begin (and
            // events accumulate) before the client's WS subscribe arrives.
            // Bare `subscribe` is live-only and would drop those early events;
            // `resume {from_seq: 1}` replays from the start of the stream.
            return subscribeInternal(requestId, initialHeaders || {}, 1, options);
        },
        resume(requestId, fromSeq, options = {}) {
            return subscribeInternal(requestId, {}, fromSeq, options);
        },
        deferPersist(requestId, options = {}) {
            const id = String(requestId || '').trim();
            if (!id || closed) return;
            const parsedAttempt = Number(options?.attempt);
            const attempt = Number.isInteger(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : null;
            const existing = deferredPersists.get(id);
            if (existing) {
                existing.refCount += 1;
                if (attempt !== null) {
                    existing.attempt = attempt;
                }
                return;
            }
            deferredPersists.set(id, { attempt, refCount: 1 });
            if (ws && ws.readyState === WebSocket.OPEN) {
                try {
                    ws.send(JSON.stringify({
                        type: 'defer_persist',
                        request_id: id,
                        ...(attempt ? { attempt } : {}),
                    }));
                } catch { /* reconnect will re-send active deferrals */ }
            }
        },
        releasePersistDeferral(requestId) {
            const id = String(requestId || '').trim();
            if (!id) return;
            const existing = deferredPersists.get(id);
            if (!existing) return;
            existing.refCount -= 1;
            if (existing.refCount > 0) return;
            deferredPersists.delete(id);
            if (!closed && ws && ws.readyState === WebSocket.OPEN) {
                try {
                    ws.send(JSON.stringify({
                        type: 'resume_persist',
                        request_id: id,
                        ...(existing.attempt ? { attempt: existing.attempt } : {}),
                    }));
                } catch { /* server restores timer on socket close */ }
            }
        },
        ackPersist(requestId, options = {}) {
            const id = String(requestId || '').trim();
            if (!id || closed) return;
            const parsedAttempt = Number(options?.attempt);
            const explicitAttempt = Number.isInteger(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : null;
            const deferredEntry = deferredPersists.get(id);
            deferredPersists.delete(id);
            const attempt = explicitAttempt ?? deferredEntry?.attempt ?? pendingPersistAcks.get(id)?.attempt ?? null;
            if (ws && ws.readyState === WebSocket.OPEN) {
                try {
                    ws.send(JSON.stringify({
                        type: 'ack_persist',
                        request_id: id,
                        ...(attempt ? { attempt } : {}),
                    }));
                    pendingPersistAcks.delete(id);
                    return;
                } catch { /* queue below for reconnect flush */ }
            }
            pendingPersistAcks.set(id, { attempt });
        },
        isConnected() { return ws !== null && ws.readyState === WebSocket.OPEN; },
        // Exposed so page-lifecycle hooks (visibilitychange/online, installed
        // by installLifecycleHooks below) can force a reconnect when they
        // detect the tab just came out of a background/offline state where
        // the WS may have died silently.
        forceReconnect,
        probeConnection,
        close() {
            closed = true;
            clearProbeTimer();
            abortInFlightConnect('closed');
            stopStaleCheck();
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            if (ws) {
                ws.onopen = null;
                ws.onmessage = null;
                ws.onerror = null;
                ws.onclose = null;
                try { ws.close(); } catch { /* already closed */ }
                ws = null;
            }
            // Settle every pending entry before clearing the map. Otherwise
            // callers still `await`ing headPromise / reader.read() hang
            // forever, orphaning their async chains (see unsubscribe).
            for (const entry of pending.values()) {
                disarmEntryTimer(entry);
                detachAbortListener(entry);
                const closedErr = new Error('ws-delivery: closed');
                entry.terminalError = closedErr;
                if (!entry.headResolved) {
                    entry.headResolved = true;
                    entry.rejectHead(closedErr);
                }
                if (entry.controller) {
                    try { entry.controller.error(closedErr); } catch { /* ignore */ }
                }
                entry.onSettle?.();
            }
            pending.clear();
            deferredPersists.clear();
            pendingPersistAcks.clear();
        },
    };
}

/**
 * Install browser page-lifecycle hooks that force a reconnect when the tab
 * returns to visible state (was backgrounded, may have been discarded /
 * suspended) or when the network comes back online. These are the classic
 * scenarios where the WS TCP dies silently and neither browser onclose nor
 * OS TCP keepalive notices for minutes to hours; page-lifecycle events give
 * us a deterministic reconnect trigger instead of waiting for the stale-check
 * timer window (see CLIENT_STALE_THRESHOLD_MS) to expire.
 *
 * Called from public/script.js after createLukerDelivery + connect.
 *
 * @param {ReturnType<createLukerDelivery>} delivery
 * @returns {() => void} Disposer that removes both listeners.
 */
export function installLifecycleHooks(delivery) {
    const onVisibilityChange = () => {
        if (document.visibilityState !== 'visible') return;
        if (delivery.isConnected()) {
            // A socket returning from background suspend often still reports
            // readyState === OPEN while its underlying TCP is half-open. Send
            // a lightweight ping probe so live sockets stay untouched while
            // zombies reconnect within seconds instead of waiting 90s.
            delivery.probeConnection?.('visibilitychange:visible');
            return;
        }
        delivery.forceReconnect('visibilitychange:visible');
    };
    const onOnline = () => {
        delivery.forceReconnect('online');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);
    return () => {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('online', onOnline);
    };
}

export const PROXY_PATTERNS = [
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
    '/api/backends/kobold/generate',
    '/api/novelai/generate',
    '/api/google/generate-image',
    '/api/openai/generate-image',
    '/api/openrouter/image/generate',
    '/api/sd/generate',
    '/api/sd/chat-image/generate',
    '/api/sd/comfy/generate',
    '/api/sd/drawthings/generate',
    '/api/sd/together/generate',
    '/api/sd/pollinations/generate',
    '/api/sd/stability/generate',
    '/api/sd/comfyrunpod/generate',
    '/api/sd/sdcpp/generate',
    '/api/sd/huggingface/generate',
    '/api/sd/electronhub/generate',
    '/api/sd/chutes/generate',
    '/api/sd/nanogpt/generate',
    '/api/sd/bfl/generate',
    '/api/sd/falai/generate',
    '/api/sd/xai/generate',
    '/api/sd/aimlapi/generate-image',
    '/api/sd/zai/generate',
    '/api/sd/workersai/generate',
    '/api/sd/custom-openai/generate',
    '/api/sd/minimax/generate',
];

function isRequestLike(input) {
    return Boolean(input && typeof input === 'object' && typeof input.url === 'string');
}

function extractInputUrl(input) {
    if (typeof input === 'string') return input;
    if (isRequestLike(input)) return input.url;
    if (input && typeof input === 'object' && typeof input.href === 'string') return input.href;
    return String(input || '');
}

function normalizeHeadersToObject(rawHeaders) {
    const out = {};
    if (!rawHeaders) return out;
    if (Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
            if (!Array.isArray(pair) || pair.length < 2) continue;
            out[String(pair[0])] = String(pair[1]);
        }
        return out;
    }
    if (typeof rawHeaders.entries === 'function') {
        for (const [key, value] of rawHeaders.entries()) {
            out[String(key)] = String(value);
        }
        return out;
    }
    if (typeof rawHeaders.forEach === 'function') {
        rawHeaders.forEach((value, key) => {
            out[String(key)] = String(value);
        });
        return out;
    }
    if (typeof rawHeaders === 'object') {
        for (const [key, value] of Object.entries(rawHeaders)) {
            if (value === undefined) continue;
            out[String(key)] = String(value);
        }
    }
    return out;
}

function mergeHeadersCaseInsensitive(baseHeaders, overrideHeaders) {
    const merged = {};
    const keyByLower = new Map();
    const apply = (entries) => {
        for (const [key, value] of Object.entries(entries)) {
            const lower = String(key).toLowerCase();
            const prevKey = keyByLower.get(lower);
            if (prevKey && prevKey !== key) {
                delete merged[prevKey];
            }
            keyByLower.set(lower, key);
            merged[key] = value;
        }
    };
    apply(normalizeHeadersToObject(baseHeaders));
    apply(normalizeHeadersToObject(overrideHeaders));
    return merged;
}

function defaultShouldProxy(input) {
    const s = extractInputUrl(input);
    return PROXY_PATTERNS.some(p => s.includes(p));
}

const RESPONSE_BODY_CONSUMER_METHODS = ['json', 'text', 'arrayBuffer', 'blob', 'bytes'];

// Chromium/Blink Response body consumers (.json(), .text(), etc.) discard
// ReadableStream controller.error(err) and reject with a generic
// TypeError("Failed to fetch"), stripping .code, .nonRetryable, AbortError,
// and lukerReplayPersisted. Wrap each consumer method and .clone() so stream
// terminal errors are preserved intact while clean-close errors (e.g., JSON
// SyntaxError when terminalError is null) pass through untouched.
function attachStreamErrorPreservation(response, getTerminalError) {
    if (!response || typeof response !== 'object' || typeof getTerminalError !== 'function') {
        return response;
    }
    for (const method of RESPONSE_BODY_CONSUMER_METHODS) {
        const orig = response[method];
        if (typeof orig !== 'function') continue;
        Object.defineProperty(response, method, {
            configurable: true,
            writable: true,
            async value(...args) {
                try {
                    return await orig.apply(this, args);
                } catch (err) {
                    const terminalErr = getTerminalError();
                    if (terminalErr && err !== terminalErr) {
                        throw terminalErr;
                    }
                    throw err;
                }
            },
        });
    }
    if (typeof response.clone === 'function') {
        const origClone = response.clone;
        Object.defineProperty(response, 'clone', {
            configurable: true,
            writable: true,
            value(...args) {
                return attachStreamErrorPreservation(origClone.apply(this, args), getTerminalError);
            },
        });
    }
    return response;
}

export function installFetchProxy(delivery, options = {}) {
    // Default target = top window; iframe callers pass `iframe.contentWindow`
    // so the proxy lands in the iframe's realm. Script runtimes that sandbox
    // user scripts inside their own same-origin iframe leave that iframe's
    // `window.fetch` unproxied, so calls to `/api/backends/*/generate` from
    // those scripts hit the runner's immediate `{}` body and never subscribe
    // to the WS delivery — see installFetchProxyForAllIframes below for the
    // iframe lifecycle driver.
    const targetWindow = options.targetWindow || window;

    // Idempotency: re-install on the same window is a no-op that returns the
    // existing disposer. The iframe-lifecycle driver re-invokes this on every
    // `iframe.load` (to survive navigate/reload resetting `contentWindow.fetch`)
    // and needs the second/third call to short-circuit instead of stacking
    // wrappers around our own proxiedFetch.
    if (targetWindow.__lukerFetchProxyDisposer) return targetWindow.__lukerFetchProxyDisposer;

    // Rebind `Response` to the target realm. Without this, `new Response(...)`
    // constructs a parent-realm Response returned to iframe consumers, so
    // `response instanceof Response` inside the iframe evaluates to `false`
    // (iframe.Response !== parent.Response). Header normalization uses duck
    // typing (`.entries` / `.forEach`) so cross-realm Headers and Request
    // instances work seamlessly without `instanceof` checks.
    const { Response } = targetWindow;

    const shouldProxy = options.shouldProxy || defaultShouldProxy;
    const earlyBridge = !options.originalFetch
        && targetWindow.__lukerEarlyFetchBridge
        && typeof targetWindow.__lukerEarlyFetchBridge.nativeFetch === 'function'
        && typeof targetWindow.__lukerEarlyFetchBridge.setDelegate === 'function'
        ? targetWindow.__lukerEarlyFetchBridge
        : null;
    const originalFetch = options.originalFetch
        || (earlyBridge ? earlyBridge.nativeFetch : targetWindow.fetch.bind(targetWindow));
    // Optional headers provider so out-of-band POSTs (like /abort) carry the
    // same CSRF/session headers the SPA uses for normal requests. Without
    // this, `/api/generation/:id/abort` fails CSRF middleware with 403 and
    // the server never learns to stop upstream generation.
    const getExtraHeaders = typeof options.getExtraHeaders === 'function'
        ? options.getExtraHeaders
        : () => ({});

    // Fire-and-forget POST to notify the server that a proxied generation
    // was aborted client-side. The server endpoint may not exist yet; any
    // error (404, network) is swallowed so aborts remain best-effort.
    function sendAbortNotification(requestId, transientSessionId, attempt = '', { preAbort = false } = {}) {
        try {
            const p = originalFetch(`/api/generation/${encodeURIComponent(requestId)}/abort`, {
                method: 'POST',
                headers: {
                    ...getExtraHeaders(),
                    'x-luker-request-id': requestId,
                    ...(attempt ? { 'x-luker-generation-attempt': String(attempt) } : {}),
                    ...(preAbort ? { 'x-luker-pre-abort': '1' } : {}),
                    ...(transientSessionId ? { [TRANSIENT_SESSION_HEADER]: transientSessionId } : {}),
                },
            });
            if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
            // ignore
        }
    }

    async function proxiedFetch(input, init) {
        const requestLike = isRequestLike(input);
        const targetUrl = extractInputUrl(input);
        if (!shouldProxy(requestLike ? targetUrl : input)) return originalFetch(input, init);
        // Duck-typed header normalization preserves cross-iframe Headers and
        // Request.headers without relying on `instanceof Headers`; init.headers
        // overrides Request.headers case-insensitively per the Fetch spec.
        const normalizedHeaders = mergeHeadersCaseInsensitive(
            requestLike ? input.headers : null,
            init?.headers,
        );
        const transientSessionId = readTransientSessionHeader(normalizedHeaders);
        const callerHeaderRequestId = readHeaderCaseInsensitive(normalizedHeaders, RESPONSE_META_REQUEST_ID_HEADER);
        const callerSignal = init?.signal ?? (requestLike ? input.signal : undefined);
        if (callerSignal?.aborted) {
            throw new DOMException('The user aborted a request.', 'AbortError');
        }
        // Extract request body from init or duck-typed Request so JSON
        // correlation metadata is parsed and originalFetch receives the intact
        // body even for cross-realm Request instances.
        let effectiveBody = init && init.body !== undefined ? init.body : undefined;
        if (effectiveBody === undefined && requestLike) {
            const effectiveMethod = String(init?.method || input.method || 'GET').toUpperCase();
            if (effectiveMethod !== 'GET' && effectiveMethod !== 'HEAD') {
                if (typeof input.body === 'string') {
                    effectiveBody = input.body;
                } else if (input.body !== null && input.body !== undefined) {
                    const source = typeof input.clone === 'function' ? input.clone() : input;
                    const contentType = String(readHeaderCaseInsensitive(normalizedHeaders, 'content-type') || '').toLowerCase();
                    if ((contentType.includes('multipart/form-data') || contentType.includes('application/octet-stream'))
                        && typeof source.arrayBuffer === 'function') {
                        effectiveBody = await source.arrayBuffer();
                    } else if (typeof source.text === 'function') {
                        effectiveBody = await source.text();
                    } else {
                        effectiveBody = input.body;
                    }
                }
            }
        }
        // Client-provided request id: reuse body.luker_generation.job_id when
        // caller pre-generated one, else caller's x-luker-request-id header,
        // else mint a fresh uuid and let the server echo it via
        // x-luker-generation-id.
        let bodyJobId = '';
        let requestTimeoutMs = 0;
        let isStreamRequest = false;
        try {
            if (typeof effectiveBody === 'string') {
                const parsed = JSON.parse(effectiveBody);
                isStreamRequest = Boolean(parsed?.stream || parsed?.streaming);
                bodyJobId = String(parsed?.luker_generation?.job_id || '').trim();
                const bodyTimeout = Number(parsed?.luker_generation?.request_timeout_ms);
                if (!transientSessionId && Number.isFinite(bodyTimeout) && bodyTimeout > 0) {
                    requestTimeoutMs = Math.floor(bodyTimeout);
                }
            }
        } catch { /* body not JSON or unparseable — keep caller header or minted uuid */ }
        const clientCorrelationId = bodyJobId || callerHeaderRequestId || '';
        let requestId = clientCorrelationId || uuidv4();
        const sanitizedHeaders = {};
        for (const [key, value] of Object.entries(normalizedHeaders)) {
            if (String(key).toLowerCase() !== RESPONSE_META_REQUEST_ID_HEADER) {
                sanitizedHeaders[key] = value;
            }
        }
        const headers = { ...sanitizedHeaders, [RESPONSE_META_REQUEST_ID_HEADER]: requestId };
        let preSubscribeAborted = false;
        let detachPreSubscribeAbort = null;
        if (callerSignal && typeof callerSignal.addEventListener === 'function') {
            const onPreSubscribeAbort = () => {
                preSubscribeAborted = true;
                sendAbortNotification(requestId, transientSessionId, '', { preAbort: true });
            };
            callerSignal.addEventListener('abort', onPreSubscribeAbort, { once: true });
            detachPreSubscribeAbort = () => callerSignal.removeEventListener('abort', onPreSubscribeAbort);
        }
        let forwardedInit;
        if (requestLike) {
            const baseInit = {};
            for (const field of ['method', 'credentials', 'cache', 'mode', 'redirect', 'referrer', 'referrerPolicy', 'integrity', 'keepalive']) {
                if (input[field] !== undefined) {
                    baseInit[field] = input[field];
                }
            }
            forwardedInit = {
                ...baseInit,
                ...(init || {}),
                headers,
                ...(callerSignal ? { signal: callerSignal } : {}),
                ...(effectiveBody !== undefined ? { body: effectiveBody } : {}),
            };
        } else {
            forwardedInit = { ...(init || {}), headers };
        }
        let httpResp;
        try {
            httpResp = await originalFetch(requestLike ? targetUrl : input, forwardedInit);
            if (!httpResp.ok) return httpResp;
            try { await httpResp.clone().json(); } catch { /* body may be empty */ }
        } finally {
            detachPreSubscribeAbort?.();
            detachPreSubscribeAbort = null;
        }
        // Server echoes the actual job id via header — take it as source of
        // truth in case body id / header id / server-mint disagree.
        const initialRequestId = requestId;
        const serverJobId = httpResp.headers.get('x-luker-generation-id');
        if (serverJobId && serverJobId !== requestId) {
            requestId = serverJobId;
        }
        const serverAttempt = String(httpResp.headers.get('x-luker-generation-attempt') || '').trim();
        if (preSubscribeAborted || callerSignal?.aborted) {
            if (!preSubscribeAborted || requestId !== initialRequestId) {
                sendAbortNotification(requestId, transientSessionId, serverAttempt, { preAbort: !serverAttempt });
            }
            throw new DOMException('The user aborted a request.', 'AbortError');
        }
        const parsedAttempt = Number(serverAttempt);
        const attemptNumber = Number.isInteger(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : undefined;
        const initialHeaders = {};
        httpResp.headers.forEach((v, k) => {
            if (k.toLowerCase().startsWith('x-luker-')) initialHeaders[k] = v;
        });
        const metaSlot = {
            latest: null,
            listeners: new Set(),
        };
        const metaKeys = new Set([requestId]);
        if (clientCorrelationId && clientCorrelationId !== requestId) {
            metaKeys.add(clientCorrelationId);
        }
        let metaCleanupTimer = null;
        const scheduleMetaCleanup = () => {
            if (metaCleanupTimer) return;
            metaCleanupTimer = setTimeout(() => {
                metaCleanupTimer = null;
                for (const key of metaKeys) {
                    if (responseMetaByRequestId.get(key) === metaSlot) {
                        responseMetaByRequestId.delete(key);
                    }
                }
            }, SETTLED_META_RETENTION_MS);
            if (typeof metaCleanupTimer?.unref === 'function') metaCleanupTimer.unref();
        };
        for (const key of metaKeys) {
            responseMetaByRequestId.set(key, metaSlot);
        }
        const { stream, headPromise, getTerminalError } = delivery.subscribe(requestId, initialHeaders, {
            transientSessionId,
            ...(attemptNumber !== undefined ? { attempt: attemptNumber } : {}),
            timeoutMs: requestTimeoutMs,
            onTimeout: () => sendAbortNotification(requestId, transientSessionId, serverAttempt),
            // Caller-supplied AbortSignal is wired inside the delivery so the
            // listener is removed on every entry teardown (unsubscribe / end /
            // error / timeout / close). The handler terminates the caller's
            // ReadableStream with an AbortError and notifies the server so
            // upstream generation stops. Server endpoint is best-effort.
            signal: callerSignal,
            onAbort: () => sendAbortNotification(requestId, transientSessionId, serverAttempt),
            // Server-initiated abort (request inspector). The callback lets
            // the owning page abort its local generation controller so
            // retry / auto-continue / auto-swipe paths see a user stop.
            onServerAbort: typeof options.onServerAbort === 'function'
                ? options.onServerAbort
                : null,
            onReplayPersisted: typeof options.onReplayPersisted === 'function'
                ? options.onReplayPersisted
                : null,
            onMeta: (meta) => {
                metaSlot.latest = { ...(metaSlot.latest || {}), ...(meta || {}) };
                for (const listener of [...metaSlot.listeners]) {
                    try {
                        listener({ ...metaSlot.latest });
                    } catch (err) {
                        console.error('[ws-delivery] response meta listener threw:', err);
                    }
                }
            },
            onSettle: scheduleMetaCleanup,
        });
        console.info(`[ws-delivery] proxiedFetch subscribe request_id=${requestId} url=${targetUrl.split('?')[0]}`);
        // Wait for the dispatch to publish upstream {status, headers} via a
        // `head` frame, OR fallback to {200, {}} when the first chunk/end/
        // error arrives without a head. Contract: every dispatch emits head
        // once, right after ctx.fetch resolves. This ensures response.status
        // reflects the real upstream status (401/429/500/etc) instead of a
        // synthetic 200, so existing client-side branches that check
        // `response.status` or `!response.ok` fire correctly.
        let head;
        try {
            head = await headPromise;
        } catch (err) {
            scheduleMetaCleanup();
            throw err;
        }
        console.info(`[ws-delivery] head resolved request_id=${requestId} status=${head.status}`);
        const defaultContentType = isStreamRequest
            ? 'text/event-stream; charset=utf-8'
            : 'application/json; charset=utf-8';
        const mergedHeaders = {
            ...initialHeaders,
            [RESPONSE_META_REQUEST_ID_HEADER]: requestId,
            'content-type': defaultContentType,
            ...(head.headers || {}),
        };
        const resp = new Response(stream, {
            status: head.status || 200,
            headers: mergedHeaders,
        });
        attachStreamErrorPreservation(resp, getTerminalError);
        responseMetaStore.set(resp, metaSlot);
        return resp;
    }

    if (earlyBridge) {
        // Wire proxiedFetch into the early bootstrap delegate so outer wrappers
        // installed before app boot (plain or accessor-guarded) keep working
        // while every proxied request flows through ws-delivery underneath them.
        earlyBridge.setDelegate(proxiedFetch);
    } else {
        targetWindow.fetch = proxiedFetch;
    }
    const disposer = () => {
        if (earlyBridge) {
            earlyBridge.setDelegate(earlyBridge.nativeFetch);
        } else if (targetWindow.fetch === proxiedFetch) {
            // Only restore if nobody else has since re-monkey-patched fetch in
            // this window; blindly restoring would clobber a later override.
            targetWindow.fetch = originalFetch;
        }
        delete targetWindow.__lukerFetchProxyDisposer;
    };
    targetWindow.__lukerFetchProxyDisposer = disposer;
    return disposer;
}

/**
 * Install the fetch proxy into every same-origin iframe on the page, current
 * and future. Cross-origin iframes silently skip (SecurityError on
 * `contentWindow` access is the browser contract for cross-origin isolation,
 * not an actionable failure).
 *
 * Motivation: any script runtime that sandboxes user scripts inside
 * `<iframe>` (or any outer wrapper that spawns a hidden iframe to obtain a
 * pristine `fetch` after colliding with an accessor-guarded `window.fetch`)
 * gives each iframe its own `window.fetch` untouched by the top-window proxy.
 * Under the runner-based `/generate` architecture (src/luker-dispatch/runner.js)
 * the HTTP body is always `{}` and the real payload lands over WebSocket
 * delivery, so unproxied iframe fetches to `/api/backends/*\/generate` see `{}`
 * and fail response parsing. Patching every iframe realm restores the contract
 * uniformly.
 *
 * Lifecycle coverage is four-step and none is optional:
 *   1. Patch existing iframes at install time — covers iframes that already
 *      landed in the DOM before delivery boot.
 *   2. Synchronous `HTMLIFrameElement.prototype.contentWindow` and
 *      `contentDocument` getter hooks — patches same-origin iframes on first
 *      synchronous access (closing the race where code appends a hidden iframe
 *      and immediately reads `frame.contentWindow.fetch` before any microtask
 *      or `MutationObserver` callback runs).
 *   3. MutationObserver — covers runtime-created iframes whose realms are
 *      entered without reading `contentWindow` from the parent.
 *   4. `iframe.load` event re-patch — browsers reset `contentWindow.fetch`
 *      on navigate / reload / srcdoc rewrite. `installFetchProxy` is
 *      idempotent per-window so redundant patch calls are harmless.
 *
 * @param {ReturnType<createLukerDelivery>} delivery Shared delivery instance
 *     from the top window; all iframe subscriptions multiplex over the same
 *     WebSocket, no per-iframe WS.
 * @param {object} [options] Same shape as `installFetchProxy`'s options
 *     (getExtraHeaders / shouldProxy); `targetWindow` is set per-iframe and
 *     any caller-supplied value is ignored.
 * @returns {() => void} Disposer that disconnects the observer and restores
 *     prototype getters. Already-patched iframes retain their proxy.
 */
export function installFetchProxyForAllIframes(delivery, options = {}) {
    const targetDoc = options.document || (typeof document !== 'undefined' ? document : null);
    const IframeCtor = options.HTMLIFrameElement
        || targetDoc?.defaultView?.HTMLIFrameElement
        || (typeof HTMLIFrameElement !== 'undefined' ? HTMLIFrameElement : null);
    const iframeProto = IframeCtor?.prototype || null;

    const origContentWindowDesc = iframeProto
        ? Object.getOwnPropertyDescriptor(iframeProto, 'contentWindow')
        : null;
    const origContentDocumentDesc = iframeProto
        ? Object.getOwnPropertyDescriptor(iframeProto, 'contentDocument')
        : null;

    const readRawContentWindow = (iframe) => {
        if (origContentWindowDesc && typeof origContentWindowDesc.get === 'function') {
            return origContentWindowDesc.get.call(iframe);
        }
        return iframe.contentWindow;
    };

    const attachedLoadIframes = new WeakSet();

    function patchWindow(win) {
        if (!win) return;
        // Cross-origin WindowProxy throws SecurityError on property reads.
        // Distinguish browser cross-origin isolation from real patch failures.
        let alreadyPatched;
        try {
            alreadyPatched = Boolean(win.__lukerFetchProxyDisposer);
            if (!alreadyPatched && typeof win.fetch !== 'function') return;
        } catch {
            return;
        }
        if (alreadyPatched) return;
        try {
            installFetchProxy(delivery, { ...options, targetWindow: win });
        } catch (err) {
            // Real errors (e.g. iframe.contentWindow.Response missing on some
            // exotic iframe type) surface loudly — swallowing would hide the
            // exact "generate requests silently fail" class of bug this whole
            // module exists to prevent.
            console.error('[ws-delivery] iframe fetch patch failed:', err);
        }
    }

    function patchIframe(iframe) {
        if (!iframe) return;
        let win;
        try { win = readRawContentWindow(iframe); } catch { return; }
        patchWindow(win);
    }

    function attachLoadHook(iframe) {
        if (!iframe || typeof iframe.addEventListener !== 'function') return;
        if (attachedLoadIframes.has(iframe)) return;
        attachedLoadIframes.add(iframe);
        iframe.addEventListener('load', () => patchIframe(iframe));
    }

    // Step 2: synchronous getter hooks on HTMLIFrameElement.prototype so
    // `appendChild(frame); frame.contentWindow.fetch` sees proxiedFetch
    // immediately without waiting for an asynchronous MutationObserver turn.
    let installedContentWindowGetter = null;
    let installedContentDocumentGetter = null;

    if (iframeProto && origContentWindowDesc?.configurable && typeof origContentWindowDesc.get === 'function') {
        installedContentWindowGetter = function lukerPatchedContentWindowGetter() {
            const win = origContentWindowDesc.get.call(this);
            if (win) {
                patchWindow(win);
                attachLoadHook(this);
            }
            return win;
        };
        Object.defineProperty(iframeProto, 'contentWindow', {
            configurable: true,
            enumerable: origContentWindowDesc.enumerable ?? true,
            get: installedContentWindowGetter,
            ...(origContentWindowDesc.set ? { set: origContentWindowDesc.set } : {}),
        });
    }

    if (iframeProto && origContentDocumentDesc?.configurable && typeof origContentDocumentDesc.get === 'function') {
        installedContentDocumentGetter = function lukerPatchedContentDocumentGetter() {
            const doc = origContentDocumentDesc.get.call(this);
            if (doc) {
                let win = null;
                try { win = doc.defaultView; } catch { /* cross-origin */ }
                if (win) {
                    patchWindow(win);
                    attachLoadHook(this);
                }
            }
            return doc;
        };
        Object.defineProperty(iframeProto, 'contentDocument', {
            configurable: true,
            enumerable: origContentDocumentDesc.enumerable ?? true,
            get: installedContentDocumentGetter,
            ...(origContentDocumentDesc.set ? { set: origContentDocumentDesc.set } : {}),
        });
    }

    // Step 1: existing iframes.
    if (targetDoc && typeof targetDoc.querySelectorAll === 'function') {
        for (const iframe of targetDoc.querySelectorAll('iframe')) {
            patchIframe(iframe);
            attachLoadHook(iframe);
        }
    }

    // Step 3 + 4: watch for iframes added at any depth. `subtree: true` so we
    // pick up iframes wrapped inside a container element (sandbox runtimes wrap
    // iframes inside a `.mes` bubble subtree, not as direct <body> children).
    let mo = null;
    if (targetDoc?.documentElement && typeof MutationObserver !== 'undefined') {
        const hasAncestorInSet = (el, roots) => {
            let parent = el.parentElement;
            while (parent) {
                if (roots.has(parent)) {
                    return true;
                }
                parent = parent.parentElement;
            }
            return false;
        };
        mo = new MutationObserver(mutations => {
            const addedRoots = new Set();
            for (let i = 0; i < mutations.length; i += 1) {
                const m = mutations[i];
                for (const node of m.addedNodes) {
                    if (typeof Element !== 'undefined' && !(node instanceof Element)) continue;
                    if (node.isConnected === false) continue;
                    addedRoots.add(node);
                }
            }
            if (addedRoots.size > 1) {
                for (const root of Array.from(addedRoots)) {
                    if (hasAncestorInSet(root, addedRoots)) {
                        addedRoots.delete(root);
                    }
                }
            }
            for (const node of addedRoots) {
                if (node.tagName === 'IFRAME') {
                    patchIframe(node);
                    attachLoadHook(node);
                    continue;
                }
                if (node.childElementCount === 0) {
                    continue;
                }
                // Container node that may itself contain iframes.
                const nested = typeof node.getElementsByTagName === 'function'
                    ? node.getElementsByTagName('iframe')
                    : node.querySelectorAll?.('iframe');
                if (!nested || nested.length === 0) continue;
                for (let j = 0; j < nested.length; j += 1) {
                    const iframe = nested[j];
                    patchIframe(iframe);
                    attachLoadHook(iframe);
                }
            }
        });
        mo.observe(targetDoc.documentElement, { childList: true, subtree: true });
    }

    return () => {
        mo?.disconnect();
        if (iframeProto && installedContentWindowGetter) {
            const cur = Object.getOwnPropertyDescriptor(iframeProto, 'contentWindow');
            if (cur?.get === installedContentWindowGetter) {
                Object.defineProperty(iframeProto, 'contentWindow', origContentWindowDesc);
            }
        }
        if (iframeProto && installedContentDocumentGetter) {
            const cur = Object.getOwnPropertyDescriptor(iframeProto, 'contentDocument');
            if (cur?.get === installedContentDocumentGetter) {
                Object.defineProperty(iframeProto, 'contentDocument', origContentDocumentDesc);
            }
        }
    };
}
