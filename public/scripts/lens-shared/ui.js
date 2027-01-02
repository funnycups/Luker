// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared UI primitives for the lens and workbench surfaces. All DOM nodes are
// built with h() using textContent / createTextNode — never innerHTML.

import { resolvePublicAssetUrl } from '../lib/asset-url.js';
import { cleanupPopupChildOverlays, getTopmostNativePopupDialog, hasOpenPopupChildOverlay } from '../lib/popup-dialog.js';
import { shouldBlockEscapeClose } from '../lib/code-editor-core.js';
import { getTopmostOpenDialog, h } from './util.js';
import { fitToViewport } from './viewport.js';
import { createLukerSelect } from './select.js';

const OVERLAY_DISMISS_SYMBOL = Symbol.for('luker.overlay.dismiss');

const SVG_NS = 'http://www.w3.org/2000/svg';
const circle = (cx, cy, r) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

const SHARED_ICON_PATHS = {
    check: 'M5 12.5l4.5 4.5L19 7.5',
    x: 'M6 6l12 12M18 6L6 18',
    info: `${circle(12, 12, 9)}M12 11v5M12 7.5v.01`,
    alert: `${circle(12, 12, 9)}M12 7.5v5.5M12 16.5v.01`,
    plus: 'M12 5v14M5 12h14',
    copy: 'M9 9h10v11H9zM15 9V4H5v11h4',
    trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
    gear: `M4 7h9M17 7h3M4 17h3M11 17h9${circle(15, 7, 2)}${circle(9, 17, 2)}`,
    undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
    search: `${circle(11, 11, 7)}M20 20l-4-4`,
    refresh: 'M20 11a8 8 0 0 0-14.9-3.5M4 4v4h4M4 13a8 8 0 0 0 14.9 3.5M20 20v-4h-4',
    sun: `${circle(12, 12, 4)}M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4`,
    moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z',
    chevronDown: 'M6 9l6 6 6-6',
    chevronRight: 'M9 6l6 6-6 6',
    download: 'M12 4v11M7 10l5 5 5-5M5 16v3h14v-3',
    arrowUp: 'M12 19V5M6 11l6-6 6 6',
    externalLink: 'M14 4h6v6M10 14L20 4M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6',
    terminal: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM8 10l3 2.5L8 15M13 15h4',
    image: `M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM4 16l4.5-4.5 3.5 3.5 3-3 5 5${circle(9, 9.5, 1.3)}`,
    paperclip: 'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48',
    file: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
    bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0',
    smartphone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM12 18h.01',
};

const i18n = (text) => globalThis.Luker?.getContext?.()?.translate?.(text) ?? String(text ?? '');

export function sharedIcon(name, { size = 16, className = '', label = '' } = {}) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    if (className) svg.setAttribute('class', className);
    if (label) {
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', label);
    } else {
        svg.setAttribute('aria-hidden', 'true');
    }
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', SHARED_ICON_PATHS[name] || SHARED_ICON_PATHS.info);
    svg.appendChild(path);
    return svg;
}

function resolveIcon(nameOrNode, size, renderIcon = sharedIcon) {
    if (!nameOrNode) return null;
    if (nameOrNode instanceof Node) return nameOrNode;
    return renderIcon(nameOrNode, { size });
}

/**
 * Synchronizes an external disabled flag on a button that may also carry an
 * in-flight async click lock (`dataset.lwBusy === 'true'`). Keeps the button
 * disabled while either lock is active.
 *
 * @param {HTMLButtonElement | null | undefined} btn
 * @param {boolean} disabled
 */
export function setButtonExternalDisabled(btn, disabled) {
    if (!btn) return;
    const locked = Boolean(disabled);
    if (locked) {
        btn.dataset.lwExtDisabled = 'true';
        btn.disabled = true;
    } else {
        delete btn.dataset.lwExtDisabled;
        btn.disabled = btn.dataset.lwBusy === 'true';
    }
}

/**
 * Wraps a click handler so returning a Promise automatically disables the
 * button with `aria-busy="true"` until settled, preventing rapid double-clicks
 * from firing concurrent requests. Synchronous handlers run with zero overhead.
 *
 * @param {() => HTMLButtonElement | null} getBtn
 * @param {Function | null | undefined} handler
 * @param {{ autoLock?: boolean }} [options]
 */
