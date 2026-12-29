// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

import { TICKET_PROTOCOL_PREFIX } from '../ws-ticket-router.js';

// downstream-limit(transport): 30s app-level ping cadence stays below mobile NAT/firewall idle-drop windows (~30-60s)
const WS_BRIDGE_PING_INTERVAL_MS = 30_000;
// downstream-limit(transport): 70s (> 2x ping interval) dead-socket pong reaper; live sockets answering pong never time out long RPCs
const WS_BRIDGE_PONG_TIMEOUT_MS = 70_000;

function extractTicket(req) {
    const protoHeader = String(req?.headers?.['sec-websocket-protocol'] || '');
    for (const part of protoHeader.split(',').map((s) => s.trim())) {
        if (part.startsWith(TICKET_PROTOCOL_PREFIX)) {
            return part.slice(TICKET_PROTOCOL_PREFIX.length);
        }
    }
    return '';
}

function sendJson(ws, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        return false;
    }
    try {
        ws.send(JSON.stringify(payload));
        return true;
    } catch (err) {
        console.error('[ai-page-bridge] Failed to send WS frame:', err?.message || err);
        return false;
    }
}

/**
 * Create a per-user WebSocket Page Bridge hub tracking connected browser tabs,
 * broadcasting `ai_vfs_mutated` frames, and dispatching cancellable page RPCs.
 */
