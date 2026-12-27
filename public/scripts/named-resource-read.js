import {
    createInvalidationAbortError,
    getResourceReadGeneration,
    getResourceResetEpoch,
    readResourceJson,
    readResourceText,
    resourceQuery,
} from './resource-read.js';
import {
    invalidatePresetListResourceReads,
    invalidatePresetResourceReads,
    invalidateThemeResourceReads,
} from './lib/preset-resource-invalidation.js';
import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from './util/concurrent-map.js';
import { findCanonicalNameInList } from './util/lookup-name.js';
import { t } from './i18n.js';

const NAMED_DOC_ROUTES = Object.freeze({
    themes: '/api/themes',
    movingUI: '/api/moving-ui',
    quickReplies: '/api/quick-replies',
});

export const PRESET_API_IDS = Object.freeze([
    'novel',
    'openai',
    'textgenerationwebui',
    'kobold',
]);

const PRESET_API_RESPONSE_KEYS = Object.freeze({
    novel: { bodies: 'novelai_settings', names: 'novelai_setting_names' },
    openai: { bodies: 'openai_settings', names: 'openai_setting_names' },
    textgenerationwebui: { bodies: 'textgenerationwebui_presets', names: 'textgenerationwebui_preset_names' },
    kobold: { bodies: 'koboldai_settings', names: 'koboldai_setting_names' },
});

function isInvalidResource(error) {
    return error?.status === 422;
}

function warnInvalidResource(label, error) {
    console.warn(`Skipping unreadable ${label}: ${error?.message || error}`);
    toastr.warning(t`Skipped unreadable ${label}.`, t`Warning`, { preventDuplicates: true });
}

async function readNamedEntries(bucket, names, { signal, concurrency = BULK_RESOURCE_READ_CONCURRENCY } = {}) {
    const route = namedRoute(bucket);
    return mapWithConcurrency(names, concurrency, async (name, _index, itemSignal) => {
        try {
            const documentQuery = await resourceQuery({ name }, { signal: itemSignal });
            const result = await readResourceJson(`${route}/get?${documentQuery}`, { signal: itemSignal });
            return { name, doc: result.value };
        } catch (error) {
            if (error?.status === 404) {
                return { name, missing: true };
            }
            if (isInvalidResource(error)) {
                warnInvalidResource(`${bucket} document ${name}`, error);
                return null;
            }
            throw error;
        }
    }, { signal, abortOnError: true });
}

const primedNamedDocumentNames = new Map();

/**
 * Registers or clears a one-shot startup name list for a named-document bucket.
 * The next `listNamedDocuments(bucket)` call consumes and deletes the entry.
 */
export function primeNamedDocumentNames(bucket, names) {
    namedRoute(bucket);
    if (names === null || names === undefined) {
        primedNamedDocumentNames.delete(bucket);
        return;
    }
    if (!Array.isArray(names)) {
        throw new TypeError(`primeNamedDocumentNames: expected an array or null for ${bucket}`);
    }
    primedNamedDocumentNames.set(bucket, {
        epoch: getResourceResetEpoch(),
        names: [...names],
    });
}

function consumePrimedNamedDocumentNames(bucket) {
    if (!primedNamedDocumentNames.has(bucket)) {
        return null;
    }
    const entry = primedNamedDocumentNames.get(bucket);
    primedNamedDocumentNames.delete(bucket);
    if (!entry || entry.epoch !== getResourceResetEpoch() || !Array.isArray(entry.names)) {
        return null;
    }
    return entry.names;
}

export async function listNamedDocuments(bucket, { signal, usePrimed = true } = {}) {
    const route = namedRoute(bucket);
    if (usePrimed) {
        const primed = consumePrimedNamedDocumentNames(bucket);
        if (primed !== null) {
            return primed;
        }
    }
    const query = await resourceQuery({}, { signal });
    const { value } = await readResourceJson(`${route}/list?${query}`, { signal });
    return Array.isArray(value?.names) ? value.names : [];
}

export function isSummaryResourceEntry(entry) {
    return Boolean(entry && typeof entry === 'object' && entry._summary === true);
}

