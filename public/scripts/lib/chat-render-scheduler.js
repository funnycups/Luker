// SPDX-License-Identifier: AGPL-3.0-or-later

import { CHAT_SCROLL_TOLERANCE_PX, computeChatAutoScrollTarget } from '../chat-scroll.js';

/**
 * Algorithm scheduling parameter: number of latest messages mounted synchronously
 * on the first frame of a long chat render so the visible tail paints and settles
 * at the bottom immediately while older messages prepend progressively across
 * subsequent animation frames. All messages in range are still rendered.
 */
export const INITIAL_RENDER_WINDOW = 16;

/**
 * Per-frame time budget (ms) for progressive message prepending.
 * Downstream constraint: a 60 Hz display frame is 16.67 ms; keeping JS formatting
 * and DOM construction within ~10 ms leaves headroom for style/layout/paint and
 * touch scrolling while guaranteeing at least one message per frame.
 */
export const PROGRESSIVE_FRAME_BUDGET_MS = 10;

/**
 * Single-frame budget threshold (ms) for streaming render frames (60 Hz = 16.67 ms).
 * When a single streaming render pass exceeds this budget, the cooldown before the
 * next render scales up so the browser retains main-thread time for scrolling and paint.
 */
export const STREAMING_FRAME_BUDGET_MS = 16;

/**
 * Multiplier applied to over-budget streaming render duration to compute the idle
 * cooldown before the next frame, keeping main-thread render duty cycle <= ~33%.
 */
export const STREAMING_YIELD_MULTIPLIER = 2;

const STREAMING_SCALAR_EXTRA_KEYS = [
    'time_to_first_token',
    'reasoning',
    'reasoning_duration',
    'reasoning_type',
    'token_count',
];

/**
 * Plans whether a chat range `[startIndex, totalCount)` should render empty,
 * synchronously in one batch, or progressively (latest tail first, older chunks
 * prepended across animation frames).
 *
 * @param {object} params
 * @param {number} params.totalCount Total number of messages in the chat array.
 * @param {number} [params.startIndex=0] First message index to render.
 * @param {number} [params.initialWindow=INITIAL_RENDER_WINDOW] Latest messages rendered synchronously.
 * @param {boolean} [params.canUseProgressive=true] Whether progressive rAF scheduling is permitted.
 * @returns {{
 *   mode: 'empty' | 'sync' | 'progressive',
 *   initialStart: number,
 *   initialEnd: number,
 *   remainingStart: number,
 *   remainingEnd: number,
 * }}
 */
export function planProgressiveChatRender({
    totalCount,
    startIndex = 0,
    initialWindow = INITIAL_RENDER_WINDOW,
    canUseProgressive = true,
}) {
    const safeTotal = Math.max(0, Math.floor(Number(totalCount) || 0));
    const safeStart = Math.max(0, Math.floor(Number(startIndex) || 0));
    const safeWindow = Math.max(1, Math.floor(Number(initialWindow) || INITIAL_RENDER_WINDOW));

    if (safeStart >= safeTotal) {
        return {
            mode: 'empty',
            initialStart: safeStart,
            initialEnd: safeStart,
            remainingStart: safeStart,
            remainingEnd: safeStart,
        };
    }

    const pendingCount = safeTotal - safeStart;
    if (!canUseProgressive || pendingCount <= safeWindow) {
        return {
            mode: 'sync',
            initialStart: safeStart,
            initialEnd: safeTotal,
            remainingStart: safeStart,
            remainingEnd: safeStart,
        };
    }

    const initialStart = safeTotal - safeWindow;
    return {
        mode: 'progressive',
        initialStart,
        initialEnd: safeTotal,
        remainingStart: safeStart,
        remainingEnd: initialStart,
    };
}

/**
 * Renders one time-budgeted batch of earlier messages from newest to oldest
 * (`cursorEnd - 1` down to `remainingStart`) and returns the built items in
 * ascending DOM order `[batchStart, cursorEnd)`.
 *
 * Always renders at least one message so forward progress is guaranteed even on
 * slow devices. If `renderMessage` returns null/undefined (e.g. concurrent chat
 * mutation invalidated the message snapshot), aborts immediately.
 *
 * @template T
 * @param {object} params
 * @param {number} params.remainingStart Inclusive lower bound of messages to prepend.
 * @param {number} params.cursorEnd Exclusive upper bound (index of earliest already-mounted message).
 * @param {number} [params.frameBudgetMs=PROGRESSIVE_FRAME_BUDGET_MS] Per-frame budget in ms.
 * @param {() => number} [params.now] Monotonic clock in ms.
 * @param {(index: number) => T | null | undefined} params.renderMessage Renders a single message index.
 * @returns {{
 *   aborted: boolean,
 *   batchStart: number,
 *   batchEnd: number,
 *   items: T[],
 *   nextCursorEnd: number,
 *   done: boolean,
 * }}
 */
