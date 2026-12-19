import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import _ from 'lodash';
import { normalizeLookupText } from '../util.js';
import {
    getChatRepo,
    getSettingsRepo,
    getStorageEngine,
    getWorldInfoRepo,
} from '../storage/index.js';
import { getCharacterMetadataIndex } from '../characters/cache.js';
import { withCharacterFileLocks } from '../characters/locks.js';
import { mergeCharacterAttributes } from '../characters/service.js';
import {
    ConflictError,
    PatchTestFailedError,
    PatchMissingParentError,
    UnsupportedPatchOpError,
    StorageReadOnlyError,
    InvalidArgumentError,
    NotFoundError,
} from '../storage/errors.js';
import { assertSafeRepoName, stripJsonlExt } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import {
    resolveWorldIdentityKey,
    withCompositeWorldMutation,
    withWorldReferenceOperation,
} from '../storage/world-reference-coordination.js';
import { rollbackStagedTrashEntry, stageTrashEntry } from '../trash/service.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';
import { assertWorldNotBound } from '../character-world-ownership.js';
import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';

/**
 * Coerces a corrupt `entries` array — `[null, null, ..., {uid:66,...}]`, a shape
 * legacy SillyTavern saves left behind on some books — back into the documented
 * uid-keyed object form. Null and non-object slots are dropped; surviving
 * entries are re-keyed by their own `uid` (falling back to the array index when
 * the entry has no usable uid). Returns the new file object plus a `changed`
 * flag so the caller can decide whether to write the normalized shape back to
 * disk and avoid hitting this hot path again next read.
 *
 * Also heals `originalData.entries` items left behind by `convertCharacterBook`:
 * those carry only `id` (the V2/V3 character_book spec field), but the client
 * delete/update helpers look up by `uid`. The mismatch means deleted entries
 * silently linger in `originalData`, and when the user later exports the world
 * the ghost entries ship along.
 *
 * @param {unknown} file
 * @returns {{ file: object, changed: boolean }}
 */
export function normalizeWorldInfoFile(file) {
    if (!_.isObjectLike(file) || Array.isArray(file)) {
        return { file, changed: false };
    }

    let workingFile = file;
    let changed = false;

    if (Array.isArray(workingFile.entries)) {
        const fixedEntries = {};
        workingFile.entries.forEach((entry, index) => {
            if (!_.isObjectLike(entry) || Array.isArray(entry)) return;
            const rawUid = entry.uid;
            const numericUid = Number(rawUid);
            const uid = Number.isFinite(numericUid) ? numericUid : index;
            fixedEntries[String(uid)] = { ...entry, uid };
        });
        workingFile = { ...workingFile, entries: fixedEntries };
        changed = true;
    }

    const originalEntries = workingFile.originalData?.entries;
    if (Array.isArray(originalEntries) && originalEntries.some((e) => _.isObjectLike(e) && e?.uid === undefined)) {
        const fixedOriginal = originalEntries.map((entry, index) => {
            if (!_.isObjectLike(entry) || Array.isArray(entry)) return entry;
            if (entry.uid !== undefined) return entry;
            const fallbackUid = entry.id !== undefined ? entry.id : index;
            return { ...entry, uid: fallbackUid };
        });
        workingFile = {
            ...workingFile,
            originalData: { ...workingFile.originalData, entries: fixedOriginal },
        };
        changed = true;
    }

    // Sweep orphans: originalData entries whose uid no longer exists in the
    // live `entries` map are leftover from pre-fix deletes that only touched
    // `entries`. Drop them so the next export does not ship ghost entries.
    // Skipped when the live `entries` map is empty — keeping originalData
    // intact protects books that legitimately use it as a snapshot.
    const liveEntries = workingFile.entries;
    const sweepableOriginal = workingFile.originalData?.entries;
    if (Array.isArray(sweepableOriginal)
        && _.isObjectLike(liveEntries) && !Array.isArray(liveEntries)
        && Object.keys(liveEntries).length > 0) {
        const liveUids = new Set(Object.keys(liveEntries));
        const surviving = sweepableOriginal.filter((entry) => {
            if (!_.isObjectLike(entry) || Array.isArray(entry)) return true;
            const uid = entry.uid;
            if (uid === undefined) return true;
            return liveUids.has(String(uid));
        });
        if (surviving.length !== sweepableOriginal.length) {
            workingFile = {
                ...workingFile,
                originalData: { ...workingFile.originalData, entries: surviving },
            };
            changed = true;
        }
    }

    return { file: workingFile, changed };
}

/**
 * Reads a world info file and repairs the array-form `entries` corruption in
 * place if found. Repair writes are best-effort: read-only mode and write
 * failures fall back to returning the in-memory normalized object so the read
 * still succeeds.
 *
 * @param {ReturnType<typeof getWorldInfoRepo>} repo
 * @param {string} handle
 * @param {string} name
 * @returns {Promise<object | null>}
 */
async function getNormalizedWorldInfoFile(repo, handle, name) {
    const file = await repo.get(handle, name);
    const { file: normalized, changed } = normalizeWorldInfoFile(file);
    if (changed) {
        try {
            await repo.save(handle, name, normalized);
        } catch (err) {
            if (!(err instanceof StorageReadOnlyError)) {
                console.warn(`World info ${name}: normalize-on-read save failed`, err);
            }
        }
    }
    return normalized;
}

/**
 * Reads a World Info file and returns its contents
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} worldInfoName Name of the World Info file
 * @param {boolean} allowDummy If true, returns an empty object if the file doesn't exist
 * @returns {object} World Info file contents
 */
