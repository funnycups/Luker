// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Small building blocks shared by workbench pages, built on top of lens-shared/ui.js.

import { i18n } from '../i18n.js';
import { h } from '../../../lens-shared/util.js';
import {
    button as sharedButton,
    iconButton as sharedIconButton,
    checkRow as sharedCheckRow,
    segmented as sharedSegmented,
    selectInput,
    confirmDialog,
    promptDialog,
} from '../../../lens-shared/ui.js';
import { icon } from '../icons.js';

export { confirmDialog, promptDialog };

const TONE_KEYS = {
    memory: 'Memory graph',
    orch: 'Orchestration',
    preset: 'Preset',
    card: 'Character card',
    world: 'World book',
    sd: 'Image Generation',
};

export function toneLabel(tone) {
    const key = TONE_KEYS[tone];
    return key ? i18n(key) : String(tone ?? '');
}

export function getTones() {
    return Object.fromEntries(Object.entries(TONE_KEYS).map(([k, v]) => [k, i18n(v)]));
}

export function iconButton(name, label, onClick, { className = '', disabled = false, pressed, size = 16 } = {}) {
    return sharedIconButton(name, label, onClick, { className, disabled, pressed, size, renderIcon: icon });
}

export function button(label, onClick, {
    iconName = '',
    className = '',
    primary = false,
    danger = false,
    ghost = false,
    small = false,
    disabled = false,
    title = '',
    ariaLabel = '',
} = {}) {
    return sharedButton(label, onClick, {
        iconName,
        className,
        primary,
        danger,
        ghost,
        small,
        disabled,
        title,
        ariaLabel,
        renderIcon: icon,
    });
}

/**
 * Small action row under a chat message.
 * items: { iconName, label, onClick, disabled?, done? }
 */
export function msgActions(items) {
    return h('div', { class: 'wb-msg-acts' }, items.filter(Boolean).map((it) => {
        const label = h('span', { text: it.label });
        const btn = h('button', {
            type: 'button',
            class: 'wb-msg-act',
            title: it.title || it.label,
            disabled: it.disabled,
            onClick: async () => {
                const ok = await it.onClick();
                if (it.done && ok !== false) {
                    label.textContent = it.done;
                    btn.classList.add('is-done');
                    setTimeout(() => { label.textContent = it.label; btn.classList.remove('is-done'); }, 1400);
                }
            },
        }, icon(it.iconName, { size: 13 }), label);
        return btn;
    }));
}

export function link(label, onClick, { iconName = '' } = {}) {
    return h('button', { type: 'button', class: 'wb-link', onClick }, iconName ? icon(iconName, { size: 12 }) : null, h('span', { text: label }));
}

/** Coloured square for a workbench (memory / orch / preset / card / …). */
export function dot(tone) {
    return h('span', { class: 'wb-dot', style: { '--tone': `var(--wb-t-${tone})` }, 'aria-hidden': 'true' });
}

export function pillTag(text, kind = '') {
    return h('span', { class: `lw-pilltag ${kind ? `is-${kind}` : ''}`.trim(), text });
}

/** Whole row toggles; never a native checkbox. */
export function checkRow({ checked, label = '', note = '', onChange, disabled = false, ariaLabel = '', className = '' }) {
    return sharedCheckRow({ checked, label, note, onChange, disabled, ariaLabel, className, renderIcon: icon });
}

/**
 * @param {{ value: string, label: string, tone?: string, iconName?: string, disabled?: boolean, hidden?: boolean, title?: string }[]} options
 */
export function segmented(options, value, onChange, { ariaLabel = '', className = '' } = {}) {
    return sharedSegmented(options, value, onChange, { ariaLabel, className, renderIcon: icon });
}

/** Unified luker-select with plain-text options. `follow` greys it out when the first option is picked. */
export function select(options, value, onChange, {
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
} = {}) {
    return selectInput(options, value, onChange, {
        ariaLabel,
        follow,
        className,
        disabled,
        dataset,
        searchable,
        allowClear,
        placeholder,
        searchPlaceholder,
        emptyText,
        dropdownClassName,
        translate: i18n,
    });
}

/**
 * Renders the top 4-tab navigation strip and Advanced mode switch shown when
 * Workbench is running in Simple mode (`chrome === 'full'`).
 *
 * @param {{ activeTab: string, onSelectTab: (tabId: string) => void, onSwitchAdvanced: () => void }} options
 */
