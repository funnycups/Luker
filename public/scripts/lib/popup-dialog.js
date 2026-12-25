// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// Shared native <dialog class="popup"> lifecycle and DOM control primitives.
// Used by both `public/scripts/popup.js` and custom-layout native modals
// (`whats-new`, `update-center`, `onboarding-modal`) so every host popup lives
// in the browser top layer, shares one focus/Escape/toast contract, and needs
// zero dependency on core boot scripts or Workbench `tokens.css`.

import { shouldBlockEscapeClose } from './code-editor-core.js';

const FOCUSABLE_SELECTOR = [
    'button:not([disabled]):not([hidden]):not([tabindex="-1"])',
    'select:not([disabled]):not([hidden]):not([tabindex="-1"])',
    'input:not([disabled]):not([hidden]):not([type="hidden"]):not([tabindex="-1"])',
    'textarea:not([disabled]):not([hidden]):not([tabindex="-1"])',
    'a[href]:not([tabindex="-1"])',
    '[tabindex]:not([tabindex="-1"]):not([disabled]):not([hidden])',
].join(', ');

const OVERLAY_DISMISS_SYMBOL = Symbol.for('luker.overlay.dismiss');

const CHILD_OVERLAY_SELECTOR = [
    '.luker-select-panel',
    '.luker-select.is-open',
    '.luker-select-ctx-menu',
    '.luker-tag-suggestions',
    '.luker-tag-input.is-open',
    '.autoComplete-wrap',
    '.autoComplete-detailsWrap',
    '.lw-att-lightbox',
    '.lw-dialog-backdrop',
    '.select2-container--open',
].join(', ');

const DISMISSIBLE_CHILD_OVERLAY_SELECTOR = [
    '.luker-select-ctx-menu',
    '.luker-select.is-open',
    '.luker-tag-input.is-open',
    '.lw-att-lightbox',
    '.lw-dialog-backdrop',
].join(', ');

/** @type {HTMLDialogElement[]} */
const activeNativeDialogs = [];

/** @type {WeakMap<HTMLDialogElement, () => boolean>} */
const dialogCancelHandlers = new WeakMap();

function isImeComposing(event) {
    return Boolean(event?.isComposing || event?.keyCode === 229);
}

function hasOpenPopoverIn(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return false;
    try {
        if (root.querySelector('[popover]:popover-open')) {
            return true;
        }
    } catch {
        // Non-browser CSS engines (e.g. jsdom) may not support :popover-open.
    }
    for (const el of root.querySelectorAll('[popover]')) {
        try {
            if (typeof el.matches === 'function' && el.matches(':popover-open')) {
                return true;
            }
        } catch {
            // Ignore unsupported pseudo-class in non-browser DOM engines.
        }
    }
    return false;
}

/**
 * Returns true when `dlg` currently hosts an open child overlay (such as an
 * expanded `luker-select` panel, group context menu, `luker-tag-input`
 * suggestion list, `AutoComplete` menu, image lightbox, or open `[popover]`)
 * that must handle `Escape` before the parent `<dialog>`.
 *
 * @param {HTMLElement | null | undefined} dlg
 * @param {Document} [doc]
 * @returns {boolean}
 */
export function hasOpenPopupChildOverlay(dlg, doc = dlg?.ownerDocument || globalThis.document) {
    if (dlg && typeof dlg.querySelector === 'function') {
        if (dlg.querySelector(CHILD_OVERLAY_SELECTOR)) {
            return true;
        }
        if (hasOpenPopoverIn(dlg)) {
            return true;
        }
        if (Array.from(dlg.querySelectorAll('toolcool-color-picker')).some((el) => Boolean(el?.state?.isPopupVisible))) {
            return true;
        }
    }
    if (doc && typeof doc.querySelector === 'function' && doc.querySelector('.lw-att-lightbox')) {
        return true;
    }
    return false;
}

/**
 * Dismisses any open child overlays inside `dlg` so their global `document`
 * listeners are cleanly detached before the `<dialog>` closes and unmounts.
 *
 * @param {HTMLElement | null | undefined} dlg
 */
export function cleanupPopupChildOverlays(dlg) {
    if (!dlg || typeof dlg.querySelectorAll !== 'function') return;
    for (const overlayHost of Array.from(dlg.querySelectorAll(DISMISSIBLE_CHILD_OVERLAY_SELECTOR))) {
        const dismiss = overlayHost?.[OVERLAY_DISMISS_SYMBOL];
        if (typeof dismiss === 'function') {
            dismiss();
        }
    }
    for (const picker of Array.from(dlg.querySelectorAll('toolcool-color-picker'))) {
        if (picker?.state?.isPopupVisible) {
            picker.state.isPopupVisible = false;
        }
    }
}