export function wrapAsyncButtonAction(getBtn, handler, { autoLock = true } = {}) {
    if (typeof handler !== 'function') return handler;
    let inFlight = false;
    return (event) => {
        const btn = typeof getBtn === 'function' ? getBtn() : getBtn;
        if (inFlight || btn?.disabled) return undefined;
        const result = handler(event);
        if (!autoLock || !result || typeof result.then !== 'function') {
            return result;
        }
        inFlight = true;
        if (btn) {
            btn.dataset.lwBusy = 'true';
            btn.setAttribute('aria-busy', 'true');
            btn.disabled = true;
        }
        return Promise.resolve(result).finally(() => {
            inFlight = false;
            if (!btn) return;
            delete btn.dataset.lwBusy;
            btn.removeAttribute('aria-busy');
            if (btn.dataset.lwExtDisabled !== 'true') {
                btn.disabled = false;
            }
        });
    };
}

export function button(label, onClick, {
    iconName = '',
    icon = null,
    renderIcon = sharedIcon,
    className = '',
    primary = false,
    danger = false,
    ghost = false,
    small = false,
    disabled = false,
    autoLock = true,
    title = '',
    ariaLabel = '',
} = {}) {
    const classes = [
        'lw-btn',
        primary ? 'is-primary' : '',
        danger ? 'is-danger' : '',
        ghost ? 'is-ghost' : '',
        small ? 'is-sm' : '',
        className,
    ].filter(Boolean).join(' ');
    const iconEl = icon instanceof Node ? icon : (iconName ? resolveIcon(iconName, 14, renderIcon) : null);
    let btn = null;
    btn = h('button', {
        type: 'button',
        class: classes,
        disabled,
        title: title || null,
        'aria-label': ariaLabel || null,
        onClick: wrapAsyncButtonAction(() => btn, onClick, { autoLock }),
    },
    iconEl,
    h('span', { text: label }));
    if (disabled) btn.dataset.lwExtDisabled = 'true';
    return btn;
}

export function iconButton(name, label, onClick, {
    className = '',
    pressed,
    disabled = false,
    autoLock = true,
    renderIcon = sharedIcon,
    icon = null,
    size = 16,
} = {}) {
    let btn = null;
    btn = h('button', {
        type: 'button',
        class: `lw-ibtn ${className}`.trim(),
        title: label,
        'aria-label': label,
        disabled,
        onClick: wrapAsyncButtonAction(() => btn, onClick, { autoLock }),
    }, resolveIcon(icon || name, size, renderIcon));
    if (disabled) btn.dataset.lwExtDisabled = 'true';
    if (pressed !== undefined) btn.setAttribute('aria-pressed', String(Boolean(pressed)));
    return btn;
}

export function switchControl(label, checked, onChange, { className = '', disabled = false, autoLock = true } = {}) {
    let btn = null;
    btn = h('button', {
        type: 'button',
        role: 'switch',
        class: `lw-switch ${className}`.trim(),
        'aria-checked': String(Boolean(checked)),
        disabled,
        onClick: wrapAsyncButtonAction(() => btn, () => {
            const next = btn.getAttribute('aria-checked') !== 'true';
            btn.setAttribute('aria-checked', String(next));
            return onChange?.(next);
        }, { autoLock }),
    },
    h('span', { class: 'lw-switch-label', text: label }),
    h('span', { class: 'lw-switch-track', 'aria-hidden': 'true' },
        h('span', { class: 'lw-switch-thumb' })));
    if (disabled) btn.dataset.lwExtDisabled = 'true';
    return btn;
}

/**
 * @param {{ value: string, label: string, tone?: string, iconName?: string, icon?: string | Node, badge?: string | number, dirty?: boolean, disabled?: boolean, hidden?: boolean, title?: string }[]} options
 */
