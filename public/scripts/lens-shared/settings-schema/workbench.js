// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench settings renderer (public, apiVersion 1).
//
// Renders a SettingsDef with the shared Lens controls (`lw-*`) inside a
// Workbench page. Uses the same validation, state and visibility rules as the
// native renderer (./core.js), so both surfaces behave identically. The host
// page injects its own `helpButton` so `?` popups match the Workbench.

import { h } from '../util.js';
import { button, segmented, selectInput, switchControl } from '../ui.js';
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

const STYLE_ID = 'luker-settings-schema-workbench-css';

/** Injects the Workbench renderer stylesheet once. */
export function ensureWorkbenchSettingsStyles(doc = globalThis.document) {
    if (!doc?.head || doc.getElementById(STYLE_ID)) return;
    const link = doc.createElement('link');
    link.id = STYLE_ID;
    link.rel = 'stylesheet';
    link.href = new URL('./workbench.css', import.meta.url).href;
    doc.head.appendChild(link);
}

function defaultHelpButton(title, getItems) {
    return h('button', {
        type: 'button',
        class: 'lss-help',
        title: resolveText('Explain'),
        'aria-label': resolveText('Explain'),
        onClick: (event) => {
            event.stopPropagation();
            globalThis.alert?.([title, ...getItems()].join('\n\n'));
        },
    }, '?');
}

function helpItems(item, state) {
    const lines = [];
    const help = resolveText(item.help, state);
    if (help) lines.push(...help.split(/\n{2,}/));
    const live = typeof item.describe === 'function' ? resolveText(item.describe, state) : '';
    if (live) lines.push(live);
    return lines;
}

function reportError(toast, err) {
    console.error('[settings-schema/workbench] write failed', err);
    if (typeof toast === 'function') toast(String(err?.message || err), { error: true });
    else globalThis.toastr?.error?.(String(err?.message || err));
}

/**
 * Renders a declaration inside a Workbench surface.
 * @param {import('./core.js').SettingsDef} def
 * @param {HTMLElement} host
 * @param {{
 *   helpButton?: (title: string, items: () => string[]) => Node,
 *   simpleOnly?: boolean,
 *   openLink?: (link: import('./core.js').SettingsLink) => any,
 *   toast?: (message: string, opts?: { error?: boolean }) => void,
 *   showHeader?: boolean,
 * }} [options]
 * @returns {{ el: HTMLElement, refresh: () => void, destroy: () => void } | null}
 */