function splitClasses(raw) {
    return String(raw || '')
        .split(/\s+/)
        .map((part) => part.trim())
        .filter(Boolean);
}

/**
 * Clears any document selection whose endpoints fall outside `dlg` before
 * entering modal top-layer presentation. Leaving a selection anchored inside
 * the newly inert background document forces Blink to recompute visible
 * selection on every main-thread animation or style tick.
 *
 * @param {HTMLElement | null | undefined} dlg
 * @param {Document} [doc]
 */
export function clearSelectionOutsideDialog(dlg, doc = dlg?.ownerDocument || globalThis.document) {
    const selection = doc?.defaultView?.getSelection?.() ?? globalThis.getSelection?.();
    if (!selection || selection.rangeCount === 0) return;

    const isInsideDialog = (node) => Boolean(node && dlg && typeof dlg.contains === 'function' && dlg.contains(node));

    if (selection.anchorNode && !isInsideDialog(selection.anchorNode)) {
        selection.removeAllRanges();
        return;
    }
    if (selection.focusNode && !isInsideDialog(selection.focusNode)) {
        selection.removeAllRanges();
        return;
    }

    for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        if (!isInsideDialog(range.startContainer) || !isInsideDialog(range.endContainer)) {
            selection.removeAllRanges();
            return;
        }
    }
}

/**
 * Registers an open native popup `<dialog>` on the top-layer stack.
 * @param {HTMLDialogElement} dlg
 * @param {{ onCancel?: (() => boolean) | null }} [options]
 */
export function registerOpenPopupDialog(dlg, { onCancel = null } = {}) {
    if (!dlg) return;
    const idx = activeNativeDialogs.indexOf(dlg);
    if (idx !== -1) activeNativeDialogs.splice(idx, 1);
    activeNativeDialogs.push(dlg);
    if (typeof onCancel === 'function') {
        dialogCancelHandlers.set(dlg, onCancel);
    }
}

/**
 * Removes a closed native popup `<dialog>` from the top-layer stack.
 * @param {HTMLDialogElement} dlg
 */
export function unregisterOpenPopupDialog(dlg) {
    if (!dlg) return;
    dialogCancelHandlers.delete(dlg);
    const idx = activeNativeDialogs.lastIndexOf(dlg);
    if (idx !== -1) activeNativeDialogs.splice(idx, 1);
}

/**
 * Checks whether any native popup `<dialog>` is currently open.
 * @returns {boolean}
 */
export function isAnyNativePopupOpen() {
    for (let i = activeNativeDialogs.length - 1; i >= 0; i--) {
        const dlg = activeNativeDialogs[i];
        if (!dlg.isConnected || !dlg.hasAttribute('open')) {
            dialogCancelHandlers.delete(dlg);
            activeNativeDialogs.splice(i, 1);
            continue;
        }
        return true;
    }
    return false;
}

/**
 * Returns the topmost connected open native popup `<dialog>`, or `null`.
 * @returns {HTMLDialogElement | null}
 */
export function getTopmostNativePopupDialog() {
    for (let i = activeNativeDialogs.length - 1; i >= 0; i--) {
        const dlg = activeNativeDialogs[i];
        if (!dlg.isConnected || !dlg.hasAttribute('open')) {
            dialogCancelHandlers.delete(dlg);
            activeNativeDialogs.splice(i, 1);
            continue;
        }
        return dlg;
    }
    return null;
}

/**
 * Attempts to cancel the topmost registered native popup `<dialog>` through its
 * explicit cancel handler without relying on synthetic untrusted keyboard events.
 *
 * Returns `'handled'` when the topmost dialog handled (dismissed, is already
 * closing, or explicitly blocked) the cancel request, `'deferred'` when an open
 * child overlay or active editor panel inside the dialog should consume Escape
 * first, or `'none'` when no registered dialog with an explicit cancel handler
 * is on top.
 *
 * @param {Document} [doc]
 * @returns {'handled' | 'deferred' | 'none'}
 */