export function segmented(options, value, onChange, {
    ariaLabel = '',
    className = '',
    renderIcon = sharedIcon,
    iconOnlyMobile = false,
    autoLock = true,
} = {}) {
    const classes = ['lw-seg', iconOnlyMobile ? 'lw-seg-compact' : '', className].filter(Boolean).join(' ');
    let groupInFlight = false;
    const buttons = [];
    const group = h('div', { class: classes, role: 'group', 'aria-label': ariaLabel || null },
        options.filter(o => !o.hidden).map((o) => {
            const btn = h('button', {
                type: 'button',
                class: 'lw-seg-btn',
                disabled: o.disabled,
                dataset: o.dirty ? { dirty: 'true' } : null,
                'aria-pressed': String(o.value === value),
                'aria-label': o.ariaLabel || (iconOnlyMobile ? o.label : null),
                title: o.title || (iconOnlyMobile ? o.label : null),
                onClick: () => {
                    if (groupInFlight || btn.disabled || o.value === value) return;
                    const result = onChange?.(o.value);
                    if (!autoLock || !result || typeof result.then !== 'function') return;
                    groupInFlight = true;
                    const lockedHere = [];
                    for (const b of buttons) {
                        if (!b.disabled) {
                            b.dataset.lwBusy = 'true';
                            b.setAttribute('aria-busy', 'true');
                            b.disabled = true;
                            lockedHere.push(b);
                        }
                    }
                    Promise.resolve(result).finally(() => {
                        groupInFlight = false;
                        for (const b of lockedHere) {
                            delete b.dataset.lwBusy;
                            b.removeAttribute('aria-busy');
                            if (b.dataset.lwExtDisabled !== 'true') {
                                b.disabled = false;
                            }
                        }
                    });
                },
            },
            o.tone ? h('span', { class: 'lw-dot', style: { '--tone': `var(--lw-t-${o.tone}, var(--lw-faint))` }, 'aria-hidden': 'true' }) : null,
            (o.icon || o.iconName) ? resolveIcon(o.icon || o.iconName, 14, renderIcon) : null,
            h('span', { class: 'lw-seg-label', text: o.label }),
            o.badge !== undefined ? h('span', { class: 'lw-seg-badge', text: String(o.badge) }) : null,
            o.dirty ? h('span', { class: 'lw-dirty-dot', 'aria-hidden': 'true' }) : null);
            if (o.disabled) btn.dataset.lwExtDisabled = 'true';
            buttons.push(btn);
            return btn;
        }));
    return group;
}

export function checkRow({
    checked,
    label = '',
    note = '',
    onChange,
    disabled = false,
    autoLock = true,
    ariaLabel = '',
    className = '',
    renderIcon = sharedIcon,
}) {
    let value = Boolean(checked);
    let row = null;
    row = h('button', {
        type: 'button',
        role: 'checkbox',
        class: `lw-check ${className}`.trim(),
        disabled,
        'aria-checked': String(value),
        'aria-label': ariaLabel || null,
        onClick: wrapAsyncButtonAction(() => row, () => {
            value = !value;
            row.setAttribute('aria-checked', String(value));
            return onChange?.(value);
        }, { autoLock }),
    },
    h('span', { class: 'lw-check-box', 'aria-hidden': 'true' }, resolveIcon('check', 11, renderIcon)),
    label || note
        ? h('span', { class: 'lw-check-text' },
            label ? h('span', { class: 'lw-check-label', text: label }) : null,
            note ? h('span', { class: 'lw-check-note', text: note }) : null)
        : null);
    if (disabled) row.dataset.lwExtDisabled = 'true';
    return row;
}

export function sectionTitle(text, extra = null, { className = '' } = {}) {
    return h('div', { class: `lw-sec-title ${className}`.trim() }, h('span', { text }), extra);
}

export function emptyState(iconName, title, hint = '', action = null, {
    className = '',
    renderIcon = sharedIcon,
} = {}) {
    return h('div', { class: `lw-empty ${className}`.trim() },
        iconName ? h('div', { class: 'lw-empty-icon' }, resolveIcon(iconName, 22, renderIcon)) : null,
        h('div', { class: 'lw-empty-title', text: title }),
        hint ? h('div', { class: 'lw-empty-hint', text: hint }) : null,
        action);
}