export function simpleNavBar({ activeTab = 'simple', onSelectTab, onSwitchAdvanced }) {
    const tabs = [
        { id: 'simple', label: i18n('Quick Setup'), iconName: 'home' },
        { id: 'ask', label: i18n('Q&A'), iconName: 'ask' },
        { id: 'hist', label: i18n('Change history'), shortLabel: i18n('History'), iconName: 'history' },
        { id: 'api', label: i18n('API & Presets'), shortLabel: i18n('API'), iconName: 'plug' },
    ];

    const seg = h('div', {
        class: 'lw-seg wb-sh-nav-seg',
        role: 'group',
        'aria-label': i18n('Workbench'),
    }, tabs.map((tab) => {
        const isActive = activeTab === tab.id;
        return h('button', {
            type: 'button',
            class: `lw-seg-btn ${tab.shortLabel ? 'has-short-label' : ''}`.trim(),
            dataset: { simpleTab: tab.id },
            'aria-pressed': String(isActive),
            title: tab.label,
            onClick: () => { if (!isActive) onSelectTab?.(tab.id); },
        },
        icon(tab.iconName, { size: 14 }),
        h('span', { class: 'lw-seg-label', text: tab.label }),
        tab.shortLabel ? h('span', { class: 'lw-seg-label-short', text: tab.shortLabel }) : null);
    }));

    const advBtn = button(i18n('Advanced mode'), () => onSwitchAdvanced?.(), {
        iconName: 'gear',
        ghost: true,
        small: true,
        className: 'wb-sh-adv-btn',
    });
    advBtn.dataset.switchUiMode = 'advanced';

    return [
        h('nav', { class: 'wb-sh-nav', 'aria-label': i18n('Workbench') }, seg),
        advBtn,
    ];
}

export function sectionTitle(text, extra = null) {
    return h('div', { class: 'wb-sec-title' }, h('span', { text }), extra);
}

export function loading(text = i18n('Reading data…')) {
    return h('div', { class: 'wb-loading' }, h('span', { class: 'wb-spinner', 'aria-hidden': 'true' }), h('span', { text }));
}

function detectHelpDialogTheme(doc = globalThis.document) {
    const host = doc?.querySelector?.('.wbench[data-theme]');
    const raw = host?.getAttribute?.('data-theme');
    if (raw === 'light' || raw === 'dark') return raw;
    return globalThis.matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark';
}

/**
 * 精致紧凑的 `?` 帮助按钮：点击后弹出原生 `<dialog>` 展示新手说明，消除标题下和控件下的冗余小字堆砌。
 * @param {string | (() => string)} title
 * @param {Array<string | { label?: string, text: string }> | (() => Array<string | { label?: string, text: string }>)} items
 */
export function helpButton(title, items) {
    const resolveTitle = () => (typeof title === 'function' ? title() : String(title || ''));
    const resolveItems = () => {
        const raw = typeof items === 'function' ? items() : items;
        return Array.isArray(raw) ? raw.filter(Boolean) : [];
    };

    const initialLabel = resolveTitle();
    return h('button', {
        type: 'button',
        class: 'wb-help-btn',
        'aria-label': initialLabel,
        title: initialLabel,
        onClick: (event) => {
            event.stopPropagation();
            const triggerEl = event.currentTarget;
            const doc = triggerEl?.ownerDocument || globalThis.document;
            if (!doc?.body) return;

            for (const existing of doc.querySelectorAll('dialog.wb-help-dialog')) {
                try {
                    if (typeof existing.close === 'function' && existing.open) existing.close();
                } catch { /* ignore */ }
                existing.remove();
            }

            const dlgTitle = resolveTitle();
            const listItems = resolveItems();
            const dlg = h('dialog', {
                class: 'wb-help-dialog lw-surface',
                dataset: { theme: detectHelpDialogTheme(doc) },
                'aria-label': dlgTitle,
            });

            let closed = false;
            const close = ({ restoreFocus = true } = {}) => {
                if (closed) return;
                closed = true;
                try {
                    if (typeof dlg.close === 'function' && dlg.open) dlg.close();
                } catch { /* ignore */ }
                dlg.remove();
                if (restoreFocus && triggerEl?.isConnected && typeof triggerEl.focus === 'function') {
                    try {
                        triggerEl.focus({ preventScroll: true });
                    } catch {
                        triggerEl.focus();
                    }
                }
            };

            const closeBtn = iconButton('x', i18n('Close'), () => close(), {
                className: 'wb-help-close',
                size: 15,
            });

            const head = h('header', { class: 'wb-help-head' },
                h('div', { class: 'wb-help-title-wrap' },
                    h('span', { class: 'wb-help-mark', 'aria-hidden': 'true' }, icon('info', { size: 15 })),
                    h('h3', { class: 'wb-help-title', text: dlgTitle })),
                closeBtn);

            const body = h('ul', { class: 'wb-help-list' }, listItems.map((entry) => {
                if (typeof entry === 'string') {
                    return h('li', { class: 'wb-help-item' }, h('span', { class: 'wb-help-text', text: entry }));
                }
                return h('li', { class: 'wb-help-item' },
                    entry.label ? h('b', { class: 'wb-help-label', text: entry.label }) : null,
                    h('span', { class: 'wb-help-text', text: String(entry.text || '') }));
            }));

            dlg.append(head, body);
            dlg.addEventListener('click', (e) => {
                if (e.target === dlg) close();
            });
            dlg.addEventListener('cancel', (e) => {
                e.preventDefault();
                close();
            });
            dlg.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    close();
                }
            });

            doc.body.appendChild(dlg);
            if (typeof dlg.showModal === 'function') {
                try {
                    dlg.showModal();
                } catch {
                    dlg.setAttribute('open', '');
                }
            } else {
                dlg.setAttribute('open', '');
            }
            if (typeof closeBtn?.focus === 'function') {
                try {
                    closeBtn.focus({ preventScroll: true });
                } catch {
                    closeBtn.focus();
                }
            }
        },
    }, '?');
}