export function requestTopmostNativePopupCancel(doc = globalThis.document) {
    const dlg = getTopmostNativePopupDialog();
    if (!dlg) return 'none';
    if (dlg.hasAttribute('closing')) {
        return dialogCancelHandlers.has(dlg) ? 'handled' : 'none';
    }
    if (shouldBlockEscapeClose(doc?.activeElement) || hasOpenPopupChildOverlay(dlg, doc)) {
        return 'deferred';
    }
    const onCancel = dialogCancelHandlers.get(dlg);
    if (typeof onCancel !== 'function') {
        return 'none';
    }
    return onCancel() ? 'handled' : 'deferred';
}

/**
 * Moves `#toast-container` into the topmost open non-closing `<dialog>`, or back
 * to `document.body` when no open modal dialog remains.
 * @param {Document} [doc]
 */
export function syncToastContainerForNativeDialogs(doc = globalThis.document) {
    if (!doc?.body) return;
    const toastContainer = doc.getElementById('toast-container');
    if (!toastContainer) return;

    const openDialogs = Array.from(doc.querySelectorAll('dialog[open]:not([closing])'));
    const topDialog = openDialogs.pop();

    if (topDialog instanceof HTMLElement) {
        if (!topDialog.contains(toastContainer)) {
            topDialog.appendChild(toastContainer);
        }
        return;
    }

    if (toastContainer.parentElement && toastContainer.parentElement !== doc.body) {
        if (!toastContainer.childNodes.length) {
            toastContainer.remove();
        } else {
            doc.body.appendChild(toastContainer);
        }
    }
}

/**
 * Installs a Tab / Shift+Tab focus trap scoped to `dlg` while it is topmost.
 * @param {Document} doc
 * @param {HTMLElement} dlg
 * @param {{ isTopmost?: () => boolean }} [options]
 * @returns {() => void} Cleanup function
 */