export async function readNamedDocument(bucket, name, { signal } = {}) {
    if (typeof name !== 'string' || !name) {
        return null;
    }
    const route = namedRoute(bucket);
    try {
        const query = await resourceQuery({ name }, { signal });
        const { value } = await readResourceJson(`${route}/get?${query}`, { signal });
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return typeof value.name === 'string' && value.name ? value : { ...value, name };
        }
        return null;
    } catch (error) {
        if (error?.status === 404) {
            return null;
        }
        if (isInvalidResource(error)) {
            warnInvalidResource(`${bucket} document ${name}`, error);
            return null;
        }
        throw error;
    }
}

function withoutMissing(entries) {
    return entries.filter(entry => entry && !entry.missing);
}

function assertNoMissing(entries) {
    if (entries.some(entry => entry?.missing)) {
        throw new Error('A resource disappeared while its collection was being read.');
    }
}

function namedRoute(bucket) {
    const route = NAMED_DOC_ROUTES[bucket];
    if (!route) {
        throw new Error(`Unknown named document collection: ${bucket}`);
    }
    return route;
}

export async function listPresetDocuments(apiId, { signal } = {}) {
    const query = await resourceQuery({ apiId }, { signal });
    const { value } = await readResourceJson(`/api/presets/list?${query}`, { signal });
    return Array.isArray(value?.names) ? value.names : [];
}

function presetReadError(code, resource, detail, extra = {}) {
    const error = new Error(detail || code);
    error.code = code;
    error.resource = resource;
    if (detail) {
        error.detail = detail;
    }
    Object.assign(error, extra);
    return error;
}

