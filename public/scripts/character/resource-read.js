import {
    getCachedResourceAccount,
    getResourceResetEpoch,
    invalidateResourceReads,
    invalidateResourceReadsByPrefix,
    invalidateResourceReadsWhere,
    loadResourceBootstrap,
    readResourceJson,
    readResourceText,
} from '../resource-read.js';
import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from '../util/concurrent-map.js';
import { assembleRuntimeCharacter } from './runtime-projection.js';

const avatarReadGenerations = new Map();
let allCharactersGeneration = 0;

function abortError() {
    return new DOMException('The operation was aborted.', 'AbortError');
}

function assertAvatarGenerationCurrent(avatar, expectedGeneration, expectedEpoch, expectedAllGeneration) {
    if (getResourceResetEpoch() !== expectedEpoch
        || allCharactersGeneration !== expectedAllGeneration
        || (avatarReadGenerations.get(avatar) || 0) !== expectedGeneration) {
        throw abortError();
    }
}

function resourceError(code, resource, detail, extra = {}) {
    const error = new Error(detail || code);
    error.code = code;
    error.resource = resource;
    if (detail) error.detail = detail;
    Object.assign(error, extra);
    return error;
}

function urlFor(account, avatar, suffix) {
    const params = new URLSearchParams({ account, avatar });
    return `/api/characters/${suffix}?${params.toString()}`;
}

function groupedFieldsUrl(account, avatar) {
    const params = new URLSearchParams({ account, avatar, mode: 'grouped' });
    return `/api/characters/fields?${params.toString()}`;
}

function groupUrl(account, avatar, group) {
    const params = new URLSearchParams({ account, avatar, group });
    return `/api/characters/group?${params.toString()}`;
}

function fieldUrl(account, avatar, path) {
    const params = new URLSearchParams({ account, avatar, path });
    return `/api/characters/field?${params.toString()}`;
}

function metaUrl(account, avatar) {
    const params = new URLSearchParams({ account, avatar });
    return `/api/characters/meta?${params.toString()}`;
}

function validateCharacterMeta(value, url) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw resourceError('invalid_resource', url, 'Character runtime metadata must be an object.');
    }
    const { date_added, date_last_chat, chat_size } = value;
    if (typeof date_added !== 'number' || !Number.isFinite(date_added)
        || typeof date_last_chat !== 'number' || !Number.isFinite(date_last_chat)
        || typeof chat_size !== 'number' || !Number.isFinite(chat_size)) {
        throw resourceError('invalid_resource', url, 'Character runtime metadata is incomplete.');
    }
    return { date_added, date_last_chat, chat_size };
}

/**
 * Reads a complete character object from its lossless grouped source fields and
 * server runtime metadata in two round trips:
 * 1. Parallel `GET /api/characters/fields?mode=grouped` + `GET /api/characters/meta`
 * 2. Bounded-concurrency `GET /api/characters/group` + standalone `GET /api/characters/field` batch
 *
 * The raw JSON string is reconstructed byte-for-byte, then shared pure V2
 * normalization and runtime projection assemble the final object locally.
 *
 * @param {string} avatar
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<object>}
 */
