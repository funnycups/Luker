// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// Unified zero-jQuery progressive-enhancement select component for Classic ST,
// Workbench, Lens, and extensions. Binds to a real backing `<select>` as the
// single source of truth for `.value`, `<option>` elements, `selected`,
// `disabled`, form state, and bubbling `change` events.

import { findLoadedStylesheetLink, resolvePublicAssetUrl } from '../lib/asset-url.js';
import { h, clear, put, getTopmostOpenDialog } from './util.js';
import { sharedIcon } from './ui.js';
import { createActionableExtensions } from './select-actions.js';

const STYLE_LINK_ID = 'luker-lens-shared-select-css';
const AUTO_SEARCH_THRESHOLD = 8;
const CONTROLLERS = new WeakMap();
const HOOKED_JQUERY_INSTANCES = new WeakSet();
const HOOKED_SELECT_PROTOTYPES = new WeakSet();
const OVERLAY_DISMISS_SYMBOL = Symbol.for('luker.overlay.dismiss');

function ensureSelectPrototypeValueHooks(selectEl) {
    const proto = selectEl ? Object.getPrototypeOf(selectEl) : null;
    if (!proto || HOOKED_SELECT_PROTOTYPES.has(proto)) {
        return;
    }
    HOOKED_SELECT_PROTOTYPES.add(proto);
    for (const propName of ['value', 'selectedIndex']) {
        const desc = Object.getOwnPropertyDescriptor(proto, propName);
        if (!desc?.get || !desc?.set || !desc.configurable) continue;
        Object.defineProperty(proto, propName, {
            configurable: true,
            enumerable: desc.enumerable,
            get() {
                return desc.get.call(this);
            },
            set(next) {
                desc.set.call(this, next);
                const ctrl = CONTROLLERS.get(this);
                if (ctrl) {
                    ctrl.notifyNativePropertyWrite();
                }
            },
        });
    }
}

function ensureJQuerySelectValHook(jq) {
    if (typeof jq !== 'function' || !jq.valHooks || HOOKED_JQUERY_INSTANCES.has(jq)) {
        return;
    }
    const selectHook = jq.valHooks.select;
    if (!selectHook || typeof selectHook.set !== 'function') {
        return;
    }
    HOOKED_JQUERY_INSTANCES.add(jq);
    const origSet = selectHook.set;
    selectHook.set = function lukerSelectValHookSet(elem, value, name) {
        const ctrl = elem ? CONTROLLERS.get(elem) : null;
        if (!ctrl) {
            return origSet.call(this, elem, value, name);
        }
        return ctrl.runWithValueHookGuard(() => origSet.call(this, elem, value, name));
    };
}

let panelCounter = 0;
let ownerCounter = 0;
let activeOpenController = null;

const defaultContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function createI18n(translateFn) {
    return (key) => {
        if (typeof translateFn === 'function') {
            return String(translateFn(key) ?? key);
        }
        const ctxTranslate = defaultContext()?.translate;
        if (typeof ctxTranslate === 'function') {
            return String(ctxTranslate(key) ?? key);
        }
        return String(key ?? '');
    };
}

/**
 * Idempotently ensure the `luker-select` stylesheet is loaded in `doc`.
 * @param {Document} [doc]
 * @returns {HTMLLinkElement | null}
 */
export function ensureLukerSelectStyles(doc = globalThis.document) {
    if (!doc?.head) return null;
    let link = doc.getElementById(STYLE_LINK_ID)
        || findLoadedStylesheetLink(doc, 'scripts/lens-shared/select.css');
    if (!link) {
        link = doc.createElement('link');
        link.id = STYLE_LINK_ID;
        link.rel = 'stylesheet';
        link.href = resolvePublicAssetUrl('scripts/lens-shared/select.css');
        doc.head.appendChild(link);
    }
    return /** @type {HTMLLinkElement} */ (link);
}

function emptyModel() {
    return {
        pinned: [],
        ungrouped: [],
        groups: [],
        flatOptions: [],
        ancestorGroupIdsByValue: new Map(),
    };
}

function normalizeModel(raw) {
    if (!raw || typeof raw !== 'object') {
        return emptyModel();
    }
    return {
        pinned: Array.isArray(raw.pinned) ? raw.pinned : [],
        ungrouped: Array.isArray(raw.ungrouped) ? raw.ungrouped : [],
        groups: Array.isArray(raw.groups) ? raw.groups : [],
        flatOptions: Array.isArray(raw.flatOptions) ? raw.flatOptions : [],
        ancestorGroupIdsByValue: raw.ancestorGroupIdsByValue instanceof Map
            ? raw.ancestorGroupIdsByValue
            : new Map(),
    };
}

function applySort(items, sortFn) {
    if (typeof sortFn !== 'function' || !Array.isArray(items) || items.length < 2) {
        return items;
    }
    const sorted = sortFn([...items]);
    return Array.isArray(sorted) ? sorted : items;
}

function sortModelItems(model, sortFn) {
    if (typeof sortFn !== 'function') return model;
    const sortTree = (nodes) => nodes.map((node) => ({
        ...node,
        items: applySort(node.items || [], sortFn),
        children: sortTree(node.children || []),
    }));
    return {
        ...model,
        ungrouped: applySort(model.ungrouped, sortFn),
        groups: sortTree(model.groups),
    };
}

function optionToItem(opt, groupDisabled = false) {
    return {
        value: String(opt.value ?? ''),
        label: String(opt.textContent ?? ''),
        disabled: Boolean(opt.disabled || groupDisabled),
        element: opt,
        dataset: opt.dataset,
    };
}

function isHiddenNativeElement(el) {
    return Boolean(el?.hidden || el?.style?.display === 'none');
}

function readNativeModel(selectEl, actionExt = null) {
    const children = Array.from(selectEl.children);
    const hasOptgroups = children.some((el) => el.tagName === 'OPTGROUP');

    if (actionExt?.hasGroups) {
        const flatOptions = [];
        for (const child of children) {
            if (isHiddenNativeElement(child)) continue;
            if (child.tagName === 'OPTION') {
                flatOptions.push(optionToItem(child));
            } else if (child.tagName === 'OPTGROUP') {
                for (const opt of child.children) {
                    if (opt.tagName === 'OPTION' && !isHiddenNativeElement(opt)) {
                        flatOptions.push(optionToItem(opt, Boolean(child.disabled)));
                    }
                }
            }
        }
        return actionExt.buildGroupTreeModel(flatOptions);
    }

    if (!hasOptgroups) {
        const ungrouped = children
            .filter((el) => el.tagName === 'OPTION' && !isHiddenNativeElement(el))
            .map((opt) => optionToItem(opt));
        return {
            pinned: [],
            ungrouped,
            groups: [],
            flatOptions: ungrouped,
            ancestorGroupIdsByValue: new Map(),
        };
    }

    const ungrouped = [];
    const groups = [];
    const flatOptions = [];
    const ancestorGroupIdsByValue = new Map();
    let groupSeq = 0;

    for (const child of children) {
        if (isHiddenNativeElement(child)) continue;
        if (child.tagName === 'OPTION') {
            const item = optionToItem(child);
            ungrouped.push(item);
            flatOptions.push(item);
        } else if (child.tagName === 'OPTGROUP') {
            const groupId = `optgroup-${++groupSeq}`;
            const groupDisabled = Boolean(child.disabled);
            const items = [];
            for (const opt of child.children) {
                if (opt.tagName !== 'OPTION' || isHiddenNativeElement(opt)) continue;
                const item = optionToItem(opt, groupDisabled);
                items.push(item);
                flatOptions.push(item);
                if (!ancestorGroupIdsByValue.has(item.value)) {
                    ancestorGroupIdsByValue.set(item.value, [groupId]);
                }
            }
            if (items.length > 0) {
                groups.push({
                    id: groupId,
                    name: String(child.label ?? ''),
                    depth: 0,
                    totalCount: items.length,
                    items,
                    children: [],
                });
            }
        }
    }

    return {
        pinned: [],
        ungrouped,
        groups,
        flatOptions,
        ancestorGroupIdsByValue,
    };
}

function syncNativeOptions(selectEl, flatOptions, targetValue, isMultiple = false) {
    const prevValue = isMultiple
        ? Array.from(selectEl.selectedOptions, (opt) => opt.value)
        : selectEl.value;
    const desiredSingle = !isMultiple && targetValue !== undefined ? String(targetValue ?? '') : String(prevValue ?? '');
    const desiredMulti = isMultiple
        ? (targetValue !== undefined
            ? (Array.isArray(targetValue) ? targetValue.map((v) => String(v ?? '')) : (targetValue === '' || targetValue === null ? [] : [String(targetValue)]))
            : prevValue)
        : [];
    const desiredSet = new Set(desiredMulti);

    const existing = Array.from(selectEl.options);
    const sameShape = existing.length === flatOptions.length
        && existing.every((opt, i) =>
            opt.value === String(flatOptions[i].value ?? '')
            && opt.textContent === String(flatOptions[i].label ?? '')
            && opt.disabled === Boolean(flatOptions[i].disabled),
        );

    if (!sameShape) {
        const doc = selectEl.ownerDocument || document;
        const frag = doc.createDocumentFragment();
        for (const item of flatOptions) {
            const opt = doc.createElement('option');
            opt.value = String(item.value ?? '');
            opt.textContent = String(item.label ?? '');
            if (item.disabled) opt.disabled = true;
            frag.appendChild(opt);
        }
        selectEl.textContent = '';
        selectEl.appendChild(frag);
    }

    if (isMultiple) {
        if (!sameShape || targetValue !== undefined) {
            for (const opt of selectEl.options) {
                opt.selected = desiredSet.has(opt.value);
            }
        }
        return;
    }

    if (!sameShape || targetValue !== undefined) {
        const hasDesired = flatOptions.some((item) => String(item.value ?? '') === desiredSingle);
        if (hasDesired && selectEl.value !== desiredSingle) {
            selectEl.value = desiredSingle;
        }
    }
}

