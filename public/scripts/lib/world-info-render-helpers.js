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

/** @type {WeakMap<object[], { length: number, byUid: Map<any, { entry: any, index: number }> }>} */
const originalDataEntryIndexCache = new WeakMap();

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
 * Rebuilds the UID lookup map for `data.originalData.entries`.
 *
 * @param {any[]} entries
 */
function buildOriginalDataEntryIndex(entries) {
    const byUid = new Map();
    for (let i = 0; i < entries.length; i++) {
        const item = entries[i];
        if (item && typeof item === 'object' && !byUid.has(item.uid)) {
            byUid.set(item.uid, { entry: item, index: i });
        }
    }
    const indexRecord = { length: entries.length, byUid };
    originalDataEntryIndexCache.set(entries, indexRecord);
    return indexRecord;
}

/**
 * O(1) amortized lookup for an entry in `data.originalData.entries` by strict
 * UID equality, with automatic re-indexing if the array is mutated in place.
 *
 * @param {object} data - World Info document.
 * @param {any} uid - Entry UID.
 * @returns {object | null}
 */
export function findOriginalDataEntryByUid(data, uid) {
    const entries = data?.originalData?.entries;
    if (!Array.isArray(entries) || entries.length === 0) {
        return null;
    }

    let indexRecord = originalDataEntryIndexCache.get(entries);
    if (!indexRecord || indexRecord.length !== entries.length) {
        indexRecord = buildOriginalDataEntryIndex(entries);
    }

    const hit = indexRecord.byUid.get(uid);
    if (hit) {
        if (entries[hit.index] === hit.entry && hit.entry?.uid === uid) {
            return hit.entry;
        }
        // Entry shifted or was replaced in place at the same array length.
        indexRecord = buildOriginalDataEntryIndex(entries);
        return indexRecord.byUid.get(uid)?.entry ?? null;
    }

    // Handle same-length in-place replacement of a previously unseen UID.
    for (let i = 0; i < entries.length; i++) {
        if (entries[i]?.uid === uid) {
            indexRecord = buildOriginalDataEntryIndex(entries);
            return indexRecord.byUid.get(uid)?.entry ?? null;
        }
    }

    return null;
}

/**
 * Drops the cached `originalData.entries` UID index for a World Info document.
 *
 * @param {object} data
 */
export function invalidateOriginalDataEntryIndex(data) {
    const entries = data?.originalData?.entries;
    if (Array.isArray(entries)) {
        originalDataEntryIndexCache.delete(entries);
    }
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
