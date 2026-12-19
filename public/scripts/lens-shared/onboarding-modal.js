// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Shared onboarding choice and action modals built on the native <dialog class="popup"> shell.
// Builds every DOM node through h() and textContent without HTML string parsing.

import { h } from './util.js';
import { sharedIcon } from './ui.js';
import { openNativePopupDialog, popupButton, popupIconButton } from '../lib/popup-dialog.js';
import { resolvePublicAssetUrl } from '../lib/asset-url.js';

const ONBOARDING_MODAL_CSS_ID = 'luker-lens-shared-onboarding-modal-css';

function makeTranslator(translateFn) {
    const fn = typeof translateFn === 'function'
        ? translateFn
        : (key) => globalThis.Luker?.getContext?.()?.translate?.(key) ?? String(key ?? '');
    return (key, ...values) => String(fn(key) ?? key).replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));
}

function joinClasses(...parts) {
    return parts
        .flatMap((part) => String(part || '').split(/\s+/))
        .filter(Boolean)
        .join(' ');
}

/**
 * Lazy-loads shared onboarding modal styles once per document.
 * @param {Document} [doc]
 * @returns {HTMLLinkElement[]}
 */
export function ensureOnboardingModalStyles(doc = globalThis.document) {
    const links = [];
    if (!doc?.head) return links;

    let modalLink = doc.getElementById(ONBOARDING_MODAL_CSS_ID) || doc.querySelector('link[href*="lens-shared/onboarding-modal.css"]');
    if (!modalLink) {
        modalLink = doc.createElement('link');
        modalLink.id = ONBOARDING_MODAL_CSS_ID;
        modalLink.rel = 'stylesheet';
        modalLink.href = resolvePublicAssetUrl('scripts/lens-shared/onboarding-modal.css');
        doc.head.appendChild(modalLink);
    }
    links.push(/** @type {HTMLLinkElement} */ (modalLink));

    return links;
}

function renderErrorCallout(slot, { title, message, calloutClass = '' }) {
    while (slot.firstChild) slot.removeChild(slot.firstChild);
    slot.appendChild(h('div', { class: joinClasses('lw-onb-callout is-danger', calloutClass) },
        h('span', { class: 'lw-onb-callout-icon', 'aria-hidden': 'true' }, sharedIcon('alert', { size: 16 })),
        h('div', { class: 'lw-onb-callout-content' },
            h('div', { class: 'lw-onb-callout-title', text: title }),
            h('div', { class: 'lw-onb-callout-msg', text: message }))));
}

/**
 * Displays a radio-card onboarding modal inside the unified native `<dialog class="popup">` shell.
 * @param {{
 *   title: string,
 *   intro: string,
 *   iconName?: string,
 *   iconTone?: '' | 'warn' | 'danger' | 'info',
 *   options: { value: string, title: string, description: string, recommended?: boolean }[],
 *   initialValue?: string,
 *   confirmLabel: string,
 *   laterLabel: string,
 *   errorTitle?: string,
 *   onOptionSelected?: ((value: string) => void) | null,
 *   onBeforeConfirmSync?: ((value: string) => any) | null,
 *   onConfirm?: ((value: string, syncContext?: any) => Promise<void> | void) | null,
 *   onDismiss?: (() => void) | null,
 *   host?: HTMLElement | null,
 *   translate?: ((key: string) => string) | null,
 *   win?: Window | any,
 *   dialogClass?: string,
 *   headClass?: string,
 *   titleClass?: string,
 *   bodyClass?: string,
 *   footClass?: string,
 *   cardClass?: string,
 *   calloutClass?: string,
 *   cardDataAttr?: string,
 * }} config
 * @returns {Promise<'confirmed' | 'dismissed'>}
 */
