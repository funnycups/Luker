// SPDX-License-Identifier: AGPL-3.0-or-later

import { invalidateResourceReadsByPrefix, invalidateResourceReadsWhere } from '../resource-read.js';
import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from '../util/concurrent-map.js';
import { cloneAsJsonWire } from '../util/json-clone.js';
import { createIdempotencyHeaders } from './idempotency.js';

/**
 * Pure persistence and cache-rollback coordinator for World Info books,
 * extracted from `public/scripts/world-info.js`.
 *
 * Manages:
 *   - Optimistic `worldInfoCache` writes with rollback baselines on failed save
 *   - Persisted-baseline `worldInfoSnapshotCache` isolation from unpersisted writes
 *   - Request deduplication and generation invalidation (`loadWorldInfoBatch`)
 *   - Serialized save chain + debounced save coalescing
 *   - Delete-epoch fencing so pre-delete in-flight or queued saves never
 *     re-seed snapshot caches or recreate deleted books
 */

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
        return true;
    }
    return Object.getPrototypeOf(prototype) === null
        && Object.prototype.toString.call(value) === '[object Object]';
}

function decodeBase64JsonHeader(rawHeader) {
    if (typeof rawHeader !== 'string' || !rawHeader.trim()) {
        return null;
    }
    try {
        let jsonText;
        if (typeof globalThis.atob === 'function' && typeof TextDecoder === 'function') {
            const binary = globalThis.atob(rawHeader.trim());
            const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
            jsonText = new TextDecoder('utf-8').decode(bytes);
        } else if (typeof globalThis.Buffer === 'function') {
            jsonText = globalThis.Buffer.from(rawHeader.trim(), 'base64').toString('utf8');
        } else {
            return null;
        }
        return JSON.parse(jsonText);
    } catch {
        return null;
    }
}

function normalizeWorldInfoSaveOptions(options = null) {
    return {
        refreshEditor: options?.refreshEditor === true,
        onSaved: options?.onSaved,
    };
}

const WORLD_INFO_GET_PATH = '/api/worldinfo/get';
const WORLD_INFO_LIST_PATH = '/api/worldinfo/list';

/**
 * Invalidates in-flight resource reads for specific World Info documents only.
 * Saving or deleting one book must not abort concurrent reads of other books.
 *
 * @param {string | string[]} names
 */
export function invalidateWorldInfoResourceReads(names = []) {
    const targets = new Set(
        (Array.isArray(names) ? names : [names])
            .map((name) => String(name || '').trim())
            .filter(Boolean),
    );
    if (targets.size === 0) {
        return;
    }
    invalidateResourceReadsWhere((url) => {
        if (!url.startsWith(`${WORLD_INFO_GET_PATH}?`)) {
            return false;
        }
        const query = new URLSearchParams(url.slice(WORLD_INFO_GET_PATH.length + 1));
        return targets.has(String(query.get('name') || '').trim());
    });
}

export function invalidateWorldInfoListResourceReads() {
    invalidateResourceReadsByPrefix(`${WORLD_INFO_LIST_PATH}?`);
}

