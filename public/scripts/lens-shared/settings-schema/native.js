// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Native settings renderer (public, apiVersion 1).
//
// Renders a SettingsDef into Luker's extension drawer with native classes
// (`inline-drawer`, `checkbox_label`, `menu_button`, `text_pole`) so it follows
// whatever theme is active. Layout rules:
//   1. drawer title row = name + one-line live status;
//   2. master switch on the first row;
//   3. each group gets a compact title row; `collapsed` groups fold into a
//      nested drawer;
//   4. explanations live in the `?` popup, never under a control;
//   5. complex-view entries are buttons at the bottom.

import {
    isDisabled,
    isVisible,
    readMaster,
    readState,
    readStatus,
    resolveText,
    subscribeDef,
    validateSettingsDef,
    writeField,
    writeMaster,
} from './core.js';
import { fieldChoices } from './sources.js';

const STYLE_ID = 'luker-settings-schema-native-css';
const getCtx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
const t = (text) => resolveText(text);

/** Injects the native renderer stylesheet once. */
export function ensureNativeSettingsStyles(doc = globalThis.document) {
    if (!doc?.head || doc.getElementById(STYLE_ID)) return;
    const link = doc.createElement('link');
    link.id = STYLE_ID;
    link.rel = 'stylesheet';
    link.href = new URL('./native.css', import.meta.url).href;
    doc.head.appendChild(link);
}

function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = String(value);
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat()) {
        if (child === null || child === undefined || child === false) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
}

function onActivate(node, handler) {
    node.addEventListener('click', handler);
    node.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            handler(event);
        }
    });
}

/**
 * Opens a native `?` popup with a title and paragraphs.
 * @param {string} title
 * @param {string[]} lines
 */
export async function openNativeHelp(title, lines) {
    const ctx = getCtx();
    const body = el('div', { class: 'lns-help-pop' },
        el('h3', { text: title }),
        lines.filter(Boolean).map(line => el('p', { text: line })));
    if (typeof ctx?.callGenericPopup === 'function') {
        await ctx.callGenericPopup(body, ctx.POPUP_TYPE?.TEXT ?? 1, '', { allowVerticalScrolling: true });
        return;
    }
    globalThis.alert?.([title, ...lines].join('\n\n'));
}

function helpLines(item, state) {
    const lines = [];
    const help = resolveText(item.help, state);
    if (help) lines.push(...help.split(/\n{2,}/));
    const live = typeof item.describe === 'function' ? resolveText(item.describe, state) : '';
    if (live) lines.push(live);
    return lines;
}

function helpButton(title, getLines) {
    const btn = el('i', {
        class: 'fa-solid fa-circle-question lns-help',
        role: 'button',
        tabindex: '0',
        title: t('Explain'),
        'aria-label': t('Explain'),
    });
    onActivate(btn, (event) => {
        event.preventDefault();
        event.stopPropagation();
        void openNativeHelp(title, getLines());
    });
    return btn;
}

function reportError(err) {
    console.error('[settings-schema/native] write failed', err);
    globalThis.toastr?.error?.(String(err?.message || err));
}

