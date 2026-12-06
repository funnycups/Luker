// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared handle to the Image Generation settings store. The store is created
// with the settings declaration (illustration/settings-ui.js) and read by the
// image studio workspace so tier switches go through the same writer
// (persistence, DOM sync, illustration menus, function tool registration).

let current = null;

/** @param {{ get: (path: string) => any, set: (path: string, value: any) => void } | null} store */
export function setSdSettingsStore(store) {
    current = store || null;
}

export function getSdSettingsStore() {
    return current;
}
