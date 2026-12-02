// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { escapeHtml } from '../lib/html-escape.js';
import {
    BUILTIN_PRESET_IDS,
    CURRENT_PRESET_SENTINEL,
    getBuiltinPresetMeta,
    isAnyBuiltinPresetRefSyntax,
    isBuiltinPresetRef,
    isCurrentPresetSentinel,
    parseBuiltinPresetId,
} from '../lib/builtin-presets.js';

const defaultContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function makeTranslator(translateFn) {
    if (typeof translateFn === 'function') {
        return (key) => translateFn(key);
    }
    const ctxTranslate = defaultContext()?.translate;
    if (typeof ctxTranslate === 'function') {
        return (key) => ctxTranslate(key);
    }
    return (key) => String(key ?? '');
}

function defaultBuiltinLabel(id, i18n) {
    return id === BUILTIN_PRESET_IDS.agentDirector
        ? i18n('Default (Built-in agent-director)')
        : i18n('Default (Built-in plugin-only)');
}

function builtinOverrideLabel(id, i18n) {
    return id === BUILTIN_PRESET_IDS.agentDirector
        ? i18n('Built-in · agent-director')
        : i18n('Built-in · plugin-only');
}

/**
 * List unique, trimmed Chat Completion (OpenAI) preset names from the host context.
 * @param {object} context
 * @param {{ sort?: boolean }} [options]
 * @returns {string[]}
 */
export function getOpenAIPresetNames(context, { sort = false } = {}) {
    let rawNames = null;
    const manager = context?.getPresetManager?.('openai');
    if (manager && typeof manager.getAllPresets === 'function') {
        const names = manager.getAllPresets();
        if (Array.isArray(names)) {
            rawNames = names;
        }
    }
    if (!rawNames && typeof context?.presets?.list === 'function') {
        const refs = context.presets.list('openai');
        if (Array.isArray(refs)) {
            rawNames = refs.map(ref => ref?.name);
        }
    }
    if (!Array.isArray(rawNames)) {
        return [];
    }
    const unique = [...new Set(rawNames.map(name => String(name || '').trim()).filter(Boolean))];
    if (sort) {
        unique.sort((left, right) => left.localeCompare(right));
    }
    return unique;
}

/**
 * List unique, trimmed Chat Completion connection profile names from either a
 * pre-fetched profiles array or the host context.
 * @param {object | Array<object>} source - Host context or array of profile objects
 * @param {{ sort?: boolean }} [options]
 * @returns {string[]}
 */
export function getConnectionProfileNames(source, { sort = false } = {}) {
    const rawProfiles = Array.isArray(source)
        ? source
        : (typeof source?.connectionProfiles?.list === 'function' ? source.connectionProfiles.list() : []);
    if (!Array.isArray(rawProfiles)) {
        return [];
    }
    const unique = [...new Set(rawProfiles.map(profile => String(profile?.name || '').trim()).filter(Boolean))];
    if (sort) {
        unique.sort((left, right) => left.localeCompare(right));
    }
    return unique;
}

/**
 * Render `<option>` elements for a selector with an empty-default option and a
 * `(missing)` placeholder when `selectedName` is not present in `names`.
 * @param {string[]} names
 * @param {{ selectedName?: string, emptyLabel?: string, missingLabel?: string }} [options]
 * @returns {string}
 */
export function renderSelectOptions(names, {
    selectedName = '',
    emptyLabel = '',
    missingLabel = '(missing)',
} = {}) {
    const selected = String(selectedName || '').trim();
    const list = Array.isArray(names) ? names : [];
    const options = [`<option value="">${escapeHtml(String(emptyLabel || ''))}</option>`];
    for (const name of list) {
        options.push(`<option value="${escapeHtml(name)}"${name === selected ? ' selected' : ''}>${escapeHtml(name)}</option>`);
    }
    if (selected && !list.includes(selected)) {
        options.push(`<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)} ${escapeHtml(String(missingLabel || '(missing)'))}</option>`);
    }
    return options.join('');
}

/**
 * Build option objects for a plugin Chat Completion preset selector.
 * Supports root slots (`Default (Built-in ...)`) and inheriting child slots
 * (`inheritLabel` + explicit `Built-in · ...` overrides), plus `luker:current-preset`.
 * Never marks empty, `luker:current-preset`, or valid `luker:builtin:*` values as missing.
 *
 * @param {string[]} userNames
 * @param {{
 *   selectedName?: string,
 *   mode?: 'root' | 'inherit',
 *   defaultBuiltin?: 'plugin-only' | 'agent-director',
 *   inheritLabel?: string,
 *   includeBuiltinOverrides?: Array<'plugin-only' | 'agent-director'>,
 *   missingLabel?: string,
 *   translate?: Function,
 * }} [opts]
 * @returns {Array<{ value: string, label: string }>}
 */