async function readPresetEnvelopeSnapshot(apiId, name, { signal } = {}) {
    const query = await resourceQuery({ apiId, name }, { signal });
    const envelopeUrl = `/api/presets/envelope?${query}`;
    const envelopeEpoch = getResourceResetEpoch();
    const envelopeGeneration = getResourceReadGeneration(envelopeUrl);
    const assertEnvelopeCurrent = () => {
        if (signal?.aborted || getResourceResetEpoch() !== envelopeEpoch) {
            throw new DOMException('The operation was aborted.', 'AbortError');
        }
        if (getResourceReadGeneration(envelopeUrl) !== envelopeGeneration) {
            throw createInvalidationAbortError();
        }
    };

    const { value: envelope } = await readResourceJson(envelopeUrl, { signal, retryOnInvalidation: false });
    assertEnvelopeCurrent();
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
        || !Object.prototype.hasOwnProperty.call(envelope, 'core')
        || typeof envelope.hasExtensions !== 'boolean'
        || !Array.isArray(envelope.extensionKeys)) {
        throw presetReadError('invalid_resource', envelopeUrl, 'Preset envelope response has an invalid shape.');
    }
    if (!envelope.hasExtensions || envelope.extensionKeys.length === 0) {
        return envelope.core;
    }
    if (!envelope.core || typeof envelope.core !== 'object' || Array.isArray(envelope.core)) {
        throw presetReadError('invalid_resource', envelopeUrl, 'Preset envelope core must be an object when extensions are present.');
    }

    const extensionEntries = await mapWithConcurrency(
        envelope.extensionKeys,
        BULK_RESOURCE_READ_CONCURRENCY,
        async (entry, _index, itemSignal) => {
            assertEnvelopeCurrent();
            if (typeof entry?.key !== 'string' || typeof entry?.etag !== 'string' || !entry.etag) {
                throw presetReadError('invalid_resource', envelopeUrl, 'Preset envelope extension entry is invalid.');
            }
            const extQuery = await resourceQuery({ apiId, name, key: entry.key }, { signal: itemSignal });
            const extUrl = `/api/presets/extension?${extQuery}`;
            let result;
            try {
                result = await readResourceText(extUrl, { signal: itemSignal, retryOnInvalidation: false });
            } catch (error) {
                if (error?.status === 404) {
                    throw presetReadError('read_conflict', extUrl, 'Preset extension disappeared after the envelope was read.', {
                        apiId,
                        name,
                        key: entry.key,
                        expected: entry.etag,
                        actual: null,
                    });
                }
                throw error;
            }
            assertEnvelopeCurrent();
            if (result.etag !== entry.etag) {
                throw presetReadError('read_conflict', extUrl, 'Preset extension validator does not match the envelope.', {
                    apiId,
                    name,
                    key: entry.key,
                    expected: entry.etag,
                    actual: result.etag,
                });
            }
            try {
                return { key: entry.key, value: JSON.parse(result.text) };
            } catch {
                throw presetReadError('invalid_resource', extUrl, 'Preset extension body is not valid JSON.');
            }
        },
        { signal, abortOnError: true },
    );
    assertEnvelopeCurrent();

    const extensions = {};
    for (const { key, value } of extensionEntries) {
        Object.defineProperty(extensions, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return { ...envelope.core, extensions };
}

export async function readPresetDocument(apiId, name, { signal } = {}) {
    let conflictRetries = 0;
    while (true) {
        try {
            return await readPresetEnvelopeSnapshot(apiId, name, { signal });
        } catch (error) {
            if (error?.name === 'AbortError' && error?.resourceInvalidated === true && !signal?.aborted) {
                continue;
            }
            if (error?.code === 'read_conflict' && conflictRetries < 1) {
                conflictRetries += 1;
                continue;
            }
            throw error;
        }
    }
}

export async function loadNamedDocumentEntries(
    bucket,
    { signal, concurrency = BULK_RESOURCE_READ_CONCURRENCY, prefetchedNames, usePrimed = true } = {},
) {
    let names = Array.isArray(prefetchedNames)
        ? [...prefetchedNames]
        : await listNamedDocuments(bucket, { signal, usePrimed });
    let entries = await readNamedEntries(bucket, names, { signal, concurrency });
    if (entries.some(entry => entry?.missing)) {
        names = await listNamedDocuments(bucket, { signal, usePrimed: false });
        entries = await readNamedEntries(bucket, names, { signal, concurrency });
        assertNoMissing(entries);
    }
    return withoutMissing(entries);
}

export async function loadNamedDocumentCollection(bucket, { signal, concurrency = BULK_RESOURCE_READ_CONCURRENCY } = {}) {
    return stampNamedDocuments(await loadNamedDocumentEntries(bucket, { signal, concurrency }));
}

function resolveRequestedNamesWithoutFallback(names, rawSelected) {
    if (!Array.isArray(names) || names.length === 0) {
        return [];
    }
    const rawList = Array.isArray(rawSelected) ? rawSelected : [rawSelected];
    const matched = [];
    const seen = new Set();
    for (const candidate of rawList) {
        const rawCandidate = typeof candidate === 'string' ? candidate : '';
        if (!rawCandidate.trim()) {
            continue;
        }
        const canonical = findCanonicalNameInList(names, rawCandidate, { caseInsensitive: true });
        if (canonical && !seen.has(canonical)) {
            seen.add(canonical);
            matched.push(canonical);
        }
    }
    return matched;
}

/**
 * Lists all named documents in `bucket`, eagerly hydrating only the matched
 * `selectedNames` and returning `{ name, _summary: true }` placeholders for
 * all remaining documents.
 *
 * @param {string} bucket
 * @param {string|string[]} [selectedNames]
 * @param {{ signal?: AbortSignal, concurrency?: number }} [options]
 * @returns {Promise<object[]>}
 */
export async function loadLazyNamedDocumentEntries(
    bucket,
    selectedNames = [],
    { signal, concurrency = BULK_RESOURCE_READ_CONCURRENCY, prefetchedNames, usePrimed = true } = {},
) {
    let names = Array.isArray(prefetchedNames)
        ? [...prefetchedNames]
        : await listNamedDocuments(bucket, { signal, usePrimed });
    let targets = resolveRequestedNamesWithoutFallback(names, selectedNames);
    let fetchedEntries = targets.length > 0
        ? await readNamedEntries(bucket, targets, { signal, concurrency })
        : [];
    if (fetchedEntries.some(entry => entry?.missing)) {
        names = await listNamedDocuments(bucket, { signal, usePrimed: false });
        targets = resolveRequestedNamesWithoutFallback(names, selectedNames);
        fetchedEntries = targets.length > 0
            ? await readNamedEntries(bucket, targets, { signal, concurrency })
            : [];
        assertNoMissing(fetchedEntries);
    }

    const hydratedByName = new Map();
    const invalidNames = new Set();
    for (let index = 0; index < targets.length; index += 1) {
        const entry = fetchedEntries[index];
        if (!entry) {
            invalidNames.add(targets[index]);
            continue;
        }
        if (!entry.missing) {
            const [stamped] = stampNamedDocuments([entry]);
            hydratedByName.set(entry.name, stamped);
        }
    }

    const result = [];
    for (const name of names) {
        if (invalidNames.has(name)) {
            continue;
        }
        if (hydratedByName.has(name)) {
            result.push(hydratedByName.get(name));
        } else {
            result.push({ name, _summary: true });
        }
    }
    return result;
}

async function readPresetEntries(apiId, names, { signal, concurrency = BULK_RESOURCE_READ_CONCURRENCY } = {}) {
    return mapWithConcurrency(names, concurrency, async (name, _index, itemSignal) => {
        try {
            return { name, doc: await readPresetDocument(apiId, name, { signal: itemSignal }) };
        } catch (error) {
            if (error?.status === 404) {
                return { name, missing: true };
            }
            if (isInvalidResource(error)) {
                warnInvalidResource(`preset ${apiId}/${name}`, error);
                return null;
            }
            throw error;
        }
    }, { signal, abortOnError: true });
}

export async function loadPresetDocumentEntries(apiId, { signal, concurrency = BULK_RESOURCE_READ_CONCURRENCY } = {}) {
    let names = await listPresetDocuments(apiId, { signal });
    let entries = await readPresetEntries(apiId, names, { signal, concurrency });
    if (entries.some(entry => entry?.missing)) {
        names = await listPresetDocuments(apiId, { signal });
        entries = await readPresetEntries(apiId, names, { signal, concurrency });
        assertNoMissing(entries);
    }
    return withoutMissing(entries);
}

/**
 * Lists all presets for `apiId`, eagerly hydrating only the matched
 * `selectedNames` and returning `{ name, _summary: true }` placeholders for
 * all remaining entries.
 *
 * @param {string} apiId
 * @param {string|string[]} [selectedNames]
 * @param {{ signal?: AbortSignal, concurrency?: number }} [options]
 * @returns {Promise<object[]>}
 */
export async function loadLazyPresetDocumentEntries(
    apiId,
    selectedNames = [],
    { signal, concurrency = BULK_RESOURCE_READ_CONCURRENCY, prefetchedNames } = {},
) {
    let names = Array.isArray(prefetchedNames)
        ? [...prefetchedNames]
        : await listPresetDocuments(apiId, { signal });
    let targets = resolveRequestedNamesWithoutFallback(names, selectedNames);
    let fetchedEntries = targets.length > 0
        ? await readPresetEntries(apiId, targets, { signal, concurrency })
        : [];
    if (fetchedEntries.some(entry => entry?.missing)) {
        names = await listPresetDocuments(apiId, { signal });
        targets = resolveRequestedNamesWithoutFallback(names, selectedNames);
        fetchedEntries = targets.length > 0
            ? await readPresetEntries(apiId, targets, { signal, concurrency })
            : [];
        assertNoMissing(fetchedEntries);
    }

    const hydratedByName = new Map();
    const invalidNames = new Set();
    for (let index = 0; index < targets.length; index += 1) {
        const entry = fetchedEntries[index];
        if (!entry) {
            invalidNames.add(targets[index]);
            continue;
        }
        if (!entry.missing) {
            const [stamped] = stampNamedDocuments([entry]);
            hydratedByName.set(entry.name, stamped);
        }
    }

    const result = [];
    for (const name of names) {
        if (invalidNames.has(name)) {
            continue;
        }
        if (hydratedByName.has(name)) {
            result.push(hydratedByName.get(name));
        } else {
            result.push({ name, _summary: true });
        }
    }
    return result;
}

export async function listThemeDirectory({ signal } = {}) {
    const query = await resourceQuery({}, { signal });
    const { value } = await readResourceJson(`/api/themes/list?${query}`, { signal });
    const names = Array.isArray(value?.names) ? value.names : [];
    const builtin = Array.isArray(value?.builtin) ? value.builtin : [];
    const user = Array.isArray(value?.user) ? value.user : [];
    return { names, builtin, user };
}

export async function readThemeDocument(name, { source, signal } = {}) {
    if (typeof name !== 'string' || !name) {
        return null;
    }
    const normalizedSource = (source === 'builtin' || source === 'user') ? source : undefined;
    try {
        const params = normalizedSource ? { name, source: normalizedSource } : { name };
        const query = await resourceQuery(params, { signal });
        const { value } = await readResourceJson(`/api/themes/get?${query}`, { signal });
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            const doc = typeof value.name === 'string' && value.name ? value : { ...value, name };
            if (normalizedSource) {
                return {
                    ...doc,
                    source: normalizedSource,
                    builtin: normalizedSource === 'builtin',
                };
            }
            return doc;
        }
        return null;
    } catch (error) {
        if (error?.status === 404) {
            return null;
        }
        if (isInvalidResource(error)) {
            warnInvalidResource(`themes document ${name}`, error);
            return null;
        }
        throw error;
    }
}

