// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Streaming canonical JSON-wire fingerprint shared by frontend patch producers,
 * patch workers, server-side JSON Patch verification, and in-flight mutation
 * guards.
 *
 * Key properties:
 * - Pure synchronous JS (works in browser main thread, Web Workers, non-HTTPS
 *   LAN origins without `crypto.subtle`, and Node.js).
 * - Zero large intermediate string allocations: feeds string code units
 *   directly into four independent 32-bit mixing lanes (128-bit digest).
 * - Order-independent for object keys (RFC 6902 §7.7): `{ a: 1, b: 2 }` and
 *   `{ b: 2, a: 1 }` produce the same digest.
 * - Matches JSON wire normalization (`undefined`/function/symbol object fields
 *   omitted, sparse/non-JSON array slots treated as `null`, non-finite numbers
 *   treated as `null`, `-0` normalized to `0`, `.toJSON()` honored, cycles and
 *   BigInts throw `TypeError`).
 */

export const JSON_FINGERPRINT_PREFIX = 'jfp1:';
export const JSON_FINGERPRINT_UNDEFINED = 'jfp1:undefined';
// Exact length of `'jfp1:'` (5) + 32 lowercase hex chars (128-bit digest).
// Used as the wire break-even between an inline scalar `value` test and a
// digest `hash` test so short scalars are never inflated.
export const JSON_FINGERPRINT_LENGTH = JSON_FINGERPRINT_PREFIX.length + 32;

const FINGERPRINT_DIGEST_RE = /^jfp1:[0-9a-f]{32}$/;

const TAG_NULL = 0x01;
const TAG_BOOL = 0x02;
const TAG_NUMBER = 0x03;
const TAG_STRING = 0x04;
const TAG_ARRAY_START = 0x05;
const TAG_ARRAY_END = 0x06;
const TAG_OBJECT_START = 0x07;
const TAG_OBJECT_KEY = 0x08;
const TAG_OBJECT_END = 0x09;

function resolveJsonInput(value) {
    if (value !== null && typeof value === 'object' && typeof value.toJSON === 'function') {
        return value.toJSON();
    }
    return value;
}

