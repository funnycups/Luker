import path from 'node:path';

import sanitize from 'sanitize-filename';

import { assertWorldNotBound } from '../character-world-ownership.js';
import { invalidateRecentChatIndex } from '../chats/recent-index.js';
import { getCharacterMetadataIndex, readCharacterData } from '../characters/cache.js';
import { withCharacterFileLocks } from '../characters/locks.js';
import { mergeCharacterAttributes } from '../characters/service.js';
import { getStoredCharaCardV2 } from '../characters/transforms.js';
import {
    ConflictError,
    InvalidArgumentError,
    NotFoundError,
    PatchMissingParentError,
    PatchTestFailedError,
    StorageReadOnlyError,
    UnreadableResourceError,
    UnsupportedPatchOpError,
} from '../storage/errors.js';
import {
    getChatRepo,
    getSettingsRepo,
    getStorageEngine,
    getWorldInfoRepo,
} from '../storage/index.js';
import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from '../storage/json-utils.js';
import { assertSafeRepoName, stripJsonlExt } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import {
    resolveWorldIdentityKey,
    withCompositeWorldMutation,
    withWorldReferenceOperation,
} from '../storage/world-reference-coordination.js';
import { buildWorldSettingsCleanupPlan, getWorldSettingsContainers } from '../storage/world-settings-cleanup.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';
import { rollbackStagedTrashEntry, stageTrashEntry, withOptionalSyncGate } from '../trash/service.js';
import { normalizeLookupText } from '../util.js';
import {
    WorldInfoBoundError,
    WorldInfoConflictError,
    WorldInfoNotFoundError,
    WorldInfoValidationError,
} from './errors.js';

// downstream-limit(protocol): bounds lock-set expansion retries under concurrent binding churn so HTTP rename returns 409 instead of livelocking the request socket
const MAX_LOCK_EXPANSION_RETRIES = 8;

function resolveOwner(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new WorldInfoValidationError('Invalid World Info owner: missing handle.');
    }
    return {
        handle,
        directories: owner?.directories ?? null,
    };
}

function formatWorldInfoDirectoryItems(entries) {
    return entries.map(({ key, name, extensions }) => ({
        file_id: key.name,
        name,
        extensions,
    }));
}

function assertSafeLookupSegment(raw, fieldName) {
    if (typeof raw !== 'string') {
        throw new WorldInfoValidationError(`${fieldName} must be a non-empty string.`);
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
        throw new WorldInfoValidationError(`Invalid ${fieldName}.`);
    }
    return trimmed;
}

function parseActiveChatRef(rawActiveChat) {
    if (rawActiveChat === undefined || rawActiveChat === null) {
        return null;
    }
    if (!isPlainRecord(rawActiveChat)) {
        throw new WorldInfoValidationError('activeChat must be an object.');
    }
    const isGroup = rawActiveChat.isGroup ?? rawActiveChat.is_group ?? false;
    if (typeof isGroup !== 'boolean') {
        throw new WorldInfoValidationError('activeChat.isGroup must be a boolean.');
    }
    const chatFileRaw = rawActiveChat.chatFile ?? rawActiveChat.chat_file ?? rawActiveChat.fileName ?? rawActiveChat.file_name;
    const chatName = stripJsonlExt(chatFileRaw);
    if (!chatName || chatName === '.' || chatName === '..' || /[/\\\x00]/.test(chatName)) {
        throw new WorldInfoValidationError('activeChat.chatFile is required.');
    }
    if (isGroup) {
        const groupId = assertSafeLookupSegment(rawActiveChat.groupId ?? rawActiveChat.group_id ?? '', 'activeChat.groupId');
        return { isGroup: true, charDir: '', chatName, repoOptions: { isGroup: true, groupId } };
    }
    const rawCharDir = rawActiveChat.charDir ?? rawActiveChat.char_dir ?? String(rawActiveChat.avatarUrl ?? rawActiveChat.avatar_url ?? '').replace(/\.png$/i, '');
    const charDir = assertSafeLookupSegment(rawCharDir, 'activeChat.avatarUrl');
    return { isGroup: false, charDir, chatName, repoOptions: { isGroup: false } };
}

function wrapWorldConflict(error, fallbackMessage) {
    const message = error?.message || fallbackMessage;
    const wrapped = error.code === 'world_in_use'
        ? new WorldInfoBoundError(message, { code: error.code, details: error.details })
        : new WorldInfoConflictError(message, { code: error.code, details: error.details });
    if (Object.hasOwn(error, 'worldDeletionExists')) {
        Object.defineProperty(wrapped, 'worldDeletionExists', {
            configurable: true,
            value: error.worldDeletionExists,
        });
    }
    return wrapped;
}