export function installPopupTabTrap(doc, dlg, { isTopmost = () => true } = {}) {
    const onKeydown = (event) => {
        if (event.key !== 'Tab' || isImeComposing(event) || !isTopmost()) return;
        const focusables = Array.from(dlg.querySelectorAll(FOCUSABLE_SELECTOR));
        if (focusables.length === 0) {
            event.preventDefault();
            dlg.focus({ preventScroll: true });
            return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = doc.activeElement;
        if (event.shiftKey) {
            if (active === first || !dlg.contains(active) || active === dlg) {
                event.preventDefault();
                event.stopPropagation();
                /** @type {HTMLElement} */ (last).focus({ preventScroll: true });
            }
        } else if (active === last || !dlg.contains(active) || active === dlg) {
            event.preventDefault();
            event.stopPropagation();
            /** @type {HTMLElement} */ (first).focus({ preventScroll: true });
        }
    };

    doc.addEventListener('keydown', onKeydown, true);
    return () => {
        doc.removeEventListener('keydown', onKeydown, true);
    };
}

/**
 * Attaches backdrop-click dismissal to a `<dialog>` element. Requires both
 * `mousedown` and `click` to land directly on `dlg` so text selection dragged
 * out of `.popup-body` onto the backdrop never dismisses the modal.
 * @param {HTMLDialogElement} dlg
 * @param {{ canDismiss?: () => boolean, onBackdropClick: () => void }} options
 * @returns {() => void} Cleanup function
 */
export function attachBackdropClickDismiss(dlg, { canDismiss = () => true, onBackdropClick }) {
    let pointerDownOnBackdrop = false;

    const onMouseDown = (event) => {
        pointerDownOnBackdrop = event.target === dlg;
    };

    const onClick = (event) => {
        const startedOnBackdrop = pointerDownOnBackdrop;
        pointerDownOnBackdrop = false;
        if (event.target === dlg && startedOnBackdrop && canDismiss()) {
            onBackdropClick();
        }
    };

    dlg.addEventListener('mousedown', onMouseDown);
    dlg.addEventListener('click', onClick);
    return () => {
        dlg.removeEventListener('mousedown', onMouseDown);
        dlg.removeEventListener('click', onClick);
    };
}

/**
 * Opens a custom-layout modal inside the native `<dialog class="popup popup--flush">`
 * top-layer container.
 *
 * @param {{
 *   content: Node | Node[],
 *   className?: string,
 *   ariaLabel?: string,
 *   role?: string,
 *   host?: HTMLElement | null,
 *   canDismiss?: () => boolean,
 *   closeOnBackdropClick?: boolean,
 *   onDismiss?: (() => void) | null,
 *   onClose?: (() => void) | null,
 *   initialFocus?: (() => HTMLElement | null) | null,
 * }} options
 * @returns {{
 *   dlg: HTMLDialogElement,
 *   body: HTMLDivElement,
 *   content: HTMLDivElement,
 *   close: () => boolean,
 *   isClosed: () => boolean,
 *   setAriaLabel: (text: string) => void,
 * }}
 */
export function openNativePopupDialog({
    content,
    className = '',
    ariaLabel = '',
    role = 'dialog',
    host = null,
    canDismiss = () => true,
    closeOnBackdropClick = true,
    onDismiss = null,
    onClose = null,
    initialFocus = null,
}) {
    const targetHost = host || globalThis.document?.body;
    const doc = targetHost?.ownerDocument || globalThis.document;
    const returnFocus = doc?.activeElement ?? null;

    const dlg = doc.createElement('dialog');
    dlg.classList.add('popup', 'popup--flush', ...splitClasses(className));
    if (role) dlg.setAttribute('role', role);
    dlg.setAttribute('aria-modal', 'true');
    if (ariaLabel) dlg.setAttribute('aria-label', ariaLabel);
    dlg.tabIndex = -1;

    const bodyEl = doc.createElement('div');
    bodyEl.className = 'popup-body';

    const contentEl = doc.createElement('div');
    contentEl.className = 'popup-content';

    const nodes = Array.isArray(content) ? content : [content];
    for (const node of nodes) {
        if (node) contentEl.appendChild(node);
    }

    bodyEl.appendChild(contentEl);
    dlg.appendChild(bodyEl);

    let closed = false;
    let rafId = 0;
    let openingTimer = 0;

    const isTopmost = () => !closed && dlg.isConnected && getTopmostNativePopupDialog() === dlg;

    const requestDismiss = () => {
        if (closed || !canDismiss()) return;
        if (typeof onDismiss === 'function') {
            onDismiss();
        } else {
            close();
        }
    };

    const onDocumentKeydown = (event) => {
        if (event.key !== 'Escape' || isImeComposing(event) || !isTopmost()) return;
        if (shouldBlockEscapeClose(event.target) || hasOpenPopupChildOverlay(dlg, doc)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        requestDismiss();
    };

    const onDialogCancel = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (shouldBlockEscapeClose(doc?.activeElement) || hasOpenPopupChildOverlay(dlg, doc)) return;
        requestDismiss();
    };

    const detachTabTrap = installPopupTabTrap(doc, dlg, { isTopmost });
    const detachBackdrop = closeOnBackdropClick
        ? attachBackdropClickDismiss(dlg, { canDismiss, onBackdropClick: requestDismiss })
        : () => {};

    const close = () => {
        if (closed) return false;
        closed = true;

        if (rafId && typeof globalThis.cancelAnimationFrame === 'function') {
            globalThis.cancelAnimationFrame(rafId);
            rafId = 0;
        }
        if (openingTimer) {
            clearTimeout(openingTimer);
            openingTimer = 0;
        }

        doc.removeEventListener('keydown', onDocumentKeydown, true);
        dlg.removeEventListener('cancel', onDialogCancel);
        detachTabTrap();
        detachBackdrop();
        cleanupPopupChildOverlays(dlg);

        dlg.setAttribute('closing', '');
        unregisterOpenPopupDialog(dlg);
        syncToastContainerForNativeDialogs(doc);

        if (typeof dlg.close === 'function' && dlg.hasAttribute('open')) {
            try {
                dlg.close();
            } catch {
                dlg.removeAttribute('open');
            }
        } else {
            dlg.removeAttribute('open');
        }

        dlg.remove();

        if (!isAnyNativePopupOpen() && returnFocus?.isConnected && typeof /** @type {HTMLElement} */ (returnFocus).focus === 'function') {
            /** @type {HTMLElement} */ (returnFocus).focus({ preventScroll: true });
        }

        onClose?.();
        return true;
    };

    doc.addEventListener('keydown', onDocumentKeydown, true);
    dlg.addEventListener('cancel', onDialogCancel);

    targetHost.appendChild(dlg);
    dlg.setAttribute('opening', '');
    clearSelectionOutsideDialog(dlg, doc);

    if (typeof dlg.showModal === 'function') {
        try {
            dlg.showModal();
        } catch {
            dlg.setAttribute('open', '');
        }
    } else {
        dlg.setAttribute('open', '');
    }

    const handleRegisteredCancel = () => {
        if (closed) return false;
        if (shouldBlockEscapeClose(doc?.activeElement) || hasOpenPopupChildOverlay(dlg, doc)) {
            return false;
        }
        requestDismiss();
        return true;
    };

    registerOpenPopupDialog(dlg, { onCancel: handleRegisteredCancel });
    syncToastContainerForNativeDialogs(doc);

    openingTimer = setTimeout(() => {
        openingTimer = 0;
        dlg.removeAttribute('opening');
    }, 180);

    const focusOnMount = () => {
        if (closed || !dlg.isConnected) return;
        const target = typeof initialFocus === 'function' ? initialFocus() : null;
        if (target && typeof target.focus === 'function') {
            target.focus({ preventScroll: true });
        } else {
            dlg.focus({ preventScroll: true });
        }
    };

    // Override <dialog>.showModal()'s default focus on the first button (close icon)
    // immediately so opening a modal never paints a stray focus ring on Close.
    focusOnMount();

    if (typeof globalThis.requestAnimationFrame === 'function') {
        rafId = globalThis.requestAnimationFrame(() => {
            rafId = 0;
            focusOnMount();
        });
    }

    return {
        dlg,
        body: bodyEl,
        content: contentEl,
        close,
        isClosed: () => closed,
        setAriaLabel: (text) => {
            if (text) dlg.setAttribute('aria-label', text);
            else dlg.removeAttribute('aria-label');
        },
    };
}

/**
 * Builds a native popup action button (`button.popup-btn`) without innerHTML.
 * @param {string} label
 * @param {(event: MouseEvent) => void} onClick
 * @param {{
 *   icon?: Node | null,
 *   className?: string,
 *   primary?: boolean,
 *   danger?: boolean,
 *   ghost?: boolean,
 *   small?: boolean,
 *   disabled?: boolean,
 *   title?: string,
 *   ariaLabel?: string,
 * }} [options]
 * @returns {HTMLButtonElement}
 */
export function popupButton(label, onClick, {
    icon = null,
    className = '',
    primary = false,
    danger = false,
    ghost = false,
    small = false,
    disabled = false,
    title = '',
    ariaLabel = '',
} = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = [
        'popup-btn',
        primary ? 'is-primary' : '',
        danger ? 'is-danger' : '',
        ghost ? 'is-ghost' : '',
        small ? 'is-sm' : '',
        className,
    ].filter(Boolean).join(' ');
    btn.disabled = Boolean(disabled);
    if (title) btn.title = title;
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    if (icon instanceof Node) btn.appendChild(icon);
    const span = document.createElement('span');
    span.textContent = String(label ?? '');
    btn.appendChild(span);
    if (typeof onClick === 'function') btn.addEventListener('click', onClick);
    return btn;
}

/**
 * Builds a native popup icon button (`button.popup-ibtn`) without innerHTML.
 * @param {Node} iconEl
 * @param {string} label
 * @param {(event: MouseEvent) => void} onClick
 * @param {{ className?: string, disabled?: boolean }} [options]
 * @returns {HTMLButtonElement}
 */
export function popupIconButton(iconEl, label, onClick, {
    className = '',
    disabled = false,
} = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = ['popup-ibtn', className].filter(Boolean).join(' ');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.disabled = Boolean(disabled);
    if (iconEl instanceof Node) btn.appendChild(iconEl);
    if (typeof onClick === 'function') btn.addEventListener('click', onClick);
    return btn;
}

/**
 * Builds a native popup `<select class="popup-select">` without innerHTML.
 * @param {{ value: string, label: string, disabled?: boolean }[]} options
 * @param {string} value
 * @param {((nextValue: string) => void) | null} [onChange]
 * @param {{ ariaLabel?: string, className?: string, disabled?: boolean }} [opts]
 * @returns {HTMLSelectElement}
 */
export function popupSelect(options, value, onChange = null, {
    ariaLabel = '',
    className = '',
    disabled = false,
} = {}) {
    const select = document.createElement('select');
    select.className = ['popup-select', className].filter(Boolean).join(' ');
    if (ariaLabel) select.setAttribute('aria-label', ariaLabel);
    select.disabled = Boolean(disabled);
    for (const opt of options) {
        const optionEl = document.createElement('option');
        optionEl.value = String(opt.value ?? '');
        optionEl.textContent = String(opt.label ?? '');
        if (opt.disabled) optionEl.disabled = true;
        select.appendChild(optionEl);
    }
    select.value = String(value ?? '');
    if (typeof onChange === 'function') {
        select.addEventListener('change', () => onChange(select.value));
    }
    return select;
}
