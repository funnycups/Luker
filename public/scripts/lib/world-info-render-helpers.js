// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Structural rendering chunk size for progressive World Info page mounting.
 * Fills ~1.5-2 mobile viewports of collapsed entries (~44px each) so the first
 * frame stays responsive regardless of the user's per-page size (e.g. 500/1000).
 * This is not a content cap: remaining page entries mount seamlessly on scroll.
 */
export const WORLD_INFO_PROGRESSIVE_BATCH_SIZE = 30;

/**
 * Anchor index offset from the bottom of currently mounted entries so the next
 * batch pre-loads several cards ahead of the viewport edge even when a theme
 * alters the scroll container.
 */
export const WORLD_INFO_PROGRESSIVE_PREFETCH_OFFSET = 8;

/**
 * Builds a lightweight render signature covering only the fields reflected in
 * a collapsed World Info entry header. Avoids serializing multi-KB entry bodies
 * (`content`) or edit-drawer-only fields on every page render.
 *
 * @param {object} entry - World Info entry object.
 * @param {number} [maxCommentLength=100] - Max key placeholder preview length.
 * @returns {string}
 */
export function buildWorldEntryHeaderSignature(entry, maxCommentLength = 100) {
    if (!entry || typeof entry !== 'object') {
        return '';
    }

    const keysPreview = Array.isArray(entry.key)
        ? entry.key.join(', ').slice(0, maxCommentLength)
        : '';

    return JSON.stringify([
        entry.uid ?? '',
        entry.comment ?? '',
        keysPreview,
        entry.order ?? '',
        entry.probability ?? '',
        entry.depth ?? '',
        entry.position ?? 0,
        entry.role ?? null,
        Boolean(entry.constant),
        Boolean(entry.vectorized),
        Boolean(entry.disable),
    ]);
}

/**
 * Maintains the World Info key autocomplete options array and lookup map in
 * O(K) instead of quadratic `Array.find` scans.
 *
 * @param {Array<{ id: string, text: string, count: number }>} cache - Sorted options array mutated in place.
 * @param {Map<string, { id: string, text: string, count: number }>} indexMap - Lookup map keyed by option id.
 * @param {Array<string | { id: string, text: string, count?: number }>} keyOptions - Keys to add or remove.
 * @param {object} [options]
 * @param {boolean} [options.remove=false]
 * @param {boolean} [options.reset=false]
 * @param {(text: string) => string} [options.getOptionId]
 */
export function updateWorldEntryKeyOptionsIndex(cache, indexMap, keyOptions, {
    remove = false,
    reset = false,
    getOptionId = (text) => text,
} = {}) {
    if (reset) {
        cache.length = 0;
        indexMap.clear();
    }

    if (!Array.isArray(keyOptions) || keyOptions.length === 0) {
        return;
    }

    for (const rawOption of keyOptions) {
        const option = typeof rawOption === 'string'
            ? { id: getOptionId(rawOption), text: rawOption, count: 0 }
            : rawOption;
        const id = option?.id;
        if (id === undefined || id === null) {
            continue;
        }

        const existing = indexMap.get(id);
        if (existing) {
            existing.count += remove ? -1 : 1;
        } else if (!remove) {
            const nextEntry = { id, text: option.text, count: 1 };
            indexMap.set(id, nextEntry);
            cache.push(nextEntry);
        }
    }

    cache.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
}

/**
 * Computes how many entries of the current page to mount synchronously.
 *
 * @param {object} params
 * @param {number} params.total - Total entries on the current page.
 * @param {number} [params.batchSize=WORLD_INFO_PROGRESSIVE_BATCH_SIZE]
 * @param {number} [params.previousMountedCount=0]
 * @param {number} [params.targetIndex=-1] - Zero-based index of a navigated entry, or -1.
 * @param {boolean} [params.preservePreviousCount=false]
 * @returns {number}
 */
