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

function normalizeGroupRecords(rawGroups) {
    if (!Array.isArray(rawGroups)) {
        return [];
    }
    const out = [];
    const seenIds = new Set();
    for (const raw of rawGroups) {
        if (!raw || typeof raw !== 'object') continue;
        const id = String(raw.id ?? '').trim();
        const name = String(raw.name ?? '').trim();
        if (!id || !name || seenIds.has(id)) continue;
        seenIds.add(id);
        const rawParentId = typeof raw.parentId === 'string' ? raw.parentId.trim() : '';
        const presets = Array.isArray(raw.presets)
            ? raw.presets.map(p => String(p ?? '').trim()).filter(Boolean)
            : [];
        out.push({
            id,
            name,
            parentId: rawParentId || null,
            presets,
        });
    }
    return out;
}

/**
 * Read normalized, cloned preset group records for a preset API collection.
 * @param {object} context
 * @param {string} [apiId='openai']
 * @returns {Array<{ id: string, name: string, parentId: string | null, presets: string[] }>}
 */
export function getPresetGroups(context, apiId = 'openai') {
    const resolvedContext = context ?? defaultContext();
    let raw = null;
    if (typeof resolvedContext?.presets?.getGroups === 'function') {
        raw = resolvedContext.presets.getGroups(apiId);
    } else {
        const manager = resolvedContext?.getPresetManager?.(apiId);
        if (manager && typeof manager.getPresetGroups === 'function') {
            raw = manager.getPresetGroups();
        }
    }
    return normalizeGroupRecords(raw);
}

/**
 * Read normalized, cloned Chat Completion (OpenAI) preset groups.
 * @param {object} context
 * @returns {Array<{ id: string, name: string, parentId: string | null, presets: string[] }>}
 */
export function getOpenAIPresetGroups(context) {
    return getPresetGroups(context, 'openai');
}

function buildPluginPinnedOptions({
    selected = '',
    mode = 'root',
    defaultBuiltin = BUILTIN_PRESET_IDS.pluginOnly,
    inheritLabel = '',
    includeBuiltinOverrides = undefined,
    i18n,
}) {
    const defaultId = parseBuiltinPresetId(defaultBuiltin) || BUILTIN_PRESET_IDS.pluginOnly;
    const pinned = [];
    const firstLabel = mode === 'inherit'
        ? (inheritLabel ? String(inheritLabel) : i18n('Follow parent preset'))
        : defaultBuiltinLabel(defaultId, i18n);
    pinned.push({ value: '', label: firstLabel });

    const overrideSource = includeBuiltinOverrides === undefined
        ? (mode === 'inherit' ? [defaultId] : [])
        : (Array.isArray(includeBuiltinOverrides) ? includeBuiltinOverrides : []);
    const seenBuiltinIds = new Set();
    for (const rawId of overrideSource) {
        const id = parseBuiltinPresetId(rawId);
        const meta = id ? getBuiltinPresetMeta(id) : null;
        if (!meta || seenBuiltinIds.has(id)) continue;
        seenBuiltinIds.add(id);
        pinned.push({ value: meta.ref, label: builtinOverrideLabel(id, i18n) });
    }

    if (selected && isBuiltinPresetRef(selected)) {
        const selectedId = parseBuiltinPresetId(selected);
        if (selectedId && !seenBuiltinIds.has(selectedId)) {
            seenBuiltinIds.add(selectedId);
            pinned.push({ value: selected, label: builtinOverrideLabel(selectedId, i18n) });
        }
    }

    pinned.push({ value: CURRENT_PRESET_SENTINEL, label: i18n('Follow active main preset') });
    return pinned;
}

function normalizeUserItems(userItems) {
    const normalized = [];
    const seenStrings = new Set();
    for (const raw of Array.isArray(userItems) ? userItems : []) {
        if (typeof raw === 'string') {
            const name = raw.trim();
            if (!name || seenStrings.has(name)) continue;
            seenStrings.add(name);
            normalized.push({ value: name, label: name });
            continue;
        }
        if (!raw || typeof raw !== 'object') continue;
        const value = String(raw.value ?? '').trim();
        if (!value) continue;
        const label = String(raw.label ?? value);
        const item = { value, label };
        if (raw.matchName !== undefined) item.matchName = String(raw.matchName);
        if (raw.api !== undefined) item.api = String(raw.api);
        if (raw.disabled === true) item.disabled = true;
        normalized.push(item);
    }
    return normalized;
}