// downstream-limit(storage): MySQL/Postgres VARCHAR(128) primary key width enforced by assertSafeRepoName in src/storage/name-validation.js
const MAX_WORLD_BOOK_NAME_BYTES = 128;
const ILLEGAL_FILENAME_CHARS = /[/?<>\\:*|"]/g;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const FORBIDDEN_BOOK_SUFFIXES = ['.json', '.jsonl'];

function utf8CodePointByteLength(codePoint) {
    if (codePoint <= 0x7f) return 1;
    if (codePoint <= 0x7ff) return 2;
    if (codePoint <= 0xffff) return 3;
    return 4;
}

function stripControlChars(value) {
    let out = '';
    for (const ch of value) {
        const code = ch.codePointAt(0);
        if (code <= 0x1f || (code >= 0x80 && code <= 0x9f)) {
            continue;
        }
        out += ch;
    }
    return out;
}

function stripForbiddenBookSuffixes(value) {
    let name = value;
    let changed = true;
    while (changed && name) {
        changed = false;
        const lower = name.toLowerCase();
        for (const suffix of FORBIDDEN_BOOK_SUFFIXES) {
            if (lower.endsWith(suffix)) {
                name = name.slice(0, -suffix.length).trim();
                changed = true;
                break;
            }
        }
    }
    return name;
}

function truncateUtf8Bytes(value, maxBytes) {
    let out = '';
    let used = 0;
    for (const ch of value) {
        const len = utf8CodePointByteLength(ch.codePointAt(0));
        if (used + len > maxBytes) {
            break;
        }
        out += ch;
        used += len;
    }
    return out;
}

function sanitizeEmbeddedBookCandidate(raw) {
    let name = stripControlChars(String(raw ?? '').replace(ILLEGAL_FILENAME_CHARS, '')).trim();
    if (!name) {
        return '';
    }
    name = stripForbiddenBookSuffixes(name);
    name = truncateUtf8Bytes(name, MAX_WORLD_BOOK_NAME_BYTES).trim();
    name = stripForbiddenBookSuffixes(name);
    if (!name || /^\.+$/.test(name) || WINDOWS_RESERVED_NAME.test(name)) {
        return '';
    }
    return name;
}

/**
 * Normalizes a third-party card's embedded `character_book.name` so it satisfies
 * repo storage rules (`assertSafeRepoName` with `.json` extension) while keeping
 * valid names — including names ending in `.` / `...` — verbatim.
 *
 * @param {unknown} rawName
 * @param {string} [fallbackName='Lorebook']
 * @returns {string}
 */
export function normalizeEmbeddedWorldBookName(rawName, fallbackName = 'Lorebook') {
    return sanitizeEmbeddedBookCandidate(rawName)
        || sanitizeEmbeddedBookCandidate(fallbackName)
        || 'Lorebook';
}

/**
 * Extracts a human-readable error message from a failed world-info HTTP response,
 * supporting JSON `{ message | error | detail }` payloads as well as plain text.
 *
 * @param {Response | { text?: () => Promise<string>, json?: () => Promise<unknown> } | null | undefined} response
 * @returns {Promise<string>}
 */
export async function readWorldInfoErrorDetail(response) {
    if (!response) {
        return '';
    }
    const extractFromParsed = (parsed) => {
        if (!parsed || typeof parsed !== 'object') {
            return '';
        }
        const detail = parsed.message || parsed.error || parsed.detail;
        return typeof detail === 'string' ? detail.trim() : '';
    };
    if (typeof response.text === 'function') {
        try {
            const raw = String(await response.text() || '').trim();
            if (!raw) {
                return '';
            }
            try {
                const detail = extractFromParsed(JSON.parse(raw));
                if (detail) {
                    return detail;
                }
            } catch {
                // Plain-text error response body.
            }
            return raw;
        } catch {
            return '';
        }
    }
    if (typeof response.json === 'function') {
        try {
            return extractFromParsed(await response.json());
        } catch {
            return '';
        }
    }
    return '';
}

/**
 * @param {object} deps
 * @param {Map<string, object>} deps.worldInfoCache
 * @param {(name: string) => string} [deps.resolveWorldInfoName]
 * @param {() => Record<string, string>} deps.getRequestHeaders
 * @param {(previous: object, next: object, opts?: object) => Promise<Array>} deps.buildObjectPatchOperationsAsync
 * @param {(name: string) => Promise<object|null>} deps.readWorldInfoDocument
 * @param {(fn: Function, wait: number) => Function} deps.debounce
 * @param {(fn: Function) => void} deps.cancelDebounce
 * @param {number} deps.debounceTimeoutMs
 * @param {(name: string, payload: object) => Promise<void>} [deps.onWorldInfoUpdated]
 * @param {() => void} [deps.onInvalidateSearch]
 * @param {(name: string) => Promise<void>} [deps.onRefreshEditor]
 * @param {(name: string, error: Error) => void} [deps.onLoadError]
 */
export function createWorldInfoPersistenceCoordinator({
    worldInfoCache,
    resolveWorldInfoName = (name) => String(name || '').trim(),
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    buildObjectPatchOperationsAsync = async () => [],
    readWorldInfoDocument = async () => null,
    debounce,
    cancelDebounce = () => {},
    debounceTimeoutMs = 10,
    onWorldInfoUpdated = async () => {},
    onInvalidateSearch = () => {},
    onRefreshEditor = async () => {},
    onLoadError = () => {},
    flushPendingSettingsSave = null,
    reconcileServerSettingsDelta = null,
}) {
    const worldInfoSnapshotCache = new Map();
    const worldInfoRequestCache = new Map();
    const worldInfoRequestGeneration = new Map();
    const pendingWorldInfoSaves = new Map();
    const worldInfoCacheWriteTokens = new Map();
    const worldInfoCacheRollbackBaselines = new Map();
    const worldInfoDeleteEpochs = new Map();
    let worldInfoSaveChain = Promise.resolve();

    function peekCache(key) {
        return typeof worldInfoCache.peek === 'function'
            ? worldInfoCache.peek(key)
            : worldInfoCache.get(key);
    }

    function setCacheOwned(key, value) {
        if (typeof worldInfoCache.setOwned === 'function') {
            worldInfoCache.setOwned(key, value);
        } else {
            worldInfoCache.set(key, value);
        }
    }

    function rememberWorldInfoSnapshot(name, data, { alreadyOwned = false } = {}) {
        const key = String(name || '').trim();
        if (!key) {
            return;
        }
        if (!isPlainObject(data)) {
            worldInfoSnapshotCache.delete(key);
            return;
        }
        const snapshot = alreadyOwned ? data : cloneAsJsonWire(data);
        if (isPlainObject(snapshot)) {
            worldInfoSnapshotCache.set(key, snapshot);
        } else {
            worldInfoSnapshotCache.delete(key);
        }
    }

    function getWorldInfoSnapshot(name) {
        const key = String(name || '').trim();
        if (!key) {
            return null;
        }
        const snapshot = worldInfoSnapshotCache.get(key);
        return isPlainObject(snapshot) ? cloneAsJsonWire(snapshot) : null;
    }

    function getWorldInfoRequestGeneration(name) {
        const key = String(name || '').trim();
        if (!key) {
            return 0;
        }
        return Math.max(0, Number(worldInfoRequestGeneration.get(key) || 0));
    }

    function invalidateWorldInfoRequestCache(names = []) {
        for (const rawName of Array.isArray(names) ? names : [names]) {
            const name = String(rawName || '').trim();
            if (!name) continue;
            worldInfoRequestGeneration.set(name, getWorldInfoRequestGeneration(name) + 1);
            worldInfoRequestCache.delete(name);
        }
    }

    function evictSingleWorldInfoKey(rawKey) {
        const key = String(rawKey || '').trim();
        if (!key) {
            return;
        }
        invalidateWorldInfoRequestCache([key]);
        worldInfoCache.delete(key);
        worldInfoSnapshotCache.delete(key);
        if (!pendingWorldInfoSaves.has(key)) {
            worldInfoCacheWriteTokens.delete(key);
        }
        if (worldInfoCacheRollbackBaselines.has(key)) {
            worldInfoCacheRollbackBaselines.set(key, {
                hadCached: false,
                previousCached: undefined,
                hadSnapshot: false,
                previousSnapshot: undefined,
            });
        }
    }

    function evictWorldInfoCache(bookName = '') {
        const rawName = String(bookName || '').trim();
        if (rawName) {
            const resolvedName = String(resolveWorldInfoName(rawName) || rawName).trim();
            evictSingleWorldInfoKey(rawName);
            if (resolvedName && resolvedName !== rawName) {
                evictSingleWorldInfoKey(resolvedName);
            }
            onInvalidateSearch();
            return;
        }
        const allKeys = new Set([
            ...worldInfoCache.keys(),
            ...worldInfoSnapshotCache.keys(),
            ...worldInfoRequestCache.keys(),
            ...worldInfoRequestGeneration.keys(),
            ...worldInfoCacheWriteTokens.keys(),
            ...worldInfoCacheRollbackBaselines.keys(),
        ]);
        for (const key of allKeys) {
            evictSingleWorldInfoKey(key);
        }
        worldInfoCache.clear();
        worldInfoSnapshotCache.clear();
        onInvalidateSearch();
    }

    function cacheWorldInfoData(name, data, { invalidateSearch = false, alreadyOwned = false } = {}) {
        const key = String(name || '').trim();
        if (!key) {
            return;
        }
        worldInfoCacheWriteTokens.set(key, {});
        worldInfoCacheRollbackBaselines.delete(key);
        if (alreadyOwned) {
            setCacheOwned(key, data);
            rememberWorldInfoSnapshot(key, data, { alreadyOwned: true });
        } else if (isPlainObject(data)) {
            const owned = cloneAsJsonWire(data);
            setCacheOwned(key, owned);
            rememberWorldInfoSnapshot(key, owned, { alreadyOwned: true });
        } else {
            worldInfoCache.set(key, data);
            worldInfoSnapshotCache.delete(key);
        }
        if (invalidateSearch) {
            onInvalidateSearch();
        }
    }

    function restoreWorldInfoCacheIfOwned(normalizedName, cacheWriteToken) {
        if (worldInfoCacheWriteTokens.get(normalizedName) !== cacheWriteToken) {
            return;
        }
        worldInfoCacheWriteTokens.delete(normalizedName);
        const baseline = worldInfoCacheRollbackBaselines.get(normalizedName);
        worldInfoCacheRollbackBaselines.delete(normalizedName);
        if (!baseline) {
            return;
        }
        if (baseline.hadCached) {
            setCacheOwned(normalizedName, baseline.previousCached);
        } else {
            worldInfoCache.delete(normalizedName);
        }
        if (baseline.hadSnapshot) {
            worldInfoSnapshotCache.set(normalizedName, baseline.previousSnapshot);
        } else {
            worldInfoSnapshotCache.delete(normalizedName);
        }
    }

    async function saveWorldInfoInternal(name, data, options = {}, cacheWriteToken = null, { alreadyNormalized = false } = {}) {
        const isDeletedSinceStart = () => Boolean(cacheWriteToken)
            && (worldInfoDeleteEpochs.get(name) || 0) !== cacheWriteToken.deleteEpoch;
        if (isDeletedSinceStart()) {
            return;
        }

        let saved = false;
        invalidateWorldInfoRequestCache([name]);
        const payload = alreadyNormalized ? data : cloneAsJsonWire(data);
        const previousSnapshot = worldInfoSnapshotCache.get(name);
        const canPatch = isPlainObject(previousSnapshot) && isPlainObject(payload);
        const normalizedOptions = normalizeWorldInfoSaveOptions(options);

        if (canPatch && !normalizedOptions.onSaved) {
            const operations = await buildObjectPatchOperationsAsync(previousSnapshot, payload, {
                maxOperations: 16000,
                alreadyNormalized: true,
            });
            if (isDeletedSinceStart()) {
                return;
            }
            if (operations.length === 0) {
                saved = true;
            } else {
                const patchResult = await fetch('/api/worldinfo/patch', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({ name, operations }),
                });
                saved = patchResult.ok;
                if (saved) {
                    invalidateWorldInfoResourceReads(name);
                }
            }
        }

        if (isDeletedSinceStart()) {
            onInvalidateSearch();
            return;
        }

        if (!saved) {
            const fullSaveResult = await fetch('/api/worldinfo/edit', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ name, data: payload }),
            });
            if (!fullSaveResult.ok) {
                const detail = await readWorldInfoErrorDetail(fullSaveResult);
                throw new Error(detail
                    ? `Failed to save world info: ${fullSaveResult.status} - ${detail}`
                    : `Failed to save world info: ${fullSaveResult.status}`);
            }
            invalidateWorldInfoResourceReads(name);
            normalizedOptions.onSaved?.(fullSaveResult);
        }

        if (isDeletedSinceStart()) {
            onInvalidateSearch();
            return;
        }

        const isLatestOwner = !cacheWriteToken || worldInfoCacheWriteTokens.get(name) === cacheWriteToken;
        if (isLatestOwner) {
            cacheWorldInfoData(name, payload, { invalidateSearch: true, alreadyOwned: true });
        } else if (worldInfoCacheWriteTokens.has(name)) {
            rememberWorldInfoSnapshot(name, payload, { alreadyOwned: true });
            if (worldInfoCacheRollbackBaselines.has(name)) {
                const hasValidSnapshot = isPlainObject(payload);
                worldInfoCacheRollbackBaselines.set(name, {
                    hadCached: true,
                    previousCached: payload,
                    hadSnapshot: hasValidSnapshot,
                    previousSnapshot: hasValidSnapshot ? payload : undefined,
                });
            }
            onInvalidateSearch();
        } else {
            onInvalidateSearch();
        }
        const updatePayload = payload !== null && typeof payload === 'object' ? cloneAsJsonWire(payload) : payload;
        await onWorldInfoUpdated(name, updatePayload);

        if (normalizedOptions.refreshEditor) {
            await onRefreshEditor(name);
        }
    }

    const saveWorldDebounced = debounce(async () => {
        const names = [...pendingWorldInfoSaves.keys()];
        await Promise.allSettled(names.map(async (name) => {
            const entry = pendingWorldInfoSaves.get(name);
            if (!entry) {
                return;
            }
            pendingWorldInfoSaves.delete(name);
            try {
                await _save(name, entry.data, entry.options, entry.cacheWriteToken, { alreadyNormalized: entry.alreadyNormalized });
            } catch (error) {
                restoreWorldInfoCacheIfOwned(name, entry.cacheWriteToken);
                console.error(`[WI] Failed to save "${name}"`, error);
            }
        }));
    }, debounceTimeoutMs);

    async function _save(name, data, options = {}, cacheWriteToken = null, { alreadyNormalized = false } = {}) {
        const normalizedName = String(name || '').trim();
        if (!normalizedName) {
            return;
        }

        const normalizedOptions = normalizeWorldInfoSaveOptions(options);

        pendingWorldInfoSaves.delete(normalizedName);
        if (pendingWorldInfoSaves.size === 0) {
            cancelDebounce(saveWorldDebounced);
        }

        const run = () => saveWorldInfoInternal(normalizedName, data, normalizedOptions, cacheWriteToken, { alreadyNormalized });
        const result = worldInfoSaveChain.then(run);
        worldInfoSaveChain = result.catch(() => {});
        return result;
    }

    async function saveWorldInfo(name, data, immediately = false, options = {}) {
        if (!name || !data) {
            return;
        }

        const normalizedName = String(name).trim();
        if (!normalizedName) {
            return;
        }

        // Normalize and detach container shells up front (sharing immutable strings)
        // before mutating optimistic cache or rollback state so invalid values throw
        // cleanly without leaving stale rollback baselines behind.
        const isolatedData = data !== null && typeof data === 'object' ? cloneAsJsonWire(data) : data;
        const alreadyNormalized = true;

        invalidateWorldInfoRequestCache([normalizedName]);

        if (!worldInfoCacheRollbackBaselines.has(normalizedName)) {
            const hadCached = worldInfoCache.has(normalizedName);
            const previousCached = hadCached ? peekCache(normalizedName) : undefined;
            const hadSnapshot = worldInfoSnapshotCache.has(normalizedName);
            const previousSnapshot = hadSnapshot ? worldInfoSnapshotCache.get(normalizedName) : undefined;
            worldInfoCacheRollbackBaselines.set(normalizedName, {
                hadCached,
                previousCached,
                hadSnapshot,
                previousSnapshot,
            });
        }
        const cacheWriteToken = { deleteEpoch: worldInfoDeleteEpochs.get(normalizedName) || 0 };
        worldInfoCacheWriteTokens.set(normalizedName, cacheWriteToken);

        setCacheOwned(normalizedName, isolatedData);
        const normalizedOptions = normalizeWorldInfoSaveOptions(options);

        if (immediately) {
            try {
                return await _save(normalizedName, isolatedData, normalizedOptions, cacheWriteToken, { alreadyNormalized });
            } catch (error) {
                restoreWorldInfoCacheIfOwned(normalizedName, cacheWriteToken);
                throw error;
            }
        }

        pendingWorldInfoSaves.delete(normalizedName);
        pendingWorldInfoSaves.set(normalizedName, {
            data: isolatedData,
            options: normalizedOptions,
            cacheWriteToken,
            alreadyNormalized,
        });
        saveWorldDebounced();
    }

    async function loadWorldInfoBatch(names, { clone = true, prefetchOnly = false } = {}) {
        const uniqueNames = [...new Set((Array.isArray(names) ? names : []).map((name) => String(name || '').trim()).filter(Boolean))];
        const results = new Map();
        const awaitedRequests = [];
        const pendingNames = [];

        for (const name of uniqueNames) {
            if (worldInfoCache.has(name)) {
                const rawCached = peekCache(name);
                if (!worldInfoSnapshotCache.has(name) && !worldInfoCacheRollbackBaselines.has(name)) {
                    rememberWorldInfoSnapshot(name, rawCached, { alreadyOwned: true });
                }
                if (!prefetchOnly) {
                    results.set(name, clone ? worldInfoCache.get(name) : rawCached);
                }
                continue;
            }

            if (worldInfoRequestCache.has(name)) {
                awaitedRequests.push(worldInfoRequestCache.get(name).then((data) => {
                    if (prefetchOnly) {
                        return;
                    }
                    results.set(name, clone && data && isPlainObject(data) ? cloneAsJsonWire(data) : data);
                }));
                continue;
            }

            pendingNames.push(name);
        }

        if (pendingNames.length) {
            const requestGenerationByName = new Map(
                pendingNames.map((name) => [name, getWorldInfoRequestGeneration(name)]),
            );
            const deferredByName = new Map();
            for (const name of pendingNames) {
                let resolve;
                let reject;
                const promise = new Promise((res, rej) => {
                    resolve = res;
                    reject = rej;
                });
                promise.catch(() => {});
                deferredByName.set(name, { promise, resolve, reject, settled: false });
                worldInfoRequestCache.set(name, promise);
            }

            const batchResults = new Map();
            let batchError = null;
            try {
                await mapWithConcurrency(pendingNames, BULK_RESOURCE_READ_CONCURRENCY, async (name) => {
                    const deferred = deferredByName.get(name);
                    let data = null;
                    try {
                        try {
                            data = await readWorldInfoDocument(name);
                        } catch (error) {
                            if (error?.code === 'http_error' && error.status === 404) {
                                data = { entries: {} };
                            } else {
                                console.warn(`Failed to load World Info ${name}`, error);
                                onLoadError(name, error);
                            }
                        }
                        if (data && requestGenerationByName.get(name) === getWorldInfoRequestGeneration(name)) {
                            cacheWorldInfoData(name, data, { alreadyOwned: true });
                        }
                        if (!prefetchOnly) {
                            batchResults.set(name, clone && data && isPlainObject(data) ? cloneAsJsonWire(data) : data);
                        }
                        if (worldInfoRequestCache.get(name) === deferred.promise) {
                            worldInfoRequestCache.delete(name);
                        }
                        deferred.settled = true;
                        deferred.resolve(data);
                    } catch (error) {
                        if (worldInfoRequestCache.get(name) === deferred.promise) {
                            worldInfoRequestCache.delete(name);
                        }
                        deferred.settled = true;
                        deferred.reject(error);
                        throw error;
                    }
                }, { abortOnError: false });

                if (!prefetchOnly) {
                    for (const name of pendingNames) {
                        results.set(name, batchResults.get(name) ?? null);
                    }
                }
            } catch (error) {
                batchError = error;
                throw error;
            } finally {
                for (const [name, deferred] of deferredByName) {
                    if (worldInfoRequestCache.get(name) === deferred.promise) {
                        worldInfoRequestCache.delete(name);
                    }
                    if (!deferred.settled) {
                        deferred.settled = true;
                        if (batchError) {
                            deferred.reject(batchError);
                        } else {
                            deferred.resolve(null);
                        }
                    }
                }
            }
        }

        if (awaitedRequests.length) {
            await Promise.all(awaitedRequests);
        }

        return results;
    }

    async function loadWorldInfo(name) {
        const resolvedName = String(resolveWorldInfoName(name) || '').trim();
        if (!resolvedName) {
            return;
        }

        const results = await loadWorldInfoBatch([resolvedName]);
        return results.get(resolvedName) ?? null;
    }

    function recordWorldInfoDeleted(resolvedWorldInfoName) {
        const key = String(resolvedWorldInfoName || '').trim();
        if (!key) {
            return;
        }
        pendingWorldInfoSaves.delete(key);
        if (pendingWorldInfoSaves.size === 0) {
            cancelDebounce(saveWorldDebounced);
        }

        if (worldInfoCache.has(key)) {
            worldInfoCache.delete(key);
        }
        worldInfoDeleteEpochs.set(key, (worldInfoDeleteEpochs.get(key) || 0) + 1);
        worldInfoCacheWriteTokens.delete(key);
        worldInfoCacheRollbackBaselines.delete(key);
        worldInfoSnapshotCache.delete(key);
        onInvalidateSearch();
    }

    async function deleteWorldInfoRecord(worldInfoName, { expectedVersion, onlyIfUnbound } = {}) {
        const resolvedWorldInfoName = resolveWorldInfoName(worldInfoName);
        if (!resolvedWorldInfoName) {
            return { deleted: false, resolvedName: '' };
        }
        invalidateWorldInfoRequestCache([resolvedWorldInfoName]);

        const flushFn = typeof flushPendingSettingsSave === 'function'
            ? flushPendingSettingsSave
            : globalThis.Luker?.getContext?.()?.flushPendingSettingsSave;
        if (typeof flushFn === 'function') {
            await flushFn();
        }

        let response;
        try {
            response = await fetch('/api/worldinfo/delete', {
                method: 'POST',
                headers: createIdempotencyHeaders(getRequestHeaders()),
                body: JSON.stringify({ name: resolvedWorldInfoName, expectedVersion, onlyIfUnbound }),
            });
        } catch (error) {
            error.resourceState = 'unknown';
            throw error;
        }

        if (!response.ok && (expectedVersion !== undefined || onlyIfUnbound === true)) {
            let failure = {};
            try {
                const parsed = await response.json();
                if (parsed && typeof parsed === 'object') failure = parsed;
            } catch {
                failure = {};
            }
            const code = failure.code || response.statusText || 'error';
            throw Object.assign(new Error(`World book '${resolvedWorldInfoName}' deletion was not acknowledged: HTTP ${response.status} ${code}`), failure);
        }
        if (!response.ok) {
            return { deleted: false, resolvedName: resolvedWorldInfoName };
        }

        let deltaOperations = [];
        const rawDeltaHeader = typeof response.headers?.get === 'function'
            ? (response.headers.get('X-Settings-Delta') ?? response.headers.get('x-settings-delta'))
            : null;
        const parsedDelta = decodeBase64JsonHeader(rawDeltaHeader);
        if (Array.isArray(parsedDelta)) {
            deltaOperations = parsedDelta;
        } else if (isPlainObject(parsedDelta) && Array.isArray(parsedDelta.operations)) {
            deltaOperations = parsedDelta.operations;
        }
        if (deltaOperations.length > 0) {
            const reconcileFn = typeof reconcileServerSettingsDelta === 'function'
                ? reconcileServerSettingsDelta
                : globalThis.Luker?.getContext?.()?.reconcileServerSettingsDelta;
            if (typeof reconcileFn === 'function') {
                reconcileFn(deltaOperations);
            }
        }

        recordWorldInfoDeleted(resolvedWorldInfoName);
        invalidateWorldInfoResourceReads(resolvedWorldInfoName);
        invalidateWorldInfoListResourceReads();
        return {
            deleted: true,
            resolvedName: resolvedWorldInfoName,
            settingsDelta: { operations: deltaOperations },
        };
    }

    return {
        loadWorldInfoBatch,
        loadWorldInfo,
        saveWorldInfo,
        cacheWorldInfoData,
        rememberWorldInfoSnapshot,
        getWorldInfoSnapshot,
        getWorldInfoRequestGeneration,
        invalidateWorldInfoRequestCache,
        evictWorldInfoCache,
        recordWorldInfoDeleted,
        deleteWorldInfoRecord,
        saveWorldDebounced,
    };
}