export function computeInitialMountCount({
    total,
    batchSize = WORLD_INFO_PROGRESSIVE_BATCH_SIZE,
    previousMountedCount = 0,
    targetIndex = -1,
    preservePreviousCount = false,
}) {
    if (!Number.isFinite(total) || total <= 0) {
        return 0;
    }

    const normalizedBatch = Math.max(1, Math.floor(batchSize));
    let count = normalizedBatch;

    if (preservePreviousCount && Number.isFinite(previousMountedCount) && previousMountedCount > count) {
        count = Math.floor(previousMountedCount);
    }

    if (Number.isFinite(targetIndex) && targetIndex >= 0) {
        const trailingBuffer = Math.ceil(normalizedBatch / 2);
        const minForTarget = Math.floor(targetIndex) + trailingBuffer;
        if (minForTarget > count) {
            count = minForTarget;
        }
    }

    return Math.min(total, count);
}

/**
 * Computes the next `[start, end)` slice to append during progressive mounting.
 *
 * @param {object} params
 * @param {number} params.mountedCount
 * @param {number} params.total
 * @param {number} [params.batchSize=WORLD_INFO_PROGRESSIVE_BATCH_SIZE]
 * @returns {{ start: number, end: number } | null}
 */
export function computeNextBatchRange({
    mountedCount,
    total,
    batchSize = WORLD_INFO_PROGRESSIVE_BATCH_SIZE,
}) {
    if (!Number.isFinite(total) || total <= 0) {
        return null;
    }

    const start = Math.max(0, Math.floor(mountedCount || 0));
    if (start >= total) {
        return null;
    }

    const step = Math.max(1, Math.floor(batchSize));
    return {
        start,
        end: Math.min(total, start + step),
    };
}

/**
 * Computes which mounted entry index should act as the IntersectionObserver
 * prefetch anchor, or -1 when the entire page is already mounted.
 *
 * @param {object} params
 * @param {number} params.mountedCount
 * @param {number} params.total
 * @param {number} [params.prefetchOffset=WORLD_INFO_PROGRESSIVE_PREFETCH_OFFSET]
 * @returns {number}
 */
export function getProgressiveObserverAnchorIndex({
    mountedCount,
    total,
    prefetchOffset = WORLD_INFO_PROGRESSIVE_PREFETCH_OFFSET,
}) {
    if (!Number.isFinite(mountedCount) || mountedCount <= 0 || !Number.isFinite(total) || mountedCount >= total) {
        return -1;
    }

    const offset = Math.max(1, Math.floor(prefetchOffset));
    return Math.max(0, Math.floor(mountedCount) - offset);
}

/**
 * Pointer-movement deadzone separating a stationary click/tap jitter on a
 * World Info drag handle from an intentional reorder drag gesture.
 */
export const WORLD_INFO_DRAG_ACTIVATION_DISTANCE_PX = 4;

/**
 * Returns whether the pointer has moved far enough from its press point to
 * activate custom-order dragging.
 *
 * @param {number} startX
 * @param {number} startY
 * @param {number} currentX
 * @param {number} currentY
 * @param {number} [thresholdPx=WORLD_INFO_DRAG_ACTIVATION_DISTANCE_PX]
 * @returns {boolean}
 */
export function hasCrossedDragActivationDistance(
    startX,
    startY,
    currentX,
    currentY,
    thresholdPx = WORLD_INFO_DRAG_ACTIVATION_DISTANCE_PX,
) {
    return Math.hypot(currentX - startX, currentY - startY) >= thresholdPx;
}

/**
 * Resolves the target drop slot for a vertical indicator drag over a monotonic
 * list of entry bounds using binary search (`O(log N)` layout reads).
 *
 * Returns `{ changed: false }` whenever the pointer remains within the dragged
 * entry's no-op slot (between the previous entry's midpoint and the next
 * entry's midpoint), so clicking or returning to the original slot never jumps
 * an entry to the top or bottom of the list.
 *
 * @param {object} params
 * @param {number} params.entryCount - Total mounted `.world_entry` rows in DOM order.
 * @param {number} params.draggedIndex - Zero-based index of the dragged row.
 * @param {number} params.pointerY - Current pointer `clientY`.
 * @param {(index: number) => { top: number, bottom: number }} params.getEntryBounds - Lazily measures row `index`.
 * @returns {{ changed: boolean, refIndex: number, insertBefore: boolean, indicatorY: number | null }}
 */
