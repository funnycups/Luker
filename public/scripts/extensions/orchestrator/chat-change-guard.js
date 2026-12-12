// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure session-identity tracker for orchestrator `CHAT_CHANGED` listeners.
 *
 * `CHAT_CHANGED` fires both on genuine chat / character / group switches and on
 * same-chat refreshes (such as `reloadCurrentChat` or display re-renders).
 * Aborting active orchestration runs only when the underlying chat session
 * actually changed prevents same-chat refreshes from interrupting live runs
 * while still cancelling cleanly on real switches or chat close.
 */

/**
 * Compute a stable session identity string for the currently active chat.
 * Includes the group's active chat ID so switching past chats inside the same
 * group produces a distinct identity.
 *
 * @param {object|null|undefined} context Live Luker context
 * @param {string|null|undefined} [emittedChatId] Optional chat ID passed to `CHAT_CHANGED`
 * @returns {string}
 */
export function getChatSessionIdentity(context, emittedChatId = undefined) {
    const rawChatId = context?.chatId
        ?? (typeof context?.getCurrentChatId === 'function' ? context.getCurrentChatId() : '')
        ?? emittedChatId
        ?? '';
    const chatId = String(rawChatId || '').trim();

    if (context?.groupId) {
        const groupId = String(context.groupId).trim();
        return chatId ? `group:${groupId}:${chatId}` : `group:${groupId}`;
    }

    const avatar = String(context?.characters?.[context?.characterId]?.avatar || '').trim();
    if (avatar && chatId) {
        return `char:${avatar}:${chatId}`;
    }
    if (chatId) {
        return `chat:${chatId}`;
    }
    return '';
}

/**
 * Create a stateful guard that compares each `CHAT_CHANGED` event against the
 * last observed chat session (and any active run's anchored session).
 *
 * @param {object|null|undefined} [initialContext]
 */
export function createChatChangeGuard(initialContext = null) {
    let lastObservedSessionId = getChatSessionIdentity(initialContext);
    let activeRunSessionId = '';

    return {
        /**
         * Record the chat session when an orchestration run begins.
         * @param {object|null|undefined} context
         * @returns {string}
         */
        noteRunStarted(context) {
            const id = getChatSessionIdentity(context);
            activeRunSessionId = id;
            if (id) {
                lastObservedSessionId = id;
            }
            return id;
        },

        /**
         * Clear the anchored run session once a run settles.
         */
        noteRunFinished() {
            activeRunSessionId = '';
        },

        /**
         * Evaluate an incoming `CHAT_CHANGED` event and update tracked state.
         *
         * @param {object|null|undefined} liveContext
         * @param {string|null|undefined} [emittedChatId]
         * @returns {{ isSameChat: boolean, shouldAbort: boolean, previousSessionId: string, nextSessionId: string }}
         */
        evaluateChatChange(liveContext, emittedChatId = undefined) {
            const nextSessionId = getChatSessionIdentity(liveContext, emittedChatId);
            const referenceSessionId = activeRunSessionId || lastObservedSessionId;
            const isSameChat = Boolean(nextSessionId) && Boolean(referenceSessionId) && nextSessionId === referenceSessionId;

            if (isSameChat) {
                return {
                    isSameChat: true,
                    shouldAbort: false,
                    previousSessionId: referenceSessionId,
                    nextSessionId,
                };
            }

            const previousSessionId = referenceSessionId;
            lastObservedSessionId = nextSessionId;
            activeRunSessionId = '';
            return {
                isSameChat: false,
                shouldAbort: true,
                previousSessionId,
                nextSessionId,
            };
        },
    };
}