async function loadCharacterResourceSnapshot(avatar, { signal, expectedGeneration, expectedEpoch, expectedAllGeneration } = {}) {
    assertAvatarGenerationCurrent(avatar, expectedGeneration, expectedEpoch, expectedAllGeneration);
    const { account } = await loadResourceBootstrap({ signal });
    assertAvatarGenerationCurrent(avatar, expectedGeneration, expectedEpoch, expectedAllGeneration);
    const directoryUrl = groupedFieldsUrl(account, avatar);
    const metaUrlValue = metaUrl(account, avatar);

    const round1Controller = new AbortController();
    const onExternalAbort = () => round1Controller.abort();
    if (signal) {
        if (signal.aborted) {
            round1Controller.abort();
        } else {
            signal.addEventListener('abort', onExternalAbort, { once: true });
        }
    }

    let rawLayout;
    let groups;
    let fields;
    let meta;
    try {
        const directoryPromise = readResourceJson(directoryUrl, { signal: round1Controller.signal, retryOnInvalidation: false })
            .then((directory) => {
                const nextRawLayout = directory.value?.rawLayout;
                const nextGroups = directory.value?.groups;
                const nextFields = directory.value?.fields;
                if (!Array.isArray(nextRawLayout) || !Array.isArray(nextGroups) || !Array.isArray(nextFields)) {
                    throw resourceError('invalid_resource', directoryUrl, 'Character field directory is incomplete.');
                }
                return { rawLayout: nextRawLayout, groups: nextGroups, fields: nextFields };
            })
            .catch((error) => {
                round1Controller.abort();
                throw error;
            });
        const metaPromise = readResourceJson(metaUrlValue, { signal: round1Controller.signal, retryOnInvalidation: false })
            .then((metaResult) => validateCharacterMeta(metaResult.value, metaUrlValue))
            .catch((error) => {
                round1Controller.abort();
                throw error;
            });
        const [validatedDirectory, validatedMeta] = await Promise.all([directoryPromise, metaPromise]);
        rawLayout = validatedDirectory.rawLayout;
        groups = validatedDirectory.groups;
        fields = validatedDirectory.fields;
        meta = validatedMeta;
    } finally {
        signal?.removeEventListener('abort', onExternalAbort);
    }
    assertAvatarGenerationCurrent(avatar, expectedGeneration, expectedEpoch, expectedAllGeneration);

    const tasks = [
        ...groups.map((group) => ({ kind: 'group', entry: group })),
        ...fields.map((field) => ({ kind: 'field', entry: field })),
    ];

    const values = new Map();
    await mapWithConcurrency(tasks, BULK_RESOURCE_READ_CONCURRENCY, async (task, _index, itemSignal) => {
        if (task.kind === 'group') {
            const group = task.entry;
            if (typeof group?.id !== 'string' || typeof group?.etag !== 'string') {
                throw resourceError('invalid_resource', directoryUrl, 'Character group entry is invalid.');
            }
            const url = groupUrl(account, avatar, group.id);
            let result;
            try {
                result = await readResourceText(url, { signal: itemSignal, retryOnInvalidation: false });
            } catch (error) {
                if (error?.status === 404) {
                    throw resourceError('read_conflict', url, 'Character group disappeared after the directory was read.', {
                        group: group.id,
                        expected: group.etag,
                        actual: null,
                    });
                }
                throw error;
            }
            if (result.etag !== group.etag) {
                throw resourceError('read_conflict', url, 'Character group validator does not match the directory.', {
                    group: group.id,
                    expected: group.etag,
                    actual: result.etag,
                });
            }
            let payload;
            try {
                payload = JSON.parse(result.text);
            } catch {
                throw resourceError('invalid_resource', url, 'Character group body is not valid JSON.');
            }
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)
                || payload.group !== group.id
                || !payload.fields || typeof payload.fields !== 'object' || Array.isArray(payload.fields)) {
                throw resourceError('invalid_resource', url, 'Character group payload is invalid.');
            }
            for (const [fieldPath, rawSlice] of Object.entries(payload.fields)) {
                if (typeof rawSlice !== 'string') {
                    throw resourceError('invalid_resource', url, `Character group field ${fieldPath} must be a raw JSON string.`);
                }
                values.set(fieldPath, rawSlice);
            }
            return;
        }

        const field = task.entry;
        if (typeof field?.path !== 'string' || typeof field?.etag !== 'string') {
            throw resourceError('invalid_resource', directoryUrl, 'Character field entry is invalid.');
        }
        const url = fieldUrl(account, avatar, field.path);
        let result;
        try {
            result = await readResourceText(url, { signal: itemSignal, retryOnInvalidation: false });
        } catch (error) {
            if (error?.status === 404) {
                throw resourceError('read_conflict', url, 'Character field disappeared after the directory was read.', {
                    path: field.path,
                    expected: field.etag,
                    actual: null,
                });
            }
            throw error;
        }
        if (result.etag !== field.etag) {
            throw resourceError('read_conflict', url, 'Character field validator does not match the directory.', {
                path: field.path,
                expected: field.etag,
                actual: result.etag,
            });
        }
        values.set(field.path, result.text);
    }, { signal, abortOnError: true });
    assertAvatarGenerationCurrent(avatar, expectedGeneration, expectedEpoch, expectedAllGeneration);

    const raw = rawLayout.map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.path === 'string' && values.has(part.path)) {
            return values.get(part.path);
        }
        throw resourceError('read_conflict', directoryUrl, `Character layout field ${part?.path ?? '<unknown>'} is missing.`);
    }).join('');

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw resourceError('invalid_resource', directoryUrl, `Character source is not valid JSON: ${error.message}`);
    }

    return assembleRuntimeCharacter({ parsed, raw, avatar, meta });
}

export async function loadCharacterResource(avatar, { signal } = {}) {
    const expectedEpoch = getResourceResetEpoch();
    const expectedAllGeneration = allCharactersGeneration;
    const expectedGeneration = avatarReadGenerations.get(avatar) || 0;
    try {
        return await loadCharacterResourceSnapshot(avatar, { signal, expectedGeneration, expectedEpoch, expectedAllGeneration });
    } catch (error) {
        if (error?.code !== 'read_conflict'
            || signal?.aborted
            || getResourceResetEpoch() !== expectedEpoch
            || allCharactersGeneration !== expectedAllGeneration
            || (avatarReadGenerations.get(avatar) || 0) !== expectedGeneration) {
            throw error;
        }
        return await loadCharacterResourceSnapshot(avatar, { signal, expectedGeneration, expectedEpoch, expectedAllGeneration });
    }
}

/**
 * Invalidates all in-flight character resource reads across every avatar
 * (e.g. after a workspace-wide sync or restore).
 */
export function invalidateAllCharacterResources() {
    allCharactersGeneration += 1;
    for (const [avatar, generation] of avatarReadGenerations.entries()) {
        avatarReadGenerations.set(avatar, generation + 1);
    }
    invalidateResourceReadsByPrefix('/api/characters/');
}

/**
 * Invalidates in-flight directory/meta/group/field reads for one card after a
 * local save. The browser cache itself is revalidated by the server.
 */
export async function invalidateCharacterResource(avatar) {
    if (typeof avatar !== 'string' || !avatar) {
        return;
    }
    avatarReadGenerations.set(avatar, (avatarReadGenerations.get(avatar) || 0) + 1);
    const account = getCachedResourceAccount();
    if (account) {
        invalidateResourceReads([
            groupedFieldsUrl(account, avatar),
            metaUrl(account, avatar),
        ]);
        invalidateResourceReadsByPrefix(urlFor(account, avatar, 'group'));
        invalidateResourceReadsByPrefix(urlFor(account, avatar, 'field'));
        return;
    }
    invalidateResourceReadsWhere((url) => {
        if (!url.startsWith('/api/characters/')) {
            return false;
        }
        const queryIndex = url.indexOf('?');
        if (queryIndex === -1) {
            return false;
        }
        const params = new URLSearchParams(url.slice(queryIndex + 1));
        return params.get('avatar') === avatar;
    });
}
