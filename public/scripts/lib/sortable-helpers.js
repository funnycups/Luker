// SPDX-License-Identifier: AGPL-3.0-or-later

const SORTABLE_HANDLE_BATCH_PATCHED = Symbol('lukerSortableHandleBatchPatched');
const COMPACT_SORTABLE_HELPER_Z_INDEX = 2147483647;

/**
 * Patches jQuery UI Sortable's `_setHandleClassName` once so handle class
 * tracking adds all handles in a single batch instead of invoking
 * `this._addClass` per item (which calls `jQuery.uniqueSort` /
 * `compareDocumentPosition` O(n^2 log n) times and runs twice inside `_create`).
 *
 * @param {any} [jQueryFn] - Optional jQuery constructor (defaults to global jQuery/$).
 * @returns {boolean} True when the batching patch is active on `ui.sortable.prototype`.
 */
export function ensureSortableHandleClassBatching(jQueryFn = null) {
    const $fn = jQueryFn ?? globalThis.jQuery ?? (typeof globalThis.$ === 'function' ? globalThis.$ : null);
    const sortableProto = $fn?.ui?.sortable?.prototype;
    if (!sortableProto) {
        return false;
    }
    if (sortableProto[SORTABLE_HANDLE_BATCH_PATCHED]) {
        return true;
    }

    sortableProto[SORTABLE_HANDLE_BATCH_PATCHED] = true;
    sortableProto._setHandleClassName = function batchedSetHandleClassName() {
        const handles = [];
        const seen = new Set();
        for (let i = 0; i < this.items.length; i += 1) {
            const entry = this.items[i];
            const handleSelector = entry.instance?.options?.handle;
            const matched = handleSelector ? entry.item.find(handleSelector) : entry.item;
            for (let j = 0; j < matched.length; j += 1) {
                const node = matched[j];
                if (node && !seen.has(node)) {
                    seen.add(node);
                    handles.push(node);
                }
            }
        }
        const existing = this.element.find('.ui-sortable-handle');
        if (existing.length === handles.length) {
            let identical = true;
            for (let i = 0; i < handles.length; i += 1) {
                if (existing[i] !== handles[i]) {
                    identical = false;
                    break;
                }
            }
            if (identical) {
                return;
            }
        }
        if (existing.length > 0) {
            this._removeClass(existing, 'ui-sortable-handle');
        }
        if (handles.length > 0) {
            this._addClass($fn(handles), 'ui-sortable-handle');
        }
    };

    return true;
}

/**
 * Resolves the safe `appendTo` container for a jQuery UI Sortable drag helper.
 * Lists inside a native modal `<dialog>` live in the browser Top Layer, where
 * elements appended to `document.body` would be painted behind the dialog; keep
 * their helpers inside the enclosing `<dialog>` (which uses `overflow: visible`).
 *
 * @param {Element | null | undefined} listEl
 * @returns {HTMLElement | Element | undefined}
 */
export function resolveSortableAppendTarget(listEl) {
    const dialogEl = listEl?.closest?.('dialog');
    if (dialogEl) {
        return dialogEl;
    }
    return typeof document !== 'undefined' ? document.body : undefined;
}

/**
 * Formats a compact one-line drag preview title for a Logit Bias entry row.
 *
 * @param {string} rawText
 * @param {string | number} rawValue
 * @param {string} [fallbackTitle='Logit Bias']
 * @returns {string}
 */
export function formatLogitBiasDragTitle(rawText, rawValue, fallbackTitle = 'Logit Bias') {
    const text = String(rawText ?? '').trim();
    const value = String(rawValue ?? '').trim();
    if (text && value) {
        return `${text} (${value})`;
    }
    if (text) {
        return text;
    }
    if (value) {
        return `${fallbackTitle} (${value})`;
    }
    return fallbackTitle;
}

/**
 * Builds a lightweight single-row drag helper element for heavy sortable items
 * (forms, `<textarea>`s, or custom-element color pickers) without cloning live
 * controls or duplicating DOM IDs.
 *
 * @param {any} item - jQuery-wrapped or raw HTMLElement being dragged.
 * @param {object} options
 * @param {string} options.className - Helper CSS class name.
 * @param {string} options.title - Preview label text.
 * @param {string} [options.fallbackTitle='Item'] - Fallback label when `title` is empty.
 * @param {string} [options.badgeBackground=''] - Optional tag pill background color.
 * @param {string} [options.badgeColor=''] - Optional tag pill text color.
 * @returns {any} jQuery-wrapped helper element.
 */
export function buildCompactSortableDragHelper(item, {
    className,
    title,
    fallbackTitle = 'Item',
    badgeBackground = '',
    badgeColor = '',
}) {
    const itemEl = item?.get?.(0) || item?.[0] || item;
    const width = Math.round(item?.outerWidth?.() || itemEl?.getBoundingClientRect?.().width || 0);
    const displayText = String(title ?? '').trim() || fallbackTitle;

    const helper = document.createElement('div');
    helper.className = className;
    helper.style.boxSizing = 'border-box';
    helper.style.width = width > 0 ? `${width}px` : '';
    helper.style.padding = '8px 12px';
    helper.style.border = '1px solid var(--SmartThemeBorderColor)';
    helper.style.borderRadius = '10px';
    helper.style.background = 'var(--SmartThemeBlurTintColor)';
    helper.style.color = 'var(--SmartThemeBodyColor)';
    helper.style.boxShadow = '0 12px 28px rgba(0, 0, 0, 0.18)';
    helper.style.opacity = '0.96';
    helper.style.pointerEvents = 'none';
    helper.style.overflow = 'hidden';
    helper.style.textOverflow = 'ellipsis';
    helper.style.whiteSpace = 'nowrap';
    helper.style.zIndex = String(COMPACT_SORTABLE_HELPER_Z_INDEX);

    if (badgeBackground || badgeColor) {
        const badge = document.createElement('span');
        badge.className = 'tag';
        badge.textContent = displayText;
        if (badgeBackground) {
            badge.style.backgroundColor = badgeBackground;
        }
        if (badgeColor) {
            badge.style.color = badgeColor;
        }
        helper.appendChild(badge);
    } else {
        helper.textContent = displayText;
    }

    const $fn = globalThis.jQuery ?? globalThis.$;
    return $fn(helper);
}

/**
 * Applies the thin drop-line style to a jQuery UI Sortable placeholder so
 * dragging across tall items does not reflow the full list by row height.
 *
 * @param {{ placeholder?: any }} ui
 */
export function styleCompactSortablePlaceholder(ui) {
    const placeholder = ui?.placeholder;
    if (!placeholder?.length) {
        return;
    }

    placeholder.css({
        height: '4px',
        'min-height': '4px',
        visibility: 'visible',
        border: '0',
        'border-radius': '999px',
        background: 'var(--SmartThemeQuoteColor)',
        opacity: '0.7',
        margin: '8px 0',
    });
}
