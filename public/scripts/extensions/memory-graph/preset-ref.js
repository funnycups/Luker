// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { BUILTIN_PRESET_IDS, resolvePluginPresetRef } from '../../lib/builtin-presets.js';

/**
 * Resolve a Memory Graph preset slot (`extractPresetName`, `recallPresetName`,
 * `ragRewriteLlmPresetName`, `requestLlmPresetName`) through the host context's
 * built-in preset resolver, defaulting empty values to `luker:builtin:plugin-only`.
 *
 * @param {object | null | undefined} ctx
 * @param {unknown} rawValue
 * @returns {string}
 */
export function resolveMgPresetRef(ctx, rawValue) {
    const resolve = ctx?.presets?.builtins?.resolvePluginPreset;
    if (typeof resolve === 'function') {
        return resolve(rawValue, { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly });
    }
    return resolvePluginPresetRef(rawValue, { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly });
}