export async function loadAllThemeDocuments(directory = null, { signal, concurrency = BULK_RESOURCE_READ_CONCURRENCY } = {}) {
    const dir = directory && typeof directory === 'object'
        ? directory
        : await listThemeDirectory({ signal });
    const builtinNames = Array.isArray(dir.builtin) ? dir.builtin : [];
    const builtinSet = new Set(builtinNames);
    const rawUserNames = Array.isArray(dir.user) ? dir.user : [];
    const fallbackUserNames = Array.isArray(dir.names)
        ? dir.names.filter(name => !builtinSet.has(name))
        : [];
    const userNames = Array.from(new Set([...rawUserNames, ...fallbackUserNames]))
        .filter(name => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));
    const sortedBuiltinNames = Array.from(new Set(builtinNames))
        .filter(name => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));

    const tasks = [
        ...userNames.map(name => ({ name, source: 'user' })),
        ...sortedBuiltinNames.map(name => ({ name, source: 'builtin' })),
    ];
    if (tasks.length === 0) {
        return [];
    }

    const docs = await mapWithConcurrency(tasks, concurrency, async (task, _index, itemSignal) => {
        const doc = await readThemeDocument(task.name, { source: task.source, signal: itemSignal });
        if (!doc) {
            return null;
        }
        return {
            ...doc,
            name: typeof doc.name === 'string' && doc.name ? doc.name : task.name,
            source: task.source,
            builtin: task.source === 'builtin',
        };
    }, { signal, abortOnError: true });

    return docs
        .filter(Boolean)
        .sort((a, b) => a.name.localeCompare(b.name) || (a.source === 'user' ? -1 : 1));
}

