// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified frontend HTTP write client for character mutations.
 * Attaches idempotency headers and normalizes error responses without importing
 * `public/script.js`.
 */

import { createIdempotencyHeaders } from '../lib/idempotency.js';
import { invalidateCharacterResource } from './resource-read.js';

export class CharacterWriteError extends Error {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {number} [options.status=0]
     * @param {string|null} [options.code=null]
     * @param {any} [options.field=null]
     * @param {any} [options.payload=null]
     * @param {boolean} [options.isReadOnly=false]
     * @param {boolean} [options.isConflict=false]
     */
    constructor(message, {
        status = 0,
        code = null,
        field = null,
        payload = null,
        isReadOnly = false,
        isConflict = false,
    } = {}) {
        super(message);
        this.name = 'CharacterWriteError';
        this.status = status;
        this.code = code;
        this.field = field;
        this.payload = payload;
        this.isReadOnly = Boolean(isReadOnly);
        this.isConflict = Boolean(isConflict);
    }
}

function resolveHeaders(getHeaders, { omitContentType = false, idempotencyKey } = {}) {
    const baseHeaders = typeof getHeaders === 'function'
        ? (omitContentType ? getHeaders({ omitContentType: true }) : getHeaders())
        : undefined;
    return createIdempotencyHeaders(baseHeaders, idempotencyKey);
}

function appendCropQuery(url, crop) {
    if (crop != undefined) {
        return `${url}?crop=${encodeURIComponent(JSON.stringify(crop))}`;
    }
    return url;
}

function parseJsonObject(rawText) {
    if (!rawText) {
        return null;
    }
    try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        return null;
    }
    return null;
}

async function buildCharacterWriteError(response, fallbackMessage) {
    const status = Number(response?.status) || 0;
    const contentType = String(response?.headers?.get?.('content-type') ?? '').toLowerCase();
    const rawText = await response.text().catch(() => '');
    const trimmed = rawText.trim();
    const shouldParseJson = contentType.includes('application/json') || trimmed.startsWith('{');
    const payload = shouldParseJson ? parseJsonObject(trimmed) : null;

    const isReadOnly = status === 503
        || payload?.error === 'storage_read_only'
        || payload?.code === 'storage_read_only';
    const isConflict = status === 409;

    let code = null;
    if (typeof payload?.code === 'string' && payload.code) {
        code = payload.code;
    } else if (typeof payload?.error === 'string' && payload.error) {
        code = payload.error;
    } else if (isReadOnly) {
        code = 'storage_read_only';
    }

    let field = null;
    if (status === 400 && payload?.error !== undefined && payload?.error !== null && payload.error !== 'storage_read_only') {
        field = payload.error;
    } else if (typeof payload?.field === 'string' && payload.field) {
        field = payload.field;
    }

    let message = fallbackMessage;
    if (typeof payload?.message === 'string' && payload.message.trim()) {
        message = payload.message;
    } else if (typeof payload?.error === 'string' && payload.error.trim()) {
        message = payload.error;
    } else if (typeof payload?.code === 'string' && payload.code.trim()) {
        message = payload.code;
    } else if (trimmed) {
        message = trimmed;
    } else if (response?.statusText) {
        message = response.statusText;
    } else if (status) {
        message = `HTTP ${status}`;
    }

    return new CharacterWriteError(message, {
        status,
        code,
        field,
        payload,
        isReadOnly,
        isConflict,
    });
}

/**
 * Merges top-level and/or nested `data` attributes onto a character card.
 *
 * @param {object} params
 * @param {string} params.avatar
 * @param {object} [params.data]
 * @param {object} [params.attributes]
 * @param {string} [params.expectedVersion]
 * @param {string[]} [params.replacePaths]
 * @param {Function} [params.getHeaders]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {string} [params.idempotencyKey]
 * @returns {Promise<{ response: Response, data: any, version: string|null }>}
 */