function defaultMatch(lowerQuery, item) {
    return String(item.label ?? '').toLowerCase().includes(lowerQuery);
}

function filterGroupTree(nodes, rawQuery, lowerQuery, matchOption) {
    const out = [];
    for (const node of nodes) {
        const nameMatches = !matchOption && String(node.name ?? '').toLowerCase().includes(lowerQuery);
        if (nameMatches) {
            out.push(node);
            continue;
        }
        const matchedItems = (node.items || []).filter((item) =>
            matchOption ? Boolean(matchOption(rawQuery, item)) : defaultMatch(lowerQuery, item),
        );
        const matchedChildren = filterGroupTree(node.children || [], rawQuery, lowerQuery, matchOption);
        const totalCount = matchedItems.length
            + matchedChildren.reduce((sum, child) => sum + child.totalCount, 0);
        if (totalCount > 0) {
            out.push({
                ...node,
                totalCount,
                items: matchedItems,
                children: matchedChildren,
            });
        }
    }
    return out;
}

function filterModelForQuery(model, rawQuery, matchOption = null) {
    const trimmed = String(rawQuery ?? '').trim();
    if (!trimmed) {
        return {
            pinned: model.pinned,
            ungrouped: model.ungrouped,
            groups: model.groups,
            searching: false,
        };
    }
    const lowerQuery = trimmed.toLowerCase();
    const match = (item) => (matchOption ? Boolean(matchOption(trimmed, item)) : defaultMatch(lowerQuery, item));
    return {
        pinned: model.pinned.filter(match),
        ungrouped: model.ungrouped.filter(match),
        groups: filterGroupTree(model.groups, trimmed, lowerQuery, matchOption),
        searching: true,
    };
}

const LUKER_SURFACE_SELECTOR = '.wbench, .mlens, .olens, .rpdock, .lw-surface';

function resolveMountTarget(trigger) {
    const dialog = trigger.closest('dialog[open]');
    if (dialog) return dialog;
    const surface = trigger.closest(LUKER_SURFACE_SELECTOR);
    if (surface) return surface;
    return trigger.ownerDocument?.body || document.body;
}

function shouldInheritTextPole(selectEl, wrapper, classicTextPole) {
    if (typeof classicTextPole === 'boolean') return classicTextPole;
    if (selectEl.classList.contains('lw-select') || wrapper.classList.contains('ol-select')) {
        return false;
    }
    return !wrapper.closest(LUKER_SURFACE_SELECTOR);
}

function isCoarseTouchDevice(win) {
    try {
        return Boolean(win?.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches);
    } catch {
        return false;
    }
}

function cls(compatPrefix, base, ...extras) {
    const out = [base];
    if (compatPrefix) {
        out.push(base.replace(/^luker-select/, compatPrefix));
    }
    for (const extra of extras) {
        if (extra) out.push(extra);
    }
    return out.join(' ');
}

function buildOwnerKey(selectEl) {
    const base = String(selectEl.id || 'select')
        .trim()
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        || 'select';
    return `luker-select-owner-${base}-${++ownerCounter}`;
}

function normalizeToArray(value) {
    if (Array.isArray(value)) {
        return [...new Set(value.map((v) => String(v ?? '')))];
    }
    if (value === null || value === undefined || value === '') {
        return [];
    }
    return [String(value)];
}

/**
 * Progressively enhance an existing `<select>` into a unified `luker-select` control.
 * Idempotent: calling again updates options and re-syncs without double-wrapping.
 *
 * @param {HTMLSelectElement} selectEl
 * @param {{
 *   mode?: 'single' | 'multiple',
 *   searchable?: 'auto' | boolean,
 *   allowClear?: boolean,
 *   closeOnSelect?: boolean,
 *   placeholder?: string,
 *   searchPlaceholder?: string,
 *   emptyText?: string,
 *   follow?: boolean,
 *   preserveSelectionOrder?: boolean,
 *   resolveModel?: ((currentValue: string) => object) | null,
 *   model?: object | null,
 *   syncBackingOptions?: boolean,
 *   renderOption?: ((item: object, ctx: object) => Node | string | null | undefined) | null,
 *   renderSelection?: ((item: object | null, ctx: object) => Node | string | null | undefined) | null,
 *   matchOption?: ((query: string, item: object) => boolean) | null,
 *   sortOptions?: ((items: Array<object>) => Array<object>) | null,
 *   actions?: object | null,
 *   ariaLabel?: string,
 *   wrapperClassName?: string,
 *   dropdownClassName?: string,
 *   translate?: Function | null,
 *   ownedWrapper?: boolean,
 *   compatClassPrefix?: string,
 * }} [options]
 */
