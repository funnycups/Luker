// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// Shared native <dialog class="popup"> lifecycle and DOM control primitives.
// Used by both `public/scripts/popup.js` and custom-layout native modals
// (`whats-new`, `update-center`, `onboarding-modal`) so every host popup lives
// in the browser top layer, shares one focus/Escape/toast contract, and needs
// zero dependency on core boot scripts or Workbench `tokens.css`.

const FOCUSABLE_SELECTOR = [
    'button:not([disabled]):not([hidden]):not([tabindex="-1"])',
    'select:not([disabled]):not([hidden]):not([tabindex="-1"])',
    'input:not([disabled]):not([hidden]):not([type="hidden"]):not([tabindex="-1"])',
    'textarea:not([disabled]):not([hidden]):not([tabindex="-1"])',
    'a[href]:not([tabindex="-1"])',
    '[tabindex]:not([tabindex="-1"]):not([disabled]):not([hidden])',
].join(', ');

/** @type {HTMLDialogElement[]} */
const activeNativeDialogs = [];

function isImeComposing(event) {
    return Boolean(event?.isComposing || event?.keyCode === 229);
}

function splitClasses(raw) {
    return String(raw || '')
        .split(/\s+/)
        .map((part) => part.trim())
        .filter(Boolean);
}

/**
 * Registers an open native popup `<dialog>` on the top-layer stack.
 * @param {HTMLDialogElement} dlg
 */
export function registerOpenPopupDialog(dlg) {
    if (!dlg) return;
    const idx = activeNativeDialogs.indexOf(dlg);
    if (idx !== -1) activeNativeDialogs.splice(idx, 1);
    activeNativeDialogs.push(dlg);
}

/**
 * Removes a closed native popup `<dialog>` from the top-layer stack.
 * @param {HTMLDialogElement} dlg
 */
export function unregisterOpenPopupDialog(dlg) {
    if (!dlg) return;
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
            activeNativeDialogs.splice(i, 1);
            continue;
        }
        return dlg;
    }
    return null;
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
        event.preventDefault();
        event.stopPropagation();
        requestDismiss();
    };

    const onDialogCancel = (event) => {
        event.preventDefault();
        event.stopPropagation();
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

    if (typeof dlg.showModal === 'function') {
        try {
            dlg.showModal();
        } catch {
            dlg.setAttribute('open', '');
        }
    } else {
        dlg.setAttribute('open', '');
    }

    registerOpenPopupDialog(dlg);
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
