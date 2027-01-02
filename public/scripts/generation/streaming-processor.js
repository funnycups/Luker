// SPDX-License-Identifier: AGPL-3.0-or-later

import { SWIPE_DIRECTION, SWIPE_SOURCE } from '../constants.js';
import { event_types, eventSource } from '../events.js';
import { t } from '../i18n.js';
import { mergeCitations, renderMessageCitations } from '../lib/citations.js';
import {
    computeAdaptiveStreamingIntervalMs,
    resolveBaseStreamingIntervalMs,
    syncSwipeExtraForStreamingFrame,
} from '../lib/chat-render-scheduler.js';
import { applyCodeBlockWrapSafety } from '../lib/code-block-wrap.js';
import { resolveStreamingFinalReturn, resolveStreamingFrameDisplay } from '../lib/streaming-tool-reply.js';
import { chat, scrollLock, setScrollLock } from '../state/chat-session-store.js';
import {
    amount_gen,
    main_api,
    setAmountGen,
    setStreamingProcessor,
    streamingProcessor,
} from '../state/generation-runtime-store.js';

export function createTempResponseLengthController(host) {
    const getEventSource = () => host.eventSource ?? eventSource;
    const getEventTypes = () => host.event_types ?? event_types;

    let originalResponseLength = -1;
    let lastApi = null;

    function isCustomized() {
        return originalResponseLength > -1;
    }

    /**
     * Save the current response length for the specified API.
     * @param {string} api API identifier
     * @param {number} responseLength New response length
     */
    function save(api, responseLength) {
        if (api === 'openai') {
            const oaiSettings = host.getOaiSettings();
            originalResponseLength = oaiSettings.openai_max_tokens;
            oaiSettings.openai_max_tokens = responseLength;
        } else {
            originalResponseLength = amount_gen;
            setAmountGen(responseLength);
        }

        lastApi = api;
        console.log('[TempResponseLength] Saved original response length:', originalResponseLength);
    }

    /**
     * Restore the original response length for the specified API.
     * @param {string|null} api API identifier
     * @returns {void}
     */
    function restore(api) {
        if (originalResponseLength === -1) {
            return;
        }
        if (!api && lastApi) {
            api = lastApi;
        }
        if (api === 'openai') {
            host.getOaiSettings().openai_max_tokens = originalResponseLength;
        } else {
            setAmountGen(originalResponseLength);
        }

        console.log('[TempResponseLength] Restored original response length:', originalResponseLength);
        originalResponseLength = -1;
        lastApi = null;
    }

    /**
     * Sets up an event hook to restore the original response length when the event is emitted.
     * @param {string} api API identifier
     * @returns {function(): void} Event hook function
     */
    function setupEventHook(api) {
        const es = getEventSource();
        const et = getEventTypes();
        const eventHook = () => {
            if (isCustomized()) {
                restore(api);
            }
        };

        switch (api) {
            case 'openai':
                es.once(et.CHAT_COMPLETION_SETTINGS_READY, eventHook);
                break;
            default:
                es.once(et.GENERATE_AFTER_DATA, eventHook);
                break;
        }

        return eventHook;
    }

    /**
     * Removes the event hook for the specified API.
     * @param {string} api API identifier
     * @param {function(): void} eventHook Previously set up event hook
     */
    function removeEventHook(api, eventHook) {
        const es = getEventSource();
        const et = getEventTypes();
        switch (api) {
            case 'openai':
                es.removeListener(et.CHAT_COMPLETION_SETTINGS_READY, eventHook);
                break;
            default:
                es.removeListener(et.GENERATE_AFTER_DATA, eventHook);
                break;
        }
    }

    return {
        isCustomized,
        save,
        restore,
        setupEventHook,
        removeEventHook,
    };
}