export function enhanceLukerSelect(selectEl, options = {}) {
    if (!(selectEl instanceof HTMLSelectElement)) {
        throw new TypeError('luker-select: enhanceLukerSelect requires an HTMLSelectElement');
    }

    const existing = CONTROLLERS.get(selectEl);
    if (existing) {
        existing.configure(options);
        existing.sync();
        return existing.handle;
    }

    const doc = selectEl.ownerDocument || document;
    ensureLukerSelectStyles(doc);

    const panelId = `luker-select-panel-${++panelCounter}`;
    const ownerKey = buildOwnerKey(selectEl);
    const originalTabIndex = selectEl.getAttribute('tabindex');
    const originalAriaHidden = selectEl.getAttribute('aria-hidden');

    let cfg = {
        mode: undefined,
        searchable: 'auto',
        allowClear: false,
        closeOnSelect: undefined,
        placeholder: '',
        searchPlaceholder: '',
        emptyText: '',
        follow: false,
        preserveSelectionOrder: false,
        resolveModel: null,
        model: null,
        syncBackingOptions: false,
        renderOption: null,
        renderSelection: null,
        matchOption: null,
        sortOptions: null,
        actions: null,
        ariaLabel: '',
        wrapperClassName: '',
        dropdownClassName: '',
        translate: null,
        ownedWrapper: false,
        compatClassPrefix: '',
        classicTextPole: undefined,
        ...options,
    };

    const isMultiple = cfg.mode === 'multiple' || (cfg.mode !== 'single' && Boolean(selectEl.multiple));
    if (isMultiple && !selectEl.multiple) {
        selectEl.multiple = true;
    }

    const compat = cfg.compatClassPrefix || '';
    const wrapper = doc.createElement('div');
    wrapper.className = cls(compat, 'luker-select', isMultiple ? 'is-multiple' : '', cfg.wrapperClassName);
    wrapper.dataset.selectEnhanced = '1';
    if (compat === 'luker-gpselect') {
        wrapper.dataset.gpselectEnhanced = '1';
    }

    if (selectEl.parentNode) {
        selectEl.parentNode.insertBefore(wrapper, selectEl);
    }
    wrapper.appendChild(selectEl);

    selectEl.classList.add('luker-select-native');
    if (compat) {
        selectEl.classList.add(`${compat}-native`);
    }
    selectEl.setAttribute('tabindex', '-1');
    selectEl.setAttribute('aria-hidden', 'true');

    const getI18n = () => createI18n(cfg.translate);

    // Build trigger DOM:
    // - Single mode: `<button role="combobox">` (clear button is a sibling inside wrapper).
    // - Multiple mode: `<div tabindex="0" role="combobox">` so chip remove buttons are valid non-nested buttons.
    const labelSpan = h('span', { class: cls(compat, 'luker-select-trigger__label') });
    const chipsWrap = isMultiple ? h('span', { class: 'luker-select-chips' }) : null;
    const caretSpan = h('span', { class: cls(compat, 'luker-select-trigger__caret'), 'aria-hidden': 'true' },
        sharedIcon('chevronDown', { size: 13 }));

    const useTextPole = shouldInheritTextPole(selectEl, wrapper, cfg.classicTextPole);
    const trigger = isMultiple
        ? h('div', {
            class: cls(compat, 'luker-select-trigger', 'is-multiple', useTextPole ? 'text_pole' : ''),
            role: 'combobox',
            tabindex: '0',
            'aria-haspopup': 'listbox',
            'aria-expanded': 'false',
            'aria-controls': panelId,
        }, chipsWrap, caretSpan)
        : h('button', {
            type: 'button',
            class: cls(compat, 'luker-select-trigger', useTextPole ? 'text_pole' : ''),
            role: 'combobox',
            'aria-haspopup': 'listbox',
            'aria-expanded': 'false',
            'aria-controls': panelId,
        }, labelSpan, caretSpan);

    const clearSelectionBtn = h('button', {
        type: 'button',
        class: 'luker-select-clear',
        'aria-label': getI18n()('Clear selection'),
        title: getI18n()('Clear selection'),
        hidden: true,
        onClick: (event) => {
            event.preventDefault();
            event.stopPropagation();
            clearAllValues();
        },
    }, sharedIcon('x', { size: 12 }));

    wrapper.appendChild(trigger);
    wrapper.appendChild(clearSelectionBtn);

    const persistentAbort = new AbortController();
    /** @type {Map<string, boolean>} user-toggled expand/collapse memory for this session */
    const userToggledGroups = new Map();
    /** @type {string[]} ordered selected values when preserveSelectionOrder is true */
    let selectedOrder = isMultiple
        ? Array.from(selectEl.selectedOptions, (opt) => String(opt.value ?? ''))
        : [];

    let currentModel = emptyModel();
    let panel = null;
    let searchWrap = null;
    let searchInput = null;
    let searchClearBtn = null;
    let groupToolbarEl = null;
    let listEl = null;
    let bulkToolbarEl = null;
    let openAbort = null;
    let activeExpanded = new Set();
    let preSearchExpanded = null;
    let searchQuery = '';
    let activeRowIndex = -1;
    let visibleRows = [];
    let destroyed = false;
    let actionExt = null;
    let observer = null;
    let inInternalMutation = false;
    let inNativeSetterSync = false;

    const handleSelectMutations = (mutations) => {
        if (destroyed) return;
        const hasSubtreeChange = mutations.some((m) => (
            m.type === 'childList'
            || m.type === 'characterData'
            || m.target !== selectEl
        ));
        if (hasSubtreeChange) {
            currentModel = resolveCurrentModel();
            if (isMultiple && cfg.preserveSelectionOrder) {
                const liveSelected = Array.from(selectEl.selectedOptions, (opt) => String(opt.value ?? ''));
                const liveSet = new Set(liveSelected);
                selectedOrder = selectedOrder.filter((v) => liveSet.has(v));
                for (const v of liveSelected) {
                    if (!selectedOrder.includes(v)) selectedOrder.push(v);
                }
            }
            actionExt?.pruneSelection?.();
            syncTriggerAppearance();
            if (panel) {
                renderList({ keepActiveRow: true });
                syncBulkToolbar();
                positionPanel();
            }
            return;
        }
        syncTriggerAppearance();
    };

    const runInternalSelectMutation = (fn) => {
        if (inInternalMutation) {
            return fn();
        }
        const pendingExternal = observer ? observer.takeRecords() : [];
        if (pendingExternal.length > 0) {
            handleSelectMutations(pendingExternal);
        }
        inInternalMutation = true;
        try {
            return fn();
        } finally {
            observer?.takeRecords();
            inInternalMutation = false;
        }
    };

    const rebuildActionExt = () => {
        if (actionExt) {
            actionExt.destroy();
            actionExt = null;
        }
        if (!cfg.actions || typeof cfg.actions !== 'object') return;
        actionExt = createActionableExtensions({
            selectEl,
            ownerKey,
            actions: cfg.actions,
            translate: getI18n(),
            rerender: () => refreshOpen(),
            getRenderedSelectableValues: () => {
                if (!listEl) return [];
                const values = [];
                for (const cb of listEl.querySelectorAll('.luker-select-option__checkbox')) {
                    if (cb instanceof HTMLElement && cb.dataset.lukerActionOwner === ownerKey) {
                        values.push(String(cb.dataset.optionValue ?? ''));
                    }
                }
                return values;
            },
            getMountTarget: () => resolveMountTarget(trigger),
            onGroupDeleted: (groupId) => {
                userToggledGroups.delete(groupId);
                activeExpanded.delete(groupId);
                preSearchExpanded?.delete(groupId);
            },
            onSelectionChange: () => {
                syncCheckboxTicks();
                syncBulkToolbar();
                positionPanel();
            },
            close: () => close({ restoreFocus: false }),
        });
    };

    rebuildActionExt();

    const shouldCloseOnSelect = () => (
        cfg.closeOnSelect !== undefined ? Boolean(cfg.closeOnSelect) : !isMultiple
    );

    const hasCustomModelSource = () => (
        typeof cfg.resolveModel === 'function' || Boolean(cfg.model)
    );

    const resolveCurrentModel = (valueOverride) => {
        let baseModel;
        if (typeof cfg.resolveModel === 'function') {
            const val = valueOverride !== undefined ? String(valueOverride ?? '') : String(selectEl.value ?? '');
            baseModel = normalizeModel(cfg.resolveModel(val));
        } else if (cfg.model) {
            baseModel = normalizeModel(cfg.model);
        } else {
            baseModel = readNativeModel(selectEl, actionExt);
        }
        return sortModelItems(baseModel, cfg.sortOptions);
    };

    const getOrderedSelectedValues = () => {
        if (!isMultiple) {
            if (!hasCustomModelSource() && selectEl.selectedIndex < 0) {
                return [];
            }
            return [String(selectEl.value ?? '')];
        }
        const liveSelected = Array.from(selectEl.selectedOptions, (opt) => String(opt.value ?? ''));
        if (!cfg.preserveSelectionOrder) {
            return liveSelected;
        }
        const liveSet = new Set(liveSelected);
        const ordered = selectedOrder.filter((v) => liveSet.has(v));
        for (const v of liveSelected) {
            if (!ordered.includes(v)) {
                ordered.push(v);
            }
        }
        selectedOrder = ordered;
        return [...selectedOrder];
    };

    const findItemByValue = (val) => {
        const strVal = String(val ?? '');
        const fromModel = currentModel.flatOptions.find((o) => String(o.value ?? '') === strVal);
        if (fromModel) return fromModel;
        const opt = Array.from(selectEl.options).find((o) => o.value === strVal);
        if (opt) return optionToItem(opt);
        return null;
    };

    const appendRenderedNode = (target, rendered, fallbackText) => {
        if (rendered instanceof Node) {
            target.appendChild(rendered);
        } else if (typeof rendered === 'string') {
            target.textContent = rendered;
        } else {
            target.textContent = fallbackText;
        }
    };

    const reorderPreservedOptions = (orderedValues) => {
        if (!cfg.preserveSelectionOrder) return;
        for (const val of orderedValues) {
            const opt = Array.from(selectEl.options).find((o) => o.value === val);
            if (opt && opt.parentNode) {
                opt.parentNode.appendChild(opt);
            }
        }
    };

    const syncTriggerAppearance = () => {
        const isDisabled = Boolean(selectEl.disabled);
        const isHidden = Boolean(selectEl.hidden);
        wrapper.hidden = isHidden;
        wrapper.classList.toggle('is-disabled', isDisabled);
        wrapper.classList.toggle('flex1', selectEl.classList.contains('flex1'));
        wrapper.classList.toggle('displayNone', selectEl.classList.contains('displayNone'));
        wrapper.classList.toggle('hidden', selectEl.classList.contains('hidden'));

        if (isMultiple) {
            trigger.setAttribute('aria-disabled', isDisabled ? 'true' : 'false');
            trigger.setAttribute('tabindex', isDisabled ? '-1' : '0');
        } else {
            trigger.disabled = isDisabled;
        }

        const ariaLabel = cfg.ariaLabel || selectEl.getAttribute('aria-label') || '';
        if (ariaLabel) {
            trigger.setAttribute('aria-label', ariaLabel);
        } else {
            trigger.removeAttribute('aria-label');
        }
        const ariaLabelledBy = selectEl.getAttribute('aria-labelledby');
        if (ariaLabelledBy) {
            trigger.setAttribute('aria-labelledby', ariaLabelledBy);
        } else {
            trigger.removeAttribute('aria-labelledby');
        }

        const clearLabel = getI18n()('Clear selection');
        clearSelectionBtn.title = clearLabel;
        clearSelectionBtn.setAttribute('aria-label', clearLabel);

        if (isMultiple) {
            const selectedVals = getOrderedSelectedValues();
            clear(chipsWrap);

            if (selectedVals.length === 0) {
                const placeholderText = cfg.placeholder || '';
                chipsWrap.appendChild(h('span', {
                    class: 'luker-select-trigger__placeholder',
                    text: placeholderText,
                }));
                trigger.title = placeholderText;
            } else {
                const labels = [];
                for (const val of selectedVals) {
                    const item = findItemByValue(val) || { value: val, label: val };
                    const labelText = String(item.label ?? val);
                    labels.push(labelText);

                    const chipLabel = h('span', { class: 'luker-select-chip__label' });
                    if (typeof cfg.renderSelection === 'function') {
                        appendRenderedNode(chipLabel, cfg.renderSelection(item, { value: val, multiple: true, chip: true }), labelText);
                    } else {
                        chipLabel.textContent = labelText;
                    }

                    const removeBtn = h('button', {
                        type: 'button',
                        class: 'luker-select-chip__remove',
                        'aria-label': `${getI18n()('Remove')} ${labelText}`,
                        disabled: isDisabled,
                        onClick: (event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            if (selectEl.disabled) return;
                            deselectMultiValue(val);
                        },
                    }, sharedIcon('x', { size: 10 }));

                    chipsWrap.appendChild(h('span', {
                        class: 'luker-select-chip',
                        dataset: { value: val },
                    }, chipLabel, removeBtn));
                }
                trigger.title = labels.join(', ');
            }

            const showClear = Boolean(cfg.allowClear) && selectedVals.length > 0 && !isDisabled;
            clearSelectionBtn.hidden = !showClear;
            wrapper.classList.toggle('has-clear', showClear);
        } else {
            const hasSelection = hasCustomModelSource() || selectEl.selectedIndex >= 0;
            const val = hasSelection ? String(selectEl.value ?? '') : '';
            const item = hasSelection ? findItemByValue(val) : null;
            const displayText = hasSelection
                ? String(item?.label ?? val)
                : String(cfg.placeholder || '');

            clear(labelSpan);
            if (typeof cfg.renderSelection === 'function') {
                appendRenderedNode(labelSpan, cfg.renderSelection(item, { value: val, multiple: false }), displayText);
            } else {
                labelSpan.textContent = displayText;
            }
            labelSpan.classList.toggle('is-placeholder', !hasSelection);
            trigger.title = displayText;

            const firstValue = selectEl.options.length > 0
                ? selectEl.options[0].value
                : (currentModel.flatOptions[0]?.value ?? '');
            const isFollow = Boolean(cfg.follow) && hasSelection && val === String(firstValue);
            trigger.classList.toggle('is-follow', isFollow);
            runInternalSelectMutation(() => {
                selectEl.classList.toggle('is-follow', isFollow);
            });

            const showClear = Boolean(cfg.allowClear) && hasSelection && val !== '' && !isDisabled;
            clearSelectionBtn.hidden = !showClear;
            wrapper.classList.toggle('has-clear', showClear);
        }

        if ((isDisabled || isHidden || selectEl.classList.contains('displayNone')) && panel) {
            close({ restoreFocus: false });
        }
    };

    const sync = (nextValue) => {
        if (destroyed) return;
        currentModel = resolveCurrentModel(isMultiple ? undefined : nextValue);
        runInternalSelectMutation(() => {
            if (cfg.syncBackingOptions) {
                syncNativeOptions(selectEl, currentModel.flatOptions, nextValue, isMultiple);
            } else if (nextValue !== undefined) {
                if (isMultiple) {
                    const ordered = normalizeToArray(nextValue);
                    const set = new Set(ordered);
                    for (const opt of selectEl.options) {
                        opt.selected = set.has(opt.value);
                    }
                    if (cfg.preserveSelectionOrder) {
                        selectedOrder = ordered.filter((v) => Array.from(selectEl.options).some((o) => o.value === v));
                        reorderPreservedOptions(selectedOrder);
                    }
                } else {
                    selectEl.value = String(nextValue ?? '');
                }
            }
        });
        syncTriggerAppearance();
        actionExt?.pruneSelection?.();
        if (panel) {
            renderList();
            syncBulkToolbar();
            positionPanel();
        }
    };

    const refreshOpen = () => {
        if (destroyed) return;
        const prevScrollTop = listEl?.scrollTop ?? 0;
        currentModel = resolveCurrentModel();
        if (cfg.syncBackingOptions) {
            runInternalSelectMutation(() => {
                syncNativeOptions(selectEl, currentModel.flatOptions, undefined, isMultiple);
            });
        }
        actionExt?.pruneSelection?.();
        syncTriggerAppearance();
        if (panel) {
            renderList({ keepActiveRow: true });
            syncBulkToolbar();
            if (listEl) {
                listEl.scrollTop = prevScrollTop;
            }
            positionPanel();
        }
    };

    const shouldShowSearch = () => {
        if (cfg.searchable === true) return true;
        if (cfg.searchable === false) return false;
        if (isMultiple) return true;
        if (actionExt) return true;
        if (currentModel.groups.length > 0) return true;
        return currentModel.flatOptions.length >= AUTO_SEARCH_THRESHOLD;
    };

    const isTriggerHidden = () => {
        if (!trigger.isConnected) return true;
        const win = doc.defaultView || globalThis.window;
        if (typeof trigger.getClientRects === 'function') {
            const rects = trigger.getClientRects();
            const hasLayoutEngine = Boolean(doc.documentElement?.getClientRects?.().length);
            if (rects.length === 0 && (hasLayoutEngine || Object.prototype.hasOwnProperty.call(trigger, 'getClientRects'))) {
                return true;
            }
        }
        if (win?.getComputedStyle) {
            for (let cur = trigger; cur instanceof Element; cur = cur.parentElement) {
                if (cur.hidden || cur.classList?.contains('closedDrawer')) return true;
                if (win.getComputedStyle(cur).display === 'none') return true;
            }
        }
        return false;
    };

    const positionPanel = () => {
        if (!panel) return;
        if (isTriggerHidden()) {
            close({ restoreFocus: false });
            return;
        }

        const win = doc.defaultView || globalThis.window;
        const rect = trigger.getBoundingClientRect();
        const vv = win?.visualViewport;
        const vpLeft = vv?.offsetLeft ?? 0;
        const vpTop = vv?.offsetTop ?? 0;
        const vpWidth = vv?.width ?? win?.innerWidth ?? doc.documentElement?.clientWidth ?? 1024;
        const vpHeight = vv?.height ?? win?.innerHeight ?? doc.documentElement?.clientHeight ?? 768;
        const margin = 8;
        const maxWidth = Math.max(120, vpWidth - margin * 2);
        const width = Math.min(maxWidth, Math.max(rect.width || 0, Math.min(280, maxWidth)));

        const left = Math.min(
            Math.max(vpLeft + margin, rect.left),
            Math.max(vpLeft + margin, vpLeft + vpWidth - width - margin),
        );

        const spaceBelow = Math.max(0, (vpTop + vpHeight) - rect.bottom - margin);
        const spaceAbove = Math.max(0, rect.top - vpTop - margin);
        const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
        const availableHeight = Math.max(120, (openAbove ? spaceAbove : spaceBelow) - 4);
        const chromeHeight = (searchWrap?.offsetHeight || (searchWrap ? 43 : 0))
            + (groupToolbarEl?.offsetHeight || (groupToolbarEl ? 34 : 0))
            + (bulkToolbarEl?.offsetHeight || (bulkToolbarEl ? 38 : 0));
        const listMaxHeight = Math.max(80, availableHeight - chromeHeight);

        panel.style.position = 'fixed';
        panel.style.margin = '0';
        panel.style.left = `${Math.round(left)}px`;
        panel.style.width = `${Math.round(width)}px`;
        panel.style.maxHeight = `${Math.round(availableHeight)}px`;
        if (listEl) {
            listEl.style.maxHeight = `${Math.round(listMaxHeight)}px`;
        }

        const measuredHeight = Math.min(availableHeight, panel.offsetHeight || Math.min(availableHeight, 320));
        const top = openAbove
            ? Math.max(vpTop + margin, rect.top - measuredHeight - 4)
            : Math.min(Math.max(vpTop + margin, vpTop + vpHeight - measuredHeight - margin), rect.bottom + 4);
        panel.style.top = `${Math.round(top)}px`;
        panel.dataset.placement = openAbove ? 'above' : 'below';
    };

    const setActiveRow = (index, { scroll = true } = {}) => {
        if (!visibleRows.length) {
            activeRowIndex = -1;
            trigger.removeAttribute('aria-activedescendant');
            return;
        }
        const bounded = ((index % visibleRows.length) + visibleRows.length) % visibleRows.length;
        if (activeRowIndex >= 0 && visibleRows[activeRowIndex]) {
            visibleRows[activeRowIndex].removeAttribute('data-active');
        }
        activeRowIndex = bounded;
        const row = visibleRows[activeRowIndex];
        row.dataset.active = 'true';
        if (row.id) {
            trigger.setAttribute('aria-activedescendant', row.id);
        }
        if (scroll && typeof row.scrollIntoView === 'function') {
            row.scrollIntoView({ block: 'nearest' });
        }
    };

    const syncCheckboxTicks = () => {
        if (!listEl || !actionExt) return;
        for (const cb of listEl.querySelectorAll('.luker-select-option__checkbox')) {
            if (cb instanceof HTMLInputElement && cb.dataset.lukerActionOwner === ownerKey) {
                cb.checked = actionExt.selection.has(cb.dataset.optionValue);
            }
        }
    };

    const syncBulkToolbar = () => {
        if (!panel) return;
        if (bulkToolbarEl) {
            bulkToolbarEl.remove();
            bulkToolbarEl = null;
        }
        const nextToolbar = actionExt?.renderBulkToolbar?.() || null;
        panel.classList.toggle('is-multiselect-active', Boolean(nextToolbar));
        if (nextToolbar) {
            bulkToolbarEl = nextToolbar;
            panel.appendChild(nextToolbar);
        }
    };

    const deselectMultiValue = (value) => {
        const strVal = String(value ?? '');
        let changed = false;
        runInternalSelectMutation(() => {
            for (const opt of selectEl.options) {
                if (opt.value === strVal && opt.selected) {
                    opt.selected = false;
                    changed = true;
                }
            }
        });
        if (cfg.preserveSelectionOrder) {
            selectedOrder = selectedOrder.filter((v) => v !== strVal);
        }
        syncTriggerAppearance();
        if (panel) {
            renderList({ keepActiveRow: true });
            positionPanel();
        }
        if (changed) {
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
    };

    const clearAllValues = () => {
        if (selectEl.disabled) return;
        if (isMultiple) {
            let changed = false;
            runInternalSelectMutation(() => {
                for (const opt of selectEl.options) {
                    if (opt.selected) {
                        opt.selected = false;
                        changed = true;
                    }
                }
            });
            selectedOrder = [];
            syncTriggerAppearance();
            if (panel) {
                renderList({ keepActiveRow: true });
                positionPanel();
            }
            if (changed) {
                selectEl.dispatchEvent(new Event('change', { bubbles: true }));
            }
            return;
        }

        const hasEmptyOption = Array.from(selectEl.options).some((opt) => opt.value === '');
        const wasSelected = selectEl.selectedIndex >= 0 && selectEl.value !== '';
        runInternalSelectMutation(() => {
            if (hasEmptyOption) {
                selectEl.value = '';
            } else {
                selectEl.selectedIndex = -1;
            }
        });
        syncTriggerAppearance();
        if (panel) {
            renderList({ keepActiveRow: true });
            positionPanel();
        }
        if (wasSelected) {
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
    };

    const selectSingleValue = (nextValue) => {
        const strVal = String(nextValue ?? '');
        const wasUnselected = !hasCustomModelSource() && selectEl.selectedIndex < 0;
        const changed = wasUnselected || selectEl.value !== strVal;
        if (shouldCloseOnSelect()) {
            close({ restoreFocus: true });
        }
        if (!changed) {
            return;
        }
        runInternalSelectMutation(() => {
            selectEl.value = strVal;
        });
        syncTriggerAppearance();
        if (panel) {
            renderList({ keepActiveRow: true });
            positionPanel();
        }
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const toggleMultiValue = (nextValue) => {
        const strVal = String(nextValue ?? '');
        const opt = Array.from(selectEl.options).find((o) => o.value === strVal);
        if (!opt || opt.disabled) return;
        const nextSelected = !opt.selected;
        runInternalSelectMutation(() => {
            opt.selected = nextSelected;
            if (cfg.preserveSelectionOrder) {
                if (nextSelected) {
                    selectedOrder = [...selectedOrder.filter((v) => v !== strVal), strVal];
                    if (opt.parentNode) {
                        opt.parentNode.appendChild(opt);
                    }
                } else {
                    selectedOrder = selectedOrder.filter((v) => v !== strVal);
                }
            }
        });
        syncTriggerAppearance();
        if (shouldCloseOnSelect()) {
            close({ restoreFocus: true });
        } else if (panel) {
            renderList({ keepActiveRow: true });
            positionPanel();
        }
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const toggleGroup = (groupId, forceState) => {
        const nextExpanded = forceState !== undefined ? Boolean(forceState) : !activeExpanded.has(groupId);
        if (nextExpanded) {
            activeExpanded.add(groupId);
        } else {
            activeExpanded.delete(groupId);
        }
        userToggledGroups.set(groupId, nextExpanded);
        renderList({ preserveGroupFocusId: groupId });
        positionPanel();
    };

    const renderList = ({ preserveGroupFocusId = '', scrollToSelected = false, keepActiveRow = false } = {}) => {
        if (!listEl) return;
        const prevActiveVal = keepActiveRow && activeRowIndex >= 0
            ? (visibleRows[activeRowIndex]?.dataset?.value ?? '')
            : '';
        clear(listEl);
        visibleRows = [];

        const i18n = getI18n();
        const filtered = filterModelForQuery(currentModel, searchQuery, cfg.matchOption);
        const selectedSet = new Set(getOrderedSelectedValues());
        const useActionRowTag = Boolean(actionExt?.hasRowControls);
        const useActionGroupTag = Boolean(actionExt?.hasGroups);
        let rowSeq = 0;

        const makeOptionRow = (item, { depth = 0, parentGroupId = '', inGroup = false } = {}) => {
            const val = String(item.value ?? '');
            const isSelected = selectedSet.has(val);
            const rowId = `${panelId}-row-${rowSeq++}`;
            const rowIdx = rowSeq - 1;
            const checkbox = actionExt?.renderRowCheckbox?.(item) || null;
            const rowActions = actionExt?.renderRowActions?.(item) || null;

            const contentEl = h('span', { class: cls(compat, 'luker-select-option__label') });
            if (typeof cfg.renderOption === 'function') {
                const customNode = cfg.renderOption(item, {
                    selected: isSelected,
                    active: false,
                    query: searchQuery.trim(),
                    depth,
                    inGroup,
                    multiple: isMultiple,
                    index: rowIdx,
                });
                appendRenderedNode(contentEl, customNode, String(item.label ?? ''));
            } else {
                contentEl.textContent = String(item.label ?? '');
            }

            const hasInteractiveContent = Boolean(contentEl.querySelector('a[href], button'));
            const useDivRowTag = useActionRowTag || hasInteractiveContent;

            const checkEl = !checkbox
                ? h('span', { class: cls(compat, 'luker-select-option__check'), 'aria-hidden': 'true' },
                    isSelected ? sharedIcon('check', { size: 13 }) : null)
                : null;

            const rowProps = {
                id: rowId,
                role: 'option',
                tabindex: '-1',
                class: cls(
                    compat,
                    'luker-select-option',
                    inGroup ? 'is-grouped' : '',
                    isSelected ? 'is-selected' : '',
                    item.missing ? 'is-missing' : '',
                    item.disabled ? 'is-disabled' : '',
                    useActionRowTag ? 'has-actions' : '',
                ),
                'aria-selected': isSelected ? 'true' : 'false',
                dataset: {
                    value: val,
                    ...(parentGroupId ? { parentGroupId } : {}),
                },
                onMouseenter: () => {
                    const idx = visibleRows.indexOf(row);
                    if (idx !== -1) setActiveRow(idx, { scroll: false });
                },
                onClick: (event) => {
                    if (item.disabled) return;
                    const interactiveTarget = event.target instanceof Element
                        ? event.target.closest('a[href], button')
                        : null;
                    if (interactiveTarget && interactiveTarget !== row) {
                        return;
                    }
                    if (actionExt?.isBatchActive() && actionExt.canSelectItemForBulk(item)) {
                        event.preventDefault();
                        event.stopPropagation();
                        actionExt.toggleRowSelection(item);
                        return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    if (isMultiple) {
                        toggleMultiValue(val);
                    } else {
                        selectSingleValue(val);
                    }
                },
            };

            if (!useDivRowTag) {
                rowProps.type = 'button';
                rowProps.disabled = Boolean(item.disabled);
            } else if (item.disabled) {
                rowProps['aria-disabled'] = 'true';
            }

            const row = h(
                useDivRowTag ? 'div' : 'button',
                rowProps,
                checkbox,
                contentEl,
                rowActions,
                checkEl,
            );
            if (inGroup) {
                row.style.setProperty('--select-depth', String(depth));
                if (compat === 'luker-gpselect') {
                    row.style.setProperty('--gp-depth', String(depth));
                }
            }
            visibleRows.push(row);
            return row;
        };

        const renderGroupNodes = (nodes, parentGroupId = '') => {
            for (const node of nodes) {
                const isExpanded = filtered.searching || activeExpanded.has(node.id);
                const rowId = `${panelId}-row-${rowSeq++}`;
                const groupActions = actionExt?.renderGroupHeaderActions?.(node) || null;
                const headerProps = {
                    id: rowId,
                    tabindex: '-1',
                    class: cls(compat, 'luker-select-group', isExpanded ? 'is-expanded' : ''),
                    'aria-expanded': isExpanded ? 'true' : 'false',
                    dataset: {
                        groupId: node.id,
                        ...(parentGroupId ? { parentGroupId } : {}),
                    },
                    onMouseenter: () => {
                        const idx = visibleRows.indexOf(header);
                        if (idx !== -1) setActiveRow(idx, { scroll: false });
                    },
                    onClick: (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        if (!filtered.searching) {
                            toggleGroup(node.id);
                        }
                    },
                };
                if (!useActionGroupTag) {
                    headerProps.type = 'button';
                } else {
                    headerProps.role = 'button';
                }
                const header = h(
                    useActionGroupTag ? 'div' : 'button',
                    headerProps,
                    h('span', { class: cls(compat, 'luker-select-group__chevron'), 'aria-hidden': 'true' },
                        sharedIcon('chevronRight', { size: 12 })),
                    h('span', { class: cls(compat, 'luker-select-group__name'), text: node.name }),
                    h('span', { class: cls(compat, 'luker-select-group__count'), text: `(${node.totalCount})` }),
                    groupActions,
                );
                header.style.setProperty('--select-depth', String(node.depth));
                if (compat === 'luker-gpselect') {
                    header.style.setProperty('--gp-depth', String(node.depth));
                }
                visibleRows.push(header);
                put(listEl, header);

                if (isExpanded) {
                    for (const item of node.items || []) {
                        put(listEl, makeOptionRow(item, {
                            depth: node.depth + 1,
                            parentGroupId: node.id,
                            inGroup: true,
                        }));
                    }
                    if (node.children?.length) {
                        renderGroupNodes(node.children, node.id);
                    }
                }
            }
        };

        for (const item of filtered.pinned) {
            put(listEl, makeOptionRow(item));
        }

        const hasBody = filtered.ungrouped.length > 0 || filtered.groups.length > 0;
        if (filtered.pinned.length > 0 && hasBody) {
            put(listEl, h('div', { class: cls(compat, 'luker-select-divider'), role: 'separator' }));
        }

        for (const item of filtered.ungrouped) {
            put(listEl, makeOptionRow(item));
        }

        renderGroupNodes(filtered.groups);

        if (visibleRows.length === 0) {
            const emptyLabel = cfg.emptyText || i18n('No matching options');
            put(listEl, h('div', { class: cls(compat, 'luker-select-empty'), role: 'status', text: emptyLabel }));
            activeRowIndex = -1;
            trigger.removeAttribute('aria-activedescendant');
            return;
        }

        let initialIdx = 0;
        if (preserveGroupFocusId) {
            const groupIdx = visibleRows.findIndex((row) => row.dataset.groupId === preserveGroupFocusId);
            if (groupIdx !== -1) initialIdx = groupIdx;
        } else if (prevActiveVal) {
            const prevIdx = visibleRows.findIndex((row) => row.dataset.value === prevActiveVal);
            if (prevIdx !== -1) initialIdx = prevIdx;
        } else {
            const selIdx = visibleRows.findIndex((row) => row.classList.contains('is-selected'));
            if (selIdx !== -1) initialIdx = selIdx;
        }
        setActiveRow(initialIdx, { scroll: scrollToSelected });
    };

    const close = ({ restoreFocus = false } = {}) => {
        if (!panel) return;
        const closingPanel = panel;
        panel = null;
        searchWrap = null;
        searchInput = null;
        searchClearBtn = null;
        groupToolbarEl = null;
        listEl = null;
        bulkToolbarEl = null;
        visibleRows = [];
        activeRowIndex = -1;
        searchQuery = '';
        preSearchExpanded = null;

        actionExt?.handleClose?.();

        if (openAbort) {
            openAbort.abort();
            openAbort = null;
        }
        if (activeOpenController === controller) {
            activeOpenController = null;
        }

        if (typeof closingPanel.hidePopover === 'function' && closingPanel.hasAttribute('popover')) {
            try {
                closingPanel.hidePopover();
            } catch {
                // Popover may already be closed when an ancestor dialog closed.
            }
        }
        closingPanel.remove();

        trigger.setAttribute('aria-expanded', 'false');
        trigger.removeAttribute('aria-activedescendant');
        wrapper.classList.remove('is-open');

        if (restoreFocus && trigger.isConnected && !selectEl.disabled) {
            trigger.focus({ preventScroll: true });
        }
    };

    const open = () => {
        if (destroyed || selectEl.disabled || selectEl.hidden || !trigger.isConnected) return;
        if (panel) return;

        if (activeOpenController && activeOpenController !== controller) {
            activeOpenController.close({ restoreFocus: false });
        }

        currentModel = resolveCurrentModel();
        if (cfg.syncBackingOptions) {
            runInternalSelectMutation(() => {
                syncNativeOptions(selectEl, currentModel.flatOptions, undefined, isMultiple);
            });
        }
        syncTriggerAppearance();

        activeExpanded = new Set();
        for (const [gid, expanded] of userToggledGroups.entries()) {
            if (expanded) activeExpanded.add(gid);
        }
        for (const selectedVal of getOrderedSelectedValues()) {
            const ancestors = currentModel.ancestorGroupIdsByValue.get(selectedVal) || [];
            for (const gid of ancestors) {
                activeExpanded.add(gid);
            }
        }
        searchQuery = '';
        preSearchExpanded = null;

        const i18n = getI18n();
        const placeholderText = cfg.searchPlaceholder || i18n('Search...');
        const showSearch = shouldShowSearch();
        const mountContainer = resolveMountTarget(trigger);
        const useSearchTextPole = trigger.classList.contains('text_pole')
            && !trigger.closest(LUKER_SURFACE_SELECTOR)
            && !mountContainer.closest(LUKER_SURFACE_SELECTOR);

        if (showSearch) {
            const clearLabel = i18n('Clear search');
            searchInput = h('input', {
                type: 'search',
                class: cls(compat, 'luker-select-search__input', useSearchTextPole ? 'text_pole' : ''),
                placeholder: placeholderText,
                'aria-label': placeholderText,
                autocomplete: 'off',
                spellcheck: 'false',
            });
            searchClearBtn = h('button', {
                type: 'button',
                class: cls(compat, 'luker-select-search__clear'),
                'aria-label': clearLabel,
                title: clearLabel,
                hidden: true,
                onClick: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!searchInput) return;
                    searchInput.value = '';
                    handleSearchInput();
                    if (!isCoarseTouchDevice(doc.defaultView || globalThis.window)) {
                        searchInput.focus({ preventScroll: true });
                    }
                },
            }, sharedIcon('x', { size: 12 }));

            const handleSearchInput = () => {
                const nextQuery = String(searchInput?.value ?? '');
                const wasSearching = searchQuery.trim().length > 0;
                const nowSearching = nextQuery.trim().length > 0;
                if (!wasSearching && nowSearching) {
                    preSearchExpanded = new Set(activeExpanded);
                } else if (wasSearching && !nowSearching && preSearchExpanded) {
                    activeExpanded = new Set(preSearchExpanded);
                    preSearchExpanded = null;
                }
                searchQuery = nextQuery;
                if (searchClearBtn) searchClearBtn.hidden = nextQuery.length === 0;
                renderList();
                syncBulkToolbar();
                positionPanel();
            };

            searchInput.addEventListener('input', handleSearchInput);
            searchWrap = h('div', { class: cls(compat, 'luker-select-search') }, searchInput, searchClearBtn);
        }

        groupToolbarEl = actionExt?.renderGroupToolbar?.() || null;
        listEl = h('div', {
            class: cls(compat, 'luker-select-list'),
            role: 'listbox',
            'aria-multiselectable': isMultiple ? 'true' : null,
        });

        panel = h('div', {
            id: panelId,
            class: cls(compat, 'luker-select-panel', isMultiple ? 'is-multiple' : '', cfg.dropdownClassName),
            role: 'dialog',
            'aria-label': trigger.getAttribute('aria-label') || placeholderText,
        }, searchWrap, groupToolbarEl, listEl);

        mountContainer.appendChild(panel);

        if (typeof panel.showPopover === 'function') {
            panel.setAttribute('popover', 'manual');
            try {
                panel.showPopover();
            } catch {
                panel.removeAttribute('popover');
            }
        }

        activeOpenController = controller;
        trigger.setAttribute('aria-expanded', 'true');
        wrapper.classList.add('is-open');

        renderList({ scrollToSelected: true });
        syncBulkToolbar();
        positionPanel();

        openAbort = new AbortController();
        const { signal } = openAbort;
        const win = doc.defaultView || globalThis.window;
        const hostDialog = trigger.closest('dialog');
        const hostBackdrop = trigger.closest('.lw-dialog-backdrop');
        hostDialog?.addEventListener('close', () => close({ restoreFocus: false }), { signal });

        doc.addEventListener('pointerdown', (event) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (panel?.contains(target) || trigger.contains(target) || clearSelectionBtn.contains(target)) return;
            if (actionExt?.isInsideContextMenu(target)) return;
            if (target instanceof Element) {
                const targetDialog = target.closest('dialog[open]:not([closing])');
                if (targetDialog && targetDialog !== hostDialog && !panel?.contains(targetDialog)) return;
                const targetBackdrop = target.closest('.lw-dialog-backdrop');
                if (targetBackdrop && targetBackdrop !== hostBackdrop && !panel?.contains(targetBackdrop)) return;
            }
            close({ restoreFocus: false });
        }, { capture: true, signal });

        doc.addEventListener('keydown', (event) => {
            if (!panel || !panel.isConnected || !trigger.isConnected) {
                close({ restoreFocus: false });
                return;
            }
            const topDialog = getTopmostOpenDialog(doc);
            if (topDialog && topDialog !== trigger.closest('dialog[open]') && !panel.contains(topDialog)) {
                return;
            }
            const topBackdrop = Array.from(doc.querySelectorAll('.lw-dialog-backdrop')).pop() ?? null;
            if (topBackdrop && topBackdrop !== hostBackdrop && !panel.contains(topBackdrop)) {
                return;
            }
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (actionExt?.dismissContextMenuIfOpen?.()) {
                    return;
                }
                close({ restoreFocus: true });
                return;
            }
            if (event.key === 'Tab') {
                close({ restoreFocus: false });
                return;
            }
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                event.stopPropagation();
                if (visibleRows.length) {
                    setActiveRow(activeRowIndex < 0 ? 0 : activeRowIndex + 1);
                }
                return;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                event.stopPropagation();
                if (visibleRows.length) {
                    setActiveRow(activeRowIndex < 0 ? visibleRows.length - 1 : activeRowIndex - 1);
                }
                return;
            }

            const typingInSearch = Boolean(searchInput) && doc.activeElement === searchInput && Boolean(searchInput.value);
            const activeRow = activeRowIndex >= 0 ? visibleRows[activeRowIndex] : null;

            if (event.key === 'ArrowRight' && !typingInSearch && activeRow?.dataset.groupId) {
                const gid = activeRow.dataset.groupId;
                if (!searchQuery.trim() && !activeExpanded.has(gid)) {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleGroup(gid, true);
                }
                return;
            }
            if (event.key === 'ArrowLeft' && !typingInSearch && activeRow) {
                const gid = activeRow.dataset.groupId;
                if (gid && !searchQuery.trim() && activeExpanded.has(gid)) {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleGroup(gid, false);
                    return;
                }
                const parentId = activeRow.dataset.parentGroupId;
                if (parentId) {
                    const parentIdx = visibleRows.findIndex((r) => r.dataset.groupId === parentId);
                    if (parentIdx !== -1) {
                        event.preventDefault();
                        event.stopPropagation();
                        setActiveRow(parentIdx);
                    }
                }
                return;
            }
            if (event.key === 'Enter' && activeRow) {
                event.preventDefault();
                event.stopPropagation();
                if (activeRow.dataset.groupId) {
                    if (!searchQuery.trim()) {
                        toggleGroup(activeRow.dataset.groupId);
                    }
                } else if (!activeRow.disabled && activeRow.getAttribute('aria-disabled') !== 'true') {
                    const val = activeRow.dataset.value ?? '';
                    if (isMultiple) {
                        toggleMultiValue(val);
                    } else {
                        selectSingleValue(val);
                    }
                }
            }
        }, { capture: true, signal });

        doc.addEventListener('scroll', (event) => {
            if (panel && event.target instanceof Node && panel.contains(event.target)) {
                return;
            }
            positionPanel();
        }, { capture: true, passive: true, signal });

        win?.addEventListener('resize', positionPanel, { passive: true, signal });
        win?.visualViewport?.addEventListener('resize', positionPanel, { passive: true, signal });
        win?.visualViewport?.addEventListener('scroll', positionPanel, { passive: true, signal });

        if (searchInput && !isCoarseTouchDevice(win)) {
            searchInput.focus({ preventScroll: true });
        }
    };

    const destroy = () => {
        if (destroyed) return;
        close({ restoreFocus: false });
        destroyed = true;
        actionExt?.destroy?.();
        persistentAbort.abort();
        if (hostJQuery) {
            const jqSelect = hostJQuery(selectEl);
            if (typeof jqSelect?.off === 'function') {
                jqSelect.off('change.lukerSelect', onJQueryChange);
            }
        }
        observer.disconnect();
        CONTROLLERS.delete(selectEl);

        selectEl.classList.remove('luker-select-native');
        if (compat) {
            selectEl.classList.remove(`${compat}-native`);
        }
        if (originalTabIndex === null) {
            selectEl.removeAttribute('tabindex');
        } else {
            selectEl.setAttribute('tabindex', originalTabIndex);
        }
        if (originalAriaHidden === null) {
            selectEl.removeAttribute('aria-hidden');
        } else {
            selectEl.setAttribute('aria-hidden', originalAriaHidden);
        }

        if (!cfg.ownedWrapper && wrapper.parentNode) {
            wrapper.parentNode.insertBefore(selectEl, wrapper);
        }
        wrapper.remove();
    };

    trigger.addEventListener('click', (event) => {
        const target = event.target;
        if (target instanceof Element && target.closest('.luker-select-chip__remove')) {
            return;
        }
        event.preventDefault();
        if (panel) {
            close({ restoreFocus: true });
        } else {
            open();
        }
    }, { signal: persistentAbort.signal });

    trigger.addEventListener('keydown', (event) => {
        if (panel) return;
        if (event.isComposing || event.keyCode === 229) return;
        const target = event.target;
        if (target instanceof Element && target.closest('.luker-select-chip__remove')) {
            return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            open();
        }
    }, { signal: persistentAbort.signal });

    // Clicking `<label for="select_id">` focuses the native `<select>`: forward to visible trigger.
    selectEl.addEventListener('focus', () => {
        if (!destroyed && !selectEl.disabled && trigger.isConnected) {
            trigger.focus({ preventScroll: true });
        }
    }, { signal: persistentAbort.signal });

    const onNativeValueEvent = () => {
        if (destroyed) return;
        currentModel = resolveCurrentModel();
        if (isMultiple && cfg.preserveSelectionOrder) {
            const liveSelected = Array.from(selectEl.selectedOptions, (opt) => String(opt.value ?? ''));
            const liveSet = new Set(liveSelected);
            selectedOrder = selectedOrder.filter((v) => liveSet.has(v));
            for (const v of liveSelected) {
                if (!selectedOrder.includes(v)) selectedOrder.push(v);
            }
        }
        actionExt?.pruneSelection?.();
        syncTriggerAppearance();
        if (panel) {
            renderList({ keepActiveRow: true });
            syncBulkToolbar();
            positionPanel();
        }
    };

    ensureSelectPrototypeValueHooks(selectEl);

    selectEl.addEventListener('change', onNativeValueEvent, { signal: persistentAbort.signal });
    selectEl.addEventListener('input', onNativeValueEvent, { signal: persistentAbort.signal });

    const hostWin = doc.defaultView || globalThis.window;
    const hostJQuery = typeof hostWin?.jQuery === 'function'
        ? hostWin.jQuery
        : (typeof globalThis.jQuery === 'function' ? globalThis.jQuery : null);
    ensureJQuerySelectValHook(hostJQuery);
    const onJQueryChange = (event) => {
        if (event?.originalEvent) return;
        onNativeValueEvent();
    };
    if (hostJQuery) {
        const jqSelect = hostJQuery(selectEl);
        if (typeof jqSelect?.on === 'function') {
            jqSelect.on('change.lukerSelect', onJQueryChange);
        }
    }

    observer = new MutationObserver((mutations) => {
        if (!destroyed && !inInternalMutation) {
            handleSelectMutations(mutations);
        }
    });
    observer.observe(selectEl, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
            'disabled',
            'hidden',
            'style',
            'class',
            'aria-label',
            'aria-labelledby',
            'multiple',
            'label',
            'value',
            'selected',
        ],
    });

    const handle = {
        el: wrapper,
        select: selectEl,
        trigger,
        sync,
        refresh: refreshOpen,
        open,
        close: () => close({ restoreFocus: false }),
        isOpen: () => Boolean(panel),
        destroy,
    };

    const controller = {
        el: wrapper,
        select: selectEl,
        trigger,
        compatPrefix: compat,
        handle,
        configure(nextOpts = {}) {
            const actionsChanged = 'actions' in nextOpts && nextOpts.actions !== cfg.actions;
            cfg = { ...cfg, ...nextOpts };
            if (actionsChanged) {
                rebuildActionExt();
            }
        },
        sync,
        refresh: refreshOpen,
        close,
        isOpen: () => Boolean(panel),
        getPanel: () => panel,
        notifyNativePropertyWrite() {
            if (destroyed || inInternalMutation || inNativeSetterSync) return;
            inNativeSetterSync = true;
            try {
                onNativeValueEvent();
            } finally {
                inNativeSetterSync = false;
            }
        },
        runWithValueHookGuard(fn) {
            if (destroyed || inInternalMutation || inNativeSetterSync) {
                return fn();
            }
            inNativeSetterSync = true;
            try {
                const res = fn();
                onNativeValueEvent();
                return res;
            } finally {
                inNativeSetterSync = false;
            }
        },
    };

    wrapper[OVERLAY_DISMISS_SYMBOL] = () => close({ restoreFocus: false });
    CONTROLLERS.set(selectEl, controller);
    sync();

    return handle;
}

