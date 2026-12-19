// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// Unified zero-jQuery progressive-enhancement collapsible grouped preset selector.
// Binds to a real backing `<select>` as the single source of truth for `.value`,
// `<option>` elements, form state, and bubbling `change` events.

import { resolvePublicAssetUrl } from '../lib/asset-url.js';
import { h, clear, put } from './util.js';
import { sharedIcon } from './ui.js';

const STYLE_LINK_ID = 'luker-lens-shared-grouped-preset-select-css';
const CONTROLLERS = new WeakMap();

let panelCounter = 0;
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
 * Idempotently ensure the component stylesheet is loaded in `doc`.
 * @param {Document} [doc]
 * @returns {HTMLLinkElement | null}
 */
export function ensureGroupedPresetSelectStyles(doc = globalThis.document) {
    if (!doc?.head) return null;
    let link = doc.getElementById(STYLE_LINK_ID)
        || doc.querySelector('link[href*="lens-shared/grouped-preset-select.css"]');
    if (!link) {
        link = doc.createElement('link');
        link.id = STYLE_LINK_ID;
        link.rel = 'stylesheet';
        link.href = resolvePublicAssetUrl('scripts/lens-shared/grouped-preset-select.css');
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

function syncNativeOptions(selectEl, flatOptions, targetValue) {
    const prevValue = selectEl.value;
    const desiredValue = targetValue !== undefined ? String(targetValue ?? '') : prevValue;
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

    if (!sameShape || targetValue !== undefined) {
        const hasDesired = flatOptions.some((item) => String(item.value ?? '') === desiredValue);
        if (hasDesired && selectEl.value !== desiredValue) {
            selectEl.value = desiredValue;
        }
    }
}

function filterGroupTree(nodes, q) {
    const out = [];
    for (const node of nodes) {
        const nameMatches = String(node.name ?? '').toLowerCase().includes(q);
        if (nameMatches) {
            out.push(node);
            continue;
        }
        const matchedItems = (node.items || []).filter((item) =>
            String(item.label ?? '').toLowerCase().includes(q),
        );
        const matchedChildren = filterGroupTree(node.children || [], q);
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

function filterModelForQuery(model, rawQuery) {
    const q = String(rawQuery ?? '').trim().toLowerCase();
    if (!q) {
        return {
            pinned: model.pinned,
            ungrouped: model.ungrouped,
            groups: model.groups,
            searching: false,
        };
    }
    return {
        pinned: model.pinned.filter((opt) => String(opt.label ?? '').toLowerCase().includes(q)),
        ungrouped: model.ungrouped.filter((opt) => String(opt.label ?? '').toLowerCase().includes(q)),
        groups: filterGroupTree(model.groups, q),
        searching: true,
    };
}

function resolveMountTarget(trigger) {
    const dialog = trigger.closest('dialog[open]');
    if (dialog) return dialog;
    const surface = trigger.closest('.wbench, .mlens, .olens, .rpdock, .lw-surface');
    if (surface) return surface;
    return trigger.ownerDocument?.body || document.body;
}

function isCoarseTouchDevice(win) {
    try {
        return Boolean(win?.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches);
    } catch {
        return false;
    }
}

/**
 * Progressively enhance an existing `<select>` into a collapsible grouped preset selector.
 * Idempotent: calling again updates options and re-syncs without double-wrapping.
 *
 * @param {HTMLSelectElement} selectEl
 * @param {{
 *   resolveModel?: (currentValue: string) => object,
 *   model?: object,
 *   syncBackingOptions?: boolean,
 *   follow?: boolean,
 *   ariaLabel?: string,
 *   searchPlaceholder?: string,
 *   emptyText?: string,
 *   translate?: Function | null,
 *   wrapperClassName?: string,
 *   ownedWrapper?: boolean,
 * }} [options]
 */
export function enhanceGroupedPresetSelect(selectEl, options = {}) {
    if (!(selectEl instanceof HTMLSelectElement)) {
        throw new TypeError('grouped-preset-select: enhanceGroupedPresetSelect requires an HTMLSelectElement');
    }

    const existing = CONTROLLERS.get(selectEl);
    if (existing) {
        existing.configure(options);
        existing.sync();
        return existing.handle;
    }

    const doc = selectEl.ownerDocument || document;
    ensureGroupedPresetSelectStyles(doc);

    const panelId = `luker-gpselect-panel-${++panelCounter}`;
    const originalTabIndex = selectEl.getAttribute('tabindex');
    const originalAriaHidden = selectEl.getAttribute('aria-hidden');

    let cfg = {
        resolveModel: null,
        model: null,
        syncBackingOptions: false,
        follow: false,
        ariaLabel: '',
        searchPlaceholder: '',
        emptyText: '',
        translate: null,
        wrapperClassName: '',
        ownedWrapper: false,
        ...options,
    };

    const wrapper = doc.createElement('div');
    wrapper.className = ['luker-gpselect', cfg.wrapperClassName].filter(Boolean).join(' ');
    wrapper.dataset.gpselectEnhanced = '1';

    if (selectEl.parentNode) {
        selectEl.parentNode.insertBefore(wrapper, selectEl);
    }
    wrapper.appendChild(selectEl);

    selectEl.classList.add('luker-gpselect-native');
    selectEl.setAttribute('tabindex', '-1');
    selectEl.setAttribute('aria-hidden', 'true');

    const labelSpan = h('span', { class: 'luker-gpselect-trigger__label' });
    const caretSpan = h('span', { class: 'luker-gpselect-trigger__caret', 'aria-hidden': 'true' },
        sharedIcon('chevronDown', { size: 13 }));
    const trigger = h('button', {
        type: 'button',
        class: 'luker-gpselect-trigger',
        role: 'combobox',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
        'aria-controls': panelId,
    }, labelSpan, caretSpan);
    wrapper.appendChild(trigger);

    const persistentAbort = new AbortController();
    /** @type {Map<string, boolean>} user-toggled expand/collapse memory for this picker session */
    const userToggledGroups = new Map();

    let currentModel = emptyModel();
    let panel = null;
    let searchInput = null;
    let clearBtn = null;
    let listEl = null;
    let openAbort = null;
    let activeExpanded = new Set();
    let preSearchExpanded = null;
    let searchQuery = '';
    let activeRowIndex = -1;
    let visibleRows = [];
    let destroyed = false;

    const getI18n = () => createI18n(cfg.translate);

    const resolveCurrentModel = (valueOverride) => {
        const val = valueOverride !== undefined ? String(valueOverride ?? '') : String(selectEl.value ?? '');
        if (typeof cfg.resolveModel === 'function') {
            return normalizeModel(cfg.resolveModel(val));
        }
        return normalizeModel(cfg.model);
    };

    const resolveSelectedLabel = (val) => {
        const opt = Array.from(selectEl.options).find((o) => o.value === val);
        if (opt) return opt.textContent || '';
        const found = currentModel.flatOptions.find((o) => String(o.value ?? '') === val);
        if (found) return String(found.label ?? '');
        return val;
    };

    const syncTriggerAppearance = () => {
        const val = String(selectEl.value ?? '');
        const text = resolveSelectedLabel(val);
        labelSpan.textContent = text;
        trigger.title = text;

        const isDisabled = Boolean(selectEl.disabled);
        trigger.disabled = isDisabled;
        wrapper.classList.toggle('is-disabled', isDisabled);
        wrapper.classList.toggle('flex1', selectEl.classList.contains('flex1'));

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

        const firstValue = selectEl.options.length > 0
            ? selectEl.options[0].value
            : (currentModel.flatOptions[0]?.value ?? '');
        const isFollow = Boolean(cfg.follow) && val === String(firstValue);
        trigger.classList.toggle('is-follow', isFollow);
        selectEl.classList.toggle('is-follow', isFollow);

        if (isDisabled && panel) {
            close({ restoreFocus: false });
        }
    };

    const sync = (nextValue) => {
        if (destroyed) return;
        const desiredValue = nextValue !== undefined ? String(nextValue ?? '') : undefined;
        currentModel = resolveCurrentModel(desiredValue);
        if (cfg.syncBackingOptions) {
            syncNativeOptions(selectEl, currentModel.flatOptions, desiredValue);
        } else if (desiredValue !== undefined) {
            selectEl.value = desiredValue;
        }
        syncTriggerAppearance();
        if (panel) {
            renderList();
            positionPanel();
        }
    };

    const positionPanel = () => {
        if (!panel || !trigger.isConnected) {
            if (panel && !trigger.isConnected) {
                close({ restoreFocus: false });
            }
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
        const listMaxHeight = Math.max(80, availableHeight - 48);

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

    const selectValue = (nextValue) => {
        const strVal = String(nextValue ?? '');
        const changed = selectEl.value !== strVal;
        close({ restoreFocus: true });
        if (!changed) {
            return;
        }
        selectEl.value = strVal;
        syncTriggerAppearance();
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

    const renderList = ({ preserveGroupFocusId = '', scrollToSelected = false } = {}) => {
        if (!listEl) return;
        clear(listEl);
        visibleRows = [];

        const i18n = getI18n();
        const filtered = filterModelForQuery(currentModel, searchQuery);
        const currentValue = String(selectEl.value ?? '');
        let rowSeq = 0;

        const makeOptionRow = (item, { depth = 0, parentGroupId = '', inGroup = false } = {}) => {
            const val = String(item.value ?? '');
            const isSelected = val === currentValue;
            const rowId = `${panelId}-row-${rowSeq++}`;
            const row = h('button', {
                id: rowId,
                type: 'button',
                role: 'option',
                tabindex: '-1',
                class: [
                    'luker-gpselect-option',
                    inGroup ? 'is-grouped' : '',
                    isSelected ? 'is-selected' : '',
                    item.missing ? 'is-missing' : '',
                ].filter(Boolean).join(' '),
                disabled: Boolean(item.disabled),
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
                    event.preventDefault();
                    event.stopPropagation();
                    if (item.disabled) return;
                    selectValue(val);
                },
            },
            h('span', { class: 'luker-gpselect-option__label', text: String(item.label ?? '') }),
            h('span', { class: 'luker-gpselect-option__check', 'aria-hidden': 'true' },
                isSelected ? sharedIcon('check', { size: 13 }) : null),
            );
            if (inGroup) {
                row.style.setProperty('--gp-depth', String(depth));
            }
            visibleRows.push(row);
            return row;
        };

        const renderGroupNodes = (nodes, parentGroupId = '') => {
            for (const node of nodes) {
                const isExpanded = filtered.searching || activeExpanded.has(node.id);
                const rowId = `${panelId}-row-${rowSeq++}`;
                const header = h('button', {
                    id: rowId,
                    type: 'button',
                    tabindex: '-1',
                    class: ['luker-gpselect-group', isExpanded ? 'is-expanded' : ''].filter(Boolean).join(' '),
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
                },
                h('span', { class: 'luker-gpselect-group__chevron', 'aria-hidden': 'true' },
                    sharedIcon('chevronRight', { size: 12 })),
                h('span', { class: 'luker-gpselect-group__name', text: node.name }),
                h('span', { class: 'luker-gpselect-group__count', text: `(${node.totalCount})` }),
                );
                header.style.setProperty('--gp-depth', String(node.depth));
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

        const hasPresetBody = filtered.ungrouped.length > 0 || filtered.groups.length > 0;
        if (filtered.pinned.length > 0 && hasPresetBody) {
            put(listEl, h('div', { class: 'luker-gpselect-divider', role: 'separator' }));
        }

        for (const item of filtered.ungrouped) {
            put(listEl, makeOptionRow(item));
        }

        renderGroupNodes(filtered.groups);

        if (visibleRows.length === 0) {
            const emptyLabel = cfg.emptyText || i18n('No matching presets');
            put(listEl, h('div', { class: 'luker-gpselect-empty', role: 'status', text: emptyLabel }));
            activeRowIndex = -1;
            trigger.removeAttribute('aria-activedescendant');
            return;
        }

        let initialIdx = 0;
        if (preserveGroupFocusId) {
            const groupIdx = visibleRows.findIndex((row) => row.dataset.groupId === preserveGroupFocusId);
            if (groupIdx !== -1) initialIdx = groupIdx;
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
        searchInput = null;
        clearBtn = null;
        listEl = null;
        visibleRows = [];
        activeRowIndex = -1;
        searchQuery = '';
        preSearchExpanded = null;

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
                // Popover may already be closed when ancestor dialog closed.
            }
        }
        closingPanel.remove();

        trigger.setAttribute('aria-expanded', 'false');
        trigger.removeAttribute('aria-activedescendant');
        wrapper.classList.remove('is-open');

        if (restoreFocus && trigger.isConnected && !trigger.disabled) {
            trigger.focus({ preventScroll: true });
        }
    };

    const open = () => {
        if (destroyed || selectEl.disabled || !trigger.isConnected) return;
        if (panel) return;

        if (activeOpenController && activeOpenController !== controller) {
            activeOpenController.close({ restoreFocus: false });
        }

        currentModel = resolveCurrentModel();
        if (cfg.syncBackingOptions) {
            syncNativeOptions(selectEl, currentModel.flatOptions);
        }
        syncTriggerAppearance();

        // Start from session user-expanded groups, plus auto-expand selected preset's ancestors.
        activeExpanded = new Set();
        for (const [gid, expanded] of userToggledGroups.entries()) {
            if (expanded) activeExpanded.add(gid);
        }
        const selectedAncestors = currentModel.ancestorGroupIdsByValue.get(String(selectEl.value ?? '')) || [];
        for (const gid of selectedAncestors) {
            activeExpanded.add(gid);
        }
        searchQuery = '';
        preSearchExpanded = null;

        const i18n = getI18n();
        const placeholderText = cfg.searchPlaceholder || i18n('Search presets...');
        const clearLabel = i18n('Clear search');

        searchInput = h('input', {
            type: 'search',
            class: 'luker-gpselect-search__input',
            placeholder: placeholderText,
            'aria-label': placeholderText,
            autocomplete: 'off',
            spellcheck: 'false',
        });
        clearBtn = h('button', {
            type: 'button',
            class: 'luker-gpselect-search__clear',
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
            if (clearBtn) clearBtn.hidden = nextQuery.length === 0;
            renderList();
            positionPanel();
        };

        searchInput.addEventListener('input', handleSearchInput);

        const searchWrap = h('div', { class: 'luker-gpselect-search' }, searchInput, clearBtn);
        listEl = h('div', { class: 'luker-gpselect-list', role: 'listbox' });

        panel = h('div', {
            id: panelId,
            class: 'luker-gpselect-panel',
            role: 'dialog',
            'aria-label': trigger.getAttribute('aria-label') || placeholderText,
        }, searchWrap, listEl);

        const mountContainer = resolveMountTarget(trigger);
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
        positionPanel();

        openAbort = new AbortController();
        const { signal } = openAbort;
        const win = doc.defaultView || globalThis.window;

        doc.addEventListener('pointerdown', (event) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (panel?.contains(target) || trigger.contains(target)) return;
            close({ restoreFocus: false });
        }, { capture: true, signal });

        doc.addEventListener('keydown', (event) => {
            if (!panel) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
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

            const typingInSearch = doc.activeElement === searchInput && Boolean(searchInput?.value);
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
                } else if (!activeRow.disabled) {
                    selectValue(activeRow.dataset.value ?? '');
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

        if (!isCoarseTouchDevice(win)) {
            searchInput.focus({ preventScroll: true });
        }
    };

    const destroy = () => {
        if (destroyed) return;
        close({ restoreFocus: false });
        destroyed = true;
        persistentAbort.abort();
        observer.disconnect();
        CONTROLLERS.delete(selectEl);

        selectEl.classList.remove('luker-gpselect-native');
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
        event.preventDefault();
        if (panel) {
            close({ restoreFocus: true });
        } else {
            open();
        }
    }, { signal: persistentAbort.signal });

    trigger.addEventListener('keydown', (event) => {
        if (panel) return;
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

    selectEl.addEventListener('change', () => {
        if (!destroyed) {
            syncTriggerAppearance();
        }
    }, { signal: persistentAbort.signal });

    const observer = new MutationObserver(() => {
        if (!destroyed) {
            syncTriggerAppearance();
        }
    });
    observer.observe(selectEl, {
        attributes: true,
        attributeFilter: ['disabled', 'class', 'aria-label', 'aria-labelledby'],
    });

    const handle = {
        el: wrapper,
        select: selectEl,
        trigger,
        sync,
        open,
        close: () => close({ restoreFocus: false }),
        isOpen: () => Boolean(panel),
        destroy,
    };

    const controller = {
        el: wrapper,
        select: selectEl,
        trigger,
        handle,
        configure(nextOpts = {}) {
            cfg = { ...cfg, ...nextOpts };
        },
        sync,
        close,
        isOpen: () => Boolean(panel),
        getPanel: () => panel,
    };

    CONTROLLERS.set(selectEl, controller);
    sync();

    return handle;
}

/**
 * Create a new grouped preset selector control for Workbench and Lens surfaces.
 * Returns the `.luker-gpselect` root element augmented with synced `.value` and `.disabled`.
 *
 * @param {{
 *   model?: object,
 *   resolveModel?: (currentValue: string) => object,
 *   value?: string,
 *   onChange?: (nextValue: string) => void,
 *   ariaLabel?: string,
 *   className?: string,
 *   selectClassName?: string,
 *   follow?: boolean,
 *   disabled?: boolean,
 *   dataset?: Record<string, string>,
 *   searchPlaceholder?: string,
 *   emptyText?: string,
 *   translate?: Function | null,
 * }} [options]
 * @returns {HTMLDivElement & { value: string, disabled: boolean, select: HTMLSelectElement, trigger: HTMLButtonElement, sync: Function, destroy: Function }}
 */
export function createGroupedPresetSelect({
    model = null,
    resolveModel = null,
    value = '',
    onChange = null,
    ariaLabel = '',
    className = '',
    selectClassName = 'lw-select',
    follow = false,
    disabled = false,
    dataset = null,
    searchPlaceholder = '',
    emptyText = '',
    translate = null,
} = {}) {
    const selectEl = document.createElement('select');
    selectEl.className = [selectClassName, className].filter(Boolean).join(' ');
    if (ariaLabel) selectEl.setAttribute('aria-label', ariaLabel);
    if (disabled) selectEl.disabled = true;
    if (dataset && typeof dataset === 'object') {
        for (const [k, v] of Object.entries(dataset)) {
            if (v !== undefined && v !== null) {
                selectEl.dataset[k] = String(v);
            }
        }
    }

    const handle = enhanceGroupedPresetSelect(selectEl, {
        model,
        resolveModel,
        syncBackingOptions: true,
        follow,
        ariaLabel,
        searchPlaceholder,
        emptyText,
        translate,
        wrapperClassName: className,
        ownedWrapper: true,
    });

    handle.sync(String(value ?? ''));

    if (typeof onChange === 'function') {
        selectEl.addEventListener('change', () => {
            onChange(selectEl.value);
        });
    }

    const wrapper = /** @type {any} */ (handle.el);
    Object.defineProperties(wrapper, {
        value: {
            configurable: true,
            get() {
                return selectEl.value;
            },
            set(next) {
                handle.sync(String(next ?? ''));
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
    wrapper.destroy = () => handle.destroy();

    return wrapper;
}

/**
 * Re-sync an enhanced `<select>`'s visible trigger button with its current `<option>`s / `.value`.
 * @param {HTMLSelectElement | null | undefined} selectEl
 * @param {string} [nextValue]
 */
export function syncGroupedPresetSelect(selectEl, nextValue) {
    if (!selectEl) return;
    const ctrl = CONTROLLERS.get(selectEl);
    if (ctrl) {
        ctrl.sync(nextValue);
    }
}

/**
 * Destroy an enhanced grouped preset selector and restore its original `<select>`.
 * @param {HTMLSelectElement | null | undefined} selectEl
 */
export function destroyGroupedPresetSelect(selectEl) {
    if (!selectEl) return;
    const ctrl = CONTROLLERS.get(selectEl);
    if (ctrl) {
        ctrl.handle.destroy();
    }
}

/**
 * Returns true if `targetEl` (a `<select>`, `.luker-gpselect` wrapper, or ancestor container)
 * currently owns an open grouped preset dropdown, or (when `includeFocus` is true) holds focus
 * on a grouped preset trigger button inside `targetEl`.
 * @param {Element | null | undefined} targetEl
 * @param {{ includeFocus?: boolean }} [options]
 * @returns {boolean}
 */
export function isGroupedPresetSelectActive(targetEl, { includeFocus = false } = {}) {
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
    if (!(activeEl instanceof Element) || !activeEl.classList.contains('luker-gpselect-trigger')) {
        return false;
    }
    if (!(targetEl instanceof Element)) {
        return true;
    }
    const wrapper = activeEl.closest('.luker-gpselect');
    return (
        targetEl === activeEl
        || targetEl === wrapper
        || Boolean(wrapper && (targetEl.contains(wrapper) || wrapper.contains(targetEl)))
    );
}
