// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Per-browser Lens UI preferences (theme shared by every Lens surface, plus
// the Workbench window box and last page). Settings that should follow the
// account (AI connections, rules) live in Luker's extensionSettings instead.

const KEY = 'workbench.prefs.v1';

function reportPrefsError(action, err) {
    const message = `[lens-shared/prefs] ${action} failed for "${KEY}": ${err?.message || String(err)}`;
    console.error(message, err);
    globalThis.toastr?.error?.(message);
}

function readParsedPrefs() {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.getItem !== 'function') {
        return { ok: true, prefs: {} };
    }
    const raw = storage.getItem(KEY);
    if (raw === null || raw === '') {
        return { ok: true, prefs: {} };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        reportPrefsError('parse', err);
        return { ok: false, prefs: {} };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reportPrefsError('parse', new TypeError('Stored preferences root must be a JSON object'));
        return { ok: false, prefs: {} };
    }
    return { ok: true, prefs: parsed };
}

export function loadPrefs() {
    return readParsedPrefs().prefs;
}

export function savePrefs(patch) {
    const current = readParsedPrefs();
    if (!current.ok) {
        // Refuse to overwrite corrupted localStorage data with an empty object.
        return null;
    }
    const next = { ...current.prefs, ...(patch && typeof patch === 'object' ? patch : {}) };
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.setItem !== 'function') {
        return next;
    }
    try {
        storage.setItem(KEY, JSON.stringify(next));
        return next;
    } catch (err) {
        reportPrefsError('write', err);
        return null;
    }
}