export function createStreamingProcessorClass(host) {
    const getEventSource = () => host.eventSource ?? eventSource;
    const getEventTypes = () => host.event_types ?? event_types;

    class StreamingProcessor {
        /**
         * Creates a new streaming processor.
         * @param {string} type Generation type
         * @param {boolean} forceName2 If true, force the use of name2
         * @param {Date} timeStarted Date when generation was started
         * @param {string} continueMessage Previous message if the type is 'continue'
         * @param {any} promptReasoning Prompt reasoning instance
         */
        constructor(type, forceName2, timeStarted, continueMessage, promptReasoning) {
            this.result = '';
            this.messageId = -1;
            /** @type {HTMLElement} */
            this.messageDom = null;
            /** @type {HTMLElement} */
            this.messageTextDom = null;
            /** @type {HTMLElement} */
            this.messageTimerDom = null;
            /** @type {HTMLElement} */
            this.messageTokenCounterDom = null;
            /** @type {HTMLTextAreaElement} */
            this.sendTextarea = document.querySelector('#send_textarea');
            this.type = type;
            this.force_name2 = forceName2;
            this.isStopped = false;
            this.isFinished = false;
            this.generator = this.nullStreamingGeneration;
            this.abortController = new AbortController();
            this.firstMessageText = '...';
            this.timeStarted = timeStarted;
            /** @type {number?} */
            this.timeToFirstToken = null;
            this.createdAt = new Date();
            this.continueMessage = type === 'continue' ? continueMessage : '';
            this.swipes = [];
            /** @type {import('../logprobs.js').TokenLogprobs[]} */
            this.messageLogprobs = [];
            this.toolCalls = [];
            this.toolCallPreview = '';
            this.showingToolCallPreview = false;
            // Populated from the streamed `state.finishReason` on each frame; used
            // by the auto-continue-on-truncated check after the stream settles.
            // null until at least one frame reports a terminal finish_reason.
            this.finishReason = null;
            // Initialize reasoning in its own handler
            this.reasoningHandler = new host.ReasoningHandler(timeStarted);
            /** @type {any} */
            this.promptReasoning = promptReasoning;
            /** @type {string[]} */
            this.images = [];
            /** @type {string?} */
            this.reasoningSignature = null;
            /** @type {object[]?} */
            this.reasoningBlocks = null;
            /** @type {object[]?} */
            this.reasoningDetails = null;
            /** @type {object[]?} */
            this.nativeParts = null;
            /** @type {object[]?} */
            this.nativeContentBlocks = null;
            /** @type {object[]?} */
            this.responsesOutputItems = null;
            /** @type {any[]?} */
            this.citations = null;
            /** @type {number} */
            this.chatEpoch = host.getChatTransitionEpoch();
            /** @type {number} */
            this.lastRenderedMessageId = -1;
            /** @type {string | null} */
            this.lastRenderedText = null;
            /** @type {HTMLElement | null} */
            this.lastRenderedTextDom = null;
            /** @type {string} */
            this.lastSyncedSwipeKey = '';
            /** @type {object | null} */
            this.lastSyncedSwipeExtraRef = null;
        }

        isStaleEpoch() {
            return this.chatEpoch !== host.getChatTransitionEpoch();
        }

        /**
         * Initializes DOM elements for the current message.
         * @param {number} messageId Current message ID
         * @param {boolean?} continueOnReasoning If continuing on reasoning
         */
        async #checkDomElements(messageId, continueOnReasoning = null) {
            if (this.messageDom === null || this.messageTextDom === null) {
                this.messageDom = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
                this.messageTextDom = this.messageDom?.querySelector('.mes_text');
                this.messageTimerDom = this.messageDom?.querySelector('.mes_timer');
                this.messageTokenCounterDom = this.messageDom?.querySelector('.tokenCounterDisplay');
            }
            if (continueOnReasoning) {
                await this.reasoningHandler.process(messageId, false, this.promptReasoning);
            }
            this.reasoningHandler.updateDom(messageId);
        }

        #updateMessageBlockVisibility() {
            if (this.type !== 'swipe' && this.messageDom instanceof HTMLElement && Array.isArray(this.toolCalls) && this.toolCalls.length > 0) {
                const shouldHide = ['', '...'].includes(this.result) && !this.showingToolCallPreview && !this.reasoningHandler.reasoning;
                this.messageDom.classList.toggle('displayNone', shouldHide);
            }
        }

        #syncActiveSwipeEntry(messageId, swipeId, processedText, isFinal) {
            const message = chat[messageId];
            if (!message || !Array.isArray(message.swipes)) {
                return;
            }
            if (!Array.isArray(message.swipe_info)) {
                message.swipe_info = [];
            }

            const swipeKey = `${messageId}:${swipeId}`;
            const previousSyncedRef = this.lastSyncedSwipeKey === swipeKey ? this.lastSyncedSwipeExtraRef : null;
            const { extra, nextSyncedExtraRef } = syncSwipeExtraForStreamingFrame({
                swipeInfoEntry: message.swipe_info[swipeId],
                messageExtra: message.extra,
                isFinal: Boolean(isFinal),
                lastSyncedExtraRef: previousSyncedRef,
            });
            this.lastSyncedSwipeKey = swipeKey;
            this.lastSyncedSwipeExtraRef = nextSyncedExtraRef;

            message.swipes[swipeId] = processedText;
            message.swipe_info[swipeId] = {
                send_date: message.send_date,
                gen_started: message.gen_started,
                gen_finished: message.gen_finished,
                extra,
            };
        }

        markUIGenStarted() {
            host.deactivateSendButtons();
        }

        markUIGenStopped() {
            host.unblockGeneration();
        }

        async onStartStreaming(text) {
            if (this.isStaleEpoch()) {
                return -1;
            }
            const continueOnReasoning = !!(this.type === 'continue' && this.promptReasoning.prefixReasoning);
            if (continueOnReasoning) {
                this.reasoningHandler.initContinue(this.promptReasoning);
            }

            let messageId = -1;

            await host.saveReply({ type: this.type, getMessage: text, fromStreaming: true });
            if (this.isStaleEpoch()) {
                return -1;
            }
            messageId = chat.length - 1;
            await this.#checkDomElements(messageId, continueOnReasoning);
            if (this.isStaleEpoch()) {
                return -1;
            }
            this.markUIGenStarted();
            host.hideSwipeButtons({ hideCounters: true });
            setScrollLock(false);
            host.scrollChatToBottom({ waitForFrame: true });
            return messageId;
        }

        async onProgressStreaming(messageId, text, isFinal) {
            if (this.isStaleEpoch()) {
                return;
            }
            const isContinue = this.type == 'continue';

            if (!isContinue && Array.isArray(this.swipes) && this.swipes.length > 0) {
                for (let i = 0; i < this.swipes.length; i++) {
                    this.swipes[i] = host.cleanUpMessage({
                        getMessage: this.swipes[i],
                        isImpersonate: false,
                        isContinue: false,
                        displayIncompleteSentences: true,
                        stoppingStrings: this.stoppingStrings,
                    });
                }
            }

            let processedText = host.cleanUpMessage({
                getMessage: text,
                isImpersonate: false,
                isContinue: isContinue,
                displayIncompleteSentences: !isFinal,
                stoppingStrings: this.stoppingStrings,
            });

            const charsToBalance = ['*', '"', '```', '~~~'];
            for (const char of charsToBalance) {
                if (!isFinal && host.isOdd(host.countOccurrences(processedText, char))) {
                    const separator = char.length > 1 ? '\n' : '';
                    processedText = processedText.trimEnd() + separator + char;
                }
            }

            if (!chat[messageId]) {
                return;
            }
            const mesChanged = chat[messageId].mes !== processedText;
            await this.#checkDomElements(messageId);
            if (this.isStaleEpoch() || !chat[messageId]) {
                return;
            }
            this.#updateMessageBlockVisibility();
            const currentTime = new Date();
            chat[messageId].mes = processedText;
            chat[messageId].gen_started = this.timeStarted;
            chat[messageId].gen_finished = currentTime;
            if (!chat[messageId].extra) {
                chat[messageId].extra = {};
            }
            chat[messageId].extra.time_to_first_token = this.timeToFirstToken;

            // Update reasoning
            await this.reasoningHandler.process(messageId, mesChanged, this.promptReasoning);
            if (this.isStaleEpoch() || !chat[messageId]) {
                return;
            }
            processedText = chat[messageId].mes;

            // Token count update.
            const tokenCountText = this.reasoningHandler.reasoning + processedText;
            const powerUser = host.getPowerUser();
            const currentTokenCount = isFinal && powerUser.message_token_count_enabled ? await this.#getTokenCount(tokenCountText) : 0;
            if (this.isStaleEpoch() || !chat[messageId]) {
                return;
            }
            if (currentTokenCount) {
                chat[messageId].extra.token_count = currentTokenCount;
                if (this.messageTokenCounterDom instanceof HTMLElement) {
                    this.messageTokenCounterDom.textContent = `${currentTokenCount}t`;
                }
            }

            const syncedActiveSwipe = (this.type == 'swipe' || this.type === 'continue') && Array.isArray(chat[messageId].swipes);
            if (syncedActiveSwipe) {
                this.#syncActiveSwipeEntry(messageId, chat[messageId].swipe_id, processedText, Boolean(isFinal));
            }

            const needsTextRender = Boolean(isFinal)
                || this.lastRenderedMessageId !== messageId
                || this.lastRenderedText !== processedText
                || this.lastRenderedTextDom !== this.messageTextDom;

            if (needsTextRender) {
                const formattedText = host.messageFormatting(
                    processedText,
                    chat[messageId].name,
                    chat[messageId].is_system,
                    chat[messageId].is_user,
                    messageId,
                    {},
                    false,
                );
                if (this.messageTextDom instanceof HTMLElement) {
                    if (powerUser.stream_fade_in) {
                        host.applyStreamFadeIn(this.messageTextDom, formattedText);
                    } else {
                        host.morphMessageHtml(this.messageTextDom, formattedText);
                    }
                    applyCodeBlockWrapSafety(this.messageTextDom);
                    this.lastRenderedMessageId = messageId;
                    this.lastRenderedText = processedText;
                    this.lastRenderedTextDom = this.messageTextDom;
                }
            }

            const timePassed = host.formatGenerationTimer(this.timeStarted, currentTime, currentTokenCount, this.reasoningHandler.getDuration(), this.timeToFirstToken);
            if (this.messageTimerDom instanceof HTMLElement) {
                this.messageTimerDom.textContent = timePassed.timerValue;
                this.messageTimerDom.title = timePassed.timerTitle;
            }

            if (!syncedActiveSwipe) {
                this.setFirstSwipe(messageId, Boolean(isFinal));
            }

            if (!scrollLock && !this.isStaleEpoch()) {
                host.scrollChatToBottom({ waitForFrame: true });
            }
        }

        /**
         * Gets the final message token count, returning promptly if generation is stopped while the count is pending.
         * A generation that was stopped before this point still gets counted: Stop aborts first and finalizes after,
         * so bailing out on an already aborted signal would drop the count of every stopped message.
         * @param {string} text Message text to count
         * @returns {Promise<number>} Token count, or 0 if generation was aborted while counting
         */
        async #getTokenCount(text) {
            const signal = this.abortController.signal;

            let onAbort;
            const aborted = new Promise(resolve => {
                onAbort = () => resolve(0);
                signal.addEventListener('abort', onAbort, { once: true });
            });

            try {
                return await Promise.race([host.resolveAssistantTokenCount(text), aborted]);
            } finally {
                signal.removeEventListener('abort', onAbort);
            }
        }

        /**
         * Finalizes an intermediary message after generation is complete, or a tool call is performed.
         * Performs essential message processing (code blocks, reasoning, swipes, attachments, events)
         * without the heavier finish operations (UI unlock - optional, auto-swipe, sound, save chat).
         * @param {number} messageId - The message ID to finalize.
         * @param {string} text - The message text.
         * @param {Object} options - Additional options for finalization.
         * @param {boolean} [options.unlockUI=true] - Whether to unlock the generation UI.
         * @param {boolean} [options.deferEmit=false] - Whether to defer event emission until persistence settles.
         * @param {boolean} [options.suppressEmit=false] - Whether to suppress event emission entirely.
         */
        async finalizeIntermediaryMessage(messageId, text, { unlockUI = true, deferEmit = false, suppressEmit = false }) {
            if (this.isStaleEpoch()) {
                return;
            }
            await this.onProgressStreaming(messageId, text, true);
            if (this.isStaleEpoch()) {
                return;
            }
            const messageElement = host.getChatElement().find(`.mes[mesid="${messageId}"]`);
            const message = chat[messageId];
            const prevFinishReason = message?.extra?.finish_reason ?? null;
            const isPauseTurnContinue = this.type === 'continue' && prevFinishReason === 'pause_turn';
            // Stamp before swipe_info clones extra. A non-stop reason (`tool_calls`,
            // `length`, `pause_turn`) keeps this turn from closing the tool task, so
            // the next prompt build will not strip the in-progress tail's records.
            // Infer `tool_calls` when the stream carried calls but the provider
            // omitted a finish reason — missing would look like a legacy close.
            if (message) {
                message.extra = message.extra || {};
                const finishReason = this.finishReason
                    || (Array.isArray(this.toolCalls) && this.toolCalls.length > 0 ? 'tool_calls' : '');
                if (finishReason) {
                    message.extra.finish_reason = String(finishReason);
                }
                // Persist provider-native replay metadata and citations BEFORE
                // syncMesToSwipe so swipe_info[swipe_id].extra captures them too.
                if (this.reasoningSignature) {
                    message.extra.reasoning_signature = this.reasoningSignature;
                } else if (!isPauseTurnContinue) {
                    delete message.extra.reasoning_signature;
                }
                if (Array.isArray(this.reasoningBlocks) && this.reasoningBlocks.length > 0) {
                    message.extra.reasoning_blocks = isPauseTurnContinue && Array.isArray(message.extra.reasoning_blocks)
                        ? [...message.extra.reasoning_blocks, ...this.reasoningBlocks]
                        : this.reasoningBlocks;
                } else if (!isPauseTurnContinue) {
                    delete message.extra.reasoning_blocks;
                }
                if (Array.isArray(this.reasoningDetails) && this.reasoningDetails.length > 0) {
                    message.extra.reasoning_details = this.reasoningDetails;
                } else if (!isPauseTurnContinue) {
                    delete message.extra.reasoning_details;
                }
                const isNonPauseContinue = this.type === 'continue' && !isPauseTurnContinue;
                if (isNonPauseContinue) {
                    delete message.extra.native_parts;
                    delete message.extra.native_content_blocks;
                    delete message.extra.responses_output_items;
                } else {
                    if (Array.isArray(this.nativeParts) && this.nativeParts.length > 0) {
                        message.extra.native_parts = this.nativeParts;
                    } else if (!isPauseTurnContinue) {
                        delete message.extra.native_parts;
                    }
                    if (Array.isArray(this.nativeContentBlocks) && this.nativeContentBlocks.length > 0) {
                        message.extra.native_content_blocks = isPauseTurnContinue && Array.isArray(message.extra.native_content_blocks)
                            ? [...message.extra.native_content_blocks, ...this.nativeContentBlocks]
                            : this.nativeContentBlocks;
                    } else if (!isPauseTurnContinue) {
                        delete message.extra.native_content_blocks;
                    }
                    if (Array.isArray(this.responsesOutputItems) && this.responsesOutputItems.length > 0) {
                        message.extra.responses_output_items = this.responsesOutputItems;
                    } else if (!isPauseTurnContinue) {
                        delete message.extra.responses_output_items;
                    }
                }
                if (this.type === 'continue') {
                    const mergedCitations = mergeCitations(message.extra.citations, this.citations);
                    if (mergedCitations) {
                        message.extra.citations = mergedCitations;
                    }
                } else if (Array.isArray(this.citations) && this.citations.length > 0) {
                    message.extra.citations = this.citations;
                } else {
                    delete message.extra.citations;
                }
                renderMessageCitations(message, messageElement, { sourcesLabel: t`Sources` });
            }
            await this.reasoningHandler.finish(messageId);
            if (this.isStaleEpoch()) {
                return;
            }
            host.addCopyToCodeBlocks(messageElement);

            if (message && Array.isArray(this.swipes) && this.swipes.length > 0) {
                const swipeInfoExtra = structuredClone(message.extra ?? {});
                host.clearPerSwipeExtraFields(swipeInfoExtra);
                delete swipeInfoExtra.swipe_tool_calls;
                const swipeInfo = {
                    send_date: message.send_date,
                    gen_started: message.gen_started,
                    gen_finished: message.gen_finished,
                    extra: swipeInfoExtra,
                };
                const swipeInfoArray = Array(this.swipes.length).fill().map(() => structuredClone(swipeInfo));
                host.parseReasoningInSwipes(this.swipes, swipeInfoArray, message.extra?.reasoning_duration);
                message.swipes.push(...this.swipes);
                message.swipe_info.push(...swipeInfoArray);
            }

            if (message) {
                host.syncMesToSwipe(messageId);
                host.saveLogprobsForActiveMessage(this.messageLogprobs.filter(Boolean), this.continueMessage);
            }

            if (message && Array.isArray(this.images) && this.images.length > 0) {
                await host.processImageAttachment(message, { imageUrls: this.images });
                if (this.isStaleEpoch()) {
                    return;
                }
                host.appendMediaToMessage(message, $(this.messageDom));
            }

            if (unlockUI) {
                this.markUIGenStopped();
            }

            host.finalizeAssistantMessageCore(this.messageId, {
                useLatestPrefix: !suppressEmit,
                redrawDom: true,
                redrawMode: 'block',
            });
            // deferEmit lets the streaming-finish path persist BEFORE notifying
            // extensions, so a MESSAGE_RECEIVED listener calling saveChatConditional
            // doesn't double-write the same message and produce a snapshot phantom
            // via BE content-dedup. The tool-call caller doesn't defer because its
            // emit ordering interacts with shouldStopGeneration — snapshot
            // self-healing covers that path.
            //
            // suppressEmit hard-skips these emits entirely; used by the
            // auto-continue-on-truncated chain to hide intermediate rounds
            // from extensions (they only see the merged final message).
            const es = getEventSource();
            const et = getEventTypes();
            if (!deferEmit && !suppressEmit) {
                await es.emit(et.MESSAGE_RECEIVED, this.messageId, this.type);
                if (this.isStaleEpoch()) {
                    return;
                }
                await es.emit(et.CHARACTER_MESSAGE_RENDERED, this.messageId, this.type);
            }

            if (!deferEmit && !this.isStaleEpoch()) {
                host.updateSwipeCounter(messageId, { message, messageElement });
            }
        }

        async onFinishStreaming(messageId, text, { suppress = false, deferredGenerationIds = [] } = {}) {
            if (this.isStaleEpoch()) {
                return;
            }
            // suppress=true is the auto-continue-on-truncated intermediate-round
            // contract: the just-finished round's text is already accumulated in
            // chat[i].mes via onProgressStreaming, but we must NOT emit
            // MESSAGE_RECEIVED / CHARACTER_MESSAGE_RENDERED / GENERATION_ENDED,
            // NOT persist to disk, NOT play the completion sound, and NOT release
            // the send lock — the outer Generate() is about to recursively invoke
            // Generate('continue') for another round.
            if (suppress) {
                await this.finalizeIntermediaryMessage(messageId, text, { unlockUI: false, deferEmit: true, suppressEmit: true });
                return;
            }

            // Keep generation completion and message events behind persistence so
            // consumers cannot start another turn or read an uncommitted reply.
            await this.finalizeIntermediaryMessage(messageId, text, { unlockUI: false, deferEmit: true });
            if (this.isStaleEpoch()) {
                return;
            }

            const isAborted = this.abortController.signal.aborted;
            if (!isAborted && host.getPowerUser().auto_swipe && host.generatedTextFiltered(text)) {
                this.markUIGenStopped();
                return await host.swipe(null, SWIPE_DIRECTION.RIGHT, { source: SWIPE_SOURCE.AUTO_SWIPE, repeated: true, forceMesId: chat.length - 1 });
            }
            // luker_generation_id is a protocol-layer ack/dedup token; it travels in
            // the request body of append/patch, not embedded in chat[i].extra. Keeping
            // it off the message keeps it off disk and out of snapshot diffs.
            // Only types that initiated Luker server persistence own this tracker;
            // swipe/continue must never inherit the previous turn's state unless
            // explicitly forwarded via deferredGenerationIds from a prior round.
            const tracksLukerPersistence = host.shouldUseLukerServerPersistenceForType(this.type);
            const serverPersistedReply = tracksLukerPersistence && host.isLastLukerReplyPersistedByServerForApi();
            const canUseIncrementalAppend = !isAborted
                && this.type === 'normal'
                && this.messageId >= 0
                && this.messageId === (chat.length - 1)
                && !chat[this.messageId]?.is_user
                && !serverPersistedReply;
            const localSaveStrategy = serverPersistedReply ? 'skip_local_save' : canUseIncrementalAppend ? 'append' : 'save';
            const normalizedDeferredIds = Array.isArray(deferredGenerationIds)
                ? deferredGenerationIds.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
                : [];
            const currentRoundGenerationId = tracksLukerPersistence
                ? String(host.getLastLukerGenerationIdForApi() || '').trim()
                : '';
            const allGenerationIds = [...new Set([
                ...normalizedDeferredIds,
                ...(currentRoundGenerationId ? [currentRoundGenerationId] : []),
            ])];
            const commitGenerationId = currentRoundGenerationId || allGenerationIds[allGenerationIds.length - 1] || '';
            const ackSaveOptions = {
                lukerGenerationId: commitGenerationId,
                ...(allGenerationIds.length > 1 ? { lukerGenerationIds: allGenerationIds } : {}),
            };
            if (tracksLukerPersistence || normalizedDeferredIds.length > 0) {
                host.logLukerPersistenceDebug(main_api, 'save_decision', {
                    type: this.type,
                    strategy: localSaveStrategy,
                    generation_id: commitGenerationId,
                    ...(allGenerationIds.length > 1 ? { generation_ids: allGenerationIds } : {}),
                    server_persisted: serverPersistedReply,
                    aborted: isAborted,
                    message_id: this.messageId,
                });
            }
            if (serverPersistedReply) {
                await host.reconcileServerPersistedReply(() => this.isStaleEpoch());
            } else if (canUseIncrementalAppend) {
                const appended = await host.appendChatMessages([chat[this.messageId]], 0, {
                    ...ackSaveOptions,
                    streamingMessageIndex: this.messageId,
                });
                if (!appended && !this.isStaleEpoch()) {
                    await host.saveChatConditional(ackSaveOptions);
                }
            } else {
                await host.saveChatConditional(ackSaveOptions);
            }
            if (this.isStaleEpoch()) {
                return;
            }

            this.markUIGenStopped();
            const es = getEventSource();
            const et = getEventTypes();
            await es.emit(et.MESSAGE_RECEIVED, this.messageId, this.type);
            if (this.isStaleEpoch()) {
                return;
            }
            await es.emit(et.CHARACTER_MESSAGE_RENDERED, this.messageId, this.type);
            host.updateSwipeCounter(this.messageId);

            if (!this.isStaleEpoch()) {
                host.playMessageSound();
                host.notifyMessageComplete(String(chat[this.messageId]?.mes ?? text), String(chat[this.messageId]?.name || ''));
            }
        }

        onErrorStreaming() {
            this.abortController.abort();
            this.isStopped = true;
            if (streamingProcessor === this) {
                setStreamingProcessor(null);
            }

            if (this.isStaleEpoch()) {
                return;
            }

            this.markUIGenStopped();

            const noEmitTypes = ['swipe', 'continue'];
            if (!noEmitTypes.includes(this.type)) {
                const es = getEventSource();
                const et = getEventTypes();
                es.emit(et.MESSAGE_RECEIVED, this.messageId, this.type);
                es.emit(et.CHARACTER_MESSAGE_RENDERED, this.messageId, this.type);
            }
        }

        setFirstSwipe(messageId, isFinal = true) {
            if (this.type !== 'swipe') {
                if (Array.isArray(chat[messageId].swipes) && chat[messageId].swipes.length === 1 && chat[messageId].swipe_id === 0) {
                    this.#syncActiveSwipeEntry(messageId, 0, chat[messageId].mes, isFinal);
                }
            }
        }

        onStopStreaming() {
            this.abortController.abort();
            this.isFinished = true;
        }

        /**
         * @returns {AsyncGenerator<{ text: string, toolCallPreview?: string, swipes: string[], logprobs: import('../logprobs.js').TokenLogprobs, toolCalls: any[], state: any }, void, void>}
         */
        async* nullStreamingGeneration() {
            throw new Error('Generation function for streaming is not hooked up');
        }

        async generate() {
            const getFinalReturn = () => resolveStreamingFinalReturn({
                result: this.result,
                toolCallPreview: this.toolCallPreview,
                showingToolCallPreview: this.showingToolCallPreview,
                hasCompletedToolCalls: Array.isArray(this.toolCalls) && this.toolCalls.length > 0,
            });
            if (this.isStaleEpoch()) {
                return getFinalReturn();
            }
            if (this.messageId == -1) {
                this.messageId = await this.onStartStreaming(this.firstMessageText);
                if (this.isStaleEpoch()) {
                    return getFinalReturn();
                }
                await host.delay(1); // delay for message to be rendered
                if (this.isStaleEpoch()) {
                    return getFinalReturn();
                }
                setScrollLock(false);
            }

            // Stopping strings are expensive to calculate, especially with macros enabled. To remove stopping strings
            // when streaming, we cache the result of getStoppingStrings instead of calling it once per token.
            const isContinue = this.type == 'continue';
            this.stoppingStrings = host.getStoppingStrings(false, isContinue, main_api);

            try {
                const baseIntervalMs = resolveBaseStreamingIntervalMs(host.getPowerUser().streaming_fps);
                const sw = new host.Stopwatch(baseIntervalMs);
                const timestamps = [];
                for await (const { text: output, toolCallPreview, swipes, logprobs, toolCalls, state } of this.generator()) {
                    const now = Date.now();
                    timestamps.push(now);
                    if (!this.timeToFirstToken) {
                        this.timeToFirstToken = now - this.createdAt.getTime();
                    }
                    if (this.isStopped || this.abortController.signal.aborted || this.isStaleEpoch()) {
                        return getFinalReturn();
                    }

                    this.toolCalls = toolCalls;
                    const displayStep = resolveStreamingFrameDisplay({
                        output,
                        toolCallPreview,
                        previousResult: this.result,
                        previousShowingPreview: this.showingToolCallPreview,
                    });
                    this.result = displayStep.committedResult;
                    this.toolCallPreview = displayStep.toolCallPreview;
                    this.showingToolCallPreview = displayStep.showingToolCallPreview;
                    this.swipes = Array.from(swipes ?? []);
                    if (logprobs) {
                        this.messageLogprobs.push(...(Array.isArray(logprobs) ? logprobs : [logprobs]));
                    }
                    // Get the updated reasoning string into the handler
                    this.reasoningHandler.updateReasoning(this.messageId, state?.reasoning);
                    this.images = state?.images ?? [];
                    this.reasoningSignature = state?.signature ?? null;
                    this.reasoningBlocks = Array.isArray(state?.reasoningBlocks)
                        ? state.reasoningBlocks.filter(Boolean)
                        : null;
                    if (Array.isArray(this.reasoningBlocks) && this.reasoningBlocks.length === 0) {
                        this.reasoningBlocks = null;
                    }
                    this.reasoningDetails = Array.isArray(state?.reasoningDetails)
                        ? state.reasoningDetails.filter(Boolean)
                        : null;
                    if (Array.isArray(this.reasoningDetails) && this.reasoningDetails.length === 0) {
                        this.reasoningDetails = null;
                    }
                    this.nativeParts = Array.isArray(state?.nativeParts) && state.nativeParts.length > 0
                        ? state.nativeParts.filter(Boolean)
                        : null;
                    this.nativeContentBlocks = Array.isArray(state?.nativeContentBlocks) && state.nativeContentBlocks.length > 0
                        ? state.nativeContentBlocks.filter(Boolean)
                        : null;
                    this.responsesOutputItems = Array.isArray(state?.responsesOutputItems) && state.responsesOutputItems.length > 0
                        ? state.responsesOutputItems.filter(Boolean)
                        : null;
                    this.citations = Array.isArray(state?.citations) && state.citations.length > 0
                        ? state.citations.filter(Boolean)
                        : null;
                    if (state?.finishReason) {
                        this.finishReason = String(state.finishReason);
                    }
                    if (this.isStaleEpoch()) {
                        return getFinalReturn();
                    }
                    await getEventSource().emit(getEventTypes().STREAM_TOKEN_RECEIVED, displayStep.displayText);
                    if (this.isStaleEpoch()) {
                        return getFinalReturn();
                    }
                    const renderProgress = async () => {
                        const renderStart = performance.now();
                        await this.onProgressStreaming(this.messageId, this.continueMessage + displayStep.displayText);
                        const renderDurationMs = Math.max(0, performance.now() - renderStart);
                        sw.interval = computeAdaptiveStreamingIntervalMs({
                            baseIntervalMs,
                            renderDurationMs,
                        });
                    };
                    if (displayStep.firstToolPreview || displayStep.previewCleared) {
                        await renderProgress();
                        if (typeof sw.lastAction === 'number') {
                            sw.lastAction = Date.now();
                        }
                    } else {
                        await sw.tick(renderProgress);
                    }
                }
                const seconds = (timestamps[timestamps.length - 1] - timestamps[0]) / 1000;
                console.warn(`Stream stats: ${timestamps.length} tokens, ${seconds.toFixed(2)} seconds, rate: ${Number(timestamps.length / seconds).toFixed(2)} TPS`);
            } catch (err) {
                if (err?.lukerReplayPersisted) {
                    // Server persisted the final reply and released its WS replay buffer.
                    // Stop streaming quietly without emitting MESSAGE_RECEIVED on the
                    // incomplete placeholder; caller drains recovered finalization
                    // deterministically once generation state is unlocked.
                    host.queueReplayPersistedRecovery(host.getLastLukerGenerationIdForApi());
                    this.recoveredByServerPersistence = true;
                    this.abortController.abort();
                    this.isStopped = true;
                    if (streamingProcessor === this) {
                        setStreamingProcessor(null);
                    }
                    if (!this.isStaleEpoch()) {
                        this.markUIGenStopped();
                    }
                    return getFinalReturn();
                }
                // in the case of a self-inflicted abort, we have already cleaned up
                if (!this.isFinished) {
                    console.error(err);
                    this.onErrorStreaming();
                }
                return getFinalReturn();
            }

            this.isFinished = true;
            return getFinalReturn();
        }
    }

    return StreamingProcessor;
}