export function createAiPageBridgeHub() {
    /** @type {Map<string, Map<string, { tabId: string, ws: import('ws').WebSocket, context: Record<string, any>, focusedAt: number }>>} */
    const tabsByHandle = new Map();
    /** @type {Map<string, { callId: string, handle: string, tabId: string, ws: import('ws').WebSocket, resolve: Function, signal: AbortSignal | null, onAbort: Function | null }>} */
    const pendingRpcs = new Map();
    /** @type {Set<(info: { handle: string, tabId: string }) => void>} */
    const connectListeners = new Set();
    /** @type {Set<(info: { handle: string, tabId: string }) => void>} */
    const disconnectListeners = new Set();

    function addConnectListener(listener) {
        if (typeof listener !== 'function') return () => {};
        connectListeners.add(listener);
        return () => { connectListeners.delete(listener); };
    }

    function notifyTabConnected(handle, tabId) {
        for (const listener of connectListeners) {
            try {
                listener({ handle, tabId });
            } catch (err) {
                console.error('[ai-page-bridge] connect listener error:', err);
            }
        }
    }

    function addDisconnectListener(listener) {
        if (typeof listener !== 'function') return () => {};
        disconnectListeners.add(listener);
        return () => { disconnectListeners.delete(listener); };
    }

    function notifyTabDisconnected(handle, tabId) {
        for (const listener of disconnectListeners) {
            try {
                listener({ handle, tabId });
            } catch (err) {
                console.error('[ai-page-bridge] disconnect listener error:', err);
            }
        }
    }

    function getOrCreateUserMap(handle) {
        let userTabs = tabsByHandle.get(handle);
        if (!userTabs) {
            userTabs = new Map();
            tabsByHandle.set(handle, userTabs);
        }
        return userTabs;
    }

    function selectTabEntry(handle, tabId = null) {
        const userTabs = tabsByHandle.get(handle);
        if (!userTabs || userTabs.size === 0) return null;

        if (typeof tabId === 'string' && tabId.trim()) {
            const explicit = userTabs.get(tabId.trim());
            if (!explicit || explicit.ws.readyState !== WebSocket.OPEN) {
                return null;
            }
            return explicit;
        }

        let best = null;
        for (const entry of userTabs.values()) {
            if (entry.ws.readyState !== WebSocket.OPEN) continue;
            if (!best || entry.focusedAt > best.focusedAt) {
                best = entry;
            }
        }
        return best;
    }

    function settlePendingRpcsForSocket(ws, payload) {
        for (const [callId, pending] of pendingRpcs.entries()) {
            if (pending.ws !== ws) continue;
            pendingRpcs.delete(callId);
            if (pending.signal && pending.onAbort) {
                pending.signal.removeEventListener('abort', pending.onAbort);
            }
            pending.resolve(payload);
        }
    }

    function cleanupSocket(handle, ws) {
        const removedTabIds = [];
        const userTabs = tabsByHandle.get(handle);
        if (userTabs) {
            for (const [tabId, entry] of userTabs.entries()) {
                if (entry.ws === ws) {
                    userTabs.delete(tabId);
                    removedTabIds.push(tabId);
                }
            }
            if (userTabs.size === 0) {
                tabsByHandle.delete(handle);
            }
        }

        settlePendingRpcsForSocket(ws, {
            ok: false,
            code: 'page_disconnected',
            error: 'Browser tab disconnected during RPC.',
        });

        for (const tabId of removedTabIds) {
            notifyTabDisconnected(handle, tabId);
        }
    }

    /**
     * Force-disconnect every active Page Bridge socket for `handle` and settle
     * all pending RPCs belonging to that user (e.g. logout, disable, delete, reset).
     *
     * @param {string} handle
     * @returns {number} Number of disconnected sockets
     */
    function disconnectUser(handle) {
        if (typeof handle !== 'string' || !handle) return 0;
        const userTabs = tabsByHandle.get(handle);
        const sockets = new Set();
        const tabIds = [];
        if (userTabs) {
            for (const [tabId, entry] of userTabs.entries()) {
                sockets.add(entry.ws);
                tabIds.push(tabId);
            }
            tabsByHandle.delete(handle);
        }

        for (const [callId, pending] of pendingRpcs.entries()) {
            if (pending.handle !== handle) continue;
            pendingRpcs.delete(callId);
            if (pending.signal && pending.onAbort) {
                pending.signal.removeEventListener('abort', pending.onAbort);
            }
            pending.resolve({
                ok: false,
                code: 'page_disconnected',
                error: 'User session ended.',
            });
        }

        for (const ws of sockets) {
            try {
                ws.terminate?.();
            } catch {
                try {
                    ws.close?.();
                } catch {
                    // ignore already closed socket
                }
            }
        }

        for (const tabId of tabIds) {
            notifyTabDisconnected(handle, tabId);
        }
        return sockets.size;
    }

    function handleIncomingFrame(handle, ws, raw) {
        let frame;
        try {
            frame = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        } catch (err) {
            console.warn('[ai-page-bridge] Ignoring malformed JSON frame:', err?.message || err);
            return;
        }
        if (!frame || typeof frame !== 'object') return;
        ws.lastPongAt = Date.now();

        if (frame.type === 'pong') {
            return;
        }

        if (frame.type === 'ping') {
            sendJson(ws, { type: 'pong', ts: frame.ts ?? Date.now() });
            return;
        }

        if (frame.type === 'hello' || frame.type === 'context_update') {
            const tabId = typeof frame.tabId === 'string' && frame.tabId.trim() ? frame.tabId.trim() : '';
            if (!tabId) return;
            const rawContext = frame.context && typeof frame.context === 'object' ? frame.context : {};
            const focusedAt = Number(rawContext.focusedAt) || Date.now();
            const userTabs = getOrCreateUserMap(handle);
            const prev = userTabs.get(tabId);
            if (prev && prev.ws !== ws) {
                settlePendingRpcsForSocket(prev.ws, {
                    ok: false,
                    code: 'page_disconnected',
                    error: 'Browser tab reconnected; previous RPC socket superseded.',
                });
                try {
                    prev.ws.terminate?.();
                } catch {
                    // ignore already closed socket
                }
            }
            userTabs.set(tabId, {
                tabId,
                ws,
                context: { ...rawContext, tabId, focusedAt },
                focusedAt,
            });
            if (frame.type === 'hello' || !prev || prev.ws !== ws) {
                notifyTabConnected(handle, tabId);
            }
            return;
        }

        if (frame.type === 'rpc_response') {
            const callId = typeof frame.callId === 'string' ? frame.callId : '';
            if (!callId) return;
            const pending = pendingRpcs.get(callId);
            if (!pending || pending.handle !== handle || pending.ws !== ws) return;
            pendingRpcs.delete(callId);
            if (pending.signal && pending.onAbort) {
                pending.signal.removeEventListener('abort', pending.onAbort);
            }
            if (frame.ok) {
                pending.resolve(frame.result);
            } else {
                pending.resolve({
                    ok: false,
                    code: frame.code || 'rpc_error',
                    error: frame.error || 'Page RPC failed',
                });
            }
        }
    }

    /**
     * Attach an authenticated WebSocket connection belonging to `handle`.
     *
     * @param {string} handle
     * @param {import('ws').WebSocket} ws
     */
    function attachSocket(handle, ws) {
        ws.lastPongAt = Date.now();
        ws.on('pong', () => {
            ws.lastPongAt = Date.now();
        });
        ws.on('message', (data) => {
            handleIncomingFrame(handle, ws, data);
        });
        ws.on('close', () => {
            cleanupSocket(handle, ws);
        });
    }

    /**
     * Return the active tab context for `handle`, selecting explicit `tabId`
     * when provided or the most recently focused connected tab otherwise.
     *
     * @param {string} handle
     * @param {string | null} [tabId]
     * @returns {Record<string, any> | null}
     */
    function getTabContext(handle, tabId = null) {
        const entry = selectTabEntry(handle, tabId);
        if (!entry) return null;
        return { ...entry.context, tabId: entry.tabId, focusedAt: entry.focusedAt };
    }

    /**
     * Broadcast VFS mutation events to all connected tabs for `handle`.
     *
     * @param {string} handle
     * @param {{ sourceTabId?: string | null, mutations?: Array<Record<string, any>> }} payload
     */
    function broadcastMutations(handle, { sourceTabId = null, mutations = [] } = {}) {
        if (!Array.isArray(mutations) || mutations.length === 0) return;
        const userTabs = tabsByHandle.get(handle);
        if (!userTabs || userTabs.size === 0) return;

        const frame = {
            type: 'ai_vfs_mutated',
            sourceTabId: sourceTabId ?? null,
            mutations,
        };
        const sentSockets = new Set();
        for (const entry of userTabs.values()) {
            if (sentSockets.has(entry.ws)) continue;
            sentSockets.add(entry.ws);
            sendJson(entry.ws, frame);
        }
    }

    /**
     * Broadcast TurnLedger lifecycle updates (`checkpointed`, `finalized`,
     * `reverted`) to all connected tabs for `handle`.
     *
     * @param {string} handle
     * @param {{ event: string, turn?: Record<string, any> | null, sourceTabId?: string | null }} payload
     */
    function broadcastTurnEvent(handle, { event, turn = null, sourceTabId = null } = {}) {
        const cleanEvent = String(event || '').trim();
        if (!cleanEvent) return;
        const userTabs = tabsByHandle.get(handle);
        if (!userTabs || userTabs.size === 0) return;

        const frame = {
            type: 'ai_turn_updated',
            event: cleanEvent,
            sourceTabId: sourceTabId ?? null,
            turn: turn ?? null,
        };
        const sentSockets = new Set();
        for (const entry of userTabs.values()) {
            if (sentSockets.has(entry.ws)) continue;
            sentSockets.add(entry.ws);
            sendJson(entry.ws, frame);
        }
    }

    /**
     * Dispatch a cancellable Page RPC to the target browser tab (or the most
     * recently focused tab for `handle`). Never applies a wall-clock timeout.
     *
     * @param {string} handle
     * @param {{ tabId?: string | null, action: string, params?: Record<string, any>, signal?: AbortSignal | null }} options
     * @returns {Promise<any>}
     */
    function requestPageAction(handle, { tabId = null, action, params = {}, signal = null } = {}) {
        if (signal?.aborted) {
            return Promise.resolve({
                ok: false,
                code: 'aborted',
                error: 'Page RPC cancelled.',
            });
        }

        const entry = selectTabEntry(handle, tabId);
        if (!entry) {
            return Promise.resolve({
                ok: false,
                code: 'no_active_page',
                error: 'No active browser tab is connected.',
            });
        }

        const callId = `rpc_${crypto.randomUUID()}`;
        return new Promise((resolve) => {
            const onAbort = () => {
                if (!pendingRpcs.has(callId)) return;
                pendingRpcs.delete(callId);
                sendJson(entry.ws, { type: 'rpc_cancel', callId });
                resolve({
                    ok: false,
                    code: 'aborted',
                    error: 'Page RPC cancelled.',
                });
            };

            pendingRpcs.set(callId, {
                callId,
                handle,
                tabId: entry.tabId,
                ws: entry.ws,
                resolve,
                signal: signal || null,
                onAbort: signal ? onAbort : null,
            });

            if (signal) {
                signal.addEventListener('abort', onAbort, { once: true });
            }

            const sent = sendJson(entry.ws, {
                type: 'rpc_request',
                callId,
                action: String(action || ''),
                params: params && typeof params === 'object' ? params : {},
            });

            if (!sent) {
                pendingRpcs.delete(callId);
                if (signal) {
                    signal.removeEventListener('abort', onAbort);
                }
                resolve({
                    ok: false,
                    code: 'page_disconnected',
                    error: 'Browser tab disconnected before RPC could be sent.',
                });
            }
        });
    }

    function dispose() {
        for (const [callId, pending] of pendingRpcs.entries()) {
            pendingRpcs.delete(callId);
            if (pending.signal && pending.onAbort) {
                pending.signal.removeEventListener('abort', pending.onAbort);
            }
            pending.resolve({
                ok: false,
                code: 'page_disconnected',
                error: 'Page bridge hub disposed.',
            });
        }
        tabsByHandle.clear();
    }

    return {
        attachSocket,
        getTabContext,
        broadcastMutations,
        broadcastTurnEvent,
        requestPageAction,
        disconnectUser,
        addConnectListener,
        addDisconnectListener,
        dispose,
    };
}

