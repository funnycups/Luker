// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure factory for unified chat message operations (`addMessages`,
 * `updateMessages`, `deleteMessages`, `getMessage`, `getMessageCount`),
 * decoupled from `script.js` top-level bootstrap side effects.
 */

import { settleMessageDeleted as defaultSettleMessageDeleted } from './floor-state.js';

/**
 * @param {object} deps
 * @param {object[]} deps.chat
 * @param {object} deps.chat_metadata
 * @param {Function} [deps.addOneMessage]
 * @param {Function} [deps.updateMessageBlock]
 * @param {Function} [deps.patchChatMessages]
 * @param {Function} [deps.appendChatMessages]
 * @param {Function} [deps.saveChatConditional]
 * @param {{ emit: Function }} deps.eventSource
 * @param {Record<string, string>} deps.event_types
 * @param {{ find: Function }} deps.chatElement
 * @param {Function} [deps.getFirstDisplayedMessageId]
 * @param {Function} [deps.updateViewMessageIds]
 * @param {Function} [deps.refreshSwipeButtons]
 * @param {Function} [deps.deleteSwipe]
 * @param {Function} [deps.deleteItemizedPromptForMessage]
 * @param {Function} [deps.settleMessageDeleted]
 */
export function createMessagesApi({
    chat: staticChat,
    getChat = () => staticChat,
    chat_metadata: staticChatMetadata,
    getChatMetadata = () => staticChatMetadata,
    addOneMessage = () => {},
    updateMessageBlock = () => {},
    patchChatMessages = async () => true,
    appendChatMessages = async () => true,
    saveChatConditional = async () => {},
    eventSource: staticEventSource,
    getEventSource = () => staticEventSource,
    event_types: staticEventTypes,
    getEventTypes = () => staticEventTypes,
    chatElement: staticChatElement,
    getChatElement = () => staticChatElement,
    getFirstDisplayedMessageId = () => 0,
    updateViewMessageIds = () => {},
    refreshSwipeButtons = () => {},
    deleteSwipe = async () => 0,
    deleteItemizedPromptForMessage = () => {},
    settleMessageDeleted = defaultSettleMessageDeleted,
}) {
    async function addMessages(messages, options = {}) {
        const chat = getChat();
        const chat_metadata = getChatMetadata();
        const eventSource = getEventSource();
        const event_types = getEventTypes();
        const { scroll = true, silent = false } = options;
        const isBatch = Array.isArray(messages);
        const messageList = isBatch ? messages : [messages];

        if (messageList.length === 0) {
            return isBatch ? [] : undefined;
        }

        const indices = [];

        for (const message of messageList) {
            chat.push(message);
            const index = chat.length - 1;
            indices.push(index);

            chat_metadata.tainted = true;

            if (!silent) {
                const eventType = message.is_user
                    ? event_types.MESSAGE_SENT
                    : event_types.MESSAGE_RECEIVED;
                await eventSource.emit(eventType, index);
            }

            addOneMessage(message, { scroll });

            if (!silent) {
                const renderEventType = message.is_user
                    ? event_types.USER_MESSAGE_RENDERED
                    : event_types.CHARACTER_MESSAGE_RENDERED;
                await eventSource.emit(renderEventType, index);
            }
        }

        const isContiguousTailAppend = indices.length === messageList.length
            && indices[0] >= 0
            && indices[0] + messageList.length === chat.length
            && indices.every((idx, offset) => idx === indices[0] + offset && chat[idx] === messageList[offset]);
        const appended = isContiguousTailAppend
            ? await appendChatMessages(messageList, 0, { atIndex: indices[0] })
            : false;
        if (!appended) {
            await saveChatConditional();
        }

        return isBatch ? indices : indices[0];
    }

    async function updateMessages(updates, options = {}) {
        const chat = getChat();
        const chat_metadata = getChatMetadata();
        const { rerender = true } = options;
        const isBatch = Array.isArray(updates);
        const updateList = isBatch ? updates : [updates];

        if (updateList.length === 0) {
            return;
        }

        const operations = [];

        for (const { index, patch } of updateList) {
            if (index < 0 || index >= chat.length || !chat[index]) {
                console.warn(`[messages] updateMessages: invalid index ${index}, skipping`);
                continue;
            }

            Object.assign(chat[index], patch);

            chat_metadata.tainted = true;

            if (rerender) {
                updateMessageBlock(index, chat[index]);
            }

            operations.push({
                op: 'replace',
                path: `/${index}`,
                value: chat[index],
            });
        }

        if (operations.length > 0) {
            const patched = await patchChatMessages(operations);
            if (!patched) {
                await saveChatConditional();
            }
        }
    }

    async function deleteMessages(index, options = {}) {
        const chat = getChat();
        const chat_metadata = getChatMetadata();
        const eventSource = getEventSource();
        const event_types = getEventTypes();
        const chatElement = getChatElement();
        const { swipe, silent = false } = options;
        const isBatch = Array.isArray(index);
        const indices = isBatch ? [...index] : [index];

        if (swipe !== undefined) {
            if (isBatch && indices.length > 1) {
                throw new Error('Swipe deletion is only supported for a single message index');
            }

            const msgIndex = indices[0];
            const message = chat[msgIndex];
            if (!message) {
                throw new Error(`No message at index ${msgIndex}`);
            }

            await deleteSwipe(swipe, msgIndex);
            return isBatch ? [message] : message;
        }

        const snapshotByIndex = new Map();
        for (const idx of indices) {
            if (idx >= 0 && idx < chat.length && chat[idx]) {
                snapshotByIndex.set(idx, chat[idx]);
            }
        }

        const originalChatLength = chat.length;
        const originalChat = chat.slice(0);

        indices.sort((a, b) => b - a);

        const deletedMessages = [];
        const operations = [];
        const minId = getFirstDisplayedMessageId();

        for (const idx of indices) {
            if (!snapshotByIndex.has(idx)) {
                console.warn(`[messages] deleteMessages: invalid index ${idx}, skipping`);
                continue;
            }

            deletedMessages.push(snapshotByIndex.get(idx));

            const messageElement = chatElement.find(`.mes[mesid="${idx}"]`);
            if (messageElement.length > 0) {
                messageElement.remove();
            }

            chat.splice(idx, 1);

            chat_metadata.tainted = true;

            deleteItemizedPromptForMessage(idx);

            operations.push({
                op: 'remove',
                path: `/${idx}`,
            });
        }

        if (deletedMessages.length > 0) {
            const smallestIndex = indices[indices.length - 1];
            const startIndex = [0, minId].includes(smallestIndex) ? smallestIndex : null;
            updateViewMessageIds(startIndex);
        }

        if (operations.length > 0) {
            const patched = await patchChatMessages(operations);
            if (!patched) {
                await saveChatConditional();
            }
        }

        refreshSwipeButtons();

        if (deletedMessages.length > 0) {
            const ascendingIndices = [...snapshotByIndex.keys()].sort((a, b) => a - b);
            const minIdx = ascendingIndices[0];
            await settleMessageDeleted(minIdx);

            if (!silent) {
                const maxIdx = ascendingIndices[ascendingIndices.length - 1];

                let playableSeqBefore = 0;
                let assistantSeqBefore = 0;
                let deletedPlayableCount = 0;
                let deletedAssistantCount = 0;
                const deletedSet = new Set(ascendingIndices);

                for (let i = 0; i <= maxIdx && i < originalChatLength; i++) {
                    const msg = originalChat[i];
                    if (!msg) continue;
                    const isPlayable = !msg.is_system;
                    const isAssistant = !msg.is_user && !msg.is_system;

                    if (deletedSet.has(i)) {
                        if (isPlayable) deletedPlayableCount++;
                        if (isAssistant) deletedAssistantCount++;
                    } else if (i < minIdx) {
                        if (isPlayable) playableSeqBefore++;
                        if (isAssistant) assistantSeqBefore++;
                    }
                }

                const deletedPlayableSeqFrom = deletedPlayableCount > 0 ? (playableSeqBefore + 1) : null;
                const deletedPlayableSeqTo = deletedPlayableSeqFrom !== null ? (deletedPlayableSeqFrom + deletedPlayableCount - 1) : null;
                const deletedAssistantSeqFrom = deletedAssistantCount > 0 ? (assistantSeqBefore + 1) : null;
                const deletedAssistantSeqTo = deletedAssistantSeqFrom !== null ? (deletedAssistantSeqFrom + deletedAssistantCount - 1) : null;

                await eventSource.emit(event_types.MESSAGE_DELETED, chat.length, {
                    kind: 'delete',
                    deletedFromIndex: minIdx,
                    deletedPlayableSeqFrom,
                    deletedPlayableSeqTo,
                    deletedAssistantSeqFrom,
                    deletedAssistantSeqTo,
                });
            }
        }

        if (isBatch) {
            deletedMessages.reverse();
            return deletedMessages;
        }

        return deletedMessages[0];
    }

    function getMessage(index) {
        const chat = getChat();
        if (index < 0 || index >= chat.length || !chat[index]) {
            return null;
        }

        return new Proxy(chat[index], {
            set() {
                throw new Error('Message is readonly. Use updateMessages() to modify.');
            },
            deleteProperty() {
                throw new Error('Message is readonly. Use updateMessages() to modify.');
            },
        });
    }

    function getMessageCount() {
        return getChat().length;
    }

    return {
        addMessages,
        updateMessages,
        deleteMessages,
        getMessage,
        getMessageCount,
    };
}
