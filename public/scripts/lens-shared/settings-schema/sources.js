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

function presetNames(ctx) {
    let names = null;
    try {
        const all = ctx?.getPresetManager?.('openai')?.getAllPresets?.();
        if (Array.isArray(all)) names = all;
    } catch { /* ignore */ }
    if (!names && typeof ctx?.presets?.list === 'function') {
        try {
            names = (ctx.presets.list('openai') || []).map(ref => ref?.name);
        } catch { /* ignore */ }
    }
    return [...new Set((names || []).map(n => String(n || '').trim()).filter(Boolean))];
}

function profileChoices(ctx, kind) {
    const api = ctx?.connectionProfiles;
    try {
        if (kind === 'embedding' || kind === 'rerank') {
            return (api?.[kind]?.list?.() || [])
                .map(p => ({ value: String(p?.id || ''), label: String(p?.name || p?.id || '') }))
                .filter(o => o.value);
        }
        return (api?.list?.() || [])
            .map(p => String(p?.name || '').trim())
            .filter(Boolean)
            .map(name => ({ value: name, label: name }));
    } catch (err) {
        console.warn('[settings-schema] could not list connection profiles', err);
        return [];
    }
}

/**
 * Build a grouped preset tree model for a `preset-ref` field without custom `options`.
 * @param {import('./core.js').SettingsField} field
 * @param {import('./core.js').SettingsState} state
 * @param {string} [selectedOverride]
 */
export function fieldGroupedPresetModel(field, state, selectedOverride = undefined) {
    const ctx = getCtx();
    const names = presetNames(ctx);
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
        list = buildPluginPresetSelectOptions(presetNames(ctx), {
            selectedName: String(state?.[field.key] ?? ''),
            mode: inheritLabel ? 'inherit' : 'root',
            defaultBuiltin: builtinId,
            inheritLabel,
            missingLabel: resolveText('(missing)'),
            translate: (text) => resolveText(text),
        });
    } else if (field.type === 'preset-ref') {
        list = presetNames(ctx).map(name => ({ value: name, label: name }));
    } else if (field.type === 'connection-profile') {
        list = profileChoices(ctx, field.profileKind || 'chat');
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