export function readWorldInfoFile(directories, worldInfoName, allowDummy) {
    const dummyObject = allowDummy ? { entries: {} } : null;

    if (!worldInfoName) {
        return dummyObject;
    }

    const filename = resolveWorldInfoFilename(directories.worlds, worldInfoName);
    const pathToWorldInfo = path.join(directories.worlds, filename);

    if (!fs.existsSync(pathToWorldInfo)) {
        console.error(`World info file ${filename} doesn't exist.`);
        return dummyObject;
    }

    const worldInfoText = fs.readFileSync(pathToWorldInfo, 'utf8');
    const worldInfo = JSON.parse(worldInfoText);
    return worldInfo;
}

/**
 * Builds a world info filename from an uploaded filename while trimming invisible
 * whitespace from the basename so imports do not create hard-to-address files.
 * @param {string} originalName
 * @returns {string}
 */
export function sanitizeImportedWorldInfoFilename(originalName) {
    const parsed = path.parse(sanitize(String(originalName || '')));
    const baseName = String(parsed.name || '').trim();
    return baseName ? `${baseName}.json` : '';
}

/**
 * Finds the raw filename for a world info entry while comparing names with tolerant lookup rules.
 * The matched filename is returned exactly as it exists on disk.
 * @param {string[]} filenames
 * @param {string} worldInfoName
 * @returns {string}
 */
export function findMatchingWorldInfoFilename(filenames, worldInfoName) {
    const requested = String(worldInfoName || '').trim();
    if (!requested || !Array.isArray(filenames)) {
        return '';
    }

    const exactMatch = filenames.find((file) => path.parse(file).name === requested);
    if (exactMatch) {
        return exactMatch;
    }

    const normalizedRequested = normalizeLookupText(requested);
    if (!normalizedRequested) {
        return '';
    }

    return filenames.find((file) => normalizeLookupText(path.parse(file).name) === normalizedRequested) || '';
}

/**
 * Resolves a world info filename from a display name.
 * Falls back to tolerant matching so emoji variation selectors do not break lookups.
 * @param {string} directory
 * @param {string} worldInfoName
 * @returns {string}
 */
export function resolveWorldInfoFilename(directory, worldInfoName) {
    const requested = String(worldInfoName || '').trim();
    const exactFilename = sanitize(`${requested}.json`);
    const exactPath = path.join(directory, exactFilename);
    if (requested && fs.existsSync(exactPath)) {
        return exactFilename;
    }

    const jsonFiles = fs.readdirSync(directory)
        .filter(file => path.extname(file).toLowerCase() === '.json');
    return findMatchingWorldInfoFilename(jsonFiles, requested) || exactFilename;
}

export const router = express.Router();

function formatWorldInfoDirectoryItems(entries) {
    return entries.map(({ key, name, extensions }) => ({
        file_id: key.name,
        name,
        extensions,
    }));
}

export async function getWorldInfoListWithMetadata(handle) {
    const entries = await getWorldInfoRepo().list(handle);
    const items = formatWorldInfoDirectoryItems(entries);
    const names = items
        .map((item) => item.file_id)
        .filter((name) => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));
    return { names, items };
}

router.get('/list', async (request, response) => {
    try {
        const handle = request.user.profile.handle;
        if (request.query?.includeMetadata === 'true') {
            const value = await getWorldInfoListWithMetadata(handle);
            return sendJsonResource(request, response, {
                resource: 'world-list:meta',
                value,
            });
        }
        const names = await getWorldInfoRepo().listNames(handle);
        return sendJsonResource(request, response, {
            resource: 'world-list',
            value: { names },
        });
    } catch (error) {
        console.error('Error reading World Info names:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: 'world-list',
            detail: 'Failed to read the World Info directory.',
            status: 500,
        });
    }
});

router.get('/get', async (request, response) => {
    const requested = String(request.query?.name || '').trim();
    if (!requested) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'world',
            detail: 'Expected a World Info name.',
            status: 400,
        });
    }
    const repo = getWorldInfoRepo();
    const handle = request.user.profile.handle;
    try {
        const result = await repo.read(handle, requested);
        if (!result.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `world:${requested}`,
                detail: 'World Info does not exist.',
                status: 404,
            });
        }
        const canonical = result.canonical || requested;
        if (!result.valid) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: `world:${canonical}`,
                detail: 'World Info is not a valid JSON object.',
                status: 422,
            });
        }
        const cacheEntry = result.cacheEntry ?? null;
        let file = result.value;
        let useCacheEntry = cacheEntry;
        if (!cacheEntry?.derived?.get('normalized:clean')) {
            const { file: normalized, changed } = normalizeWorldInfoFile(file);
            file = normalized;
            if (changed) {
                useCacheEntry = null;
                try {
                    await repo.save(handle, canonical, normalized);
                } catch (err) {
                    if (!(err instanceof StorageReadOnlyError)) {
                        console.warn(`World info ${canonical}: normalize-on-read save failed`, err);
                    }
                }
            } else {
                cacheEntry?.derived?.set('normalized:clean', true);
            }
        }
        return sendJsonResource(request, response, {
            resource: `world:${canonical}`,
            value: file,
            cacheEntry: useCacheEntry,
        });
    } catch (error) {
        console.error('Error reading World Info:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `world:${requested}`,
            detail: 'Failed to read World Info.',
            status: 500,
        });
    }
});

router.post('/list', async (request, response) => {
    try {
        const items = await getWorldInfoRepo().list(request.user.profile.handle);
        return response.send(formatWorldInfoDirectoryItems(items));
    } catch (err) {
        console.error('Error reading World Info directory:', err);
        return response.sendStatus(500);
    }
});

router.post('/list-lite', async (request, response) => {
    try {
        const names = await getWorldInfoRepo().listNames(request.user.profile.handle);
        return response.send({ names });
    } catch (err) {
        console.error('Error reading World Info names:', err);
        return response.sendStatus(500);
    }
});