function populateSelectFromOptionList(selectEl, optionItems, value, multiple, preserveSelectionOrder) {
    const doc = selectEl.ownerDocument || document;
    const grouped = new Map();
    const ungrouped = [];

    for (const raw of optionItems) {
        const item = typeof raw === 'string'
            ? { value: raw, label: raw }
            : {
                value: String(raw?.value ?? ''),
                label: String(raw?.label ?? raw?.value ?? ''),
                disabled: Boolean(raw?.disabled),
                group: raw?.group ? String(raw.group) : '',
            };
        if (item.group) {
            if (!grouped.has(item.group)) {
                grouped.set(item.group, []);
            }
            grouped.get(item.group).push(item);
        } else {
            ungrouped.push(item);
        }
    }

    const createOptionEl = (item) => {
        const opt = doc.createElement('option');
        opt.value = item.value;
        opt.textContent = item.label;
        if (item.disabled) opt.disabled = true;
        return opt;
    };

    selectEl.textContent = '';
    for (const item of ungrouped) {
        selectEl.appendChild(createOptionEl(item));
    }
    for (const [groupLabel, items] of grouped.entries()) {
        const optgroup = doc.createElement('optgroup');
        optgroup.label = groupLabel;
        for (const item of items) {
            optgroup.appendChild(createOptionEl(item));
        }
        selectEl.appendChild(optgroup);
    }

    if (multiple) {
        const ordered = normalizeToArray(value);
        const set = new Set(ordered);
        for (const opt of selectEl.options) {
            opt.selected = set.has(opt.value);
        }
        if (preserveSelectionOrder) {
            for (const val of ordered) {
                const opt = Array.from(selectEl.options).find((o) => o.value === val);
                if (opt && opt.parentNode) opt.parentNode.appendChild(opt);
            }
        }
    } else if (value !== undefined) {
        selectEl.value = String(value ?? '');
    }
}