export function resolveWorldInfoIndicatorDropTarget({
    entryCount,
    draggedIndex,
    pointerY,
    getEntryBounds,
}) {
    if (
        !Number.isInteger(entryCount)
        || entryCount <= 1
        || !Number.isInteger(draggedIndex)
        || draggedIndex < 0
        || draggedIndex >= entryCount
        || !Number.isFinite(pointerY)
        || typeof getEntryBounds !== 'function'
    ) {
        return { changed: false, refIndex: -1, insertBefore: true, indicatorY: null };
    }

    const boundsCache = new Map();
    const readBounds = (index) => {
        let cached = boundsCache.get(index);
        if (!cached) {
            cached = getEntryBounds(index);
            boundsCache.set(index, cached);
        }
        return cached;
    };

    // Lower bound: first index whose vertical midpoint is strictly below pointerY.
    let lo = 0;
    let hi = entryCount;
    while (lo < hi) {
        const midIdx = (lo + hi) >>> 1;
        const bounds = readBounds(midIdx);
        const midY = (bounds.top + bounds.bottom) / 2;
        if (pointerY < midY) {
            hi = midIdx;
        } else {
            lo = midIdx + 1;
        }
    }

    const pos = lo;
    if (pos === draggedIndex || pos === draggedIndex + 1) {
        return { changed: false, refIndex: -1, insertBefore: true, indicatorY: null };
    }

    if (pos < draggedIndex) {
        const refBounds = readBounds(pos);
        return {
            changed: true,
            refIndex: pos,
            insertBefore: true,
            indicatorY: refBounds.top,
        };
    }

    const refIndex = pos - 1;
    const refBounds = readBounds(refIndex);
    return {
        changed: true,
        refIndex,
        insertBefore: false,
        indicatorY: refBounds.bottom,
    };
}

/**
 * Combines the DOM-reordered mounted prefix with the unmounted remainder of
 * the current page so custom-order drag-and-drop never drops or collides with
 * unmounted entries.
 *
 * @param {string[]} mountedUids
 * @param {string[]} fullPageUids
 * @returns {string[]}
 */
export function computeReorderedPageUids(mountedUids, fullPageUids) {
    const result = [];
    const seen = new Set();

    for (const rawUid of mountedUids) {
        const uid = String(rawUid ?? '').trim();
        if (!uid || seen.has(uid)) {
            continue;
        }
        seen.add(uid);
        result.push(uid);
    }

    for (const rawUid of fullPageUids) {
        const uid = String(rawUid ?? '').trim();
        if (!uid || seen.has(uid)) {
            continue;
        }
        seen.add(uid);
        result.push(uid);
    }

    return result;
}

/**
 * Resizes auto-height textareas without N-times layout thrashing.
 * When the browser supports CSS `field-sizing: content`, clears any stale
 * inline `height` and skips all `scrollHeight` reads. Otherwise batches all
 * reset writes, then all `scrollHeight` reads (one layout pass), then all
 * final height writes.
 *
 * @param {Array<{ style: { height: string }, scrollHeight: number }>} elements
 * @param {object} [options]
 * @param {boolean} [options.supportsFieldSizing=false]
 * @param {number} [options.extraPx=3]
 */
