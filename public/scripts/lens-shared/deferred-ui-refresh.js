// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure-DOM visibility toggling and deferred UI refresh helpers.
 *
 * Avoids jQuery `.toggle()` / `.show()` / `.hide()` and computed-style/layout
 * queries so background settings/preset broadcasts never trigger forced
 * synchronous reflows on collapsed drawers or hidden tabs.
 */

const INLINE_VISIBLE_DISPLAYS = new Set(['block', 'flex', 'grid', 'inline', 'inline-block', 'inline-flex', 'inline-grid', 'table', 'contents']);

/**
 * Normalizes a DOM Element, NodeList, Array, or jQuery collection into elements.
 * @param {Element | ArrayLike<Element> | null | undefined} target
 * @returns {Element[]}
 */
function normalizeElements(target) {
    if (!target) return [];
    if (target.nodeType === 1) {
        const single = /** @type {Element} */ (target);
        return [single];
    }
    if (typeof target.length === 'number') {
        const out = [];
        for (let i = 0; i < target.length; i++) {
            const item = target[i];
            if (item && item.nodeType === 1) out.push(item);
        }
        return out;
    }
    return [];
}

/**
 * Toggles element visibility using pure DOM class/attribute mutations without
 * reading computed styles or layout metrics.
 *
 * Uses the global `.displayNone` utility class (`display: none !important`) so
 * elements styled with `display: flex` or `display: grid` hide cleanly and
 * restore their stylesheet display value on show.
 *
 * @param {Element | ArrayLike<Element> | null | undefined} target
 * @param {boolean} visible
 * @param {{ syncHidden?: boolean }} [options]
 */
export function setElementVisible(target, visible, { syncHidden = false } = {}) {
    const show = Boolean(visible);
    for (const el of normalizeElements(target)) {
        const htmlEl = /** @type {HTMLElement} */ (el);
        htmlEl.classList?.toggle('displayNone', !show);
        if (show && htmlEl.style?.display === 'none') {
            htmlEl.style.display = '';
        }
        if (syncHidden) {
            htmlEl.hidden = !show;
        }
    }
}

/**
 * Returns the header chevron icon for an `.inline-drawer-content` node, if any.
 * @param {Element} contentEl
 * @returns {Element | null}
 */
function getInlineDrawerIcon(contentEl) {
    const drawer = contentEl.parentElement;
    if (!drawer) return null;
    return drawer.querySelector(':scope > .inline-drawer-header .inline-drawer-icon');
}

/**
 * Checks whether an element is disconnected or inside a hidden drawer,
 * collapsed `.inline-drawer`, hidden tab panel, or `[hidden]`/`.displayNone`
 * container using only DOM properties and classes (zero style/layout reads).
 *
 * @param {Element | null | undefined} el
 * @returns {boolean}
 */