export {
    invalidatePresetListResourceReads,
    invalidatePresetResourceReads,
    invalidateThemeResourceReads,
};

export async function listWorldInfoNames({ signal } = {}) {
    const query = await resourceQuery({}, { signal });
    const { value } = await readResourceJson(`/api/worldinfo/list?${query}`, { signal });
    return Array.isArray(value?.names) ? value.names : [];
}

export async function readWorldInfoDocument(name, { signal } = {}) {
    const query = await resourceQuery({ name }, { signal });
    const { value } = await readResourceJson(`/api/worldinfo/get?${query}`, { signal });
    return value;
}

export function stampNamedDocuments(entries) {
    return entries.map(({ name, doc }) => {
        if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
            return typeof doc.name === 'string' && doc.name ? doc : { ...doc, name };
        }
        return { name };
    });
}

/**
 * Resolves which preset name(s) from `names` should be eagerly hydrated
 * during bootstrap for one API.
 *
 * Accepts a single candidate string or an ordered candidate array. Returns the
 * first canonical match using tolerant case-insensitive lookup normalization.
 * When at least one candidate was provided but none exists on disk, falls back
 * to `[names[0]]` so startup hydrates the fallback preset selected by runtime.
 *
 * @param {string[]} names
 * @param {string|string[]|null|undefined} rawSelected
 * @returns {string[]}
 */
export function resolveBootstrapSelectedNames(names, rawSelected) {
    if (!Array.isArray(names) || names.length === 0) {
        return [];
    }
    const rawList = Array.isArray(rawSelected) ? rawSelected : [rawSelected];
    const candidates = rawList
        .map(candidate => (typeof candidate === 'string' ? candidate.trim() : ''))
        .filter(Boolean);
    if (candidates.length === 0) {
        return [];
    }
    for (const candidate of candidates) {
        const matched = findCanonicalNameInList(names, candidate, { caseInsensitive: true });
        if (matched) {
            return [matched];
        }
    }
    return [names[0]];
}

