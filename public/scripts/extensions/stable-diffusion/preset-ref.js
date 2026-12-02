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
