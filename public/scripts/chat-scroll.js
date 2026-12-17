/**
 * Pixel tolerance for matching the chat scroll container's scrollTop against a
 * target offset (absorbs subpixel rounding across browser zoom and HiDPI scales).
 */
export const CHAT_SCROLL_TOLERANCE_PX = 5;

/**
 * Returns whether automatic chat scrolling should align to the start of the
 * latest message instead of the bottom of the chat container.
 * @param {object} [powerUser]
 * @returns {boolean}
 */
export function shouldAutoScrollToNewMessageTop(powerUser) {
    return Boolean(powerUser?.waifuMode || powerUser?.auto_scroll_to_new_message_top);
}

/**
 * Computes the target scrollTop for chat auto-scrolling.
 * When `scrollToMessageTop` is enabled and `lastMessageTop` is known, clamps
 * the last message's top offset into `[0, maxScrollTop]`.
 * @param {object} params
 * @param {number} params.scrollHeight
 * @param {number} params.clientHeight
 * @param {number | null} [params.lastMessageTop]
 * @param {boolean} [params.scrollToMessageTop]
 * @returns {number}
 */
export function computeChatAutoScrollTarget({
    scrollHeight,
    clientHeight,
    lastMessageTop = null,
    scrollToMessageTop = false,
}) {
    const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
    if (scrollToMessageTop && Number.isFinite(lastMessageTop)) {
        return Math.max(0, Math.min(lastMessageTop, maxScrollTop));
    }
    return maxScrollTop;
}

/**
 * Measures the last `.mes` element's top offset inside the scrollable chat
 * container's content coordinate space.
 * @param {HTMLElement | null | undefined} chatContainer
 * @returns {number | null}
 */
export function getLastMessageScrollTop(chatContainer) {
    if (!chatContainer) {
        return null;
    }
    const messages = chatContainer.querySelectorAll('.mes');
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
    if (!lastMessage) {
        return null;
    }
    const containerRect = chatContainer.getBoundingClientRect();
    const messageRect = lastMessage.getBoundingClientRect();
    return Math.max(0, chatContainer.scrollTop + (messageRect.top - containerRect.top));
}

/**
 * Computes the next streaming auto-scroll lock state after a scroll event on
 * the chat container.
 * @param {object} params
 * @param {boolean} params.waifuMode
 * @param {boolean} params.scrollToMessageTop
 * @param {boolean} params.currentScrollLock
 * @param {number} params.scrollTop
 * @param {number} params.scrollHeight
 * @param {number} params.clientHeight
 * @param {number | null} [params.lastMessageTop]
 * @param {number | null} [params.lastAutoScrollTop]
 * @param {number} [params.tolerance]
 * @returns {{ scrollLock: boolean, clearLastAutoScrollTop: boolean }}
 */
export function resolveChatScrollLock({
    waifuMode,
    scrollToMessageTop,
    currentScrollLock,
    scrollTop,
    scrollHeight,
    clientHeight,
    lastMessageTop = null,
    lastAutoScrollTop = null,
    tolerance = CHAT_SCROLL_TOLERANCE_PX,
}) {
    if (waifuMode) {
        return { scrollLock: true, clearLastAutoScrollTop: true };
    }

    if (scrollToMessageTop) {
        if (currentScrollLock) {
            return { scrollLock: true, clearLastAutoScrollTop: true };
        }
        if (Number.isFinite(lastAutoScrollTop) && Math.abs(scrollTop - lastAutoScrollTop) < tolerance) {
            return { scrollLock: false, clearLastAutoScrollTop: false };
        }
        const targetTop = computeChatAutoScrollTarget({
            scrollHeight,
            clientHeight,
            lastMessageTop,
            scrollToMessageTop: true,
        });
        if (Math.abs(scrollTop - targetTop) < tolerance) {
            return { scrollLock: false, clearLastAutoScrollTop: false };
        }
        return { scrollLock: true, clearLastAutoScrollTop: true };
    }

    const scrollIsAtBottom = Math.abs(scrollHeight - clientHeight - scrollTop) < tolerance;
    if (currentScrollLock && scrollIsAtBottom) {
        return { scrollLock: false, clearLastAutoScrollTop: false };
    }
    if (!currentScrollLock && !scrollIsAtBottom) {
        return { scrollLock: true, clearLastAutoScrollTop: true };
    }
    return { scrollLock: currentScrollLock, clearLastAutoScrollTop: false };
}
