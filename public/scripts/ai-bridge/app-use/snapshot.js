// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic DOM & accessibility snapshot builder for `wb_app_snapshot`.
 *
 * Design invariants:
 * - Assigns stable per-snapshot element refs (`s<N>:e<M>`).
 * - Prioritizes open dialogs/modals ahead of background page content.
 * - Traverses into same-origin iframes when targeted via `root: <iframeRef>`.
 * - Zero heuristic text redaction: masks ONLY `<input type="password">` values
 *   at the DOM type boundary.
 */

// downstream-limit(protocol): paginate DOM snapshots at 120 nodes per page to keep single-turn tool payloads within LLM context budgets while preserving full-tree reachability via cursor
const DEFAULT_PAGE_SIZE = 120;

const INTERACTIVE_TAGS = new Set([
    'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'DETAILS', 'OPTION', 'IFRAME', 'DIALOG',
]);

const STRUCTURAL_ROLE_TAGS = new Set([
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'LABEL', 'NAV', 'MAIN', 'FORM', 'TABLE', 'UL', 'OL', 'LI',
]);

let snapshotCounter = 0;
/** @type {Map<string, WeakRef<Element> | Element>} */
const refRegistry = new Map();
/** @type {Map<string, { snapshotId: number, nodes: object[], createdAt: number }>} */
const cursorCache = new Map();

function storeElementRef(ref, element) {
    if (typeof globalThis.WeakRef === 'function') {
        refRegistry.set(ref, new globalThis.WeakRef(element));
    } else {
        refRegistry.set(ref, element);
    }
}

/**
 * Resolves a previously issued `s<N>:e<M>` ref to its live DOM element, or
 * `null` if invalidated or detached.
 *
 * @param {string} ref
 * @returns {Element | null}
 */
export function getElementByRef(ref) {
    const key = String(ref || '').trim();
    if (!key || !refRegistry.has(key)) return null;
    const entry = refRegistry.get(key);
    const el = typeof globalThis.WeakRef === 'function' && entry instanceof globalThis.WeakRef ? entry.deref() : entry;
    if (!el || !el.isConnected) {
        refRegistry.delete(key);
        return null;
    }
    return el;
}

/**
 * Returns all currently active `[ref, Element]` pairs from the latest snapshot.
 * Used by `capture.js` when drawing `marks: true` ref overlays.
 *
 * @returns {Array<{ ref: string, element: Element }>}
 */
export function getActiveSnapshotRefs() {
    const out = [];
    for (const ref of refRegistry.keys()) {
        const el = getElementByRef(ref);
        if (el) {
            out.push({ ref, element: el });
        }
    }
    return out;
}

/**
 * Clears all stored snapshot refs and pagination cursors (e.g. after
 * `app_evaluate` runs arbitrary page code).
 */
export function invalidateSnapshotRefs() {
    refRegistry.clear();
    cursorCache.clear();
}

export function isElementHiddenByStyle(el) {
    if (!el || el.nodeType !== 1) return true;
    let cur = el;
    while (cur && cur.nodeType === 1) {
        if (cur.hidden) return true;
        if (cur.getAttribute?.('aria-hidden') === 'true') return true;
        if (cur.tagName === 'DIALOG' && !cur.open && cur.getAttribute('open') === null) {
            return true;
        }
        const view = cur.ownerDocument?.defaultView;
        if (view && typeof view.getComputedStyle === 'function') {
            const style = view.getComputedStyle(cur);
            if (style.display === 'none' || style.visibility === 'hidden' || (style.opacity !== '' && Number(style.opacity) === 0)) {
                return true;
            }
        }
        cur = cur.parentElement;
    }
    return false;
}

export function getElementRect(el) {
    if (typeof el.getBoundingClientRect !== 'function') {
        return { x: 0, y: 0, width: 0, height: 0 };
    }
    const r = el.getBoundingClientRect();
    return {
        x: Math.round(r.left ?? r.x ?? 0),
        y: Math.round(r.top ?? r.y ?? 0),
        width: Math.round(r.width ?? 0),
        height: Math.round(r.height ?? 0),
    };
}