function buildField(def, field, group, getState) {
    const state = getState();
    const label = resolveText(field.label, state);
    const desc = el('span', { class: 'lns-desc' });
    const hasHelp = field.help !== undefined || typeof field.describe === 'function';
    const help = hasHelp ? helpButton(label, () => helpLines(field, getState())) : null;
    const row = el('div', { class: `lns-field lns-type-${field.type}`, dataset: { fieldKey: field.key || '' } });
    const head = () => el('div', { class: 'lns-head' }, el('span', { class: 'lns-label', text: label }), desc, help);
    let control = null;
    let update = () => {};
    let destroy = () => {};
    const commit = (raw) => writeField(field, def.store, raw).catch(reportError);

    if (field.type === 'toggle') {
        const input = el('input', { type: 'checkbox' });
        input.addEventListener('change', () => commit(input.checked));
        row.append(el('label', { class: 'checkbox_label lns-toggle' }, input, el('span', { class: 'lns-label', text: label }), desc), help);
        control = input;
        update = (s) => { input.checked = Boolean(s[field.key]); };
    } else if (field.type === 'segment') {
        const box = el('div', { class: 'lns-seg', role: 'group', 'aria-label': label });
        row.append(head(), box);
        control = box;
        update = (s, disabled) => {
            box.classList.toggle('is-disabled', disabled);
            box.replaceChildren(...fieldChoices(field, s).map(opt => {
                const active = String(opt.value) === String(s[field.key]);
                const b = el('div', {
                    class: `menu_button lns-seg-btn${active ? ' is-active' : ''}`,
                    role: 'button',
                    tabindex: disabled ? '-1' : '0',
                    'aria-pressed': String(active),
                    text: opt.label,
                });
                onActivate(b, () => { if (!active && !disabled) commit(opt.value); });
                return b;
            }));
        };
    } else if (['select', 'preset-ref', 'connection-profile'].includes(field.type)) {
        const select = el('select', { class: 'text_pole lns-select', 'aria-label': label });
        select.addEventListener('change', () => commit(select.value));
        row.append(head(), select);
        control = select;
        update = (s, disabled) => {
            const choices = fieldChoices(field, s);
            const sig = JSON.stringify(choices);
            if (select.dataset.sig !== sig) {
                select.replaceChildren(...choices.map(o => el('option', { value: String(o.value), text: o.label })));
                select.dataset.sig = sig;
            }
            if (document.activeElement !== select) select.value = String(s[field.key] ?? '');
            select.disabled = disabled;
        };
    } else if (field.type === 'number' || field.type === 'slider') {
        const num = el('input', {
            type: 'number',
            class: 'text_pole lns-number',
            min: field.min,
            max: field.max,
            step: field.step ?? 1,
            'aria-label': label,
        });
        const range = field.type === 'slider'
            ? el('input', { type: 'range', class: 'lns-range', min: field.min, max: field.max, step: field.step ?? 1, 'aria-label': label })
            : null;
        num.addEventListener('change', () => commit(num.value));
        range?.addEventListener('input', () => { num.value = range.value; });
        range?.addEventListener('change', () => commit(range.value));
        row.classList.add('lns-inline');
        row.append(head(), el('div', { class: 'lns-numrow' }, range, num));
        control = num;
        update = (s, disabled) => {
            const value = s[field.key] ?? '';
            if (document.activeElement !== num) num.value = String(value);
            if (range && document.activeElement !== range) range.value = String(value);
            num.disabled = disabled;
            if (range) range.disabled = disabled;
        };
    } else if (field.type === 'text' || field.type === 'textarea') {
        const placeholder = resolveText(field.placeholder) || null;
        const input = field.type === 'textarea'
            ? el('textarea', { class: 'text_pole lns-textarea', rows: field.rows ?? 4, placeholder, 'aria-label': label })
            : el('input', { type: 'text', class: 'text_pole lns-text', placeholder, 'aria-label': label });
        input.addEventListener('change', () => commit(input.value));
        row.append(head(), input);
        control = input;
        update = (s, disabled) => {
            if (document.activeElement !== input) input.value = String(s[field.key] ?? '');
            input.disabled = disabled;
        };
    } else if (field.type === 'button') {
        const btn = el('div', { class: 'menu_button lns-button', role: 'button', tabindex: '0', text: label });
        let busy = false;
        onActivate(btn, async () => {
            if (busy || btn.classList.contains('disabled')) return;
            busy = true;
            btn.classList.add('disabled');
            try {
                await field.run({ store: def.store, state: getState() });
            } catch (err) {
                reportError(err);
            } finally {
                busy = false;
                btn.classList.remove('disabled');
            }
        });
        row.append(el('div', { class: 'lns-head lns-button-row' }, btn, desc, help));
        control = btn;
        update = (_s, disabled) => { btn.classList.toggle('disabled', disabled); };
    } else if (field.type === 'custom') {
        const host = el('div', { class: 'lns-custom' });
        if (label) row.append(head());
        row.append(host);
        let mounted = null;
        try {
            mounted = field.mount(host, { store: def.store, state: getState, renderer: 'native' });
        } catch (err) {
            console.error(`[settings-schema/native] ${def.id}: custom field mount failed`, err);
        }
        update = (s) => {
            if (mounted && typeof mounted.update === 'function') mounted.update(s);
        };
        destroy = () => {
            try {
                if (typeof mounted === 'function') mounted();
                else mounted?.destroy?.();
            } catch (err) {
                console.warn('[settings-schema/native] custom field unmount failed', err);
            }
        };
    }

    return {
        row,
        refresh(s) {
            const visible = isVisible(field, s, { group });
            row.hidden = !visible;
            if (!visible) return;
            const disabled = isDisabled(field, s);
            row.classList.toggle('is-disabled', disabled);
            if (control && 'disabled' in control && field.type === 'toggle') control.disabled = disabled;
            update(s, disabled);
            desc.textContent = typeof field.describe === 'function' ? resolveText(field.describe, s) : '';
        },
        destroy,
    };
}

