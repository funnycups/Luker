// SPDX-License-Identifier: AGPL-3.0-or-later

import { BUILTIN_PRESET_IDS, resolvePluginPresetRef } from '../../lib/builtin-presets.js';

export function resolveSdPluginPresetRef(rawValue, context = null) {
    const resolve = context?.presets?.builtins?.resolvePluginPreset;
    if (typeof resolve === 'function') {
        return resolve(rawValue, { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly });
    }
    return resolvePluginPresetRef(rawValue, { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly });
}

export function resolveIllustrationLlmPreset(preset = {}, context = null) {
    return resolveSdPluginPresetRef(preset?.llm?.llmPresetName, context);
}

/**
 * Resolves connection and completion preset for SD auxiliary LLM tasks
 * through `context.resolveTaskAi({ role: 'auxiliary', ... })`.
 * Falls back to `connection-manager` state only when `context.resolveTaskAi`
 * is absent in minimal unit-test mocks.
 */
export function resolveSdTaskAi(context = null, ownConnection = '', ownPreset = '') {
    const conn = String(ownConnection || '').trim();
    const pre = String(ownPreset || '').trim();
    if (typeof context?.resolveTaskAi === 'function') {
        const resolved = context.resolveTaskAi({
            role: 'auxiliary',
            ownConnection: conn,
            ownPreset: pre,
        });
        return {
            apiPresetName: String(resolved?.apiPresetName || '').trim(),
            llmPresetName: String(resolved?.llmPresetName ?? '').trim(),
        };
    }
    const cmState = context?.getExtensionApi?.('connection-manager')?.getState?.() || {};
    const auxProfile = String(cmState.auxiliaryProfile || '').trim();
    const auxPreset = String(cmState.auxiliaryPreset || '').trim();
    return {
        apiPresetName: conn || auxProfile || '',
        llmPresetName: resolveSdPluginPresetRef(pre || auxPreset, context),
    };
}
