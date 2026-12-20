// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Choice sources shared by both settings renderers: Chat Completion presets
// and connection profiles, read through Luker.getContext() only.

import { resolveOptions, resolveText } from './core.js';
import {
    buildGroupedPresetModel,
    buildPluginGroupedPresetModel,
    buildPluginPresetSelectOptions,
    getOpenAIPresetGroups,
} from '../preset-selectors.js';

const getCtx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function resolveBuiltinId(rawBuiltin, state) {
    const val = typeof rawBuiltin === 'function' ? rawBuiltin(state) : rawBuiltin;
    return val === 'agent-director' ? 'agent-director' : (val ? 'plugin-only' : '');
}

export function listChatPresetNames(ctx = getCtx()) {
    const manager = typeof ctx?.getPresetManager === 'function' ? ctx.getPresetManager('openai') : null;
    let names = typeof manager?.getAllPresets === 'function' ? manager.getAllPresets() : null;
    if (!Array.isArray(names) && typeof ctx?.presets?.list === 'function') {
        names = (ctx.presets.list('openai') || []).map(ref => ref?.name);
    }
    return [...new Set((Array.isArray(names) ? names : []).map(n => String(n || '').trim()).filter(Boolean))];
}

export function listConnectionProfileChoices(ctx = getCtx(), kind = 'chat') {
    const api = ctx?.connectionProfiles;
    if (kind === 'embedding' || kind === 'rerank') {
        const subApi = api?.[kind];
        const raw = typeof subApi?.list === 'function' ? subApi.list() : [];
        return (Array.isArray(raw) ? raw : [])
            .map(p => ({ value: String(p?.id || ''), label: String(p?.name || p?.id || '') }))
            .filter(o => o.value);
    }
    const raw = typeof api?.list === 'function' ? api.list() : [];
    return (Array.isArray(raw) ? raw : [])
        .map(p => String(p?.name || '').trim())
        .filter(Boolean)
        .map(name => ({ value: name, label: name }));
}

/**
 * Build a grouped preset tree model for a `preset-ref` field without custom `options`.
 * @param {import('./core.js').SettingsField} field
 * @param {import('./core.js').SettingsState} state
 * @param {string} [selectedOverride]
 */
export function fieldGroupedPresetModel(field, state, selectedOverride = undefined) {
    const ctx = getCtx();
    const names = listChatPresetNames(ctx);
    const selectedName = selectedOverride !== undefined
        ? String(selectedOverride ?? '')
        : String(state?.[field.key] ?? '');
    const builtinId = resolveBuiltinId(field.builtin, state);
    if (builtinId) {
        const inheritLabel = resolveText(field.inheritLabel, state);
        return buildPluginGroupedPresetModel(ctx, names, {
            selectedName,
            mode: inheritLabel ? 'inherit' : 'root',
            defaultBuiltin: builtinId,
            inheritLabel,
            ...(inheritLabel ? { includeBuiltinOverrides: [builtinId] } : {}),
            missingLabel: resolveText('(missing)'),
            translate: (text) => resolveText(text),
        });
    }
    const wantsEmpty = field.allowEmpty !== false;
    const pinned = wantsEmpty
        ? [{ value: '', label: resolveText(field.emptyLabel, state) || resolveText('Use default') }]
        : [];
    return buildGroupedPresetModel({
        pinned,
        userItems: names,
        groups: getOpenAIPresetGroups(ctx),
        selectedValue: selectedName,
        preserveMissing: true,
        missingLabel: resolveText('(missing)'),
        translate: (text) => resolveText(text),
    });
}

/**
 * Choices for a field, including the built-in sources of `preset-ref` and
 * `connection-profile`. A declared `options` always wins. A current value that
 * is not in the list stays visible as "(missing)".
 * @param {import('./core.js').SettingsField} field
 * @param {import('./core.js').SettingsState} state
 * @returns {{ value: any, label: string }[]}
 */
export function fieldChoices(field, state) {
    const ctx = getCtx();
    let list;
    if (field.options !== undefined) {
        list = resolveOptions(field, state);
    } else if (field.type === 'preset-ref' && field.builtin) {
        const inheritLabel = resolveText(field.inheritLabel, state);
        const builtinId = resolveBuiltinId(field.builtin, state);
        list = buildPluginPresetSelectOptions(listChatPresetNames(ctx), {
            selectedName: String(state?.[field.key] ?? ''),
            mode: inheritLabel ? 'inherit' : 'root',
            defaultBuiltin: builtinId,
            inheritLabel,
            ...(inheritLabel ? { includeBuiltinOverrides: [builtinId] } : {}),
            missingLabel: resolveText('(missing)'),
            translate: (text) => resolveText(text),
        });
    } else if (field.type === 'preset-ref') {
        list = listChatPresetNames(ctx).map(name => ({ value: name, label: name }));
    } else if (field.type === 'connection-profile') {
        list = listConnectionProfileChoices(ctx, field.profileKind || 'chat');
    } else {
        list = [];
    }
    const wantsEmpty = field.allowEmpty === true
        || ((field.type === 'preset-ref' || field.type === 'connection-profile') && field.allowEmpty !== false);
    if (wantsEmpty && !list.some(o => o.value === '')) {
        list = [{ value: '', label: resolveText(field.emptyLabel, state) || resolveText('Use default') }, ...list];
    }
    const current = state?.[field.key];
    if (current !== undefined && current !== null && current !== '' && !list.some(o => String(o.value) === String(current))) {
        list = [...list, { value: current, label: `${current} ${resolveText('(missing)')}` }];
    }
    return list;
}
