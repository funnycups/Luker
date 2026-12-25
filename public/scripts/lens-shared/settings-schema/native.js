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

import { resolvePublicAssetUrl } from '../../lib/asset-url.js';
import { BUILTIN_PRESET_IDS } from '../../lib/builtin-presets.js';
import {
    EXTENSION_TASK_AI_TARGETS,
    TASK_AI_TARGET_LABELS,
    readTaskAiAssignment,
    writeTaskAiAssignment,
} from '../model/task-ai-assignment.js';
import { createVisibilityRefreshController } from '../deferred-ui-refresh.js';
import { getWorkbenchApi } from '../workbench-api.js';
import { buildPluginGroupedPresetModel } from '../preset-selectors.js';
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
import {
    fieldChoices,
    fieldGroupedPresetModel,
    listChatPresetNames,
    listConnectionProfileChoices,
} from './sources.js';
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

const STYLE_ID = 'luker-settings-schema-native-css';
const getCtx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
const t = (text) => resolveText(text);

/** Tracks active native settings handles by root element so remounts call `destroy()` cleanly. */
const mountedBlocks = new WeakMap();

function disposeExistingBlock(blockId) {
    if (!blockId || typeof document === 'undefined') return;
    const prev = document.getElementById(blockId);
    if (!prev) return;
    const handle = mountedBlocks.get(prev);
    if (handle && typeof handle.destroy === 'function') {
        handle.destroy();
    } else {
        prev.remove();
    }
}