/**
 * Unified `luker-select` input. Returns the `.luker-select` wrapper with synced `.value`,
 * `.selectedIndex`, `.disabled`, `.options`, `.select`, `.trigger`, `.sync()`, `.refresh()`,
 * and `.destroy()`. `dataset` entries are attached strictly to the backing `.select` element
 * so attribute selectors always hit the real `<select>`.
 * @param {{ value: string, label: string, disabled?: boolean, group?: string }[]} options
 */
export function selectInput(options, value, onChange = null, {
    ariaLabel = '',
    follow = false,
    className = '',
    disabled = false,
    dataset = null,
    searchable = 'auto',
    allowClear = false,
    placeholder = '',
    searchPlaceholder = '',
    emptyText = '',
    dropdownClassName = '',
    actions = null,
    translate = null,
} = {}) {
    return createLukerSelect({
        options,
        value,
        onChange,
        ariaLabel,
        follow,
        className,
        selectClassName: 'lw-select',
        disabled,
        dataset,
        searchable,
        allowClear,
        placeholder,
        searchPlaceholder,
        emptyText,
        dropdownClassName,
        actions,
        translate,
    });
}

export function formField(label, control, { className = '' } = {}) {
    return h('label', { class: `lw-field ${className}`.trim() },
        h('span', { class: 'lw-field-label', text: label }),
        control);
}

const TOKENS_CSS_ID = 'luker-lens-shared-tokens-css';
const SURFACE_SELECTOR = '.lw-surface, .wbench, .mlens, .olens, .rpdock';

/**
 * 幂等确保页面已加载 `lens-shared/tokens.css`（供工作台未打开时直接从原生扩展抽屉唤起弹窗兜底样式）。
 * @param {Document} [doc]
 */
export function ensureDialogStyles(doc = globalThis.document) {
    if (!doc?.head) return null;
    let link = doc.getElementById(TOKENS_CSS_ID) || doc.querySelector('link[href*="lens-shared/tokens.css"]');
    if (!link) {
        link = doc.createElement('link');
        link.id = TOKENS_CSS_ID;
        link.rel = 'stylesheet';
        link.href = resolvePublicAssetUrl('scripts/lens-shared/tokens.css');
        doc.head.appendChild(link);
    }
    return link;
}

export function resolveSurfaceTheme(host, explicitTheme = '') {
    return resolveDialogSurface(host, explicitTheme).resolvedTheme;
}

function resolveDialogSurface(host, explicitTheme = '') {
    const doc = host?.ownerDocument || globalThis.document;
    const hasSurfaceAncestor = host instanceof Element && Boolean(host.closest(SURFACE_SELECTOR));
    if (hasSurfaceAncestor) {
        return {
            hasSurfaceAncestor: true,
            resolvedTheme: (explicitTheme === 'light' || explicitTheme === 'dark') ? explicitTheme : '',
        };
    }
    if (explicitTheme === 'light' || explicitTheme === 'dark') {
        return { hasSurfaceAncestor: false, resolvedTheme: explicitTheme };
    }
    const openSurface = doc?.querySelector?.(
        '.wbench[data-theme]:not([hidden]):not([data-state="closed"]), '
        + '.olens[data-theme]:not([hidden]):not([data-state="closed"]), '
        + '.mlens[data-theme]:not([hidden]):not([data-state="closed"]), '
        + '.rpdock[data-theme]:not([hidden]):not([data-state="closed"])',
    );
    const surfaceTheme = openSurface?.dataset?.theme;
    if (surfaceTheme === 'light' || surfaceTheme === 'dark') {
        return { hasSurfaceAncestor: false, resolvedTheme: surfaceTheme };
    }
    const rootTheme = doc?.documentElement?.dataset?.theme;
    if (rootTheme === 'light' || rootTheme === 'dark') {
        return { hasSurfaceAncestor: false, resolvedTheme: rootTheme };
    }
    const rootLum = String(doc?.documentElement?.dataset?.themeLuminance || '').trim().toLowerCase();
    if (rootLum === 'light' || rootLum === 'dark') {
        return { hasSurfaceAncestor: false, resolvedTheme: rootLum };
    }
    return { hasSurfaceAncestor: false, resolvedTheme: '' };
}

