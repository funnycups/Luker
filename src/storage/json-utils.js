/**
 * Returns true when `value` is a non-null, non-array plain object record.
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns a JSON-cloned copy of `value`, preserving `undefined`.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneJsonRecord(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * Escapes a single RFC 6901 JSON Pointer reference token (`~` then `/`).
 * @param {string | number} segment
 * @returns {string}
 */
export function encodeJsonPointerSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}