/** Injects the native renderer stylesheet once. */
export function ensureNativeSettingsStyles(doc = globalThis.document) {
    if (!doc?.head || doc.getElementById(STYLE_ID)) return;
    const link = doc.createElement('link');
    link.id = STYLE_ID;
    link.rel = 'stylesheet';
    link.href = resolvePublicAssetUrl('scripts/lens-shared/settings-schema/native.css');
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

export function onActivate(node, handler) {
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

function resolveNativeAiTargets(def) {
    if (!def || def.aiTargets === false) return [];
    let rawTargets = null;
    if (Array.isArray(def.aiTargets)) {
        rawTargets = def.aiTargets;
    } else {
        const extKey = String(def.extension || def.id || '').trim();
        rawTargets = EXTENSION_TASK_AI_TARGETS[extKey] || null;
    }
    if (!Array.isArray(rawTargets) || rawTargets.length === 0) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawTargets) {
        const id = typeof item === 'string'
            ? item.trim()
            : (item && typeof item === 'object' && typeof item.id === 'string' ? item.id.trim() : '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const label = item && typeof item === 'object' && item.label !== undefined
            ? item.label
            : (TASK_AI_TARGET_LABELS[id] || id);
        out.push({ id, label });
    }
    return out;
}

function buildNativeTaskAiGroup(targets, { isDestroyed, onCommitted }) {
    const rows = [];
    const controls = [];

    for (const target of targets) {
        const slotName = resolveText(target.label);
        const prefix = targets.length > 1 && slotName ? `${slotName} · ` : '';
        const connLabel = `${prefix}${t('Connection profile')}`;
        const presetLabel = `${prefix}${t('Generation preset')}`;

        const connRow = el('div', {
            class: 'lns-field lns-type-connection-profile',
            dataset: { fieldKey: `taskAi.${target.id}.connection` },
        });
        const connSelect = el('select', {
            class: 'text_pole lns-select',
            'aria-label': connLabel,
            dataset: { taskAiTarget: target.id, taskAiField: 'connection' },
        });
        connSelect.addEventListener('change', () => {
            if (isDestroyed()) return;
            try {
                writeTaskAiAssignment(target.id, { connection: connSelect.value }, getCtx());
            } catch (err) {
                reportError(err);
            } finally {
                if (!isDestroyed()) onCommitted?.();
            }
        });
        connRow.append(
            el('div', { class: 'lns-head' }, el('span', { class: 'lns-label', text: connLabel })),
            connSelect,
        );
        enhanceLukerSelect(connSelect, {
            ariaLabel: connLabel,
            wrapperClassName: 'lns-select',
            translate: (text) => resolveText(text),
        });

        const presetRow = el('div', {
            class: 'lns-field lns-type-preset-ref',
            dataset: { fieldKey: `taskAi.${target.id}.preset` },
        });
        const presetSelect = el('select', {
            class: 'text_pole lns-select',
            'aria-label': presetLabel,
            dataset: { taskAiTarget: target.id, taskAiField: 'preset' },
        });
        presetSelect.addEventListener('change', () => {
            if (isDestroyed()) return;
            try {
                writeTaskAiAssignment(target.id, { preset: presetSelect.value }, getCtx());
            } catch (err) {
                reportError(err);
            } finally {
                if (!isDestroyed()) onCommitted?.();
            }
        });
        presetRow.append(
            el('div', { class: 'lns-head' }, el('span', { class: 'lns-label', text: presetLabel })),
            presetSelect,
        );
        enhanceGroupedPresetSelect(presetSelect, {
            resolveModel: (val) => {
                const ctx = getCtx();
                const assign = readTaskAiAssignment(target.id, ctx);
                const inheritLabel = assign.defaultPreset ? t('Follow shared settings') : '';
                return buildPluginGroupedPresetModel(ctx, listChatPresetNames(ctx), {
                    selectedName: String(val ?? ''),
                    mode: inheritLabel ? 'inherit' : 'root',
                    defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
                    inheritLabel,
                    ...(inheritLabel ? { includeBuiltinOverrides: [BUILTIN_PRESET_IDS.pluginOnly] } : {}),
                    missingLabel: t('(missing)'),
                    translate: (text) => resolveText(text),
                });
            },
            syncBackingOptions: true,
            follow: true,
            ariaLabel: presetLabel,
            translate: (text) => resolveText(text),
        });

        rows.push(connRow, presetRow);
        controls.push({
            refresh() {
                const ctx = getCtx();
                const assign = readTaskAiAssignment(target.id, ctx);
                if (!isLukerSelectActive(connSelect)) {
                    const emptyLabel = assign.defaultConnection ? t('Follow shared settings') : t('Use default');
                    let choices = [{ value: '', label: emptyLabel }, ...listConnectionProfileChoices(ctx, 'chat')];
                    if (assign.connection && !choices.some(o => String(o.value) === assign.connection)) {
                        choices = [...choices, { value: assign.connection, label: `${assign.connection} ${t('(missing)')}` }];
                    }
                    const sig = JSON.stringify(choices);
                    if (connSelect.dataset.sig !== sig) {
                        connSelect.replaceChildren(...choices.map(o => el('option', { value: String(o.value), text: o.label })));
                        connSelect.dataset.sig = sig;
                    }
                    syncLukerSelect(connSelect, assign.connection);
                }
                if (!isLukerSelectActive(presetSelect)) {
                    syncGroupedPresetSelect(presetSelect, assign.preset);
                }
            },
            destroy() {
                destroyLukerSelect(connSelect);
                destroyGroupedPresetSelect(presetSelect);
            },
        });
    }

    const sharedDefaultLabel = el('span', { class: 'lns-label' });
    const sharedDefaultDesc = el('span', { class: 'lns-desc' });
    const resetSharedBtn = el('div', {
        class: 'menu_button lns-button',
        role: 'button',
        tabindex: '0',
        dataset: { taskAiResetSharedDefault: 'true' },
        text: t('Reset shared default'),
    });
    onActivate(resetSharedBtn, () => {
        if (isDestroyed()) return;
        try {
            writeTaskAiAssignment('default', { connection: '', preset: '' }, getCtx());
        } catch (err) {
            reportError(err);
        } finally {
            if (!isDestroyed()) onCommitted?.();
        }
    });
    const sharedDefaultRow = el('div', {
        class: 'lns-field lns-type-button',
        dataset: { fieldKey: 'taskAi.default.reset' },
        hidden: true,
    },
    el('div', { class: 'lns-head' }, sharedDefaultLabel, sharedDefaultDesc),
    el('div', { class: 'lns-head lns-button-row' }, resetSharedBtn));
    rows.push(sharedDefaultRow);

    const refreshSharedDefaultRow = () => {
        const ctx = getCtx();
        const hasWorkbench = Boolean(getWorkbenchApi(ctx)?.open);
        const shared = readTaskAiAssignment('default', ctx);
        const parts = [];
        if (shared.connection) parts.push(`${t('Connection profile')}: ${shared.connection}`);
        if (shared.preset) parts.push(`${t('Generation preset')}: ${shared.preset}`);
        const show = !hasWorkbench && parts.length > 0;
        sharedDefaultRow.hidden = !show;
        if (show) {
            sharedDefaultLabel.textContent = t('Shared default override');
            sharedDefaultDesc.textContent = parts.join(' · ');
        }
    };

    const groupTitle = targets.length === 1 && targets[0].id === 'card-app-studio'
        ? resolveText(targets[0].label)
        : t('AI model & preset');

    const node = el('div', { class: 'lns-group', dataset: { groupId: 'task_ai_assignment' } },
        el('div', { class: 'lns-group-head' },
            el('span', { class: 'lns-group-title', text: groupTitle })),
        el('div', { class: 'lns-group-body' }, rows));

    return {
        node,
        refresh() {
            for (const ctrl of controls) ctrl.refresh();
            refreshSharedDefaultRow();
        },
        destroy() {
            for (const ctrl of controls) ctrl.destroy();
        },
    };
}

function buildField(def, field, group, getState, { isDestroyed, onCommitted, registerLifecycle }) {
    const state = getState();
    const label = resolveText(field.label, state);
    const desc = el('span', { class: 'lns-desc' });
    const hasHelp = field.help !== undefined || typeof field.describe === 'function';
    const help = hasHelp ? helpButton(label, () => helpLines(field, getState())) : null;
    const row = el('div', { class: `lns-field lns-type-${field.type}`, dataset: { fieldKey: field.key || '' } });
    const head = () => el('div', { class: 'lns-head' }, el('span', { class: 'lns-label', text: label }), desc, help);
    let control = null;
    let update = () => {};
    let forceSyncValue = () => {};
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

    const commit = async (raw, { skipForceSyncOnError = false } = {}) => {
        if (isDestroyed()) return false;
        let failed = false;
        try {
            await writeField(field, def.store, raw, def);
        } catch (err) {
            failed = true;
            reportError(err);
        } finally {
            if (!isDestroyed()) {
                if (!failed || !skipForceSyncOnError) forceSyncValue();
                onCommitted?.();
            }
        }
        return !failed;
    };

    if (field.type === 'toggle') {
        const input = el('input', { type: 'checkbox' });
        input.addEventListener('change', () => { void commit(input.checked); });
        row.append(el('label', { class: 'checkbox_label lns-toggle' }, input, el('span', { class: 'lns-label', text: label }), desc), help);
        control = input;
        update = (s) => { input.checked = Boolean(s[field.key]); };
        forceSyncValue = () => { input.checked = Boolean(readState(def)[field.key]); };
    } else if (field.type === 'segment') {
        const box = el('div', { class: 'lns-seg', role: 'group', 'aria-label': label });
        row.append(head(), box);
        control = box;
        let segValuesSig = '';
        let segNodes = [];
        update = (s, disabled) => {
            box.classList.toggle('is-disabled', disabled);
            const choices = fieldChoices(field, s);
            const nextValuesSig = JSON.stringify(choices.map(o => String(o.value)));
            if (nextValuesSig !== segValuesSig || segNodes.length !== choices.length) {
                segValuesSig = nextValuesSig;
                segNodes = choices.map((opt) => {
                    const b = el('div', {
                        class: 'menu_button lns-seg-btn',
                        role: 'button',
                        dataset: { value: String(opt.value) },
                        text: opt.label,
                    });
                    let currentOptValue = opt.value;
                    b._setOptValue = (v) => { currentOptValue = v; };
                    onActivate(b, () => {
                        if (box.classList.contains('is-disabled') || b.classList.contains('is-active')) return;
                        void commit(currentOptValue);
                    });
                    return b;
                });
                box.replaceChildren(...segNodes);
            }
            const curVal = String(s[field.key]);
            for (let i = 0; i < choices.length; i++) {
                const opt = choices[i];
                const b = segNodes[i];
                b._setOptValue(opt.value);
                const active = String(opt.value) === curVal;
                if (b.textContent !== opt.label) b.textContent = opt.label;
                b.classList.toggle('is-active', active);
                b.setAttribute('aria-pressed', String(active));
                b.setAttribute('tabindex', disabled ? '-1' : '0');
            }
        };
    } else if (field.type === 'preset-ref' && field.options === undefined) {
        const select = el('select', { class: 'text_pole lns-select', 'aria-label': label });
        select.addEventListener('change', () => { void commit(select.value); });
        row.append(head(), select);
        control = select;
        enhanceGroupedPresetSelect(select, {
            resolveModel: (val) => fieldGroupedPresetModel(field, getState(), val),
            syncBackingOptions: true,
            follow: Boolean(field.builtin || field.allowEmpty !== false),
            ariaLabel: label,
            translate: (text) => resolveText(text),
        });
        update = (s, disabled) => {
            select.disabled = Boolean(disabled);
            if (isLukerSelectActive(select)) return;
            const desired = String(s[field.key] ?? '');
            syncGroupedPresetSelect(select, desired);
        };
        forceSyncValue = () => {
            const s = readState(def);
            update(s, isDisabled(field, s));
        };
        destroy = () => destroyGroupedPresetSelect(select);
    } else if (['select', 'preset-ref', 'connection-profile'].includes(field.type)) {
        const select = el('select', { class: 'text_pole lns-select', 'aria-label': label });
        select.addEventListener('change', () => { void commit(select.value); });
        row.append(head(), select);
        control = select;
        enhanceLukerSelect(select, {
            ariaLabel: label,
            wrapperClassName: 'lns-select',
            translate: (text) => resolveText(text),
        });
        update = (s, disabled) => {
            select.disabled = Boolean(disabled);
            if (isLukerSelectActive(select)) return;
            const choices = fieldChoices(field, s);
            const sig = JSON.stringify(choices);
            if (select.dataset.sig !== sig) {
                select.replaceChildren(...choices.map(o => el('option', { value: String(o.value), text: o.label })));
                select.dataset.sig = sig;
            }
            const desired = String(s[field.key] ?? '');
            syncLukerSelect(select, desired);
        };
        forceSyncValue = () => {
            const s = readState(def);
            update(s, isDisabled(field, s));
        };
        destroy = () => destroyLukerSelect(select);
    } else if (field.type === 'number' || field.type === 'slider') {
        const formatNum = (val) => (
            typeof field.formatDisplay === 'function' && val !== '' && val !== null && val !== undefined && Number.isFinite(Number(val))
                ? String(field.formatDisplay(Number(val)))
                : String(val ?? '')
        );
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
        const binding = bindTextCommitControl(num, {
            multiline: false,
            readStoreString: () => formatNum(readState(def)[field.key]),
            commitRaw: (raw) => commit(raw, { skipForceSyncOnError: true }),
            isDestroyed,
            registerLifecycle,
        });
        range?.addEventListener('input', () => {
            num.value = formatNum(range.value);
            if (field.liveCommit) {
                void binding.runCommit(range.value);
            }
        });
        range?.addEventListener('change', () => { void binding.runCommit(range.value); });
        row.classList.add('lns-inline');
        row.append(head(), el('div', { class: 'lns-numrow' }, range, num));
        control = num;
        update = (s, disabled) => {
            const value = s[field.key] ?? '';
            if (!binding.hasFailedDraft() && document.activeElement !== num) num.value = formatNum(value);
            if (!binding.hasFailedDraft() && range && document.activeElement !== range) range.value = String(value);
            num.disabled = disabled;
            if (range) range.disabled = disabled;
        };
        forceSyncValue = () => {
            const value = readState(def)[field.key] ?? '';
            num.value = formatNum(value);
            if (range) range.value = String(value);
        };
        destroy = () => binding.cleanup();
    } else if (field.type === 'text' || field.type === 'textarea') {
        const placeholder = resolveText(field.placeholder) || null;
        const input = field.type === 'textarea'
            ? el('textarea', { class: 'text_pole lns-textarea', rows: field.rows ?? 4, placeholder, 'aria-label': label })
            : el('input', { type: 'text', class: 'text_pole lns-text', placeholder, 'aria-label': label });
        const binding = bindTextCommitControl(input, {
            multiline: field.type === 'textarea',
            readStoreString: () => String(readState(def)[field.key] ?? ''),
            commitRaw: (raw) => commit(raw, { skipForceSyncOnError: true }),
            isDestroyed,
            registerLifecycle,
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
        row.append(head(), input);
        control = input;
        update = (s, disabled) => {
            if (!binding.hasFailedDraft() && document.activeElement !== input) {
                input.value = String(s[field.key] ?? '');
                liveInputValidated = false;
                liveInputError = '';
            }
            input.disabled = disabled;
        };
        forceSyncValue = () => {
            input.value = String(readState(def)[field.key] ?? '');
        };
        destroy = () => binding.cleanup();
    } else if (field.type === 'button') {
        const btn = el('div', { class: 'menu_button lns-button', role: 'button', tabindex: '0', text: label });
        let busy = false;
        let fieldDisabled = false;
        const syncBtnDisabled = () => {
            const eff = busy || fieldDisabled;
            btn.classList.toggle('disabled', eff);
            btn.setAttribute('aria-disabled', String(eff));
            btn.setAttribute('tabindex', eff ? '-1' : '0');
        };
        onActivate(btn, async () => {
            if (busy || fieldDisabled) return;
            busy = true;
            syncBtnDisabled();
            try {
                await field.run({ store: def.store, state: getState() });
            } catch (err) {
                reportError(err);
            } finally {
                busy = false;
                syncBtnDisabled();
            }
        });
        row.append(el('div', { class: 'lns-head lns-button-row' }, btn, desc, help));
        control = btn;
        update = (_s, disabled) => {
            fieldDisabled = Boolean(disabled);
            syncBtnDisabled();
        };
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
        visible: (s) => isVisible(field, s, { group }),
        refresh(s) {
            const visible = isVisible(field, s, { group });
            row.hidden = !visible;
            if (!visible) return;
            const disabled = isDisabled(field, s);
            row.classList.toggle('is-disabled', disabled);
            if (control && 'disabled' in control && field.type === 'toggle') control.disabled = disabled;
            update(s, disabled);
            applyDesc(s);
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
    disposeExistingBlock(blockId);

    let state = readState(def);
    let destroyed = false;
    let wasConnected = false;
    const getState = () => state;
    const statusEl = el('span', { class: 'lns-status' });
    const content = el('div', { class: `inline-drawer-content lns-content${open ? ' openDrawer' : ''}` });
    const parts = [];

    const lifecycleHandlers = new Set();
    const registerLifecycle = (entry) => {
        lifecycleHandlers.add(entry);
        return () => { lifecycleHandlers.delete(entry); };
    };

    let masterInput = null;
    if (def.master) {
        masterInput = el('input', { type: 'checkbox' });
        masterInput.addEventListener('change', async () => {
            try {
                await writeMaster(def, masterInput.checked);
            } catch (err) {
                reportError(err);
            } finally {
                if (!destroyed) {
                    masterInput.checked = Boolean(readMaster(def));
                    refresh();
                }
            }
        });
        content.append(el('label', { class: 'checkbox_label lns-master' }, masterInput, el('span', { text: resolveText(def.master.label, state) })));
    }

    const aiTargets = resolveNativeAiTargets(def);
    const showGroupHeaders = def.groups.length + (aiTargets.length > 0 ? 1 : 0) > 1;
    const groupViews = [];
    for (const group of def.groups) {
        const fields = group.fields.map(field => buildField(def, field, group, getState, {
            isDestroyed: () => destroyed,
            onCommitted: () => refresh(),
            registerLifecycle,
        }));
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
                showGroupHeaders ? el('div', { class: 'lns-group-head' }, el('span', { class: 'lns-group-title', text: groupTitle }), groupDesc, help) : null,
                el('div', { class: 'lns-group-body' }, fields.map(f => f.row)));
        }
        content.append(node);
        groupViews.push({ group, node, groupDesc, fields });
    }

    const taskAiGroup = aiTargets.length > 0
        ? buildNativeTaskAiGroup(aiTargets, {
            isDestroyed: () => destroyed,
            onCommitted: () => refresh(),
        })
        : null;
    if (taskAiGroup) {
        content.append(taskAiGroup.node);
        parts.push(taskAiGroup);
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

    const chevronClass = open
        ? 'inline-drawer-icon fa-solid fa-circle-chevron-up up'
        : 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
    const drawer = el('div', { class: 'inline-drawer' },
        el('div', { class: 'inline-drawer-toggle inline-drawer-header lns-header' },
            el('b', { class: 'lns-title', text: resolveText(def.title, state) }),
            statusEl,
            el('div', { class: chevronClass })),
        content);
    if (open) content.style.display = 'block';
    const block = el('div', { id: blockId, class: 'extension_settings lns-root', dataset: { settingsId: def.id } }, drawer);
    target.append(block);
    wasConnected = block.isConnected;

    function refreshHeaderNow() {
        if (destroyed) return;
        state = readState(def);
        statusEl.textContent = readStatus(def, state);
        const sTone = typeof def.statusTone === 'function' ? String(def.statusTone(state) || '') : '';
        statusEl.classList.toggle('is-error', sTone === 'error');
        statusEl.classList.toggle('is-warn', sTone === 'warn');
    }

    function refreshBodyNow() {
        if (destroyed) return;
        state = readState(def);
        if (masterInput) masterInput.checked = Boolean(readMaster(def));
        for (const view of groupViews) {
            const visible = isVisible(view.group, state) && view.fields.some(f => f.visible(state));
            view.node.hidden = !visible;
            if (!visible) continue;
            view.groupDesc.textContent = typeof view.group.describe === 'function' ? resolveText(view.group.describe, state) : '';
            for (const f of view.fields) f.refresh(state);
        }
        taskAiGroup?.refresh();
    }

    const headerRefresh = createVisibilityRefreshController({
        getTarget: () => block,
        onRefresh: refreshHeaderNow,
    });
    const bodyRefresh = createVisibilityRefreshController({
        getTarget: () => content,
        onRefresh: refreshBodyNow,
    });

    function refresh({ force = false } = {}) {
        if (destroyed) return;
        if (block.isConnected) {
            wasConnected = true;
            if (force) {
                headerRefresh.flush();
                bodyRefresh.flush();
            } else {
                headerRefresh.schedule();
                bodyRefresh.schedule();
            }
            return;
        }
        if (wasConnected || !block.parentNode) {
            return;
        }
        refreshHeaderNow();
        refreshBodyNow();
    }

    const unsubscribe = subscribeDef(def, () => {
        for (const h of lifecycleHandlers) h.onStoreUpdate?.();
        refresh();
    });
    const unsubscribeCatalog = subscribeContextCatalogEvents(() => refresh(), {
        onSettingsUpdated: () => {
            for (const h of lifecycleHandlers) h.onPersisted?.();
        },
    });
    refreshHeaderNow();
    refreshBodyNow();
    const handle = {
        el: block,
        refresh,
        destroy() {
            if (destroyed) return;
            destroyed = true;
            headerRefresh.destroy();
            bodyRefresh.destroy();
            unsubscribe();
            unsubscribeCatalog();
            for (const f of parts) f.destroy();
            mountedBlocks.delete(block);
            block.remove();
        },
    };
    mountedBlocks.set(block, handle);
    return handle;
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
    disposeExistingBlock(blockId);

    let destroyed = false;
    let wasConnected = false;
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
    wasConnected = block.isConnected;

    const refreshNow = () => {
        if (destroyed) return;
        const entryState = readState(def);
        statusEl.textContent = readStatus(def, entryState);
        const sTone = typeof def.statusTone === 'function' ? String(def.statusTone(entryState) || '') : '';
        statusEl.classList.toggle('is-error', sTone === 'error');
        statusEl.classList.toggle('is-warn', sTone === 'warn');
    };
    const entryRefresh = createVisibilityRefreshController({
        getTarget: () => block,
        onRefresh: refreshNow,
    });
    const refresh = ({ force = false } = {}) => {
        if (destroyed) return;
        if (block.isConnected) {
            wasConnected = true;
            if (force) {
                entryRefresh.flush();
            } else {
                entryRefresh.schedule();
            }
            return;
        }
        if (wasConnected || !block.parentNode) {
            return;
        }
        refreshNow();
    };
    const unsubscribe = subscribeDef(def, () => refresh());
    const unsubscribeCatalog = subscribeContextCatalogEvents(() => refresh());
    refreshNow();
    const handle = {
        el: block,
        refresh,
        destroy() {
            if (destroyed) return;
            destroyed = true;
            entryRefresh.destroy();
            unsubscribe();
            unsubscribeCatalog();
            mountedBlocks.delete(block);
            block.remove();
        },
    };
    mountedBlocks.set(block, handle);
    return handle;
}
