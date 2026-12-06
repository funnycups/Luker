// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Small helpers for extensions implementing `hooks.presetPack`
// (validate / extract shareable "feature preset" payloads). Shareable packs
// must never carry API keys, connection names, endpoints or chat data:
// `deepStripSecrets` removes them recursively and records what it removed.

const POLLUTION = new Set(['__proto__', 'constructor', 'prototype']);

/** Keys removed at any depth (secrets, connection bindings, per-chat overrides). */
export const BANNED_SECRET_KEY_RE = /^(?:api[_-]?key|secret(?:[_-]?id)?|password|proxy[_-]?password|token|access[_-]?token|refresh[_-]?token|authorization|cookie|bearer|private[_-]?key|webhook(?:[_-]?url)?|chatOverrides|chat_metadata|.*ApiPresetName|.*LlmPresetName|.*PresetName|.*ProfileId|embeddingProfileId|rerankProfileId|apiUrl|api_url|customUrl|custom_url|baseUrl|base_url|connection|connectionProfile)$/i;

/** Safe non-credential keys that look like bindings (tag-filter profile name, node prompt preset). */
const SAFE_KEY_ALLOWLIST = new Set(['profileName', 'promptPresetName']);

export function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

export function clampInt(raw, min, max, fallback) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    let out = Math.floor(n);
    if (Number.isFinite(min)) out = Math.max(min, out);
    if (Number.isFinite(max)) out = Math.min(max, out);
    return out;
}

export function trimStr(raw, maxLen) {
    const s = String(raw ?? '').trim();
    if (!maxLen || s.length <= maxLen) return s;
    return s.slice(0, maxLen).trim();
}

export function byteLengthUtf8(text) {
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(String(text || '')).length;
    }
    return String(text || '').length * 2;
}

/**
 * Deep-copies `value`, physically dropping secret / connection keys at any
 * depth and pushing the dropped (non-empty) key paths into `stripped`.
 * @param {any} value
 * @param {string} [path]
 * @param {string[]} [stripped]
 */
export function deepStripSecrets(value, path = '', stripped = [], depth = 0) {
    if (depth > 20 || value === null || value === undefined) return value;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        return value.map((item, i) => deepStripSecrets(item, `${path}[${i}]`, stripped, depth + 1));
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
        if (POLLUTION.has(key)) continue;
        const nextPath = path ? `${path}.${key}` : key;
        if (!SAFE_KEY_ALLOWLIST.has(key) && BANNED_SECRET_KEY_RE.test(key)) {
            if (val !== '' && val !== null && val !== undefined) stripped.push(nextPath);
            continue;
        }
        out[key] = deepStripSecrets(val, nextPath, stripped, depth + 1);
    }
    return out;
}

/** URL-safe slug used for ids of imported entries. */
export function slugifyId(text, fallback = 'pack') {
    const cleaned = String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9一-龥_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);
    return cleaned || fallback;
}
