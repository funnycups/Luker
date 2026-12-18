// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Header name and client-side key helpers matching server idempotency rules.
 */

export const IDEMPOTENCY_HEADER_NAME = 'X-Idempotency-Key';
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;

function formatUuidV4FromBytes(bytes) {
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    let hex = '';
    for (let i = 0; i < 16; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Generates an RFC 4122 v4 idempotency key safe for both secure contexts and
 * plain HTTP LAN origins where `crypto.randomUUID()` is unavailable.
 *
 * @returns {string}
 */
export function generateIdempotencyKey() {
    const cryptoObj = globalThis.crypto;
    if (typeof cryptoObj?.randomUUID === 'function') {
        return cryptoObj.randomUUID();
    }
    if (typeof cryptoObj?.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        cryptoObj.getRandomValues(bytes);
        return formatUuidV4FromBytes(bytes);
    }
    throw new Error('Secure random generator is unavailable for idempotency key generation.');
}

function assertValidIdempotencyKey(key) {
    if (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
        throw new TypeError('Invalid X-Idempotency-Key: expected 1 to 128 visible ASCII characters.');
    }
    return key;
}

/**
 * Clones `baseHeaders` into a plain header map with `X-Idempotency-Key` set.
 * Reuses an existing valid header key when `key` is omitted, or generates a new key.
 *
 * @param {Record<string, string> | Headers | null | undefined} [baseHeaders]
 * @param {string | null | undefined} [key]
 * @returns {Record<string, string>}
 */
export function createIdempotencyHeaders(baseHeaders = {}, key = undefined) {
    /** @type {Record<string, string>} */
    const headers = {};
    let existingHeaderKey;

    if (typeof Headers !== 'undefined' && baseHeaders instanceof Headers) {
        baseHeaders.forEach((value, name) => {
            if (name.toLowerCase() === 'x-idempotency-key') {
                existingHeaderKey = value;
                return;
            }
            headers[name] = value;
        });
    } else if (baseHeaders && typeof baseHeaders === 'object') {
        for (const [name, value] of Object.entries(baseHeaders)) {
            if (name.toLowerCase() === 'x-idempotency-key') {
                existingHeaderKey = value;
                continue;
            }
            if (value !== undefined) {
                headers[name] = String(value);
            }
        }
    }

    let resolvedKey;
    if (key !== undefined && key !== null) {
        resolvedKey = assertValidIdempotencyKey(key);
    } else if (
        existingHeaderKey !== undefined
        && existingHeaderKey !== null
        && String(existingHeaderKey).trim() !== ''
    ) {
        resolvedKey = assertValidIdempotencyKey(String(existingHeaderKey));
    } else {
        resolvedKey = generateIdempotencyKey();
    }

    headers[IDEMPOTENCY_HEADER_NAME] = resolvedKey;
    return headers;
}
