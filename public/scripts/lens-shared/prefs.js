// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Per-browser Lens UI preferences (theme shared by every Lens surface, plus
// the Workbench window box and last page). Settings that
// should follow the account (AI connections, rules) live in Luker's
// extensionSettings instead.

const KEY = 'workbench.prefs.v1';

export function loadPrefs() {
    try {
        const value = JSON.parse(globalThis.localStorage?.getItem(KEY) || '{}');
        return value && typeof value === 'object' ? value : {};
    } catch (err) {
        console.warn('[lens-shared/prefs] failed to parse preferences:', err);
        return {};
    }
}

export function savePrefs(patch) {
    try {
        const next = { ...loadPrefs(), ...patch };
        globalThis.localStorage?.setItem(KEY, JSON.stringify(next));
        return next;
    } catch (err) {
        console.warn('[lens-shared/prefs] failed to save preferences:', err);
        return null;
    }
}