export function showChoiceOnboardingModal({
    title,
    intro,
    iconName = 'gear',
    iconTone = '',
    options = [],
    initialValue = '',
    confirmLabel,
    laterLabel,
    errorTitle = '',
    onOptionSelected = null,
    onBeforeConfirmSync = null,
    onConfirm = null,
    onDismiss = null,
    host = null,
    translate = null,
    win = globalThis.window,
    dialogClass = '',
    headClass = '',
    titleClass = '',
    bodyClass = '',
    footClass = '',
    cardClass = '',
    calloutClass = '',
    cardDataAttr = 'value',
}) {
    const targetHost = host || win?.document?.body || document.body;
    const doc = targetHost?.ownerDocument || document;
    ensureOnboardingModalStyles(doc);
    const tr = makeTranslator(translate);

    const validValues = new Set(options.map((opt) => opt.value));
    let selectedValue = validValues.has(initialValue) ? initialValue : (options[0]?.value ?? '');
    let busy = false;

    const errorSlot = h('div', { class: 'lw-onb-error' });
    const cardButtons = [];

    const updateSelection = (nextValue, focusCard = false) => {
        selectedValue = nextValue;
        for (const card of cardButtons) {
            const isSelected = card.dataset[cardDataAttr] === selectedValue;
            card.setAttribute('aria-checked', String(isSelected));
            card.tabIndex = isSelected ? 0 : -1;
            if (focusCard && isSelected) {
                card.focus({ preventScroll: true });
            }
        }
        onOptionSelected?.(selectedValue);
    };

    const radioGroup = h('div', {
        class: 'lw-onb-radio-group',
        role: 'radiogroup',
        'aria-label': title,
    }, options.map((opt) => {
        const isSelected = opt.value === selectedValue;
        const card = h('button', {
            type: 'button',
            class: joinClasses('lw-onb-card', cardClass),
            role: 'radio',
            'aria-checked': String(isSelected),
            tabIndex: isSelected ? 0 : -1,
            dataset: { [cardDataAttr]: opt.value },
            onClick: () => {
                if (busy) return;
                updateSelection(opt.value, false);
            },
            onKeydown: (event) => {
                if (busy) return;
                const currentIdx = options.findIndex((item) => item.value === opt.value);
                let nextIdx = -1;
                if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
                    nextIdx = (currentIdx + 1) % options.length;
                } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
                    nextIdx = (currentIdx - 1 + options.length) % options.length;
                } else if (event.key === 'Home') {
                    nextIdx = 0;
                } else if (event.key === 'End') {
                    nextIdx = options.length - 1;
                }
                if (nextIdx !== -1) {
                    event.preventDefault();
                    updateSelection(options[nextIdx].value, true);
                }
            },
        },
        h('div', { class: 'lw-onb-card-head' },
            h('span', { class: 'lw-onb-card-dot', 'aria-hidden': 'true' }),
            h('span', { class: 'lw-onb-card-title', text: opt.title }),
            opt.recommended ? h('span', { class: 'popup-pill is-ok', text: tr('Recommended') }) : null),
        h('p', { class: 'lw-onb-card-desc', text: opt.description }));
        cardButtons.push(card);
        return card;
    }));

    return new Promise((resolve) => {
        let dialogHandle = null;

        const setBusy = (nextBusy) => {
            busy = nextBusy;
            closeBtn.disabled = nextBusy;
            laterBtn.disabled = nextBusy;
            confirmBtn.disabled = nextBusy;
            for (const card of cardButtons) {
                card.disabled = nextBusy;
            }
        };

        const dismiss = () => {
            if (busy) return;
            if (dialogHandle?.close()) {
                onDismiss?.();
                resolve('dismissed');
            }
        };

        const onConfirmClick = () => {
            if (busy || dialogHandle?.isClosed()) return;
            while (errorSlot.firstChild) errorSlot.removeChild(errorSlot.firstChild);

            const hasSyncHook = typeof onBeforeConfirmSync === 'function';
            let syncContext;
            if (hasSyncHook) {
                try {
                    syncContext = onBeforeConfirmSync(selectedValue);
                } catch (error) {
                    renderErrorCallout(errorSlot, {
                        title: errorTitle || tr('Failed to save setting.'),
                        message: String(error?.message || error || tr('Unknown error')),
                        calloutClass,
                    });
                    return;
                }
            }
            setBusy(true);
            let result;
            try {
                if (typeof onConfirm === 'function') {
                    result = hasSyncHook ? onConfirm(selectedValue, syncContext) : onConfirm(selectedValue);
                }
            } catch (error) {
                setBusy(false);
                renderErrorCallout(errorSlot, {
                    title: errorTitle || tr('Failed to save setting.'),
                    message: String(error?.message || error || tr('Unknown error')),
                    calloutClass,
                });
                return;
            }
            Promise.resolve(result).then(() => {
                if (dialogHandle?.close()) {
                    resolve('confirmed');
                }
            }).catch((error) => {
                setBusy(false);
                renderErrorCallout(errorSlot, {
                    title: errorTitle || tr('Failed to save setting.'),
                    message: String(error?.message || error || tr('Unknown error')),
                    calloutClass,
                });
            });
        };

        const closeBtn = popupIconButton(sharedIcon('x', { size: 16 }), tr('Close'), dismiss);
        const laterBtn = popupButton(laterLabel, dismiss, { ghost: true });
        const confirmBtn = popupButton(confirmLabel, onConfirmClick, { primary: true });

        const badgeClass = joinClasses('lw-onb-head-badge', iconTone ? `is-${iconTone}` : '');
        const headerEl = h('header', { class: joinClasses('popup-head lw-onb-head', headClass) },
            h('span', { class: badgeClass, 'aria-hidden': 'true' }, sharedIcon(iconName, { size: 15 })),
            h('div', { class: 'lw-onb-head-main' },
                h('h3', { class: joinClasses('popup-title lw-onb-title', titleClass), text: title })),
            closeBtn);

        const bodyEl = h('div', { class: joinClasses('popup-scroll-body lw-onb-body', bodyClass) },
            h('p', { class: 'lw-onb-intro', text: intro }),
            radioGroup,
            errorSlot);

        const footerEl = h('footer', { class: joinClasses('popup-foot lw-onb-foot', footClass) },
            h('div', { class: 'lw-onb-foot-actions' }, laterBtn, confirmBtn));

        dialogHandle = openNativePopupDialog({
            content: [headerEl, bodyEl, footerEl],
            className: joinClasses('lw-onb-dialog', dialogClass),
            ariaLabel: title,
            host: targetHost,
            canDismiss: () => !busy,
            closeOnBackdropClick: true,
            onDismiss: dismiss,
        });
    });
}