router.post('/get', async (request, response) => {
    if (!request.body?.name) {
        return response.sendStatus(400);
    }

    const repo = getWorldInfoRepo();
    const handle = request.user.profile.handle;
    const canonical = await repo.resolveName(handle, request.body.name);
    if (canonical == null) {
        // File truly missing — legacy readWorldInfoFile(..., allowDummy=true) returned {entries:{}}.
        return response.send({ entries: {} });
    }
    const file = await getNormalizedWorldInfoFile(repo, handle, request.body.name);
    // file === null here means parse failure / corrupt JSON / non-object root.
    // Legacy 500'd via uncaught JSON.parse throw. Returning null is strictly safer:
    // the frontend already filters via isPlainObject and treats null as "skip" rather
    // than overwriting the user's data with an empty world.
    return response.send(file);
});

router.post('/get-batch', async (request, response) => {
    const names = [...new Set((Array.isArray(request.body?.names) ? request.body.names : [])
        .map((name) => String(name || '').trim())
        .filter(Boolean))];

    if (!names.length) {
        return response.send({ data: {} });
    }

    const repo = getWorldInfoRepo();
    const handle = request.user.profile.handle;
    const data = {};
    for (const name of names) {
        const canonical = await repo.resolveName(handle, name);
        if (canonical == null) {
            // Missing — match allowDummy=true semantics.
            data[name] = { entries: {} };
        } else {
            const file = await getNormalizedWorldInfoFile(repo, handle, name);
            // null means corrupt; the frontend's isPlainObject filter handles it.
            data[name] = file;
        }
    }

    return response.send({ data });
});

router.post('/delete', async (request, response) => {
    if (!request.body?.name) {
        return response.sendStatus(400);
    }

    try {
        const { expectedVersion, onlyIfUnbound } = request.body;
        if (expectedVersion !== undefined && (typeof expectedVersion !== 'string' || !expectedVersion)) {
            return response.status(400).send({ error: 'expectedVersion must identify the original world book save' });
        }
        if (onlyIfUnbound !== undefined && typeof onlyIfUnbound !== 'boolean') {
            return response.status(400).send({ error: 'onlyIfUnbound must be a boolean' });
        }
        const deleted = await getWorldInfoRepo().delete(request.user.profile.handle, request.body.name, {
            expectedVersion,
            beforeDelete: onlyIfUnbound ? async resolveName => assertWorldNotBound(request.user.directories.characters, request.body.name, undefined, await getSettingsRepo().get(request.user.profile.handle), resolveName) : undefined,
        });
        if (!deleted) {
            return response.status(404).send({ code: 'world_missing', resourceState: 'missing' });
        }

        return response.sendStatus(200);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        let resourceState;
        try {
            const repo = getWorldInfoRepo();
            const handle = request.user.profile.handle;
            const exists = Object.hasOwn(error, 'worldDeletionExists')
                ? await error.worldDeletionExists()
                : await repo.exists(handle, request.body.name);
            resourceState = exists ? 'present' : 'missing';
        } catch (inspectionError) {
            console.error(`Cannot determine deletion state for World Info '${request.body.name}':`, inspectionError);
            resourceState = 'unknown';
        }
        if (error instanceof ConflictError) return response.status(409).send({ code: error.code, details: error.details, resourceState });
        console.error(`Error deleting World Info '${request.body.name}':`, error);
        return response.status(500).send({ code: 'world_delete_failed', resourceState });
    }
});

router.post('/import', async (request, response) => {
    if (!request.file) return response.sendStatus(400);

    const pathToUpload = request.file.path || (request.file.destination && request.file.filename
        ? path.join(request.file.destination, request.file.filename)
        : null);

    try {
        const filename = sanitizeImportedWorldInfoFilename(request.file.originalname);

        let fileContents = null;

        if (request.body.convertedData) {
            fileContents = request.body.convertedData;
        } else {
            fileContents = fs.readFileSync(pathToUpload, 'utf8');
        }

        let worldContent;
        try {
            worldContent = JSON.parse(fileContents);
        } catch (err) {
            return response.status(400).send('Is not a valid world info file');
        }
        if (!_.isObjectLike(worldContent) || Array.isArray(worldContent)) {
            return response.status(400).send('Is not a valid world info file');
        }
        // Coerce array-form `entries` (each entry carries its own `uid` inline)
        // into the documented uid-keyed object form. Some legacy authors and
        // merge tooling serialize world books this way; upstream ST's /import
        // accepts them and the frontend renders array-form entries fine. We
        // normalize here so the on-disk shape stays consistent with the rest
        // of the codebase (see normalizeWorldInfoFile — same coercion runs on
        // /get and /get-batch reads).
        const { file: normalizedContent } = normalizeWorldInfoFile(worldContent);
        if (!_.isObjectLike(normalizedContent.entries) || Array.isArray(normalizedContent.entries)) {
            return response.status(400).send('Is not a valid world info file');
        }
        worldContent = normalizedContent;

        const worldName = path.parse(filename).name;
        if (!worldName) {
            return response.status(400).send('World file must have a name');
        }
        let safeWorldName;
        try {
            safeWorldName = assertSafeRepoName(worldName);
        } catch (err) {
            if (err instanceof InvalidArgumentError) {
                return response.status(400).send({ error: err.message });
            }
            throw err;
        }

        try {
            await getWorldInfoRepo().save(request.user.profile.handle, safeWorldName, worldContent);
        } catch (err) {
            if (err instanceof StorageReadOnlyError) {
                return response.status(503).send({ error: 'storage_read_only', message: err.message });
            }
            console.error('Error importing world info:', err);
            return response.sendStatus(500);
        }
        return response.send({ name: safeWorldName });
    } finally {
        if (pathToUpload) {
            try {
                fs.rmSync(pathToUpload, { force: true });
            } catch (cleanupErr) {
                console.warn('Failed to clean up uploaded world info file:', pathToUpload, cleanupErr);
            }
        }
    }
});

