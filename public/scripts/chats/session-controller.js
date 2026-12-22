// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    CharacterWriteError,
    mergeCharacterAttributes,
} from '../character/api-client.js';
import { buildBoundLorebooksPromptHtml } from '../character/delete-character-flow.js';
import { invalidateCharacterResource } from '../character/resource-read.js';
import { debounce_timeout } from '../constants.js';
import { event_types, eventSource } from '../events.js';
import { settleChatChanged, settleMessageDeleted } from '../floor-state.js';
import { t } from '../i18n.js';
import { isPlainObject } from '../lib/chat-integrity-recovery.js';
import { loadSoloCharacterAndChat } from '../lib/chat-transition-coordinator.js';
import { characters, this_chid } from '../state/character-catalog-store.js';
import {
    chat,
    chat_metadata,
    is_delete_mode,
    name2,
    neutralCharacterName,
    setChatLoading,
    setChatMetadata,
    setName2,
    setThisEditMesId,
    this_edit_mes_id,
} from '../state/chat-session-store.js';
import { setExtensionPrompts } from '../state/generation-runtime-store.js';
import { menu_type, setSelectedButton } from '../state/ui-shell-store.js';
import { showUndoToast } from '../undo-toast.js';
import {
    executeDeleteCharacterChatFlow,
    executeRenameChatFlow,
} from './lifecycle-flows.js';

/**
 * Server reasons for a refused chat rename. Every one of them has to reach the
 * user in readable form: the popup is the only feedback they get.
 * @type {Record<string, () => string>}
 */
export const CHAT_RENAME_FAILURE_REASONS = {
    target_name_exists: () => t`A chat with this name already exists.`,
    chat_not_found: () => t`This chat no longer exists. Reload the chat list and try again.`,
    invalid_name: () => t`The new name is empty.`,
    invalid_request: () => t`The server rejected the rename request.`,
    source_changed: () => t`The chat changed while it was being renamed. Try again.`,
    storage_read_only: () => t`Storage is read-only right now.`,
};

/**
 * Readable explanation for a failed chat rename.
 * @param {number} status HTTP status; 0 when the request never reached the server
 * @param {{error?: string, detail?: string, message?: string}|null} payload Parsed response body
 * @returns {string}
 */
export function describeChatRenameFailure(status, payload) {
    const code = payload && typeof payload.error === 'string' ? payload.error : '';
    const describe = CHAT_RENAME_FAILURE_REASONS[code];
    if (describe) {
        return describe();
    }
    if (!status) {
        return t`Could not reach the server.`;
    }
    return t`The server refused the rename.`;
}

