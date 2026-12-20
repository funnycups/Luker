// SPDX-License-Identifier: AGPL-3.0-or-later

import { BUILTIN_PRESET_IDS, resolvePluginPresetRef } from '../../lib/builtin-presets.js';
import { resolveTaskAiOptions } from '../../lens-shared/model/task-ai-assignment.js';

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
 * through the platform task AI hierarchy.
 */
export function resolveSdTaskAi(context = null, ownConnection = '', ownPreset = '') {
    const resolved = resolveTaskAiOptions({
        role: 'auxiliary',
        ownConnection: String(ownConnection || '').trim(),
        ownPreset: String(ownPreset || '').trim(),
    }, context);
    return {
        apiPresetName: resolved.apiPresetName,
        llmPresetName: resolved.llmPresetName,
    };
}