router.post('/edit', async (request, response) => {
    if (!request.body) {
        return response.sendStatus(400);
    }

    if (!request.body.name) {
        return response.status(400).send('World file must have a name');
    }

    if (!_.isObjectLike(request.body.data) || Array.isArray(request.body.data)) {
        return response.status(400).send('Is not a valid world info file');
    }
    // Match /import: array-form `entries` (each entry inlines its own uid)
    // is a legitimate legacy shape produced by third-party merge tools.
    // Coerce back to the uid-keyed object form before persisting so the
    // saved shape stays consistent with normalizeWorldInfoFile's read-side
    // repair.
    const { file: normalizedData } = normalizeWorldInfoFile(request.body.data);
    if (!_.isObjectLike(normalizedData.entries) || Array.isArray(normalizedData.entries)) {
        return response.status(400).send('Is not a valid world info file');
    }

    let safeName;
    try {
        safeName = assertSafeRepoName(request.body.name);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        throw err;
    }

    try {
        const version = await getWorldInfoRepo().save(request.user.profile.handle, safeName, normalizedData);
        response.setHeader('X-World-Version', version);
        return response.send({ ok: true });
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: err.message });
        }
        console.error('Error editing world info:', err);
        return response.sendStatus(500);
    }
});

router.post('/patch', async (request, response) => {
    try {
        const worldInfoName = String(request.body?.name || '').trim();
        if (!worldInfoName) {
            return response.status(400).send({ error: 'World file must have a name' });
        }

        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (_.isObjectLike(request.body?.operations)
                ? [request.body.operations]
                : (_.isObjectLike(request.body?.operation) ? [request.body.operation] : []));

        if (operations.length === 0) {
            return response.status(400).send({ error: 'No world info patch operations found. Expected body.operations or body.operation.' });
        }

        await getWorldInfoRepo().patch(request.user.profile.handle, worldInfoName, operations);
        return response.send({ ok: true, applied: operations.length });
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
            return response.status(409).send({ error: 'World info patch test conflict.', code: 'patch_test_failed', details: String(error?.message || '') });
        }
        if (error instanceof InvalidArgumentError) {
            return response.status(400).send({ error: error.message });
        }
        if (error instanceof UnsupportedPatchOpError) {
            return response.status(400).send({ error: 'Invalid world info patch payload.', code: 'patch_payload_invalid', details: String(error?.message || '') });
        }
        console.error('Error patching world info:', error);
        return response.status(500).send({ error: 'Failed to patch world info.' });
    }
});

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonRecord(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function encodeJsonPointerSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

function assertSafeLookupSegment(raw, fieldName) {
    if (typeof raw !== 'string') {
        throw new InvalidArgumentError(`${fieldName} must be a non-empty string.`);
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
        throw new InvalidArgumentError(`Invalid ${fieldName}.`);
    }
    return trimmed;
}

function parseActiveChatRef(rawActiveChat) {
    if (rawActiveChat === undefined || rawActiveChat === null) {
        return null;
    }
    if (!isPlainRecord(rawActiveChat)) {
        throw new InvalidArgumentError('activeChat must be an object.');
    }
    const isGroup = rawActiveChat.isGroup ?? rawActiveChat.is_group ?? false;
    if (typeof isGroup !== 'boolean') {
        throw new InvalidArgumentError('activeChat.isGroup must be a boolean.');
    }
    const chatFileRaw = rawActiveChat.chatFile ?? rawActiveChat.chat_file ?? rawActiveChat.fileName ?? rawActiveChat.file_name;
    const chatName = stripJsonlExt(chatFileRaw);
    if (!chatName || chatName === '.' || chatName === '..' || /[/\\\x00]/.test(chatName)) {
        throw new InvalidArgumentError('activeChat.chatFile is required.');
    }
    if (isGroup) {
        const groupId = assertSafeLookupSegment(rawActiveChat.groupId ?? rawActiveChat.group_id ?? '', 'activeChat.groupId');
        return { isGroup: true, charDir: '', chatName, repoOptions: { isGroup: true, groupId } };
    }
    const rawCharDir = rawActiveChat.charDir ?? rawActiveChat.char_dir ?? String(rawActiveChat.avatarUrl ?? rawActiveChat.avatar_url ?? '').replace(/\.png$/i, '');
    const charDir = assertSafeLookupSegment(rawCharDir, 'activeChat.avatarUrl');
    return { isGroup: false, charDir, chatName, repoOptions: { isGroup: false } };
}

function getWorldSettingsContainers(liveSettings) {
    const containers = [];
    if (isPlainRecord(liveSettings?.world_info_settings?.world_info)) {
        containers.push({
            basePath: '/world_info_settings/world_info',
            container: liveSettings.world_info_settings.world_info,
        });
    }
    if (isPlainRecord(liveSettings?.world_info)) {
        containers.push({
            basePath: '/world_info',
            container: liveSettings.world_info,
        });
    }
    return containers;
}

async function buildWorldRenameSettingsOps(liveSettings, { oldIdentityKey, newName, resolveName }) {
    if (!isPlainRecord(liveSettings) || oldIdentityKey === null) {
        return [];
    }
    const operations = [];
    const matchesOldWorld = async (candidate) => {
        if (typeof candidate !== 'string' || !candidate.trim()) {
            return false;
        }
        return (await resolveWorldIdentityKey(resolveName, candidate)) === oldIdentityKey;
    };

    const replaceBookList = async (list) => {
        let changed = false;
        const next = [];
        const seen = new Set();
        for (const item of list) {
            let value = item;
            if (await matchesOldWorld(item)) {
                value = newName;
                changed = true;
            }
            if (typeof value === 'string') {
                if (!seen.has(value)) {
                    seen.add(value);
                    next.push(value);
                }
            } else {
                next.push(value);
            }
        }
        return { changed, next };
    };

    for (const { basePath, container } of getWorldSettingsContainers(liveSettings)) {
        if (Array.isArray(container.charLore)) {
            for (let idx = 0; idx < container.charLore.length; idx++) {
                const entry = container.charLore[idx];
                if (!isPlainRecord(entry) || !Array.isArray(entry.extraBooks)) {
                    continue;
                }
                const { changed, next } = await replaceBookList(entry.extraBooks);
                if (changed) {
                    operations.push({
                        op: 'replace',
                        path: `${basePath}/charLore/${idx}/extraBooks`,
                        value: next,
                    });
                }
            }
        }
        for (const arrayField of ['globalSelect', 'pinnedWorlds']) {
            const list = container[arrayField];
            if (!Array.isArray(list)) {
                continue;
            }
            const { changed, next } = await replaceBookList(list);
            if (changed) {
                operations.push({
                    op: 'replace',
                    path: `${basePath}/${arrayField}`,
                    value: next,
                });
            }
        }
    }

    if (isPlainRecord(liveSettings.power_user)) {
        const globalPersonaLore = liveSettings.power_user.persona_description_lorebook;
        if (typeof globalPersonaLore === 'string' && await matchesOldWorld(globalPersonaLore)) {
            operations.push({
                op: 'replace',
                path: '/power_user/persona_description_lorebook',
                value: newName,
            });
        }
        const personaDescriptions = liveSettings.power_user.persona_descriptions;
        if (isPlainRecord(personaDescriptions)) {
            for (const [personaKey, descriptor] of Object.entries(personaDescriptions)) {
                if (isPlainRecord(descriptor) && typeof descriptor.lorebook === 'string' && await matchesOldWorld(descriptor.lorebook)) {
                    operations.push({
                        op: 'replace',
                        path: `/power_user/persona_descriptions/${encodeJsonPointerSegment(personaKey)}/lorebook`,
                        value: newName,
                    });
                }
            }
        }
    }

    return operations;
}

async function buildWorldDeleteSettingsPlan(liveSettings, { deletedWorldIdentityKeys, resolveName }) {
    if (!isPlainRecord(liveSettings) || deletedWorldIdentityKeys.size === 0) {
        return { operations: [], rollbackRules: [] };
    }
    const operations = [];
    const rollbackRules = [];

    const isDeletedWorldRef = async (candidate) => {
        if (typeof candidate !== 'string' || !candidate.trim()) {
            return false;
        }
        const identity = await resolveWorldIdentityKey(resolveName, candidate);
        return identity !== null && deletedWorldIdentityKeys.has(identity);
    };

    for (const { basePath, container } of getWorldSettingsContainers(liveSettings)) {
        if (Array.isArray(container.charLore)) {
            const charLoreOps = [];
            const charLoreRollback = [];
            for (let idx = 0; idx < container.charLore.length; idx++) {
                const entry = container.charLore[idx];
                if (!isPlainRecord(entry) || !Array.isArray(entry.extraBooks)) {
                    continue;
                }
                const kept = [];
                const removed = [];
                for (const book of entry.extraBooks) {
                    if (await isDeletedWorldRef(book)) {
                        removed.push(book);
                    } else {
                        kept.push(book);
                    }
                }
                if (removed.length > 0) {
                    if (kept.length === 0) {
                        charLoreOps.push({ op: 'remove', path: `${basePath}/charLore/${idx}` });
                        charLoreRollback.push({
                            type: 'array_item',
                            path: `${basePath}/charLore`,
                            index: idx,
                            matchBy: 'name',
                            mergeArrayField: 'extraBooks',
                            value: cloneJsonRecord(entry),
                        });
                    } else {
                        charLoreOps.push({
                            op: 'replace',
                            path: `${basePath}/charLore/${idx}/extraBooks`,
                            value: cloneJsonRecord(kept),
                        });
                        charLoreRollback.push({
                            type: 'array_item',
                            path: `${basePath}/charLore`,
                            index: idx,
                            matchBy: 'name',
                            mergeArrayField: 'extraBooks',
                            mergeValue: cloneJsonRecord(removed),
                            value: { name: entry.name, extraBooks: cloneJsonRecord(removed) },
                        });
                    }
                }
            }
            for (let i = charLoreOps.length - 1; i >= 0; i--) {
                operations.push(charLoreOps[i]);
            }
            rollbackRules.push(...charLoreRollback);
        }

        for (const arrayField of ['globalSelect', 'pinnedWorlds']) {
            const list = container[arrayField];
            if (!Array.isArray(list)) {
                continue;
            }
            const matches = [];
            for (let idx = 0; idx < list.length; idx++) {
                if (await isDeletedWorldRef(list[idx])) {
                    matches.push({ idx, value: list[idx] });
                }
            }
            for (let i = matches.length - 1; i >= 0; i--) {
                operations.push({ op: 'remove', path: `${basePath}/${arrayField}/${matches[i].idx}` });
            }
            for (const match of matches) {
                rollbackRules.push({
                    type: 'array_item',
                    path: `${basePath}/${arrayField}`,
                    index: match.idx,
                    value: cloneJsonRecord(match.value),
                });
            }
        }
    }

    if (isPlainRecord(liveSettings.power_user)) {
        const globalPersonaLore = liveSettings.power_user.persona_description_lorebook;
        if (typeof globalPersonaLore === 'string' && await isDeletedWorldRef(globalPersonaLore)) {
            operations.push({ op: 'replace', path: '/power_user/persona_description_lorebook', value: '' });
            rollbackRules.push({
                type: 'conditional_scalar',
                path: '/power_user/persona_description_lorebook',
                value: globalPersonaLore,
                whenAbsentOrEmpty: true,
            });
        }
        const personaDescriptions = liveSettings.power_user.persona_descriptions;
        if (isPlainRecord(personaDescriptions)) {
            for (const [personaKey, descriptor] of Object.entries(personaDescriptions)) {
                if (isPlainRecord(descriptor) && typeof descriptor.lorebook === 'string' && await isDeletedWorldRef(descriptor.lorebook)) {
                    const pointer = `/power_user/persona_descriptions/${encodeJsonPointerSegment(personaKey)}/lorebook`;
                    operations.push({ op: 'replace', path: pointer, value: '' });
                    rollbackRules.push({
                        type: 'conditional_scalar',
                        path: pointer,
                        value: descriptor.lorebook,
                        whenAbsentOrEmpty: true,
                        onlyIfParentExists: true,
                    });
                }
            }
        }
    }

    return { operations, rollbackRules };
}

function sendWorldLifecycleError(response, error, logLabel) {
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    if (error instanceof ConflictError) {
        return response.status(409).send({ code: error.code, details: error.details, error: error.message });
    }
    if (error instanceof TrashConflictError) {
        return response.status(409).send({
            code: error.code || 'restore_collision',
            conflicts: error.details?.conflicts,
            error: error.message,
        });
    }
    if (error instanceof NotFoundError) {
        return response.status(404).send({ code: 'not_found', error: error.message });
    }
    if (error instanceof InvalidArgumentError || error instanceof TrashValidationError) {
        return response.status(400).send({ code: 'invalid_args', error: error.message });
    }
    if (error?.statusCode && error?.code) {
        return response.status(error.statusCode).send({ code: error.code, error: error.message });
    }
    console.error(logLabel, error);
    return response.status(500).send({ error: 'Internal server error.' });
}

router.post('/rename', async (request, response) => {
    try {
        assertWritable();
        const body = request.body;
        if (!isPlainRecord(body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }

        const oldName = assertSafeLookupSegment(body.oldName, 'oldName');
        const newName = assertSafeRepoName(body.newName, { field: 'newName' });
        const updateBoundCharacters = body.updateBoundCharacters === undefined ? true : body.updateBoundCharacters;
        if (typeof updateBoundCharacters !== 'boolean') {
            return response.status(400).send({ error: 'updateBoundCharacters must be a boolean.' });
        }
        const activeChatRef = parseActiveChatRef(body.activeChat);

        const owner = ownerFromRequest(request);
        const handle = owner.handle;
        const engine = getStorageEngine();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();
        const chatRepo = getChatRepo();

        const result = await withWorldReferenceOperation(engine, handle, async () => {
            const initialRead = await worldRepo.read(handle, oldName);
            if (!initialRead.exists) {
                throw new NotFoundError('world', { name: oldName });
            }
            if (!initialRead.valid) {
                throw Object.assign(new Error(initialRead.detail || 'World Info is not a valid JSON object.'), {
                    statusCode: 422,
                    code: 'invalid_resource',
                });
            }
            const canonicalOldName = initialRead.canonical || oldName;
            if (canonicalOldName === newName) {
                throw new InvalidArgumentError('New name must be different from old name.');
            }
            if ((await worldRepo.resolveName(handle, newName)) != null) {
                throw new ConflictError('rename_target_exists', { name: newName });
            }

            const hasCharDir = updateBoundCharacters !== false
                && typeof owner.directories?.characters === 'string'
                && owner.directories.characters.length > 0;
            let lockedAvatarSet = new Set();
            if (hasCharDir) {
                const identityResolver = await worldRepo.captureIdentity(handle);
                const oldKey = await resolveWorldIdentityKey(identityResolver, canonicalOldName);
                const metaIndex = await getCharacterMetadataIndex(owner);
                for (const [avatar, entry] of metaIndex) {
                    if (entry?.error || !entry?.boundWorld) {
                        continue;
                    }
                    const boundKey = await resolveWorldIdentityKey(identityResolver, entry.boundWorld);
                    if (boundKey !== null && boundKey === oldKey) {
                        lockedAvatarSet.add(avatar);
                    }
                }
            }

            const MAX_LOCK_EXPANSION_RETRIES = 8; // cap-ok: Express HTTP request timeout / socket livelock bound under continuous concurrent binding churn
            for (let attempt = 0; ; attempt += 1) {
                const lockPaths = hasCharDir
                    ? [...lockedAvatarSet].map((avatar) => path.join(owner.directories.characters, avatar)).sort()
                    : [];

                const outcome = await withCharacterFileLocks(lockPaths, () =>
                    withCompositeWorldMutation(engine, handle, [canonicalOldName], async ({ resolveName }) => {
                        const liveRead = await worldRepo.read(handle, canonicalOldName);
                        if (!liveRead.exists) {
                            throw new NotFoundError('world', { name: canonicalOldName });
                        }
                        if (!liveRead.valid) {
                            throw Object.assign(new Error(liveRead.detail || 'World Info is not a valid JSON object.'), {
                                statusCode: 422,
                                code: 'invalid_resource',
                            });
                        }
                        if ((await worldRepo.resolveName(handle, newName)) != null) {
                            throw new ConflictError('rename_target_exists', { name: newName });
                        }

                        const { file: normalizedDoc } = normalizeWorldInfoFile(liveRead.value);
                        if (!isPlainRecord(normalizedDoc) || !isPlainRecord(normalizedDoc.entries)) {
                            throw Object.assign(new Error('World Info must be an object with an entries object.'), {
                                statusCode: 422,
                                code: 'invalid_resource',
                            });
                        }

                        const oldIdentityKey = await resolveWorldIdentityKey(resolveName, canonicalOldName);
                        let boundTargets = [];
                        if (hasCharDir) {
                            const freshIndex = await getCharacterMetadataIndex(owner);
                            const newlyBoundAvatars = [];
                            const matchingAvatars = [];
                            for (const [avatar, entry] of freshIndex) {
                                if (!entry || entry.error || !entry.boundWorld) {
                                    continue;
                                }
                                const entryKey = await resolveWorldIdentityKey(resolveName, entry.boundWorld);
                                if (entryKey !== oldIdentityKey) {
                                    continue;
                                }
                                if (!lockedAvatarSet.has(avatar)) {
                                    newlyBoundAvatars.push(avatar);
                                }
                                matchingAvatars.push({ avatar, previousWorld: entry.boundWorld });
                            }
                            if (newlyBoundAvatars.length > 0) {
                                return { retryAvatars: newlyBoundAvatars };
                            }
                            boundTargets = matchingAvatars;
                        }

                        const rollbacks = [];
                        const updatedAvatars = [];
                        let updatedActiveChat = false;
                        let settingsOps = [];

                        try {
                            await worldRepo.save(handle, newName, cloneJsonRecord(normalizedDoc));
                            rollbacks.push(() => worldRepo.delete(handle, newName));

                            for (const { avatar, previousWorld } of boundTargets) {
                                await mergeCharacterAttributes(owner, {
                                    update: { avatar, data: { extensions: { world: newName } } },
                                    syncGate: false,
                                });
                                rollbacks.push(() => mergeCharacterAttributes(owner, {
                                    update: { avatar, data: { extensions: { world: previousWorld } } },
                                    syncGate: false,
                                }));
                                updatedAvatars.push(avatar);
                            }

                            const liveSettings = (await settingsRepo.get(handle)) ?? null;
                            settingsOps = await buildWorldRenameSettingsOps(liveSettings, {
                                oldIdentityKey,
                                newName,
                                resolveName,
                            });
                            if (settingsOps.length > 0) {
                                const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                                await settingsRepo.patch(handle, settingsOps);
                                rollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                            }

                            if (activeChatRef) {
                                const existingChat = await chatRepo.get(
                                    handle,
                                    activeChatRef.charDir,
                                    activeChatRef.chatName,
                                    activeChatRef.repoOptions,
                                );
                                const currentChatWorld = existingChat?.header?.chat_metadata?.world_info;
                                if (existingChat && currentChatWorld !== undefined) {
                                    let nextChatWorld = currentChatWorld;
                                    let chatWorldChanged = false;
                                    if (typeof currentChatWorld === 'string' && currentChatWorld.trim()) {
                                        if ((await resolveWorldIdentityKey(resolveName, currentChatWorld)) === oldIdentityKey) {
                                            nextChatWorld = newName;
                                            chatWorldChanged = true;
                                        }
                                    } else if (Array.isArray(currentChatWorld)) {
                                        const nextList = [];
                                        const seen = new Set();
                                        for (const item of currentChatWorld) {
                                            let nextItem = item;
                                            if (typeof item === 'string' && item.trim()
                                            && (await resolveWorldIdentityKey(resolveName, item)) === oldIdentityKey) {
                                                nextItem = newName;
                                                chatWorldChanged = true;
                                            }
                                            if (typeof nextItem === 'string') {
                                                if (!seen.has(nextItem)) {
                                                    seen.add(nextItem);
                                                    nextList.push(nextItem);
                                                }
                                            } else {
                                                nextList.push(nextItem);
                                            }
                                        }
                                        if (chatWorldChanged) {
                                            nextChatWorld = nextList;
                                        }
                                    }

                                    if (chatWorldChanged) {
                                        const prevChatRecord = cloneJsonRecord(existingChat);
                                        const nextHeader = {
                                            ...(existingChat.header ?? {}),
                                            chat_metadata: {
                                                ...(existingChat.header?.chat_metadata ?? {}),
                                                world_info: nextChatWorld,
                                            },
                                        };
                                        await chatRepo.save(
                                            handle,
                                            activeChatRef.charDir,
                                            activeChatRef.chatName,
                                            nextHeader,
                                            existingChat.body ?? [],
                                            existingChat.integrity ?? null,
                                            activeChatRef.repoOptions,
                                        );
                                        rollbacks.push(() => chatRepo.saveRaw(
                                            handle,
                                            activeChatRef.charDir,
                                            activeChatRef.chatName,
                                            prevChatRecord,
                                            activeChatRef.repoOptions,
                                        ));
                                        updatedActiveChat = true;
                                    }
                                }
                            }

                            const deletedOld = await worldRepo.delete(handle, canonicalOldName);
                            if (!deletedOld) {
                                throw new Error(`Failed to delete source World Info '${canonicalOldName}' during rename.`);
                            }
                        } catch (err) {
                            for (let i = rollbacks.length - 1; i >= 0; i--) {
                                try {
                                    await rollbacks[i]();
                                } catch (rollbackErr) {
                                    console.error('[worldinfo] failed to roll back rename step:', rollbackErr);
                                }
                            }
                            throw err;
                        }

                        return {
                            done: {
                                ok: true,
                                oldName: canonicalOldName,
                                newName,
                                updatedAvatars,
                                updatedActiveChat,
                                settingsDelta: { operations: settingsOps },
                            },
                        };
                    }),
                );

                if (outcome.done) {
                    return outcome.done;
                }
                if (attempt >= MAX_LOCK_EXPANSION_RETRIES) {
                    throw new ConflictError('concurrent_character_binding_mutation', { name: canonicalOldName });
                }
                for (const avatar of outcome.retryAvatars) {
                    lockedAvatarSet.add(avatar);
                }
            }
        });

        return response.send(result);
    } catch (error) {
        return sendWorldLifecycleError(response, error, 'POST /api/worldinfo/rename failed:');
    }
});

router.post('/delete-batch', async (request, response) => {
    try {
        assertWritable();
        const body = request.body;
        if (!isPlainRecord(body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        if (!Array.isArray(body.names)) {
            return response.status(400).send({ error: 'names must be an array.' });
        }

        const onlyIfUnbound = body.onlyIfUnbound === undefined ? false : body.onlyIfUnbound;
        const undoable = body.undoable === undefined ? true : body.undoable;
        if (typeof onlyIfUnbound !== 'boolean') {
            return response.status(400).send({ error: 'onlyIfUnbound must be a boolean.' });
        }
        if (typeof undoable !== 'boolean') {
            return response.status(400).send({ error: 'undoable must be a boolean.' });
        }

        const requestedNames = [];
        const seenReq = new Set();
        for (const raw of body.names) {
            const safe = assertSafeLookupSegment(raw, 'names[]');
            if (!seenReq.has(safe)) {
                seenReq.add(safe);
                requestedNames.push(safe);
            }
        }
        if (requestedNames.length === 0) {
            return response.status(400).send({ error: 'names must be a non-empty array.' });
        }

        const owner = ownerFromRequest(request);
        const handle = owner.handle;
        const engine = getStorageEngine();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        const result = await withWorldReferenceOperation(engine, handle, () =>
            withCompositeWorldMutation(engine, handle, requestedNames, async ({ resolveName }) => {
                const resolvedWorlds = [];
                const failed = [];
                const seenCanonical = new Set();
                const deletedWorldIdentityKeys = new Set();

                for (const name of requestedNames) {
                    const readRes = await worldRepo.read(handle, name);
                    if (!readRes.exists) {
                        if (requestedNames.length === 1) {
                            throw new NotFoundError('world', { name });
                        }
                        failed.push({ name, code: 'not_found', error: 'World Info does not exist.' });
                        continue;
                    }
                    const canonicalName = readRes.canonical || name;
                    if (seenCanonical.has(canonicalName)) {
                        continue;
                    }

                    let normalizedDoc = null;
                    let validBook = false;
                    if (readRes.valid) {
                        const { file: coerced } = normalizeWorldInfoFile(readRes.value);
                        if (isPlainRecord(coerced) && isPlainRecord(coerced.entries)) {
                            normalizedDoc = cloneJsonRecord(coerced);
                            validBook = true;
                        }
                    }

                    if (!validBook && undoable !== false) {
                        failed.push({
                            name: canonicalName,
                            code: 'invalid_resource',
                            error: readRes.detail || 'World Info is not a valid JSON object.',
                        });
                        continue;
                    }

                    seenCanonical.add(canonicalName);
                    const identityKey = await resolveWorldIdentityKey(resolveName, canonicalName);
                    if (identityKey !== null) {
                        deletedWorldIdentityKeys.add(identityKey);
                    }
                    resolvedWorlds.push({ canonicalName, doc: normalizedDoc });
                }

                if (resolvedWorlds.length === 0) {
                    return {
                        ok: true,
                        undoToken: null,
                        expiresAt: null,
                        deleted: [],
                        failed,
                        settingsDelta: { operations: [] },
                    };
                }

                const liveSettings = (await settingsRepo.get(handle)) ?? null;
                if (onlyIfUnbound) {
                    for (const world of resolvedWorlds) {
                        await assertWorldNotBound(
                            owner.directories?.characters,
                            world.canonicalName,
                            null,
                            liveSettings,
                            resolveName,
                            { owner },
                        );
                    }
                }

                const { operations: settingsOps, rollbackRules: settingsRollback } = await buildWorldDeleteSettingsPlan(
                    liveSettings,
                    { deletedWorldIdentityKeys, resolveName },
                );

                let staged = null;
                if (undoable !== false) {
                    staged = await stageTrashEntry(owner, {
                        kind: 'world_info',
                        repoRecords: resolvedWorlds.map((world) => ({
                            kind: 'world_info',
                            name: world.canonicalName,
                            doc: world.doc,
                        })),
                        settingsRollback,
                        summary: { names: resolvedWorlds.map((w) => w.canonicalName) },
                    });
                }

                const repoRollbacks = [];
                try {
                    if (settingsOps.length > 0) {
                        const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                        await settingsRepo.patch(handle, settingsOps);
                        repoRollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                    }

                    for (const world of resolvedWorlds) {
                        await worldRepo.delete(handle, world.canonicalName);
                        if (world.doc) {
                            repoRollbacks.push(() => worldRepo.save(handle, world.canonicalName, world.doc));
                        }
                    }
                } catch (err) {
                    for (let i = repoRollbacks.length - 1; i >= 0; i--) {
                        try {
                            await repoRollbacks[i]();
                        } catch (rollbackErr) {
                            console.error('[worldinfo] failed to roll back batch delete step:', rollbackErr);
                        }
                    }
                    if (staged) {
                        await rollbackStagedTrashEntry(owner, staged);
                    }
                    throw err;
                }

                return {
                    ok: true,
                    undoToken: staged?.tokenId ?? null,
                    expiresAt: staged?.expiresAt ?? null,
                    deleted: resolvedWorlds.map((w) => w.canonicalName),
                    failed,
                    settingsDelta: { operations: settingsOps },
                };
            }),
        );

        return response.send(result);
    } catch (error) {
        return sendWorldLifecycleError(response, error, 'POST /api/worldinfo/delete-batch failed:');
    }
});