export async function loadPresetResources({
    selected = {},
    complete = false,
    skipNames = {},
    apiIds = PRESET_API_IDS,
    signal,
    concurrency = BULK_RESOURCE_READ_CONCURRENCY,
    prefetchedCatalog = null,
} = {}) {
    const requestedApis = Array.from(new Set(
        (Array.isArray(apiIds) ? apiIds : PRESET_API_IDS)
            .filter(apiId => Object.prototype.hasOwnProperty.call(PRESET_API_RESPONSE_KEYS, apiId)),
    ));
    if (requestedApis.length === 0) {
        return {};
    }

    const skippedByApi = new Map(
        requestedApis.map((apiId) => [apiId, new Set(Array.isArray(skipNames?.[apiId]) ? skipNames[apiId] : [])]),
    );

    const fetchEntriesForApis = async (targetApiIds, namesByApi) => {
        const entriesByApi = new Map();
        const tasks = [];
        for (const apiId of targetApiIds) {
            const skipped = skippedByApi.get(apiId);
            const names = namesByApi.get(apiId) || [];
            const selectedSet = complete
                ? null
                : new Set(resolveBootstrapSelectedNames(names, selected?.[apiId]));
            const entries = names.map((name, index) => {
                if ((!complete && !selectedSet.has(name)) || skipped.has(name)) {
                    return { name, body: null };
                }
                tasks.push({ apiId, index, name });
                return null;
            });
            entriesByApi.set(apiId, entries);
        }

        await mapWithConcurrency(tasks, concurrency, async (task, _index, itemSignal) => {
            const { apiId, index, name } = task;
            const entries = entriesByApi.get(apiId);
            try {
                const document = await readPresetDocument(apiId, name, { signal: itemSignal });
                entries[index] = { name, body: JSON.stringify(document) };
            } catch (error) {
                if (error?.status === 404) {
                    entries[index] = { name, missing: true };
                    return;
                }
                if (isInvalidResource(error)) {
                    warnInvalidResource(`preset ${apiId}/${name}`, error);
                    entries[index] = null;
                    return;
                }
                throw error;
            }
        }, { signal, abortOnError: true });

        return entriesByApi;
    };

    const namesByApi = new Map();
    const apisToList = [];
    for (const apiId of requestedApis) {
        const prefetched = prefetchedCatalog && typeof prefetchedCatalog === 'object'
            ? prefetchedCatalog[apiId]
            : null;
        if (Array.isArray(prefetched)) {
            namesByApi.set(apiId, [...prefetched]);
        } else {
            apisToList.push(apiId);
        }
    }
    if (apisToList.length > 0) {
        await mapWithConcurrency(apisToList, concurrency, async (apiId, _index, itemSignal) => {
            namesByApi.set(apiId, await listPresetDocuments(apiId, { signal: itemSignal }));
        }, { signal, abortOnError: true });
    }

    const entriesByApi = await fetchEntriesForApis(requestedApis, namesByApi);
    const missingApis = requestedApis.filter(apiId => entriesByApi.get(apiId).some(entry => entry?.missing));
    if (missingApis.length > 0) {
        const retryNamesByApi = new Map();
        await mapWithConcurrency(missingApis, concurrency, async (apiId, _index, itemSignal) => {
            retryNamesByApi.set(apiId, await listPresetDocuments(apiId, { signal: itemSignal }));
        }, { signal, abortOnError: true });
        const retriedByApi = await fetchEntriesForApis(missingApis, retryNamesByApi);
        for (const apiId of missingApis) {
            const retriedEntries = retriedByApi.get(apiId);
            assertNoMissing(retriedEntries);
            entriesByApi.set(apiId, retriedEntries);
        }
    }

    const result = {};
    for (const apiId of requestedApis) {
        const valid = withoutMissing(entriesByApi.get(apiId));
        const keys = PRESET_API_RESPONSE_KEYS[apiId];
        result[keys.bodies] = valid.map(entry => entry.body);
        result[keys.names] = valid.map(entry => entry.name);
    }

    return result;
}
