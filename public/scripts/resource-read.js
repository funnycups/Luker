/**
 * Browser-side transport for account-scoped, revalidated resource GETs.
 *
 * In-flight requests are shared by URL. Each caller still receives its own
 * result and can cancel without affecting other live callers. No response is
 * persisted here: the browser HTTP cache owns storage and revalidation.
 */

import { resetConfiguredNanoGptHost, setConfiguredNanoGptHost } from './lib/provider-host-config.js';
import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from './util/concurrent-map.js';

const inFlight = new Map();
const generations = new Map();
const FIELD_READ_CONCURRENCY = BULK_RESOURCE_READ_CONCURRENCY;
let bootstrapPromise = null;
let bootstrapController = null;
let cachedResourceAccount = null;
let resetEpoch = 0;

function resourceError(code, resource, detail, extra = {}) {
    const error = new Error(detail || code);
    error.code = code;
    error.resource = resource;
    if (detail) {
        error.detail = detail;
    }
    Object.assign(error, extra);
    return error;
}

function abortError() {
    return new DOMException('The operation was aborted.', 'AbortError');
}

export function createInvalidationAbortError() {
    const error = abortError();
    Object.defineProperty(error, 'resourceInvalidated', {
        value: true,
        configurable: true,
    });
    return error;
}

function entryFor(url) {
    const existing = inFlight.get(url);
    if (existing && !existing.controller.signal.aborted) {
        return existing;
    }
    const controller = new AbortController();
    const entry = {
        controller,
        refs: 0,
        settled: false,
        invalidated: false,
        promise: null,
    };
    entry.promise = fetchTextWithSignal(url, controller.signal)
        .finally(() => {
            entry.settled = true;
            if (inFlight.get(url) === entry) {
                inFlight.delete(url);
            }
        });
    entry.promise.catch(() => {});
    inFlight.set(url, entry);
    return entry;
}

async function fetchTextWithSignal(url, signal) {
    const response = await fetch(url, {
        credentials: 'same-origin',
        cache: 'default',
        headers: { Accept: 'application/json' },
        signal,
    });
    if (!response.ok) {
        throw resourceError('http_error', url, `Resource request failed with ${response.status} ${response.statusText}.`, {
            status: response.status,
        });
    }
    return {
        text: await response.text(),
        etag: response.headers.get('etag') || '',
        contentType: response.headers.get('content-type') || '',
    };
}

