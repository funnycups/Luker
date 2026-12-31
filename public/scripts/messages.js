/**
 * Unified Messages API module.
 *
 * Provides high-level message operations that execute the full pipeline:
 * memory (chat[]) + DOM + events + persistence.
 *
 * @module messages
 */

import {
    chat,
    chat_metadata,
    addOneMessage,
    updateMessageBlock,
    patchChatMessages,
    appendChatMessages,
    saveChatConditional,
    eventSource,
    event_types,
    chatElement,
    getFirstDisplayedMessageId,
    updateViewMessageIds,
    refreshSwipeButtons,
    deleteSwipe,
} from '../script.js';

import { deleteItemizedPromptForMessage } from './itemized-prompts.js';
import { settleMessageDeleted } from './floor-state.js';
import { createMessagesApi } from './messages-core.js';

const api = createMessagesApi({
    getChat: () => chat,
    getChatMetadata: () => chat_metadata,
    addOneMessage: (...args) => addOneMessage(...args),
    updateMessageBlock: (...args) => updateMessageBlock(...args),
    patchChatMessages: (...args) => patchChatMessages(...args),
    appendChatMessages: (...args) => appendChatMessages(...args),
    saveChatConditional: (...args) => saveChatConditional(...args),
    getEventSource: () => eventSource,
    getEventTypes: () => event_types,
    getChatElement: () => chatElement,
    getFirstDisplayedMessageId: (...args) => getFirstDisplayedMessageId(...args),
    updateViewMessageIds: (...args) => updateViewMessageIds(...args),
    refreshSwipeButtons: (...args) => refreshSwipeButtons(...args),
    deleteSwipe: (...args) => deleteSwipe(...args),
    deleteItemizedPromptForMessage: (...args) => deleteItemizedPromptForMessage(...args),
    settleMessageDeleted: (...args) => settleMessageDeleted(...args),
});

export { createMessagesApi };

export function addMessages(...args) {
    return api.addMessages(...args);
}

export function updateMessages(...args) {
    return api.updateMessages(...args);
}

export function deleteMessages(...args) {
    return api.deleteMessages(...args);
}

export function getMessage(...args) {
    return api.getMessage(...args);
}

export function getMessageCount(...args) {
    return api.getMessageCount(...args);
}
