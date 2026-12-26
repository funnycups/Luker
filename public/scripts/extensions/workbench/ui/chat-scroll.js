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
    let settling = false;
    let lastWrittenScrollTop = null;
    let lastObservedScrollTop = body.scrollTop;
    let destroyed = false;
    let resizeObserver = null;

    const isAtBottom = () => (body.scrollHeight - body.clientHeight - body.scrollTop) <= SUBPIXEL_BOTTOM_EPSILON;
    const isStillAtWrittenTop = () => lastWrittenScrollTop !== null
        && Math.abs(body.scrollTop - lastWrittenScrollTop) <= SUBPIXEL_BOTTOM_EPSILON;

    function cancelPending() {
        settling = false;
        if (!pendingRaf) return;
        const caf = globalThis.cancelAnimationFrame;
        if (typeof caf === 'function') caf(pendingRaf);
        else clearTimeout(pendingRaf);
        pendingRaf = 0;
    }

    function stopObserving() {
        if (resizeObserver) {
            resizeObserver.disconnect();
        }
    }

    function scrollToBottomNow() {
        body.scrollTop = body.scrollHeight;
        const written = body.scrollTop;
        lastWrittenScrollTop = written;
        lastObservedScrollTop = written;
        return written;
    }

    function observeLayout() {
        if (typeof globalThis.ResizeObserver !== 'function') return;
        if (!resizeObserver) {
            resizeObserver = new globalThis.ResizeObserver(() => {
                if (destroyed || !pinnedBottom) {
                    stopObserving();
                    return;
                }
                if (body.clientHeight <= 0) return;
                if (!isAtBottom()) {
                    scrollToBottomNow();
                    scheduleScrollToBottom();
                }
            });
        }
        resizeObserver.disconnect();
        resizeObserver.observe(body);
        for (const child of body.children) {
            resizeObserver.observe(child);
        }
    }

    function onUserInteract() {
        cancelPending();
        lastWrittenScrollTop = null;
    }

    function onScroll() {
        const curTop = body.scrollTop;
        lastObservedScrollTop = curTop;
        if (lastWrittenScrollTop !== null && (settling || isStillAtWrittenTop())) {
            if (curTop >= lastWrittenScrollTop - SUBPIXEL_BOTTOM_EPSILON) {
                return;
            }
        }
        cancelPending();
        lastWrittenScrollTop = null;
        pinnedBottom = isAtBottom();
        if (!pinnedBottom) {
            stopObserving();
        }
    }

    body.addEventListener('scroll', onScroll, { passive: true });
    body.addEventListener('touchstart', onUserInteract, { passive: true });
    body.addEventListener('wheel', onUserInteract, { passive: true });
    body.addEventListener('pointerdown', onUserInteract, { passive: true });

    function scheduleScrollToBottom() {
        cancelPending();
        settling = true;
        let prevHeight = body.scrollHeight;
        let postRenderChecked = false;
        let stableChecks = 0;
        const raf = globalThis.requestAnimationFrame;

        const scheduleNext = (fn) => {
            pendingRaf = typeof raf === 'function' ? raf(fn) : setTimeout(fn, 0);
        };

        const commit = () => {
            pendingRaf = 0;
            if (destroyed || !pinnedBottom || !settling) {
                settling = false;
                return;
            }
            const curHeight = body.scrollHeight;
            const curTop = body.scrollTop;
            if (!isAtBottom() || curHeight !== prevHeight) {
                const afterTop = scrollToBottomNow();
                const afterHeight = body.scrollHeight;
                const madeProgress = afterHeight !== prevHeight || Math.abs(afterTop - curTop) > 0.5;
                prevHeight = afterHeight;
                if (madeProgress) {
                    postRenderChecked = true;
                    stableChecks = 0;
                    scheduleNext(commit);
                    return;
                }
            }
            if (!postRenderChecked) {
                // First rAF runs before the browser's rendering / content-visibility: auto
                // relevance pass for newly inserted DOM nodes; wait one rendered frame to
                // catch deferred height expansion even without ResizeObserver.
                postRenderChecked = true;
                scheduleNext(commit);
                return;
            }
            stableChecks += 1;
            if (stableChecks < 2) {
                scheduleNext(commit);
                return;
            }
            settling = false;
        };

        scheduleNext(commit);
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
        const curTop = body.scrollTop;
        if (pinnedBottom && !isAtBottom() && curTop < lastObservedScrollTop - SUBPIXEL_BOTTOM_EPSILON) {
            pinnedBottom = false;
        }
        const shouldPinBottom = scroll === 'bottom'
            || (scroll === 'follow' && pinnedBottom);
        const prevTop = curTop;
        cancelPending();
        stopObserving();
        renderFn();
        if (shouldPinBottom) {
            pinnedBottom = true;
            scrollToBottomNow();
            observeLayout();
            scheduleScrollToBottom();
        } else {
            body.scrollTop = prevTop;
            lastWrittenScrollTop = null;
            lastObservedScrollTop = body.scrollTop;
            pinnedBottom = isAtBottom();
        }
    }

    function destroy() {
        destroyed = true;
        cancelPending();
        stopObserving();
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