export function renderWorkbenchSettings(def, host, {
    helpButton = defaultHelpButton,
    simpleOnly = false,
    openLink = null,
    toast = null,
    showHeader = true,
} = {}) {
    const { ok, errors } = validateSettingsDef(def);
    if (!ok) {
        console.error(`[settings-schema/workbench] invalid settings declaration "${def?.id}":`, errors);
        return null;
    }
    if (!host) return null;
    ensureWorkbenchSettingsStyles(host.ownerDocument || globalThis.document);

    let state = readState(def);
    const getState = () => state;
    const commit = (field, raw) => writeField(field, def.store, raw).catch(err => reportError(toast, err));
    const views = [];
    const cleanups = [];
    const statusEl = h('span', { class: 'lss-status' });
    const masterCtl = def.master ? h('div', { class: 'lss-master' }) : null;

    function fieldView(field, group) {
        const label = resolveText(field.label, state);
        const desc = h('span', { class: 'lss-desc' });
        const hasHelp = field.help !== undefined || typeof field.describe === 'function';
        const help = hasHelp ? helpButton(label, () => helpItems(field, getState())) : null;
        const row = h('div', { class: `lss-field lss-type-${field.type}`, dataset: { fieldKey: field.key || '' } });
        const labelEl = h('span', { class: 'lss-label', text: field.type === 'button' ? '' : label });
        const head = h('div', { class: 'lss-head' }, labelEl, desc, help);
        const ctlHost = h('div', { class: 'lss-ctl' });
        let paint = () => {};
        let destroy = () => {};

        if (field.type === 'toggle') {
            row.classList.add('lss-inline');
            row.append(head, ctlHost);
            paint = (s, disabled) => {
                ctlHost.replaceChildren(switchControl('', Boolean(s[field.key]), v => commit(field, v), { disabled, className: 'lss-switch' }));
            };
        } else if (field.type === 'segment') {
            row.append(head, ctlHost);
            paint = (s, disabled) => {
                const opts = fieldChoices(field, s).map(o => ({ value: String(o.value), label: o.label, disabled }));
                ctlHost.replaceChildren(segmented(opts, String(s[field.key] ?? ''), v => commit(field, v), { ariaLabel: label, className: 'is-sm' }));
            };
        } else if (['select', 'preset-ref', 'connection-profile'].includes(field.type)) {
            row.classList.add('lss-inline');
            row.append(head, ctlHost);
            let sel = null;
            let sig = '';
            paint = (s, disabled) => {
                const choices = fieldChoices(field, s).map(o => ({ value: String(o.value), label: o.label }));
                const nextSig = JSON.stringify(choices);
                if (!sel || sig !== nextSig) {
                    sig = nextSig;
                    sel = selectInput(choices, String(s[field.key] ?? ''), v => commit(field, v), { ariaLabel: label, className: 'lss-select' });
                    ctlHost.replaceChildren(sel);
                } else if (sel.ownerDocument?.activeElement !== sel) {
                    sel.value = String(s[field.key] ?? '');
                }
                sel.disabled = disabled;
            };
        } else if (field.type === 'number' || field.type === 'slider') {
            row.classList.add('lss-inline');
            const num = h('input', {
                type: 'number',
                class: 'lss-input lss-number',
                min: field.min,
                max: field.max,
                step: field.step ?? 1,
                'aria-label': label,
            });
            const range = field.type === 'slider'
                ? h('input', { type: 'range', class: 'lss-range', min: field.min, max: field.max, step: field.step ?? 1, 'aria-label': label })
                : null;
            num.addEventListener('change', () => commit(field, num.value));
            range?.addEventListener('input', () => { num.value = range.value; });
            range?.addEventListener('change', () => commit(field, range.value));
            ctlHost.append(...[range, num].filter(Boolean));
            row.append(head, ctlHost);
            paint = (s, disabled) => {
                const doc = num.ownerDocument;
                if (doc?.activeElement !== num) num.value = String(s[field.key] ?? '');
                if (range && doc?.activeElement !== range) range.value = String(s[field.key] ?? '');
                num.disabled = disabled;
                if (range) range.disabled = disabled;
            };
        } else if (field.type === 'text' || field.type === 'textarea') {
            const placeholder = resolveText(field.placeholder) || null;
            const input = field.type === 'textarea'
                ? h('textarea', { class: 'lss-input lss-textarea', rows: field.rows ?? 4, placeholder, 'aria-label': label })
                : h('input', { type: 'text', class: 'lss-input', placeholder, 'aria-label': label });
            input.addEventListener('change', () => commit(field, input.value));
            ctlHost.append(input);
            row.append(head, ctlHost);
            paint = (s, disabled) => {
                if (input.ownerDocument?.activeElement !== input) input.value = String(s[field.key] ?? '');
                input.disabled = disabled;
            };
        } else if (field.type === 'button') {
            row.classList.add('lss-inline');
            let busy = false;
            row.append(ctlHost, head);
            paint = (_s, disabled) => {
                ctlHost.replaceChildren(button(label, async () => {
                    if (busy) return;
                    busy = true;
                    try {
                        await field.run({ store: def.store, state: getState() });
                    } catch (err) {
                        reportError(toast, err);
                    } finally {
                        busy = false;
                    }
                }, { small: true, disabled }));
            };
        } else if (field.type === 'custom') {
            if (label) row.append(head);
            row.append(ctlHost);
            let mounted = null;
            try {
                mounted = field.mount(ctlHost, { store: def.store, state: getState, renderer: 'workbench' });
            } catch (err) {
                console.error(`[settings-schema/workbench] ${def.id}: custom field mount failed`, err);
            }
            paint = (s) => { if (mounted && typeof mounted.update === 'function') mounted.update(s); };
            destroy = () => {
                try {
                    if (typeof mounted === 'function') mounted();
                    else mounted?.destroy?.();
                } catch (err) {
                    console.warn('[settings-schema/workbench] custom field unmount failed', err);
                }
            };
        }
        cleanups.push(destroy);
        return {
            row,
            visible: (s) => isVisible(field, s, { simpleOnly, group }),
            refresh(s) {
                const visible = isVisible(field, s, { simpleOnly, group });
                row.hidden = !visible;
                if (!visible) return;
                const disabled = isDisabled(field, s);
                row.classList.toggle('is-disabled', disabled);
                paint(s, disabled);
                desc.textContent = typeof field.describe === 'function' ? resolveText(field.describe, s) : '';
            },
        };
    }

    const groupsEl = h('div', { class: 'lss-groups' });
    for (const group of def.groups) {
        const fields = group.fields.map(f => fieldView(f, group));
        const title = resolveText(group.title, state);
        const desc = h('span', { class: 'lss-desc' });
        const hasHelp = group.help !== undefined || typeof group.describe === 'function';
        const help = hasHelp ? helpButton(title, () => helpItems(group, getState())) : null;
        const body = h('div', { class: 'lss-group-body' }, fields.map(f => f.row));
        const node = group.collapsed
            ? h('details', { class: 'lss-group is-collapsible', dataset: { groupId: group.id } },
                h('summary', { class: 'lss-group-head' }, h('span', { class: 'lss-group-title', text: title }), desc, help),
                body)
            : h('section', { class: 'lss-group', dataset: { groupId: group.id } },
                def.groups.length > 1 ? h('div', { class: 'lss-group-head' }, h('span', { class: 'lss-group-title', text: title }), desc, help) : null,
                body);
        groupsEl.append(node);
        views.push({ group, node, desc, fields });
    }

    const links = (def.links || []).filter(link => typeof link.run === 'function' || ((link.workspace || link.open) && typeof openLink === 'function'));
    const linksEl = links.length
        ? h('div', { class: 'lss-links' }, links.map(link => button(resolveText(link.label, state), async () => {
            try {
                if ((link.workspace || link.open) && typeof openLink === 'function') await openLink(link);
                else await link.run({ renderer: 'workbench' });
            } catch (err) {
                reportError(toast, err);
            }
        }, { small: true, iconName: link.icon || '' })))
        : null;

    const root = h('div', { class: 'lss-root', dataset: { settingsId: def.id } },
        h('div', { class: `lss-header${showHeader ? '' : ' is-bare'}` },
            showHeader ? h('span', { class: 'lss-title', text: resolveText(def.title, state) }) : null,
            statusEl,
            masterCtl),
        groupsEl,
        linksEl);
    host.append(root);

    function refresh() {
        state = readState(def);
        statusEl.textContent = readStatus(def, state);
        if (masterCtl) {
            masterCtl.replaceChildren(switchControl(resolveText(def.master.label, state), Boolean(readMaster(def)), (v) => {
                writeMaster(def, v).catch(err => reportError(toast, err));
            }, { className: 'lss-switch' }));
        }
        for (const view of views) {
            const visible = isVisible(view.group, state) && view.fields.some(f => f.visible(state));
            view.node.hidden = !visible;
            if (!visible) continue;
            view.desc.textContent = typeof view.group.describe === 'function' ? resolveText(view.group.describe, state) : '';
            for (const f of view.fields) f.refresh(state);
        }
    }

    const unsubscribe = subscribeDef(def, () => {
        if (root.isConnected) refresh();
    });
    refresh();
    return {
        el: root,
        refresh,
        destroy() {
            unsubscribe();
            for (const fn of cleanups) fn();
            root.remove();
        },
    };
}