function buildPrunedGroupTree(normalizedGroups, itemsByGroupId, idPrefix = '') {
    if (!normalizedGroups.length) {
        return [];
    }

    const groupById = new Map(normalizedGroups.map(g => [g.id, g]));
    const childrenByParent = new Map();
    const roots = [];

    for (const group of normalizedGroups) {
        const hasValidParent = Boolean(group.parentId) && group.parentId !== group.id && groupById.has(group.parentId);
        if (hasValidParent) {
            if (!childrenByParent.has(group.parentId)) {
                childrenByParent.set(group.parentId, []);
            }
            childrenByParent.get(group.parentId).push(group);
        } else {
            roots.push(group);
        }
    }

    const visited = new Set();

    const buildNode = (group, depth) => {
        if (visited.has(group.id)) {
            return null;
        }
        visited.add(group.id);

        const ownItems = itemsByGroupId.get(group.id) || [];
        const childNodes = [];
        let descendantCount = 0;
        for (const child of childrenByParent.get(group.id) || []) {
            const builtChild = buildNode(child, depth + 1);
            if (builtChild) {
                childNodes.push(builtChild);
                descendantCount += builtChild.totalCount;
            }
        }

        const totalCount = ownItems.length + descendantCount;
        if (totalCount === 0) {
            return null;
        }

        return {
            id: idPrefix ? `${idPrefix}${group.id}` : group.id,
            name: group.name,
            depth,
            totalCount,
            items: ownItems,
            children: childNodes,
        };
    };

    const result = [];
    for (const root of roots) {
        const node = buildNode(root, 0);
        if (node) result.push(node);
    }

    // Rescue any detached cycles (e.g. A -> B -> A) as root trees without losing presets
    for (const group of normalizedGroups) {
        if (!visited.has(group.id)) {
            const node = buildNode(group, 0);
            if (node) result.push(node);
        }
    }

    return result;
}

/**
 * Build a grouped preset tree model for read-only collapsible preset selectors.
 *
 * @param {{
 *   pinned?: Array<{ value: string, label: string, disabled?: boolean }>,
 *   userItems?: Array<string | { value: string, label: string, matchName?: string, api?: string, disabled?: boolean }>,
 *   groups?: Array<{ id: string, name: string, parentId?: string | null, presets?: string[] }>,
 *   groupsByApi?: Record<string, Array<{ id: string, name: string, parentId?: string | null, presets?: string[] }>> | null,
 *   selectedValue?: string,
 *   preserveMissing?: boolean,
 *   missingLabel?: string,
 *   translate?: Function | null,
 * }} [options]
 * @returns {{
 *   pinned: Array<{ value: string, label: string, disabled?: boolean }>,
 *   ungrouped: Array<{ value: string, label: string, disabled?: boolean, missing?: boolean }>,
 *   groups: Array<{ id: string, name: string, depth: number, totalCount: number, items: Array<object>, children: Array<object> }>,
 *   flatOptions: Array<{ value: string, label: string, disabled?: boolean, missing?: boolean }>,
 *   ancestorGroupIdsByValue: Map<string, string[]>,
 * }}
 */
