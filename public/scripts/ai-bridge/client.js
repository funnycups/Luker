// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Platform-layer WebSocket Page Bridge client for `/api/ai/ws-bridge`.
 *
 * Responsibilities:
 * - Authenticates via one-shot `POST /api/ws-ticket` (`luker-ws-ticket.<ticket>` subprotocol).
 * - Maintains tab identity (`tabId`) and syncs active tab pointers via `hello` & `context_update`.
 * - Flushes pending debounced frontend writes prior to AI turns (`flushPendingWrites`).
 * - Routes `ai_vfs_mutated` frames to targeted live cache rehydration (`rehydrate.js`).
 * - Lazily loads `app-use/*` modules on first `rpc_request`, propagating `rpc_cancel` via per-call `AbortController`.
 *
 * Zero static imports from `public/scripts/extensions/*` and pure dynamic lazy
 * chunk loading for `app-use/*` RPC handlers.
 */

import {
    getBuiltinPresetSync,
    isBuiltinPresetRef,
    isCurrentPresetSentinel,
} from '../lib/builtin-presets.js';
import { isImageInliningAllowed } from '../lib/media-inlining.js';
import {
    disposeDeferredChatRehydrations,
    rehydrateMutations,
} from './rehydrate.js';

const RECONNECT_BASE_DELAY_MS = 1000;
// downstream-limit(transport): cap websocket reconnect backoff to 30s so live bridge recovers promptly after transient disconnects
const RECONNECT_MAX_DELAY_MS = 30000;
// downstream-limit(transport): 90s client-side stale-socket window (> server 70s pong timeout) detects silent half-open TCP drops
const CLIENT_STALE_THRESHOLD_MS = 90_000;
// downstream-limit(transport): 15s check cadence detects stale half-open sockets promptly without spinning
const CLIENT_STALE_CHECK_INTERVAL_MS = 15_000;
// downstream-limit(protocol): matches /api/ai/ws-bridge server WebSocket maxPayload (32 MiB) so oversized rpc_response frames return a structured error instead of triggering WS close 1009
export const WS_BRIDGE_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const utf8Encoder = new TextEncoder();

function generateTabId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `tab_${crypto.randomUUID()}`;
    }
    return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function resolveTabId() {
    try {
        if (typeof sessionStorage !== 'undefined') {
            const existing = sessionStorage.getItem('luker_ai_bridge_tab_id');
            if (existing && existing.trim()) {
                return existing.trim();
            }
            const created = generateTabId();
            sessionStorage.setItem('luker_ai_bridge_tab_id', created);
            return created;
        }
    } catch {
        // Storage restricted in sandboxed/headless environments
    }
    return generateTabId();
}

async function defaultDispatchRpc(action, params = {}, { signal = null, getContext = null } = {}) {
    switch (action) {
        case 'app_snapshot': {
            const { takeAppSnapshot } = await import('./app-use/snapshot.js');
            return takeAppSnapshot(params);
        }
        case 'app_interact': {
            const { interactWithApp } = await import('./app-use/interact.js');
            return await interactWithApp(params);
        }
        case 'app_capture': {
            const { captureAppScreenshot } = await import('./app-use/capture.js');
            return await captureAppScreenshot(params, {
                signal,
                context: typeof getContext === 'function' ? getContext() : null,
            });
        }
        case 'app_evaluate': {
            const { evaluateInApp } = await import('./app-use/evaluate.js');
            return await evaluateInApp(params, { signal });
        }
        case 'prompt_simulate': {
            const { simulatePromptDryRun } = await import('./app-use/simulate.js');
            return await simulatePromptDryRun(params, { signal, getContext });
        }
        case 'regex_test': {
            const { handleRegexTest } = await import('./app-use/simulate.js');
            return await handleRegexTest(params, { signal, getContext });
        }
        case 'read_frontend_logs': {
            const { handleReadFrontendLogs } = await import('./app-use/simulate.js');
            return await handleReadFrontendLogs(params, { getContext });
        }
        case 'read_world_info_trace': {
            const { handleReadWorldInfoTrace } = await import('./app-use/simulate.js');
            return await handleReadWorldInfoTrace(params, { getContext });
        }
        case 'read_last_budget': {
            const { handleReadLastBudget } = await import('./app-use/simulate.js');
            return await handleReadLastBudget(params, { getContext });
        }
        case 'read_plugin_regex': {
            const { handleReadPluginRegex } = await import('./app-use/simulate.js');
            return await handleReadPluginRegex(params, { getContext });
        }
        case 'read_perf_report': {
            const { handleReadPerfReport } = await import('./app-use/perf.js');
            return await handleReadPerfReport(params, { getContext });
        }
        case 'perf_report': {
            const { handlePerfReport } = await import('./app-use/perf.js');
            return await handlePerfReport(params, { signal, getContext });
        }
        default: {
            const supported = [
                'app_snapshot',
                'app_interact',
                'app_capture',
                'app_evaluate',
                'prompt_simulate',
                'regex_test',
                'read_frontend_logs',
                'read_world_info_trace',
                'read_last_budget',
                'read_plugin_regex',
                'read_perf_report',
                'perf_report',
            ].join(', ');
            const err = new Error(`Unsupported Page Bridge RPC action: "${action}". Supported actions: ${supported}`);
            err.code = 'unknown_action';
            throw err;
        }
    }
}