async function readCharacterDedicatedPersonas(owner, avatar) {
    const characterPath = path.join(owner.directories.characters, avatar);
    const raw = await readCharacterData(characterPath);
    if (typeof raw !== 'string' || raw.length === 0) {
        throw new Error(`Character '${avatar}' could not be read while updating dedicated persona lorebook links.`);
    }
    const card = getStoredCharaCardV2(JSON.parse(raw), false);
    const entries = card?.data?.extensions?.luker?.dedicated_personas;
    return Array.isArray(entries) ? entries : [];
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

/**
 * Coerces legacy array-form `entries` into the uid-keyed object form and strips
 * the deprecated `originalData` duplicate payload.
 *
 * @param {unknown} file
 * @returns {{ file: any, changed: boolean }}
 */
export function normalizeWorldInfoFile(file) {
    if (!isPlainRecord(file)) {
        return { file, changed: false };
    }

    let workingFile = file;
    let changed = false;

    if (Array.isArray(workingFile.entries)) {
        const fixedEntries = {};
        workingFile.entries.forEach((entry, index) => {
            if (!isPlainRecord(entry)) return;
            const rawUid = entry.uid;
            const numericUid = Number(rawUid);
            const uid = Number.isFinite(numericUid) ? numericUid : index;
            fixedEntries[String(uid)] = { ...entry, uid };
        });
        workingFile = { ...workingFile, entries: fixedEntries };
        changed = true;
    }

    if (Object.hasOwn(workingFile, 'originalData')) {
        const { originalData: _dropped, ...withoutOriginalData } = workingFile;
        workingFile = withoutOriginalData;
        changed = true;
    }

    return { file: workingFile, changed };
}

/**
 * Builds a sanitized `.json` filename from an uploaded World Info filename while
 * trimming surrounding whitespace from the basename.
 * @param {string} originalName
 * @returns {string}
 */
export function sanitizeImportedWorldInfoFilename(originalName) {
    const parsed = path.parse(sanitize(String(originalName || '')));
    const baseName = String(parsed.name || '').trim();
    return baseName ? `${baseName}.json` : '';
}

/**
 * Finds the exact stored filename matching `worldInfoName` using exact then
 * normalized lookup comparison.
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
 * Lists World Info names, or formatted metadata items when `includeMetadata` is true.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ includeMetadata?: boolean }} [options]
 * @returns {Promise<string[] | Array<{ file_id: string, name: string, extensions: any }>>}
 */
export async function listWorldInfo(owner, { includeMetadata = false } = {}) {
    const { handle } = resolveOwner(owner);
    const repo = getWorldInfoRepo();
    if (includeMetadata) {
        const entries = await repo.list(handle);
        return formatWorldInfoDirectoryItems(entries);
    }
    return repo.listNames(handle);
}

/**
 * Lists World Info canonical names together with metadata entries.
 * @param {{ handle: string, directories?: object }} owner
 * @returns {Promise<{ names: string[], items: Array<{ file_id: string, name: string, extensions: any }> }>}
 */
export async function listWorldInfoWithMetadata(owner) {
    const { handle } = resolveOwner(owner);
    const entries = await getWorldInfoRepo().list(handle);
    const items = formatWorldInfoDirectoryItems(entries);
    const names = items
        .map((item) => item.file_id)
        .filter((name) => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));
    return { names, items };
}

export const getWorldInfoListWithMetadata = listWorldInfoWithMetadata;

async function readNormalizedWorldInfoEnvelope(owner, requested, { syncGate = true } = {}) {
    const repo = getWorldInfoRepo();
    const { handle } = owner;
    const result = await repo.read(handle, requested);
    if (!result.exists) {
        return { exists: false, valid: false, canonical: null, value: null, cacheEntry: null };
    }
    const canonical = result.canonical || requested;
    if (!result.valid) {
        return {
            exists: true,
            valid: false,
            canonical,
            value: null,
            cacheEntry: null,
            detail: result.detail || 'World Info is not a valid JSON object.',
        };
    }
    const cacheEntry = result.cacheEntry ?? null;
    let file = result.value;
    let useCacheEntry = cacheEntry;
    if (!cacheEntry?.derived?.get('normalized:clean')) {
        const { file: normalized, changed } = normalizeWorldInfoFile(file);
        file = normalized;
        if (changed && isPlainRecord(normalized.entries)) {
            useCacheEntry = null;
            try {
                await withOptionalSyncGate(owner, syncGate, () => repo.save(handle, canonical, normalized));
            } catch (err) {
                if (!(err instanceof StorageReadOnlyError)) {
                    console.warn(`World info ${canonical}: normalize-on-read save failed`, err);
                }
            }
        } else if (!changed) {
            cacheEntry?.derived?.set('normalized:clean', true);
        }
    }
    return {
        exists: true,
        valid: true,
        canonical,
        value: file,
        cacheEntry: useCacheEntry,
    };
}

/**
 * Reads a World Info document and normalizes legacy shapes on read. Only acquires
 * the sync write gate when normalization mutates the document and persists it back.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @param {{ allowDummy?: boolean, syncGate?: boolean, includeEnvelope?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function getWorldInfo(owner, name, { allowDummy = false, syncGate = true, includeEnvelope = false } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const requested = String(name || '').trim();
    if (!requested) {
        throw new WorldInfoValidationError('Expected a World Info name.');
    }
    const envelope = await readNormalizedWorldInfoEnvelope(resolvedOwner, requested, { syncGate });
    if (includeEnvelope) {
        return envelope;
    }
    if (!envelope.exists) {
        return allowDummy ? { entries: {} } : null;
    }
    if (!envelope.valid) {
        throw new WorldInfoValidationError('World Info document is unreadable.', { code: 'invalid_resource', status: 422 });
    }
    return envelope.value;
}

/**
 * Reads multiple World Info documents by name inside a single storage transaction,
 * normalizing legacy shapes on read and acquiring the sync write gate only when a
 * document actually requires repair.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string[]} names
 * @param {{ allowDummy?: boolean, syncGate?: boolean }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function getWorldInfoBatch(owner, names, { allowDummy = true, syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const { handle } = resolvedOwner;
    const uniqueNames = [...new Set((Array.isArray(names) ? names : [])
        .map((name) => String(name || '').trim())
        .filter(Boolean))];
    if (uniqueNames.length === 0) {
        return {};
    }

    const snapshots = await getStorageEngine().withTransaction(handle, async (tx) => {
        const identity = await tx.captureWorldInfoIdentity(handle);
        const envelopesByCanonical = new Map();
        const entries = [];
        for (const name of uniqueNames) {
            const match = await identity.resolve(name);
            if (!match) {
                entries.push({ name, exists: false });
                continue;
            }
            if (!envelopesByCanonical.has(match.name)) {
                envelopesByCanonical.set(
                    match.name,
                    await tx.readResource({ kind: 'world', handle, name: match.name }),
                );
            }
            entries.push({ name, exists: true, envelope: envelopesByCanonical.get(match.name) });
        }
        return entries;
    });

    const normalizedByCanonical = new Map();
    const data = {};
    for (const item of snapshots) {
        if (!item.exists || !item.envelope?.exists) {
            data[item.name] = allowDummy ? { entries: {} } : null;
            continue;
        }
        if (!item.envelope.valid) {
            console.warn(
                `[worldinfo] getWorldInfoBatch: skipping unreadable World Info "${item.name}":`,
                item.envelope.detail || 'World Info is not a valid JSON object.',
            );
            continue;
        }
        const canonical = item.envelope.canonical || item.name;
        if (normalizedByCanonical.has(canonical)) {
            data[item.name] = normalizedByCanonical.get(canonical);
            continue;
        }
        const cacheEntry = item.envelope.cacheEntry ?? null;
        let file = item.envelope.value;
        if (!cacheEntry?.derived?.get('normalized:clean')) {
            const { file: normalized, changed } = normalizeWorldInfoFile(file);
            file = normalized;
            if (changed && isPlainRecord(normalized.entries)) {
                try {
                    await withOptionalSyncGate(resolvedOwner, syncGate, () => getWorldInfoRepo().save(handle, canonical, normalized));
                } catch (err) {
                    if (!(err instanceof StorageReadOnlyError)) {
                        console.warn(`World info ${canonical}: normalize-on-read save failed`, err);
                    }
                }
            } else if (!changed) {
                cacheEntry?.derived?.set('normalized:clean', true);
            }
        }
        normalizedByCanonical.set(canonical, file);
        data[item.name] = file;
    }
    return data;
}

/**
 * Validates, normalizes, and persists a World Info document.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @param {object} data
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, name: string, version: string }>}
 */
