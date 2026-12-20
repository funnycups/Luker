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
    const getJQuery = () => host.$ ?? globalThis.$;
    const getDocument = () => host.document ?? globalThis.document;
    const getToastr = () => host.toastr ?? globalThis.toastr;
    const doFetch = (...args) => (host.fetch ? host.fetch(...args) : globalThis.fetch(...args));
    const doSetTimeout = (fn, ms) => (host.setTimeout ? host.setTimeout(fn, ms) : globalThis.setTimeout(fn, ms));

    async function refreshVisibleDeletedChatViews(fileName = '') {
        const $ = getJQuery();
        const doc = getDocument();

        if ($('#select_chat_popup').is(':visible')) {
            await displayPastChats(fileName ? [fileName] : []);
        }

        if (doc.querySelector('#chat .welcomePanel')) {
            await host.openWelcomeScreen({ force: true });
        }
    }

    async function deleteCharacterChatInternal(characterId, fileName, { mediaPrompt = true, skipSwitchGuard = false } = {}) {
        const $ = getJQuery();

        return await executeDeleteCharacterChatFlow({
            unshallowCharacter: host.unshallowCharacter,
            get characters() { return host.getCharacters(); },
            getSelectedGroup: () => host.getSelectedGroup(),
            getThisChid: () => host.getThisChid(),
            confirmChatSwitchGuard: host.confirmChatSwitchGuard,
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
            fetch: (...args) => doFetch(...args),
            reconcileServerSettingsDelta: host.reconcileServerSettingsDelta,
            syncAfterLorebooksMutated: host.syncAfterBatchLorebooksMutated,
            buildDefaultChatName: (charObj) => `${host.sanitizeDefaultChatPrefix(host.getCharacterName(charObj))} - ${host.humanizedDateTime()}`,
            transitionToReplacementChat: async (_cid, replacementChatName) => {
                host.beginChatTransition();
                host.setChatMetadata({});
                const expectedChid = host.getThisChid();
                const replaceEpoch = await clearChat({ clearData: true });
                let enteredGetChat = false;
                try {
                    const liveChid = host.getThisChid();
                    const liveCharacters = host.getCharacters();
                    if (
                        replaceEpoch !== null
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
                        host.endChatTransition(replaceEpoch);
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
            get toastr() { return getToastr(); },
            t,
        }, characterId, fileName, { mediaPrompt, skipSwitchGuard });
    }

    async function delChat(chatfile, options = {}) {
        const fileName = String(chatfile || '').replace(/\.jsonl$/i, '');
        if (!fileName) {
            return false;
        }

        return await deleteCharacterChatInternal(String(host.getThisChid()), fileName, options);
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
        const $ = getJQuery();
        const expectedChid = host.getThisChid();
        const replaceEpoch = await clearChat({ clearData: true });
        let enteredGetChat = false;

        try {
            const initialChid = host.getThisChid();
            const initialCharacters = host.getCharacters();
            if (replaceEpoch === null || host.getChatTransitionEpoch() !== replaceEpoch || initialChid !== expectedChid || !initialCharacters[initialChid]) {
                return;
            }
            const chatsResponse = await doFetch('/api/characters/chats', {
                method: 'POST',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({ avatar_url: initialCharacters[initialChid].avatar }),
            });

            if (host.getChatTransitionEpoch() !== replaceEpoch || host.getThisChid() !== expectedChid) {
                return;
            }
            if (chatsResponse.ok) {
                const chats = Object.values(await chatsResponse.json());
                if (host.getChatTransitionEpoch() !== replaceEpoch || host.getThisChid() !== expectedChid) {
                    return;
                }
                chats.sort((a, b) => host.sortMoments(host.timestampToMoment(a.last_mes), host.timestampToMoment(b.last_mes)));

                const liveChid = host.getThisChid();
                const liveCharacters = host.getCharacters();
                if (chats.length && typeof chats[0] === 'object') {
                    // pick existing chat
                    liveCharacters[liveChid].chat = chats[0].file_name.replace(/\.jsonl$/i, '');
                    $('#selected_chat_pole').val(liveCharacters[liveChid].chat);
                    await updateRemoteChatName(liveChid, liveCharacters[liveChid].chat);
                    if (host.getChatTransitionEpoch() !== replaceEpoch || host.getThisChid() !== expectedChid) {
                        return;
                    }
                    enteredGetChat = true;
                    await getChat();
                } else {
                    // start new chat
                    liveCharacters[liveChid].chat = `${host.getName2()} - ${host.humanizedDateTime()}`;
                    $('#selected_chat_pole').val(liveCharacters[liveChid].chat);
                    await updateRemoteChatName(liveChid, liveCharacters[liveChid].chat);
                    if (host.getChatTransitionEpoch() !== replaceEpoch || host.getThisChid() !== expectedChid) {
                        return;
                    }
                    enteredGetChat = true;
                    await getChat();
                }
            }
        } finally {
            if (!enteredGetChat && replaceEpoch !== null) {
                host.endChatTransition(replaceEpoch);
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
        const $ = getJQuery();
        const chatElement = host.getChatElement();

        if (isCurrent) {
            await host.saveItemizedPrompts(host.getCurrentChatId());
            if (!isCurrent()) return null;
        }

        let clearEpoch = null;
        if (clearData) {
            host.beginChatTransition();
            clearEpoch = host.getChatTransitionEpoch();
        }

        host.stopLukerGenerationRecovery();
        host.cancelDebouncedChatSave();
        host.cancelDebouncedMetadataSave();
        host.closeMessageEditor();
        host.setExtensionPrompts({});
        if (host.getIsDeleteMode()) {
            $('#dialogue_del_mes_cancel').trigger('click');
        }
        // This will also remove non '.mes' elements, e.g. '<div id="show_more_messages">Show more messages</div>'.
        chatElement.children().remove();
        if ($('.zoomed_avatar[forChar]').length) {
            console.debug('saw avatars to remove');
            $('.zoomed_avatar[forChar]').remove();
        } else {
            console.debug('saw no avatars');
        }

        if (!isCurrent) await host.saveItemizedPrompts(host.getCurrentChatId());
        host.getItemizedPrompts().length = 0;

        if (clearData && (!isCurrent || isCurrent()) && host.getChatTransitionEpoch() === clearEpoch) {
            host.getChat().length = 0;
            // Revoke write authority in the same synchronous turn as clearing chat[]
            // so concurrent saves during reload/switch never see an empty chat with
            // a valid integrity token.
            host.setChatMetadata({});
        }
        return clearEpoch;
    }

    async function deleteLastMessage() {
        const chat = host.getChat();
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
        const finalLength = host.getChat().length;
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
        const chat = host.getChat();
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
        const chat = host.getChat();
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

        const liveChat = host.getChat();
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

        host.getChatMetadata().tainted = true;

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

        if (host.getThisEditMesId() === id) {
            host.setThisEditMesId(undefined);
        }

        host.refreshSwipeButtons();

        await settleMessageDeleted(firstMessageId);
        const finalLength = host.getChat().length;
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
        host.preserveNeutralChat();
        await clearChat({ clearData: true });

        const selectedGroup = host.getSelectedGroup();
        if (selectedGroup) {
            await host.getGroupChat(selectedGroup, true);
        } else if (host.getThisChid() !== undefined) {
            await getChat();
        } else {
            host.resetChatState();
            host.restoreNeutralChat();
            await host.loadCharacters();
            // Restore the previous preset before the display lane resolves
            // preset-scoped regex rules.
            await host.maybeApplyCharacterBoundPreset();
            await host.printMessages();
            await settleChatChanged();
            await eventSource.emit(event_types.CHAT_CHANGED, host.getCurrentChatId());
        }

        host.refreshSwipeButtons();
    }

    async function getChat() {
        const $ = getJQuery();
        const doc = getDocument();
        const toastr = getToastr();
        const expectedChid = host.getThisChid();
        const initialCharacter = expectedChid !== undefined ? host.getCharacters()[expectedChid] : null;
        if (!initialCharacter) {
            host.endChatTransition();
            return;
        }
        host.ensureChatTransition();
        // Revoke write authority until the reloaded chat payload is validated.
        host.setChatMetadata({});
        const expectedAvatar = String(initialCharacter.avatar || '');
        const initialChat = String(initialCharacter.chat || '');
        let expectedChat = null;
        const loadGuard = host.getChatTransitionCoordinator().beginSoloChatLoad(() => {
            const liveChid = host.getThisChid();
            if (host.getSelectedGroup() || String(liveChid) !== String(expectedChid)) {
                return false;
            }
            const current = host.getCharacters()[liveChid];
            if (!current || String(current.avatar || '') !== expectedAvatar) {
                return false;
            }
            if (expectedChat !== null && String(current.chat || '') !== expectedChat) {
                return false;
            }
            return true;
        });

        try {
            const loadResult = await loadSoloCharacterAndChat({
                initialChat,
                unshallowCharacter: () => host.unshallowCharacter(expectedChid),
                resolveChatName: () => String(host.getCharacters()[expectedChid].chat || ''),
                onExpectedChatResolved: (chatName) => {
                    expectedChat = chatName;
                },
                fetchChatData: async (chatName) => {
                    const targetCharacter = host.getCharacters()[expectedChid];
                    const response = await doFetch('/api/chats/get', {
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

            // Corrupted chat file — do NOT overwrite server data
            if (data?.corrupted) {
                loadGuard.endTransition();
                toastr.error(t`Chat data is corrupted. Reload the page to retry.`, t`Chat load failed`);
                return;
            }

            const liveChat = host.getChat();
            if (Array.isArray(data) && data.length > 0) {
                if (!isPlainObject(data[0])) {
                    throw new Error('Unexpected chat payload');
                }
                /** @type {ChatHeader} */
                const chatHeader = data.shift();
                host.setChatMetadata(isPlainObject(chatHeader?.chat_metadata) ? chatHeader.chat_metadata : {});
                liveChat.splice(0, liveChat.length, ...data);
            } else if (data?.new_chat === true || (Array.isArray(data) && data.length === 0)) {
                // New chat (data.new_chat === true) or legacy empty response
                liveChat.splice(0, liveChat.length);
                host.setChatMetadata({});
            } else {
                // Do not treat an unexpected 200 payload as an empty chat and overwrite server data.
                throw new Error('Unexpected chat payload');
            }
            liveChat.forEach(host.ensureMessageMediaIsArray);

            const liveMetadata = host.getChatMetadata();
            if (!liveMetadata.integrity) {
                liveMetadata.integrity = host.uuidv4();
            }
            loadGuard.endTransition();
            host.consumePendingForceOverwrite(host.resolveChatStateTarget());
            host.rememberChatMetadataSnapshot();
            host.rememberChatMessageSnapshot();
            await getChatResult(loadGuard.isCurrent);
            if (!loadGuard.isCurrent()) {
                return;
            }
            const liveChid = host.getThisChid();
            eventSource.emit(event_types.CHAT_LOADED, { detail: { id: liveChid, character: host.getCharacters()[liveChid] } });

            // Focus on the textarea if not already focused on a visible text input
            host.delay(debounce_timeout.short).then(() => {
                if (!loadGuard.isCurrent()) {
                    return;
                }
                if ($(doc.activeElement).is('input:visible, textarea:visible')) {
                    return;
                }
                $('#send_textarea').trigger('click').trigger('focus');
            });
        } catch (error) {
            if (!loadGuard.isCurrent()) {
                return;
            }
            loadGuard.endTransition();
            toastr.error(t`Chat could not be loaded. Reload the page to retry.`, t`Chat load failed`);
            console.log(error);
        }
    }

    async function getChatResult(isCurrent = () => true) {
        if (!isCurrent()) return;
        host.setName2(host.getCharacterName(host.getCharacters()[host.getThisChid()]));
        // Both first-message regex processing and the display lane resolve
        // preset-scoped regex rules, so character-bound and name-matched presets
        // must finish applying before getFirstMessage and printMessages run.
        // The CHAT_CHANGED handlers run after printMessages.
        await host.maybeApplyCharacterBoundPreset({ preserveSelectionForSameContext: true });
        if (!isCurrent()) return;
        await host.autoSelectPreset();
        if (!isCurrent()) return;
        let freshChat = false;
        const chatBeforeFirst = host.getChat();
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
        const chatBeforeExtract = host.getChat();
        if (chatBeforeExtract.length === 1 && typeof chatBeforeExtract[0]?.mes === 'string') {
            host.extractMessageById(0);
        }

        await host.loadItemizedPrompts(host.getCurrentChatId());
        if (!isCurrent()) return;
        await host.printMessages();
        if (!isCurrent()) return;
        host.select_selected_character(host.getThisChid());

        await settleChatChanged();
        if (!isCurrent()) return;
        await eventSource.emit(event_types.CHAT_CHANGED, host.getCurrentChatId());
        if (!isCurrent()) return;
        if (freshChat) {
            await eventSource.emit(event_types.CHAT_CREATED);
            if (!isCurrent()) return;
        }

        const finalChat = host.getChat();
        if (finalChat.length === 1) {
            const chat_id = finalChat.length - 1;
            await eventSource.emit(event_types.MESSAGE_RECEIVED, chat_id, 'first_message');
            if (!isCurrent()) return;
            await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, chat_id, 'first_message');
        }
    }

    function getFirstMessage() {
        const character = host.getCharacters()[host.getThisChid()];
        const firstMes = host.getCharacterFirstMessage(character);
        const alternateGreetings = host.getCharacterAlternateGreetings(character);
        const placement = host.regex_placement.AI_OUTPUT;

        const message = {
            name: host.getName2(),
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
        const chat = host.getChat();
        const message = getFirstMessage();
        const shouldRegenerateMessage =
            !isNewChat &&
            message.mes &&
            !host.getSelectedGroup() &&
            !host.getChatMetadata().tainted &&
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
        const $ = getJQuery();
        // API list endpoints return `file_name` with the `.jsonl` extension baked
        // in. Historical callers passed that raw string straight into here from
        // DOM attributes on chat list rows and let it land in `characters[].chat`
        // verbatim, contaminating the field with a trailing `.jsonl`. Subsequent
        // branch/checkpoint operations then hit regexes anchored on `\d+$` and
        // failed to strip the previous suffix, causing each cycle to accumulate a
        // full `.jsonl` segment until the name blew past the 128-byte repo limit.
        // Normalize once at the entry point so every caller writes a clean base name.
        file_name = String(file_name ?? '').replace(/\.jsonl$/i, '');
        const initialChid = host.getThisChid();
        if (initialChid === undefined || !host.getCharacters()[initialChid]) {
            return false;
        }
        if (!await host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard })) {
            return false;
        }
        if (!await host.waitForChatSwitchAvailability()) {
            return false;
        }
        const chidSnapshot = host.getThisChid();
        if (chidSnapshot === undefined || !host.getCharacters()[chidSnapshot]) {
            return false;
        }
        const clearPromise = clearChat({ clearData: true });
        const clearEpoch = host.getChatTransitionEpoch();
        await clearPromise;
        const liveCharacters = host.getCharacters();
        if (host.getChatTransitionEpoch() !== clearEpoch || host.getThisChid() !== chidSnapshot || !liveCharacters[chidSnapshot]) {
            return false;
        }
        liveCharacters[chidSnapshot].chat = file_name;
        host.beginChatTransition();
        const loadEpoch = host.getChatTransitionEpoch();
        host.setChatMetadata({});
        await getChat();
        if (host.getChatTransitionEpoch() !== loadEpoch) {
            return false;
        }
        $('#selected_chat_pole').val(file_name);
        await updateRemoteChatName(chidSnapshot, file_name);
        return true;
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
                const characters = host.getCharacters();
                const endpoint = isGroupChat ? '/api/chats/group/get' : '/api/chats/get';
                const requestBody = isGroupChat
                    ? JSON.stringify({ id: file_name })
                    : JSON.stringify({
                        ch_name: host.getCharacterName(characters[context.characterId]),
                        file_name: file_name.replace(/\.jsonl$/i, ''),
                        avatar_url: characters[context.characterId].avatar,
                    });

                const chatResponse = await doFetch(endpoint, {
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
        characterId = characterId ?? parseInt(host.getThisChid());
        const characters = host.getCharacters();
        if (!characters[characterId]) return [];

        const response = await doFetch('/api/characters/chats', {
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
        const characters = host.getCharacters();
        const thisChid = host.getThisChid();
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

        const thisChid = host.getThisChid();
        const characterId = String(thisChid ?? '').trim();
        const character = host.getCharacters()[thisChid];
        const chatFile = String(character?.chat || '').trim();
        const avatarUrl = String(character?.avatar || '').trim();
        const characterName = String(host.getCharacterName(character) || host.getName2() || '').trim();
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

        return !host.getSelectedGroup() && String(host.getThisChid() ?? '').trim() === String(context.characterId || '').trim();
    }

    async function createNewCharacterChatForContext(context) {
        const $ = getJQuery();
        const characterId = String(context?.characterId || '').trim();
        const character = host.getCharacters()[characterId];
        if (!character) {
            return '';
        }

        const prefix = host.sanitizeDefaultChatPrefix(context?.characterName || host.getCharacterName(character) || host.getName2());
        const newChatName = `${prefix} - ${host.humanizedDateTime()}`;

        if (isCurrentChatFileActionContextActive(context)) {
            const clearEpoch = await clearChat({ clearData: true });
            const liveCharacter = host.getCharacters()[characterId];
            if (!liveCharacter) {
                if (clearEpoch !== null) {
                    host.endChatTransition(clearEpoch);
                }
                return '';
            }
            host.beginChatTransition();
            const transitionEpoch = host.getChatTransitionEpoch();
            let enteredGetChat = false;
            try {
                host.setChatMetadata({});
                liveCharacter.chat = newChatName;
                $('#selected_chat_pole').val(liveCharacter.chat);
                enteredGetChat = true;
                await getChat();
            } finally {
                if (!enteredGetChat) {
                    host.endChatTransition(transitionEpoch);
                }
            }
            await updateRemoteChatName(characterId, newChatName);
            return liveCharacter.chat;
        }

        await updateRemoteChatName(characterId, newChatName);
        return newChatName;
    }

    async function createNewGroupChatForContext(context) {
        const groupId = String(context?.groupId || '').trim();
        const group = host.getGroups().find(x => String(x?.id || '') === groupId);
        if (!group) {
            return '';
        }

        if (isCurrentChatFileActionContextActive(context)) {
            await host.createNewGroupChat(groupId);
            return String(group.chat_id || '').trim();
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
        const $ = getJQuery();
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
        doSetTimeout(function () {
            const textSearchElement = $('#select_chat_search');
            textSearchElement.trigger('click').trigger('focus').trigger('select');
        }, 200);

        host.addChatBackupsBrowser();
    }

    async function displayChats(searchQuery, currentChat, displayName, avatarImg, selected_group, highlightNames) {
        const $ = getJQuery();
        const toastr = getToastr();

        try {
            const response = await doFetch('/api/chats/search', {
                method: 'POST',
                headers: host.getRequestHeaders(),
                body: JSON.stringify({
                    query: searchQuery,
                    avatar_url: selected_group ? null : host.getCharacters()[host.getThisChid()].avatar,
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
                template.find('.select_chat_block_mes').text(chatEntry.preview_message);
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
            toastr.error('Could not load chat data. Try reloading the page.');
        }
    }

    async function doNewChat({ deleteCurrentChat = false, skipSwitchGuard = false } = {}) {
        // Make a new chat for selected character
        if ((!host.getSelectedGroup() && host.getThisChid() == undefined) || host.getMenuType() == 'create') {
            return false;
        }

        if (!await host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard })) {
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
        if (!canChangeChat) {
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
        }

        if (actionContext.kind === 'group') {
            await createNewGroupChatForContext(actionContext);
            if (deleteCurrentChat) {
                await host.deleteGroupChat(actionContext.groupId, actionContext.chatFile, { jumpToNewChat: false, skipSwitchGuard: true });
            }
        } else {
            await createNewCharacterChatForContext(actionContext);
            if (deleteCurrentChat) {
                await deleteCharacterChatByName(actionContext.characterId, actionContext.chatFile, { skipSwitchGuard: true });
            }
        }

        return true;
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
        const $ = getJQuery();

        return await executeRenameChatFlow({
            getCurrentChatId: host.getCurrentChatId,
            equalsIgnoreCaseAndAccents: host.equalsIgnoreCaseAndAccents,
            get loader() { return host.loader; },
            get characters() { return host.getCharacters(); },
            getThisChid: () => host.getThisChid(),
            getRequestHeaders: host.getRequestHeaders,
            fetch: (...args) => doFetch(...args),
            applyRenamedGroupChat: (gid, oldBase, finalName, updatedGroup) => host.renameGroupChat(gid, oldBase, finalName, updatedGroup),
            updateSelectedChatPole: (val) => {
                $('#selected_chat_pole').val(val);
            },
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
            get toastr() { return getToastr(); },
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
            characterId: host.getThisChid(),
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
        const $ = getJQuery();

        if (!await host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard })) {
            return false;
        }
        if (!await host.waitForChatSwitchAvailability()) {
            return false;
        }
        host.cancelDebounce(host.getSaveCharacterDebounced());
        $('#avatar_url_pole').val('');
        await clearChat({ clearData: true });
        host.resetSelectedGroup();
        host.setCharacterId(undefined);
        host.setCharacterName('');
        host.setActiveCharacter(null);
        host.setActiveGroup(null);
        host.setThisEditMesId(undefined);
        host.beginChatTransition();
        host.setChatMetadata({});
        host.setSelectedButton('characters');
        $('#rm_button_selected_ch').children('h2').text('');
        host.select_rm_characters();
        await settleChatChanged();
        await eventSource.emit(event_types.CHAT_CHANGED, host.getCurrentChatId());
        return true;
    }

    /**
     * Forces the update of the chat name for a remote character.
     * @param {string|number} characterId Character ID to update chat name for
     * @param {string} newName New name for the chat
     * @returns {Promise<void>}
     */
    async function updateRemoteChatName(characterId, newName) {
        const toastr = getToastr();
        const character = host.getCharacters()[characterId];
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
                fetchImpl: doFetch,
            });
        } catch (err) {
            character.chat = previousChat;
            if (err instanceof CharacterWriteError) {
                console.error(`Failed to update remote chat name for "${character.avatar}" (HTTP ${err.status}): ${err.message}`);
                if (err.isReadOnly) {
                    toastr.error(t`Storage is currently read-only.`);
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
        const thisChid = host.getThisChid();
        const neutralName = host.getNeutralCharacterName();
        const inTempChat = !selectedGroup && thisChid === undefined && host.getName2() === neutralName;
        if (thisChid !== undefined || selectedGroup || inTempChat) {
            if (!await host.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard })) {
                return false;
            }
        }

        if (!temporary) {
            const opened = await host.openPermanentAssistantChat({ skipSwitchGuard: true });
            return opened !== false;
        }

        await clearChat();
        if (host.getThisChid() !== undefined || host.getSelectedGroup()) {
            host.resetSelectedGroup();
            host.setCharacterId(undefined);
            host.setActiveCharacter(null);
            host.setActiveGroup(null);
        }
        host.getChat().splice(0, host.getChat().length);
        host.beginChatTransition();
        host.setChatMetadata({});
        host.setCharacterName(neutralName);
        host.sendSystemMessage(host.system_message_types.ASSISTANT_NOTE);
        return true;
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