/**
 * Create a new `luker-select` control for Classic ST, Workbench, or Lens surfaces.
 * Returns the root `.luker-select` element augmented with synced `.value`, `.selectedIndex`,
 * `.disabled`, `.options`, `.select`, `.trigger`, `.sync()`, `.refresh()`, and `.destroy()`.
 *
 * `dataset` entries are applied ONLY to the backing `<select>` (single source of truth) so
 * DOM queries like `querySelector('[data-role="..."]')` and E2E helpers always resolve to the
 * real `<select>` rather than the outer `.luker-select` wrapper `<div>`.
 *
 * @param {object} [options]
 * @returns {HTMLDivElement & { value: string | string[], selectedIndex: number, disabled: boolean, options: HTMLOptionsCollection, select: HTMLSelectElement, trigger: HTMLElement, sync: Function, refresh: Function, destroy: Function }}
 */
export function createLukerSelect({
    options: optionItems = null,
    mode = undefined,
    multiple = false,
    model = null,
    resolveModel = null,
    syncBackingOptions = undefined,
    value = undefined,
    onChange = null,
    ariaLabel = '',
    className = '',
    selectClassName = 'lw-select',
    dropdownClassName = '',
    searchable = 'auto',
    allowClear = false,
    closeOnSelect = undefined,
    placeholder = '',
    searchPlaceholder = '',
    emptyText = '',
    follow = false,
    preserveSelectionOrder = false,
    renderOption = null,
    renderSelection = null,
    matchOption = null,
    sortOptions = null,
    actions = null,
    disabled = false,
    dataset = null,
    translate = null,
    compatClassPrefix = '',
    classicTextPole = undefined,
} = {}) {
    const isMulti = mode === 'multiple' || Boolean(multiple);
    const selectEl = document.createElement('select');
    selectEl.className = [selectClassName, className].filter(Boolean).join(' ');
    if (isMulti) selectEl.multiple = true;
    if (ariaLabel) selectEl.setAttribute('aria-label', ariaLabel);
    if (disabled) selectEl.disabled = true;
    if (dataset && typeof dataset === 'object') {
        for (const [k, v] of Object.entries(dataset)) {
            if (v !== undefined && v !== null) {
                selectEl.dataset[k] = String(v);
            }
        }
    }

    if (Array.isArray(optionItems)) {
        populateSelectFromOptionList(selectEl, optionItems, value, isMulti, preserveSelectionOrder);
    }

    const shouldSyncBacking = syncBackingOptions !== undefined
        ? Boolean(syncBackingOptions)
        : Boolean(model || resolveModel);

    const handle = enhanceLukerSelect(selectEl, {
        mode: isMulti ? 'multiple' : 'single',
        model,
        resolveModel,
        syncBackingOptions: shouldSyncBacking,
        searchable,
        allowClear,
        closeOnSelect,
        placeholder,
        searchPlaceholder,
        emptyText,
        follow,
        preserveSelectionOrder,
        renderOption,
        renderSelection,
        matchOption,
        sortOptions,
        actions,
        ariaLabel,
        wrapperClassName: className,
        dropdownClassName,
        translate,
        ownedWrapper: true,
        compatClassPrefix,
        classicTextPole,
    });

    if (value !== undefined) {
        handle.sync(isMulti ? normalizeToArray(value) : String(value ?? ''));
    }

    const readValue = () => (
        isMulti
            ? Array.from(selectEl.selectedOptions, (opt) => opt.value)
            : selectEl.value
    );

    if (typeof onChange === 'function') {
        selectEl.addEventListener('change', () => {
            onChange(readValue());
        });
    }

    const wrapper = /** @type {any} */ (handle.el);
    Object.defineProperties(wrapper, {
        value: {
            configurable: true,
            get() {
                return readValue();
            },
            set(next) {
                handle.sync(isMulti ? normalizeToArray(next) : String(next ?? ''));
            },
        },
        selectedIndex: {
            configurable: true,
            get() {
                return selectEl.selectedIndex;
            },
            set(next) {
                selectEl.selectedIndex = Number(next);
                handle.sync();
            },
        },
        disabled: {
            configurable: true,
            get() {
                return selectEl.disabled;
            },
            set(next) {
                selectEl.disabled = Boolean(next);
                handle.sync();
            },
        },
        options: {
            configurable: true,
            get() {
                return selectEl.options;
            },
        },
        select: {
            configurable: true,
            get() {
                return selectEl;
            },
        },
        trigger: {
            configurable: true,
            get() {
                return handle.trigger;
            },
        },
    });
    wrapper.sync = (nextValue) => handle.sync(nextValue);
    wrapper.refresh = () => handle.refresh();
    wrapper.destroy = () => handle.destroy();

    return wrapper;
}

