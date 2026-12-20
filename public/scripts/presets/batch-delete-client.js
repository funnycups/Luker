// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified frontend HTTP client for atomic preset batch deletion.
 * Flushes pending settings saves, attaches idempotency headers, reconciles
 * server settings deltas, and invalidates preset read caches without importing
 * `public/script.js`.
 */

import { createIdempotencyHeaders } from '../lib/idempotency.js';
import { markPresetDeleted } from '../util/preset-hydration.js';

function isReadOnlyPayload(payload) {
    return payload?.error === 'storage_read_only' || payload?.code === 'storage_read_only';
}

function buildFailedOutcome(status, isReadOnly, result) {
    return {
        ok: false,
        status,
        isReadOnly: Boolean(isReadOnly),
        deleted: [],
        failed: [],
        undoToken: null,
        expiresAt: null,
        result,
    };
}

/**
 * Deletes one or more presets atomically via `POST /api/presets/delete-batch`.
 *
 * @param {object} params
 * @param {string} params.apiId
 * @param {string[]} params.names
 * @param {boolean} [params.undoable=true]
 * @param {() => Record<string, string>|Headers|undefined} [params.getHeaders]
 * @param {() => Promise<unknown>} [params.flushPendingSettingsSave]
 * @param {(operations: object[]) => void} [params.reconcileServerSettingsDelta]
 * @param {(prefix: string) => void} [params.invalidateResourceReadsByPrefix]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {string} [params.idempotencyKey]
 * @returns {Promise<{
 *   ok: boolean,
 *   status: number,
 *   isReadOnly: boolean,
 *   deleted: string[],
 *   failed: Array<{ name?: string, reason?: string, error?: string }>,
 *   undoToken: string|null,
 *   expiresAt: number|null,
 *   result: any,
 * }>}
 */
export async function deletePresetsBatch({
    apiId,
    names,
    undoable = true,
    getHeaders,
    flushPendingSettingsSave,
    reconcileServerSettingsDelta,
    invalidateResourceReadsByPrefix,
    fetchImpl = globalThis.fetch,
    idempotencyKey,
}) {
    if (typeof flushPendingSettingsSave === 'function') {
        await flushPendingSettingsSave();
    }

    const baseHeaders = typeof getHeaders === 'function' ? getHeaders() : undefined;
    const headers = createIdempotencyHeaders(baseHeaders, idempotencyKey);

    const response = await fetchImpl('/api/presets/delete-batch', {
        method: 'POST',
        headers,
        body: JSON.stringify({ apiId, names, undoable }),
    });

    if (!response.ok) {
        const errPayload = await response.json().catch(() => null);
        const isReadOnly = response.status === 503 || isReadOnlyPayload(errPayload);
        return buildFailedOutcome(response.status, isReadOnly, errPayload);
    }

    const result = await response.json().catch(() => null);
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.ok === false) {
        return buildFailedOutcome(response.status, isReadOnlyPayload(result), result);
    }

    if (typeof reconcileServerSettingsDelta === 'function') {
        const operations = Array.isArray(result.settingsDelta?.operations)
            ? result.settingsDelta.operations
            : [];
        reconcileServerSettingsDelta(operations);
    }
    if (typeof invalidateResourceReadsByPrefix === 'function') {
        invalidateResourceReadsByPrefix('/api/presets/');
    }

    const deleted = Array.isArray(result.deleted) ? result.deleted : [];
    for (const deletedName of deleted) {
        markPresetDeleted(apiId, deletedName);
    }

    return {
        ok: true,
        status: response.status,
        isReadOnly: false,
        deleted,
        failed: Array.isArray(result.failed) ? result.failed : [],
        undoToken: typeof result.undoToken === 'string' && result.undoToken ? result.undoToken : null,
        expiresAt: result.expiresAt ?? null,
        result,
    };
}