export async function saveWorldInfo(owner, name, data, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!name || typeof name !== 'string') {
        throw new WorldInfoValidationError('World file must have a name', { code: 'missing_name' });
    }
    if (!isPlainRecord(data)) {
        throw new WorldInfoValidationError('Is not a valid world info file', { code: 'invalid_world_data' });
    }
    const { file: normalizedData } = normalizeWorldInfoFile(data);
    if (!isPlainRecord(normalizedData.entries)) {
        throw new WorldInfoValidationError('Is not a valid world info file', { code: 'invalid_world_data' });
    }
    let safeName;
    try {
        safeName = assertSafeRepoName(name);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            throw new WorldInfoValidationError(err.message, { code: 'invalid_name' });
        }
        throw err;
    }
    assertWritable();
    const version = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getWorldInfoRepo().save(resolvedOwner.handle, safeName, normalizedData));
    return { ok: true, name: safeName, version };
}

/**
 * Applies RFC 6902 patch operations to a World Info document.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @param {Array<object> | object} operations
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, applied: number, name: string, doc: object }>}
 */
export async function patchWorldInfo(owner, name, operations, { syncGate = true, returnDoc = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const worldInfoName = String(name || '').trim();
    if (!worldInfoName) {
        throw new WorldInfoValidationError('World file must have a name');
    }
    const normalizedOps = Array.isArray(operations)
        ? operations
        : (isPlainRecord(operations) ? [operations] : []);
    if (normalizedOps.length === 0) {
        throw new WorldInfoValidationError('No world info patch operations found. Expected body.operations or body.operation.');
    }
    assertWritable();
    try {
        const doc = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
            getWorldInfoRepo().patch(resolvedOwner.handle, worldInfoName, normalizedOps, {
                normalize: (next) => normalizeWorldInfoFile(next).file,
                returnDoc,
            }));
        return returnDoc
            ? { ok: true, applied: normalizedOps.length, name: worldInfoName, doc }
            : { ok: true, applied: normalizedOps.length, name: worldInfoName };
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            throw error;
        }
        if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
            throw new WorldInfoConflictError('World info patch test conflict.', {
                code: 'patch_test_failed',
                details: String(error?.message || ''),
            });
        }
        if (error instanceof InvalidArgumentError) {
            throw new WorldInfoValidationError(error.message);
        }
        if (error instanceof UnreadableResourceError) {
            throw new WorldInfoValidationError(error.message || 'World Info document is unreadable.', {
                code: 'invalid_resource',
                status: 422,
            });
        }
        if (error instanceof UnsupportedPatchOpError) {
            throw new WorldInfoValidationError('Invalid world info patch payload.', {
                code: 'patch_payload_invalid',
                details: String(error?.message || ''),
            });
        }
        throw error;
    }
}

/**
 * Parses, normalizes, and saves an imported World Info document.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ originalName: string, rawContent?: string, convertedData?: string, syncGate?: boolean }} params
 * @returns {Promise<{ name: string, version: string }>}
 */
export async function importWorldInfo(owner, { originalName, rawContent, convertedData, syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const filename = sanitizeImportedWorldInfoFilename(originalName);
    const fileContents = convertedData ? convertedData : rawContent;

    let worldContent;
    try {
        worldContent = JSON.parse(String(fileContents).replace(/^\uFEFF/, ''));
    } catch {
        throw new WorldInfoValidationError('Is not a valid world info file', { code: 'invalid_world_data' });
    }
    if (!isPlainRecord(worldContent)) {
        throw new WorldInfoValidationError('Is not a valid world info file', { code: 'invalid_world_data' });
    }
    const { file: normalizedContent } = normalizeWorldInfoFile(worldContent);
    if (!isPlainRecord(normalizedContent.entries)) {
        throw new WorldInfoValidationError('Is not a valid world info file', { code: 'invalid_world_data' });
    }

    const worldName = path.parse(filename).name;
    if (!worldName) {
        throw new WorldInfoValidationError('World file must have a name', { code: 'missing_name' });
    }
    let safeWorldName;
    try {
        safeWorldName = assertSafeRepoName(worldName);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            throw new WorldInfoValidationError(err.message, { code: 'invalid_name' });
        }
        throw err;
    }

    assertWritable();
    const version = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getWorldInfoRepo().save(resolvedOwner.handle, safeWorldName, normalizedContent));
    return { name: safeWorldName, version };
}