/**
 * Creates the controller managing chat session lifecycle, loading, deletion,
 * creation, renaming, closing, message deletion, and chat history listing.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createChatSessionController(host) {
    function releaseChatTransition(expectedEpoch = undefined) {
        if (host.endChatTransition(expectedEpoch)) {
            setChatLoading(false);
            return true;
        }
        return false;
    }

    async function refreshVisibleDeletedChatViews(fileName = '') {
        if ($('#select_chat_popup').is(':visible')) {
            await displayPastChats(fileName ? [fileName] : []);
        }

        if (document.querySelector('#chat .welcomePanel')) {
            await host.openWelcomeScreen({ force: true });
        }
    }

    async function deleteCharacterChatInternal(characterId, fileName, { mediaPrompt = true, skipSwitchGuard = false } = {}) {
        return await executeDeleteCharacterChatFlow({
            unshallowCharacter: host.unshallowCharacter,
            get characters() { return characters; },
            getSelectedGroup: () => host.getSelectedGroup(),
            getThisChid: () => this_chid,
            confirmChatSwitchGuard: host.confirmChatSwitchGuard,
            releaseChatTransition,
            fetchMediaDeletionCandidates: host.fetchMediaDeletionCandidates,
            promptMediaDeletion: host.promptMediaDeletion,
            promptBoundLorebooksDeletion: async (entries) => {
                const promptHtml = buildBoundLorebooksPromptHtml(entries, {
                    escapeHtml: (value) => host.DOMPurify.sanitize(String(value ?? '')),
                    t,
                });
                const decision = await host.callGenericPopup(promptHtml, host.POPUP_TYPE.CONFIRM);
                return decision === host.POPUP_RESULT.AFFIRMATIVE;
            },
            flushPendingSettingsSave: host.flushPendingSettingsSave,
            getRequestHeaders: host.getRequestHeaders,
            fetch: (...args) => globalThis.fetch(...args),
            reconcileServerSettingsDelta: host.reconcileServerSettingsDelta,
            syncAfterLorebooksMutated: host.syncAfterBatchLorebooksMutated,
            buildDefaultChatName: (charObj) => `${host.sanitizeDefaultChatPrefix(host.getCharacterName(charObj))} - ${host.humanizedDateTime()}`,
            transitionToReplacementChat: async (_cid, replacementChatName) => {
                const isOpenOutdated = host.startChatOpen?.();
                host.beginChatTransition();
                setChatMetadata({});
                const expectedChid = this_chid;
                const replaceEpoch = await clearChat({ clearData: true });
                let enteredGetChat = false;
                try {
                    const liveChid = this_chid;
                    const liveCharacters = characters;
                    if (
                        !isOpenOutdated?.()
                        && replaceEpoch !== null
                        && host.getChatTransitionEpoch() === replaceEpoch
                        && liveChid === expectedChid
                        && liveCharacters[liveChid]
                    ) {
                        liveCharacters[liveChid].chat = replacementChatName;
                        $('#selected_chat_pole').val(replacementChatName);
                        enteredGetChat = true;
                        await getChat();
                    }
                } finally {
                    if (!enteredGetChat && replaceEpoch !== null) {
                        releaseChatTransition(replaceEpoch);
                    }
                }
            },
            reopenRestoredChat: async (_cid, restoredFileBase) => {
                $('#selected_chat_pole').val(restoredFileBase);
                await openCharacterChat(restoredFileBase, { skipSwitchGuard: true });
            },
            refreshVisibleDeletedChatViews,
            showUndoToast,
            emitEvent: (type, payload) => eventSource.emit(type, payload),
            eventTypes: event_types,
            get toastr() { return globalThis.toastr; },
            t,
        }, characterId, fileName, { mediaPrompt, skipSwitchGuard });
    }

    async function delChat(chatfile, options = {}) {
        const fileName = String(chatfile || '').replace(/\.jsonl$/i, '');
        if (!fileName) {
            return false;
        }

        return await deleteCharacterChatInternal(String(this_chid), fileName, options);
    }

    /**
     * Deletes a character chat by its name.
     * @param {string} characterId Character ID to delete chat for
     * @param {string} fileName Name of the chat file to delete (without .jsonl extension)
     * @param {object} [options={}] Options for the deletion.
     * @param {boolean} [options.mediaPrompt=true] Whether to offer associated media for deletion.
     * @returns {Promise<void>} A promise that resolves when the chat is deleted.
     */
    async function deleteCharacterChatByName(characterId, fileName, options = {}) {
        return await deleteCharacterChatInternal(String(characterId), fileName, options);
    }

    async function replaceCurrentChat() {
        const isOpenOutdated = host.startChatOpen?.();
        const expectedChid = this_chid;
        const replaceEpoch = await clearChat({ clearData: true });
        let enteredGetChat = false;
        let transitionReleased = false;
        const finishReplaceTransition = () => {
            if (!transitionReleased && replaceEpoch !== null) {
                transitionReleased = true;
                releaseChatTransition(replaceEpoch);
            }
        };

        try {
            const initialChid = this_chid;
            const initialCharacters = characters;
            if (isOpenOutdated?.() || replaceEpoch === null || host.getChatTransitionEpoch() !== replaceEpoch || initialChid !== expectedChid || !initialCharacters[initialChid]) {
                return;
            }
            const chatsResponse = await globalThis.fetch('/api/characters/chats', {
                method: 'POST',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({ avatar_url: initialCharacters[initialChid].avatar }),
            });

            if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== replaceEpoch || this_chid !== expectedChid) {
                return;
            }
            if (chatsResponse.ok) {
                const chats = Object.values(await chatsResponse.json());
                if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== replaceEpoch || this_chid !== expectedChid) {
                    return;
                }
                chats.sort((a, b) => host.sortMoments(host.timestampToMoment(a.last_mes), host.timestampToMoment(b.last_mes)));

                const liveChid = this_chid;
                const liveCharacters = characters;
                if (chats.length && typeof chats[0] === 'object') {
                    // pick existing chat
                    liveCharacters[liveChid].chat = chats[0].file_name.replace(/\.jsonl$/i, '');
                    $('#selected_chat_pole').val(liveCharacters[liveChid].chat);
                    await updateRemoteChatName(liveChid, liveCharacters[liveChid].chat);
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== replaceEpoch || this_chid !== expectedChid) {
                        return;
                    }
                    enteredGetChat = true;
                    await getChat();
                } else {
                    // start new chat
                    liveCharacters[liveChid].chat = `${name2} - ${host.humanizedDateTime()}`;
                    $('#selected_chat_pole').val(liveCharacters[liveChid].chat);
                    await updateRemoteChatName(liveChid, liveCharacters[liveChid].chat);
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== replaceEpoch || this_chid !== expectedChid) {
                        return;
                    }
                    enteredGetChat = true;
                    await getChat();
                }
            } else {
                finishReplaceTransition();
                return await host.reloadAfterChatLoadError(new Error(`Chat list could not be loaded (HTTP ${chatsResponse.status})`));
            }
        } finally {
            if (!enteredGetChat) {
                finishReplaceTransition();
            }
        }
    }

    /**
     * Visually removes all chat message elements.
     * @param {object} [options] Options
     * @param {boolean} [options.clearData=false] Optionally clear the chat array's contents.
     * @param {function(): boolean} [options.isCurrent] Whether the originating chat entry still owns the clear.
     */
    async function clearChat({ clearData = false, isCurrent = undefined } = {}) {
        const chatElement = host.getChatElement();

        if (isCurrent) {
            await host.saveItemizedPrompts(host.getCurrentChatId());
            if (!isCurrent()) return null;
        }

        let clearEpoch = null;
        if (clearData) {
            host.beginChatTransition();
            clearEpoch = host.getChatTransitionEpoch();
            setChatLoading(true);
            host.startChatLoad?.();
        }

        try {
            host.stopLukerGenerationRecovery();
            host.cancelDebouncedChatSave();
            host.cancelDebouncedMetadataSave();
            host.closeMessageEditor();
            setExtensionPrompts({});
            if (is_delete_mode) {
                $('#dialogue_del_mes_cancel').trigger('click');
            }
            // This will also remove non '.mes' elements, e.g. '<div id="show_more_messages">Show more messages</div>'.
            chatElement.children().remove();
            chatElement.removeClass('chat_opened');
            if ($('.zoomed_avatar[forChar]').length) {
                console.debug('saw avatars to remove');
                $('.zoomed_avatar[forChar]').remove();
            } else {
                console.debug('saw no avatars');
            }

            if (!isCurrent) await host.saveItemizedPrompts(host.getCurrentChatId());
            host.getItemizedPrompts().length = 0;

            if (clearData && (!isCurrent || isCurrent()) && host.getChatTransitionEpoch() === clearEpoch) {
                chat.length = 0;
                // Revoke write authority in the same synchronous turn as clearing chat[]
                // so concurrent saves during reload/switch never see an empty chat with
                // a valid integrity token.
                setChatMetadata({});
            }
            return clearEpoch;
        } catch (error) {
            if (clearEpoch !== null) {
                releaseChatTransition(clearEpoch);
            }
            throw error;
        }
    }

    async function deleteLastMessage() {
        const chatElement = host.getChatElement();
        const deletedMessage = chat[chat.length - 1];
        const deletedPlayableSeq = deletedMessage && !deletedMessage.is_system
            ? chat.reduce((count, message) => count + (message && !message.is_system ? 1 : 0), 0)
            : null;
        const deletedAssistantSeq = deletedMessage && !deletedMessage.is_system && !deletedMessage.is_user
            ? chat.reduce((count, message) => count + (message && !message.is_system && !message.is_user ? 1 : 0), 0)
            : null;
        const deletedIndex = chat.length - 1;
        chat.length = deletedIndex;
        chatElement.children('.mes').last().remove();
        await settleMessageDeleted(deletedIndex);
        const finalLength = chat.length;
        await eventSource.emit(event_types.MESSAGE_DELETED, finalLength, {
            kind: 'delete',
            deletedFromIndex: deletedIndex,
            deletedPlayableSeqFrom: deletedPlayableSeq,
            deletedPlayableSeqTo: deletedPlayableSeq,
            deletedAssistantSeqFrom: deletedAssistantSeq,
            deletedAssistantSeqTo: deletedAssistantSeq,
        });
    }

    function getMessageDeletionStartId(id, deleteToolCalls = true) {
        const message = chat[id];
        if (!deleteToolCalls || message?.is_user || message?.is_system) {
            return id;
        }

        let startId = id;
        while (startId > 0) {
            const previousMessage = chat[startId - 1];
            if (!previousMessage?.is_system || !Array.isArray(previousMessage.extra?.tool_invocations)) {
                break;
            }
            startId--;
        }

        return startId;
    }

    /**
     * Deletes a message from the chat by its ID, optionally asking for confirmation.
     * @param {number} id The ID of the message to delete.
     * @param {number} [swipeDeletionIndex] Deletes the swipe with that index.
     * @param {boolean} [askConfirmation=false] Whether to ask for confirmation before deleting.
     * @param {boolean} [deleteToolCalls=true] Whether to delete preceding tool-call messages.
     */
    async function deleteMessage(id, swipeDeletionIndex = undefined, askConfirmation = false, deleteToolCalls = true) {
        const chatElement = host.getChatElement();
        const canDeleteSwipe = swipeDeletionIndex !== undefined && swipeDeletionIndex !== null;
        if (canDeleteSwipe) {
            if (swipeDeletionIndex < 0) {
                throw new Error('Swipe index cannot be negative');
            }
            if (!Array.isArray(chat[id].swipes)) {
                throw new Error('Message has no swipes to delete');
            }
            if (chat[id].swipes.length <= swipeDeletionIndex) {
                throw new Error('Swipe index out of bounds');
            }
        }

        const minId = host.getFirstDisplayedMessageId();
        const messageElement = chatElement.find(`.mes[mesid="${id}"]`);
        if (messageElement.length === 0) {
            return;
        }

        let deleteOnlySwipe = canDeleteSwipe;
        if (askConfirmation) {
            const result = await host.callGenericPopup(t`Are you sure you want to delete this message?`, host.POPUP_TYPE.CONFIRM, null, {
                okButton: canDeleteSwipe ? t`Delete Swipe` : t`Delete Message`,
                cancelButton: 'Cancel',
                customButtons: canDeleteSwipe ? [t`Delete Message`] : null,
            });
            if (!result) {
                return;
            }
            deleteOnlySwipe = canDeleteSwipe && result === host.POPUP_RESULT.AFFIRMATIVE; // Default button, not the custom one
        }

        if (deleteOnlySwipe) {
            await host.deleteSwipe(swipeDeletionIndex, id);
            return;
        }

        const liveChat = chat;
        const firstMessageId = getMessageDeletionStartId(id, deleteToolCalls);
        const messageIds = Array.from({ length: id - firstMessageId + 1 }, (_, index) => id - index);

        const deletedPlayablePrefix = liveChat
            .slice(0, firstMessageId)
            .reduce((count, message) => count + (message && !message.is_system ? 1 : 0), 0);
        const deletedPlayableCount = liveChat
            .slice(firstMessageId, id + 1)
            .reduce((count, message) => count + (message && !message.is_system ? 1 : 0), 0);
        const deletedAssistantPrefix = liveChat
            .slice(0, firstMessageId)
            .reduce((count, message) => count + (message && !message.is_system && !message.is_user ? 1 : 0), 0);
        const deletedAssistantCount = liveChat
            .slice(firstMessageId, id + 1)
            .reduce((count, message) => count + (message && !message.is_system && !message.is_user ? 1 : 0), 0);

        // Delete from the end so earlier indices remain stable.
        for (const messageId of messageIds) {
            liveChat.splice(messageId, 1);
            chatElement.find(`.mes[mesid="${messageId}"]`).remove();
            host.deleteItemizedPromptForMessage(messageId);
        }

        chat_metadata.tainted = true;

        const startIndex = firstMessageId <= minId ? firstMessageId : null;
        host.updateViewMessageIds(startIndex);
        const patched = await host.patchChatMessages(messageIds.map(messageId => ({ op: 'remove', path: `/${messageId}` })));
        if (!patched) {
            // Delete already mutated chat[] synchronously above; if the patch fetch
            // failed, the snapshot was invalidated and chat[] now disagrees with BE.
            // Awaiting saveChatConditional here forces an immediate full-save resync;
            // a 1-second debounce would leave a window where a subsequent send
            // appends into a stale BE state and produces the "ghost /1" symptom.
            await host.saveChatConditional();
        }

        if (this_edit_mes_id === id) {
            setThisEditMesId(undefined);
        }

        host.refreshSwipeButtons();

        await settleMessageDeleted(firstMessageId);
        const finalLength = chat.length;
        await eventSource.emit(event_types.MESSAGE_DELETED, finalLength, {
            kind: 'delete',
            deletedFromIndex: firstMessageId,
            deletedPlayableSeqFrom: deletedPlayableCount > 0 ? deletedPlayablePrefix + 1 : null,
            deletedPlayableSeqTo: deletedPlayableCount > 0 ? deletedPlayablePrefix + deletedPlayableCount : null,
            deletedAssistantSeqFrom: deletedAssistantCount > 0 ? deletedAssistantPrefix + 1 : null,
            deletedAssistantSeqTo: deletedAssistantCount > 0 ? deletedAssistantPrefix + deletedAssistantCount : null,
        });
    }

    /**
     * Reloads the current chat unsafely, without mutex protection.
     * Use `reloadCurrentChat` instead to ensure thread safety.
     * @returns {Promise<void>} A promise that resolves when the chat is reloaded.
     */
    async function reloadCurrentChatUnsafe() {
        const isOpenOutdated = host.startChatOpen?.();
        host.preserveNeutralChat();
        const clearEpoch = await clearChat({ clearData: true });
        let handedOff = false;
        try {
            if (isOpenOutdated?.() || (clearEpoch !== null && host.getChatTransitionEpoch() !== clearEpoch)) {
                return;
            }

            const selectedGroup = host.getSelectedGroup();
            if (selectedGroup) {
                handedOff = true;
                await host.getGroupChat(selectedGroup, true);
            } else if (this_chid !== undefined) {
                handedOff = true;
                await getChat();
            } else {
                handedOff = true;
                host.resetChatState();
                const neutralEpoch = host.getChatTransitionEpoch();
                host.restoreNeutralChat();
                try {
                    await host.loadCharacters();
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== neutralEpoch) {
                        return;
                    }
                    // Restore the previous preset before the display lane resolves
                    // preset-scoped regex rules.
                    await host.maybeApplyCharacterBoundPreset();
                    if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== neutralEpoch) {
                        return;
                    }
                } finally {
                    releaseChatTransition(neutralEpoch);
                }
                await host.printMessages();
                if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== neutralEpoch) {
                    return;
                }
                await settleChatChanged();
                if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== neutralEpoch) {
                    return;
                }
                await eventSource.emit(event_types.CHAT_CHANGED, host.getCurrentChatId());
            }
        } finally {
            if (!handedOff && clearEpoch !== null) {
                releaseChatTransition(clearEpoch);
            }
        }

        if (isOpenOutdated?.()) {
            return;
        }
        host.refreshSwipeButtons();
    }

    async function getChat() {
        const expectedChid = this_chid;
        const initialCharacter = expectedChid !== undefined ? characters[expectedChid] : null;
        if (!initialCharacter) {
            releaseChatTransition();
            return;
        }
        host.ensureChatTransition();
        setChatLoading(true);
        host.startChatLoad?.();
        // Revoke write authority until the reloaded chat payload is validated.
        setChatMetadata({});
        const expectedAvatar = String(initialCharacter.avatar || '');
        const initialChat = String(initialCharacter.chat || '');
        let expectedChat = null;
        const isOpenOutdated = host.watchChatOpens?.();
        const loadGuard = host.getChatTransitionCoordinator().beginSoloChatLoad(() => {
            if (isOpenOutdated?.()) {
                return false;
            }
            const liveChid = this_chid;
            if (host.getSelectedGroup() || String(liveChid) !== String(expectedChid)) {
                return false;
            }
            const current = characters[liveChid];
            if (!current || String(current.avatar || '') !== expectedAvatar) {
                return false;
            }
            if (expectedChat !== null && String(current.chat || '') !== expectedChat) {
                return false;
            }
            return true;
        });
        let transitionFinished = false;
        const finishLoadTransition = () => {
            if (!transitionFinished) {
                transitionFinished = true;
                if (loadGuard.endTransition()) {
                    setChatLoading(false);
                }
            }
        };

        try {
            const loadResult = await loadSoloCharacterAndChat({
                initialChat,
                unshallowCharacter: () => host.unshallowCharacter(expectedChid),
                resolveChatName: () => String(characters[expectedChid].chat || ''),
                onExpectedChatResolved: (chatName) => {
                    expectedChat = chatName;
                },
                fetchChatData: async (chatName) => {
                    const targetCharacter = characters[expectedChid];
                    const response = await globalThis.fetch('/api/chats/get', {
                        method: 'POST',
                        headers: host.getRequestHeaders(),
                        cache: 'no-cache',
                        body: JSON.stringify({
                            ch_name: host.getCharacterName(targetCharacter),
                            file_name: chatName,
                            avatar_url: expectedAvatar,
                        }),
                    });
                    if (!loadGuard.isCurrent()) {
                        return null;
                    }

                    if (!response.ok) {
                        throw new Error('Chat could not be loaded');
                    }

                    const payload = await response.json();
                    if (!loadGuard.isCurrent()) {
                        return null;
                    }
                    return payload;
                },
                isCurrent: () => loadGuard.isCurrent(),
            });
            if (loadResult.stale) {
                return;
            }
            const data = loadResult.data;

            // Corrupted chat file — lock saves and reload so empty memory cannot overwrite server data
            if (data?.corrupted) {
                finishLoadTransition();
                return await host.reloadAfterChatLoadError(new Error('Chat data is corrupted'));
            }

            const liveChat = chat;
            let isNewChatOnServer = false;
            if (Array.isArray(data) && data.length > 0) {
                if (!isPlainObject(data[0])) {
                    throw new Error('Unexpected chat payload');
                }
                /** @type {ChatHeader} */
                const chatHeader = data.shift();
                setChatMetadata(isPlainObject(chatHeader?.chat_metadata) ? chatHeader.chat_metadata : {});
                liveChat.splice(0, liveChat.length, ...data);
            } else if (data?.new_chat === true || (Array.isArray(data) && data.length === 0)) {
                // New chat (data.new_chat === true) or legacy empty response
                liveChat.splice(0, liveChat.length);
                setChatMetadata({});
                isNewChatOnServer = true;
            } else {
                // Do not treat an unexpected 200 payload as an empty chat and overwrite server data.
                throw new Error('Unexpected chat payload');
            }
            liveChat.forEach(host.ensureMessageMediaIsArray);

            const liveMetadata = chat_metadata;
            if (!liveMetadata.integrity) {
                liveMetadata.integrity = host.uuidv4();
            }
            finishLoadTransition();
            const target = host.resolveChatStateTarget();
            host.consumePendingForceOverwrite(target);
            if (isNewChatOnServer) {
                host.invalidateChatWriteSnapshot(target);
            } else {
                host.rememberChatMetadataSnapshot();
                host.rememberChatMessageSnapshot();
            }
            await getChatResult(loadGuard.isCurrent);
            if (!loadGuard.isCurrent()) {
                return;
            }
            const liveChid = this_chid;
            eventSource.emit(event_types.CHAT_LOADED, { detail: { id: liveChid, character: characters[liveChid] } });

            // Focus on the textarea if not already focused on a visible text input
            host.delay(debounce_timeout.short).then(() => {
                if (!loadGuard.isCurrent()) {
                    return;
                }
                if ($(document.activeElement).is('input:visible, textarea:visible')) {
                    return;
                }
                $('#send_textarea').trigger('click').trigger('focus');
            });
        } catch (error) {
            if (!loadGuard.isCurrent()) {
                return;
            }
            finishLoadTransition();
            return await host.reloadAfterChatLoadError(error);
        } finally {
            finishLoadTransition();
        }
    }

    async function getChatResult(isCurrent = () => true) {
        if (!isCurrent()) return;
        setName2(host.getCharacterName(characters[this_chid]));
        // Both first-message regex processing and the display lane resolve
        // preset-scoped regex rules, so character-bound and name-matched presets
        // must finish applying before getFirstMessage and printMessages run.
        // The CHAT_CHANGED handlers run after printMessages.
        await host.maybeApplyCharacterBoundPreset({ preserveSelectionForSameContext: true });
        if (!isCurrent()) return;
        await host.autoSelectPreset();
        if (!isCurrent()) return;
        let freshChat = false;
        const chatBeforeFirst = chat;
        if (chatBeforeFirst.length === 0) {
            const message = getFirstMessage();
            if (message.mes) {
                chatBeforeFirst.push(message);
                freshChat = true;
            }
            // Make sure the chat appears on the server
            await host.saveChatConditional();
            if (!isCurrent()) return;
        }

        // Op-log scan first_mes BEFORE printMessages renders it. messageFormatting
        // mutates chat[0].mes for messageId === 0 (substituteParams in-place strips
        // its setvar macros), so extracting after rendering would see a cleaned
        // mes and produce no var_ops — leaving chat[0].extra.var_ops empty and
        // making subsequent rebuildVariables calls (e.g. on swipe) lose the
        // first_mes bootstrap entirely.
        const chatBeforeExtract = chat;
        if (chatBeforeExtract.length === 1 && typeof chatBeforeExtract[0]?.mes === 'string') {
            host.extractMessageById(0);
        }

        await host.loadItemizedPrompts(host.getCurrentChatId());
        if (!isCurrent()) return;
        await host.printMessages();
        if (!isCurrent()) return;
        host.select_selected_character(this_chid);

        await settleChatChanged();
        if (!isCurrent()) return;
        await eventSource.emit(event_types.CHAT_CHANGED, host.getCurrentChatId());
        if (!isCurrent()) return;
        if (freshChat) {
            await eventSource.emit(event_types.CHAT_CREATED);
            if (!isCurrent()) return;
        }

        const finalChat = chat;
        if (finalChat.length === 1) {
            const chat_id = finalChat.length - 1;
            await eventSource.emit(event_types.MESSAGE_RECEIVED, chat_id, 'first_message');
            if (!isCurrent()) return;
            await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, chat_id, 'first_message');
        }
    }

    function getFirstMessage() {
        const character = characters[this_chid];
        const firstMes = host.getCharacterFirstMessage(character);
        const alternateGreetings = host.getCharacterAlternateGreetings(character);
        const placement = host.regex_placement.AI_OUTPUT;

        const message = {
            name: name2,
            is_user: false,
            is_system: false,
            send_date: host.getMessageTimeStamp(),
            mes: host.getRegexedString(firstMes, placement),
            extra: {},
        };

        if (Array.isArray(alternateGreetings) && alternateGreetings.length > 0) {
            const swipes = [message.mes, ...(alternateGreetings.map(greeting => host.getRegexedString(greeting, placement)))];

            if (!message.mes) {
                swipes.shift();
                message.mes = swipes[0];
            }

            message.swipe_id = 0;
            message.swipes = swipes;
            message.swipe_info = swipes.map(() => ({
                send_date: message.send_date,
                extra: {},
            }));
        }

        return message;
    }

    async function regenerateFirstCharacterMessageIfNeeded({ isNewChat = false } = {}) {
        const message = getFirstMessage();
        const shouldRegenerateMessage =
            !isNewChat &&
            message.mes &&
            !host.getSelectedGroup() &&
            !chat_metadata.tainted &&
            (chat.length === 0 || (chat.length === 1 && !chat[0].is_user && !chat[0].is_system));

        if (!shouldRegenerateMessage) {
            return false;
        }

        chat.splice(0, chat.length, message);
        const messageId = chat.length - 1;
        host.extractMessageById(messageId);
        await eventSource.emit(event_types.MESSAGE_RECEIVED, messageId, 'first_message');
        await clearChat();
        await host.printMessages();
        await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, messageId, 'first_message');
        await host.saveChatConditional();
        return true;
    }

    async function refreshFirstMessageOnEmptyCharacterChat() {
        return await regenerateFirstCharacterMessageIfNeeded();
    }

    async function openCharacterChat(file_name, { skipSwitchGuard = false } = {}) {
        // API list endpoints return `file_name` with the `.jsonl` extension baked
        // in. Historical callers passed that raw string straight into here from
        // DOM attributes on chat list rows and let it land in `characters[].chat`
        // verbatim, contaminating the field with a trailing `.jsonl`. Subsequent
        // branch/checkpoint operations then hit regexes anchored on `\d+$` and
        // failed to strip the previous suffix, causing each cycle to accumulate a
        // full `.jsonl` segment until the name blew past the 128-byte repo limit.
        // Normalize once at the entry point so every caller writes a clean base name.
        file_name = String(file_name ?? '').replace(/\.jsonl$/i, '');
        const initialChid = this_chid;
        if (initialChid === undefined || !characters[initialChid]) {
            return false;
        }
        const wasSuperseded = host.watchChatOpens?.();
        let activeTransitionEpoch = null;
        let enteredGetChat = false;
        let loadEpoch = null;
        let chidSnapshot;
        let previousChat;
        try {
            const guardPromise = host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard });
            const confirmed = await guardPromise;
            const bumpedEpoch = guardPromise?.getBumpedEpoch?.() ?? null;
            if (bumpedEpoch !== null) {
                activeTransitionEpoch = bumpedEpoch;
            }
            if (!confirmed || wasSuperseded?.()) {
                return false;
            }
            if (!await host.waitForChatSwitchAvailability() || wasSuperseded?.()) {
                return false;
            }
            chidSnapshot = this_chid;
            if (chidSnapshot === undefined || chidSnapshot !== initialChid || !characters[chidSnapshot]) {
                return false;
            }
            const isOpenOutdated = host.startChatOpen?.();
            const clearEpoch = await clearChat({ clearData: true });
            if (clearEpoch !== null) {
                activeTransitionEpoch = clearEpoch;
            }
            previousChat = characters[chidSnapshot]?.chat;
            const liveCharacters = characters;
            if (
                isOpenOutdated?.()
                || clearEpoch === null
                || host.getChatTransitionEpoch() !== clearEpoch
                || this_chid !== chidSnapshot
                || !liveCharacters[chidSnapshot]
            ) {
                return false;
            }
            liveCharacters[chidSnapshot].chat = file_name;
            host.beginChatTransition();
            loadEpoch = host.getChatTransitionEpoch();
            activeTransitionEpoch = loadEpoch;
            setChatMetadata({});
            enteredGetChat = true;
            await getChat();
            if (host.isChatLoadFailed?.() || isOpenOutdated?.() || host.getChatTransitionEpoch() !== loadEpoch || String(characters[chidSnapshot]?.chat || '') !== file_name) {
                return false;
            }
            if (!chat_metadata.integrity) {
                characters[chidSnapshot].chat = previousChat;
                return false;
            }
            $('#selected_chat_pole').val(file_name);
            await updateRemoteChatName(chidSnapshot, file_name);
            return true;
        } finally {
            if (!enteredGetChat && activeTransitionEpoch !== null) {
                releaseChatTransition(activeTransitionEpoch);
            }
        }
    }

    /**
     * Retrieves the content of multiple chats from the server given their file metadata.
     * @param {Object} data - An object where each property represents a chat file metadata containing at least a `file_name` property.
     * @param {boolean} isGroupChat - Indicates if the chats are group chats or individual character chats.
     * @returns {Promise<Object>} chat_dict - A dictionary where each key is a file_name and the value is the
     * corresponding chat content fetched from the server.
     */
    async function getChatsFromFiles(data, isGroupChat) {
        const context = host.getContext();
        const chat_dict = {};
        const chat_list = Object.values(data).sort((a, b) => a.file_name.localeCompare(b.file_name)).reverse();

        const chat_promise = chat_list.map(async ({ file_name }) => {
            try {
                const endpoint = isGroupChat ? '/api/chats/group/get' : '/api/chats/get';
                const requestBody = isGroupChat
                    ? JSON.stringify({ id: file_name })
                    : JSON.stringify({
                        ch_name: host.getCharacterName(characters[context.characterId]),
                        file_name: file_name.replace(/\.jsonl$/i, ''),
                        avatar_url: characters[context.characterId].avatar,
                    });

                const chatResponse = await globalThis.fetch(endpoint, {
                    method: 'POST',
                    headers: host.getRequestHeaders(),
                    body: requestBody,
                    cache: 'no-cache',
                });

                if (!chatResponse.ok) {
                    return;
                }

                const currentChat = await chatResponse.json();
                if (!isGroupChat) {
                    // remove the first message, which is metadata, only for individual chats
                    currentChat.shift();
                }
                chat_dict[file_name] = currentChat;
            } catch (error) {
                console.error(error);
            }
        });

        await Promise.all(chat_promise);

        return chat_dict;
    }

    /**
     * Fetches the metadata of all past chats related to a specific character based on its avatar URL.
     * The function sends a POST request to the server to retrieve all chats for the character. It then
     * processes the received data, sorts it by the file name, and returns the sorted data.
     *
     * @param {null|number} [characterId=null] - When set, the function will use this character id instead of this_chid.
     *
     * @returns {Promise<Array>} - An array containing metadata of all past chats of the character, sorted
     * in descending order by file name. Returns an empty array if the fetch request is unsuccessful or the
     * response is an object with an `error` property set to `true`.
     */
    async function getPastCharacterChats(characterId = null) {
        characterId = characterId ?? parseInt(this_chid);
        if (!characters[characterId]) return [];

        const response = await globalThis.fetch('/api/characters/chats', {
            method: 'POST',
            body: JSON.stringify({ avatar_url: characters[characterId].avatar }),
            headers: host.getRequestHeaders(),
        });

        if (!response.ok) {
            return [];
        }

        const data = await response.json();
        if (typeof data === 'object' && data.error === true) {
            return [];
        }

        const chats = Object.values(data);
        return chats.sort((a, b) => a.file_name.localeCompare(b.file_name)).reverse();
    }

    /**
     * Helper for `displayPastChats`, to make the same info consistently available for other functions.
     */
    function getCurrentChatDetails() {
        const thisChid = this_chid;
        const selectedGroup = host.getSelectedGroup();
        const groups = host.getGroups();

        if (!characters[thisChid] && !selectedGroup) {
            return { sessionName: '', group: null, characterName: '', avatarImgURL: '' };
        }

        const group = selectedGroup ? groups.find(x => x.id === selectedGroup) : null;
        const currentChat = selectedGroup ? group?.chat_id : characters[thisChid].chat;
        const displayName = selectedGroup ? group?.name : host.getCharacterName(characters[thisChid]);
        const avatarImg = selectedGroup ? group?.avatar_url : host.getThumbnailUrl('avatar', characters[thisChid].avatar);
        return { sessionName: currentChat, group: group, characterName: displayName, avatarImgURL: avatarImg };
    }

    function buildCurrentChatFileActionContext() {
        const selectedGroup = host.getSelectedGroup();
        if (selectedGroup) {
            const groupId = String(selectedGroup || '').trim();
            const group = host.getGroups().find(x => String(x?.id || '') === groupId);
            const chatFile = String(group?.chat_id || '').trim();
            if (!groupId || !group || !chatFile) {
                return null;
            }

            return {
                kind: 'group',
                groupId,
                chatFile,
            };
        }

        const thisChid = this_chid;
        const characterId = String(thisChid ?? '').trim();
        const character = characters[thisChid];
        const chatFile = String(character?.chat || '').trim();
        const avatarUrl = String(character?.avatar || '').trim();
        const characterName = String(host.getCharacterName(character) || name2 || '').trim();
        if (!characterId || !character || !chatFile || !avatarUrl) {
            return null;
        }

        return {
            kind: 'character',
            characterId,
            chatFile,
            avatarUrl,
            characterName,
        };
    }

    function isCurrentChatFileActionContextActive(context) {
        if (!context || typeof context !== 'object') {
            return false;
        }

        if (context.kind === 'group') {
            return String(host.getSelectedGroup() || '').trim() === String(context.groupId || '').trim();
        }

        return !host.getSelectedGroup() && String(this_chid ?? '').trim() === String(context.characterId || '').trim();
    }

    async function createNewCharacterChatForContext(context) {
        const characterId = String(context?.characterId || '').trim();
        const character = characters[characterId];
        if (!character) {
            return '';
        }

        const prefix = host.sanitizeDefaultChatPrefix(context?.characterName || host.getCharacterName(character) || name2);
        const newChatName = `${prefix} - ${host.humanizedDateTime()}`;

        if (isCurrentChatFileActionContextActive(context)) {
            const previousChat = character.chat;
            const isOpenOutdated = host.startChatOpen?.();
            const clearEpoch = await clearChat({ clearData: true });
            let activeTransitionEpoch = clearEpoch;
            let enteredGetChat = false;
            let loadEpoch = null;
            let liveCharacter = null;
            try {
                liveCharacter = characters[characterId];
                if (
                    isOpenOutdated?.()
                    || clearEpoch === null
                    || host.getChatTransitionEpoch() !== clearEpoch
                    || !liveCharacter
                    || !isCurrentChatFileActionContextActive(context)
                ) {
                    return '';
                }
                host.beginChatTransition();
                loadEpoch = host.getChatTransitionEpoch();
                activeTransitionEpoch = loadEpoch;
                setChatMetadata({});
                liveCharacter.chat = newChatName;
                $('#selected_chat_pole').val(liveCharacter.chat);
                enteredGetChat = true;
                await getChat();
            } finally {
                if (!enteredGetChat && activeTransitionEpoch !== null) {
                    releaseChatTransition(activeTransitionEpoch);
                }
            }
            if (
                host.isChatLoadFailed?.()
                || isOpenOutdated?.()
                || host.getChatTransitionEpoch() !== loadEpoch
                || String(characters[characterId]?.chat || '') !== newChatName
                || !chat_metadata.integrity
            ) {
                if (!host.isChatLoadFailed?.() && characters[characterId]?.chat === newChatName && !chat_metadata.integrity) {
                    characters[characterId].chat = previousChat;
                    $('#selected_chat_pole').val(previousChat);
                }
                return '';
            }
            await updateRemoteChatName(characterId, newChatName);
            if (isOpenOutdated?.() || String(characters[characterId]?.chat || '') !== newChatName) {
                return '';
            }
            return liveCharacter.chat;
        }

        await updateRemoteChatName(characterId, newChatName);
        return String(characters[characterId]?.chat || '') === newChatName ? newChatName : '';
    }

    async function createNewGroupChatForContext(context) {
        const groupId = String(context?.groupId || '').trim();
        const group = host.getGroups().find(x => String(x?.id || '') === groupId);
        if (!group) {
            return '';
        }

        if (isCurrentChatFileActionContextActive(context)) {
            const created = await host.createNewGroupChat(groupId);
            if (created === false || host.isChatLoadFailed?.()) {
                return '';
            }
            return typeof created === 'string' && created.trim()
                ? created.trim()
                : String(group.chat_id || '').trim();
        }

        const newChatName = host.humanizedDateTime();
        group.chats.push(newChatName);
        group.chat_id = newChatName;
        await host.editGroup(group.id, true, false);
        return newChatName;
    }

    /**
     * Displays the past chats for a character or a group based on the selected context.
     * The function first fetches the chats, processes them, and then displays them in
     * the HTML. It also has a built-in search functionality that allows filtering the
     * displayed chats based on a search query.
     * @param {string[]} highlightNames - An array of chat names to highlight
     */
    async function displayPastChats(highlightNames = []) {
        $('#select_chat_div').empty();
        $('#select_chat_search').val('').off('input');

        const chatDetails = getCurrentChatDetails();
        const currentChat = chatDetails.sessionName;
        const displayName = chatDetails.characterName;
        const avatarImg = chatDetails.avatarImgURL;
        const selectedGroup = host.getSelectedGroup();

        await displayChats('', currentChat, displayName, avatarImg, selectedGroup, highlightNames);

        const debouncedDisplay = host.debounce((searchQuery) => {
            displayChats(searchQuery, currentChat, displayName, avatarImg, selectedGroup, []);
        });

        // Define the search input listener
        $('#select_chat_search').off('input').on('input', function () {
            const searchQuery = $(this).val();
            debouncedDisplay(searchQuery);
        });

        // UX convenience: Focus the search field when the Manage Chat Files view opens.
        setTimeout(function () {
            const textSearchElement = $('#select_chat_search');
            textSearchElement.trigger('click').trigger('focus').trigger('select');
        }, 200);

        host.addChatBackupsBrowser();
    }

    async function displayChats(searchQuery, currentChat, displayName, avatarImg, selected_group, highlightNames) {
        try {
            const response = await globalThis.fetch('/api/chats/search', {
                method: 'POST',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({
                    query: searchQuery,
                    avatar_url: selected_group ? null : characters[this_chid].avatar,
                    group_id: selected_group || null,
                }),
            });

            if (!response.ok) {
                throw new Error('Search failed');
            }

            const filteredData = await response.json();
            $('#select_chat_div').empty();

            filteredData.sort((a, b) => host.sortMoments(host.timestampToMoment(a.last_mes), host.timestampToMoment(b.last_mes)));

            // The search endpoint returns `file_name` with the `.jsonl`
            // extension (same shape as the other chat list endpoints), while the
            // open chat pointer (`characters[].chat` / `group.chat_id`) is an
            // extensionless id. Normalize at the render boundary so highlight,
            // open and delete rows all speak the id form.
            const trimExtension = (fileName) => String(fileName ?? '').replace(/\.jsonl$/i, '');
            const normalizedCurrentChat = trimExtension(currentChat);

            for (const chatEntry of filteredData) {
                const chatId = trimExtension(chatEntry.file_name);
                const isSelected = normalizedCurrentChat === chatId;
                const template = $('#past_chat_template .select_chat_block_wrapper').clone();
                template.find('.select_chat_block').attr('file_name', chatId);
                template.find('.avatar img').attr('src', avatarImg);
                template.find('.select_chat_block_filename').text(chatEntry.file_name);
                template.find('.chat_file_size').text(`(${chatEntry.file_size},`);
                template.find('.chat_messages_num').text(`${chatEntry.message_count} 💬)`);
                template.find('.select_chat_block_mes')
                    .text(chatEntry.is_empty ? t`No messages, only chat details` : chatEntry.preview_message)
                    .toggleClass('empty_chat_preview', !!chatEntry.is_empty);
                template.find('.PastChat_cross').attr('file_name', chatId);
                template.find('.chat_messages_date').text(host.timestampToMoment(chatEntry.last_mes).format('lll'));

                if (isSelected) {
                    template.find('.select_chat_block').attr('highlight', String(true));
                }

                $('#select_chat_div').append(template);

                if (Array.isArray(highlightNames) && highlightNames.some(name => trimExtension(name) === chatId)) {
                    const templateOffset = template.offset().top - template.parent().offset().top;
                    $('#select_chat_div').scrollTop(templateOffset);
                    host.flashHighlight(template, debounce_timeout.extended);
                }
            }
        } catch (error) {
            console.error('Error loading chats:', error);
            globalThis.toastr.error(t`Could not load chat data. Try reloading the page.`);
        }
    }

    async function doNewChat({ deleteCurrentChat = false, skipSwitchGuard = false } = {}) {
        // Make a new chat for selected character
        if ((!host.getSelectedGroup() && this_chid == undefined) || menu_type == 'create') {
            return false;
        }

        const wasSuperseded = host.watchChatOpens?.();
        let guardTransitionEpoch = null;
        try {
            const guardPromise = host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard });
            const confirmed = await guardPromise;
            const bumpedEpoch = guardPromise?.getBumpedEpoch?.() ?? null;
            if (bumpedEpoch !== null) {
                guardTransitionEpoch = bumpedEpoch;
            }
            if (!confirmed || wasSuperseded?.()) {
                return false;
            }

            const actionContext = buildCurrentChatFileActionContext();
            if (!actionContext) {
                return false;
            }
            const deleteSaveContext = deleteCurrentChat ? host.buildActiveChatSaveContext() : null;

            const canChangeChat = deleteCurrentChat
                ? await host.waitForChatSwitchAvailability({ requireCompletedSave: true })
                : await host.waitForChatSwitchAvailability();
            if (!canChangeChat || wasSuperseded?.()) {
                return false;
            }

            // Make it easier to find in backups
            if (deleteCurrentChat) {
                if (deleteSaveContext?.kind === 'group') {
                    await host.saveGroupChat(deleteSaveContext.groupId, true, false, 0, { ...deleteSaveContext, skipSerialization: true });
                    host.finishActiveChatSaveContext(deleteSaveContext);
                } else if (deleteSaveContext?.kind === 'character') {
                    await host.saveChatInternal({ _context: deleteSaveContext });
                    host.finishActiveChatSaveContext(deleteSaveContext);
                } else {
                    await host.saveChatConditional();
                }
                if (wasSuperseded?.()) {
                    return false;
                }
            }

            if (actionContext.kind === 'group') {
                const previousChatFile = actionContext.chatFile;
                const nextGroupChat = await createNewGroupChatForContext(actionContext);
                if (!nextGroupChat) {
                    return false;
                }
                if (deleteCurrentChat && nextGroupChat !== previousChatFile) {
                    await host.deleteGroupChat(actionContext.groupId, actionContext.chatFile, { jumpToNewChat: false, skipSwitchGuard: true });
                }
            } else {
                const previousChatFile = actionContext.chatFile;
                const nextCharacterChat = await createNewCharacterChatForContext(actionContext);
                if (!nextCharacterChat) {
                    return false;
                }
                if (deleteCurrentChat && nextCharacterChat !== previousChatFile) {
                    await deleteCharacterChatByName(actionContext.characterId, actionContext.chatFile, { skipSwitchGuard: true });
                }
            }

            return true;
        } finally {
            if (guardTransitionEpoch !== null) {
                releaseChatTransition(guardTransitionEpoch);
            }
        }
    }

    /**
     * Renames a group or character chat.
     * @param {object} param Parameters for renaming chat
     * @param {string} [param.characterId] Character ID to rename chat for
     * @param {string} [param.groupId] Group ID to rename chat for
     * @param {string} param.oldFileName Old name of the chat (no JSONL extension)
     * @param {string} param.newFileName New name for the chat (no JSONL extension)
     * @param {boolean} [param.loader=true] Whether to show loader during the operation
     * @returns {Promise<{ok: boolean, error?: string}>} Outcome; `error` carries the server reason code or `unchanged`.
     */
    async function renameGroupOrCharacterChat({ characterId, groupId, oldFileName, newFileName, loader: showLoader }) {
        return await executeRenameChatFlow({
            getCurrentChatId: host.getCurrentChatId,
            getSelectedGroup: () => host.getSelectedGroup(),
            equalsIgnoreCaseAndAccents: host.equalsIgnoreCaseAndAccents,
            get loader() { return host.loader; },
            get characters() { return characters; },
            getThisChid: () => this_chid,
            getRequestHeaders: host.getRequestHeaders,
            fetch: (...args) => globalThis.fetch(...args),
            applyRenamedGroupChat: (gid, oldBase, finalName, updatedGroup) => host.renameGroupChat(gid, oldBase, finalName, updatedGroup),
            updateSelectedChatPole: (val) => {
                $('#selected_chat_pole').val(val);
            },
            saveChatConditional: host.saveChatConditional,
            invalidateCharacterResource,
            reloadCurrentChat: host.reloadCurrentChat,
            emitEvent: (type, payload) => eventSource.emit(type, payload),
            eventTypes: event_types,
            delay: host.delay,
            showRenameFailurePopup: async (status, payload, detail) => {
                await host.callGenericPopup(
                    `<p>${t`Chat was not renamed.`}</p>`
                    + `<p>${host.escapeHtml(describeChatRenameFailure(status, payload))}</p>`
                    + (detail ? `<pre style="white-space:pre-wrap;text-align:left;font-size:0.85em;opacity:0.85;max-height:40vh;overflow:auto">${host.escapeHtml(detail)}</pre>` : ''),
                    host.POPUP_TYPE.TEXT,
                );
            },
            get toastr() { return globalThis.toastr; },
            t,
        }, { characterId, groupId, oldFileName, newFileName, loader: showLoader });
    }

    /**
     * Renames the currently selected chat.
     * @param {string} oldFileName Old name of the chat (no JSONL extension)
     * @param {string} newName New name for the chat (no JSONL extension)
     * @returns {Promise<{ok: boolean, error?: string}>} Outcome reported by {@link renameGroupOrCharacterChat}.
     */
    async function renameChat(oldFileName, newName) {
        return await renameGroupOrCharacterChat({
            characterId: this_chid,
            groupId: host.getSelectedGroup(),
            oldFileName: oldFileName,
            newFileName: newName,
            loader: true,
        });
    }

    /**
     * Closes the current chat, clearing all associated data and resetting the UI.
     * Prompts for confirmation if active chat-scoped work, generation, or edits are in progress.
     * @param {object} [options]
     * @param {boolean} [options.skipSwitchGuard=false] Skip modal confirmation while cancelling/fencing active work
     * @returns {Promise<boolean>} True if the chat was successfully closed, false otherwise.
     */
    async function closeCurrentChat({ skipSwitchGuard = false } = {}) {
        const wasSuperseded = host.watchChatOpens?.();
        let activeTransitionEpoch = null;
        let closedTransitionSettled = false;
        try {
            const guardPromise = host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard });
            const confirmed = await guardPromise;
            const bumpedEpoch = guardPromise?.getBumpedEpoch?.() ?? null;
            if (bumpedEpoch !== null) {
                activeTransitionEpoch = bumpedEpoch;
            }
            if (!confirmed || wasSuperseded?.()) {
                return false;
            }
            if (!await host.waitForChatSwitchAvailability() || wasSuperseded?.()) {
                return false;
            }
            const isOpenOutdated = host.startChatOpen?.();
            host.cancelDebounce(host.getSaveCharacterDebounced());
            $('#avatar_url_pole').val('');
            const clearEpoch = await clearChat({ clearData: true });
            if (clearEpoch !== null) {
                activeTransitionEpoch = clearEpoch;
            }
            if (isOpenOutdated?.() || (clearEpoch !== null && host.getChatTransitionEpoch() !== clearEpoch)) {
                return false;
            }
            host.resetSelectedGroup();
            host.setCharacterId(undefined);
            host.setCharacterName('');
            host.setActiveCharacter(null);
            host.setActiveGroup(null);
            setThisEditMesId(undefined);
            host.beginChatTransition();
            const closeEpoch = host.getChatTransitionEpoch();
            activeTransitionEpoch = closeEpoch;
            setChatMetadata({});
            releaseChatTransition(closeEpoch);
            closedTransitionSettled = true;
            setSelectedButton('characters');
            $('#rm_button_selected_ch').children('h2').text('');
            host.select_rm_characters();
            await settleChatChanged();
            if (isOpenOutdated?.() || host.getChatTransitionEpoch() !== closeEpoch) {
                return false;
            }
            await eventSource.emit(event_types.CHAT_CHANGED, host.getCurrentChatId());
            return true;
        } finally {
            if (!closedTransitionSettled && activeTransitionEpoch !== null) {
                releaseChatTransition(activeTransitionEpoch);
            }
        }
    }

    /**
     * Forces the update of the chat name for a remote character.
     * @param {string|number} characterId Character ID to update chat name for
     * @param {string} newName New name for the chat
     * @returns {Promise<void>}
     */
    async function updateRemoteChatName(characterId, newName) {
        const character = characters[characterId];
        if (!character) {
            console.warn(`Character not found for ID: ${characterId}`);
            return;
        }
        const previousChat = character.chat;
        character.chat = newName;
        try {
            await mergeCharacterAttributes({
                avatar: character.avatar,
                attributes: { chat: newName },
                getHeaders: host.getRequestHeaders,
                fetchImpl: (...args) => globalThis.fetch(...args),
            });
        } catch (err) {
            character.chat = previousChat;
            if (err instanceof CharacterWriteError) {
                console.error(`Failed to update remote chat name for "${character.avatar}" (HTTP ${err.status}): ${err.message}`);
                if (err.isReadOnly) {
                    globalThis.toastr.error(t`Storage is currently read-only.`);
                }
                return;
            }
            throw err;
        }

        try {
            await invalidateCharacterResource(character.avatar);
        } catch (err) {
            console.error(`Failed to invalidate character resource cache for "${character.avatar}":`, err);
        }
    }

    /**
     * Creates a new assistant chat.
     * @param {object} params - Parameters for the new assistant chat
     * @param {boolean} [params.temporary=false] Create a temporary assistant chat
     * @param {boolean} [params.skipSwitchGuard=false] Skip modal confirmation while cancelling/fencing active work
     * @returns {Promise<boolean>} - True when the assistant chat was opened, false if cancelled
     */
    async function newAssistantChat({ temporary = false, skipSwitchGuard = false } = {}) {
        const selectedGroup = host.getSelectedGroup();
        const thisChid = this_chid;
        const neutralName = neutralCharacterName;
        const inTempChat = !selectedGroup && thisChid === undefined && name2 === neutralName;
        const wasSuperseded = host.watchChatOpens?.();
        let guardTransitionEpoch = null;
        try {
            if (thisChid !== undefined || selectedGroup || inTempChat) {
                const guardPromise = host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard });
                const confirmed = await guardPromise;
                const bumpedEpoch = guardPromise?.getBumpedEpoch?.() ?? null;
                if (bumpedEpoch !== null) {
                    guardTransitionEpoch = bumpedEpoch;
                }
                if (!confirmed || wasSuperseded?.()) {
                    return false;
                }
            }

            if (!temporary) {
                const opened = await host.openPermanentAssistantChat({ skipSwitchGuard: true });
                return opened !== false;
            }

            const isOpenOutdated = host.startChatOpen?.();
            await clearChat();
            if (isOpenOutdated?.()) {
                return false;
            }
            if (this_chid !== undefined || host.getSelectedGroup()) {
                host.resetSelectedGroup();
                host.setCharacterId(undefined);
                host.setActiveCharacter(null);
                host.setActiveGroup(null);
            }
            chat.splice(0, chat.length);
            host.beginChatTransition();
            const assistantEpoch = host.getChatTransitionEpoch();
            setChatMetadata({});
            releaseChatTransition(assistantEpoch);
            host.setCharacterName(neutralName);
            host.sendSystemMessage(host.system_message_types.ASSISTANT_NOTE);
            return true;
        } finally {
            if (guardTransitionEpoch !== null) {
                releaseChatTransition(guardTransitionEpoch);
            }
        }
    }

    return {
        deleteCharacterChatByName,
        replaceCurrentChat,
        clearChat,
        deleteLastMessage,
        deleteMessage,
        reloadCurrentChatUnsafe,
        getChat,
        refreshFirstMessageOnEmptyCharacterChat,
        openCharacterChat,
        getChatsFromFiles,
        getPastCharacterChats,
        getCurrentChatDetails,
        displayPastChats,
        doNewChat,
        renameGroupOrCharacterChat,
        renameChat,
        closeCurrentChat,
        updateRemoteChatName,
        newAssistantChat,
        delChat,
        getMessageDeletionStartId,
        regenerateFirstCharacterMessageIfNeeded,
    };
}
