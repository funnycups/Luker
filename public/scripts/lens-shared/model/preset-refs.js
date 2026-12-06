// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Helpers for "feature preset" references (names of Chat Completion presets an
// extension uses for background tasks). Shared by the Workbench (backups,
// preset packs) and by extensions implementing `hooks.backup.presetRefs` /
// `remapPresetRefs` and `hooks.presetPack`.

import { isAnyBuiltinPresetRefSyntax, isCurrentPresetSentinel } from '../../lib/builtin-presets.js';

export const PRESET_REF_MAX_LEN = 120;
const POLLUTION = new Set(['__proto__', 'constructor', 'prototype']);

/** A custom (user) preset name worth bundling: not empty, not built-in, not the main-chat sentinel. */
export function isCustomOpenAIPresetRef(rawName) {
    const name = String(rawName ?? '').trim();
    if (!name || name.length > PRESET_REF_MAX_LEN) return false;
    if (isAnyBuiltinPresetRefSyntax(name) || isCurrentPresetSentinel(name)) return false;
    return true;
}

/** Normalizes any preset reference value ('' for unusable values). */
export function sanitizeFeaturePresetRef(rawName) {
    const name = String(rawName ?? '').trim();
    if (!name || name.length > PRESET_REF_MAX_LEN) return '';
    if (POLLUTION.has(name)) return '';
    if (isCurrentPresetSentinel(name)) return '';
    return name;
}

/** Re-maps a preset reference with an install `nameMap` (case-insensitive); built-ins pass through. */
export function remapPresetRef(rawName, nameMap = {}) {
    const name = String(rawName ?? '').trim();
    if (!name) return '';
    if (isAnyBuiltinPresetRefSyntax(name) || isCurrentPresetSentinel(name)) return name;
    if (nameMap && typeof nameMap === 'object') {
        if (typeof nameMap[name] === 'string' && nameMap[name]) return nameMap[name];
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(nameMap)) {
            if (k.toLowerCase() === lower && typeof v === 'string' && v) return v;
        }
    }
    return name;
}

/**
 * Collects unique custom preset names (case-insensitive) into a list.
 * @returns {(name: any) => void} adder; read the result from the list you passed in.
 */
export function createPresetRefCollector(list = []) {
    const seen = new Set(list.map(n => String(n).toLowerCase()));
    return (rawName) => {
        const name = String(rawName ?? '').trim();
        if (!isCustomOpenAIPresetRef(name)) return;
        const lower = name.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        list.push(name);
    };
}