/**
 * Renders the full native settings UI for a declaration.
 * Returns `null` (and logs) when the declaration is invalid or the host is missing.
 * @param {import('./core.js').SettingsDef} def
 * @param {HTMLElement|string} host Container element or selector (e.g. `'#extensions_settings2'`).
 * @param {{ id?: string, open?: boolean }} [options]
 * @returns {{ el: HTMLElement, refresh: () => void, destroy: () => void } | null}
 */
export function renderNativeSettings(def, host, { id = '', open = false } = {}) {
    const { ok, errors } = validateSettingsDef(def);
    if (!ok) {
        console.error(`[settings-schema/native] invalid settings declaration "${def?.id}":`, errors);
        return null;
    }
    const target = typeof host === 'string' ? document.querySelector(host) : host;
    if (!target) return null;
    ensureNativeSettingsStyles();
    const blockId = id || `${def.id}_native_settings`;
    document.getElementById(blockId)?.remove();

    let state = readState(def);
    const getState = () => state;
    const statusEl = el('span', { class: 'lns-status' });
    const content = el('div', { class: 'inline-drawer-content lns-content' });
    const parts = [];

    let masterInput = null;
    if (def.master) {
        masterInput = el('input', { type: 'checkbox' });
        masterInput.addEventListener('change', () => {
            writeMaster(def, masterInput.checked).catch(reportError);
        });
        content.append(el('label', { class: 'checkbox_label lns-master' }, masterInput, el('span', { text: resolveText(def.master.label, state) })));
    }

    const groupViews = [];
    for (const group of def.groups) {
        const fields = group.fields.map(field => buildField(def, field, group, getState));
        parts.push(...fields);
        const groupTitle = resolveText(group.title, state);
        const groupDesc = el('span', { class: 'lns-desc' });
        const hasHelp = group.help !== undefined || typeof group.describe === 'function';
        const help = hasHelp ? helpButton(groupTitle, () => helpLines(group, getState())) : null;
        let node;
        if (group.collapsed) {
            node = el('div', { class: 'inline-drawer lns-group lns-group-collapsed', dataset: { groupId: group.id } },
                el('div', { class: 'inline-drawer-toggle inline-drawer-header lns-group-head' },
                    el('span', { class: 'lns-group-title', text: groupTitle }), groupDesc, help,
                    el('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
                el('div', { class: 'inline-drawer-content lns-group-body' }, fields.map(f => f.row)));
        } else {
            node = el('div', { class: 'lns-group', dataset: { groupId: group.id } },
                def.groups.length > 1 ? el('div', { class: 'lns-group-head' }, el('span', { class: 'lns-group-title', text: groupTitle }), groupDesc, help) : null,
                el('div', { class: 'lns-group-body' }, fields.map(f => f.row)));
        }
        content.append(node);
        groupViews.push({ group, node, groupDesc, fields });
    }

    const usableLinks = (def.links || []).filter(link => typeof link.run === 'function');
    if (usableLinks.length) {
        const row = el('div', { class: 'lns-links' });
        for (const link of usableLinks) {
            const btn = el('div', { class: 'menu_button menu_button_icon lns-link', role: 'button', tabindex: '0' },
                link.icon ? el('i', { class: `fa-solid fa-${link.icon}`, 'aria-hidden': 'true' }) : null,
                el('span', { text: resolveText(link.label, state) }));
            onActivate(btn, () => {
                try {
                    const res = link.run({ renderer: 'native' });
                    if (res && typeof res.catch === 'function') res.catch(reportError);
                } catch (err) {
                    reportError(err);
                }
            });
            row.append(btn);
        }
        content.append(row);
    }

    const drawer = el('div', { class: 'inline-drawer' },
        el('div', { class: 'inline-drawer-toggle inline-drawer-header lns-header' },
            el('b', { class: 'lns-title', text: resolveText(def.title, state) }),
            statusEl,
            el('div', { class: `inline-drawer-icon fa-solid fa-circle-chevron-down ${open ? 'up' : 'down'}` })),
        content);
    if (open) content.style.display = 'block';
    const block = el('div', { id: blockId, class: 'extension_settings lns-root', dataset: { settingsId: def.id } }, drawer);
    target.append(block);

    function refresh() {
        state = readState(def);
        statusEl.textContent = readStatus(def, state);
        if (masterInput) masterInput.checked = Boolean(readMaster(def));
        for (const view of groupViews) {
            const visible = isVisible(view.group, state);
            view.node.hidden = !visible;
            if (!visible) continue;
            view.groupDesc.textContent = typeof view.group.describe === 'function' ? resolveText(view.group.describe, state) : '';
            for (const f of view.fields) f.refresh(state);
        }
    }

    const unsubscribe = subscribeDef(def, refresh);
    refresh();
    return {
        el: block,
        refresh,
        destroy() {
            unsubscribe();
            for (const f of parts) f.destroy();
            block.remove();
        },
    };
}

/**
 * Renders the one-line native entry used while the Workbench hosts the
 * settings: title, live status and an "Open in Workbench" button.
 * @param {import('./core.js').SettingsDef} def
 * @param {HTMLElement|string} host
 * @param {{ id?: string, onOpen: () => any }} options
 * @returns {{ el: HTMLElement, refresh: () => void, destroy: () => void } | null}
 */
export function renderNativeEntry(def, host, { id = '', onOpen }) {
    const target = typeof host === 'string' ? document.querySelector(host) : host;
    if (!target || !def) return null;
    ensureNativeSettingsStyles();
    const blockId = id || `${def.id}_native_settings`;
    document.getElementById(blockId)?.remove();
    const statusEl = el('span', { class: 'lns-status' });
    const btn = el('div', { class: 'menu_button menu_button_icon lns-open-wb', role: 'button', tabindex: '0', title: t('Open in Workbench') },
        el('i', { class: 'fa-solid fa-table-columns', 'aria-hidden': 'true' }),
        el('span', { text: t('Open in Workbench') }));
    onActivate(btn, (event) => {
        event.preventDefault();
        event.stopPropagation();
        try {
            const res = onOpen?.();
            if (res && typeof res.catch === 'function') res.catch(reportError);
        } catch (err) {
            reportError(err);
        }
    });
    const row = el('div', { class: 'lns-entry' },
        el('b', { class: 'lns-title', text: resolveText(def.title) }),
        statusEl,
        btn);
    const block = el('div', { id: blockId, class: 'extension_settings lns-root lns-root-entry', dataset: { settingsId: def.id } }, row);
    target.append(block);
    const refresh = () => {
        statusEl.textContent = readStatus(def, readState(def));
    };
    const unsubscribe = subscribeDef(def, refresh);
    refresh();
    return {
        el: block,
        refresh,
        destroy() {
            unsubscribe();
            block.remove();
        },
    };
}