export function isElementVisible(el) {
    if (isElementHiddenByStyle(el)) return false;
    const tag = el.tagName;
    if (tag === 'BODY' || tag === 'HTML' || tag === 'DIALOG') {
        return true;
    }
    const rect = getElementRect(el);
    return rect.width > 0 && rect.height > 0;
}

export function checkHitTestOccluded(el, rect = getElementRect(el)) {
    const doc = el.ownerDocument;
    if (!doc || typeof doc.elementFromPoint !== 'function') return false;
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    try {
        const topEl = doc.elementFromPoint(cx, cy);
        if (!topEl) return false;
        return topEl !== el && !el.contains(topEl) && !topEl.contains(el);
    } catch {
        return false;
    }
}

function computeRole(el) {
    const explicit = el.getAttribute?.('role');
    if (explicit) return explicit.trim();
    const tag = el.tagName;
    switch (tag) {
        case 'BUTTON': return 'button';
        case 'A': return el.hasAttribute('href') ? 'link' : 'generic';
        case 'INPUT': {
            const type = String(el.getAttribute('type') || 'text').toLowerCase();
            if (type === 'checkbox') return 'checkbox';
            if (type === 'radio') return 'radio';
            if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
            if (type === 'range') return 'slider';
            return 'textbox';
        }
        case 'TEXTAREA': return 'textbox';
        case 'SELECT': return 'combobox';
        case 'DIALOG': return 'dialog';
        case 'IFRAME': return 'iframe';
        case 'H1':
        case 'H2':
        case 'H3':
        case 'H4':
        case 'H5':
        case 'H6':
            return 'heading';
        case 'NAV': return 'navigation';
        case 'MAIN': return 'main';
        case 'FORM': return 'form';
        case 'P': return 'paragraph';
        case 'LABEL': return 'label';
        default:
            return tag.toLowerCase();
    }
}

function computeDirectText(el) {
    let text = '';
    for (const child of el.childNodes || []) {
        if (child.nodeType === 3) {
            text += child.nodeValue || '';
        }
    }
    return text.replace(/\s+/g, ' ').trim();
}

function computeAccessibleName(el) {
    const ariaLabel = el.getAttribute?.('aria-label');
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();

    const labelledBy = el.getAttribute?.('aria-labelledby');
    if (labelledBy && el.ownerDocument) {
        const parts = labelledBy.trim().split(/\s+/)
            .map((id) => el.ownerDocument.getElementById(id)?.textContent?.trim() || '')
            .filter(Boolean);
        if (parts.length) return parts.join(' ');
    }

    if (el.id && el.ownerDocument) {
        try {
            const label = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
            if (label?.textContent?.trim()) return label.textContent.trim();
        } catch { /* ignore invalid selector */ }
    }

    const title = el.getAttribute?.('title');
    if (title && title.trim()) return title.trim();

    const placeholder = el.getAttribute?.('placeholder');
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
        return placeholder ? placeholder.trim() : '';
    }
    if (tag === 'SELECT') {
        return el.selectedOptions?.[0]?.textContent?.trim() || '';
    }
    if (tag === 'IFRAME') {
        return el.getAttribute('name') || el.getAttribute('src') || 'iframe';
    }

    const own = computeDirectText(el);
    if (own) return own;
    if (INTERACTIVE_TAGS.has(tag) || tag.startsWith('H')) {
        return String(el.textContent || '').replace(/\s+/g, ' ').trim();
    }
    return '';
}

