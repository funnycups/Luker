import { constants, isUtf8 } from 'node:buffer';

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
 * Returns true if the JS parser has the final say about a chat that the native parser refused.
 * simdjson also refuses documents that JSON.parse accepts and JSON.stringify writes, such as
 * unpaired surrogates, integers beyond 64 bits and nesting deeper than 1024 levels.
 * Files that are not valid UTF-8 stay refused. Reading them replaces the damaged bytes, and the
 * next save would make that permanent.
 *
 * @param {unknown} code Native error code
 * @param {() => Buffer | undefined} readBytes Reads the file, called only for parse errors
 * @returns {boolean}
 */
export function canRetryJsonlInJs(code, readBytes) {
    if (code !== 'LUKER_JSONL_PARSE_ERROR') {
        return false;
    }
    const bytes = readBytes();
    return bytes !== undefined && bytes.length <= constants.MAX_STRING_LENGTH && isUtf8(bytes);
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