/**
 * Re-sync an enhanced `<select>`'s visible trigger with its current `<option>`s / `.value`.
 * @param {HTMLSelectElement | null | undefined} selectEl
 * @param {string | string[]} [nextValue]
 */
export function syncLukerSelect(selectEl, nextValue) {
    if (!selectEl) return;
    const ctrl = CONTROLLERS.get(selectEl);
    if (ctrl) {
        ctrl.sync(nextValue);
    }
}

/**
 * Progressively enhance all unenhanced `<select>` descendants inside `container`.
 * Skips controls that are already managed by `luker-select`, marked with
 * `[data-luker-select-skip]`, or matched by `excludeSelector`.
 *
 * @param {Element | Document | null | undefined} container
 * @param {{
 *   excludeSelector?: string,
 *   options?: object,
 *   getOptions?: ((selectEl: HTMLSelectElement) => object) | null,
 * }} [config]
 * @returns {Array<ReturnType<typeof enhanceLukerSelect>>}
 */
export function enhanceContainerSelects(container, { excludeSelector = '', options = {}, getOptions = null } = {}) {
    if (!container || typeof container.querySelectorAll !== 'function') return [];
    const handles = [];
    for (const selectEl of container.querySelectorAll('select')) {
        if (!(selectEl instanceof HTMLSelectElement)) continue;
        if (CONTROLLERS.has(selectEl) || selectEl.classList.contains('luker-select-native')) continue;
        if (selectEl.classList.contains('select2-hidden-accessible')) continue;
        if (selectEl.matches('[data-luker-select-skip]')) continue;
        if (excludeSelector && selectEl.matches(excludeSelector)) continue;
        const resolvedOptions = typeof getOptions === 'function' ? (getOptions(selectEl) ?? {}) : options;
        handles.push(enhanceLukerSelect(selectEl, resolvedOptions));
    }
    return handles;
}