/**
 * Atomically renames a World Info book and updates bound character cards,
 * settings references, and the optional active chat with LIFO rollback on fault.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ oldName: string, newName: string, updateBoundCharacters?: boolean, activeChat?: object | null, syncGate?: boolean }} params
 */
export async function renameWorldInfo(owner, {
    oldName,
    newName,
    updateBoundCharacters = true,
    activeChat = null,
    syncGate = true,
} = {}) {
    assertWritable();
    const resolvedOwner = resolveOwner(owner);
    const safeOldName = assertSafeLookupSegment(oldName, 'oldName');
    let safeNewName;
    try {
        safeNewName = assertSafeRepoName(newName, { field: 'newName' });
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            throw new WorldInfoValidationError(err.message);
        }
        throw err;
    }
    if (typeof updateBoundCharacters !== 'boolean') {
        throw new WorldInfoValidationError('updateBoundCharacters must be a boolean.');
    }
    const activeChatRef = parseActiveChatRef(activeChat);

    const { handle } = resolvedOwner;
    const engine = getStorageEngine();
    const worldRepo = getWorldInfoRepo();
    const settingsRepo = getSettingsRepo();
    const chatRepo = getChatRepo();

    return withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, async () => {
            const initialRead = await worldRepo.read(handle, safeOldName);
            if (!initialRead.exists) {
                throw new WorldInfoNotFoundError(`World Info '${safeOldName}' not found.`, { details: { name: safeOldName } });
            }
            if (!initialRead.valid) {
                throw new WorldInfoValidationError(initialRead.detail || 'World Info is not a valid JSON object.', {
                    code: 'invalid_resource',
                    status: 422,
                });
            }
            const canonicalOldName = initialRead.canonical || safeOldName;
            if (canonicalOldName === safeNewName) {
                throw new WorldInfoValidationError('New name must be different from old name.');
            }
            if ((await worldRepo.resolveName(handle, safeNewName)) != null) {
                throw new WorldInfoConflictError(`Target World Info '${safeNewName}' already exists.`, {
                    code: 'rename_target_exists',
                    details: { name: safeNewName },
                });
            }

            const hasCharDir = typeof resolvedOwner.directories?.characters === 'string'
                && resolvedOwner.directories.characters.length > 0;
            const updatePrimaryWorld = updateBoundCharacters !== false;
            const lockedAvatarSet = new Set();
            if (hasCharDir) {
                const identityResolver = await worldRepo.captureIdentity(handle);
                const oldKey = await resolveWorldIdentityKey(identityResolver, canonicalOldName);
                const metaIndex = await getCharacterMetadataIndex(resolvedOwner);
                for (const [avatar, entry] of metaIndex) {
                    if (entry?.error) {
                        continue;
                    }
                    let matchesOldWorld = false;
                    if (updatePrimaryWorld && entry?.boundWorld) {
                        const boundKey = await resolveWorldIdentityKey(identityResolver, entry.boundWorld);
                        matchesOldWorld = boundKey !== null && boundKey === oldKey;
                    }
                    if (!matchesOldWorld) {
                        for (const lorebook of entry?.dedicatedPersonaLorebooks ?? []) {
                            const lorebookKey = await resolveWorldIdentityKey(identityResolver, lorebook);
                            if (lorebookKey !== null && lorebookKey === oldKey) {
                                matchesOldWorld = true;
                                break;
                            }
                        }
                    }
                    if (matchesOldWorld) {
                        lockedAvatarSet.add(avatar);
                    }
                }
            }

            for (let attempt = 0; ; attempt += 1) {
                const lockPaths = hasCharDir
                    ? [...lockedAvatarSet].map((avatar) => path.join(resolvedOwner.directories.characters, avatar)).sort()
                    : [];

                const outcome = await withCharacterFileLocks(lockPaths, () =>
                    withCompositeWorldMutation(engine, handle, [canonicalOldName], async ({ resolveName }) => {
                        const liveRead = await worldRepo.read(handle, canonicalOldName);
                        if (!liveRead.exists) {
                            throw new WorldInfoNotFoundError(`World Info '${canonicalOldName}' not found.`, {
                                details: { name: canonicalOldName },
                            });
                        }
                        if (!liveRead.valid) {
                            throw new WorldInfoValidationError(liveRead.detail || 'World Info is not a valid JSON object.', {
                                code: 'invalid_resource',
                                status: 422,
                            });
                        }
                        if ((await worldRepo.resolveName(handle, safeNewName)) != null) {
                            throw new WorldInfoConflictError(`Target World Info '${safeNewName}' already exists.`, {
                                code: 'rename_target_exists',
                                details: { name: safeNewName },
                            });
                        }

                        const { file: normalizedDoc } = normalizeWorldInfoFile(liveRead.value);
                        if (!isPlainRecord(normalizedDoc) || !isPlainRecord(normalizedDoc.entries)) {
                            throw new WorldInfoValidationError('World Info must be an object with an entries object.', {
                                code: 'invalid_resource',
                                status: 422,
                            });
                        }

                        const oldIdentityKey = await resolveWorldIdentityKey(resolveName, canonicalOldName);
                        let boundTargets = [];
                        if (hasCharDir) {
                            const freshIndex = await getCharacterMetadataIndex(resolvedOwner);
                            const newlyBoundAvatars = [];
                            const matchingAvatars = [];
                            for (const [avatar, entry] of freshIndex) {
                                if (!entry || entry.error) {
                                    continue;
                                }
                                let previousWorld = null;
                                if (updatePrimaryWorld && entry.boundWorld) {
                                    const entryKey = await resolveWorldIdentityKey(resolveName, entry.boundWorld);
                                    if (entryKey === oldIdentityKey) {
                                        previousWorld = entry.boundWorld;
                                    }
                                }
                                let hasDedicatedMatch = false;
                                for (const lorebook of entry.dedicatedPersonaLorebooks ?? []) {
                                    const lorebookKey = await resolveWorldIdentityKey(resolveName, lorebook);
                                    if (lorebookKey === oldIdentityKey) {
                                        hasDedicatedMatch = true;
                                        break;
                                    }
                                }
                                if (previousWorld === null && !hasDedicatedMatch) {
                                    continue;
                                }
                                if (!lockedAvatarSet.has(avatar)) {
                                    newlyBoundAvatars.push(avatar);
                                }
                                matchingAvatars.push({ avatar, previousWorld, hasDedicatedMatch });
                            }
                            if (newlyBoundAvatars.length > 0) {
                                return { retryAvatars: newlyBoundAvatars };
                            }
                            boundTargets = matchingAvatars;
                        }

                        const rollbacks = [];
                        const updatedAvatars = [];
                        let updatedActiveChat = false;
                        let activeChatIntegrity = null;
                        let settingsOps = [];

                        try {
                            await worldRepo.save(handle, safeNewName, cloneJsonRecord(normalizedDoc));
                            rollbacks.push(() => worldRepo.delete(handle, safeNewName));

                            for (const { avatar, previousWorld, hasDedicatedMatch } of boundTargets) {
                                const nextExtensions = {};
                                const rollbackExtensions = {};
                                if (previousWorld !== null) {
                                    nextExtensions.world = safeNewName;
                                    rollbackExtensions.world = previousWorld;
                                }
                                if (hasDedicatedMatch) {
                                    const currentDedicatedPersonas = await readCharacterDedicatedPersonas(resolvedOwner, avatar);
                                    let dedicatedChanged = false;
                                    const nextDedicatedPersonas = [];
                                    for (const entry of currentDedicatedPersonas) {
                                        if (isPlainRecord(entry)
                                            && typeof entry.lorebook === 'string'
                                            && entry.lorebook.trim()
                                            && (await resolveWorldIdentityKey(resolveName, entry.lorebook)) === oldIdentityKey) {
                                            nextDedicatedPersonas.push({ ...entry, lorebook: safeNewName });
                                            dedicatedChanged = true;
                                        } else {
                                            nextDedicatedPersonas.push(entry);
                                        }
                                    }
                                    if (dedicatedChanged) {
                                        nextExtensions.luker = { dedicated_personas: nextDedicatedPersonas };
                                        rollbackExtensions.luker = { dedicated_personas: currentDedicatedPersonas };
                                    }
                                }
                                if (Object.keys(nextExtensions).length === 0) {
                                    continue;
                                }
                                await mergeCharacterAttributes(resolvedOwner, {
                                    update: { avatar, data: { extensions: nextExtensions } },
                                    syncGate: false,
                                });
                                rollbacks.push(() => mergeCharacterAttributes(resolvedOwner, {
                                    update: { avatar, data: { extensions: rollbackExtensions } },
                                    syncGate: false,
                                }));
                                updatedAvatars.push(avatar);
                            }

                            const liveSettings = (await settingsRepo.get(handle)) ?? null;
                            settingsOps = await buildWorldRenameSettingsOps(liveSettings, {
                                oldIdentityKey,
                                newName: safeNewName,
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
                                            nextChatWorld = safeNewName;
                                            chatWorldChanged = true;
                                        }
                                    } else if (Array.isArray(currentChatWorld)) {
                                        const nextList = [];
                                        const seen = new Set();
                                        for (const item of currentChatWorld) {
                                            let nextItem = item;
                                            if (typeof item === 'string' && item.trim()
                                                && (await resolveWorldIdentityKey(resolveName, item)) === oldIdentityKey) {
                                                nextItem = safeNewName;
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
                                        const prevChatWorld = cloneJsonRecord(currentChatWorld);
                                        const savedChat = await chatRepo.patch(
                                            handle,
                                            activeChatRef.charDir,
                                            activeChatRef.chatName,
                                            [
                                                { op: 'test', path: '/header/chat_metadata/world_info', value: prevChatWorld },
                                                { op: 'replace', path: '/header/chat_metadata/world_info', value: cloneJsonRecord(nextChatWorld) },
                                            ],
                                            existingChat.integrity ?? null,
                                            activeChatRef.repoOptions,
                                        );
                                        activeChatIntegrity = savedChat?.integrity ?? null;
                                        rollbacks.push(() => chatRepo.patch(
                                            handle,
                                            activeChatRef.charDir,
                                            activeChatRef.chatName,
                                            [
                                                { op: 'replace', path: '/header/chat_metadata/world_info', value: prevChatWorld },
                                            ],
                                            savedChat?.integrity ?? null,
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

                        if (updatedActiveChat) {
                            await invalidateRecentChatIndex(owner);
                        }

                        return {
                            done: {
                                ok: true,
                                oldName: canonicalOldName,
                                newName: safeNewName,
                                updatedAvatars,
                                updatedActiveChat,
                                ...(activeChatIntegrity ? { activeChatIntegrity } : {}),
                                settingsDelta: { operations: settingsOps },
                            },
                        };
                    }),
                );

                if (outcome.done) {
                    return outcome.done;
                }
                if (attempt >= MAX_LOCK_EXPANSION_RETRIES) {
                    throw new WorldInfoConflictError('Concurrent character binding mutation prevented rename.', {
                        code: 'concurrent_character_binding_mutation',
                        details: { name: canonicalOldName },
                    });
                }
                for (const avatar of outcome.retryAvatars) {
                    lockedAvatarSet.add(avatar);
                }
            }
        }));
}

async function collectDedicatedPersonaAvatarsForWorldKeys(owner, targetIdentityKeys, resolveName) {
    const matchingAvatars = [];
    if (!targetIdentityKeys || targetIdentityKeys.size === 0) {
        return matchingAvatars;
    }
    const metaIndex = await getCharacterMetadataIndex(owner);
    for (const [avatar, entry] of metaIndex) {
        if (!entry || entry.error) {
            continue;
        }
        let matches = false;
        for (const lorebook of entry.dedicatedPersonaLorebooks ?? []) {
            const lorebookKey = await resolveWorldIdentityKey(resolveName, lorebook);
            if (lorebookKey !== null && targetIdentityKeys.has(lorebookKey)) {
                matches = true;
                break;
            }
        }
        if (matches) {
            matchingAvatars.push(avatar);
        }
    }
    return matchingAvatars;
}

async function buildDedicatedPersonaLorebookCleanupPlans(owner, avatars, targetIdentityKeys, resolveName) {
    const plans = [];
    for (const avatar of avatars) {
        const currentDedicatedPersonas = await readCharacterDedicatedPersonas(owner, avatar);
        let changed = false;
        const nextDedicatedPersonas = [];
        const rollbackEntries = [];
        for (const entry of currentDedicatedPersonas) {
            if (isPlainRecord(entry)
                && typeof entry.lorebook === 'string'
                && entry.lorebook.trim()) {
                const entryKey = await resolveWorldIdentityKey(resolveName, entry.lorebook);
                if (entryKey !== null && targetIdentityKeys.has(entryKey)) {
                    changed = true;
                    const personaAvatar = String(entry.avatar ?? '').trim();
                    if (personaAvatar) {
                        rollbackEntries.push({ avatar: personaAvatar, previousLorebook: entry.lorebook });
                    }
                    nextDedicatedPersonas.push({ ...entry, lorebook: '' });
                    continue;
                }
            }
            nextDedicatedPersonas.push(entry);
        }
        if (changed) {
            plans.push({
                avatar,
                currentDedicatedPersonas,
                nextDedicatedPersonas,
                rollbackEntries,
            });
        }
    }
    return plans;
}

/**
 * Deletes a single World Info book with optional version precondition and
 * `onlyIfUnbound` ownership enforcement, cleaning dangling SettingsRepo and
 * character dedicated persona references inside the atomic composite world mutation lock.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @param {{ expectedVersion?: string, onlyIfUnbound?: boolean, syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, deleted: true, name: string, updatedAvatars?: string[], settingsDelta: { operations: Array<object> } }>}
 */
export async function deleteWorldInfo(owner, name, { expectedVersion, onlyIfUnbound, syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!name || typeof name !== 'string') {
        throw new WorldInfoValidationError('World file must have a name');
    }
    if (expectedVersion !== undefined && (typeof expectedVersion !== 'string' || !expectedVersion)) {
        throw new WorldInfoValidationError('expectedVersion must identify the original world book save');
    }
    if (onlyIfUnbound !== undefined && typeof onlyIfUnbound !== 'boolean') {
        throw new WorldInfoValidationError('onlyIfUnbound must be a boolean');
    }
    assertWritable();

    const { handle } = resolvedOwner;
    const engine = getStorageEngine();
    const worldRepo = getWorldInfoRepo();
    const settingsRepo = getSettingsRepo();
    const hasCharDir = typeof resolvedOwner.directories?.characters === 'string'
        && resolvedOwner.directories.characters.length > 0;

    try {
        return await withOptionalSyncGate(resolvedOwner, syncGate, () =>
            withWorldReferenceOperation(engine, handle, async () => {
                const lockedAvatarSet = new Set();
                if (hasCharDir && !onlyIfUnbound) {
                    const identityResolver = await worldRepo.captureIdentity(handle);
                    const initialKey = await resolveWorldIdentityKey(identityResolver, name);
                    if (initialKey !== null) {
                        const initialMatches = await collectDedicatedPersonaAvatarsForWorldKeys(
                            resolvedOwner,
                            new Set([initialKey]),
                            identityResolver,
                        );
                        for (const avatar of initialMatches) {
                            lockedAvatarSet.add(avatar);
                        }
                    }
                }

                for (let attempt = 0; ; attempt += 1) {
                    const lockPaths = hasCharDir
                        ? [...lockedAvatarSet].map((avatar) => path.join(resolvedOwner.directories.characters, avatar)).sort()
                        : [];

                    const outcome = await withCharacterFileLocks(lockPaths, () =>
                        withCompositeWorldMutation(engine, handle, [name], async ({ resolveName }) => {
                            let capturedSettings;
                            let capturedResolveName = resolveName;
                            let dedicatedPlans = [];

                            if (hasCharDir && !onlyIfUnbound) {
                                const targetKey = await resolveWorldIdentityKey(resolveName, name);
                                if (targetKey !== null) {
                                    const targetKeys = new Set([targetKey]);
                                    const matchingAvatars = await collectDedicatedPersonaAvatarsForWorldKeys(
                                        resolvedOwner,
                                        targetKeys,
                                        resolveName,
                                    );
                                    const newlyBoundAvatars = matchingAvatars.filter((avatar) => !lockedAvatarSet.has(avatar));
                                    if (newlyBoundAvatars.length > 0) {
                                        return { retryAvatars: newlyBoundAvatars };
                                    }
                                    dedicatedPlans = await buildDedicatedPersonaLorebookCleanupPlans(
                                        resolvedOwner,
                                        matchingAvatars,
                                        targetKeys,
                                        resolveName,
                                    );
                                }
                            }

                            const deleted = await worldRepo.delete(handle, name, {
                                expectedVersion,
                                beforeDelete: onlyIfUnbound
                                    ? async (deletionResolveName) => {
                                        capturedResolveName = deletionResolveName;
                                        capturedSettings = (await settingsRepo.get(handle)) ?? null;
                                        await assertWorldNotBound(
                                            resolvedOwner.directories?.characters,
                                            name,
                                            undefined,
                                            capturedSettings,
                                            deletionResolveName,
                                            { owner: resolvedOwner },
                                        );
                                    }
                                    : undefined,
                            });

                            if (!deleted) {
                                throw new WorldInfoNotFoundError(`World Info '${name}' not found.`, {
                                    code: 'world_missing',
                                    details: { resourceState: 'missing' },
                                });
                            }

                            const deletedIdentityKey = await resolveWorldIdentityKey(capturedResolveName, name);
                            let settingsOps = [];
                            if (deletedIdentityKey !== null) {
                                const liveSettings = capturedSettings !== undefined
                                    ? capturedSettings
                                    : ((await settingsRepo.get(handle)) ?? null);
                                const cleanupPlan = await buildWorldSettingsCleanupPlan({
                                    liveSettings,
                                    deletedWorldIdentityKeys: new Set([deletedIdentityKey]),
                                    resolveName: capturedResolveName,
                                });
                                settingsOps = cleanupPlan.operations;
                                if (settingsOps.length > 0) {
                                    await settingsRepo.patch(handle, settingsOps);
                                }
                            }

                            const updatedAvatars = [];
                            const charRollbacks = [];
                            try {
                                for (const plan of dedicatedPlans) {
                                    await mergeCharacterAttributes(resolvedOwner, {
                                        update: {
                                            avatar: plan.avatar,
                                            data: { extensions: { luker: { dedicated_personas: plan.nextDedicatedPersonas } } },
                                        },
                                        syncGate: false,
                                    });
                                    charRollbacks.push(() => mergeCharacterAttributes(resolvedOwner, {
                                        update: {
                                            avatar: plan.avatar,
                                            data: { extensions: { luker: { dedicated_personas: plan.currentDedicatedPersonas } } },
                                        },
                                        syncGate: false,
                                    }));
                                    updatedAvatars.push(plan.avatar);
                                }
                            } catch (err) {
                                for (let i = charRollbacks.length - 1; i >= 0; i--) {
                                    try {
                                        await charRollbacks[i]();
                                    } catch (rollbackErr) {
                                        console.error('[worldinfo] failed to roll back character dedicated persona cleanup:', rollbackErr);
                                    }
                                }
                                throw err;
                            }

                            return {
                                done: {
                                    ok: true,
                                    deleted: true,
                                    name,
                                    ...(updatedAvatars.length > 0 ? { updatedAvatars } : {}),
                                    settingsDelta: { operations: settingsOps },
                                },
                            };
                        }),
                    );

                    if (outcome.done) {
                        return outcome.done;
                    }
                    if (attempt >= MAX_LOCK_EXPANSION_RETRIES) {
                        throw new WorldInfoConflictError('Concurrent character binding mutation prevented deletion.', {
                            code: 'concurrent_character_binding_mutation',
                            details: { name },
                        });
                    }
                    for (const avatar of outcome.retryAvatars) {
                        lockedAvatarSet.add(avatar);
                    }
                }
            }));
    } catch (error) {
        if (error instanceof ConflictError) {
            throw wrapWorldConflict(error, `Conflict deleting World Info '${name}'.`);
        }
        throw error;
    }
}

/**
 * Deletes one or more World Info books atomically, cleaning settings references
 * via the shared cleanup planner, optionally staging undo state in trash, and
 * rolling back all mutations on fault.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ names: string[], onlyIfUnbound?: boolean, undoable?: boolean, syncGate?: boolean }} params
 */
export async function deleteWorldInfoBatch(owner, {
    names,
    onlyIfUnbound = false,
    undoable = true,
    syncGate = true,
} = {}) {
    assertWritable();
    const resolvedOwner = resolveOwner(owner);
    if (!Array.isArray(names)) {
        throw new WorldInfoValidationError('names must be an array.');
    }
    if (typeof onlyIfUnbound !== 'boolean') {
        throw new WorldInfoValidationError('onlyIfUnbound must be a boolean.');
    }
    if (typeof undoable !== 'boolean') {
        throw new WorldInfoValidationError('undoable must be a boolean.');
    }

    const requestedNames = [];
    const seenReq = new Set();
    for (const raw of names) {
        const safe = assertSafeLookupSegment(raw, 'names[]');
        if (!seenReq.has(safe)) {
            seenReq.add(safe);
            requestedNames.push(safe);
        }
    }
    if (requestedNames.length === 0) {
        throw new WorldInfoValidationError('names must be a non-empty array.');
    }

    const { handle } = resolvedOwner;
    const engine = getStorageEngine();
    const worldRepo = getWorldInfoRepo();
    const settingsRepo = getSettingsRepo();
    const hasCharDir = typeof resolvedOwner.directories?.characters === 'string'
        && resolvedOwner.directories.characters.length > 0;

    try {
        return await withOptionalSyncGate(resolvedOwner, syncGate, () =>
            withWorldReferenceOperation(engine, handle, async () => {
                const lockedAvatarSet = new Set();
                if (hasCharDir && !onlyIfUnbound) {
                    const identityResolver = await worldRepo.captureIdentity(handle);
                    const initialKeys = new Set();
                    for (const name of requestedNames) {
                        const key = await resolveWorldIdentityKey(identityResolver, name);
                        if (key !== null) {
                            initialKeys.add(key);
                        }
                    }
                    const initialMatches = await collectDedicatedPersonaAvatarsForWorldKeys(
                        resolvedOwner,
                        initialKeys,
                        identityResolver,
                    );
                    for (const avatar of initialMatches) {
                        lockedAvatarSet.add(avatar);
                    }
                }

                for (let attempt = 0; ; attempt += 1) {
                    const lockPaths = hasCharDir
                        ? [...lockedAvatarSet].map((avatar) => path.join(resolvedOwner.directories.characters, avatar)).sort()
                        : [];

                    const outcome = await withCharacterFileLocks(lockPaths, () =>
                        withCompositeWorldMutation(engine, handle, requestedNames, async ({ resolveName }) => {
                            const resolvedWorlds = [];
                            const failed = [];
                            const seenCanonical = new Set();
                            const deletedWorldIdentityKeys = new Set();

                            for (const name of requestedNames) {
                                const readRes = await worldRepo.read(handle, name);
                                if (!readRes.exists) {
                                    if (requestedNames.length === 1) {
                                        throw new WorldInfoNotFoundError(`World Info '${name}' not found.`, { details: { name } });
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
                                    done: {
                                        ok: true,
                                        undoToken: null,
                                        expiresAt: null,
                                        deleted: [],
                                        failed,
                                        settingsDelta: { operations: [] },
                                    },
                                };
                            }

                            const liveSettings = (await settingsRepo.get(handle)) ?? null;
                            if (onlyIfUnbound) {
                                for (const world of resolvedWorlds) {
                                    await assertWorldNotBound(
                                        resolvedOwner.directories?.characters,
                                        world.canonicalName,
                                        null,
                                        liveSettings,
                                        resolveName,
                                        { owner: resolvedOwner },
                                    );
                                }
                            }

                            let dedicatedPlans = [];
                            if (hasCharDir && !onlyIfUnbound && deletedWorldIdentityKeys.size > 0) {
                                const matchingAvatars = await collectDedicatedPersonaAvatarsForWorldKeys(
                                    resolvedOwner,
                                    deletedWorldIdentityKeys,
                                    resolveName,
                                );
                                const newlyBoundAvatars = matchingAvatars.filter((avatar) => !lockedAvatarSet.has(avatar));
                                if (newlyBoundAvatars.length > 0) {
                                    return { retryAvatars: newlyBoundAvatars };
                                }
                                dedicatedPlans = await buildDedicatedPersonaLorebookCleanupPlans(
                                    resolvedOwner,
                                    matchingAvatars,
                                    deletedWorldIdentityKeys,
                                    resolveName,
                                );
                            }

                            const { operations: settingsOps, rollbackRules: settingsRollback } = await buildWorldSettingsCleanupPlan({
                                liveSettings,
                                deletedWorldIdentityKeys,
                                resolveName,
                            });

                            const characterDedicatedPersonaLorebookRollback = dedicatedPlans
                                .filter((plan) => plan.rollbackEntries.length > 0)
                                .map((plan) => ({
                                    avatarUrl: plan.avatar,
                                    entries: plan.rollbackEntries,
                                }));

                            let staged = null;
                            if (undoable !== false) {
                                staged = await stageTrashEntry(resolvedOwner, {
                                    kind: 'world_info',
                                    repoRecords: resolvedWorlds.map((world) => ({
                                        kind: 'world_info',
                                        name: world.canonicalName,
                                        doc: world.doc,
                                    })),
                                    ...(characterDedicatedPersonaLorebookRollback.length > 0
                                        ? { characterDedicatedPersonaLorebookRollback }
                                        : {}),
                                    settingsRollback,
                                    summary: { names: resolvedWorlds.map((w) => w.canonicalName) },
                                });
                            }

                            const repoRollbacks = [];
                            const updatedAvatars = [];
                            try {
                                // Delete worlds before patching settings so a fault on either step never
                                // needs settingsRepo.save rollback inside the active composite deletion scope
                                // (where deleted world references are rejected by assertReferences).
                                for (const world of resolvedWorlds) {
                                    await worldRepo.delete(handle, world.canonicalName);
                                    if (world.doc) {
                                        repoRollbacks.push(() => worldRepo.save(handle, world.canonicalName, world.doc));
                                    }
                                }

                                for (const plan of dedicatedPlans) {
                                    await mergeCharacterAttributes(resolvedOwner, {
                                        update: {
                                            avatar: plan.avatar,
                                            data: { extensions: { luker: { dedicated_personas: plan.nextDedicatedPersonas } } },
                                        },
                                        syncGate: false,
                                    });
                                    repoRollbacks.push(() => mergeCharacterAttributes(resolvedOwner, {
                                        update: {
                                            avatar: plan.avatar,
                                            data: { extensions: { luker: { dedicated_personas: plan.currentDedicatedPersonas } } },
                                        },
                                        syncGate: false,
                                    }));
                                    updatedAvatars.push(plan.avatar);
                                }

                                if (settingsOps.length > 0) {
                                    await settingsRepo.patch(handle, settingsOps);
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
                                    await rollbackStagedTrashEntry(resolvedOwner, staged);
                                }
                                throw err;
                            }

                            return {
                                done: {
                                    ok: true,
                                    undoToken: staged?.tokenId ?? null,
                                    expiresAt: staged?.expiresAt ?? null,
                                    deleted: resolvedWorlds.map((w) => w.canonicalName),
                                    failed,
                                    ...(updatedAvatars.length > 0 ? { updatedAvatars } : {}),
                                    settingsDelta: { operations: settingsOps },
                                },
                            };
                        }),
                    );

                    if (outcome.done) {
                        return outcome.done;
                    }
                    if (attempt >= MAX_LOCK_EXPANSION_RETRIES) {
                        throw new WorldInfoConflictError('Concurrent character binding mutation prevented batch deletion.', {
                            code: 'concurrent_character_binding_mutation',
                            details: { names: requestedNames },
                        });
                    }
                    for (const avatar of outcome.retryAvatars) {
                        lockedAvatarSet.add(avatar);
                    }
                }
            }));
    } catch (error) {
        if (error instanceof ConflictError) {
            throw wrapWorldConflict(error, 'Conflict during World Info batch delete.');
        }
        if (error instanceof NotFoundError) {
            throw new WorldInfoNotFoundError(error.message, { details: error.details });
        }
        if (error instanceof InvalidArgumentError || error instanceof TrashValidationError) {
            throw new WorldInfoValidationError(error.message);
        }
        if (error instanceof TrashConflictError) {
            throw new WorldInfoConflictError(error.message, {
                code: error.code || 'restore_collision',
                details: error.details,
            });
        }
        throw error;
    }
}
