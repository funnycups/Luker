// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pure utilities for Preset Pack v1 and Config Snapshot Backups:
// slug generation, UTF-8 byte counting, deterministic fingerprinting, and
// recursive stripping of executable `customTools` entries.

import { PROTOTYPE_POLLUTION_KEYS, isPlainObject } from './settings-backup.js';

/**
 * Converts arbitrary text into a safe ASCII identifier slug.
 * @param {string} text
 * @param {string} [fallback]
 * @returns {string}
 */
export function slugifyId(text, fallback = 'pack') {
    const slug = String(text ?? '')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^[-_]+|[-_]+$/g, '');
    return slug || String(fallback || 'pack');
}

/**
 * Measures UTF-8 byte length of `text` in both browser and Node environments.
 * @param {string} text
 * @returns {number}
 */
export function byteLengthUtf8(text) {
    const str = String(text ?? '');
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(str).byteLength;
    }
    return str.length;
}

function canonicalize(value, seen) {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (seen.has(value)) return null;
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((item) => canonicalize(item, seen));
        }
        const out = {};
        for (const key of Object.keys(value).sort()) {
            if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
            const child = value[key];
            if (child === undefined) continue;
            out[key] = canonicalize(child, seen);
        }
        return out;
    } finally {
        seen.delete(value);
    }
}

/**
 * Produces a deterministic FNV-1a 64-bit-paired fingerprint for canonicalized
 * JSON data so automatic backup deduplication ignores object key ordering.
 * @param {any} value
 * @returns {string}
 */
export function stableFingerprint(value) {
    const text = JSON.stringify(canonicalize(value, new WeakSet())) ?? 'null';
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= (ch + (i & 0xff));
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return `fp-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}-${text.length.toString(36)}`;
}

function joinPath(base, key) {
    return base ? `${base}.${key}` : String(key);
}

/**
 * Recursively clones `value` while removing any `customTools` property at
 * every nesting level. Records dotted paths in `stripped` whenever a non-empty
 * `customTools` value was present.
 * @param {any} value
 * @param {string} [basePath]
 * @param {string[]} [stripped]
 * @returns {any}
 */
export function stripExecutableCustomTools(value, basePath = '', stripped = []) {
    const visit = (node, path, seen) => {
        if (node === null || node === undefined || typeof node !== 'object') {
            return node;
        }
        if (seen.has(node)) return undefined;
        seen.add(node);
        try {
            if (Array.isArray(node)) {
                return node.map((item, idx) => visit(item, `${path}[${idx}]`, seen));
            }
            if (!isPlainObject(node)) {
                return node;
            }
            const out = {};
            for (const key of Object.keys(node)) {
                if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
                const childPath = joinPath(path, key);
                if (key === 'customTools') {
                    const raw = node[key];
                    const hasPayload = Array.isArray(raw) ? raw.length > 0 : Boolean(raw);
                    if (hasPayload && Array.isArray(stripped) && !stripped.includes(childPath)) {
                        stripped.push(childPath);
                    }
                    continue;
                }
                const cleaned = visit(node[key], childPath, seen);
                if (cleaned !== undefined) {
                    out[key] = cleaned;
                }
            }
            return out;
        } finally {
            seen.delete(node);
        }
    };

    return visit(value, basePath, new WeakSet());
}
