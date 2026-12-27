// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// Thin grouped-preset facade over the unified `luker-select` engine.
// Preserves existing exported signatures and `.luker-gpselect*` compatibility classes.

import { findLoadedStylesheetLink, resolvePublicAssetUrl } from '../lib/asset-url.js';
import {
    createLukerSelect,
    destroyLukerSelect,
    enhanceLukerSelect,
    ensureLukerSelectStyles,
    isLukerSelectActive,
    syncLukerSelect,
} from './select.js';

const STYLE_LINK_ID = 'luker-lens-shared-grouped-preset-select-css';
const COMPAT_PREFIX = 'luker-gpselect';

const defaultContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function translateKey(translateFn, key) {
    if (typeof translateFn === 'function') {
        return String(translateFn(key) ?? key);
    }
    const ctxTranslate = defaultContext()?.translate;
    if (typeof ctxTranslate === 'function') {
        return String(ctxTranslate(key) ?? key);
    }
    return String(key ?? '');
}

/**
 * Idempotently ensure both `select.css` and `grouped-preset-select.css` are loaded in `doc`.
 * @param {Document} [doc]
 * @returns {HTMLLinkElement | null}
 */
export function ensureGroupedPresetSelectStyles(doc = globalThis.document) {
    ensureLukerSelectStyles(doc);
    if (!doc?.head) return null;
    let link = doc.getElementById(STYLE_LINK_ID)
        || findLoadedStylesheetLink(doc, 'scripts/lens-shared/grouped-preset-select.css');
    if (!link) {
        link = doc.createElement('link');
        link.id = STYLE_LINK_ID;
        link.rel = 'stylesheet';
        link.href = resolvePublicAssetUrl('scripts/lens-shared/grouped-preset-select.css');
        doc.head.appendChild(link);
    }
    return /** @type {HTMLLinkElement} */ (link);
}

/**
 * Progressively enhance an existing `<select>` into a collapsible grouped preset selector.
 * @param {HTMLSelectElement} selectEl
 * @param {object} [options]
 */
export function enhanceGroupedPresetSelect(selectEl, options = {}) {
    if (!(selectEl instanceof HTMLSelectElement)) {
        throw new TypeError('grouped-preset-select: enhanceGroupedPresetSelect requires an HTMLSelectElement');
    }
    ensureGroupedPresetSelectStyles(selectEl.ownerDocument || globalThis.document);
    const translateFn = options.translate ?? null;
    return enhanceLukerSelect(selectEl, {
        ...options,
        mode: 'single',
        searchable: options.searchable ?? true,
        searchPlaceholder: options.searchPlaceholder || translateKey(translateFn, 'Search presets...'),
        emptyText: options.emptyText || translateKey(translateFn, 'No matching presets'),
        compatClassPrefix: COMPAT_PREFIX,
    });
}

/**
 * Create a new grouped preset selector control for Workbench and Lens surfaces.
 * @param {object} [options]
 */
export function createGroupedPresetSelect(options = {}) {
    ensureGroupedPresetSelectStyles(globalThis.document);
    const translateFn = options.translate ?? null;
    return createLukerSelect({
        ...options,
        mode: 'single',
        searchable: options.searchable ?? true,
        syncBackingOptions: true,
        searchPlaceholder: options.searchPlaceholder || translateKey(translateFn, 'Search presets...'),
        emptyText: options.emptyText || translateKey(translateFn, 'No matching presets'),
        compatClassPrefix: COMPAT_PREFIX,
        classicTextPole: options.classicTextPole ?? false,
    });
}

/**
 * Re-sync an enhanced `<select>`'s visible trigger button with its current `<option>`s / `.value`.
 * @param {HTMLSelectElement | null | undefined} selectEl
 * @param {string} [nextValue]
 */
export function syncGroupedPresetSelect(selectEl, nextValue) {
    syncLukerSelect(selectEl, nextValue);
}

/**
 * Destroy an enhanced grouped preset selector and restore its original `<select>`.
 * @param {HTMLSelectElement | null | undefined} selectEl
 */
export function destroyGroupedPresetSelect(selectEl) {
    destroyLukerSelect(selectEl);
}

/**
 * Returns true if `targetEl` currently owns an open dropdown, or (with `includeFocus`) holds focus.
 * @param {Element | null | undefined} targetEl
 * @param {{ includeFocus?: boolean }} [options]
 * @returns {boolean}
 */
export function isGroupedPresetSelectActive(targetEl, options = {}) {
    return isLukerSelectActive(targetEl, options);
}
