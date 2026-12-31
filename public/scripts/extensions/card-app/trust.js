// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

/**
 * Pure, zero-DOM per-character allowance model for CardApp.
 *
 * Allowed characters are stored as a sorted, deduplicated array of normalized
 * character IDs under `extension_settings.card_app.allowedApps` so imported
 * cards cannot pre-authorize themselves in card metadata.
 */

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalize a character identifier or avatar filename (`'Alice.png'` or `'Alice'`)
 * into the canonical CardApp character key (`'Alice'`).
 *
 * @param {unknown} charId
 * @returns {string}
 */
export function normalizeCardAppKey(charId) {
    if (typeof charId !== 'string') return '';
    const trimmed = charId.trim();
    if (!trimmed) return '';
    return trimmed.replace(/\.png$/i, '').trim();
}

/**
 * Normalize an arbitrary persisted value into a sorted, deduplicated array of
 * canonical CardApp character keys.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function sanitizeAllowedCardApps(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    for (const item of raw) {
        const key = normalizeCardAppKey(item);
        if (key) seen.add(key);
    }
    return [...seen].sort();
}

function sameStringArray(left, right) {
    if (!Array.isArray(left) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) return false;
    }
    return true;
}

/**
 * Check whether the given character's CardApp is allowed in `settings.allowedApps`.
 *
 * @param {object | null | undefined} settings `extension_settings.card_app`
 * @param {string} charId
 * @returns {boolean}
 */
export function isCardAppAllowed(settings, charId) {
    const key = normalizeCardAppKey(charId);
    if (!key || !isPlainObject(settings) || !Array.isArray(settings.allowedApps)) {
        return false;
    }
    return settings.allowedApps.some(item => normalizeCardAppKey(item) === key);
}

/**
 * Record allowance for `charId` inside `settings.allowedApps` (idempotent).
 *
 * @param {object} settings `extension_settings.card_app`
 * @param {string} charId
 * @returns {boolean} True when `settings.allowedApps` changed
 */
export function allowCardApp(settings, charId) {
    if (!isPlainObject(settings)) {
        throw new TypeError('allowCardApp: settings must be a plain object');
    }
    const key = normalizeCardAppKey(charId);
    if (!key) {
        throw new Error('allowCardApp: non-empty charId is required');
    }

    const next = sanitizeAllowedCardApps([
        ...(Array.isArray(settings.allowedApps) ? settings.allowedApps : []),
        key,
    ]);
    if (sameStringArray(settings.allowedApps, next)) {
        return false;
    }
    settings.allowedApps = next;
    return true;
}

/**
 * Remove `charId` from `settings.allowedApps`.
 *
 * @param {object | null | undefined} settings `extension_settings.card_app`
 * @param {string} charId
 * @returns {boolean} True when an existing entry was removed
 */
export function revokeCardAppAllowance(settings, charId) {
    const key = normalizeCardAppKey(charId);
    if (!key || !isPlainObject(settings) || !Array.isArray(settings.allowedApps)) {
        return false;
    }
    const hadKey = settings.allowedApps.some(item => normalizeCardAppKey(item) === key);
    if (!hadKey) {
        return false;
    }
    settings.allowedApps = sanitizeAllowedCardApps(settings.allowedApps).filter(item => item !== key);
    return true;
}

/**
 * Migrate an existing allowance entry from `oldCharId` to `newCharId` across
 * character renames.
 *
 * @param {object | null | undefined} settings `extension_settings.card_app`
 * @param {string} oldCharId
 * @param {string} newCharId
 * @returns {boolean} True when `oldCharId` was present and migrated
 */
export function renameCardAppAllowance(settings, oldCharId, newCharId) {
    const oldKey = normalizeCardAppKey(oldCharId);
    const newKey = normalizeCardAppKey(newCharId);
    if (!oldKey || !newKey || oldKey === newKey || !isPlainObject(settings) || !Array.isArray(settings.allowedApps)) {
        return false;
    }
    const hadOld = settings.allowedApps.some(item => normalizeCardAppKey(item) === oldKey);
    if (!hadOld) {
        return false;
    }
    settings.allowedApps = sanitizeAllowedCardApps(
        settings.allowedApps.map(item => (normalizeCardAppKey(item) === oldKey ? newKey : item)),
    );
    return true;
}