/**
 * Re-sync all enhanced `luker-select` controls inside `rootEl` without emitting `change` events.
 * @param {Element | Document | null | undefined} rootEl
 */
export function syncLukerSelectsIn(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    for (const selectEl of rootEl.querySelectorAll('select.luker-select-native')) {
        syncLukerSelect(/** @type {HTMLSelectElement} */ (selectEl));
    }
}

/**
 * Refresh an enhanced `<select>` (and re-render its open panel in place if open).
 * @param {HTMLSelectElement | null | undefined} selectEl
 */
export function refreshOpenLukerSelect(selectEl) {
    if (!selectEl) return;
    const ctrl = CONTROLLERS.get(selectEl);
    if (ctrl) {
        ctrl.refresh();
    }
}

/**
 * Destroy an enhanced `luker-select` and restore its original `<select>`.
 * @param {HTMLSelectElement | null | undefined} selectEl
 */
export function destroyLukerSelect(selectEl) {
    if (!selectEl) return;
    const ctrl = CONTROLLERS.get(selectEl);
    if (ctrl) {
        ctrl.handle.destroy();
    }
}

/**
 * Close any open `luker-select` dropdown panels inside `rootEl` without destroying controls.
 * @param {Element | Document | null | undefined} rootEl
 */
export function closeLukerSelectsIn(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    for (const selectEl of rootEl.querySelectorAll('select.luker-select-native')) {
        const ctrl = CONTROLLERS.get(selectEl);
        if (ctrl?.isOpen()) {
            ctrl.close({ restoreFocus: false });
        }
    }
}

