// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench settings renderer (public, apiVersion 1).
//
// Renders a SettingsDef with the shared Lens controls (`lw-*`) inside a
// Workbench page. Uses the same validation, state and visibility rules as the
// native renderer (./core.js), so both surfaces behave identically. The host
// page injects its own `helpButton` so `?` popups match the Workbench.

import { resolvePublicAssetUrl } from '../../lib/asset-url.js';
import { createVisibilityRefreshController } from '../deferred-ui-refresh.js';
import { h } from '../util.js';
import { button, switchControl } from '../ui.js';
import {
    bindTextCommitControl,
    isDisabled,
    isVisible,
    readMaster,
    readState,
    readStatus,
    resolveText,
    subscribeContextCatalogEvents,
    subscribeDef,
    validateSettingsDef,
    writeField,
    writeMaster,
} from './core.js';
import { fieldChoices, fieldGroupedPresetModel } from './sources.js';
import {
    destroyGroupedPresetSelect,
    enhanceGroupedPresetSelect,
    syncGroupedPresetSelect,
} from '../grouped-preset-select.js';
import {
    destroyLukerSelect,
    enhanceLukerSelect,
    isLukerSelectActive,
    syncLukerSelect,
} from '../select.js';

const STYLE_ID = 'luker-settings-schema-workbench-css';