function isImeComposing(event) {
    return Boolean(event?.isComposing || event?.keyCode === 229);
}

const FOCUSABLE_SELECTOR = [
    'input:not([disabled]):not([hidden]):not([type="hidden"])',
    'textarea:not([disabled]):not([hidden])',
    'select:not([disabled]):not([hidden])',
    'button:not([disabled]):not([hidden])',
    '[tabindex]:not([tabindex="-1"]):not([disabled]):not([hidden])',
].join(', ');

const activeModalStack = [];
/** @type {WeakMap<Element, Set<Element>>} */
const bodyDialogBackdrops = new WeakMap();

function syncBodyDialogOpenClass(docBody, backdrop, isOpen) {
    if (!docBody?.classList) return;
    let set = bodyDialogBackdrops.get(docBody);
    if (set) {
        for (const el of set) {
            if (!el.isConnected && el !== backdrop) set.delete(el);
        }
    }
    if (isOpen) {
        if (!set) {
            set = new Set();
            bodyDialogBackdrops.set(docBody, set);
        }
        set.add(backdrop);
        if (!docBody.classList.contains('lw-dialog-open')) {
            docBody.classList.add('lw-dialog-open');
        }
    } else if (set) {
        set.delete(backdrop);
        if (set.size === 0) {
            bodyDialogBackdrops.delete(docBody);
            docBody.classList.remove('lw-dialog-open');
        }
    }
}

function normalizeDialogCall(hostOrOptions, maybeOptions) {
    const hasHost = hostOrOptions instanceof Node;
    const options = (maybeOptions !== undefined ? maybeOptions : (hasHost ? {} : hostOrOptions)) || {};
    const doc = globalThis.document;
    const defaultHost = getTopmostNativePopupDialog()
        || getTopmostOpenDialog(doc)
        || doc?.body;
    const host = hasHost ? hostOrOptions : (options.host || defaultHost);
    return { host, options };
}

/**
 * 统一挂载模态键盘捕获、Focus Trap、外层原生 `<dialog>` cancel/close 隔离与视口校准。
 */
