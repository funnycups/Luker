// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// Zero-jQuery tag input progressively enhancing a backing `<select multiple>`.
// Supports custom tokenizers (e.g. regex-safe comma splitting), inline chip
// click-to-edit, custom chip/suggestion renderers, and top-layer autocomplete.

import { findLoadedStylesheetLink, resolvePublicAssetUrl } from '../lib/asset-url.js';
import { h, clear, put } from './util.js';
import { sharedIcon } from './ui.js';

const STYLE_LINK_ID = 'luker-lens-shared-tag-input-css';
const CONTROLLERS = new WeakMap();
const OVERLAY_DISMISS_SYMBOL = Symbol.for('luker.overlay.dismiss');
const MACRO_FORWARD_ATTRS = [
    'data-macros',
    'data-macros-autocomplete',
    'data-macros-autocomplete-style',
];

let listCounter = 0;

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
 * Idempotently ensure the `luker-tag-input` stylesheet is loaded in `doc`.
 * @param {Document} [doc]
 * @returns {HTMLLinkElement | null}
 */
export function ensureLukerTagInputStyles(doc = globalThis.document) {
    if (!doc?.head) return null;
    let link = doc.getElementById(STYLE_LINK_ID)
        || findLoadedStylesheetLink(doc, 'scripts/lens-shared/tag-input.css');
    if (!link) {
        link = doc.createElement('link');
        link.id = STYLE_LINK_ID;
        link.rel = 'stylesheet';
        link.href = resolvePublicAssetUrl('scripts/lens-shared/tag-input.css');
        doc.head.appendChild(link);
    }
    return /** @type {HTMLLinkElement} */ (link);
}

function defaultTokenize(rawText) {
    const text = String(rawText ?? '');
    const parts = text.split(',');
    if (parts.length === 1) {
        return { tokens: [], remainder: text };
    }
    const remainder = parts.pop() ?? '';
    const tokens = parts.map((part) => part.trim()).filter(Boolean);
    return { tokens, remainder };
}

function normalizeTagList(rawValues) {
    if (!Array.isArray(rawValues)) return [];
    return rawValues.map((val) => String(val ?? '').trim()).filter(Boolean);
}

const LUKER_SURFACE_SELECTOR = '.wbench, .mlens, .olens, .rpdock, .lw-surface';

function resolveMountTarget(anchor) {
    const dialog = anchor.closest('dialog[open]');
    if (dialog) return dialog;
    const surface = anchor.closest(LUKER_SURFACE_SELECTOR);
    if (surface) return surface;
    return anchor.ownerDocument?.body || document.body;
}

function shouldInheritTextPole(selectEl, wrapper, classicTextPole) {
    if (typeof classicTextPole === 'boolean') return classicTextPole;
    if (selectEl.classList.contains('lw-select')) {
        return false;
    }
    return !wrapper.closest(LUKER_SURFACE_SELECTOR);
}

function readBackingValues(selectEl) {
    return Array.from(selectEl.selectedOptions, (opt) =>
        String(opt.dataset.lukerTagText ?? opt.textContent ?? opt.value ?? '').trim(),
    ).filter(Boolean);
}

function appendRenderedNode(target, rendered, fallbackText) {
    if (rendered instanceof Node) {
        target.appendChild(rendered);
    } else if (typeof rendered === 'string') {
        target.textContent = rendered;
    } else {
        target.textContent = fallbackText;
    }
}

/**
 * Progressively enhance a `<select multiple>` into a `luker-tag-input` control.
 * Idempotent: calling again updates options and re-syncs without double-wrapping.
 *
 * @param {HTMLSelectElement} selectEl
 * @param {{
 *   getSuggestions?: ((query: string) => Array<{ text: string, count?: number, id?: string }>) | null,
 *   tokenize?: ((rawText: string) => { tokens: string[], remainder: string }) | null,
 *   renderChip?: ((text: string) => Node | string | null | undefined) | null,
 *   renderSuggestion?: ((item: { text: string, count?: number, id?: string }) => Node | string | null | undefined) | null,
 *   getValueId?: ((text: string) => string) | null,
 *   placeholder?: string,
 *   onAdd?: ((token: string) => void) | null,
 *   onRemove?: ((token: string) => void) | null,
 *   onChange?: ((values: string[], meta: { action: string, token?: string, tokens?: string[] }) => void) | null,
 *   onChipClick?: ((token: string, handle: object) => void) | null,
 *   translate?: Function | null,
 *   wrapperClassName?: string,
 * }} [options]
 */