function isInterestingElement(el) {
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'META' || tag === 'LINK') {
        return false;
    }
    if (INTERACTIVE_TAGS.has(tag)) return true;
    if (el.hasAttribute?.('role') || el.hasAttribute?.('aria-label') || el.hasAttribute?.('contenteditable')) {
        return true;
    }
    if (el.tabIndex >= 0 && el.hasAttribute?.('tabindex')) return true;
    if (STRUCTURAL_ROLE_TAGS.has(tag)) {
        return Boolean(computeAccessibleName(el));
    }
    return Boolean(computeDirectText(el));
}

function isOpenDialog(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isElementHiddenByStyle(el)) return false;
    if (el.tagName === 'DIALOG') {
        return Boolean(el.open || el.hasAttribute('open'));
    }
    const role = el.getAttribute?.('role');
    if (role === 'dialog' || role === 'alertdialog') {
        return isElementVisible(el);
    }
    return false;
}

export function describeElement(el, ref, depth) {
    const rect = getElementRect(el);
    const role = computeRole(el);
    const name = computeAccessibleName(el);
    const tag = el.tagName;

    const node = {
        ref,
        tag: tag.toLowerCase(),
        role,
        depth,
        ...(el.id ? { id: el.id } : {}),
        ...(name ? { name } : {}),
        rect,
    };

    if (tag === 'INPUT') {
        const inputType = String(el.getAttribute('type') || 'text').toLowerCase();
        node.inputType = inputType;
        if (inputType === 'password') {
            node.value = el.value ? '••••••••' : '';
            node.masked = true;
        } else if (inputType === 'checkbox' || inputType === 'radio') {
            node.checked = Boolean(el.checked);
        } else {
            node.value = String(el.value ?? '');
        }
    } else if (tag === 'TEXTAREA') {
        node.value = String(el.value ?? '');
    } else if (tag === 'SELECT') {
        node.value = String(el.value ?? '');
        node.options = Array.from(el.options || []).map((opt) => ({
            value: String(opt.value ?? ''),
            label: String(opt.textContent ?? '').trim(),
            selected: Boolean(opt.selected),
        }));
    } else if (tag === 'IFRAME') {
        let sameOrigin = false;
        try {
            sameOrigin = Boolean(el.contentDocument && el.contentDocument.body);
        } catch {
            sameOrigin = false;
        }
        node.sameOrigin = sameOrigin;
        if (el.getAttribute('src')) {
            node.src = el.getAttribute('src');
        }
    }

    const states = [];
    if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') states.push('disabled');
    if (el.readOnly) states.push('readonly');
    if (el.getAttribute?.('aria-expanded') === 'true') states.push('expanded');
    if (el.getAttribute?.('aria-selected') === 'true') states.push('selected');
    if (el.closest?.('[data-luker-ai-ignore-interact="true"]')) states.push('interact-ignored');
    if (checkHitTestOccluded(el, rect)) states.push('occluded');
    if (states.length > 0) {
        node.states = states;
    }

    return node;
}

function resolveRootElement({ root = null, selector = null, doc = document } = {}) {
    let baseEl = doc.body || doc.documentElement;
    if (root) {
        const target = typeof root === 'string'
            ? (getElementByRef(root) || doc.querySelector(root))
            : root;
        if (!target) {
            return { error: `Snapshot root "${String(root)}" was not found or has expired.` };
        }
        if (target.tagName === 'IFRAME') {
            try {
                const frameDoc = target.contentDocument;
                if (!frameDoc || !frameDoc.body) {
                    return { error: `Iframe "${String(root)}" is not accessible (cross-origin or empty).` };
                }
                baseEl = frameDoc.body;
            } catch {
                return { error: `Iframe "${String(root)}" is cross-origin and cannot be inspected.` };
            }
        } else {
            baseEl = target;
        }
    }

    if (selector) {
        const scopeDoc = baseEl.ownerDocument || doc;
        const found = baseEl.querySelector?.(selector) || scopeDoc.querySelector?.(selector);
        if (!found) {
            return { error: `Selector "${selector}" matched no element.` };
        }
        baseEl = found;
    }

    return { element: baseEl };
}