/**
 * Destroy all enhanced `luker-select` controls inside `rootEl`.
 * Safe to call before `clear(rootEl)` or during view/modal teardown.
 * @param {Element | Document | null | undefined} rootEl
 */
export function destroyLukerSelectsIn(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    for (const selectEl of rootEl.querySelectorAll('select.luker-select-native')) {
        destroyLukerSelect(selectEl);
    }
}

/**
 * Returns true if `targetEl` (a `<select>`, `.luker-select` wrapper, or ancestor container)
 * currently owns an open `luker-select` dropdown, or (when `includeFocus` is true) holds focus
 * on a `luker-select` trigger inside `targetEl`.
 * @param {Element | null | undefined} targetEl
 * @param {{ includeFocus?: boolean }} [options]
 * @returns {boolean}
 */
export function isLukerSelectActive(targetEl, { includeFocus = false } = {}) {
    if (activeOpenController?.isOpen()) {
        if (!(targetEl instanceof Element)) {
            return true;
        }
        const openPanel = activeOpenController.getPanel();
        if (
            targetEl === activeOpenController.select
            || targetEl === activeOpenController.el
            || targetEl === activeOpenController.trigger
            || targetEl === openPanel
            || targetEl.contains(activeOpenController.el)
            || targetEl.contains(activeOpenController.select)
            || Boolean(openPanel && targetEl.contains(openPanel))
        ) {
            return true;
        }
    }

    if (!includeFocus) {
        return false;
    }

    const doc = targetEl instanceof Element ? targetEl.ownerDocument : globalThis.document;
    const activeEl = doc?.activeElement;
    if (!(activeEl instanceof Element) || !activeEl.classList.contains('luker-select-trigger')) {
        return false;
    }
    if (!(targetEl instanceof Element)) {
        return true;
    }
    const wrapper = activeEl.closest('.luker-select');
    return (
        targetEl === activeEl
        || targetEl === wrapper
        || Boolean(wrapper && (targetEl.contains(wrapper) || wrapper.contains(targetEl)))
    );
}