function buildPresetRef(ctx) {
    if (!ctx?.presets?.getSelected) return null;
    const apiId = String(ctx.mainApi || 'openai').trim() || 'openai';
    const selected = ctx.presets.getSelected(apiId);
    if (!selected || !selected.name) return null;
    const origin = selected.origin?.kind === 'character' && selected.origin.avatar
        ? { kind: 'character', avatar: String(selected.origin.avatar) }
        : { kind: 'global' };
    return {
        apiId: String(selected.collection || apiId),
        name: String(selected.name),
        origin,
    };
}

/**
 * Factory for the `/api/ai/ws-bridge` client. All external browser/network
 * boundaries can be injected for deterministic unit testing.
 *
 * @param {object} [deps]
 */
export function createAiBridgeClient(deps = {}) {
    const tabId = deps.tabId || resolveTabId();
    const fetchFn = deps.fetchFn || ((...args) => globalThis.fetch(...args));
    const getLocation = deps.getLocation || (() => globalThis.location);
    const getWebSocketImpl = () => deps.WebSocketImpl || globalThis.WebSocket;
    const getCtx = deps.getContext || (() => globalThis.Luker?.getContext?.() || null);
    const getHeaders = deps.getHeaders || (() => getCtx()?.getRequestHeaders?.() || {});
    const usesDefaultRehydrate = !deps.rehydrate;
    const rehydrate = deps.rehydrate || ((mutations) => rehydrateMutations(mutations, { getContext: getCtx }));
    const disposeRehydrate = deps.disposeRehydrate
        || (usesDefaultRehydrate ? () => disposeDeferredChatRehydrations({ clearQueue: true }) : null);
    const dispatchRpc = deps.dispatchRpc || defaultDispatchRpc;
    const staleThresholdMs = deps.staleThresholdMs ?? CLIENT_STALE_THRESHOLD_MS;
    const staleCheckIntervalMs = deps.staleCheckIntervalMs ?? CLIENT_STALE_CHECK_INTERVAL_MS;
    const maxPayloadBytes = deps.maxPayloadBytes ?? WS_BRIDGE_MAX_PAYLOAD_BYTES;

    let socket = null;
    let connected = false;
    let intentionallyClosed = false;
    let reconnectAttempt = 0;
    let reconnectTimer = null;
    let staleTimer = null;
    let lastServerFrameAt = 0;
    let connectPromise = null;
    let lastFocusedAt = Date.now();
    let listenersBound = false;
    let lastSentSignature = '';

    /** @type {Map<string, AbortController>} */
    const inFlightRpcs = new Map();
    /** @type {Array<() => void>} */
    const unbindCallbacks = [];

    function stopStaleMonitor() {
        if (staleTimer) {
            clearInterval(staleTimer);
            staleTimer = null;
        }
    }

    function startStaleMonitor(ws) {
        stopStaleMonitor();
        if (!Number.isFinite(staleThresholdMs) || staleThresholdMs <= 0 || !Number.isFinite(staleCheckIntervalMs) || staleCheckIntervalMs <= 0) {
            return;
        }
        lastServerFrameAt = Date.now();
        staleTimer = setInterval(() => {
            if (socket !== ws || !connected) {
                stopStaleMonitor();
                return;
            }
            const age = Date.now() - lastServerFrameAt;
            if (age > staleThresholdMs) {
                console.warn(`[ai-bridge] No server frame for ${age}ms — tearing down zombie socket and reconnecting`);
                stopStaleMonitor();
                connected = false;
                socket = null;
                for (const ctrl of inFlightRpcs.values()) {
                    ctrl.abort();
                }
                inFlightRpcs.clear();
                try {
                    ws.close();
                } catch {
                    // ignore already closed socket
                }
                scheduleReconnect();
            }
        }, staleCheckIntervalMs);
        staleTimer?.unref?.();
    }

    function detectAcceptsImages(ctx) {
        if (typeof deps.supportsImages === 'function') {
            return Boolean(deps.supportsImages(ctx));
        }
        if (!ctx || typeof ctx !== 'object') {
            return true;
        }

        const wbSettings = ctx.extensionSettings?.workbench && typeof ctx.extensionSettings.workbench === 'object'
            ? ctx.extensionSettings.workbench
            : {};
        const own = wbSettings.ai?.ask && typeof wbSettings.ai.ask === 'object' ? wbSettings.ai.ask : {};
        const def = wbSettings.ai?.default && typeof wbSettings.ai.default === 'object' ? wbSettings.ai.default : {};

        let apiPresetName = String(own.connection || def.connection || '').trim();
        let llmPresetName = String(own.preset || def.preset || '').trim();
        if (typeof ctx.resolveTaskAi === 'function') {
            const resolved = ctx.resolveTaskAi({
                role: 'auxiliary',
                ownConnection: own.connection || '',
                ownPreset: own.preset || '',
                fallbackConnection: def.connection || '',
                fallbackPreset: def.preset || '',
            });
            apiPresetName = String(resolved?.apiPresetName || '').trim();
            llmPresetName = String(resolved?.llmPresetName || '').trim();
        }

        let presetBody = null;
        if (isBuiltinPresetRef(llmPresetName)) {
            presetBody = ctx.presets?.builtins?.getSync?.(llmPresetName)
                ?? getBuiltinPresetSync(llmPresetName)
                ?? { media_inlining: true };
        } else if (llmPresetName && !isCurrentPresetSentinel(llmPresetName)) {
            presetBody = ctx.presets?.getStored?.({ collection: 'openai', name: llmPresetName })?.body ?? null;
        } else {
            presetBody = ctx.presets?.getLive?.('openai')?.body ?? ctx.chatCompletionSettings ?? null;
        }

        const mediaInlining = presetBody && presetBody.media_inlining !== undefined
            ? Boolean(presetBody.media_inlining)
            : (ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings.media_inlining === 'boolean'
                ? ctx.chatCompletionSettings.media_inlining
                : true);
        if (!mediaInlining) {
            return false;
        }

        const defaultApi = String(ctx.mainApi || 'openai').trim() || 'openai';
        const resolvedProfile = apiPresetName && typeof ctx.connectionProfiles?.resolve === 'function'
            ? ctx.connectionProfiles.resolve({
                profileName: apiPresetName,
                defaultSource: ctx.chatCompletionSettings?.chat_completion_source || '',
                defaultApi,
            })
            : null;
        const effectiveMainApi = String(resolvedProfile?.requestApi || defaultApi).trim() || 'openai';
        const mergedSettings = {
            ...(ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object' ? ctx.chatCompletionSettings : {}),
            ...(presetBody && typeof presetBody === 'object' ? presetBody : {}),
            ...(resolvedProfile?.apiSettingsOverride && typeof resolvedProfile.apiSettingsOverride === 'object'
                ? resolvedProfile.apiSettingsOverride
                : {}),
            media_inlining: true,
        };
        if (effectiveMainApi !== 'openai' || mergedSettings.chat_completion_source) {
            return isImageInliningAllowed({
                mainApi: effectiveMainApi,
                settings: mergedSettings,
            });
        }
        return true;
    }

    function buildTabContext() {
        const ctx = getCtx();
        const isGroup = Boolean(ctx?.groupId);
        let characterAvatar = null;
        let chatId = null;

        if (isGroup) {
            const grp = Array.isArray(ctx?.groups)
                ? ctx.groups.find((g) => String(g?.id) === String(ctx.groupId))
                : null;
            chatId = grp?.chat_id || ctx?.getCurrentChatId?.() || null;
        } else if (ctx && ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '') {
            const char = ctx.characters?.[ctx.characterId];
            characterAvatar = char?.avatar ? String(char.avatar) : null;
            chatId = ctx.getCurrentChatId?.() || char?.chat || null;
        }

        const locale = typeof ctx?.getCurrentLocale === 'function'
            ? (String(ctx.getCurrentLocale() || '').trim() || null)
            : null;

        return {
            tabId,
            characterAvatar,
            groupId: isGroup ? String(ctx.groupId) : null,
            chatId: chatId ? String(chatId) : null,
            isGroup,
            presetRef: buildPresetRef(ctx),
            focusedAt: lastFocusedAt,
            acceptsImages: detectAcceptsImages(ctx),
            locale,
        };
    }

    function sendRawJson(serialized) {
        if (!socket || socket.readyState !== (getWebSocketImpl()?.OPEN ?? 1)) {
            return false;
        }
        try {
            socket.send(serialized);
            return true;
        } catch (err) {
            console.error('[ai-bridge] Failed to send WS frame:', err);
            return false;
        }
    }

    function sendFrame(frame) {
        return sendRawJson(JSON.stringify(frame));
    }

    function sendContextUpdate({ force = false } = {}) {
        const context = buildTabContext();
        const sig = JSON.stringify(context);
        if (!force && sig === lastSentSignature) {
            return false;
        }
        if (sendFrame({ type: 'context_update', tabId, context })) {
            lastSentSignature = sig;
            return true;
        }
        return false;
    }

    function bindContextListeners() {
        if (listenersBound) return;
        const ctx = getCtx();
        const eventSource = ctx?.eventSource;
        const eventTypes = ctx?.eventTypes || {};

        if (eventSource && typeof eventSource.on === 'function') {
            const events = [
                eventTypes.CHAT_CHANGED,
                eventTypes.CHARACTER_EDITED,
                eventTypes.PRESET_CHANGED,
                eventTypes.OAI_PRESET_CHANGED_AFTER,
                eventTypes.SETTINGS_UPDATED,
            ].filter(Boolean);

            for (const ev of events) {
                const handler = () => { sendContextUpdate(); };
                eventSource.on(ev, handler);
                unbindCallbacks.push(() => eventSource.off?.(ev, handler));
            }
        }

        if (typeof globalThis.addEventListener === 'function') {
            const onFocus = () => {
                lastFocusedAt = Date.now();
                sendContextUpdate({ force: true });
            };
            globalThis.addEventListener('focus', onFocus);
            unbindCallbacks.push(() => globalThis.removeEventListener('focus', onFocus));
        }

        const doc = deps.document || (typeof document !== 'undefined' ? document : null);
        if (doc && typeof doc.addEventListener === 'function') {
            const onVisibility = () => {
                if (doc.visibilityState === 'visible') {
                    lastFocusedAt = Date.now();
                    sendContextUpdate({ force: true });
                    const WsCtor = getWebSocketImpl();
                    const connectingState = WsCtor?.CONNECTING ?? 0;
                    const openState = WsCtor?.OPEN ?? 1;
                    const socketBusy = Boolean(
                        socket && (socket.readyState === openState || socket.readyState === connectingState),
                    );
                    if (!connected && !socketBusy && !connectPromise && !intentionallyClosed) {
                        if (reconnectTimer) {
                            clearTimeout(reconnectTimer);
                            reconnectTimer = null;
                        }
                        void connect();
                    }
                }
            };
            doc.addEventListener('visibilitychange', onVisibility);
            unbindCallbacks.push(() => doc.removeEventListener('visibilitychange', onVisibility));
        }

        listenersBound = true;
    }

    async function handleIncomingMessage(rawData) {
        let frame;
        try {
            frame = typeof rawData === 'string' ? JSON.parse(rawData) : JSON.parse(String(rawData));
        } catch (err) {
            console.error('[ai-bridge] Received malformed JSON frame:', err);
            return;
        }
        if (!frame || typeof frame !== 'object') return;
        lastServerFrameAt = Date.now();

        if (frame.type === 'ping') {
            sendFrame({ type: 'pong', ts: frame.ts ?? Date.now() });
            return;
        }

        if (frame.type === 'pong') {
            return;
        }

        if (frame.type === 'ai_vfs_mutated') {
            const mutations = Array.isArray(frame.mutations) ? frame.mutations : [];
            if (mutations.length > 0) {
                await rehydrate(mutations);
            }
            return;
        }

        if (frame.type === 'ai_turn_updated') {
            const ctx = getCtx();
            const eventName = ctx?.eventTypes?.AI_TURN_UPDATED || 'ai_turn_updated';
            if (ctx?.eventSource && typeof ctx.eventSource.emit === 'function') {
                try {
                    await ctx.eventSource.emit(eventName, {
                        event: String(frame.event || ''),
                        turn: frame.turn ?? null,
                        sourceTabId: frame.sourceTabId ?? null,
                    });
                } catch (err) {
                    console.error('[ai-bridge] AI_TURN_UPDATED emit failed:', err);
                }
            }
            return;
        }

        if (frame.type === 'rpc_cancel') {
            const callId = String(frame.callId || '');
            const ctrl = inFlightRpcs.get(callId);
            if (ctrl) {
                ctrl.abort();
            }
            return;
        }

        if (frame.type === 'rpc_request') {
            const callId = String(frame.callId || '');
            const action = String(frame.action || '');
            const params = frame.params && typeof frame.params === 'object' ? frame.params : {};
            const controller = new AbortController();
            inFlightRpcs.set(callId, controller);

            try {
                const result = await dispatchRpc(action, params, {
                    signal: controller.signal,
                    getContext: getCtx,
                });
                const serialized = JSON.stringify({
                    type: 'rpc_response',
                    callId,
                    ok: true,
                    result,
                });
                const byteLength = utf8Encoder.encode(serialized).byteLength;
                if (byteLength > maxPayloadBytes) {
                    sendFrame({
                        type: 'rpc_response',
                        callId,
                        ok: false,
                        code: 'response_too_large',
                        error: `Page RPC response (${byteLength} bytes) exceeds maximum WebSocket frame size (${maxPayloadBytes} bytes).`,
                    });
                } else {
                    sendRawJson(serialized);
                }
            } catch (err) {
                const aborted = controller.signal.aborted || err?.name === 'AbortError' || err?.code === 'aborted';
                const errFrame = JSON.stringify({
                    type: 'rpc_response',
                    callId,
                    ok: false,
                    code: aborted ? 'aborted' : String(err?.code || 'rpc_error'),
                    error: err instanceof Error ? err.message : String(err),
                });
                if (utf8Encoder.encode(errFrame).byteLength > maxPayloadBytes) {
                    sendFrame({
                        type: 'rpc_response',
                        callId,
                        ok: false,
                        code: 'response_too_large',
                        error: `Page RPC error payload exceeds maximum WebSocket frame size (${maxPayloadBytes} bytes).`,
                    });
                } else {
                    sendRawJson(errFrame);
                }
            } finally {
                inFlightRpcs.delete(callId);
            }
        }
    }

    function scheduleReconnect() {
        if (intentionallyClosed || reconnectTimer) return;
        const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * (2 ** reconnectAttempt));
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!intentionallyClosed) {
                void connect();
            }
        }, delay);
        reconnectTimer?.unref?.();
    }

    async function fetchTicket() {
        const resp = await fetchFn('/api/ws-ticket', {
            method: 'POST',
            headers: getHeaders(),
        });
        if (!resp.ok) {
            throw new Error(`ws-ticket HTTP ${resp.status}`);
        }
        const data = await resp.json();
        if (!data || typeof data.ticket !== 'string' || !data.ticket) {
            throw new Error('ws-ticket: malformed response');
        }
        return data.ticket;
    }

    async function connect() {
        const WsCtor = getWebSocketImpl();
        if (typeof WsCtor !== 'function') {
            return false;
        }

        const connectingState = WsCtor.CONNECTING ?? 0;
        const openState = WsCtor.OPEN ?? 1;
        if (socket && (socket.readyState === openState || socket.readyState === connectingState)) {
            return connectPromise || true;
        }
        if (connectPromise) return connectPromise;

        intentionallyClosed = false;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        bindContextListeners();

        connectPromise = (async () => {
            try {
                const ticket = await fetchTicket();
                if (intentionallyClosed) {
                    return false;
                }
                const loc = getLocation();
                const protocol = loc?.protocol === 'https:' ? 'wss://' : 'ws://';
                const host = loc?.host || 'localhost';
                const wsUrl = `${protocol}${host}/api/ai/ws-bridge`;

                const ws = new WsCtor(wsUrl, [`luker-ws-ticket.${ticket}`]);
                socket = ws;

                ws.onopen = () => {
                    if (socket !== ws) return;
                    connected = true;
                    reconnectAttempt = 0;
                    startStaleMonitor(ws);
                    const context = buildTabContext();
                    lastSentSignature = JSON.stringify(context);
                    sendFrame({ type: 'hello', tabId, context });
                };

                ws.onmessage = (event) => {
                    if (socket !== ws) return;
                    lastServerFrameAt = Date.now();
                    void handleIncomingMessage(event?.data);
                };

                ws.onerror = (err) => {
                    console.error('[ai-bridge] WebSocket error:', err);
                };

                ws.onclose = () => {
                    if (socket !== ws) return;
                    stopStaleMonitor();
                    connected = false;
                    socket = null;
                    for (const ctrl of inFlightRpcs.values()) {
                        ctrl.abort();
                    }
                    inFlightRpcs.clear();
                    scheduleReconnect();
                };

                return true;
            } catch (err) {
                console.error('[ai-bridge] Failed to connect /api/ai/ws-bridge:', err);
                scheduleReconnect();
                return false;
            } finally {
                connectPromise = null;
            }
        })();

        return connectPromise;
    }

    function disconnect() {
        intentionallyClosed = true;
        stopStaleMonitor();
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        for (const ctrl of inFlightRpcs.values()) {
            ctrl.abort();
        }
        inFlightRpcs.clear();
        if (socket) {
            try {
                socket.close();
            } catch {
                // Socket already closed
            }
            socket = null;
        }
        connected = false;
        while (unbindCallbacks.length > 0) {
            const unbind = unbindCallbacks.pop();
            try {
                unbind();
            } catch { /* ignore cleanup error */ }
        }
        listenersBound = false;
        disposeRehydrate?.();
    }

    /**
     * Flushes pending debounced frontend writes (settings, world info entries,
     * character/chat debounced saves) before an AI turn reads server storage.
     */
    async function flushPendingWrites() {
        const ctx = getCtx();
        const tasks = [];

        if (typeof ctx?.flushPendingSettingsSave === 'function') {
            tasks.push(Promise.resolve(ctx.flushPendingSettingsSave()));
        }

        if (typeof deps.flushPendingWorldEntries === 'function') {
            tasks.push(Promise.resolve(deps.flushPendingWorldEntries()));
        } else if (typeof window !== 'undefined') {
            tasks.push(
                import('../world-info.js')
                    .then((mod) => mod.flushPendingWorldEntries?.())
                    .catch((err) => {
                        console.error('[ai-bridge] flushPendingWorldEntries failed:', err);
                    }),
            );
        }

        if (typeof ctx?.saveChatDebounced?.flush === 'function') {
            tasks.push(Promise.resolve(ctx.saveChatDebounced.flush()));
        }
        if (typeof ctx?.persistCharacterDataDebounced?.flush === 'function') {
            tasks.push(Promise.resolve(ctx.persistCharacterDataDebounced.flush()));
        }

        await Promise.all(tasks);
    }

    return {
        getTabId: () => tabId,
        isConnected: () => connected,
        flushPendingWrites,
        connect,
        disconnect,
        sendContextUpdate,
    };
}

const defaultClient = createAiBridgeClient();

export function getTabId() {
    return defaultClient.getTabId();
}

export function isConnected() {
    return defaultClient.isConnected();
}

export function flushPendingWrites() {
    return defaultClient.flushPendingWrites();
}

export function connect() {
    return defaultClient.connect();
}

export function disconnect() {
    return defaultClient.disconnect();
}
