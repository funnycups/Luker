// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Scroll controller for Workbench chat message lists (.wb-chat-body).
// Preserves the reader's scroll position across DOM repaints and live updates
// once scrolled away from the bottom, while still scrolling to the bottom on
// explicit navigation/send or when pinned at the bottom.

// Fractional devicePixelRatio scaling on mobile screens can leave
// scrollTop + clientHeight up to ~1.5 CSS px short of scrollHeight at bottom.
const SUBPIXEL_BOTTOM_EPSILON = 2;

/**
 * @param {HTMLElement} body
 */
export function createChatScrollController(body) {
    let pinnedBottom = true;
    let pendingRaf = 0;
    let lastWrittenScrollTop = null;
    let destroyed = false;
    let resizeObserver = null;

    const isAtBottom = () => (body.scrollHeight - body.clientHeight - body.scrollTop) <= SUBPIXEL_BOTTOM_EPSILON;
    const isStillAtWrittenTop = () => lastWrittenScrollTop !== null
        && Math.abs(body.scrollTop - lastWrittenScrollTop) <= SUBPIXEL_BOTTOM_EPSILON;

    function cancelPending() {
        if (!pendingRaf) return;
        const caf = globalThis.cancelAnimationFrame;
        if (typeof caf === 'function') caf(pendingRaf);
        else clearTimeout(pendingRaf);
        pendingRaf = 0;
    }

    function stopObservingChildren() {
        if (resizeObserver) {
            resizeObserver.disconnect();
        }
    }

    function scrollToBottomNow() {
        body.scrollTop = body.scrollHeight;
        lastWrittenScrollTop = body.scrollTop;
    }

    function observeChildren() {
        if (typeof globalThis.ResizeObserver !== 'function') return;
        if (!resizeObserver) {
            resizeObserver = new globalThis.ResizeObserver(() => {
                if (destroyed || !pinnedBottom) {
                    stopObservingChildren();
                    return;
                }
                if (!isAtBottom()) {
                    scrollToBottomNow();
                    scheduleScrollToBottom();
                }
            });
        }
        resizeObserver.disconnect();
        for (const child of body.children) {
            resizeObserver.observe(child);
        }
    }

    function onUserInteract() {
        cancelPending();
        lastWrittenScrollTop = null;
    }

    function onScroll() {
        if (isStillAtWrittenTop()) {
            return;
        }
        cancelPending();
        lastWrittenScrollTop = null;
        pinnedBottom = isAtBottom();
        if (!pinnedBottom) {
            stopObservingChildren();
        }
    }

    body.addEventListener('scroll', onScroll, { passive: true });
    body.addEventListener('touchstart', onUserInteract, { passive: true });
    body.addEventListener('wheel', onUserInteract, { passive: true });
    body.addEventListener('pointerdown', onUserInteract, { passive: true });

    function scheduleScrollToBottom() {
        cancelPending();
        const raf = globalThis.requestAnimationFrame;
        const commit = () => {
            pendingRaf = 0;
            if (destroyed || !pinnedBottom) return;
            scrollToBottomNow();
        };
        pendingRaf = typeof raf === 'function' ? raf(commit) : setTimeout(commit, 0);
    }

    /**
     * Run a DOM render function while controlling scroll behavior:
     * - `'bottom'`: scroll to bottom and pin (navigation, new session, send)
     * - `'follow'`: scroll to bottom only if currently pinned at bottom (live updates)
     * - `'preserve'`: keep previous scrollTop (background refresh, option toggle, apply/discard/undo)
     *
     * @param {() => void} renderFn
     * @param {{ scroll?: 'bottom' | 'follow' | 'preserve' }} [options]
     */
    function paint(renderFn, { scroll = 'follow' } = {}) {
        const shouldPinBottom = scroll === 'bottom'
            || (scroll === 'follow' && pinnedBottom && (isAtBottom() || isStillAtWrittenTop()));
        const prevTop = body.scrollTop;
        cancelPending();
        stopObservingChildren();
        renderFn();
        if (shouldPinBottom) {
            pinnedBottom = true;
            scrollToBottomNow();
            observeChildren();
            scheduleScrollToBottom();
        } else {
            body.scrollTop = prevTop;
            lastWrittenScrollTop = null;
            pinnedBottom = isAtBottom();
        }
    }

    function destroy() {
        destroyed = true;
        cancelPending();
        stopObservingChildren();
        resizeObserver = null;
        body.removeEventListener('scroll', onScroll);
        body.removeEventListener('touchstart', onUserInteract);
        body.removeEventListener('wheel', onUserInteract);
        body.removeEventListener('pointerdown', onUserInteract);
    }

    return {
        paint,
        destroy,
    };
}