export function enhanceLukerTagInput(selectEl, options = {}) {
    if (!(selectEl instanceof HTMLSelectElement)) {
        throw new TypeError('luker-tag-input: enhanceLukerTagInput requires an HTMLSelectElement');
    }

    const existing = CONTROLLERS.get(selectEl);
    if (existing) {
        existing.configure(options);
        existing.sync();
        return existing.handle;
    }

    const doc = selectEl.ownerDocument || document;
    ensureLukerTagInputStyles(doc);

    const listId = `luker-tag-suggestions-${++listCounter}`;
    const originalTabIndex = selectEl.getAttribute('tabindex');
    const originalAriaHidden = selectEl.getAttribute('aria-hidden');

    let cfg = {
        getSuggestions: null,
        tokenize: null,
        renderChip: null,
        renderSuggestion: null,
        getValueId: null,
        placeholder: '',
        onAdd: null,
        onRemove: null,
        onChange: null,
        onChipClick: null,
        translate: null,
        wrapperClassName: '',
        classicTextPole: undefined,
        ...options,
    };

    if (!selectEl.multiple) {
        selectEl.multiple = true;
    }

    const getI18n = () => createI18n(cfg.translate);
    const getId = (text) => (typeof cfg.getValueId === 'function' ? String(cfg.getValueId(text)) : String(text));
    const runTokenize = (rawText) => {
        const fn = typeof cfg.tokenize === 'function' ? cfg.tokenize : defaultTokenize;
        const result = fn(rawText);
        return {
            tokens: Array.isArray(result?.tokens) ? result.tokens.map((t) => String(t ?? '').trim()).filter(Boolean) : [],
            remainder: typeof result?.remainder === 'string' ? result.remainder : '',
        };
    };

    const wrapper = doc.createElement('div');
    wrapper.className = ['luker-tag-input', cfg.wrapperClassName].filter(Boolean).join(' ');
    wrapper.dataset.tagInputEnhanced = '1';

    if (selectEl.parentNode) {
        selectEl.parentNode.insertBefore(wrapper, selectEl);
    }
    wrapper.appendChild(selectEl);
    if (shouldInheritTextPole(selectEl, wrapper, cfg.classicTextPole)) {
        wrapper.classList.add('text_pole');
    }

    selectEl.classList.add('luker-tag-input-native');
    selectEl.setAttribute('tabindex', '-1');
    selectEl.setAttribute('aria-hidden', 'true');

    const inputEl = h('input', {
        type: 'text',
        class: 'luker-tag-input__field',
        autocomplete: 'off',
        autocapitalize: 'off',
        spellcheck: 'false',
        role: 'combobox',
        'aria-autocomplete': 'list',
        'aria-expanded': 'false',
        'aria-controls': listId,
    });

    const syncMacroAttributes = () => {
        for (const attrName of MACRO_FORWARD_ATTRS) {
            if (selectEl.hasAttribute(attrName)) {
                const nextVal = selectEl.getAttribute(attrName) ?? '';
                if (inputEl.getAttribute(attrName) !== nextVal) {
                    inputEl.setAttribute(attrName, nextVal);
                }
            } else if (inputEl.hasAttribute(attrName)) {
                inputEl.removeAttribute(attrName);
            }
        }
    };
    syncMacroAttributes();

    const chipsWrap = h('div', { class: 'luker-tag-input__chips' }, inputEl);
    wrapper.appendChild(chipsWrap);

    const persistentAbort = new AbortController();
    let values = readBackingValues(selectEl);
    let panel = null;
    let openAbort = null;
    let suggestionItems = [];
    let suggestionRows = [];
    let activeIndex = -1;
    let suppressNativeChange = false;
    let inInternalMutation = false;
    let destroyed = false;

    const dedupeTokens = (list) => {
        const seen = new Set();
        const out = [];
        for (const raw of normalizeTagList(list)) {
            const id = getId(raw);
            if (seen.has(id)) continue;
            seen.add(id);
            out.push(raw);
        }
        return out;
    };

    values = dedupeTokens(values);

    const syncBackingSelect = () => {
        const frag = doc.createDocumentFragment();
        for (const text of values) {
            const opt = doc.createElement('option');
            opt.value = getId(text);
            opt.textContent = text;
            opt.dataset.lukerTagText = text;
            opt.selected = true;
            frag.appendChild(opt);
        }
        inInternalMutation = true;
        try {
            selectEl.textContent = '';
            selectEl.appendChild(frag);
        } finally {
            inInternalMutation = false;
        }
    };

    const dispatchNativeChange = () => {
        suppressNativeChange = true;
        try {
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        } finally {
            suppressNativeChange = false;
        }
    };

    const syncStateClassesAndAttrs = () => {
        const isDisabled = Boolean(selectEl.disabled);
        const isHidden = Boolean(selectEl.hidden);
        const isEmpty = values.length === 0;
        const placeholderText = cfg.placeholder || selectEl.getAttribute('placeholder') || '';

        wrapper.hidden = isHidden;
        wrapper.classList.toggle('is-disabled', isDisabled);
        wrapper.classList.toggle('hidden', selectEl.classList.contains('hidden'));
        wrapper.classList.toggle('displayNone', selectEl.classList.contains('displayNone'));
        wrapper.classList.toggle('empty', isEmpty);
        selectEl.classList.toggle('empty', isEmpty);

        inputEl.disabled = isDisabled;
        inputEl.placeholder = isEmpty ? placeholderText : '';

        const ariaLabel = selectEl.getAttribute('aria-label') || placeholderText;
        if (ariaLabel) {
            inputEl.setAttribute('aria-label', ariaLabel);
        } else {
            inputEl.removeAttribute('aria-label');
        }

        syncMacroAttributes();

        if ((isDisabled || isHidden || selectEl.classList.contains('displayNone')) && panel) {
            closeSuggestions();
        }
    };

    const renderChips = () => {
        const i18n = getI18n();
        for (const child of Array.from(chipsWrap.children)) {
            if (child !== inputEl) child.remove();
        }

        for (const text of values) {
            const label = h('span', { class: 'luker-tag-chip__label' });
            if (typeof cfg.renderChip === 'function') {
                appendRenderedNode(label, cfg.renderChip(text), text);
            } else {
                label.textContent = text;
            }

            const removeBtn = h('button', {
                type: 'button',
                class: 'luker-tag-chip__remove',
                'aria-label': `${i18n('Remove')} ${text}`,
                disabled: Boolean(selectEl.disabled),
                onClick: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (destroyed || selectEl.disabled) return;
                    removeToken(text);
                    if (inputEl.isConnected) {
                        inputEl.focus({ preventScroll: true });
                    }
                },
            }, sharedIcon('x', { size: 10 }));

            const chip = h('span', {
                class: 'luker-tag-chip',
                dataset: { value: text },
                onClick: (event) => {
                    const target = event.target;
                    if (target instanceof Element && target.closest('.luker-tag-chip__remove')) {
                        return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    if (destroyed || selectEl.disabled) return;
                    handleChipClick(text);
                },
            }, label, removeBtn);

            chipsWrap.insertBefore(chip, inputEl);
        }

        syncStateClassesAndAttrs();
    };

    const handleChipClick = (text) => {
        if (typeof cfg.onChipClick === 'function') {
            cfg.onChipClick(text, handle);
            return;
        }
        removeToken(text);
        inputEl.value = text;
        if (inputEl.isConnected) {
            inputEl.focus({ preventScroll: true });
            try {
                inputEl.setSelectionRange(text.length, text.length);
            } catch {
                // Non-supporting environments leave caret as-is.
            }
        }
        updateSuggestions();
    };

    const commitTokens = (rawTokens, { action = 'add' } = {}) => {
        const existingIds = new Set(values.map((v) => getId(v)));
        const added = [];
        for (const raw of normalizeTagList(rawTokens)) {
            const id = getId(raw);
            if (existingIds.has(id)) continue;
            existingIds.add(id);
            values.push(raw);
            added.push(raw);
        }
        if (added.length === 0) return false;

        syncBackingSelect();
        renderChips();
        for (const token of added) {
            cfg.onAdd?.(token);
        }
        dispatchNativeChange();
        cfg.onChange?.([...values], {
            action,
            token: added.length === 1 ? added[0] : undefined,
            tokens: added,
        });
        return true;
    };

    const removeToken = (token) => {
        const targetId = getId(token);
        const idx = values.findIndex((v) => getId(v) === targetId);
        if (idx === -1) return false;
        const [removed] = values.splice(idx, 1);

        syncBackingSelect();
        renderChips();
        cfg.onRemove?.(removed);
        dispatchNativeChange();
        cfg.onChange?.([...values], { action: 'remove', token: removed });
        return true;
    };

    const setValues = (nextValues, opts = {}) => {
        if (destroyed) return;
        values = dedupeTokens(nextValues);
        syncBackingSelect();
        renderChips();
        if (panel) {
            updateSuggestions();
        }
        const silent = Boolean(opts?.silent) || opts?.emitChange === false;
        if (!silent) {
            dispatchNativeChange();
            cfg.onChange?.([...values], { action: 'set' });
        }
    };

    const isWrapperHidden = () => {
        if (!wrapper.isConnected) return true;
        const win = doc.defaultView || globalThis.window;
        if (typeof wrapper.getClientRects === 'function') {
            const rects = wrapper.getClientRects();
            const hasLayoutEngine = Boolean(doc.documentElement?.getClientRects?.().length);
            if (rects.length === 0 && (hasLayoutEngine || Object.prototype.hasOwnProperty.call(wrapper, 'getClientRects'))) {
                return true;
            }
        }
        if (win?.getComputedStyle) {
            for (let cur = wrapper; cur instanceof Element; cur = cur.parentElement) {
                if (cur.hidden || cur.classList?.contains('closedDrawer')) return true;
                if (win.getComputedStyle(cur).display === 'none') return true;
            }
        }
        return false;
    };

    const positionPanel = () => {
        if (!panel) return;
        if (isWrapperHidden()) {
            closeSuggestions();
            return;
        }
        const win = doc.defaultView || globalThis.window;
        const rect = wrapper.getBoundingClientRect();
        const vv = win?.visualViewport;
        const vpLeft = vv?.offsetLeft ?? 0;
        const vpTop = vv?.offsetTop ?? 0;
        const vpWidth = vv?.width ?? win?.innerWidth ?? doc.documentElement?.clientWidth ?? 1024;
        const vpHeight = vv?.height ?? win?.innerHeight ?? doc.documentElement?.clientHeight ?? 768;
        const margin = 8;
        const maxWidth = Math.max(120, vpWidth - margin * 2);
        const width = Math.min(maxWidth, Math.max(rect.width || 0, Math.min(240, maxWidth)));
        const left = Math.min(
            Math.max(vpLeft + margin, rect.left),
            Math.max(vpLeft + margin, vpLeft + vpWidth - width - margin),
        );

        const spaceBelow = Math.max(0, (vpTop + vpHeight) - rect.bottom - margin);
        const spaceAbove = Math.max(0, rect.top - vpTop - margin);
        const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
        const availableHeight = Math.max(96, (openAbove ? spaceAbove : spaceBelow) - 4);

        panel.style.position = 'fixed';
        panel.style.margin = '0';
        panel.style.left = `${Math.round(left)}px`;
        panel.style.width = `${Math.round(width)}px`;
        panel.style.maxHeight = `${Math.round(availableHeight)}px`;

        const measuredHeight = Math.min(availableHeight, panel.offsetHeight || Math.min(availableHeight, 240));
        const top = openAbove
            ? Math.max(vpTop + margin, rect.top - measuredHeight - 4)
            : Math.min(Math.max(vpTop + margin, vpTop + vpHeight - measuredHeight - margin), rect.bottom + 4);
        panel.style.top = `${Math.round(top)}px`;
        panel.dataset.placement = openAbove ? 'above' : 'below';
    };

    const setActiveSuggestion = (index) => {
        if (!suggestionRows.length) {
            activeIndex = -1;
            inputEl.removeAttribute('aria-activedescendant');
            return;
        }
        if (activeIndex >= 0 && suggestionRows[activeIndex]) {
            suggestionRows[activeIndex].removeAttribute('data-active');
            suggestionRows[activeIndex].setAttribute('aria-selected', 'false');
        }
        if (index < 0) {
            activeIndex = -1;
            inputEl.removeAttribute('aria-activedescendant');
            return;
        }
        const bounded = ((index % suggestionRows.length) + suggestionRows.length) % suggestionRows.length;
        activeIndex = bounded;
        const row = suggestionRows[activeIndex];
        row.dataset.active = 'true';
        row.setAttribute('aria-selected', 'true');
        if (row.id) {
            inputEl.setAttribute('aria-activedescendant', row.id);
        }
        if (typeof row.scrollIntoView === 'function') {
            row.scrollIntoView({ block: 'nearest' });
        }
    };

    const closeSuggestions = () => {
        if (!panel) return;
        const closingPanel = panel;
        panel = null;
        suggestionItems = [];
        suggestionRows = [];
        activeIndex = -1;

        if (openAbort) {
            openAbort.abort();
            openAbort = null;
        }

        if (typeof closingPanel.hidePopover === 'function' && closingPanel.hasAttribute('popover')) {
            try {
                closingPanel.hidePopover();
            } catch {
                // Popover may already be closed when an ancestor dialog closed.
            }
        }
        closingPanel.remove();

        inputEl.setAttribute('aria-expanded', 'false');
        inputEl.removeAttribute('aria-activedescendant');
        wrapper.classList.remove('is-open');
    };

    const isExternalAutoCompleteOpen = () => {
        if (doc.activeElement !== inputEl) {
            return false;
        }
        const layer = inputEl.closest('dialog, body') || doc.body;
        return Boolean(layer?.querySelector?.('.autoComplete-wrap, .autoComplete-detailsWrap'));
    };

    const ensurePanelOpen = () => {
        if (panel) return;
        panel = h('div', {
            id: listId,
            class: 'luker-tag-suggestions',
            role: 'listbox',
        });

        const mountContainer = resolveMountTarget(wrapper);
        mountContainer.appendChild(panel);

        if (typeof panel.showPopover === 'function') {
            panel.setAttribute('popover', 'manual');
            try {
                panel.showPopover();
            } catch {
                panel.removeAttribute('popover');
            }
        }

        inputEl.setAttribute('aria-expanded', 'true');
        wrapper.classList.add('is-open');

        openAbort = new AbortController();
        const { signal } = openAbort;
        const win = doc.defaultView || globalThis.window;
        const hostDialog = wrapper.closest('dialog');
        hostDialog?.addEventListener('close', closeSuggestions, { signal });

        doc.addEventListener('keydown', (event) => {
            if (!panel || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape' && !isExternalAutoCompleteOpen()) {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation();
                closeSuggestions();
            }
        }, { capture: true, signal });

        doc.addEventListener('pointerdown', (event) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (panel?.contains(target) || wrapper.contains(target)) return;
            closeSuggestions();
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
    };

    const renderSuggestionList = (items) => {
        ensurePanelOpen();
        clear(panel);
        suggestionItems = items;
        suggestionRows = [];
        activeIndex = -1;
        inputEl.removeAttribute('aria-activedescendant');

        items.forEach((item, idx) => {
            const row = h('button', {
                type: 'button',
                id: `${listId}-opt-${idx}`,
                class: 'luker-tag-suggestion',
                role: 'option',
                'aria-selected': 'false',
                onPointerdown: (event) => {
                    // Keep focus in the text input while clicking a suggestion.
                    event.preventDefault();
                },
                onMousedown: (event) => {
                    event.preventDefault();
                },
                onClick: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (destroyed || selectEl.disabled) return;
                    commitTokens([item.text], { action: 'suggestion' });
                    inputEl.value = '';
                    closeSuggestions();
                    if (inputEl.isConnected) {
                        inputEl.focus({ preventScroll: true });
                    }
                },
            });

            if (typeof cfg.renderSuggestion === 'function') {
                appendRenderedNode(row, cfg.renderSuggestion(item), item.text);
            } else {
                const label = h('span', { class: 'luker-tag-suggestion__text', text: item.text });
                put(row, label);
                if (typeof item.count === 'number' && item.count > 0) {
                    put(row, h('span', { class: 'luker-tag-suggestion__count', text: String(item.count) }));
                }
            }

            suggestionRows.push(row);
            panel.appendChild(row);
        });

        positionPanel();
    };

    const updateSuggestions = () => {
        if (destroyed || selectEl.disabled || typeof cfg.getSuggestions !== 'function') {
            closeSuggestions();
            return;
        }
        const selectedIds = new Set(values.map((v) => getId(v)));
        const raw = cfg.getSuggestions(inputEl.value);
        const filtered = (Array.isArray(raw) ? raw : [])
            .filter((item) => item && typeof item.text === 'string' && item.text.trim())
            .filter((item) => !selectedIds.has(getId(item.text)));

        if (filtered.length === 0) {
            closeSuggestions();
            return;
        }
        renderSuggestionList(filtered);
    };

    const sync = () => {
        if (destroyed) return;
        values = dedupeTokens(readBackingValues(selectEl));
        renderChips();
        if (panel) {
            updateSuggestions();
        }
    };

    const destroy = () => {
        if (destroyed) return;
        closeSuggestions();
        destroyed = true;
        persistentAbort.abort();
        if (hostJQuery) {
            const jqSelect = hostJQuery(selectEl);
            if (typeof jqSelect?.off === 'function') {
                jqSelect.off('change.lukerTagInput', onJQueryChange);
            }
        }
        observer.disconnect();
        CONTROLLERS.delete(selectEl);

        selectEl.classList.remove('luker-tag-input-native');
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

        if (wrapper.parentNode) {
            wrapper.parentNode.insertBefore(selectEl, wrapper);
        }
        wrapper.remove();
    };

    wrapper.addEventListener('click', (event) => {
        event.stopPropagation();
        if (destroyed || selectEl.disabled) return;
        const target = event.target;
        if (target instanceof Element && target.closest('.luker-tag-chip')) {
            return;
        }
        if (doc.activeElement !== inputEl) {
            inputEl.focus({ preventScroll: true });
        }
    }, { signal: persistentAbort.signal });

    inputEl.addEventListener('focus', () => {
        if (destroyed || selectEl.disabled) return;
        wrapper.classList.add('is-focused');
        updateSuggestions();
    }, { signal: persistentAbort.signal });

    inputEl.addEventListener('blur', (event) => {
        wrapper.classList.remove('is-focused');
        const next = event.relatedTarget;
        if (next instanceof Node && (wrapper.contains(next) || panel?.contains(next))) {
            return;
        }
        closeSuggestions();
    }, { signal: persistentAbort.signal });

    let isComposing = false;

    const handleInputTokenize = () => {
        if (destroyed || selectEl.disabled) return;
        const { tokens, remainder } = runTokenize(inputEl.value);
        if (tokens.length > 0) {
            inputEl.value = remainder.replace(/^\s+/, '');
            commitTokens(tokens, { action: 'tokenize' });
        }
        updateSuggestions();
    };

    inputEl.addEventListener('compositionstart', () => {
        isComposing = true;
    }, { signal: persistentAbort.signal });

    inputEl.addEventListener('compositionend', () => {
        isComposing = false;
        handleInputTokenize();
    }, { signal: persistentAbort.signal });

    inputEl.addEventListener('input', (event) => {
        if (destroyed || selectEl.disabled) return;
        if (isComposing || event.isComposing) return;
        handleInputTokenize();
    }, { signal: persistentAbort.signal });

    inputEl.addEventListener('paste', (event) => {
        if (destroyed || selectEl.disabled) return;
        const pasted = event.clipboardData?.getData('text') ?? event.clipboardData?.getData('text/plain') ?? '';
        if (!pasted) return;
        const start = inputEl.selectionStart ?? inputEl.value.length;
        const end = inputEl.selectionEnd ?? inputEl.value.length;
        const combined = inputEl.value.slice(0, start) + pasted + inputEl.value.slice(end);
        const { tokens, remainder } = runTokenize(combined);
        if (tokens.length === 0) return;

        event.preventDefault();
        const toCommit = [...tokens];
        const tail = remainder.trim();
        if (tail) toCommit.push(tail);
        inputEl.value = '';
        commitTokens(toCommit, { action: 'paste' });
        closeSuggestions();
    }, { signal: persistentAbort.signal });

    inputEl.addEventListener('keydown', (event) => {
        if (destroyed || selectEl.disabled) return;
        if (event.isComposing || event.keyCode === 229) return;
        if (
            isExternalAutoCompleteOpen()
            && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === 'Tab' || event.key === 'Escape')
        ) {
            return;
        }
        if (event.key === 'ArrowDown' && suggestionRows.length > 0) {
            event.preventDefault();
            event.stopPropagation();
            setActiveSuggestion(activeIndex < 0 ? 0 : activeIndex + 1);
            return;
        }
        if (event.key === 'ArrowUp' && suggestionRows.length > 0) {
            event.preventDefault();
            event.stopPropagation();
            setActiveSuggestion(activeIndex < 0 ? suggestionRows.length - 1 : activeIndex - 1);
            return;
        }
        if (event.key === 'Escape' && panel) {
            event.preventDefault();
            event.stopPropagation();
            closeSuggestions();
            return;
        }
        if (event.key === 'Tab' && panel) {
            closeSuggestions();
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (activeIndex >= 0 && suggestionItems[activeIndex]) {
                const chosen = suggestionItems[activeIndex].text;
                inputEl.value = '';
                commitTokens([chosen], { action: 'suggestion' });
                closeSuggestions();
                return;
            }
            const raw = inputEl.value;
            if (!raw.trim()) return;
            const { tokens, remainder } = runTokenize(raw);
            const toCommit = [...tokens];
            const tail = remainder.trim();
            if (tail) toCommit.push(tail);
            inputEl.value = '';
            commitTokens(toCommit, { action: 'enter' });
            closeSuggestions();
            return;
        }
        if (event.key === 'Backspace' && inputEl.value === '' && values.length > 0) {
            event.preventDefault();
            event.stopPropagation();
            removeToken(values[values.length - 1]);
            updateSuggestions();
        }
    }, { signal: persistentAbort.signal });

    selectEl.addEventListener('focus', () => {
        if (!destroyed && !selectEl.disabled && inputEl.isConnected) {
            inputEl.focus({ preventScroll: true });
        }
    }, { signal: persistentAbort.signal });

    selectEl.addEventListener('change', () => {
        if (destroyed || suppressNativeChange) return;
        sync();
    }, { signal: persistentAbort.signal });

    const hostJQuery = typeof doc.defaultView?.jQuery === 'function' ? doc.defaultView.jQuery : (typeof globalThis.jQuery === 'function' ? globalThis.jQuery : null);
    const onJQueryChange = (event) => {
        if (destroyed || suppressNativeChange || event?.originalEvent) return;
        sync();
    };
    if (hostJQuery) {
        const jqSelect = hostJQuery(selectEl);
        if (typeof jqSelect?.on === 'function') {
            jqSelect.on('change.lukerTagInput', onJQueryChange);
        }
    }

    const observer = new MutationObserver((mutations) => {
        if (destroyed || inInternalMutation) return;
        const hasChildListChange = mutations.some((m) => m.type === 'childList');
        if (hasChildListChange) {
            sync();
        } else {
            syncStateClassesAndAttrs();
        }
    });
    observer.observe(selectEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
            'disabled',
            'hidden',
            'class',
            'aria-label',
            'placeholder',
            ...MACRO_FORWARD_ATTRS,
        ],
    });

    const handle = {
        el: wrapper,
        select: selectEl,
        input: inputEl,
        getValues: () => [...values],
        setValues,
        sync,
        destroy,
    };

    const controller = {
        handle,
        configure(nextOpts = {}) {
            cfg = { ...cfg, ...nextOpts };
        },
        sync,
    };

    wrapper[OVERLAY_DISMISS_SYMBOL] = closeSuggestions;
    CONTROLLERS.set(selectEl, controller);
    renderChips();

    return handle;
}

/**
 * Re-sync an enhanced `luker-tag-input` control with its backing `<select>`.
 * @param {HTMLSelectElement | null | undefined} selectEl
 */
export function syncLukerTagInput(selectEl) {
    if (!selectEl) return;
    const ctrl = CONTROLLERS.get(selectEl);
    if (ctrl) {
        ctrl.sync();
    }
}

/**
 * Destroy an enhanced `luker-tag-input` and restore its original `<select>`.
 * @param {HTMLSelectElement | null | undefined} selectEl
 */
export function destroyLukerTagInput(selectEl) {
    if (!selectEl) return;
    const ctrl = CONTROLLERS.get(selectEl);
    if (ctrl) {
        ctrl.handle.destroy();
    }
}
