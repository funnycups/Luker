import { getNativeBinding } from '../native/binding.js';
import { UnreadableResourceError } from '../storage/errors.js';

const UNREADABLE_JSONL_CODES = new Set([
    'LUKER_JSONL_EMPTY',
    'LUKER_JSONL_HEADER_TYPE',
    'LUKER_JSONL_PARSE_ERROR',
]);

/**
 * Returns the native JSONL engine namespace when the compiled native core is
 * attached with `capabilities.json === true`, or `null` otherwise.
 *
 * @returns {Record<string, any> | null}
 */
export function getNativeJsonEngine() {
    const binding = getNativeBinding();
    if (!binding?.capabilities?.json || !binding.json) {
        return null;
    }
    return binding.json;
}

/**
 * Returns true when native JSONL acceleration is available in this runtime.
 *
 * @returns {boolean}
 */
export function isNativeJsonAvailable() {
    return getNativeJsonEngine() !== null;
}

/**
 * Translates structured native JSONL format errors into typed storage
 * `UnreadableResourceError` instances with actionable line locations.
 * Returns `null` for non-format errors so callers rethrow them directly.
 *
 * @param {unknown} error
 * @param {string} filePath
 * @returns {UnreadableResourceError | null}
 */
export function mapNativeJsonlError(error, filePath) {
    const code = /** @type {any} */ (error)?.code;
    if (!UNREADABLE_JSONL_CODES.has(code)) {
        return null;
    }
    if (code === 'LUKER_JSONL_EMPTY') {
        return new UnreadableResourceError('chat', `Unreadable chat document at ${filePath}: empty file`);
    }
    const line = Number(/** @type {any} */ (error)?.line) || 1;
    if (code === 'LUKER_JSONL_HEADER_TYPE') {
        return new UnreadableResourceError('chat', `Unreadable chat header at ${filePath} line ${line}: expected an object`);
    }
    return new UnreadableResourceError('chat', `Unreadable chat data at ${filePath} line ${line}: invalid JSON`);
}

/**
 * Returns true if a native batch search error code represents an unreadable
 * JSONL chat payload (empty, non-object header, or malformed JSON).
 *
 * @param {unknown} code
 * @returns {boolean}
 */
export function isNativeJsonlFormatErrorCode(code) {
    return UNREADABLE_JSONL_CODES.has(String(code || ''));
}

/**
 * Inspects a JSONL chat file on disk in a single native pass.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {string} filePath
 */
export function inspectJsonlFile(filePath) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.inspectJsonlFile(filePath);
}

/**
 * Inspects a JSONL chat buffer or string in a single native pass.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {Buffer | Uint8Array | string} input
 */
export function inspectJsonlBuffer(input) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.inspectJsonlBuffer(input);
}

/**
 * Reads a sequence slice of raw validated JSON message lines from a JSONL file.
 * Supports negative `fromSeq` offsets for tail reads.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {string} filePath
 * @param {number} [fromSeq=0]
 * @param {number} [count]
 * @returns {string[] | null}
 */
export function readJsonlRange(filePath, fromSeq = 0, count = undefined) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return count === undefined
        ? engine.readJsonlRange(filePath, fromSeq)
        : engine.readJsonlRange(filePath, fromSeq, count);
}

/**
 * Reads a sequence slice of raw validated JSON message lines from a buffer.
 * Supports negative `fromSeq` offsets for tail reads.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {Buffer | Uint8Array | string} input
 * @param {number} [fromSeq=0]
 * @param {number} [count]
 * @returns {string[] | null}
 */
export function readJsonlRangeBuffer(input, fromSeq = 0, count = undefined) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return count === undefined
        ? engine.readJsonlRangeBuffer(input, fromSeq)
        : engine.readJsonlRangeBuffer(input, fromSeq, count);
}

/**
 * Reads selected message indices from a JSONL file as `{ seq, json }` pairs.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {string} filePath
 * @param {number[]} seqs
 * @returns {Array<{ seq: number, json: string }> | null}
 */
export function readJsonlBySeq(filePath, seqs) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.readJsonlBySeq(filePath, seqs);
}

/**
 * Reads selected message indices from a JSONL buffer as `{ seq, json }` pairs.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {Buffer | Uint8Array | string} input
 * @param {number[]} seqs
 * @returns {Array<{ seq: number, json: string }> | null}
 */
export function readJsonlBySeqBuffer(input, seqs) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.readJsonlBySeqBuffer(input, seqs);
}

/**
 * Scans a JSONL buffer natively for matching generation identifiers.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {Buffer | Uint8Array | string} input
 * @param {string[]} genIds
 * @param {string[]} lukerGenIds
 * @returns {{ matchedGenIds: string[], matchedLukerGenIds: string[] } | null}
 */
export function findGenIdsBuffer(input, genIds, lukerGenIds) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.findGenIdsBuffer(input, genIds, lukerGenIds);
}

/**
 * Searches a single JSONL chat file natively.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {string} filePath
 * @param {string} query
 * @param {{ includeSwipes?: boolean, includeName?: boolean, matchAllFragments?: boolean, fragments?: string[] }} [options]
 */
export function searchJsonlFile(filePath, query, options = undefined) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.searchJsonlFile(filePath, query, options);
}

/**
 * Searches a JSONL chat buffer natively.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {Buffer | Uint8Array | string} input
 * @param {string} query
 * @param {{ includeSwipes?: boolean, includeName?: boolean, matchAllFragments?: boolean, fragments?: string[] }} [options]
 */
export function searchJsonlBuffer(input, query, options = undefined) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.searchJsonlBuffer(input, query, options);
}

/**
 * Searches multiple JSONL chat files asynchronously on the native worker pool.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {string[]} filePaths
 * @param {string} query
 * @param {{ includeSwipes?: boolean, includeName?: boolean, matchAllFragments?: boolean, fragments?: string[] }} [options]
 */
export function searchJsonlFilesAsync(filePaths, query, options = undefined) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.searchJsonlFilesAsync(filePaths, query, options);
}

/**
 * Validates and splits a JSONL buffer or string into normalized JSON lines.
 * Returns `null` when native JSONL support is not loaded.
 *
 * @param {Buffer | Uint8Array | string} input
 * @param {{ skipWhitespaceLines?: boolean, requireHeaderObject?: boolean }} [options]
 * @returns {string[] | null}
 */
export function parseJsonlLines(input, options = undefined) {
    const engine = getNativeJsonEngine();
    if (!engine) return null;
    return engine.parseJsonlLines(input, options);
}
