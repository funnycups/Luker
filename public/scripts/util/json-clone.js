import { cloneJsonStructureSharingPrimitives } from './fast-json-patch.js';

/**
 * Clones a value with exact JSON wire normalization so the result matches what
 * the server receives over JSON transport, while sharing immutable primitive
 * values (such as long strings) by pointer reference instead of allocating an
 * intermediate serialized string buffer.
 *
 * Sparse-array slots collapse to `null`, `undefined` object fields, functions,
 * and symbols are dropped, and non-finite numbers become `null`. Values JSON
 * cannot represent (ancestor cycles, bigints) throw `TypeError`. Every
 * persistence endpoint stores JSON, so such values are invalid on the server
 * as well; callers must surface the error instead of rewriting the payload.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneAsJsonWire(value) {
    return cloneJsonStructureSharingPrimitives(value);
}
