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
    return Boolean(
        powerUser?.waifuMode
        || (powerUser?.auto_scroll_chat_to_bottom !== false && powerUser?.auto_scroll_to_new_message_top),
    );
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
        if (Number.isFinite(lastAutoScrollTop) && Math.abs(scrollTop - lastAutoScrollTop) < tolerance) {
            return { scrollLock: currentScrollLock, clearLastAutoScrollTop: false };
        }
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

/**
 * Returns whether the chat scroll container is at (or within `tolerance` CSS px
 * of) its bottom edge using padding-box `clientHeight` so borders on `#chat` do
 * not bias the check.
 * @param {object} params
 * @param {number} params.scrollHeight
 * @param {number} params.clientHeight
 * @param {number} params.scrollTop
 * @param {number} [params.tolerance]
 * @returns {boolean}
 */
export function isChatScrollAtBottom({
    scrollHeight,
    clientHeight,
    scrollTop,
    tolerance = CHAT_SCROLL_TOLERANCE_PX,
}) {
    const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
    return (maxScrollTop - scrollTop) <= tolerance;
}

/**
 * Resolves how `#chat.scrollTop` should react when the container's height
 * changes (composer auto-fit, mobile IME open/close, mobile browser chrome
 * resize, or transient 0px hide/restore).
 *
 * - Ignores degenerate/hidden states (`clientHeight <= 0` or `scrollHeight <= 0`)
 *   so hiding the container does not corrupt the remembered height or bottom state.
 * - On shrink, keeps readers who were at the bottom pinned to the new bottom,
 *   while leaving scrolled-up readers anchored at their current `scrollTop`.
 * - On grow, never subtracts `deltaHeight` from `scrollTop`: the browser has
 *   already clamped `scrollTop` into `[0, scrollHeight - clientHeight]`, so
 *   subtracting `deltaHeight` double-shifts the viewport upward under borders,
 *   HiDPI subpixel rounding, or non-bottom reading positions.
 * - When returning from a hidden state, restores bottom pinning if the reader
 *   was pinned at the bottom before hiding, or restores the pre-hide
 *   `lastScrollTop` if the browser reset `scrollTop` to `0` while hidden.
 *
 * @param {object} params
 * @param {number} params.lastClientHeight Previous positive `clientHeight` (<= 0 before first layout)
 * @param {boolean} params.wasAtBottom Bottom-pinned state recorded prior to this resize
 * @param {boolean} [params.wasHidden=false] Whether a transient `clientHeight <= 0` hide occurred
 * @param {number | null} [params.lastScrollTop=null] Previous `scrollTop` recorded while visible
 * @param {number} params.scrollHeight Current `scrollHeight`
 * @param {number} params.clientHeight Current `clientHeight`
 * @param {number} params.scrollTop Current `scrollTop`
 * @param {number} [params.tolerance]
 * @returns {{
 *   shouldScroll: boolean,
 *   targetScrollTop: number,
 *   nextClientHeight: number,
 *   nextWasAtBottom: boolean,
 *   nextWasHidden: boolean,
 *   nextScrollTop: number | null,
 * }}
 */
export function resolveChatResizeScroll({
    lastClientHeight,
    wasAtBottom,
    wasHidden = false,
    lastScrollTop = null,
    scrollHeight,
    clientHeight,
    scrollTop,
    tolerance = CHAT_SCROLL_TOLERANCE_PX,
}) {
    if (!(clientHeight > 0) || !(scrollHeight > 0)) {
        return {
            shouldScroll: false,
            targetScrollTop: scrollTop,
            nextClientHeight: lastClientHeight,
            nextWasAtBottom: wasAtBottom,
            nextWasHidden: true,
            nextScrollTop: lastScrollTop,
        };
    }

    if (!(lastClientHeight > 0)) {
        return {
            shouldScroll: false,
            targetScrollTop: scrollTop,
            nextClientHeight: clientHeight,
            nextWasAtBottom: isChatScrollAtBottom({ scrollHeight, clientHeight, scrollTop, tolerance }),
            nextWasHidden: false,
            nextScrollTop: scrollTop,
        };
    }

    if (wasHidden) {
        const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
        if (wasAtBottom) {
            return {
                shouldScroll: Math.abs(scrollTop - maxScrollTop) >= 1,
                targetScrollTop: maxScrollTop,
                nextClientHeight: clientHeight,
                nextWasAtBottom: true,
                nextWasHidden: false,
                nextScrollTop: maxScrollTop,
            };
        }
        if (Number.isFinite(lastScrollTop) && lastScrollTop > tolerance && scrollTop <= tolerance) {
            const targetScrollTop = Math.min(lastScrollTop, maxScrollTop);
            return {
                shouldScroll: Math.abs(scrollTop - targetScrollTop) >= 1,
                targetScrollTop,
                nextClientHeight: clientHeight,
                nextWasAtBottom: isChatScrollAtBottom({ scrollHeight, clientHeight, scrollTop: targetScrollTop, tolerance }),
                nextWasHidden: false,
                nextScrollTop: targetScrollTop,
            };
        }
        return {
            shouldScroll: false,
            targetScrollTop: scrollTop,
            nextClientHeight: clientHeight,
            nextWasAtBottom: isChatScrollAtBottom({ scrollHeight, clientHeight, scrollTop, tolerance }),
            nextWasHidden: false,
            nextScrollTop: scrollTop,
        };
    }

    const heightDelta = clientHeight - lastClientHeight;
    if (Math.abs(heightDelta) < 1) {
        return {
            shouldScroll: false,
            targetScrollTop: scrollTop,
            nextClientHeight: clientHeight,
            nextWasAtBottom: isChatScrollAtBottom({ scrollHeight, clientHeight, scrollTop, tolerance }),
            nextWasHidden: false,
            nextScrollTop: scrollTop,
        };
    }

    if (heightDelta < 0) {
        const pinnedBeforeShrink = isChatScrollAtBottom({
            scrollHeight,
            clientHeight: lastClientHeight,
            scrollTop,
            tolerance,
        });
        if (pinnedBeforeShrink) {
            const targetScrollTop = Math.max(0, scrollHeight - clientHeight);
            return {
                shouldScroll: Math.abs(scrollTop - targetScrollTop) >= 1,
                targetScrollTop,
                nextClientHeight: clientHeight,
                nextWasAtBottom: true,
                nextWasHidden: false,
                nextScrollTop: targetScrollTop,
            };
        }
        return {
            shouldScroll: false,
            targetScrollTop: scrollTop,
            nextClientHeight: clientHeight,
            nextWasAtBottom: false,
            nextWasHidden: false,
            nextScrollTop: scrollTop,
        };
    }

    return {
        shouldScroll: false,
        targetScrollTop: scrollTop,
        nextClientHeight: clientHeight,
        nextWasAtBottom: isChatScrollAtBottom({ scrollHeight, clientHeight, scrollTop, tolerance }),
        nextWasHidden: false,
        nextScrollTop: scrollTop,
    };
}
