// SPDX-License-Identifier: AGPL-3.0-or-later

import { event_types, eventSource } from '../events.js';
import { t } from '../i18n.js';
import { createGenerationMetaTracker } from '../lib/response-meta-subscription.js';
import { characters, this_chid } from '../state/character-catalog-store.js';
import { chat, chat_metadata, name2 } from '../state/chat-session-store.js';
import { is_send_press, main_api } from '../state/generation-runtime-store.js';
import { onLukerResponseMeta } from '../ws-delivery.js';

export const LUKER_RECOVERY_PREVIEW_ID = 'luker_generation_recovery_preview';
export const LUKER_SERVER_PERSISTENCE_APIS = new Set(['openai', 'textgenerationwebui', 'kobold', 'novel']);

export function supportsLukerServerPersistence(api) {
    return LUKER_SERVER_PERSISTENCE_APIS.has(api);
}

export function summarizeLukerPersistTargetForDebug(persistTarget) {
    if (!persistTarget || typeof persistTarget !== 'object') {
        return null;
    }

    if (persistTarget.kind === 'group') {
        return {
            kind: 'group',
            id: String(persistTarget.id || ''),
        };
    }

    if (persistTarget.kind === 'character') {
        return {
            kind: 'character',
            avatar_url: String(persistTarget.avatar_url || ''),
            file_name: String(persistTarget.file_name || ''),
        };
    }

    return {
        kind: String(persistTarget.kind || ''),
    };
}

export function shouldUseLukerServerPersistenceForType(type) {
    return type === 'normal' || type === 'regenerate';
}