function attachModalLifecycle({
    doc,
    host,
    backdrop,
    panel,
    isBusy = () => false,
    onDismiss,
    focusInitial,
}) {
    activeModalStack.push(backdrop);
    backdrop[OVERLAY_DISMISS_SYMBOL] = onDismiss;
    const isTopmost = () => backdrop.isConnected && activeModalStack[activeModalStack.length - 1] === backdrop;
    const ownerDialog = host instanceof Element ? host.closest('dialog') : null;

    let viewportFit = null;
    let rafId = 0;

    const onDocKeydownCapture = (event) => {
        if (!isTopmost() || isImeComposing(event)) return;
        if (event.key === 'Escape') {
            if (shouldBlockEscapeClose(event.target) || hasOpenPopupChildOverlay(backdrop, doc)) return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            if (!isBusy()) {
                onDismiss();
            }
            return;
        }
        if (event.key === 'Tab') {
            const focusables = [...panel.querySelectorAll(FOCUSABLE_SELECTOR)];
            if (focusables.length === 0) {
                event.preventDefault();
                panel.focus({ preventScroll: true });
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = doc?.activeElement;
            if (!panel.contains(active)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus({ preventScroll: true });
            } else if (event.shiftKey && active === first) {
                event.preventDefault();
                last.focus({ preventScroll: true });
            } else if (!event.shiftKey && active === last) {
                event.preventDefault();
                first.focus({ preventScroll: true });
            }
        }
    };

    const onOwnerDialogCancel = (event) => {
        if (!isTopmost()) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        if (shouldBlockEscapeClose(doc?.activeElement) || hasOpenPopupChildOverlay(backdrop, doc)) return;
        if (!isBusy()) {
            onDismiss();
        }
    };

    const onOwnerDialogClose = () => {
        onDismiss();
    };

    doc?.addEventListener?.('keydown', onDocKeydownCapture, true);
    if (ownerDialog) {
        ownerDialog.addEventListener('cancel', onOwnerDialogCancel, true);
        ownerDialog.addEventListener('close', onOwnerDialogClose);
    }

    const docBody = doc?.body || globalThis.document?.body;
    const isBodyHost = Boolean(docBody && host === docBody);
    const isViewportAnchoredHost = isBodyHost || host?.tagName === 'DIALOG';
    if (isViewportAnchoredHost && docBody) {
        syncBodyDialogOpenClass(docBody, backdrop, true);
    }

    if (isViewportAnchoredHost) {
        backdrop.style.position = 'fixed';
        viewportFit = fitToViewport(backdrop, { resetAnimation: false });
    }

    if (typeof globalThis.requestAnimationFrame === 'function') {
        rafId = globalThis.requestAnimationFrame(() => {
            rafId = 0;
            if (!backdrop.isConnected) return;
            focusInitial?.();
        });
    } else {
        focusInitial?.();
    }

    return () => {
        if (rafId && typeof globalThis.cancelAnimationFrame === 'function') {
            globalThis.cancelAnimationFrame(rafId);
            rafId = 0;
        }
        delete backdrop[OVERLAY_DISMISS_SYMBOL];
        const stackIdx = activeModalStack.lastIndexOf(backdrop);
        if (stackIdx >= 0) activeModalStack.splice(stackIdx, 1);
        doc?.removeEventListener?.('keydown', onDocKeydownCapture, true);
        if (ownerDialog) {
            ownerDialog.removeEventListener('cancel', onOwnerDialogCancel, true);
            ownerDialog.removeEventListener('close', onOwnerDialogClose);
        }
        cleanupPopupChildOverlays(backdrop);
        if (isViewportAnchoredHost && docBody) {
            syncBodyDialogOpenClass(docBody, backdrop, false);
        }
        viewportFit?.destroy();
        viewportFit = null;
    };
}

/**
 * Confirmation dialog mounted on `host` (defaults to `document.body`).
 * Accepts `(host, options)` or `(options)`. Resolves `true` on confirm, `false` on cancel.
 */
export function confirmDialog(hostOrOptions, maybeOptions) {
    const { host, options } = normalizeDialogCall(hostOrOptions, maybeOptions);
    const doc = host?.ownerDocument || globalThis.document;
    ensureDialogStyles(doc);

    const {
        title = '',
        message = '',
        lines = [],
        codeBlock = '',
        wide = false,
        okLabel = '',
        cancelLabel = '',
        danger = false,
        initialFocus = '',
        theme = '',
        onOk = null,
        onCancel = null,
    } = options;

    const { hasSurfaceAncestor, resolvedTheme } = resolveDialogSurface(host, theme);

    const textLines = [message, ...(Array.isArray(lines) ? lines : [])]
        .map(line => String(line ?? '').trim())
        .filter(Boolean);
    const cleanCode = String(codeBlock ?? '');
    const hasCodeBlock = cleanCode.trim().length > 0;

    const returnFocus = doc?.activeElement ?? null;
    const fromWorkbench = Boolean(
        (host instanceof Element && host.closest('.wbench'))
        || (returnFocus instanceof Element && returnFocus.closest('.wbench')),
    );
    let settled = false;
    let busy = false;
    let pointerDownInsideDialog = false;
    let detachLifecycle = null;

    return new Promise((resolve) => {
        const close = (result) => {
            if (settled) return;
            settled = true;
            detachLifecycle?.();
            detachLifecycle = null;
            backdrop.remove();
            if (returnFocus?.isConnected && typeof returnFocus.focus === 'function') {
                returnFocus.focus({ preventScroll: true });
            }
            if (!result) onCancel?.();
            resolve(result);
        };

        const cancelBtn = button(cancelLabel || i18n('Cancel'), () => {
            if (busy) return;
            close(false);
        }, { ghost: true });

        const confirmBtn = button(okLabel || i18n('Confirm'), async () => {
            if (busy) return;
            busy = true;
            cancelBtn.disabled = true;
            confirmBtn.disabled = true;
            try {
                const outcome = await onOk?.();
                if (outcome === false) return;
                close(true);
            } catch (err) {
                console.error('[lens-shared/ui] confirmDialog action failed', err);
                globalThis.toastr?.error?.(String(err?.message || err));
            } finally {
                busy = false;
                if (!settled) {
                    cancelBtn.disabled = false;
                    confirmBtn.disabled = false;
                }
            }
        }, { primary: !danger, danger });

        const panel = h('div', {
            class: `lw-dialog ${wide ? 'is-wide' : ''}`.trim(),
            role: 'alertdialog',
            'aria-modal': 'true',
            'aria-label': title || null,
            tabIndex: -1,
        },
        h('header', { class: 'lw-dialog-head' }, h('h3', { class: 'lw-dialog-title', text: title })),
        h('div', { class: 'lw-dialog-body' },
            textLines.length > 0
                ? h('div', { class: 'lw-confirm-text' }, textLines.map(line => h('p', { text: line })))
                : null,
            hasCodeBlock
                ? h('pre', { class: 'lw-confirm-code', text: cleanCode })
                : null),
        h('footer', { class: 'lw-dialog-foot' }, cancelBtn, confirmBtn));

        const dataset = {};
        if (resolvedTheme) dataset.theme = resolvedTheme;
        if (fromWorkbench) dataset.fromWorkbench = 'true';

        const backdrop = h('div', {
            class: hasSurfaceAncestor ? 'lw-dialog-backdrop' : 'lw-dialog-backdrop lw-surface',
            dataset: Object.keys(dataset).length ? dataset : null,
            onMousedown: (event) => {
                pointerDownInsideDialog = event.target !== backdrop;
            },
            onClick: (event) => {
                const startedInside = pointerDownInsideDialog;
                pointerDownInsideDialog = false;
                if (!busy && event.target === backdrop && !startedInside) {
                    close(false);
                }
            },
            onKeydown: (event) => {
                event.stopPropagation();
                if (!busy && event.key === 'Escape' && !isImeComposing(event) && !shouldBlockEscapeClose(event.target) && !hasOpenPopupChildOverlay(backdrop, doc)) {
                    event.preventDefault();
                    close(false);
                }
            },
        }, panel);
        backdrop.__lwDismiss = () => close(false);

        host.appendChild(backdrop);
        const focusTarget = initialFocus === 'cancel'
            ? cancelBtn
            : (initialFocus === 'ok' ? confirmBtn : (danger ? cancelBtn : confirmBtn));

        detachLifecycle = attachModalLifecycle({
            doc,
            host,
            backdrop,
            panel,
            isBusy: () => busy,
            onDismiss: () => close(false),
            focusInitial: () => {
                if (!settled) focusTarget.focus({ preventScroll: true });
            },
        });
    });
}

/**
 * 统一文本输入弹窗，支持 `(host, options)` 或 `(options)`。
 * 点击确认返回输入字符串（未填默认返回 `""`）；点击取消、按 `Esc` 或点击遮罩严格返回 `null`。
 */
export function promptDialog(hostOrOptions, maybeOptions) {
    const { host, options } = normalizeDialogCall(hostOrOptions, maybeOptions);
    const doc = host?.ownerDocument || globalThis.document;
    ensureDialogStyles(doc);

    const {
        title = '',
        message = '',
        lines = [],
        placeholder = '',
        defaultValue = '',
        multiline = false,
        maxLength = null,
        required = false,
        trim = true,
        okLabel = '',
        cancelLabel = '',
        danger = false,
        theme = '',
        ariaLabel = '',
    } = options;

    const { hasSurfaceAncestor, resolvedTheme } = resolveDialogSurface(host, theme);
    const textLines = [message, ...(Array.isArray(lines) ? lines : [])]
        .map(line => String(line ?? '').trim())
        .filter(Boolean);

    const returnFocus = doc?.activeElement ?? null;
    const fromWorkbench = Boolean(
        (host instanceof Element && host.closest('.wbench'))
        || (returnFocus instanceof Element && returnFocus.closest('.wbench')),
    );
    let settled = false;
    let pointerDownInsideDialog = false;
    let detachLifecycle = null;

    return new Promise((resolve) => {
        const close = (result) => {
            if (settled) return;
            settled = true;
            detachLifecycle?.();
            detachLifecycle = null;
            backdrop.remove();
            if (returnFocus?.isConnected && typeof returnFocus.focus === 'function') {
                returnFocus.focus({ preventScroll: true });
            }
            resolve(result);
        };

        const parsedMaxLen = maxLength === null || maxLength === undefined || maxLength === ''
            ? NaN
            : Number(maxLength);
        const resolvedMaxLen = Number.isFinite(parsedMaxLen) && parsedMaxLen > 0
            ? Math.floor(parsedMaxLen)
            : null;
        const resolvedAria = ariaLabel || title || placeholder || null;

        const submit = () => {
            const rawVal = String(inputEl.value ?? '');
            if (required && !rawVal.trim()) {
                inputEl.setAttribute('aria-invalid', 'true');
                inputEl.focus({ preventScroll: true });
                return;
            }
            close(trim ? rawVal.trim() : rawVal);
        };

        const inputAttrs = {
            class: multiline ? 'lw-prompt-textarea' : 'lw-prompt-input',
            placeholder: placeholder || null,
            maxLength: resolvedMaxLen,
            'aria-label': resolvedAria,
            onInput: () => {
                if (inputEl.getAttribute('aria-invalid') === 'true' && (!required || inputEl.value.trim())) {
                    inputEl.removeAttribute('aria-invalid');
                }
            },
            onKeydown: (event) => {
                if (isImeComposing(event)) return;
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    close(null);
                    return;
                }
                if (!multiline && event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    event.stopPropagation();
                    submit();
                } else if (multiline && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    event.stopPropagation();
                    submit();
                }
            },
        };

        const inputEl = multiline
            ? h('textarea', { ...inputAttrs, rows: 3 })
            : h('input', { type: 'text', ...inputAttrs });
        inputEl.value = String(defaultValue ?? '');

        const cancelBtn = button(cancelLabel || i18n('Cancel'), () => close(null), { ghost: true });
        const confirmBtn = button(okLabel || i18n('Confirm'), () => submit(), { primary: !danger, danger });

        const panel = h('div', {
            class: 'lw-dialog',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': title || ariaLabel || null,
            tabIndex: -1,
        },
        h('header', { class: 'lw-dialog-head' }, h('h3', { class: 'lw-dialog-title', text: title })),
        h('div', { class: 'lw-dialog-body' },
            textLines.length > 0
                ? h('div', { class: 'lw-confirm-text' }, textLines.map(line => h('p', { text: line })))
                : null,
            inputEl),
        h('footer', { class: 'lw-dialog-foot' }, cancelBtn, confirmBtn));

        const dataset = {};
        if (resolvedTheme) dataset.theme = resolvedTheme;
        if (fromWorkbench) dataset.fromWorkbench = 'true';

        const backdrop = h('div', {
            class: hasSurfaceAncestor ? 'lw-dialog-backdrop' : 'lw-dialog-backdrop lw-surface',
            dataset: Object.keys(dataset).length ? dataset : null,
            onMousedown: (event) => {
                pointerDownInsideDialog = event.target !== backdrop;
            },
            onClick: (event) => {
                const startedInside = pointerDownInsideDialog;
                pointerDownInsideDialog = false;
                if (event.target === backdrop && !startedInside) {
                    close(null);
                }
            },
            onKeydown: (event) => {
                event.stopPropagation();
                if (event.key === 'Escape' && !isImeComposing(event) && !shouldBlockEscapeClose(event.target) && !hasOpenPopupChildOverlay(backdrop, doc)) {
                    event.preventDefault();
                    close(null);
                }
            },
        }, panel);
        backdrop.__lwDismiss = () => close(null);

        host.appendChild(backdrop);
        detachLifecycle = attachModalLifecycle({
            doc,
            host,
            backdrop,
            panel,
            isBusy: () => false,
            onDismiss: () => close(null),
            focusInitial: () => {
                if (settled) return;
                inputEl.focus({ preventScroll: true });
                if (inputEl.value.length > 0 && typeof inputEl.select === 'function') {
                    inputEl.select();
                }
            },
        });
    });
}