export function isElementInHiddenContainer(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return true;
    for (let node = /** @type {Element | null} */ (el); node && node.nodeType === 1; node = node.parentElement) {
        const htmlNode = /** @type {HTMLElement} */ (node);
        if (htmlNode.hidden) return true;
        if (
            htmlNode.classList?.contains('closedDrawer')
            || htmlNode.classList?.contains('displayNone')
            || htmlNode.classList?.contains('hidden')
        ) {
            return true;
        }
        const inlineDisplay = htmlNode.style?.display || '';
        if (inlineDisplay === 'none') {
            return true;
        }
        if (htmlNode.classList?.contains('inline-drawer-content') && !INLINE_VISIBLE_DISPLAYS.has(inlineDisplay)) {
            const icon = getInlineDrawerIcon(htmlNode);
            if (icon?.classList?.contains('down')) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Collects the specific ancestor/drawer nodes whose attribute changes can reveal `el`.
 * @param {Element} el
 * @returns {Element[]}
 */
function collectRevealWatchTargets(el) {
    /** @type {Set<Element>} */
    const targets = new Set();
    for (let node = /** @type {Element | null} */ (el); node && node.nodeType === 1; node = node.parentElement) {
        const htmlNode = /** @type {HTMLElement} */ (node);
        if (
            htmlNode.hidden
            || htmlNode.classList?.contains('drawer-content')
            || htmlNode.classList?.contains('closedDrawer')
            || htmlNode.classList?.contains('displayNone')
            || htmlNode.classList?.contains('hidden')
            || htmlNode.style?.display === 'none'
        ) {
            targets.add(htmlNode);
        }
        if (htmlNode.classList?.contains('inline-drawer-content')) {
            targets.add(htmlNode);
            const icon = getInlineDrawerIcon(htmlNode);
            if (icon) targets.add(icon);
        }
    }
    return [...targets];
}

/**
 * Creates a visibility-aware refresh controller.
 *
 * While the target element is inside a hidden drawer/panel/tab, `schedule()`
 * marks the controller dirty and lazily observes only the hiding ancestor
 * nodes; the DOM refresh is skipped until the container becomes visible.
 *
 * @param {{
 *   getTarget: () => Element | null | undefined,
 *   onRefresh: () => void,
 *   coalesce?: 'sync' | 'microtask',
 * }} options
 */
export function createVisibilityRefreshController({ getTarget, onRefresh, coalesce = 'sync' }) {
    let destroyed = false;
    let dirty = false;
    let microtaskScheduled = false;
    let refreshing = false;
    /** @type {MutationObserver | null} */
    let observer = null;

    function disconnectObserver() {
        if (observer) {
            observer.disconnect();
            observer = null;
        }
    }

    function runRefresh() {
        if (destroyed || refreshing) return;
        dirty = false;
        microtaskScheduled = false;
        disconnectObserver();
        refreshing = true;
        try {
            onRefresh();
        } finally {
            refreshing = false;
        }
    }

    function attachRevealObserver(target) {
        if (destroyed || !target || typeof MutationObserver !== 'function') return;
        const watchTargets = collectRevealWatchTargets(target);
        if (watchTargets.length === 0) return;

        disconnectObserver();
        observer = new MutationObserver(() => {
            if (destroyed || !dirty) {
                disconnectObserver();
                return;
            }
            const liveTarget = getTarget();
            if (!liveTarget || !liveTarget.isConnected) {
                disconnectObserver();
                return;
            }
            if (!isElementInHiddenContainer(liveTarget)) {
                runRefresh();
            }
        });
        for (const node of watchTargets) {
            observer.observe(node, {
                attributes: true,
                attributeFilter: ['class', 'hidden', 'style'],
            });
        }
    }

    function markDirty(target) {
        const wasDirty = dirty;
        dirty = true;
        if (!wasDirty || !observer) {
            attachRevealObserver(target);
        }
    }

    function schedule() {
        if (destroyed) return false;
        const target = getTarget();
        if (!target || !target.isConnected) {
            return false;
        }
        if (isElementInHiddenContainer(target)) {
            markDirty(target);
            return false;
        }
        if (coalesce === 'microtask') {
            if (microtaskScheduled) return true;
            microtaskScheduled = true;
            queueMicrotask(() => {
                if (!microtaskScheduled) return;
                microtaskScheduled = false;
                if (destroyed) return;
                const liveTarget = getTarget();
                if (!liveTarget || !liveTarget.isConnected) return;
                if (isElementInHiddenContainer(liveTarget)) {
                    markDirty(liveTarget);
                    return;
                }
                runRefresh();
            });
            return true;
        }
        runRefresh();
        return true;
    }

    function flush() {
        if (destroyed) return;
        runRefresh();
    }

    function flushIfDirty() {
        if (destroyed || !dirty) return;
        const target = getTarget();
        if (!target || !target.isConnected || isElementInHiddenContainer(target)) return;
        runRefresh();
    }

    function isDirty() {
        return dirty;
    }

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        dirty = false;
        microtaskScheduled = false;
        disconnectObserver();
    }

    return {
        schedule,
        flush,
        flushIfDirty,
        isDirty,
        destroy,
    };
}