export function createGenerationRecoveryController(host) {
    let lukerRecoveryPollTimer = null;
    let lukerRecoveryJobId = '';
    let lukerRecoveryEventSource = null;
    let lukerRecoveryLastSeq = 0;
    let activeRecovery = null;
    let finalizingRecovery = null;
    let pendingReplayPersistedRecovery = null;

    const lukerMetaTracker = createGenerationMetaTracker({
        onLukerResponseMeta,
        onLog: (eventName, details) => logLukerPersistenceDebug(main_api, eventName, details),
    });

    function setLukerResponseMetaDisposer(dispose) {
        lukerMetaTracker.setActiveDisposer(dispose);
    }

    function resetLukerGenerationState(api = main_api) {
        if (api === 'openai') {
            return;
        }
        lukerMetaTracker.beginGeneration();
    }

    function logLukerPersistenceDebug(api, phase, details = {}) {
        console.debug('[LukerPersist]', {
            api: String(api || main_api || ''),
            phase: String(phase || ''),
            ...details,
        });
    }

    function applyLukerGenerationMetaForApi(api = main_api, { generationId = '', persisted = undefined } = {}) {
        if (api === 'openai') {
            return;
        }
        lukerMetaTracker.applyMeta({ generationId, persisted });
    }

    function applyLukerGenerationMetaFromHeaders(api, response, { expectedEpoch, expectedGenerationId = '', signal = null } = {}) {
        if (!response || api === 'openai' || main_api !== api) {
            return null;
        }
        const { cleanup, attached } = lukerMetaTracker.attachResponse({
            response,
            expectedEpoch: expectedEpoch ?? lukerMetaTracker.getEpoch(),
            expectedGenerationId,
            signal,
            isApiActive: () => main_api === api,
            metaEventName: 'response_meta',
        });
        return attached ? cleanup : null;
    }

    function getLastLukerGenerationIdForApi(api = main_api) {
        if (api === 'openai') {
            return host.getLastOpenAIGenerationId();
        }
        if (!supportsLukerServerPersistence(api)) {
            return '';
        }
        return lukerMetaTracker.getLastGenerationId();
    }

    function isLastLukerReplyPersistedByServerForApi(api = main_api) {
        if (api === 'openai') {
            return host.isLastOpenAIReplyPersistedByServer();
        }
        if (!supportsLukerServerPersistence(api)) {
            return false;
        }
        return lukerMetaTracker.isLastReplyPersisted();
    }

    function buildLukerGenerationRequestOptions(type, api = main_api) {
        if (!shouldUseLukerServerPersistenceForType(type) || !supportsLukerServerPersistence(api)) {
            return null;
        }

        const persistTarget = getLukerPersistTargetForCurrentChat();
        if (!persistTarget) {
            return null;
        }

        const generationId = host.uuidv4();
        applyLukerGenerationMetaForApi(api, { generationId, persisted: false });
        logLukerPersistenceDebug(api, 'request_init', {
            type,
            generation_id: generationId,
            persist_target: summarizeLukerPersistTargetForDebug(persistTarget),
        });
        return {
            job_id: generationId,
            persist_target: persistTarget,
        };
    }

    function getLukerActiveJobTargetForCurrentChat() {
        const selectedGroup = host.getSelectedGroup();
        if (selectedGroup) {
            const group = host.getGroups().find(x => x.id == selectedGroup);
            if (!group?.chat_id) {
                return null;
            }

            return {
                kind: 'group',
                id: group.chat_id,
            };
        }

        const character = characters[this_chid];
        if (!character?.avatar || !character?.chat) {
            return null;
        }

        return {
            kind: 'character',
            avatar_url: character.avatar,
            file_name: character.chat,
        };
    }

    function getLukerPersistTargetForCurrentChat() {
        const locator = getLukerActiveJobTargetForCurrentChat();
        if (!locator) {
            return null;
        }

        return {
            ...locator,
            char_name: name2,
            chat_metadata: { ...chat_metadata },
            integrity: chat_metadata?.integrity,
        };
    }

    function removeLukerRecoveryPreview() {
        host.getChatElement().find(`#${LUKER_RECOVERY_PREVIEW_ID}`).remove();
    }

    function ownsCurrentChat(owner) {
        return owner && owner.chatId === host.getCurrentChatId()
            && (owner.reloading || owner.epoch === host.getChatTransitionEpoch());
    }

    function collectPendingServerPersistedMessageIds() {
        const pendingIds = [];
        for (let i = 0; i < chat.length; i++) {
            const message = chat[i];
            if (message && !message.is_user && message.extra?.luker_pending_client_finalize === true) {
                pendingIds.push(i);
            }
        }
        return pendingIds;
    }

    /**
     * Run unified client-side finalization on server-persisted assistant messages
     * carrying `extra.luker_pending_client_finalize === true`:
     *   1. Auto-parse custom reasoning tags, clear the pending marker, extract
     *      side-effect macros, sync swipes, and redraw the rendered DOM bubble.
     *   2. Persist BEFORE emitting any event (`6c99b32d0` persist-before-emit contract).
     *   3. Emit `GENERATION_ENDED → MESSAGE_RECEIVED → CHARACTER_MESSAGE_RENDERED`
     *      for each claimed message in chronological order.
     *   4. Play completion sound and notification once for the latest claimed reply.
     *
     * @param {number[]} messageIds
     * @param {{ expectedChatId: string, expectedEpoch?: number }} options
     * @returns {Promise<boolean>}
     */
    async function finalizeClaimedMessages(messageIds, { expectedChatId, expectedEpoch }) {
        if (!Array.isArray(messageIds) || messageIds.length === 0) {
            return false;
        }

        const isStale = () => (
            expectedChatId !== host.getCurrentChatId()
            || (expectedEpoch !== undefined && expectedEpoch !== host.getChatTransitionEpoch())
        );

        if (isStale()) {
            return false;
        }

        for (const messageId of messageIds) {
            host.finalizeAssistantMessageCore(messageId, {
                useLatestPrefix: false,
                redrawDom: true,
                redrawMode: 'bubble',
                forceRedraw: true,
            });
        }

        const saved = await host.saveChatConditional();
        if (saved === false || isStale()) {
            return false;
        }

        for (const messageId of messageIds) {
            if (isStale()) {
                return false;
            }
            await eventSource.emit(event_types.GENERATION_ENDED, chat.length);
            if (isStale()) {
                return false;
            }
            await eventSource.emit(event_types.MESSAGE_RECEIVED, messageId, 'normal');
            if (isStale()) {
                return false;
            }
            await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, messageId, 'normal');
        }

        if (!isStale()) {
            const lastMessage = chat[messageIds[messageIds.length - 1]];
            host.playMessageSound();
            host.notifyMessageComplete(String(lastMessage?.mes || ''), String(lastMessage?.name || ''));
        }

        return true;
    }

    /**
     * Claim and finalize any server-persisted assistant messages in the currently
     * opened chat that missed live recovery (for example, when the tab reopened
     * after the server job already completed or the server restarted).
     *
     * @param {{ expectedChatId?: string, expectedEpoch?: number }} [options]
     * @returns {Promise<boolean>}
     */
    async function finalizePendingServerPersistedMessages({
        expectedChatId = host.getCurrentChatId(),
        expectedEpoch = host.getChatTransitionEpoch(),
    } = {}) {
        if (ownsCurrentChat(finalizingRecovery)) {
            return false;
        }
        if (is_send_press || host.isGenerating() || (!host.getSelectedGroup() && this_chid === undefined)) {
            return false;
        }
        if (expectedChatId !== host.getCurrentChatId()
            || (expectedEpoch !== undefined && expectedEpoch !== host.getChatTransitionEpoch())) {
            return false;
        }

        const pendingIds = collectPendingServerPersistedMessageIds();
        if (pendingIds.length === 0) {
            return false;
        }

        const owner = { chatId: expectedChatId, epoch: expectedEpoch };
        finalizingRecovery = owner;
        try {
            return await finalizeClaimedMessages(pendingIds, {
                expectedChatId,
                expectedEpoch,
            });
        } catch (error) {
            console.warn('[LukerGeneration] Failed to finalize pending server-persisted messages', error);
            return false;
        } finally {
            if (finalizingRecovery === owner) finalizingRecovery = null;
        }
    }

    /**
     * Complete a server-side generation recovered through the SSE/poll preview
     * flow or replay_persisted handoff.
     *
     * @param {string} finalText Terminal job text (may be empty on failure)
     */
    async function finalizeLukerRecoveredGeneration(finalText = '', {
        expectedChatId = undefined,
        allowLoadedMessageText = false,
    } = {}) {
        const finalizingChatId = expectedChatId !== undefined ? expectedChatId : activeRecovery?.chatId;
        if (finalizingChatId !== host.getCurrentChatId() || ownsCurrentChat(finalizingRecovery)) {
            return;
        }
        // Our reload emits CHAT_CHANGED with a new epoch. Suppress re-entry
        // during the reload, then scope the pending save to the new epoch.
        const owner = { chatId: finalizingChatId, reloading: true };
        finalizingRecovery = owner;
        try {
            const wasBusyAnnounced = is_send_press;
            stopLukerGenerationRecovery();
            await host.reloadCurrentChat();
            if (finalizingRecovery !== owner) return;
            owner.epoch = host.getChatTransitionEpoch();
            owner.reloading = false;

            if (wasBusyAnnounced || host.isGenerating() || (!host.getSelectedGroup() && this_chid === undefined)) {
                return;
            }
            if (finalizingChatId !== host.getCurrentChatId()) {
                return;
            }

            const pendingIds = collectPendingServerPersistedMessageIds();
            if (pendingIds.length === 0) {
                return;
            }

            const lastPending = chat[pendingIds[pendingIds.length - 1]];
            const effectiveText = finalText || (allowLoadedMessageText ? String(lastPending?.mes || '') : '');
            if (!effectiveText && pendingIds.length === 1 && !String(lastPending?.mes || '')) {
                return;
            }

            await finalizeClaimedMessages(pendingIds, {
                expectedChatId: finalizingChatId,
                expectedEpoch: owner.epoch,
            });
        } catch (error) {
            console.warn('[LukerGeneration] Failed to finalize recovered generation', error);
        } finally {
            if (finalizingRecovery === owner) finalizingRecovery = null;
        }
    }

    function queueReplayPersistedRecovery(requestId) {
        const normalizedId = String(requestId || '').trim();
        const mainGenerationId = getLastLukerGenerationIdForApi();
        if (!normalizedId || !mainGenerationId || normalizedId !== String(mainGenerationId)) {
            return false;
        }
        pendingReplayPersistedRecovery = {
            requestId: normalizedId,
            chatId: host.getCurrentChatId(),
            epoch: host.getChatTransitionEpoch(),
        };
        return true;
    }

    async function drainPendingReplayPersistedRecovery() {
        const pending = pendingReplayPersistedRecovery;
        if (!pending) {
            return false;
        }
        const currentGenerationId = getLastLukerGenerationIdForApi();
        if (host.getChatTransitionEpoch() !== pending.epoch
            || host.getCurrentChatId() !== pending.chatId
            || (currentGenerationId && String(currentGenerationId) !== pending.requestId)) {
            pendingReplayPersistedRecovery = null;
            return false;
        }
        if (host.isGenerating()) {
            return false;
        }
        pendingReplayPersistedRecovery = null;
        await finalizeLukerRecoveredGeneration('', {
            expectedChatId: pending.chatId,
            allowLoadedMessageText: true,
        });
        return true;
    }

    async function reconcileServerPersistedReply(isStale) {
        // Backend persisted the reply after ACK timeout and advanced the stored
        // message list. Re-sync the local write snapshot from server BEFORE
        // emitting MESSAGE_RECEIVED or accepting the next turn so subsequent
        // saves stay incremental instead of tripping a 409 patch conflict.
        const syncedSnapshot = await host.refreshChatWriteSnapshotsFromServer();
        if (isStale?.()) {
            return;
        }
        if (syncedSnapshot && !syncedSnapshot.existsOnServer) {
            return;
        }
        // When snapshot refresh fails (null), still run saveChatConditional() so its
        // conflict/error path reconciles or surfaces an actionable failure rather
        // than silently dropping local extra updates and leaving integrity stale.
        await host.saveChatConditional();
    }

    function stopLukerGenerationRecovery() {
        activeRecovery = null;
        if (lukerRecoveryPollTimer) {
            clearInterval(lukerRecoveryPollTimer);
            lukerRecoveryPollTimer = null;
        }
        if (lukerRecoveryEventSource) {
            try { lukerRecoveryEventSource.close(); } catch { /* already closed */ }
            lukerRecoveryEventSource = null;
        }
        lukerRecoveryJobId = '';
        lukerRecoveryLastSeq = 0;
        removeLukerRecoveryPreview();
    }

    function renderLukerRecoveryPreview(text, status = 'running') {
        const chatElement = host.getChatElement();
        let preview = chatElement.find(`#${LUKER_RECOVERY_PREVIEW_ID}`);

        if (!preview.length) {
            // Render as an inline assistant-message-style bubble at the end of the
            // chat, not a separate banner. Doesn't touch chat[] — purely DOM. On
            // completion we remove the node and let reloadCurrentChat() draw the
            // real persisted message in its place.
            const charName = name2 || (characters[this_chid]?.name) || '';
            const charAvatar = characters[this_chid]?.avatar
                ? host.getThumbnailUrl('avatar', characters[this_chid].avatar)
                : 'img/ai4.png';
            const escapeAttr = (s) => String(s).replace(/[<>&"']/g, c => ({
                '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', '\'': '&#39;',
            })[c] || c);
            preview = $(`
                <div id="${LUKER_RECOVERY_PREVIEW_ID}" class="mes luker-recovery-mes" is_user="false" is_system="false" style="opacity: 0.85;">
                    <div class="mesAvatarWrapper">
                        <div class="avatar" title="${escapeAttr(charName)}">
                            <img src="${escapeAttr(charAvatar)}" alt="${escapeAttr(charName)}"/>
                        </div>
                    </div>
                    <div class="mes_block">
                        <div class="ch_name flex-container justifySpaceBetween">
                            <div class="flex-container alignitemscenter" style="gap: 6px;">
                                <span class="name_text">${escapeAttr(charName)}</span>
                                <span class="luker_preview_status" style="font-size: 0.85em; opacity: 0.7; border: 1px dashed var(--SmartThemeBorderColor); border-radius: 4px; padding: 1px 6px;"></span>
                            </div>
                        </div>
                        <div class="mes_text luker_preview_text" style="white-space: pre-wrap;"></div>
                    </div>
                </div>
            `);
            chatElement.append(preview);
            // Scroll into view so the user sees it on chat open.
            try {
                preview[0]?.scrollIntoView({ block: 'end', behavior: 'instant' });
            } catch {
                // Older browsers: just leave at current scroll.
            }
        }

        const statusText = status === 'cancelled'
            ? t`Generation cancelled on server`
            : status === 'failed'
                ? t`Generation failed on server`
                : status === 'completed'
                    ? t`Generation completed on server`
                    : status === 'awaiting_ack'
                        ? t`Waiting for client save confirmation`
                        : status === 'persisting'
                            ? t`Persisting generation on server`
                            : t`Resuming server stream`;
        preview.find('.luker_preview_status').text(statusText);
        preview.find('.luker_preview_text').text(String(text || ''));
    }

    function isCurrentRecovery(owner) {
        // A queued callback from a closed transport must never stop its successor.
        if (!owner || owner !== activeRecovery) return false;
        if (ownsCurrentChat(owner)) return true;
        stopLukerGenerationRecovery();
        return false;
    }

    async function startLukerGenerationRecovery() {
        if (ownsCurrentChat(finalizingRecovery)) {
            return;
        }
        stopLukerGenerationRecovery();

        const persistTarget = getLukerActiveJobTargetForCurrentChat();
        if (!persistTarget) {
            return;
        }

        const chatIdSnapshot = host.getCurrentChatId();
        const epochSnapshot = host.getChatTransitionEpoch();
        const owner = { chatId: chatIdSnapshot, epoch: epochSnapshot };
        activeRecovery = owner;

        try {
            const activeResponse = await globalThis.fetch('/api/backends/chat-completions/jobs/active', {
                method: 'POST',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({ persist_target: persistTarget }),
                cache: 'no-cache',
            });

            if (!activeResponse.ok) {
                return;
            }

            if (!isCurrentRecovery(owner)) {
                return;
            }

            const activeData = await activeResponse.json();
            if (!isCurrentRecovery(owner)) {
                return;
            }

            const activeJob = Array.isArray(activeData?.jobs) ? activeData.jobs[0] : null;
            if (!activeJob?.id) {
                await finalizePendingServerPersistedMessages({
                    expectedChatId: chatIdSnapshot,
                    expectedEpoch: epochSnapshot,
                });
                return;
            }

            lukerRecoveryJobId = String(activeJob.id);
            lukerRecoveryLastSeq = Number(activeJob.last_seq || 0);
            renderLukerRecoveryPreview(activeJob.text || '', activeJob.status || 'running');

            // Prefer SSE for live updates; fall back to 1Hz polling if EventSource
            // isn't available (older browsers, restrictive proxies, etc).
            if (typeof globalThis.EventSource === 'function') {
                startLukerRecoverySseStream(chatIdSnapshot);
            } else {
                startLukerRecoveryPollFallback(chatIdSnapshot);
            }
        } catch (error) {
            console.warn('Failed to query active generation jobs', error);
        }
    }

    function pendingRecoveryFor(chatId) {
        const owner = activeRecovery;
        if (!isCurrentRecovery(owner) || owner.chatId !== chatId) return null;
        return lukerRecoveryJobId && !lukerRecoveryEventSource && !lukerRecoveryPollTimer ? owner : null;
    }

    function startLukerRecoverySseStream(chatIdSnapshot) {
        const owner = pendingRecoveryFor(chatIdSnapshot);
        if (!owner) return;
        const url = `/api/backends/chat-completions/jobs/events-stream?id=${encodeURIComponent(lukerRecoveryJobId)}&after_seq=${lukerRecoveryLastSeq}`;
        const EventSourceCtor = globalThis.EventSource;
        let source;
        try {
            source = new EventSourceCtor(url, { withCredentials: true });
        } catch (error) {
            console.warn('Failed to open SSE for recovery; falling back to poll', error);
            startLukerRecoveryPollFallback(chatIdSnapshot);
            return;
        }
        lukerRecoveryEventSource = source;
        let liveText = '';

        const handleStatus = (event) => {
            if (!isCurrentRecovery(owner)) return;
            let payload;
            try { payload = JSON.parse(event.data); } catch { return; }
            if (typeof payload?.text === 'string') {
                liveText = payload.text;
            }
            renderLukerRecoveryPreview(liveText, payload?.status || 'running');
            if (payload?.status === 'cancelled') {
                stopLukerGenerationRecovery();
                void host.reloadCurrentChat();
            } else if (payload?.status === 'failed') {
                stopLukerGenerationRecovery();
                void finalizePendingServerPersistedMessages({
                    expectedChatId: chatIdSnapshot,
                    expectedEpoch: owner.epoch,
                });
            } else if (payload?.status === 'completed') {
                void finalizeLukerRecoveredGeneration(liveText);
            }
        };

        const handleEvent = (event) => {
            if (!isCurrentRecovery(owner)) return;
            // We don't reconstruct text from raw SSE frames here — the next status
            // frame carries authoritative `text`. Tracking last_seq lets us
            // reconnect with after_seq if the connection drops.
            let payload;
            try { payload = JSON.parse(event.data); } catch { return; }
            if (typeof payload?.seq === 'number' && payload.seq > lukerRecoveryLastSeq) {
                lukerRecoveryLastSeq = payload.seq;
            }
        };

        source.addEventListener('status', handleStatus);
        source.addEventListener('event', handleEvent);
        source.onerror = () => {
            if (!isCurrentRecovery(owner)) return;
            // EventSource auto-reconnects on transient errors; only fall back to
            // polling if the connection truly closed (readyState === CLOSED).
            if (source.readyState === EventSourceCtor.CLOSED) {
                lukerRecoveryEventSource = null;
                // CLOSED without a terminal status frame means reconnects failed
                // fatally — we can't distinguish "job completed, final status
                // frame lost" from "connection died mid-job", so do NOT fire the
                // completion event chain here (a still-running job would get
                // phantom events). A terminal status, when it exists, is always
                // re-delivered on the next successful reconnect via handleStatus;
                // here just refresh the chat so any persisted state shows up.
                stopLukerGenerationRecovery();
                void host.reloadCurrentChat();
            }
        };
    }

    function startLukerRecoveryPollFallback(chatIdSnapshot) {
        const owner = pendingRecoveryFor(chatIdSnapshot);
        if (!owner) return;
        let busy = false;
        lukerRecoveryPollTimer = setInterval(async () => {
            if (!isCurrentRecovery(owner) || busy) return;

            busy = true;
            try {
                const statusResponse = await globalThis.fetch('/api/backends/chat-completions/jobs/status', {
                    method: 'POST',
                    headers: host.getRequestHeaders(),
                    body: JSON.stringify({ id: lukerRecoveryJobId }),
                    cache: 'no-cache',
                });

                if (!isCurrentRecovery(owner)) return;
                if (!statusResponse.ok) {
                    stopLukerGenerationRecovery();
                    return;
                }

                const statusData = await statusResponse.json();
                if (!isCurrentRecovery(owner)) return;
                renderLukerRecoveryPreview(statusData?.text || '', statusData?.status || 'running');

                if (statusData?.status === 'cancelled') {
                    stopLukerGenerationRecovery();
                    void host.reloadCurrentChat();
                    return;
                }

                if (statusData?.status === 'failed') {
                    stopLukerGenerationRecovery();
                    void finalizePendingServerPersistedMessages({
                        expectedChatId: chatIdSnapshot,
                        expectedEpoch: owner.epoch,
                    });
                    return;
                }

                if (statusData?.status === 'completed') {
                    await finalizeLukerRecoveredGeneration(String(statusData?.text || ''));
                }
            } catch (error) {
                console.warn('Failed to poll recovered generation status', error);
            } finally {
                busy = false;
            }
        }, 1000);
    }

    return {
        getEpoch: () => lukerMetaTracker.getEpoch(),
        getLastGenerationId: () => lukerMetaTracker.getLastGenerationId(),
        setLukerResponseMetaDisposer,
        resetLukerGenerationState,
        logLukerPersistenceDebug,
        applyLukerGenerationMetaForApi,
        applyLukerGenerationMetaFromHeaders,
        getLastLukerGenerationIdForApi,
        isLastLukerReplyPersistedByServerForApi,
        buildLukerGenerationRequestOptions,
        getLukerPersistTargetForCurrentChat,
        removeLukerRecoveryPreview,
        finalizePendingServerPersistedMessages,
        finalizeLukerRecoveredGeneration,
        queueReplayPersistedRecovery,
        drainPendingReplayPersistedRecovery,
        reconcileServerPersistedReply,
        stopLukerGenerationRecovery,
        renderLukerRecoveryPreview,
        startLukerGenerationRecovery,
        startLukerRecoverySseStream,
        startLukerRecoveryPollFallback,
    };
}
