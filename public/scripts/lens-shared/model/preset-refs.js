// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Helpers for collecting, sanitizing, and remapping portable prompt preset
// references across Workbench Preset Packs and Config Snapshot Backups.

import { CURRENT_PRESET_SENTINEL, isBuiltinPresetRef } from '../../lib/builtin-presets.js';
import { PROTOTYPE_POLLUTION_KEYS } from './settings-backup.js';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Trims and validates a prompt preset reference string. Rejects control
 * characters and prototype-pollution property names.
 * @param {any} raw
 * @returns {string}
 */
export function sanitizeFeaturePresetRef(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (CONTROL_CHAR_RE.test(trimmed)) return '';
    if (PROTOTYPE_POLLUTION_KEYS.has(trimmed)) return '';
    return trimmed;
}

/**
 * Returns true when `ref` refers to a user-owned custom OpenAI preset that can
 * be bundled inside `featurePresets` (excludes empty strings, built-in virtual
 * refs, and the active-preset sentinel).
 * @param {any} ref
 * @returns {boolean}
 */
export function isPortableCustomPresetRef(ref) {
    const clean = sanitizeFeaturePresetRef(ref);
    if (!clean) return false;
    if (clean === CURRENT_PRESET_SENTINEL) return false;
    if (isBuiltinPresetRef(clean)) return false;
    return true;
}

/**
 * Creates a deduplicated collector for portable custom preset references.
 * @returns {{ add: (ref: any) => void, list: () => string[] }}
 */
export function createPresetRefCollector() {
    const seen = new Set();
    const order = [];
    return {
        add(ref) {
            const clean = sanitizeFeaturePresetRef(ref);
            if (!isPortableCustomPresetRef(clean) || seen.has(clean)) return;
            seen.add(clean);
            order.push(clean);
        },
        list() {
            return [...order];
        },
    };
}

/**
 * Remaps a portable custom preset reference through `remap`, leaving built-in
 * refs, the active-preset sentinel, and unmapped names untouched.
 * @param {any} ref
 * @param {Record<string, string> | null | undefined} remap
 * @returns {string}
 */
export function remapPresetRef(ref, remap) {
    const clean = sanitizeFeaturePresetRef(ref);
    if (!isPortableCustomPresetRef(clean)) return clean;
    if (!remap || typeof remap !== 'object') return clean;
    if (Object.hasOwn(remap, clean)) {
        const next = sanitizeFeaturePresetRef(remap[clean]);
        if (next) return next;
    }
    return clean;
}