/**
 * Mount an orthogonal `WebSocketServer({ noServer: true })` onto `httpServer`'s
 * `upgrade` event for `/api/ai/ws-bridge`, completely decoupled from `ws-delivery.js`.
 *
 * @param {{
 *   httpServer: import('node:http').Server,
 *   verifyTicket: (ticket: string) => { user_handle: string },
 *   hub: ReturnType<typeof createAiPageBridgeHub>,
 *   path?: string,
 * }} options
 */
export function attachAiPageBridgeServer({
    httpServer,
    verifyTicket,
    hub,
    path = '/api/ai/ws-bridge',
    pingIntervalMs = WS_BRIDGE_PING_INTERVAL_MS,
    pongTimeoutMs = WS_BRIDGE_PONG_TIMEOUT_MS,
} = {}) {
    if (!httpServer || typeof httpServer.on !== 'function') {
        throw new TypeError('attachAiPageBridgeServer: httpServer is required');
    }
    if (typeof verifyTicket !== 'function') {
        throw new TypeError('attachAiPageBridgeServer: verifyTicket must be a function');
    }
    if (!hub || typeof hub.attachSocket !== 'function') {
        throw new TypeError('attachAiPageBridgeServer: hub is required');
    }

    const wss = new WebSocketServer({ noServer: true });

    function onUpgrade(req, socket, head) {
        const reqUrl = String(req?.url || '');
        if (reqUrl !== path && !reqUrl.startsWith(`${path}?`)) {
            return;
        }

        // Attach pre-upgrade error listener so client RSTs never crash the server.
        socket.on('error', (err) => {
            console.warn('[ai-page-bridge] upgrade socket error:', err?.code || err?.message || err);
        });

        let userInfo;
        try {
            userInfo = verifyTicket(extractTicket(req));
        } catch {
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
            wss.emit('connection', ws, req);
        });
    }

    wss.on('connection', (ws) => {
        ws.on('error', (err) => {
            console.warn('[ai-page-bridge] ws error for user', ws.userHandle, err?.code || err?.message || err);
        });
        hub.attachSocket(ws.userHandle, ws);
    });

    httpServer.on('upgrade', onUpgrade);

    // Bidirectional app-level heartbeat reaper: active sockets answering `pong`
    // keep long-running RPCs alive indefinitely; silent dead TCP sockets are
    // terminated so pending RPCs settle immediately with `page_disconnected`.
    const heartbeatTimer = (Number.isFinite(pingIntervalMs) && pingIntervalMs > 0)
        ? setInterval(() => {
            const now = Date.now();
            for (const ws of wss.clients) {
                if (ws.readyState !== WebSocket.OPEN) continue;
                if (Number.isFinite(pongTimeoutMs) && pongTimeoutMs > 0 && now - (ws.lastPongAt || 0) > pongTimeoutMs) {
                    console.warn(`[ai-page-bridge] pong timeout user=${ws.userHandle} — terminating`);
                    try { ws.terminate(); } catch { /* already gone */ }
                    continue;
                }
                sendJson(ws, { type: 'ping', ts: now });
            }
        }, pingIntervalMs)
        : null;
    if (typeof heartbeatTimer?.unref === 'function') {
        heartbeatTimer.unref();
    }

    function close() {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
        }
        httpServer.off('upgrade', onUpgrade);
        for (const client of wss.clients) {
            try {
                client.close();
            } catch {
                // ignore already closed socket
            }
        }
        wss.close();
    }

    return {
        wss,
        hub,
        close,
    };
}

export const defaultAiPageBridgeHub = createAiPageBridgeHub();