function isOmittedInJson(value) {
    return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/**
 * Returns true when `value` is a syntactically valid 128-bit JSON value digest
 * produced by {@link fingerprintJsonValue}. Rejects `jfp1:undefined` so a
 * missing server key can never match a `hash` test operation.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isJsonFingerprint(value) {
    return typeof value === 'string' && FINGERPRINT_DIGEST_RE.test(value);
}

/**
 * Computes a deterministic 128-bit canonical JSON-wire fingerprint for `value`.
 * Returns {@link JSON_FINGERPRINT_UNDEFINED} when the top-level value is
 * `undefined`, a function, or a symbol (matching `JSON.stringify(value) === undefined`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function fingerprintJsonValue(value) {
    const root = resolveJsonInput(value);
    if (isOmittedInJson(root)) {
        return JSON_FINGERPRINT_UNDEFINED;
    }

    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    let h3 = 0x9e3779b9;
    let h4 = 0x85ebca6b;

    const mix = (code) => {
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ ((code + 0x9e3779b9) | 0), 1597334677);
        h3 = Math.imul(h3 ^ ((code + 0x85ebca6b) | 0), 2246822519);
        h4 = Math.imul(h4 ^ ((code + 0xc2b2ae35) | 0), 3266489917);
    };

    const mixString = (str) => {
        const len = str.length;
        mix(len);
        let a = h1;
        let b = h2;
        let c = h3;
        let d = h4;
        let i = 0;
        for (; i + 1 < len; i += 2) {
            const word = str.charCodeAt(i) | (str.charCodeAt(i + 1) << 16);
            a = Math.imul(a ^ word, 2654435761);
            b = Math.imul(b ^ ((word + 0x9e3779b9) | 0), 1597334677);
            c = Math.imul(c ^ ((word + 0x85ebca6b) | 0), 2246822519);
            d = Math.imul(d ^ ((word + 0xc2b2ae35) | 0), 3266489917);
        }
        if (i < len) {
            const tail = str.charCodeAt(i);
            a = Math.imul(a ^ tail, 2654435761);
            b = Math.imul(b ^ ((tail + 0x9e3779b9) | 0), 1597334677);
            c = Math.imul(c ^ ((tail + 0x85ebca6b) | 0), 2246822519);
            d = Math.imul(d ^ ((tail + 0xc2b2ae35) | 0), 3266489917);
        }
        h1 = a;
        h2 = b;
        h3 = c;
        h4 = d;
    };

    const ancestors = new Set();

    const walk = (raw) => {
        const current = resolveJsonInput(raw);

        if (current === null) {
            mix(TAG_NULL);
            return;
        }

        const type = typeof current;
        if (type === 'boolean') {
            mix(TAG_BOOL);
            mix(current ? 1 : 0);
            return;
        }

        if (type === 'number') {
            if (!Number.isFinite(current)) {
                mix(TAG_NULL);
                return;
            }
            mix(TAG_NUMBER);
            mixString(String(Object.is(current, -0) ? 0 : current));
            return;
        }

        if (type === 'string') {
            mix(TAG_STRING);
            mixString(current);
            return;
        }

        if (type === 'bigint') {
            throw new TypeError('Do not know how to serialize a BigInt');
        }

        if (type !== 'object') {
            mix(TAG_NULL);
            return;
        }

        if (ancestors.has(current)) {
            throw new TypeError('Converting circular structure to JSON');
        }
        ancestors.add(current);
        try {
            if (Array.isArray(current)) {
                mix(TAG_ARRAY_START);
                mix(current.length);
                for (let i = 0; i < current.length; i++) {
                    if (!(i in current)) {
                        mix(TAG_NULL);
                        continue;
                    }
                    const item = resolveJsonInput(current[i]);
                    if (isOmittedInJson(item)) {
                        mix(TAG_NULL);
                    } else {
                        walk(item);
                    }
                }
                mix(TAG_ARRAY_END);
                return;
            }

            const keys = Object.keys(current).sort();
            /** @type {Array<[string, unknown]>} */
            const entries = [];
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                const resolved = resolveJsonInput(current[key]);
                if (!isOmittedInJson(resolved)) {
                    entries.push([key, resolved]);
                }
            }

            mix(TAG_OBJECT_START);
            mix(entries.length);
            for (let i = 0; i < entries.length; i++) {
                mix(TAG_OBJECT_KEY);
                mixString(entries[i][0]);
                walk(entries[i][1]);
            }
            mix(TAG_OBJECT_END);
        } finally {
            ancestors.delete(current);
        }
    };

    walk(root);

    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h3 ^ (h3 >>> 13), 3266489909);
    h3 = Math.imul(h3 ^ (h3 >>> 16), 2246822507) ^ Math.imul(h4 ^ (h4 >>> 13), 3266489909);
    h4 = Math.imul(h4 ^ (h4 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);

    return JSON_FINGERPRINT_PREFIX
        + (h1 >>> 0).toString(16).padStart(8, '0')
        + (h2 >>> 0).toString(16).padStart(8, '0')
        + (h3 >>> 0).toString(16).padStart(8, '0')
        + (h4 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Builds a JSON Patch `test` operation for `path`.
 *
 * Primitives and strings no longer than {@link JSON_FINGERPRINT_LENGTH} keep
 * the standard inline `value` form so small scalar patches are not inflated.
 * Longer strings and objects/arrays emit a canonical `hash` digest so large
 * previous values are never duplicated into patch payloads.
 *
 * @param {string} path
 * @param {unknown} value
 * @returns {{ op: 'test', path: string, value?: unknown, hash?: string }}
 */
export function createPatchTestOperation(path, value) {
    if ((typeof value === 'string' && value.length > JSON_FINGERPRINT_LENGTH)
        || (value !== null && typeof value === 'object')) {
        return { op: 'test', path, hash: fingerprintJsonValue(value) };
    }
    return { op: 'test', path, value };
}
