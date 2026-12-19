// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Shared .lw-dialog modal lifecycle and onboarding choice/action modals.
// Builds every DOM node through h() and textContent without HTML string parsing.

import { h } from './util.js';
import { button, iconButton, sharedIcon } from './ui.js';
import { fitToViewport } from './viewport.js';
import { loadPrefs } from './prefs.js';
import { resolvePublicAssetUrl } from '../lib/asset-url.js';

const TOKENS_CSS_ID = 'luker-lens-shared-tokens-css';
const ONBOARDING_MODAL_CSS_ID = 'luker-lens-shared-onboarding-modal-css';
const FOCUSABLE_SELECTOR = 'button:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"]):not([disabled])';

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
 * Lazy-loads lens-shared tokens and shared onboarding modal styles once per document.
 * @param {Document} [doc]
 * @returns {HTMLLinkElement[]}
 */
export function ensureOnboardingModalStyles(doc = globalThis.document) {
    const links = [];
    if (!doc?.head) return links;

    let tokensLink = doc.getElementById(TOKENS_CSS_ID) || doc.querySelector('link[href*="lens-shared/tokens.css"]');
    if (!tokensLink) {
        tokensLink = doc.createElement('link');
        tokensLink.id = TOKENS_CSS_ID;
        tokensLink.rel = 'stylesheet';
        tokensLink.href = resolvePublicAssetUrl('scripts/lens-shared/tokens.css');
        doc.head.appendChild(tokensLink);
    }
    links.push(/** @type {HTMLLinkElement} */ (tokensLink));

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

/**
 * Resolves the light/dark theme matching Workbench preferences and page theme.
 * @param {Window | any} [win]
 * @returns {'light' | 'dark'}
 */
export function resolveOnboardingTheme(win = globalThis.window) {
    const prefs = loadPrefs();
    if (prefs.theme === 'light' || prefs.theme === 'dark') {
        return prefs.theme;
    }
    const docTheme = win?.document?.documentElement?.dataset?.theme ?? globalThis.document?.documentElement?.dataset?.theme;
    if (docTheme === 'light' || docTheme === 'dark') {
        return docTheme;
    }
    const matchMedia = win?.matchMedia ?? globalThis.matchMedia;
    return matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark';
}

/**
 * Manages modal mount, focus trap, Escape/backdrop dismissal, viewport fitting, and focus return.
 * @param {{
 *   doc: Document,
 *   host: HTMLElement,
 *   backdrop: HTMLElement,
 *   panel: HTMLElement,
 *   styleLinks?: HTMLLinkElement[],
 *   canDismiss?: () => boolean,
 *   onCleanup?: (() => void) | null,
 * }} options
 */
export function createDialogLifecycle({
    doc,
    host,
    backdrop,
    panel,
    styleLinks = [],
    canDismiss = () => true,
    onCleanup = null,
}) {
    const returnFocus = doc.activeElement;
    let settled = false;
    let viewportFit = null;
    const pendingStyleCleanups = [];
    let onEscape = null;

    const cleanup = () => {
        if (settled) return false;
        settled = true;
        for (const fn of pendingStyleCleanups) fn();
        pendingStyleCleanups.length = 0;
        viewportFit?.destroy();
        viewportFit = null;
        doc.removeEventListener('keydown', onDocumentKeydown, true);
        onCleanup?.();
        backdrop.remove();
        if (returnFocus?.isConnected && typeof /** @type {HTMLElement} */ (returnFocus).focus === 'function') {
            /** @type {HTMLElement} */ (returnFocus).focus({ preventScroll: true });
        }
        return true;
    };

    const onDocumentKeydown = (event) => {
        if (event.key === 'Escape') {
            if (!canDismiss()) {
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            onEscape?.();
            return;
        }
        if (event.key === 'Tab') {
            const focusables = Array.from(panel.querySelectorAll(FOCUSABLE_SELECTOR));
            if (focusables.length === 0) {
                event.preventDefault();
                panel.focus({ preventScroll: true });
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = doc.activeElement;
            if (event.shiftKey) {
                if (active === first || !panel.contains(active) || active === panel) {
                    event.preventDefault();
                    event.stopPropagation();
                    /** @type {HTMLElement} */ (last).focus({ preventScroll: true });
                }
            } else if (active === last || !panel.contains(active) || active === panel) {
                event.preventDefault();
                event.stopPropagation();
                /** @type {HTMLElement} */ (first).focus({ preventScroll: true });
            }
        }
    };

    backdrop.addEventListener('mousedown', (event) => {
        if (event.target === backdrop && canDismiss()) {
            onEscape?.();
        }
    });

    const mount = (escapeHandler) => {
        onEscape = escapeHandler;
        doc.addEventListener('keydown', onDocumentKeydown, true);
        host.appendChild(backdrop);
        if (host === doc.body) {
            backdrop.style.position = 'fixed';
            viewportFit = fitToViewport(backdrop, { resetAnimation: false });
            for (const link of styleLinks) {
                if (!link.sheet) {
                    const onLoad = () => viewportFit?.refresh();
                    link.addEventListener('load', onLoad, { once: true });
                    pendingStyleCleanups.push(() => link.removeEventListener('load', onLoad));
                }
            }
        }
        globalThis.requestAnimationFrame?.(() => {
            if (!settled && !panel.contains(doc.activeElement)) {
                panel.focus({ preventScroll: true });
            }
        });
    };

    return {
        mount,
        cleanup,
        isSettled: () => settled,
    };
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
 * Displays a radio-card onboarding modal matching the Update Channel design.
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
 *   styleLinks?: HTMLLinkElement[] | null,
 *   backdropClass?: string,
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
    styleLinks = null,
    backdropClass = '',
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
    const resolvedStyleLinks = [
        ...ensureOnboardingModalStyles(doc),
        ...(Array.isArray(styleLinks) ? styleLinks : []),
    ];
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
            opt.recommended ? h('span', { class: 'lw-pilltag is-ok', text: tr('Recommended') }) : null),
        h('p', { class: 'lw-onb-card-desc', text: opt.description }));
        cardButtons.push(card);
        return card;
    }));

    return new Promise((resolve) => {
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
            if (lifecycle.cleanup()) {
                onDismiss?.();
                resolve('dismissed');
            }
        };

        const onConfirmClick = () => {
            if (busy || lifecycle.isSettled()) return;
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
                if (lifecycle.cleanup()) {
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

        const closeBtn = iconButton('x', tr('Close'), dismiss);
        const laterBtn = button(laterLabel, dismiss, { ghost: true });
        const confirmBtn = button(confirmLabel, onConfirmClick, { primary: true });

        const badgeClass = joinClasses('lw-onb-head-badge', iconTone ? `is-${iconTone}` : '');
        const panel = h('div', {
            class: joinClasses('lw-dialog lw-onb-dialog', dialogClass),
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': title,
            tabIndex: -1,
        },
        h('header', { class: joinClasses('lw-dialog-head lw-onb-head', headClass) },
            h('span', { class: badgeClass, 'aria-hidden': 'true' }, sharedIcon(iconName, { size: 15 })),
            h('div', { class: 'lw-onb-head-main' },
                h('h3', { class: joinClasses('lw-dialog-title lw-onb-title', titleClass), text: title })),
            closeBtn),
        h('div', { class: joinClasses('lw-dialog-body lw-onb-body', bodyClass) },
            h('p', { class: 'lw-onb-intro', text: intro }),
            radioGroup,
            errorSlot),
        h('footer', { class: joinClasses('lw-dialog-foot lw-onb-foot', footClass) },
            h('div', { class: 'lw-onb-foot-actions' }, laterBtn, confirmBtn)));

        const backdrop = h('div', {
            class: joinClasses('lw-dialog-backdrop lw-surface lw-onb-backdrop', backdropClass),
            dataset: { theme: resolveOnboardingTheme(win) },
        }, panel);

        const lifecycle = createDialogLifecycle({
            doc,
            host: targetHost,
            backdrop,
            panel,
            styleLinks: resolvedStyleLinks,
            canDismiss: () => !busy,
        });
        lifecycle.mount(dismiss);
    });
}