export function stepProgressiveBatch({
    remainingStart,
    cursorEnd,
    frameBudgetMs = PROGRESSIVE_FRAME_BUDGET_MS,
    now = () => performance.now(),
    renderMessage,
}) {
    if (cursorEnd <= remainingStart) {
        return {
            aborted: false,
            batchStart: cursorEnd,
            batchEnd: cursorEnd,
            items: [],
            nextCursorEnd: cursorEnd,
            done: true,
        };
    }

    const frameStart = now();
    const reversedItems = [];
    let nextIndex = cursorEnd;

    while (nextIndex > remainingStart) {
        nextIndex -= 1;
        const item = renderMessage(nextIndex);
        if (item === null || item === undefined) {
            return {
                aborted: true,
                batchStart: nextIndex,
                batchEnd: cursorEnd,
                items: [],
                nextCursorEnd: cursorEnd,
                done: false,
            };
        }
        reversedItems.push(item);

        if (nextIndex > remainingStart && (now() - frameStart) >= frameBudgetMs) {
            break;
        }
    }

    reversedItems.reverse();
    return {
        aborted: false,
        batchStart: nextIndex,
        batchEnd: cursorEnd,
        items: reversedItems,
        nextCursorEnd: nextIndex,
        done: nextIndex <= remainingStart,
    };
}

/**
 * Computes the compensated `scrollTop` after prepending older messages above
 * the currently rendered messages.
 *
 * Uses the pre-prepend `beforeScrollTop` rather than adding to live `scrollTop`
 * so the result is idempotent regardless of whether browser scroll anchoring
 * (`overflow-anchor: auto`) already shifted `scrollTop`.
 *
 * @param {object} params
 * @param {number} params.beforeScrollTop Container scrollTop captured before DOM insertion.
 * @param {number} params.beforeScrollHeight Container scrollHeight captured before DOM insertion.
 * @param {number} params.afterScrollHeight Container scrollHeight captured after DOM insertion.
 * @param {number} params.clientHeight Container viewport height.
 * @param {boolean} params.autoScrollToBottom Whether auto-scroll-to-bottom setting is enabled.
 * @param {boolean} params.scrollLock Whether user scroll lock is active.
 * @param {boolean} [params.scrollToMessageTop=false] Whether auto-scroll targets the last message top.
 * @param {number | null} [params.afterLastMessageTop=null] Last message top offset after insertion.
 * @param {number} [params.tolerance=CHAT_SCROLL_TOLERANCE_PX] Pixel tolerance for bottom detection.
 * @returns {{ shouldAdjust: boolean, scrollTop: number, isAutoScroll: boolean }}
 */
export function resolvePrependScrollTop({
    beforeScrollTop,
    beforeScrollHeight,
    afterScrollHeight,
    clientHeight,
    autoScrollToBottom,
    scrollLock,
    scrollToMessageTop = false,
    afterLastMessageTop = null,
    tolerance = CHAT_SCROLL_TOLERANCE_PX,
}) {
    const heightDelta = afterScrollHeight - beforeScrollHeight;
    if (!Number.isFinite(heightDelta) || heightDelta <= 0) {
        return {
            shouldAdjust: false,
            scrollTop: beforeScrollTop,
            isAutoScroll: false,
        };
    }

    const beforeMaxScrollTop = Math.max(0, beforeScrollHeight - clientHeight);
    const beforeTargetScrollTop = computeChatAutoScrollTarget({
        scrollHeight: beforeScrollHeight,
        clientHeight,
        lastMessageTop: Number.isFinite(afterLastMessageTop) ? afterLastMessageTop - heightDelta : null,
        scrollToMessageTop,
    });
    const wasNearBottom = Math.abs(beforeMaxScrollTop - beforeScrollTop) <= tolerance
        || (scrollToMessageTop && Math.abs(beforeTargetScrollTop - beforeScrollTop) <= tolerance);
    const shouldFollowBottom = Boolean(autoScrollToBottom && !scrollLock && wasNearBottom);

    if (shouldFollowBottom) {
        return {
            shouldAdjust: true,
            scrollTop: computeChatAutoScrollTarget({
                scrollHeight: afterScrollHeight,
                clientHeight,
                lastMessageTop: afterLastMessageTop,
                scrollToMessageTop,
            }),
            isAutoScroll: true,
        };
    }

    return {
        shouldAdjust: true,
        scrollTop: Math.max(0, beforeScrollTop + heightDelta),
        isAutoScroll: false,
    };
}

/**
 * Reconciles a `showMoreMessages` call arriving while a progressive render still
 * has earlier messages queued.
 *
 * @param {object} params
 * @param {number} params.requestedCount Number of messages requested to load immediately.
 * @param {number} params.firstDisplayedMesId Earliest message ID currently mounted in DOM.
 * @param {number | null} [params.pendingTargetStartIndex=null] Target lower bound of the cancelled progressive render.
 * @returns {{ firstId: number, resumeRange: { start: number, end: number } | null }}
 */
