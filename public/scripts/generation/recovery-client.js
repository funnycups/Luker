// SPDX-License-Identifier: AGPL-3.0-or-later

import { event_types, eventSource } from '../events.js';
import { t } from '../i18n.js';
import { createGenerationMetaTracker } from '../lib/response-meta-subscription.js';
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
    const getMainApi = () => host.getMainApi();
    const doFetch = (...args) => (host.fetchImpl ?? globalThis.fetch)(...args);
    const getEventSourceCtor = () => host.EventSourceCtor ?? globalThis.EventSource;
    const getJQuery = () => host.$ ?? globalThis.$;

    let lukerRecoveryPollTimer = null;
    let lukerRecoveryPollBusy = false;
    let lukerRecoveryJobId = '';
    let lukerRecoveryChatId = '';
    let lukerRecoveryEventSource = null;
    let lukerRecoveryLastSeq = 0;
    let lukerRecoveryFinalizeBusy = false;
    let pendingReplayPersistedRecovery = null;

    const lukerMetaTracker = createGenerationMetaTracker({
        onLukerResponseMeta,
        onLog: (eventName, details) => logLukerPersistenceDebug(getMainApi(), eventName, details),
    });

    function setLukerResponseMetaDisposer(dispose) {
        lukerMetaTracker.setActiveDisposer(dispose);
    }

    function resetLukerGenerationState(api = getMainApi()) {
        if (api === 'openai') {
            return;
        }
        lukerMetaTracker.beginGeneration();
    }

    function logLukerPersistenceDebug(api, phase, details = {}) {
        console.debug('[LukerPersist]', {
            api: String(api || getMainApi() || ''),
            phase: String(phase || ''),
            ...details,
        });
    }

    function applyLukerGenerationMetaForApi(api = getMainApi(), { generationId = '', persisted = undefined } = {}) {
        if (api === 'openai') {
            return;
        }
        lukerMetaTracker.applyMeta({ generationId, persisted });
    }

    function applyLukerGenerationMetaFromHeaders(api, response, { expectedEpoch, expectedGenerationId = '', signal = null } = {}) {
        if (!response || api === 'openai' || getMainApi() !== api) {
            return null;
        }
        const { cleanup, attached } = lukerMetaTracker.attachResponse({
            response,
            expectedEpoch: expectedEpoch ?? lukerMetaTracker.getEpoch(),
            expectedGenerationId,
            signal,
            isApiActive: () => getMainApi() === api,
            metaEventName: 'response_meta',
        });
        return attached ? cleanup : null;
    }

    function getLastLukerGenerationIdForApi(api = getMainApi()) {
        if (api === 'openai') {
            return host.getLastOpenAIGenerationId();
        }
        if (!supportsLukerServerPersistence(api)) {
            return '';
        }
        return lukerMetaTracker.getLastGenerationId();
    }

    function isLastLukerReplyPersistedByServerForApi(api = getMainApi()) {
        if (api === 'openai') {
            return host.isLastOpenAIReplyPersistedByServer();
        }
        if (!supportsLukerServerPersistence(api)) {
            return false;
        }
        return lukerMetaTracker.isLastReplyPersisted();
    }

    function buildLukerGenerationRequestOptions(type, api = getMainApi()) {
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

    function getLukerPersistTargetForCurrentChat() {
        const selectedGroup = host.getSelectedGroup();
        const chatMetadata = host.getChatMetadata();
        if (selectedGroup) {
            const group = host.getGroups().find(x => x.id == selectedGroup);
            if (!group?.chat_id) {
                return null;
            }

            return {
                kind: 'group',
                id: group.chat_id,
                char_name: host.getName2(),
                chat_metadata: { ...chatMetadata },
                integrity: chatMetadata?.integrity,
            };
        }

        const character = host.getCharacters()[host.getThisChid()];
        if (!character?.avatar || !character?.chat) {
            return null;
        }

        return {
            kind: 'character',
            avatar_url: character.avatar,
            file_name: character.chat,
            char_name: host.getName2(),
            chat_metadata: { ...chatMetadata },
            integrity: chatMetadata?.integrity,
        };
    }

    function removeLukerRecoveryPreview() {
        host.getChatElement().find(`#${LUKER_RECOVERY_PREVIEW_ID}`).remove();
    }

    /**
     * Complete a server-side generation recovered through the SSE/poll preview
     * flow. Mirrors the normal generation-finish contract (onFinishStreaming /
     * the takeover commit path) so extensions see a recovered reply exactly like
     * a locally-received one:
     *
     *   1. reloadCurrentChat() re-reads the server-persisted message into chat[].
     *   2. extractMessageById runs the side-effect-macro scan on the recovered
     *      reply (the server persisted the raw text; without this, {{setvar}}
     *      etc. in a recovered reply never fire and the var-ops panel never
     *      shows the op).
     *   3. The mutation is persisted BEFORE any event fires (6c99b32d0
     *      persist-before-emit contract — extension listeners that react by
     *      saving the chat must not race us into a double write).
     *   4. GENERATION_ENDED → MESSAGE_RECEIVED → CHARACTER_MESSAGE_RENDERED
     *      fire in that order (2edca162d ordering contract) with the recovered
     *      message id and generation type 'normal', so memory-graph extraction,
     *      vectors indexing, TTS teardown, token display, and reasoning parse
     *      all see the message.
     *
     * Skipped when another generation is running (the recovery was torn down by
     * GENERATION_STARTED; a live Generate owns the events), when the chat
     * changed since recovery started, or when the terminal payload carried no
     * text (failed/cancelled jobs have nothing to announce — the reload still
     * happens so any partial server-persisted state becomes visible).
     *
     * @param {string} finalText Terminal job text (may be empty on failure)
     */
    async function finalizeLukerRecoveredGeneration(finalText = '', {
        expectedChatId = undefined,
        allowLoadedMessageText = false,
    } = {}) {
        if (lukerRecoveryFinalizeBusy) {
            return;
        }
        lukerRecoveryFinalizeBusy = true;
        try {
            const finalizingChatId = expectedChatId !== undefined ? expectedChatId : lukerRecoveryChatId;
            const wasBusyAnnounced = host.getIsSendPress();
            stopLukerGenerationRecovery();
            await host.reloadCurrentChat();

            if (wasBusyAnnounced || host.isGenerating() || (!host.getSelectedGroup() && host.getThisChid() === undefined)) {
                return;
            }
            if (finalizingChatId !== host.getCurrentChatId()) {
                return;
            }

            const chat = host.getChat();
            const messageId = chat.length - 1;
            const message = chat[messageId];
            if (!message || message.is_user) {
                return;
            }
            const effectiveText = finalText || (allowLoadedMessageText ? String(message.mes || '') : '');
            if (!effectiveText) {
                return;
            }

            host.extractMessageById(messageId);
            host.redrawMessageBubble(messageId);
            await host.saveChatConditional();

            await eventSource.emit(event_types.GENERATION_ENDED, chat.length);
            await eventSource.emit(event_types.MESSAGE_RECEIVED, messageId, 'normal');
            await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, messageId, 'normal');

            host.playMessageSound();
            host.notifyMessageComplete(String(message.mes || ''), String(message.name || ''));
        } catch (error) {
            console.warn('[LukerGeneration] Failed to finalize recovered generation', error);
        } finally {
            lukerRecoveryFinalizeBusy = false;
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
        // Backend persisted the reply after ACK timeout and rotated chat integrity.
        // Re-sync local write snapshot + integrity from server BEFORE emitting
        // MESSAGE_RECEIVED or accepting the next turn so subsequent saves stay
        // incremental instead of tripping a 409 and falling back to full save.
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
        if (lukerRecoveryPollTimer) {
            clearInterval(lukerRecoveryPollTimer);
            lukerRecoveryPollTimer = null;
        }
        if (lukerRecoveryEventSource) {
            try { lukerRecoveryEventSource.close(); } catch { /* already closed */ }
            lukerRecoveryEventSource = null;
        }
        lukerRecoveryPollBusy = false;
        lukerRecoveryJobId = '';
        lukerRecoveryChatId = '';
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
            const characters = host.getCharacters();
            const thisChid = host.getThisChid();
            const charName = host.getName2() || (characters[thisChid]?.name) || '';
            const charAvatar = characters[thisChid]?.avatar
                ? host.getThumbnailUrl('avatar', characters[thisChid].avatar)
                : 'img/ai4.png';
            const escapeAttr = (s) => String(s).replace(/[<>&"']/g, c => ({
                '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', '\'': '&#39;',
            })[c] || c);
            const $ = getJQuery();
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

    async function startLukerGenerationRecovery() {
        stopLukerGenerationRecovery();

        const persistTarget = getLukerPersistTargetForCurrentChat();
        if (!persistTarget) {
            return;
        }

        const chatIdSnapshot = host.getCurrentChatId();

        try {
            const activeResponse = await doFetch('/api/backends/chat-completions/jobs/active', {
                method: 'POST',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({ persist_target: persistTarget }),
                cache: 'no-cache',
            });

            if (!activeResponse.ok) {
                return;
            }

            const activeData = await activeResponse.json();
            const activeJob = Array.isArray(activeData?.jobs) ? activeData.jobs[0] : null;
            if (!activeJob?.id) {
                return;
            }

            lukerRecoveryJobId = String(activeJob.id);
            lukerRecoveryChatId = chatIdSnapshot;
            lukerRecoveryLastSeq = Number(activeJob.last_seq || 0);
            renderLukerRecoveryPreview(activeJob.text || '', activeJob.status || 'running');

            // Prefer SSE for live updates; fall back to 1Hz polling if EventSource
            // isn't available (older browsers, restrictive proxies, etc).
            if (typeof getEventSourceCtor() === 'function') {
                startLukerRecoverySseStream(chatIdSnapshot);
            } else {
                startLukerRecoveryPollFallback(chatIdSnapshot);
            }
        } catch (error) {
            console.warn('Failed to query active generation jobs', error);
        }
    }

    function startLukerRecoverySseStream(chatIdSnapshot) {
        const url = `/api/backends/chat-completions/jobs/events-stream?id=${encodeURIComponent(lukerRecoveryJobId)}&after_seq=${lukerRecoveryLastSeq}`;
        const EventSourceCtor = getEventSourceCtor();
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
            if (lukerRecoveryChatId !== host.getCurrentChatId()) {
                stopLukerGenerationRecovery();
                return;
            }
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
            } else if (payload?.status === 'completed') {
                void finalizeLukerRecoveredGeneration(liveText);
            }
        };

        const handleEvent = (event) => {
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
            if (!lukerRecoveryEventSource) return;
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
                const stillHere = lukerRecoveryChatId === host.getCurrentChatId();
                stopLukerGenerationRecovery();
                if (stillHere) void host.reloadCurrentChat();
            }
        };
    }

    function startLukerRecoveryPollFallback(chatIdSnapshot) {
        void chatIdSnapshot;
        lukerRecoveryPollTimer = setInterval(async () => {
            if (lukerRecoveryPollBusy) {
                return;
            }

            if (lukerRecoveryChatId !== host.getCurrentChatId()) {
                stopLukerGenerationRecovery();
                return;
            }

            lukerRecoveryPollBusy = true;
            try {
                const statusResponse = await doFetch('/api/backends/chat-completions/jobs/status', {
                    method: 'POST',
                    headers: host.getRequestHeaders(),
                    body: JSON.stringify({ id: lukerRecoveryJobId }),
                    cache: 'no-cache',
                });

                if (!statusResponse.ok) {
                    stopLukerGenerationRecovery();
                    return;
                }

                const statusData = await statusResponse.json();
                renderLukerRecoveryPreview(statusData?.text || '', statusData?.status || 'running');

                if (statusData?.status === 'cancelled') {
                    stopLukerGenerationRecovery();
                    void host.reloadCurrentChat();
                    return;
                }

                if (statusData?.status === 'failed') {
                    stopLukerGenerationRecovery();
                    return;
                }

                if (statusData?.status === 'completed') {
                    await finalizeLukerRecoveredGeneration(String(statusData?.text || ''));
                }
            } catch (error) {
                console.warn('Failed to poll recovered generation status', error);
            } finally {
                lukerRecoveryPollBusy = false;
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