export function buildGroupedPresetModel({
    pinned = [],
    userItems = [],
    groups = [],
    groupsByApi = null,
    selectedValue = '',
    preserveMissing = false,
    missingLabel = '(missing)',
    translate = null,
} = {}) {
    const i18n = makeTranslator(translate);
    const normalizedPinned = (Array.isArray(pinned) ? pinned : [])
        .filter(item => item && typeof item === 'object')
        .map(item => {
            const out = { value: String(item.value ?? ''), label: String(item.label ?? '') };
            if (item.disabled === true) out.disabled = true;
            return out;
        });
    const normalizedItems = normalizeUserItems(userItems);
    const ungrouped = [];
    const builtGroups = [];

    if (groupsByApi && typeof groupsByApi === 'object' && !Array.isArray(groupsByApi)) {
        const apiEntries = Object.entries(groupsByApi).map(([api, rawList]) => {
            const norm = normalizeGroupRecords(rawList);
            const presetToGroupId = new Map();
            for (const g of norm) {
                for (const presetName of g.presets) {
                    if (!presetToGroupId.has(presetName)) {
                        presetToGroupId.set(presetName, g.id);
                    }
                }
            }
            return { api, norm, presetToGroupId, itemsByGroupId: new Map() };
        });
        const entryByApi = new Map(apiEntries.map(entry => [entry.api, entry]));

        for (const item of normalizedItems) {
            const apiEntry = item.api ? entryByApi.get(item.api) : null;
            const matchKey = item.matchName ?? item.value;
            const groupId = apiEntry?.presetToGroupId.get(matchKey) ?? null;
            if (apiEntry && groupId) {
                if (!apiEntry.itemsByGroupId.has(groupId)) {
                    apiEntry.itemsByGroupId.set(groupId, []);
                }
                apiEntry.itemsByGroupId.get(groupId).push(item);
            } else {
                ungrouped.push(item);
            }
        }

        const treesByApi = [];
        for (const entry of apiEntries) {
            const tree = buildPrunedGroupTree(entry.norm, entry.itemsByGroupId, `${entry.api}:`);
            if (tree.length > 0) {
                treesByApi.push({ api: entry.api, tree });
            }
        }

        const disambiguateRoots = treesByApi.length > 1;
        for (const { api, tree } of treesByApi) {
            for (const rootNode of tree) {
                if (disambiguateRoots) {
                    rootNode.name = `${rootNode.name} (${api})`;
                }
                builtGroups.push(rootNode);
            }
        }
    } else {
        const normalizedGroups = normalizeGroupRecords(groups);
        const presetToGroupId = new Map();
        for (const g of normalizedGroups) {
            for (const presetName of g.presets) {
                if (!presetToGroupId.has(presetName)) {
                    presetToGroupId.set(presetName, g.id);
                }
            }
        }

        const itemsByGroupId = new Map();
        for (const item of normalizedItems) {
            const matchKey = item.matchName ?? item.value;
            const groupId = presetToGroupId.get(matchKey) ?? null;
            if (groupId) {
                if (!itemsByGroupId.has(groupId)) {
                    itemsByGroupId.set(groupId, []);
                }
                itemsByGroupId.get(groupId).push(item);
            } else {
                ungrouped.push(item);
            }
        }

        builtGroups.push(...buildPrunedGroupTree(normalizedGroups, itemsByGroupId));
    }

    const selected = String(selectedValue ?? '').trim();
    const hasSelected = !selected
        || normalizedPinned.some(opt => opt.value === selected)
        || normalizedItems.some(item => item.value === selected);

    if (preserveMissing && selected && !hasSelected) {
        const missingSuffix = missingLabel !== undefined && missingLabel !== '(missing)'
            ? String(missingLabel)
            : i18n('(missing)');
        ungrouped.push({
            value: selected,
            label: `${selected} ${missingSuffix}`,
            missing: true,
        });
    }

    const flatOptions = [...normalizedPinned, ...ungrouped];
    const ancestorGroupIdsByValue = new Map();

    const collectGroupOptions = (nodes, ancestors) => {
        for (const node of nodes) {
            const nextAncestors = [...ancestors, node.id];
            for (const item of node.items) {
                flatOptions.push(item);
                if (!ancestorGroupIdsByValue.has(item.value)) {
                    ancestorGroupIdsByValue.set(item.value, nextAncestors);
                }
            }
            if (node.children.length > 0) {
                collectGroupOptions(node.children, nextAncestors);
            }
        }
    };
    collectGroupOptions(builtGroups, []);

    return {
        pinned: normalizedPinned,
        ungrouped,
        groups: builtGroups,
        flatOptions,
        ancestorGroupIdsByValue,
    };
}

/**
 * Build a grouped preset tree model for a plugin Chat Completion preset selector.
 * Matches `buildPluginPresetSelectOptions` semantics for pinned, built-in, sentinel,
 * and missing options while organizing user presets into collapsible groups.
 *
 * @param {object} context
 * @param {string[] | null} [userNames]
 * @param {{
 *   selectedName?: string,
 *   mode?: 'root' | 'inherit',
 *   defaultBuiltin?: 'plugin-only' | 'agent-director',
 *   inheritLabel?: string,
 *   includeBuiltinOverrides?: Array<'plugin-only' | 'agent-director'>,
 *   missingLabel?: string,
 *   sort?: boolean,
 *   groups?: Array<object> | null,
 *   translate?: Function | null,
 * }} [opts]
 */
export function buildPluginGroupedPresetModel(context, userNames = null, {
    selectedName = '',
    mode = 'root',
    defaultBuiltin = BUILTIN_PRESET_IDS.pluginOnly,
    inheritLabel = '',
    includeBuiltinOverrides = undefined,
    missingLabel = '(missing)',
    sort = false,
    groups = null,
    translate = null,
} = {}) {
    const resolvedTranslate = translate ?? context?.translate ?? null;
    const i18n = makeTranslator(resolvedTranslate);
    const selected = String(selectedName ?? '').trim();
    const pinned = buildPluginPinnedOptions({
        selected,
        mode,
        defaultBuiltin,
        inheritLabel,
        includeBuiltinOverrides,
        i18n,
    });
    const names = Array.isArray(userNames) ? userNames : getOpenAIPresetNames(context, { sort });
    const resolvedGroups = Array.isArray(groups) ? groups : getOpenAIPresetGroups(context);

    return buildGroupedPresetModel({
        pinned,
        userItems: names,
        groups: resolvedGroups,
        selectedValue: selected,
        preserveMissing: true,
        missingLabel,
        translate: resolvedTranslate,
    });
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

    const cleanNames = [];
    const seenNames = new Set();
    for (const raw of Array.isArray(userNames) ? userNames : []) {
        const name = String(raw || '').trim();
        if (!name || seenNames.has(name)) continue;
        seenNames.add(name);
        cleanNames.push(name);
    }

    const options = buildPluginPinnedOptions({
        selected,
        mode,
        defaultBuiltin,
        inheritLabel,
        includeBuiltinOverrides,
        i18n,
    });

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