export function resolveShowMoreWithPendingRender({
    requestedCount,
    firstDisplayedMesId,
    pendingTargetStartIndex = null,
}) {
    const safeDisplayed = Math.max(0, Math.floor(Number(firstDisplayedMesId) || 0));
    const safeCount = Math.max(0, Number(requestedCount) || 0);
    const firstId = Math.max(0, safeDisplayed - safeCount);

    if (Number.isInteger(pendingTargetStartIndex) && pendingTargetStartIndex >= 0 && pendingTargetStartIndex < firstId) {
        return {
            firstId,
            resumeRange: { start: pendingTargetStartIndex, end: firstId },
        };
    }

    return {
        firstId,
        resumeRange: null,
    };
}

/**
 * Converts a configured `streaming_fps` setting into a valid base interval in ms.
 *
 * @param {unknown} streamingFps Configured streaming FPS.
 * @returns {number} Base interval in ms (always finite and > 0).
 */
export function resolveBaseStreamingIntervalMs(streamingFps) {
    const fps = Number(streamingFps);
    if (!Number.isFinite(fps) || fps <= 0) {
        return 1;
    }
    const interval = 1000 / fps;
    return Number.isFinite(interval) && interval > 0 ? interval : 1;
}

/**
 * Computes the adaptive cooldown interval before the next streaming render frame.
 * When a render pass stays within a 60 Hz frame budget, uses `baseIntervalMs`;
 * when it exceeds the budget, scales cooldown to `renderDurationMs * yieldMultiplier`
 * so the browser keeps main-thread headroom for touch scrolling and repaints.
 *
 * @param {object} params
 * @param {number} params.baseIntervalMs Configured base interval from streaming_fps.
 * @param {number} params.renderDurationMs Measured execution duration of the last render pass in ms.
 * @param {number} [params.frameBudgetMs=STREAMING_FRAME_BUDGET_MS] Frame budget threshold in ms.
 * @param {number} [params.yieldMultiplier=STREAMING_YIELD_MULTIPLIER] Cooldown multiplier when over budget.
 * @returns {number} Next cooldown interval in ms.
 */
export function computeAdaptiveStreamingIntervalMs({
    baseIntervalMs,
    renderDurationMs,
    frameBudgetMs = STREAMING_FRAME_BUDGET_MS,
    yieldMultiplier = STREAMING_YIELD_MULTIPLIER,
}) {
    const base = Number.isFinite(baseIntervalMs) && baseIntervalMs > 0 ? baseIntervalMs : 1;
    if (!Number.isFinite(renderDurationMs) || renderDurationMs <= frameBudgetMs) {
        return base;
    }
    return Math.max(base, renderDurationMs * yieldMultiplier);
}

/**
 * Synchronizes `swipe_info[swipeId].extra` during streaming without cloning the
 * full `extra` object graph on every intermediate token frame.
 *
 * Performs a full `structuredClone` on initial capture, when `messageExtra`
 * reference changes, or on `isFinal`; on intermediate frames with the same
 * `messageExtra` reference, updates only the scalar metadata fields mutated
 * during streaming on the already-isolated clone.
 *
 * @param {object} params
 * @param {{ extra?: object } | null | undefined} params.swipeInfoEntry Existing `swipe_info[swipeId]` entry.
 * @param {object | null | undefined} params.messageExtra Current `chat[messageId].extra`.
 * @param {boolean} params.isFinal Whether this is the terminal render frame.
 * @param {object | null} params.lastSyncedExtraRef Last `messageExtra` object reference cloned for this swipe.
 * @returns {{ extra: any, nextSyncedExtraRef: object | null, cloned: boolean }}
 */
export function syncSwipeExtraForStreamingFrame({
    swipeInfoEntry,
    messageExtra,
    isFinal,
    lastSyncedExtraRef,
}) {
    if (!messageExtra || typeof messageExtra !== 'object') {
        return {
            extra: structuredClone(messageExtra),
            nextSyncedExtraRef: null,
            cloned: true,
        };
    }

    const existingExtra = swipeInfoEntry?.extra;
    const needsFullClone = Boolean(isFinal)
        || !existingExtra
        || typeof existingExtra !== 'object'
        || lastSyncedExtraRef !== messageExtra;

    if (needsFullClone) {
        return {
            extra: structuredClone(messageExtra),
            nextSyncedExtraRef: messageExtra,
            cloned: true,
        };
    }

    for (const key of STREAMING_SCALAR_EXTRA_KEYS) {
        if (Object.hasOwn(messageExtra, key)) {
            existingExtra[key] = messageExtra[key];
        } else if (Object.hasOwn(existingExtra, key)) {
            delete existingExtra[key];
        }
    }

    return {
        extra: existingExtra,
        nextSyncedExtraRef: lastSyncedExtraRef,
        cloned: false,
    };
}