/** Injects the Workbench renderer stylesheet once. */
export function ensureWorkbenchSettingsStyles(doc = globalThis.document) {
    if (!doc?.head || doc.getElementById(STYLE_ID)) return;
    const link = doc.createElement('link');
    link.id = STYLE_ID;
    link.rel = 'stylesheet';
    link.href = resolvePublicAssetUrl('scripts/lens-shared/settings-schema/workbench.css');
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

function syncSwitchInPlace(sw, checked, disabled, labelText = null) {
    sw.setAttribute('aria-checked', String(Boolean(checked)));
    sw.disabled = Boolean(disabled);
    if (labelText !== null) {
        const lbl = sw.querySelector('.lw-switch-label');
        if (lbl && lbl.textContent !== labelText) lbl.textContent = labelText;
    }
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
    let destroyed = false;
    const getState = () => state;
    const views = [];
    const cleanups = [];
    const lifecycleHandlers = new Set();
    const registerLifecycle = (entry) => {
        lifecycleHandlers.add(entry);
        return () => { lifecycleHandlers.delete(entry); };
    };
    const statusEl = h('span', { class: 'lss-status' });
    const masterCtl = def.master ? h('div', { class: 'lss-master' }) : null;
    let masterSwitch = null;
    if (masterCtl) {
        masterSwitch = switchControl(resolveText(def.master.label, state), Boolean(readMaster(def)), async () => {
            const next = masterSwitch.getAttribute('aria-checked') === 'true';
            try {
                await writeMaster(def, next);
            } catch (err) {
                reportError(toast, err);
            } finally {
                if (!destroyed) {
                    syncSwitchInPlace(masterSwitch, Boolean(readMaster(def)), false, resolveText(def.master.label, readState(def)));
                    refresh();
                }
            }
        }, { className: 'lss-switch' });
        masterCtl.append(masterSwitch);
    }

    const commitField = async (field, raw, forceSync, { skipForceSyncOnError = false } = {}) => {
        if (destroyed) return false;
        let failed = false;
        try {
            await writeField(field, def.store, raw, def);
        } catch (err) {
            failed = true;
            reportError(toast, err);
        } finally {
            if (!destroyed) {
                if (!failed || !skipForceSyncOnError) forceSync?.();
                refresh();
            }
        }
        return !failed;
    };

    function bindFieldTextCommit(inputEl, { multiline = false, field, forceSync }) {
        return bindTextCommitControl(inputEl, {
            multiline,
            readStoreString: () => String(readState(def)[field.key] ?? ''),
            commitRaw: (raw) => commitField(field, raw, forceSync, { skipForceSyncOnError: true }),
            isDestroyed: () => destroyed,
            registerLifecycle,
        });
    }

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
        let liveInputError = '';
        let liveInputValidated = false;

        const applyDesc = (s) => {
            if (liveInputError) {
                desc.textContent = liveInputError;
                desc.classList.add('is-error');
                desc.classList.remove('is-warn');
                return;
            }
            const tone = typeof field.describeTone === 'function' ? String(field.describeTone(s) || '') : '';
            if (liveInputValidated && tone === 'error') {
                desc.textContent = '';
                desc.classList.remove('is-error', 'is-warn');
                return;
            }
            desc.textContent = typeof field.describe === 'function' ? resolveText(field.describe, s) : '';
            desc.classList.toggle('is-error', tone === 'error');
            desc.classList.toggle('is-warn', tone === 'warn');
        };

        if (field.type === 'toggle') {
            row.classList.add('lss-inline');
            const sw = switchControl('', Boolean(state[field.key]), () => {
                const next = sw.getAttribute('aria-checked') === 'true';
                void commitField(field, next, () => {
                    const fresh = readState(def);
                    syncSwitchInPlace(sw, Boolean(fresh[field.key]), isDisabled(field, fresh));
                });
            }, { className: 'lss-switch' });
            ctlHost.append(sw);
            row.append(head, ctlHost);
            paint = (s, disabled) => {
                syncSwitchInPlace(sw, Boolean(s[field.key]), disabled);
            };
        } else if (field.type === 'segment') {
            const segGroup = h('div', { class: 'lw-seg is-sm', role: 'group', 'aria-label': label });
            ctlHost.append(segGroup);
            row.append(head, ctlHost);
            let segValuesSig = '';
            let segButtons = [];
            paint = (s, disabled) => {
                const opts = fieldChoices(field, s);
                const nextValuesSig = JSON.stringify(opts.map(o => String(o.value)));
                if (nextValuesSig !== segValuesSig || segButtons.length !== opts.length) {
                    segValuesSig = nextValuesSig;
                    segButtons = opts.map((opt) => {
                        let currentValue = String(opt.value);
                        const btn = h('button', {
                            type: 'button',
                            class: 'lw-seg-btn',
                            onClick: () => {
                                if (btn.disabled || btn.getAttribute('aria-pressed') === 'true') return;
                                void commitField(field, currentValue, () => {
                                    const fresh = readState(def);
                                    paint(fresh, isDisabled(field, fresh));
                                });
                            },
                        }, h('span', { class: 'lw-seg-label', text: opt.label }));
                        btn._setSegValue = (v) => { currentValue = String(v); };
                        return btn;
                    });
                    segGroup.replaceChildren(...segButtons);
                }
                const curVal = String(s[field.key] ?? '');
                for (let i = 0; i < opts.length; i++) {
                    const opt = opts[i];
                    const btn = segButtons[i];
                    btn._setSegValue(opt.value);
                    const pressed = String(opt.value) === curVal;
                    btn.disabled = Boolean(disabled);
                    btn.setAttribute('aria-pressed', String(pressed));
                    const lblNode = btn.querySelector('.lw-seg-label');
                    if (lblNode && lblNode.textContent !== opt.label) lblNode.textContent = opt.label;
                }
            };
        } else if (field.type === 'preset-ref' && field.options === undefined) {
            row.classList.add('lss-inline');
            const sel = h('select', {
                class: 'lw-select lss-select',
                'aria-label': label,
                onChange: () => {
                    void commitField(field, sel.value, () => {
                        const fresh = readState(def);
                        paint(fresh, isDisabled(field, fresh));
                    });
                },
            });
            ctlHost.append(sel);
            row.append(head, ctlHost);
            enhanceGroupedPresetSelect(sel, {
                resolveModel: (val) => fieldGroupedPresetModel(field, getState(), val),
                syncBackingOptions: true,
                follow: Boolean(field.builtin || field.allowEmpty !== false),
                ariaLabel: label,
                translate: (text) => resolveText(text),
            });
            paint = (s, disabled) => {
                sel.disabled = Boolean(disabled);
                if (isLukerSelectActive(sel)) return;
                const desired = String(s[field.key] ?? '');
                syncGroupedPresetSelect(sel, desired);
            };
            destroy = () => destroyGroupedPresetSelect(sel);
        } else if (['select', 'preset-ref', 'connection-profile'].includes(field.type)) {
            row.classList.add('lss-inline');
            const sel = h('select', {
                class: 'lw-select lss-select',
                'aria-label': label,
                onChange: () => {
                    void commitField(field, sel.value, () => {
                        const fresh = readState(def);
                        paint(fresh, isDisabled(field, fresh));
                    });
                },
            });
            ctlHost.append(sel);
            row.append(head, ctlHost);
            enhanceLukerSelect(sel, {
                ariaLabel: label,
                wrapperClassName: 'lss-select',
                translate: (text) => resolveText(text),
            });
            let sig = '';
            paint = (s, disabled) => {
                sel.disabled = Boolean(disabled);
                if (isLukerSelectActive(sel)) return;
                const choices = fieldChoices(field, s).map(o => ({ value: String(o.value), label: o.label }));
                const nextSig = JSON.stringify(choices);
                if (sig !== nextSig) {
                    sig = nextSig;
                    sel.replaceChildren(...choices.map(o => h('option', { value: o.value, text: o.label })));
                }
                const desired = String(s[field.key] ?? '');
                syncLukerSelect(sel, desired);
            };
            destroy = () => destroyLukerSelect(sel);
        } else if (field.type === 'number' || field.type === 'slider') {
            row.classList.add('lss-inline');
            const formatNum = (val) => (
                typeof field.formatDisplay === 'function' && val !== '' && val !== null && val !== undefined && Number.isFinite(Number(val))
                    ? String(field.formatDisplay(Number(val)))
                    : String(val ?? '')
            );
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
            const forceSyncNum = () => {
                const rawVal = readState(def)[field.key];
                num.value = formatNum(rawVal);
                if (range) range.value = String(rawVal ?? '');
            };
            const binding = bindTextCommitControl(num, {
                multiline: false,
                readStoreString: () => formatNum(readState(def)[field.key]),
                commitRaw: (raw) => commitField(field, raw, forceSyncNum, { skipForceSyncOnError: true }),
                isDestroyed: () => destroyed,
                registerLifecycle,
            });
            range?.addEventListener('input', () => {
                num.value = formatNum(range.value);
                if (field.liveCommit) {
                    void binding.runCommit(range.value);
                }
            });
            range?.addEventListener('change', () => { void binding.runCommit(range.value); });
            ctlHost.append(...[range, num].filter(Boolean));
            row.append(head, ctlHost);
            paint = (s, disabled) => {
                const doc = num.ownerDocument;
                if (!binding.hasFailedDraft() && doc?.activeElement !== num) num.value = formatNum(s[field.key]);
                if (!binding.hasFailedDraft() && range && doc?.activeElement !== range) range.value = String(s[field.key] ?? '');
                num.disabled = disabled;
                if (range) range.disabled = disabled;
            };
            destroy = () => binding.cleanup();
        } else if (field.type === 'text' || field.type === 'textarea') {
            const placeholder = resolveText(field.placeholder) || null;
            const input = field.type === 'textarea'
                ? h('textarea', { class: 'lss-input lss-textarea', rows: field.rows ?? 4, placeholder, 'aria-label': label })
                : h('input', { type: 'text', class: 'lss-input', placeholder, 'aria-label': label });
            const forceSyncText = () => {
                input.value = String(readState(def)[field.key] ?? '');
            };
            const binding = bindFieldTextCommit(input, {
                multiline: field.type === 'textarea',
                field,
                forceSync: forceSyncText,
            });
            if (typeof field.validateInput === 'function') {
                input.addEventListener('input', () => {
                    liveInputValidated = true;
                    liveInputError = String(field.validateInput(input.value, getState()) || '');
                    applyDesc(getState());
                });
                input.addEventListener('blur', () => {
                    if (!binding.hasFailedDraft()) {
                        liveInputValidated = false;
                        liveInputError = '';
                        applyDesc(getState());
                    }
                });
            }
            ctlHost.append(input);
            row.append(head, ctlHost);
            paint = (s, disabled) => {
                if (!binding.hasFailedDraft() && input.ownerDocument?.activeElement !== input) {
                    input.value = String(s[field.key] ?? '');
                    liveInputValidated = false;
                    liveInputError = '';
                }
                input.disabled = disabled;
            };
            destroy = () => binding.cleanup();
        } else if (field.type === 'button') {
            row.classList.add('lss-inline');
            let busy = false;
            let fieldDisabled = false;
            let btnEl = null;
            const syncBtnDisabled = () => {
                if (btnEl) btnEl.disabled = Boolean(busy || fieldDisabled);
            };
            btnEl = button(label, async () => {
                if (busy || fieldDisabled) return;
                busy = true;
                syncBtnDisabled();
                try {
                    await field.run({ store: def.store, state: getState() });
                } catch (err) {
                    reportError(toast, err);
                } finally {
                    busy = false;
                    syncBtnDisabled();
                }
            }, { small: true });
            ctlHost.append(btnEl);
            row.append(ctlHost, head);
            paint = (_s, disabled) => {
                fieldDisabled = Boolean(disabled);
                syncBtnDisabled();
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
                applyDesc(s);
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

    function refreshNow() {
        if (destroyed) return;
        state = readState(def);
        statusEl.textContent = readStatus(def, state);
        const sTone = typeof def.statusTone === 'function' ? String(def.statusTone(state) || '') : '';
        statusEl.classList.toggle('is-error', sTone === 'error');
        statusEl.classList.toggle('is-warn', sTone === 'warn');
        if (masterSwitch) {
            syncSwitchInPlace(masterSwitch, Boolean(readMaster(def)), false, resolveText(def.master.label, state));
        }
        for (const view of views) {
            const visible = isVisible(view.group, state) && view.fields.some(f => f.visible(state));
            view.node.hidden = !visible;
            if (!visible) continue;
            view.desc.textContent = typeof view.group.describe === 'function' ? resolveText(view.group.describe, state) : '';
            for (const f of view.fields) f.refresh(state);
        }
    }

    const visibilityRefresh = createVisibilityRefreshController({
        getTarget: () => root,
        onRefresh: refreshNow,
    });

    function refresh({ force = false } = {}) {
        if (destroyed) return;
        if (!root.isConnected) return;
        if (force) {
            visibilityRefresh.flush();
        } else {
            visibilityRefresh.schedule();
        }
    }

    const refreshIfConnected = () => {
        if (!destroyed && root.isConnected) visibilityRefresh.schedule();
    };
    const unsubscribe = subscribeDef(def, () => {
        for (const h of lifecycleHandlers) h.onStoreUpdate?.();
        refreshIfConnected();
    });
    const unsubscribeCatalog = subscribeContextCatalogEvents(refreshIfConnected, {
        onSettingsUpdated: () => {
            for (const h of lifecycleHandlers) h.onPersisted?.();
        },
    });
    refreshNow();
    return {
        el: root,
        refresh,
        destroy() {
            if (destroyed) return;
            destroyed = true;
            visibilityRefresh.destroy();
            unsubscribe();
            unsubscribeCatalog();
            for (const fn of cleanups) fn();
            root.remove();
        },
    };
}