/**
 * Displays a lightweight action onboarding modal inside the unified native `<dialog class="popup">` shell.
 * @param {{
 *   title: string,
 *   intro: string,
 *   note?: string,
 *   iconName?: string,
 *   iconTone?: '' | 'warn' | 'danger' | 'info',
 *   primaryLabel: string,
 *   secondaryLabel?: string,
 *   errorTitle?: string,
 *   onPrimary?: (() => Promise<void> | void) | null,
 *   onSecondary?: (() => Promise<void> | void) | null,
 *   onDismiss?: (() => void) | null,
 *   host?: HTMLElement | null,
 *   translate?: ((key: string) => string) | null,
 *   win?: Window | any,
 *   dialogClass?: string,
 *   calloutClass?: string,
 * }} config
 * @returns {Promise<'primary' | 'secondary' | 'dismissed'>}
 */
export function showActionOnboardingModal({
    title,
    intro,
    note = '',
    iconName = 'bell',
    iconTone = '',
    primaryLabel,
    secondaryLabel = '',
    errorTitle = '',
    onPrimary = null,
    onSecondary = null,
    onDismiss = null,
    host = null,
    translate = null,
    win = globalThis.window,
    dialogClass = '',
    calloutClass = '',
}) {
    const targetHost = host || win?.document?.body || document.body;
    const doc = targetHost?.ownerDocument || document;
    ensureOnboardingModalStyles(doc);
    const tr = makeTranslator(translate);

    let busy = false;
    const errorSlot = h('div', { class: 'lw-onb-error' });

    return new Promise((resolve) => {
        let dialogHandle = null;

        const setBusy = (nextBusy) => {
            busy = nextBusy;
            closeBtn.disabled = nextBusy;
            if (secondaryBtn) secondaryBtn.disabled = nextBusy;
            primaryBtn.disabled = nextBusy;
        };

        const dismiss = () => {
            if (busy) return;
            if (dialogHandle?.close()) {
                onDismiss?.();
                resolve('dismissed');
            }
        };

        const runAction = async (handler, outcome) => {
            if (busy || dialogHandle?.isClosed()) return;
            while (errorSlot.firstChild) errorSlot.removeChild(errorSlot.firstChild);
            setBusy(true);
            try {
                await handler?.();
                if (dialogHandle?.close()) {
                    resolve(outcome);
                }
            } catch (error) {
                setBusy(false);
                renderErrorCallout(errorSlot, {
                    title: errorTitle || tr('Failed to complete action.'),
                    message: String(error?.message || error || tr('Unknown error')),
                    calloutClass,
                });
            }
        };

        const closeBtn = popupIconButton(sharedIcon('x', { size: 16 }), tr('Close'), dismiss);
        const secondaryBtn = secondaryLabel
            ? popupButton(secondaryLabel, () => { void runAction(onSecondary, 'secondary'); }, { ghost: true })
            : null;
        const primaryBtn = popupButton(primaryLabel, () => { void runAction(onPrimary, 'primary'); }, { primary: true });

        const badgeClass = joinClasses('lw-onb-head-badge', iconTone ? `is-${iconTone}` : '');
        const headerEl = h('header', { class: 'popup-head lw-onb-head' },
            h('span', { class: badgeClass, 'aria-hidden': 'true' }, sharedIcon(iconName, { size: 15 })),
            h('div', { class: 'lw-onb-head-main' },
                h('h3', { class: 'popup-title lw-onb-title', text: title })),
            closeBtn);

        const bodyEl = h('div', { class: 'popup-scroll-body lw-onb-body' },
            h('p', { class: 'lw-onb-intro', text: intro }),
            note ? h('p', { class: 'lw-onb-note', text: note }) : null,
            errorSlot);

        const footerEl = h('footer', { class: 'popup-foot lw-onb-foot' },
            h('div', { class: 'lw-onb-foot-actions' }, secondaryBtn, primaryBtn));

        dialogHandle = openNativePopupDialog({
            content: [headerEl, bodyEl, footerEl],
            className: joinClasses('lw-onb-dialog', dialogClass),
            ariaLabel: title,
            host: targetHost,
            canDismiss: () => !busy,
            closeOnBackdropClick: true,
            onDismiss: dismiss,
        });
    });
}
