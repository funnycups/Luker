// SPDX-License-Identifier: AGPL-3.0-or-later

import { createIdempotencyHeaders } from './idempotency.js';

function createStructuredTrashError(message, { status = 0, code = 'trash_request_failed', conflicts = [], payload = null } = {}) {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    error.conflicts = Array.isArray(conflicts) ? conflicts : [];
    error.payload = payload;
    if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'details')) {
        error.details = payload.details;
    }
    return error;
}

function normalizeJsonHeaders(rawHeaders) {
    /** @type {Record<string, string>} */
    const headers = {};
    let hasContentType = false;

    if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
        rawHeaders.forEach((value, name) => {
            if (name.toLowerCase() === 'content-type') {
                hasContentType = true;
            }
            headers[name] = value;
        });
    } else if (rawHeaders && typeof rawHeaders === 'object') {
        for (const [name, value] of Object.entries(rawHeaders)) {
            if (value === undefined) {
                continue;
            }
            if (name.toLowerCase() === 'content-type') {
                hasContentType = true;
            }
            headers[name] = String(value);
        }
    }

    if (!hasContentType) {
        headers['Content-Type'] = 'application/json';
    }
    return headers;
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

async function parseResponseBody(response) {
    if (typeof response?.text === 'function') {
        const rawText = await response.text();
        if (!rawText) {
            return { payload: null, rawText: '', parseError: null };
        }
        try {
            return { payload: JSON.parse(rawText), rawText, parseError: null };
        } catch (parseError) {
            return { payload: null, rawText, parseError };
        }
    }
    if (typeof response?.json === 'function') {
        try {
            return { payload: await response.json(), rawText: '', parseError: null };
        } catch (parseError) {
            return { payload: null, rawText: '', parseError };
        }
    }
    return { payload: null, rawText: '', parseError: null };
}

function resolveErrorCode(status, payload) {
    if (typeof payload?.code === 'string' && payload.code.length > 0) {
        return payload.code;
    }
    if (typeof payload?.error === 'string' && /^[a-z0-9_]+$/.test(payload.error)) {
        return payload.error;
    }
    if (status === 409 && Array.isArray(payload?.conflicts)) {
        return 'restore_collision';
    }
    if (status === 404) {
        return 'trash_not_found';
    }
    if (status === 503) {
        return 'storage_read_only';
    }
    if (status === 400) {
        return 'invalid_trash_request';
    }
    return 'trash_request_failed';
}

function buildTrashResponseError(action, response, payload, rawText) {
    const status = Number(response?.status) || 0;
    const code = resolveErrorCode(status, payload);
    const conflicts = Array.isArray(payload?.conflicts) ? payload.conflicts : [];

    let message;
    if (typeof payload?.message === 'string' && payload.message.length > 0) {
        message = payload.message;
    } else if (typeof payload?.error === 'string' && payload.error.length > 0 && payload.error !== code) {
        message = payload.error;
    } else if (typeof rawText === 'string' && rawText.trim().length > 0) {
        message = rawText.trim();
    } else if (typeof response?.statusText === 'string' && response.statusText.length > 0) {
        message = `Trash ${action} failed: HTTP ${status} ${response.statusText}`;
    } else {
        message = `Trash ${action} failed: HTTP ${status}`;
    }

    return createStructuredTrashError(message, { status, code, conflicts, payload });
}

function assertValidTokenId(tokenId) {
    if (typeof tokenId !== 'string' || tokenId.trim().length === 0) {
        throw createStructuredTrashError('Invalid trash tokenId.', {
            status: 400,
            code: 'invalid_trash_request',
        });
    }
}

async function postTrashEndpoint(endpoint, action, tokenId, {
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    attachIdempotency = false,
    idempotencyKey = undefined,
    fetchImpl = globalThis.fetch,
} = {}) {
    assertValidTokenId(tokenId);
    if (typeof fetchImpl !== 'function') {
        throw new TypeError('Fetch implementation is required for trash client requests.');
    }

    const baseHeaders = normalizeJsonHeaders(typeof getRequestHeaders === 'function' ? getRequestHeaders() : {});
    const headers = attachIdempotency
        ? createIdempotencyHeaders(baseHeaders, idempotencyKey)
        : baseHeaders;

    const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tokenId }),
        cache: 'no-cache',
    });

    const { payload, rawText, parseError } = await parseResponseBody(response);
    if (!response.ok) {
        throw buildTrashResponseError(action, response, payload, rawText);
    }

    const status = Number(response?.status) || 200;
    if (parseError) {
        throw createStructuredTrashError(`Trash ${action} returned invalid JSON: ${parseError.message}`, {
            status,
            code: 'invalid_trash_response',
            payload: null,
        });
    }
    if (!isPlainObject(payload)) {
        throw createStructuredTrashError(`Trash ${action} returned an invalid response payload.`, {
            status,
            code: 'invalid_trash_response',
            payload: null,
        });
    }

    return payload;
}

/**
 * Restores a staged short-term trash entry via `POST /api/trash/restore`,
 * automatically attaching `X-Idempotency-Key` unless supplied by the caller.
 *
 * @param {string} tokenId
 * @param {{ getRequestHeaders?: () => Record<string, string>, idempotencyKey?: string, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<object>}
 */
export async function restoreTrashToken(tokenId, options = {}) {
    return postTrashEndpoint('/api/trash/restore', 'restore', tokenId, {
        ...options,
        attachIdempotency: true,
    });
}

/**
 * Permanently commits (purges) a staged short-term trash entry via `POST /api/trash/commit`.
 *
 * @param {string} tokenId
 * @param {{ getRequestHeaders?: () => Record<string, string>, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<object>}
 */
export async function commitTrashToken(tokenId, options = {}) {
    return postTrashEndpoint('/api/trash/commit', 'commit', tokenId, {
        ...options,
        attachIdempotency: false,
    });
}