function subscribe(entry, signal) {
    entry.refs += 1;
    let released = false;
    const release = () => {
        if (released) {
            return;
        }
        released = true;
        entry.refs -= 1;
        if (entry.refs === 0 && !entry.settled) {
            entry.controller.abort();
        }
    };
    entry.promise.then(release, release);

    if (!signal) {
        return entry.promise;
    }
    if (signal.aborted) {
        release();
        return Promise.reject(abortError());
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            release();
            reject(abortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}

/**
 * Reads the shared text representation. The returned object is fresh per call
 * and safe for the caller to keep.
 */
export async function readResourceText(url, { signal, retryOnInvalidation = true } = {}) {
    const key = String(url);
    const epoch = resetEpoch;
    while (true) {
        if (signal?.aborted || resetEpoch !== epoch) {
            throw abortError();
        }
        const entry = entryFor(key);
        const generation = generations.get(key) || 0;
        let result;
        try {
            result = await subscribe(entry, signal);
        } catch (error) {
            if (error?.name === 'AbortError' && entry.invalidated && resetEpoch === epoch && !signal?.aborted) {
                if (retryOnInvalidation) {
                    continue;
                }
                throw createInvalidationAbortError();
            }
            throw error;
        }
        if (resetEpoch !== epoch) {
            throw abortError();
        }
        if ((generations.get(key) || 0) !== generation) {
            if (retryOnInvalidation) {
                continue;
            }
            throw createInvalidationAbortError();
        }
        return { ...result };
    }
}

export async function readResourceJson(url, { signal, retryOnInvalidation = true } = {}) {
    const { text, etag, contentType } = await readResourceText(url, { signal, retryOnInvalidation });
    try {
        return { value: JSON.parse(text), etag, contentType };
    } catch {
        throw resourceError('invalid_resource', url, 'Resource body is not valid JSON.');
    }
}

async function readValidatedEntry({ url, expectedEtag, conflictMeta, missingDetail, mismatchDetail, invalidJsonDetail, signal }) {
    let result;
    try {
        result = await readResourceText(url, { signal, retryOnInvalidation: false });
    } catch (error) {
        if (error?.status === 404) {
            throw resourceError('read_conflict', url, missingDetail, {
                ...conflictMeta,
                expected: expectedEtag,
                actual: null,
            });
        }
        throw error;
    }
    if (result.etag !== expectedEtag) {
        throw resourceError('read_conflict', url, mismatchDetail, {
            ...conflictMeta,
            expected: expectedEtag,
            actual: result.etag,
        });
    }
    try {
        return JSON.parse(result.text);
    } catch {
        throw resourceError('invalid_resource', url, invalidJsonDetail);
    }
}

/**
 * Fetches the field directory, then fields with bounded concurrency, verifying each
 * field's validator against the directory before returning any values.
 */
export async function assembleResourceFields({ directoryUrl, fieldUrl, signal }) {
    if (signal?.aborted) {
        throw abortError();
    }

    const directoryKey = String(directoryUrl);
    const directoryEpoch = resetEpoch;
    const directoryGeneration = generations.get(directoryKey) || 0;
    const assertDirectoryCurrent = () => {
        if (signal?.aborted || resetEpoch !== directoryEpoch) {
            throw abortError();
        }
        if ((generations.get(directoryKey) || 0) !== directoryGeneration) {
            throw createInvalidationAbortError();
        }
    };

    const directory = await readResourceJson(directoryUrl, { signal, retryOnInvalidation: false });
    assertDirectoryCurrent();
    const fields = Array.isArray(directory.value?.fields) ? directory.value.fields : null;
    if (!fields) {
        throw resourceError('invalid_resource', directoryUrl, 'Field directory has no fields array.');
    }

    const values = new Map();
    await mapWithConcurrency(fields, FIELD_READ_CONCURRENCY, async (field, _index, assemblySignal) => {
        assertDirectoryCurrent();
        if (typeof field?.path !== 'string' || typeof field?.etag !== 'string') {
            throw resourceError('invalid_resource', directoryUrl, 'Field directory entry is invalid.');
        }
        const value = await readValidatedEntry({
            url: fieldUrl(field.path),
            expectedEtag: field.etag,
            conflictMeta: { path: field.path },
            missingDetail: 'Field disappeared after the directory was read.',
            mismatchDetail: 'Field validator does not match the directory.',
            invalidJsonDetail: 'Field body is not valid JSON.',
            signal: assemblySignal,
        });
        assertDirectoryCurrent();
        values.set(field.path, value);
    }, { signal, abortOnError: true });
    assertDirectoryCurrent();

    return { directory: directory.value, values };
}

/**
 * Fetches a grouped field directory, then groups and independent fields with
 * bounded concurrency, verifying every validator against the directory before
 * returning merged pointer values.
 */
export async function assembleGroupedResourceFields({ directoryUrl, groupUrl, fieldUrl, signal }) {
    if (signal?.aborted) {
        throw abortError();
    }

    const directoryKey = String(directoryUrl);
    const directoryEpoch = resetEpoch;
    const directoryGeneration = generations.get(directoryKey) || 0;
    const assertDirectoryCurrent = () => {
        if (signal?.aborted || resetEpoch !== directoryEpoch) {
            throw abortError();
        }
        if ((generations.get(directoryKey) || 0) !== directoryGeneration) {
            throw createInvalidationAbortError();
        }
    };

    const directory = await readResourceJson(directoryUrl, { signal, retryOnInvalidation: false });
    assertDirectoryCurrent();
    const groups = Array.isArray(directory.value?.groups) ? directory.value.groups : null;
    const fields = Array.isArray(directory.value?.fields) ? directory.value.fields : null;
    if (!groups || !fields) {
        throw resourceError('invalid_resource', directoryUrl, 'Grouped field directory must include groups and fields arrays.');
    }

    const tasks = [
        ...groups.map((entry) => ({ kind: 'group', entry })),
        ...fields.map((entry) => ({ kind: 'field', entry })),
    ];

    const values = new Map();
    await mapWithConcurrency(tasks, FIELD_READ_CONCURRENCY, async (task, _index, assemblySignal) => {
        assertDirectoryCurrent();
        if (task.kind === 'group') {
            const group = task.entry;
            if (typeof group?.id !== 'string' || typeof group?.etag !== 'string') {
                throw resourceError('invalid_resource', directoryUrl, 'Group directory entry is invalid.');
            }
            const url = groupUrl(group.id);
            const parsed = await readValidatedEntry({
                url,
                expectedEtag: group.etag,
                conflictMeta: { group: group.id },
                missingDetail: 'Group disappeared after the directory was read.',
                mismatchDetail: 'Group validator does not match the directory.',
                invalidJsonDetail: 'Group body is not valid JSON.',
                signal: assemblySignal,
            });
            assertDirectoryCurrent();
            if (!parsed || typeof parsed !== 'object' || parsed.group !== group.id
                || !parsed.fields || typeof parsed.fields !== 'object' || Array.isArray(parsed.fields)) {
                throw resourceError('invalid_resource', url, 'Group body has an invalid shape.');
            }
            for (const [pointer, value] of Object.entries(parsed.fields)) {
                values.set(pointer, value);
            }
            return;
        }

        const field = task.entry;
        if (typeof field?.path !== 'string' || typeof field?.etag !== 'string') {
            throw resourceError('invalid_resource', directoryUrl, 'Field directory entry is invalid.');
        }
        const value = await readValidatedEntry({
            url: fieldUrl(field.path),
            expectedEtag: field.etag,
            conflictMeta: { path: field.path },
            missingDetail: 'Field disappeared after the directory was read.',
            mismatchDetail: 'Field validator does not match the directory.',
            invalidJsonDetail: 'Field body is not valid JSON.',
            signal: assemblySignal,
        });
        assertDirectoryCurrent();
        values.set(field.path, value);
    }, { signal, abortOnError: true });
    assertDirectoryCurrent();

    return { directory: directory.value, values };
}

export async function loadResourceBootstrap({ signal, url = '/api/bootstrap/metadata' } = {}) {
    if (signal?.aborted) {
        throw abortError();
    }
    if (!bootstrapPromise) {
        const epoch = resetEpoch;
        const controller = new AbortController();
        bootstrapController = controller;
        let currentPromise = null;
        currentPromise = fetch(url, {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
        }).then(async (response) => {
            if (resetEpoch !== epoch) {
                throw abortError();
            }
            if (!response.ok) {
                throw resourceError('http_error', url, `Bootstrap metadata failed with ${response.status}.`, {
                    status: response.status,
                });
            }
            const value = await response.json();
            if (resetEpoch !== epoch) {
                throw abortError();
            }
            if (!value || typeof value.account !== 'string' || !value.account) {
                throw resourceError('invalid_resource', url, 'Bootstrap metadata has no account.');
            }
            cachedResourceAccount = value.account;
            setConfiguredNanoGptHost(value.nanogpt_host);
            return value;
        }).catch((error) => {
            if (bootstrapPromise === currentPromise) {
                bootstrapPromise = null;
            }
            if (bootstrapController === controller) {
                bootstrapController = null;
            }
            throw error;
        });
        bootstrapPromise = currentPromise;
        bootstrapPromise.catch(() => {});
    }
    const activePromise = bootstrapPromise;
    const callerEpoch = resetEpoch;
    const guardEpoch = (value) => {
        if (resetEpoch !== callerEpoch) {
            throw abortError();
        }
        return value;
    };
    if (!signal) {
        return activePromise.then(guardEpoch);
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(abortError());
        signal.addEventListener('abort', onAbort, { once: true });
        activePromise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                try {
                    resolve(guardEpoch(value));
                } catch (err) {
                    reject(err);
                }
            },
            (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(resetEpoch !== callerEpoch ? abortError() : error);
            },
        );
    });
}