/**
 * Captures a semantic accessibility/DOM tree snapshot of the current page
 * (or a targeted container / same-origin iframe), returning stable `s<N>:e<M>`
 * refs and optional cursor pagination.
 *
 * @param {{
 *   root?: string | Element | null,
 *   selector?: string | null,
 *   depth?: number,
 *   cursor?: string | null,
 *   pageSize?: number,
 * }} [params]
 */
export function takeAppSnapshot({
    root = null,
    selector = null,
    depth = null,
    cursor = null,
    pageSize = DEFAULT_PAGE_SIZE,
} = {}) {
    if (typeof document === 'undefined') {
        return { ok: false, code: 'no_dom', error: 'DOM is unavailable in this environment.' };
    }

    const effectivePageSize = Number.isFinite(Number(pageSize)) && Number(pageSize) > 0
        ? Math.floor(Number(pageSize))
        : DEFAULT_PAGE_SIZE;

    if (cursor) {
        const match = String(cursor).match(/^(s\d+):(\d+)$/);
        if (!match) {
            return { ok: false, code: 'invalid_cursor', error: `Invalid snapshot cursor "${cursor}".` };
        }
        const [, cacheKey, offsetStr] = match;
        const cached = cursorCache.get(cacheKey);
        if (!cached) {
            return { ok: false, code: 'expired_cursor', error: `Snapshot cursor "${cursor}" has expired; take a fresh snapshot.` };
        }
        const offset = Number(offsetStr);
        const slice = cached.nodes.slice(offset, offset + effectivePageSize);
        const nextOffset = offset + slice.length;
        const nextCursor = nextOffset < cached.nodes.length ? `${cacheKey}:${nextOffset}` : null;
        return {
            ok: true,
            snapshotId: cached.snapshotId,
            totalNodes: cached.nodes.length,
            offset,
            nodes: slice,
            nextCursor,
        };
    }

    const resolved = resolveRootElement({ root, selector, doc: document });
    if (resolved.error) {
        return { ok: false, code: 'root_not_found', error: resolved.error };
    }
    const rootEl = resolved.element;
    const maxDepth = depth === null || depth === undefined
        ? Infinity
        : (Number.isFinite(Number(depth)) && Number(depth) >= 0 ? Math.floor(Number(depth)) : Infinity);

    snapshotCounter += 1;
    const snapshotId = snapshotCounter;
    const prefix = `s${snapshotId}`;
    let elementSeq = 0;

    const visited = new Set();
    const collected = [];

    const walk = (el, curDepth) => {
        if (!el || el.nodeType !== 1 || visited.has(el)) return;
        if (!isElementVisible(el)) return;
        visited.add(el);

        if (el !== rootEl || isOpenDialog(el) || INTERACTIVE_TAGS.has(el.tagName)) {
            if (isInterestingElement(el)) {
                elementSeq += 1;
                const ref = `${prefix}:e${elementSeq}`;
                storeElementRef(ref, el);
                collected.push(describeElement(el, ref, curDepth));
            }
        }

        if (curDepth >= maxDepth || el.tagName === 'IFRAME') {
            return;
        }
        for (const child of el.children || []) {
            walk(child, curDepth + 1);
        }
    };

    // Prioritize open dialogs / modals before traversing background content
    const dialogCandidates = Array.from(rootEl.querySelectorAll?.('dialog[open], [role="dialog"], [role="alertdialog"]') || [])
        .filter((el) => isOpenDialog(el));
    for (const dlg of dialogCandidates) {
        walk(dlg, 0);
    }
    walk(rootEl, 0);

    cursorCache.set(prefix, { snapshotId, nodes: collected, createdAt: Date.now() });

    const slice = collected.slice(0, effectivePageSize);
    const nextCursor = slice.length < collected.length ? `${prefix}:${slice.length}` : null;

    return {
        ok: true,
        snapshotId,
        totalNodes: collected.length,
        offset: 0,
        nodes: slice,
        nextCursor,
    };
}