export async function mergeCharacterAttributes({
    avatar,
    data,
    attributes,
    expectedVersion,
    replacePaths,
    getHeaders,
    fetchImpl = globalThis.fetch,
    idempotencyKey,
}) {
    const body = {
        ...(attributes || {}),
        avatar,
        ...(data !== undefined ? { data } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(replacePaths !== undefined ? { replacePaths } : {}),
    };

    const response = await fetchImpl('/api/characters/merge-attributes', {
        method: 'POST',
        headers: resolveHeaders(getHeaders, { omitContentType: false, idempotencyKey }),
        body: JSON.stringify(body),
        cache: 'no-cache',
    });

    if (!response.ok) {
        throw await buildCharacterWriteError(response, 'Failed to merge character attributes.');
    }

    const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
    let parsedData = null;
    if (contentType.includes('application/json')) {
        const rawText = await response.text();
        try {
            parsedData = JSON.parse(rawText);
        } catch {
            throw new CharacterWriteError('Invalid merge character attributes response.', {
                status: Number(response.status) || 0,
                payload: rawText || null,
            });
        }
    }
    const version = response.headers?.get?.('X-Character-Version') ?? null;
    await invalidateCharacterResource(avatar);

    return { response, data: parsedData, version };
}

/**
 * Creates a character from a JSON payload or FormData upload.
 *
 * @param {object} params
 * @param {object|FormData} params.body
 * @param {boolean} [params.isFormData=false]
 * @param {object} [params.crop]
 * @param {Function} [params.getHeaders]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {string} [params.idempotencyKey]
 * @returns {Promise<{ avatarKey: string, response: Response }>}
 */
export async function createCharacterRequest({
    body,
    isFormData = false,
    crop = undefined,
    getHeaders,
    fetchImpl = globalThis.fetch,
    idempotencyKey,
}) {
    const response = await fetchImpl(appendCropQuery('/api/characters/create', crop), {
        method: 'POST',
        headers: resolveHeaders(getHeaders, { omitContentType: Boolean(isFormData), idempotencyKey }),
        body: isFormData ? body : JSON.stringify(body),
        cache: 'no-cache',
    });

    if (!response.ok) {
        throw await buildCharacterWriteError(response, 'Failed to create character.');
    }

    const avatarKey = await response.text();
    return { avatarKey, response };
}

/**
 * Duplicates a character card. Treats HTTP 200 `{ error: true }` responses as failures.
 *
 * @param {object} params
 * @param {string} params.avatarUrl
 * @param {Function} [params.getHeaders]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {string} [params.idempotencyKey]
 * @returns {Promise<{ path: string, data: any, response: Response }>}
 */
export async function duplicateCharacterRequest({
    avatarUrl,
    getHeaders,
    fetchImpl = globalThis.fetch,
    idempotencyKey,
}) {
    const response = await fetchImpl('/api/characters/duplicate', {
        method: 'POST',
        headers: resolveHeaders(getHeaders, { omitContentType: false, idempotencyKey }),
        body: JSON.stringify({ avatar_url: avatarUrl }),
    });

    if (!response.ok) {
        throw await buildCharacterWriteError(response, 'Failed to duplicate character.');
    }

    const rawText = await response.text();
    const data = parseJsonObject(rawText.trim());
    if (!data) {
        throw new CharacterWriteError('Invalid duplicate character response.', {
            status: Number(response.status) || 0,
            payload: rawText || null,
        });
    }

    if (data.error) {
        const isReadOnly = data.error === 'storage_read_only' || data.code === 'storage_read_only';
        const message = typeof data.message === 'string' && data.message.trim()
            ? data.message
            : (typeof data.error === 'string' && data.error.trim() ? data.error : 'Failed to duplicate character.');
        const code = typeof data.code === 'string' && data.code
            ? data.code
            : (typeof data.error === 'string' && data.error ? data.error : 'duplicate_failed');
        throw new CharacterWriteError(message, {
            status: Number(response.status) || 0,
            code,
            field: null,
            payload: data,
            isReadOnly,
            isConflict: false,
        });
    }

    return { path: data.path, data, response };
}

/**
 * Applies JSON Patch operations to a character card.
 *
 * @param {object} params
 * @param {string} params.avatarUrl
 * @param {Array<object>} params.operations
 * @param {Function} [params.getHeaders]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {string} [params.idempotencyKey]
 * @returns {Promise<{ response: Response }>}
 */
export async function patchCharacterRequest({
    avatarUrl,
    operations,
    getHeaders,
    fetchImpl = globalThis.fetch,
    idempotencyKey,
}) {
    const response = await fetchImpl('/api/characters/patch', {
        method: 'POST',
        headers: resolveHeaders(getHeaders, { omitContentType: false, idempotencyKey }),
        body: JSON.stringify({
            avatar_url: avatarUrl,
            operations,
        }),
        cache: 'no-cache',
    });

    if (!response.ok) {
        throw await buildCharacterWriteError(response, 'Failed to patch character.');
    }

    await invalidateCharacterResource(avatarUrl);
    return { response };
}

/**
 * Submits a full character card edit FormData payload.
 *
 * @param {object} params
 * @param {FormData} params.formData
 * @param {object} [params.crop]
 * @param {Function} [params.getHeaders]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {string} [params.idempotencyKey]
 * @returns {Promise<{ response: Response }>}
 */
export async function editCharacterRequest({
    formData,
    crop = undefined,
    getHeaders,
    fetchImpl = globalThis.fetch,
    idempotencyKey,
}) {
    const response = await fetchImpl(appendCropQuery('/api/characters/edit', crop), {
        method: 'POST',
        headers: resolveHeaders(getHeaders, { omitContentType: true, idempotencyKey }),
        body: formData,
        cache: 'no-cache',
    });

    if (!response.ok) {
        throw await buildCharacterWriteError(response, 'Failed to edit character.');
    }

    const avatarUrl = typeof formData?.get === 'function' ? String(formData.get('avatar_url') || '') : '';
    await invalidateCharacterResource(avatarUrl);
    return { response };
}

/**
 * Uploads a replacement avatar image for an existing character card.
 *
 * @param {object} params
 * @param {FormData} params.formData
 * @param {Function} [params.getHeaders]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {string} [params.idempotencyKey]
 * @returns {Promise<{ response: Response }>}
 */
export async function editCharacterAvatarRequest({
    formData,
    getHeaders,
    fetchImpl = globalThis.fetch,
    idempotencyKey,
}) {
    const response = await fetchImpl('/api/characters/edit-avatar', {
        method: 'POST',
        headers: resolveHeaders(getHeaders, { omitContentType: true, idempotencyKey }),
        body: formData,
    });

    if (!response.ok) {
        throw await buildCharacterWriteError(response, 'Failed to edit character avatar.');
    }

    const avatarUrl = typeof formData?.get === 'function' ? String(formData.get('avatar_url') || '') : '';
    await invalidateCharacterResource(avatarUrl);
    return { response };
}