export async function resourceQuery(extra = {}, { signal } = {}) {
    const { account } = await loadResourceBootstrap({ signal });
    const params = new URLSearchParams({ account, ...extra });
    return params.toString();
}

export function invalidateResourceReads(urls = []) {
    for (const url of urls) {
        const key = String(url);
        generations.set(key, (generations.get(key) || 0) + 1);
        const entry = inFlight.get(key);
        if (entry) {
            entry.invalidated = true;
            entry.controller.abort();
            inFlight.delete(key);
        }
    }
}

export function invalidateResourceReadsByPrefix(prefix = '') {
    const keyPrefix = String(prefix);
    if (!keyPrefix) {
        return;
    }
    const urls = new Set([
        ...inFlight.keys(),
        ...generations.keys(),
    ]);
    for (const url of urls) {
        if (url.startsWith(keyPrefix)) {
            invalidateResourceReads([url]);
        }
    }
}

export function invalidateResourceReadsWhere(predicate) {
    if (typeof predicate !== 'function') {
        return;
    }
    const urls = new Set([
        ...inFlight.keys(),
        ...generations.keys(),
    ]);
    for (const url of urls) {
        if (predicate(url)) {
            invalidateResourceReads([url]);
        }
    }
}

export function getCachedResourceAccount() {
    return cachedResourceAccount;
}

export function getResourceReadGeneration(url) {
    return generations.get(String(url)) || 0;
}

export function getResourceResetEpoch() {
    return resetEpoch;
}

export function resetResourceReads() {
    resetEpoch += 1;
    if (bootstrapController) {
        bootstrapController.abort();
        bootstrapController = null;
    }
    for (const entry of inFlight.values()) {
        entry.controller.abort();
    }
    inFlight.clear();
    generations.clear();
    bootstrapPromise = null;
    cachedResourceAccount = null;
    resetConfiguredNanoGptHost();
}