/**
 * Displays a lightweight action onboarding modal (no radio cards) using shared .lw-dialog chrome.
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
 *   styleLinks?: HTMLLinkElement[] | null,
 *   backdropClass?: string,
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
    styleLinks = null,
    backdropClass = '',
    dialogClass = '',
    calloutClass = '',
}) {
    const targetHost = host || win?.document?.body || document.body;
    const doc = targetHost?.ownerDocument || document;
    const resolvedStyleLinks = [
        ...ensureOnboardingModalStyles(doc),
        ...(Array.isArray(styleLinks) ? styleLinks : []),
    ];
    const tr = makeTranslator(translate);

    let busy = false;
    const errorSlot = h('div', { class: 'lw-onb-error' });

    return new Promise((resolve) => {
        const setBusy = (nextBusy) => {
            busy = nextBusy;
            closeBtn.disabled = nextBusy;
            if (secondaryBtn) secondaryBtn.disabled = nextBusy;
            primaryBtn.disabled = nextBusy;
        };

        const dismiss = () => {
            if (busy) return;
            if (lifecycle.cleanup()) {
                onDismiss?.();
                resolve('dismissed');
            }
        };

        const runAction = async (handler, outcome) => {
            if (busy || lifecycle.isSettled()) return;
            while (errorSlot.firstChild) errorSlot.removeChild(errorSlot.firstChild);
            setBusy(true);
            try {
                await handler?.();
                if (lifecycle.cleanup()) {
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

        const closeBtn = iconButton('x', tr('Close'), dismiss);
        const secondaryBtn = secondaryLabel
            ? button(secondaryLabel, () => { void runAction(onSecondary, 'secondary'); }, { ghost: true })
            : null;
        const primaryBtn = button(primaryLabel, () => { void runAction(onPrimary, 'primary'); }, { primary: true });

        const badgeClass = joinClasses('lw-onb-head-badge', iconTone ? `is-${iconTone}` : '');
        const panel = h('div', {
            class: joinClasses('lw-dialog lw-onb-dialog', dialogClass),
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': title,
            tabIndex: -1,
        },
        h('header', { class: 'lw-dialog-head lw-onb-head' },
            h('span', { class: badgeClass, 'aria-hidden': 'true' }, sharedIcon(iconName, { size: 15 })),
            h('div', { class: 'lw-onb-head-main' },
                h('h3', { class: 'lw-dialog-title lw-onb-title', text: title })),
            closeBtn),
        h('div', { class: 'lw-dialog-body lw-onb-body' },
            h('p', { class: 'lw-onb-intro', text: intro }),
            note ? h('p', { class: 'lw-onb-note', text: note }) : null,
            errorSlot),
        h('footer', { class: 'lw-dialog-foot lw-onb-foot' },
            h('div', { class: 'lw-onb-foot-actions' }, secondaryBtn, primaryBtn)));

        const backdrop = h('div', {
            class: joinClasses('lw-dialog-backdrop lw-surface lw-onb-backdrop', backdropClass),
            dataset: { theme: resolveOnboardingTheme(win) },
        }, panel);

        const lifecycle = createDialogLifecycle({
            doc,
            host: targetHost,
            backdrop,
            panel,
            styleLinks: resolvedStyleLinks,
            canDismiss: () => !busy,
        });
        lifecycle.mount(dismiss);
    });
}