export function buildPluginPresetSelectOptions(userNames, {
    selectedName = '',
    mode = 'root',
    defaultBuiltin = BUILTIN_PRESET_IDS.pluginOnly,
    inheritLabel = '',
    includeBuiltinOverrides = undefined,
    missingLabel = '(missing)',
    translate = null,
} = {}) {
    const i18n = makeTranslator(translate);
    const selected = String(selectedName ?? '').trim();
    const defaultId = parseBuiltinPresetId(defaultBuiltin) || BUILTIN_PRESET_IDS.pluginOnly;

    const cleanNames = [];
    const seenNames = new Set();
    for (const raw of Array.isArray(userNames) ? userNames : []) {
        const name = String(raw || '').trim();
        if (!name || seenNames.has(name)) continue;
        seenNames.add(name);
        cleanNames.push(name);
    }

    const options = [];
    const firstLabel = mode === 'inherit'
        ? (inheritLabel ? String(inheritLabel) : i18n('Follow parent preset'))
        : defaultBuiltinLabel(defaultId, i18n);
    options.push({ value: '', label: firstLabel });

    const overrideSource = includeBuiltinOverrides === undefined
        ? (mode === 'inherit' ? [defaultId] : [])
        : (Array.isArray(includeBuiltinOverrides) ? includeBuiltinOverrides : []);
    const seenBuiltinIds = new Set();
    for (const rawId of overrideSource) {
        const id = parseBuiltinPresetId(rawId);
        const meta = id ? getBuiltinPresetMeta(id) : null;
        if (!meta || seenBuiltinIds.has(id)) continue;
        seenBuiltinIds.add(id);
        options.push({ value: meta.ref, label: builtinOverrideLabel(id, i18n) });
    }

    if (selected && isBuiltinPresetRef(selected)) {
        const selectedId = parseBuiltinPresetId(selected);
        if (selectedId && !seenBuiltinIds.has(selectedId)) {
            seenBuiltinIds.add(selectedId);
            options.push({ value: selected, label: builtinOverrideLabel(selectedId, i18n) });
        }
    }

    options.push({ value: CURRENT_PRESET_SENTINEL, label: i18n('Follow active main preset') });

    for (const name of cleanNames) {
        options.push({ value: name, label: name });
    }

    if (selected && !options.some(opt => opt.value === selected)) {
        const missingSuffix = missingLabel !== undefined && missingLabel !== '(missing)'
            ? String(missingLabel)
            : i18n('(missing)');
        options.push({ value: selected, label: `${selected} ${missingSuffix}` });
    }

    return options;
}

/**
 * Render `<option>` HTML for a plugin Chat Completion preset selector.
 * @param {object} context
 * @param {string} [selectedName]
 * @param {{
 *   mode?: 'root' | 'inherit',
 *   defaultBuiltin?: 'plugin-only' | 'agent-director',
 *   inheritLabel?: string,
 *   includeBuiltinOverrides?: Array<'plugin-only' | 'agent-director'>,
 *   missingLabel?: string,
 *   sort?: boolean,
 *   translate?: Function,
 * }} [opts]
 * @returns {string}
 */
export function renderPluginOpenAIPresetOptions(context, selectedName = '', {
    mode = 'root',
    defaultBuiltin = BUILTIN_PRESET_IDS.pluginOnly,
    inheritLabel = '',
    includeBuiltinOverrides = undefined,
    missingLabel = '(missing)',
    sort = false,
    translate = null,
} = {}) {
    const selected = String(selectedName ?? '').trim();
    const names = getOpenAIPresetNames(context, { sort });
    const options = buildPluginPresetSelectOptions(names, {
        selectedName: selected,
        mode,
        defaultBuiltin,
        inheritLabel,
        includeBuiltinOverrides,
        missingLabel,
        translate: translate ?? context?.translate ?? null,
    });
    return options
        .map(opt => `<option value="${escapeHtml(opt.value)}"${opt.value === selected ? ' selected' : ''}>${escapeHtml(opt.label)}</option>`)
        .join('');
}

/**
 * Format a stored plugin preset value into a human-readable display label and status.
 * @param {unknown} rawValue
 * @param {{
 *   defaultBuiltin?: 'plugin-only' | 'agent-director',
 *   inheritLabel?: string,
 *   userNames?: string[] | null,
 *   translate?: Function,
 * }} [opts]
 * @returns {{ text: string, missing: boolean, kind: 'default-builtin' | 'builtin' | 'current' | 'user' | 'missing' }}
 */
export function formatPluginPresetDisplayName(rawValue, {
    defaultBuiltin = BUILTIN_PRESET_IDS.pluginOnly,
    inheritLabel = '',
    userNames = null,
    translate = null,
} = {}) {
    const i18n = makeTranslator(translate);
    const raw = String(rawValue ?? '').trim();
    const defaultId = parseBuiltinPresetId(defaultBuiltin) || BUILTIN_PRESET_IDS.pluginOnly;

    if (!raw) {
        return {
            text: inheritLabel ? String(inheritLabel) : defaultBuiltinLabel(defaultId, i18n),
            missing: false,
            kind: 'default-builtin',
        };
    }

    if (isCurrentPresetSentinel(raw)) {
        return {
            text: i18n('Follow active main preset'),
            missing: false,
            kind: 'current',
        };
    }

    if (isBuiltinPresetRef(raw)) {
        return {
            text: builtinOverrideLabel(parseBuiltinPresetId(raw), i18n),
            missing: false,
            kind: 'builtin',
        };
    }

    if (isAnyBuiltinPresetRefSyntax(raw)) {
        return {
            text: `${raw} ${i18n('(missing)')}`,
            missing: true,
            kind: 'missing',
        };
    }

    if (Array.isArray(userNames)) {
        const exists = userNames.some(name => String(name || '').trim() === raw);
        if (!exists) {
            return {
                text: `${raw} ${i18n('(missing)')}`,
                missing: true,
                kind: 'missing',
            };
        }
    }

    return {
        text: raw,
        missing: false,
        kind: 'user',
    };
}

/**
 * Render `<option>` elements for a Chat Completion connection profile selector.
 * @param {object | Array<object>} source - Host context or array of profile objects
 * @param {string} [selectedName]
 * @param {{ emptyLabel?: string, missingLabel?: string, sort?: boolean }} [options]
 * @returns {string}
 */
export function renderConnectionProfileOptions(source, selectedName = '', {
    emptyLabel = '(Current API config)',
    missingLabel = '(missing)',
    sort = false,
} = {}) {
    return renderSelectOptions(getConnectionProfileNames(source, { sort }), {
        selectedName,
        emptyLabel,
        missingLabel,
    });
}
