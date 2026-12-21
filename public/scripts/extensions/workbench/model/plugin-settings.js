// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Read-only access to another extension's settings through the declaration it
// registered (`registerSettings`). Never touches extension_settings directly.

import { defaultRegistry } from '../registry.js';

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