export function batchResizeTextareas(elements, { supportsFieldSizing = false, extraPx = 3 } = {}) {
    if (!Array.isArray(elements) || elements.length === 0) {
        return;
    }

    if (supportsFieldSizing) {
        for (const el of elements) {
            if (el?.style && el.style.height) {
                el.style.height = '';
            }
        }
        return;
    }

    for (const el of elements) {
        if (el?.style) {
            el.style.height = '0px';
        }
    }

    const heights = new Array(elements.length);
    for (let i = 0; i < elements.length; i++) {
        heights[i] = elements[i]?.scrollHeight ?? 0;
    }

    for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        if (el?.style) {
            el.style.height = `${heights[i] + extraPx}px`;
        }
    }
}

// ~4 frames at 60Hz (16.67ms/frame): bounds WebViews that throttle or suspend
// requestAnimationFrame without flipping document.hidden.
const ANIMATION_FRAME_FALLBACK_MS = 64;

/**
 * Waits for the next animation frame when the document is visible and invokes
 * `callback` before resolving. Avoids hanging forever in backgrounded mobile
 * WebViews where `requestAnimationFrame` is paused:
 *   - Returns immediately without running `callback` when `doc.hidden` is
 *     already true (callers already performed the synchronous pass).
 *   - Cancels the pending frame and runs `callback` immediately if the page
 *     becomes hidden mid-wait, preventing a stale callback from firing later on
 *     foreground return and overwriting newer scroll positions.
 *   - Bounds suspended rAF queues with a short multi-frame fallback timer.
 *
 * @param {(() => void) | null | undefined} callback
 * @param {object} [options]
 * @param {Document | { hidden?: boolean, addEventListener?: Function, removeEventListener?: Function } | null} [options.doc]
 * @param {typeof requestAnimationFrame | null} [options.scheduleFrame]
 * @param {typeof cancelAnimationFrame | null} [options.cancelFrame]
 * @param {number} [options.fallbackDelayMs]
 * @param {typeof setTimeout | null} [options.scheduleTimeout]
 * @param {typeof clearTimeout | null} [options.clearTimeoutFn]
 * @returns {Promise<boolean>} true when resolved by an animation frame, false when skipped/bypassed
 */
export function runAfterPaintOrWhenHidden(callback, {
    doc = typeof document !== 'undefined' ? document : null,
    scheduleFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null,
    cancelFrame = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null,
    fallbackDelayMs = ANIMATION_FRAME_FALLBACK_MS,
    scheduleTimeout = typeof setTimeout === 'function' ? setTimeout : null,
    clearTimeoutFn = typeof clearTimeout === 'function' ? clearTimeout : null,
} = {}) {
    if (doc?.hidden || typeof scheduleFrame !== 'function') {
        return Promise.resolve(false);
    }

    return new Promise((resolve) => {
        let settled = false;
        let rafId = null;
        let fallbackTimer = null;

        const cleanup = () => {
            if (fallbackTimer !== null && typeof clearTimeoutFn === 'function') {
                clearTimeoutFn(fallbackTimer);
                fallbackTimer = null;
            }
            if (doc && typeof doc.removeEventListener === 'function') {
                doc.removeEventListener('visibilitychange', onVisibilityChange);
            }
        };

        const finish = (fromFrame) => {
            if (settled) {
                return;
            }
            settled = true;
            if (!fromFrame && rafId !== null && typeof cancelFrame === 'function') {
                cancelFrame(rafId);
            }
            rafId = null;
            cleanup();
            try {
                callback?.();
            } finally {
                resolve(fromFrame);
            }
        };

        const onVisibilityChange = () => {
            if (doc?.hidden) {
                finish(false);
            }
        };

        if (doc && typeof doc.addEventListener === 'function') {
            doc.addEventListener('visibilitychange', onVisibilityChange);
        }

        if (typeof scheduleTimeout === 'function' && Number.isFinite(fallbackDelayMs) && fallbackDelayMs > 0) {
            fallbackTimer = scheduleTimeout(() => finish(false), fallbackDelayMs);
            if (typeof fallbackTimer?.unref === 'function') {
                fallbackTimer.unref();
            }
        }

        rafId = scheduleFrame(() => finish(true));
    });
}
