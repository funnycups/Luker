// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Read-only access to another extension's settings through the declaration it
// registered (`registerSettings`). The built-in card / world / preset targets
// use it for the editor prompts and background AI the Character Editor
// Assistant and Completion Preset Assistant extensions expose as settings
// fields. Never touches extension_settings directly.

import { defaultRegistry } from '../registry.js';

/** Declaration id of the Character Editor Assistant extension. */
export const CHARACTER_EDITOR_SETTINGS_ID = 'character-editor-assistant';
/** Declaration id of the Completion Preset Assistant extension. */
export const PRESET_ASSISTANT_SETTINGS_ID = 'completion-preset-assistant';

/**
 * Reads one declared field of a registered extension; `''` when the extension
 * is not registered (disabled / missing) or the field is empty.
 * @param {string} settingsId
 * @param {string} key
 * @param {object} [registry]
 * @returns {string}
 */
export function readPluginSetting(settingsId, key, registry = defaultRegistry) {
    const def = registry.getSettingsDef(settingsId);
    if (!def) return '';
    try {
        const value = def.store.get(key);
        return value === undefined || value === null ? '' : String(value);
    } catch {
        return '';
    }
}
