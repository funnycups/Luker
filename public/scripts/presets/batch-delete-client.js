// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified frontend HTTP client for atomic preset batch deletion.
 * Flushes pending settings saves, attaches idempotency headers, reconciles
 * server settings deltas, and invalidates preset read caches without importing
 * `public/script.js`.
 */

import { createIdempotencyHeaders } from '../lib/idempotency.js';
import {
    invalidatePresetListResourceReads as defaultInvalidatePresetListResourceReads,
    invalidatePresetResourceReads as defaultInvalidatePresetResourceReads,
} from '../lib/preset-resource-invalidation.js';
import { markPresetDeleted } from '../util/preset-hydration.js';

function isReadOnlyPayload(payload) {
    return payload?.error === 'storage_read_only' || payload?.code === 'storage_read_only';
}

function escapeHtmlBasic(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function defaultConfirmPermanentDeletePresets(invalidNames) {
    if (typeof document === 'undefined') {
        return false;
    }
    const [{ Popup }, { t }] = await Promise.all([
        import('../popup.js'),
        import('../i18n.js'),
    ]);
    if (typeof Popup?.show?.confirm !== 'function') {
        return false;
    }
    const listItems = (Array.isArray(invalidNames) ? invalidNames : [])
        .map((name) => `<li><code>${escapeHtmlBasic(name)}</code></li>`)
        .join('');
    const body = [
        `<p>${t`The following presets contain unreadable data and cannot be moved to trash. Permanently delete them? This cannot be undone.`}</p>`,
        listItems ? `<ul>${listItems}</ul>` : '',
    ].join('');
    return Boolean(await Popup.show.confirm(t`Permanently delete unreadable files?`, body));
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
 * @param {(apiId: string, names: string[]) => void} [params.invalidatePresetResourceReads]
 * @param {(apiId: string) => void} [params.invalidatePresetListResourceReads]
 * @param {(options: { target: { apiId: string, name: string } }) => Promise<unknown>|unknown} [params.invalidatePresetStateCache]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {string} [params.idempotencyKey]
 * @param {(invalidNames: string[]) => Promise<boolean>|boolean} [params.confirmPermanentDelete]
 * @returns {Promise<{
 *   ok: boolean,
 *   status: number,
 *   isReadOnly: boolean,
 *   deleted: string[],
 *   failed: Array<{ name?: string, code?: string, reason?: string, error?: string }>,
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
    invalidatePresetResourceReads = defaultInvalidatePresetResourceReads,
    invalidatePresetListResourceReads = defaultInvalidatePresetListResourceReads,
    invalidatePresetStateCache,
    fetchImpl = globalThis.fetch,
    idempotencyKey,
    confirmPermanentDelete,
}) {
    if (typeof flushPendingSettingsSave === 'function') {
        await flushPendingSettingsSave();
    }

    const baseHeaders = typeof getHeaders === 'function' ? getHeaders() : undefined;
    const confirmFn = typeof confirmPermanentDelete === 'function'
        ? confirmPermanentDelete
        : defaultConfirmPermanentDeletePresets;

    const sendDeleteRequest = (targetNames, targetUndoable, explicitKey) => fetchImpl('/api/presets/delete-batch', {
        method: 'POST',
        headers: createIdempotencyHeaders(baseHeaders, explicitKey),
        body: JSON.stringify({ apiId, names: targetNames, undoable: targetUndoable }),
    });

    const applyBatchSuccessSideEffects = async (payload, requestedNames) => {
        if (typeof reconcileServerSettingsDelta === 'function') {
            const operations = Array.isArray(payload.settingsDelta?.operations)
                ? payload.settingsDelta.operations
                : [];
            reconcileServerSettingsDelta(operations);
        }
        const batchDeleted = Array.isArray(payload.deleted) ? payload.deleted : [];
        const namesToInvalidate = batchDeleted.length > 0
            ? batchDeleted
            : (Array.isArray(requestedNames) ? requestedNames : []);
        if (typeof invalidatePresetResourceReads === 'function') {
            invalidatePresetResourceReads(apiId, namesToInvalidate);
        }
        if (typeof invalidatePresetListResourceReads === 'function') {
            invalidatePresetListResourceReads(apiId);
        }
        for (const deletedName of batchDeleted) {
            markPresetDeleted(apiId, deletedName);
            if (typeof invalidatePresetStateCache === 'function') {
                await invalidatePresetStateCache({ target: { apiId, name: deletedName } });
            }
        }
        return batchDeleted;
    };

    let response = await sendDeleteRequest(names, undoable, idempotencyKey);
    let retriedWholeRequestAsPermanent = false;

    if (!response.ok) {
        let errPayload = await response.json().catch(() => null);
        if (undoable !== false && response.status === 422 && errPayload?.code === 'invalid_resource') {
            const confirmed = await confirmFn(Array.isArray(names) ? names : []);
            if (confirmed) {
                retriedWholeRequestAsPermanent = true;
                response = await sendDeleteRequest(names, false, undefined);
                if (!response.ok) {
                    errPayload = await response.json().catch(() => null);
                }
            }
        }
        if (!response.ok) {
            const isReadOnly = response.status === 503 || isReadOnlyPayload(errPayload);
            return buildFailedOutcome(response.status, isReadOnly, errPayload);
        }
    }

    const result = await response.json().catch(() => null);
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.ok === false) {
        return buildFailedOutcome(response.status, isReadOnlyPayload(result), result);
    }

    let deleted = await applyBatchSuccessSideEffects(result, names);
    let failed = Array.isArray(result.failed) ? result.failed : [];
    const undoToken = !retriedWholeRequestAsPermanent && typeof result.undoToken === 'string' && result.undoToken
        ? result.undoToken
        : null;
    const expiresAt = undoToken ? (result.expiresAt ?? null) : null;

    if (undoable !== false && !retriedWholeRequestAsPermanent && failed.length > 0) {
        const invalidNames = failed
            .filter((item) => item?.code === 'invalid_resource' && item?.name)
            .map((item) => item.name);
        if (invalidNames.length > 0) {
            const confirmed = await confirmFn(invalidNames);
            if (confirmed) {
                const retryResponse = await sendDeleteRequest(invalidNames, false, undefined);
                if (retryResponse.ok) {
                    const retryResult = await retryResponse.json().catch(() => null);
                    if (retryResult && typeof retryResult === 'object' && !Array.isArray(retryResult) && retryResult.ok !== false) {
                        const retryDeleted = await applyBatchSuccessSideEffects(retryResult, invalidNames);
                        const retryDeletedSet = new Set(retryDeleted);
                        deleted = [...new Set([...deleted, ...retryDeleted])];
                        const remainingInitialFailed = failed.filter(
                            (item) => !(item?.code === 'invalid_resource' && retryDeletedSet.has(item.name)),
                        );
                        const retryFailed = Array.isArray(retryResult.failed) ? retryResult.failed : [];
                        const retryFailedSeen = new Set(remainingInitialFailed.map((item) => `${item?.name}:${item?.code}`));
                        failed = [...remainingInitialFailed];
                        for (const item of retryFailed) {
                            const key = `${item?.name}:${item?.code}`;
                            if (!retryFailedSeen.has(key)) {
                                retryFailedSeen.add(key);
                                failed.push(item);
                            }
                        }
                    }
                }
            }
        }
    }

    return {
        ok: true,
        status: response.status,
        isReadOnly: false,
        deleted,
        failed,
        undoToken,
        expiresAt,
        result,
    };
}
