import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import sanitize from 'sanitize-filename';

import { isCharacterFolderNameShared, readCharacterFolderName } from '../character-assets.js';
import { assertWorldNotBound } from '../character-world-ownership.js';
import { deleteRecentChatIndexEntriesUnderDirectory, invalidateRecentChatIndex } from '../chats/recent-index.js';
import { invalidateThumbnail } from '../media/thumbnails.js';
import { forbiddenRegExp } from '../middleware/validateFileName.js';
import { invalidateSkillMemoryIndex } from '../skills/index-invalidation.js';
import { collectCharacterBoundPresetStates } from '../presets/bound-state-lifecycle.js';
import { UnreadableResourceError } from '../storage/errors.js';
import { getChatRepo, getGroupRepo, getPresetRepo, getSettingsRepo, getStorageEngine, getWorldInfoRepo } from '../storage/index.js';
import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from '../storage/json-utils.js';
import { resolveConfinedMediaPath } from '../storage/media-path-guard.js';
import { assertWritable } from '../storage/read-only-mode.js';
import {
    resolveWorldIdentityKey,
    withCompositeWorldMutation,
    withWorldReferenceOperation,
} from '../storage/world-reference-coordination.js';
import { buildWorldSettingsCleanupPlan } from '../storage/world-settings-cleanup.js';
import { rollbackStagedTrashEntry, stageTrashEntry } from '../trash/service.js';
import { isPathUnderParent } from '../util.js';
import { invalidateAllCharacterCaches } from './cache.js';
import {
    getCharacterChatsFolder,
    requireCharactersDirectory,
    resolveCharacterPath,
    resolveCharacterSkillScopeDir,
    resolveHandle,
    withOptionalSyncGate,
} from './common.js';
import {
    CharacterForbiddenError,
    CharacterInvalidResourceError,
    CharacterNotFoundError,
    CharacterValidationError,
} from './errors.js';
import { normalizeCharacterLockKey, withCharacterFileLocks } from './locks.js';
import { getAllCharacterStateSidecarPaths } from './state.js';

/**
 * Deletes a character card, its state sidecars, thumbnail, read caches, CardApp files,
 * character-scoped skills, group memberships, settings references, and optionally its
 * chats and unshared name-keyed asset directories inside the atomic coordination lock.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {boolean} [options.deleteChats=false] Also delete all chats for this character
 * @param {boolean} [options.skipAssetCascade=false] Keep name-keyed sprites and gallery folders
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true }>}
 */
export async function deleteCharacter(owner, { avatarUrl, deleteChats = false, skipAssetCascade = false, syncGate = true } = {}) {
    resolveHandle(owner);
    if (typeof avatarUrl === 'string' && avatarUrl && avatarUrl !== sanitize(avatarUrl)) {
        throw new CharacterForbiddenError('Malicious filename prevented');
    }
    resolveCharacterPath(owner, avatarUrl);

    const dirName = getCharacterChatsFolder(avatarUrl);
    if (!dirName) {
        throw new CharacterForbiddenError('Character chats folder name is empty after sanitizing');
    }
    assertWritable();

    await deleteCharactersBatch(owner, {
        avatars: [avatarUrl],
        deleteChats: deleteChats === true,
        skipAssetCascade: Boolean(skipAssetCascade),
        undoable: false,
        syncGate,
    });
    return { ok: true };
}

function normalizeValidatedAvatars(owner, avatars) {
    if (!Array.isArray(avatars) || avatars.length === 0) {
        throw new CharacterValidationError('avatars must be a non-empty array.');
    }
    const resolvedCharsDir = path.resolve(requireCharactersDirectory(owner));
    const seenKeys = new Set();
    const targets = [];

    for (const raw of avatars) {
        if (typeof raw !== 'string' || !raw.trim()) {
            throw new CharacterValidationError('Each avatar entry must be a non-empty string.');
        }
        if (raw !== sanitize(raw) || forbiddenRegExp.test(raw) || raw === '.' || raw === '..') {
            throw new CharacterForbiddenError('Malicious filename prevented');
        }
        const avatarPath = path.resolve(resolvedCharsDir, raw);
        if (path.dirname(avatarPath) !== resolvedCharsDir) {
            throw new CharacterForbiddenError('Malicious filename prevented');
        }
        const dirName = getCharacterChatsFolder(raw);
        if (!dirName) {
            throw new CharacterForbiddenError('Character chats folder name is empty after sanitizing');
        }
        const lockKey = normalizeCharacterLockKey(avatarPath);
        if (seenKeys.has(lockKey)) {
            continue;
        }
        seenKeys.add(lockKey);
        targets.push({ avatar: raw, avatarPath, dirName, lockKey });
    }

    return targets;
}

function normalizeRequestedLorebooks(deleteLorebooks) {
    if (deleteLorebooks === undefined || deleteLorebooks === null) {
        return [];
    }
    if (!Array.isArray(deleteLorebooks)) {
        throw new CharacterValidationError('deleteLorebooks must be an array.');
    }
    const seen = new Set();
    const result = [];
    for (const raw of deleteLorebooks) {
        if (typeof raw !== 'string') {
            throw new CharacterValidationError('Each entry in deleteLorebooks must be a string.');
        }
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed)) {
            continue;
        }
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

async function normalizeValidatedMediaPaths(owner, mediaPaths) {
    if (mediaPaths === undefined || mediaPaths === null) {
        return [];
    }
    if (!Array.isArray(mediaPaths)) {
        throw new CharacterValidationError('mediaPaths must be an array.');
    }
    if (mediaPaths.length === 0) {
        return [];
    }
    const userRoot = owner?.directories?.root;
    if (typeof userRoot !== 'string' || !userRoot.trim()) {
        throw new CharacterValidationError('Missing user root directory for media deletion.');
    }
    const resolvedRoot = path.resolve(userRoot);
    const resolvedCharsDir = path.resolve(requireCharactersDirectory(owner));
    const userImagesDir = typeof owner?.directories?.userImages === 'string' && owner.directories.userImages.trim()
        ? path.resolve(owner.directories.userImages)
        : null;
    const allowedRoots = userImagesDir ? [userImagesDir, resolvedCharsDir] : [resolvedCharsDir];

    const seenDisk = new Set();
    const validated = [];

    for (const rawPath of mediaPaths) {
        if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || !rawPath.startsWith('/')) {
            throw new CharacterValidationError(`Invalid media path: ${String(rawPath)}`);
        }
        const resolved = await resolveConfinedMediaPath(resolvedRoot, rawPath, {
            allowedRoots,
            subdirOnlyRoots: [resolvedCharsDir],
            userImagesDir,
            allowSandboxTmp: false,
            rejectSymlinks: true,
            requireFile: true,
            mustExist: false,
        });
        if (!resolved) {
            throw new CharacterValidationError(`Invalid media path: ${rawPath}`);
        }
        if (seenDisk.has(resolved.diskPath)) {
            continue;
        }
        seenDisk.add(resolved.diskPath);
        if (!resolved.exists) {
            continue;
        }
        validated.push({
            clientPath: resolved.clientPath,
            diskPath: resolved.diskPath,
        });
    }

    return validated;
}

function stripDeletedCharLoreFromSettingsView(settingsDoc, deletedIdentifierSet) {
    if (!isPlainRecord(settingsDoc) || deletedIdentifierSet.size === 0) {
        return settingsDoc;
    }
    const clone = { ...settingsDoc };
    if (isPlainRecord(settingsDoc.world_info_settings?.world_info) && Array.isArray(settingsDoc.world_info_settings.world_info.charLore)) {
        clone.world_info_settings = {
            ...settingsDoc.world_info_settings,
            world_info: {
                ...settingsDoc.world_info_settings.world_info,
                charLore: settingsDoc.world_info_settings.world_info.charLore.filter(
                    (entry) => !(isPlainRecord(entry) && deletedIdentifierSet.has(entry.name)),
                ),
            },
        };
    }
    if (isPlainRecord(settingsDoc.world_info) && Array.isArray(settingsDoc.world_info.charLore)) {
        clone.world_info = {
            ...settingsDoc.world_info,
            charLore: settingsDoc.world_info.charLore.filter(
                (entry) => !(isPlainRecord(entry) && deletedIdentifierSet.has(entry.name)),
            ),
        };
    }
    return clone;
}

async function collectSettingsCleanupPlan({
    liveSettings,
    deletedAvatars,
    deletedIdentifierSet,
    deletedAvatarSet,
    deletedWorldIdentityKeys,
    resolveName,
}) {
    if (!isPlainRecord(liveSettings)) {
        return { operations: [], rollbackRules: [] };
    }

    const operations = [];
    const rollbackRules = [];

    // 1. tag_map
    if (isPlainRecord(liveSettings.tag_map)) {
        for (const avatar of deletedAvatars) {
            if (Object.prototype.hasOwnProperty.call(liveSettings.tag_map, avatar)) {
                operations.push({ op: 'remove', path: `/tag_map/${encodeJsonPointerSegment(avatar)}` });
                rollbackRules.push({
                    type: 'map_entry',
                    path: '/tag_map',
                    key: avatar,
                    value: cloneJsonRecord(liveSettings.tag_map[avatar]),
                });
            }
        }
    }

    // 2. extension_settings.note.chara
    const charNotes = liveSettings.extension_settings?.note?.chara;
    if (Array.isArray(charNotes)) {
        const matchedIndices = [];
        for (let idx = 0; idx < charNotes.length; idx++) {
            const entry = charNotes[idx];
            if (isPlainRecord(entry) && deletedIdentifierSet.has(entry.name)) {
                matchedIndices.push({ idx, entry });
            }
        }
        for (let i = matchedIndices.length - 1; i >= 0; i--) {
            operations.push({ op: 'remove', path: `/extension_settings/note/chara/${matchedIndices[i].idx}` });
        }
        for (const { idx, entry } of matchedIndices) {
            rollbackRules.push({
                type: 'array_item',
                path: '/extension_settings/note/chara',
                index: idx,
                matchBy: 'name',
                value: cloneJsonRecord(entry),
            });
        }
    }

    // 3. active_character
    if (typeof liveSettings.active_character === 'string' && deletedAvatarSet.has(liveSettings.active_character)) {
        operations.push({ op: 'remove', path: '/active_character' });
        rollbackRules.push({
            type: 'conditional_scalar',
            path: '/active_character',
            value: liveSettings.active_character,
            whenAbsentOrEmpty: true,
        });
    }

    // 4. extension_settings.gallery.folders
    const galleryFolders = liveSettings.extension_settings?.gallery?.folders;
    if (isPlainRecord(galleryFolders)) {
        for (const avatar of deletedAvatars) {
            if (Object.prototype.hasOwnProperty.call(galleryFolders, avatar)) {
                operations.push({
                    op: 'remove',
                    path: `/extension_settings/gallery/folders/${encodeJsonPointerSegment(avatar)}`,
                });
                rollbackRules.push({
                    type: 'map_entry',
                    path: '/extension_settings/gallery/folders',
                    key: avatar,
                    value: cloneJsonRecord(galleryFolders[avatar]),
                });
            }
        }
    }

    // 5. power_user.persona_descriptions.*.connections (character locks)
    const personaDescriptions = liveSettings.power_user?.persona_descriptions;
    if (isPlainRecord(personaDescriptions)) {
        for (const [personaKey, descriptor] of Object.entries(personaDescriptions)) {
            if (!isPlainRecord(descriptor) || !Array.isArray(descriptor.connections)) {
                continue;
            }
            const connBasePath = `/power_user/persona_descriptions/${encodeJsonPointerSegment(personaKey)}/connections`;
            const matchedConns = [];
            for (let idx = 0; idx < descriptor.connections.length; idx++) {
                const conn = descriptor.connections[idx];
                if (isPlainRecord(conn)
                    && (!conn.type || conn.type === 'character')
                    && typeof conn.id === 'string'
                    && deletedIdentifierSet.has(conn.id)) {
                    matchedConns.push({ idx, conn });
                }
            }
            for (let i = matchedConns.length - 1; i >= 0; i--) {
                operations.push({ op: 'remove', path: `${connBasePath}/${matchedConns[i].idx}` });
            }
            for (const { idx, conn } of matchedConns) {
                rollbackRules.push({
                    type: 'array_item',
                    path: connBasePath,
                    index: idx,
                    matchBy: ['type', 'id'],
                    value: cloneJsonRecord(conn),
                });
            }
        }
    }

    // 6. Legacy favourites / favorites character lists
    const cleanFavArray = (list, basePointer) => {
        if (!Array.isArray(list)) {
            return;
        }
        const matchedFavs = [];
        for (let idx = 0; idx < list.length; idx++) {
            const item = list[idx];
            if (typeof item === 'string' && deletedIdentifierSet.has(item)) {
                matchedFavs.push({ idx, item, matchBy: undefined });
            } else if (isPlainRecord(item) && typeof item.avatar === 'string' && deletedIdentifierSet.has(item.avatar)) {
                matchedFavs.push({ idx, item, matchBy: 'avatar' });
            } else if (isPlainRecord(item) && typeof item.name === 'string' && deletedIdentifierSet.has(item.name)) {
                matchedFavs.push({ idx, item, matchBy: 'name' });
            }
        }
        for (let i = matchedFavs.length - 1; i >= 0; i--) {
            operations.push({ op: 'remove', path: `${basePointer}/${matchedFavs[i].idx}` });
        }
        for (const { idx, item, matchBy } of matchedFavs) {
            rollbackRules.push({
                type: 'array_item',
                path: basePointer,
                index: idx,
                ...(matchBy ? { matchBy } : {}),
                value: cloneJsonRecord(item),
            });
        }
    };
    cleanFavArray(liveSettings.favourites, '/favourites');
    cleanFavArray(liveSettings.favorites, '/favorites');
    if (isPlainRecord(liveSettings.power_user)) {
        cleanFavArray(liveSettings.power_user.favourites, '/power_user/favourites');
        cleanFavArray(liveSettings.power_user.favorites, '/power_user/favorites');
    }

    // 7. WorldInfo & persona lorebook references (shared canonical planner)
    const worldPlan = await buildWorldSettingsCleanupPlan({
        liveSettings,
        deletedWorldIdentityKeys,
        deletedCharIdentifierSet: deletedIdentifierSet,
        resolveName,
    });
    operations.push(...worldPlan.operations);
    rollbackRules.push(...worldPlan.rollbackRules);

    return { operations, rollbackRules };
}

/**
 * Atomically deletes one or more characters along with optional chats, media files,
 * owned asset folders, CardApps, character-scoped skills, bound lorebooks, group
 * memberships, and settings references, staging a short-term trash entry for undo
 * when `undoable` is not `false`.
 *
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string[]} options.avatars Character PNG filenames
 * @param {boolean} [options.deleteChats=false] Also delete character chats and chat state sidecars
 * @param {string[]} [options.mediaPaths=[]] Client-relative media paths selected for deletion
 * @param {boolean} [options.skipAssetCascade=false] Skip automatic name-keyed sprite/gallery folder cascade
 * @param {string[]} [options.deleteLorebooks=[]] World/lorebook names to delete together with the cards
 * @param {boolean} [options.onlyIfUnboundLorebooks=true] Fail with ConflictError('world_in_use') if a surviving card still binds a target lorebook
 * @param {boolean} [options.undoable=true] Stage recoverable trash entry instead of hard deletion
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true, undoToken: string|null, expiresAt: number|null, deleted: string[], deletedChats: Record<string, string[]>, deletedMediaPaths: string[], updatedGroups: Array<object>, failed: Array<{ avatar: string, code: string, error: string }>, settingsDelta: { operations: Array<object> } }>}
 */
export async function deleteCharactersBatch(
    owner,
    {
        avatars,
        deleteChats = false,
        mediaPaths = [],
        skipAssetCascade = false,
        deleteLorebooks = [],
        onlyIfUnboundLorebooks = true,
        undoable = true,
        syncGate = true,
    } = {},
) {
    const handle = resolveHandle(owner);
    const targets = normalizeValidatedAvatars(owner, avatars);
    const requestedLorebooks = normalizeRequestedLorebooks(deleteLorebooks);
    const validatedMedia = await normalizeValidatedMediaPaths(owner, mediaPaths);
    assertWritable();

    const lockFilePaths = targets.map((t) => t.avatarPath);
    const engine = getStorageEngine();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, () =>
            withCharacterFileLocks(lockFilePaths, () =>
                withCompositeWorldMutation(engine, handle, requestedLorebooks, async ({ resolveName }) => {
                    const existingTargets = [];
                    const failed = [];

                    for (const target of targets) {
                        if (!fs.existsSync(target.avatarPath)) {
                            if (targets.length === 1) {
                                throw new CharacterNotFoundError('Character not found.');
                            }
                            failed.push({
                                avatar: target.avatar,
                                code: 'not_found',
                                error: 'Character not found.',
                            });
                            continue;
                        }
                        existingTargets.push(target);
                    }

                    if (existingTargets.length === 0) {
                        return {
                            ok: true,
                            undoToken: null,
                            expiresAt: null,
                            deleted: [],
                            deletedChats: {},
                            deletedMediaPaths: [],
                            updatedGroups: [],
                            failed,
                            settingsDelta: { operations: [] },
                        };
                    }

                    // Pre-validate readability of chats, chat states, and character-bound preset states
                    // per character before collecting fsMoves / groupUpdates / settingsOps so unreadable
                    // items in multi-character batches are isolated into `failed[]` without aborting
                    // valid siblings.
                    const chatRepo = getChatRepo();
                    const presetRepo = getPresetRepo();
                    const deletableTargets = [];
                    const repoRecords = [];
                    const deletedChats = {};
                    const capturedChatDirTargets = [];
                    const boundPresetStateSnapshots = [];

                    for (const target of existingTargets) {
                        let invalidReason = null;
                        const chatSnapshots = [];
                        const chatNames = [];
                        const targetChatRepoRecords = [];

                        if (deleteChats === true) {
                            const entries = await chatRepo.listForCharacter(handle, target.dirName);
                            for (const entry of entries) {
                                const chatName = entry?.key?.name;
                                if (!chatName) {
                                    continue;
                                }
                                let record;
                                try {
                                    record = await chatRepo.get(handle, target.dirName, chatName, { isGroup: false });
                                } catch (err) {
                                    if (err instanceof UnreadableResourceError) {
                                        if (undoable === false) {
                                            console.warn(`[characters] force-deleting unreadable chat "${chatName}" for ${target.avatar}`);
                                            chatNames.push(chatName);
                                            continue;
                                        }
                                        invalidReason = `Chat "${chatName}" is unreadable; retry with undoable: false to permanently delete it.`;
                                        break;
                                    }
                                    throw err;
                                }
                                if (!record) {
                                    continue;
                                }
                                const namespaces = await chatRepo.listStateNamespaces(handle, target.dirName, chatName, { isGroup: false });
                                const states = {};
                                if (namespaces.length > 0) {
                                    try {
                                        const batch = await chatRepo.getStateBatch(handle, target.dirName, chatName, namespaces, { isGroup: false });
                                        for (const [ns, doc] of Object.entries(batch || {})) {
                                            if (doc !== null && doc !== undefined) {
                                                states[ns] = cloneJsonRecord(doc);
                                            }
                                        }
                                    } catch (err) {
                                        if (err instanceof UnreadableResourceError) {
                                            if (undoable === false) {
                                                console.warn(`[characters] force-deleting unreadable chat state for "${chatName}" (${target.avatar}):`, err.message);
                                                for (const ns of namespaces) {
                                                    try {
                                                        const doc = await chatRepo.getState(handle, target.dirName, chatName, ns, { isGroup: false });
                                                        if (doc !== null && doc !== undefined) {
                                                            states[ns] = cloneJsonRecord(doc);
                                                        }
                                                    } catch (nsErr) {
                                                        if (!(nsErr instanceof UnreadableResourceError)) {
                                                            throw nsErr;
                                                        }
                                                    }
                                                }
                                            } else {
                                                invalidReason = `Chat state for "${chatName}" is unreadable; retry with undoable: false to permanently delete it.`;
                                                break;
                                            }
                                        } else {
                                            throw err;
                                        }
                                    }
                                }
                                chatSnapshots.push({ name: chatName, record: cloneJsonRecord(record), states });
                                chatNames.push(chatName);
                                targetChatRepoRecords.push({
                                    kind: 'chat',
                                    charDir: target.dirName,
                                    name: chatName,
                                    record: cloneJsonRecord(record),
                                    states,
                                });
                            }
                        }

                        let targetPresetSnapshots = [];
                        if (!invalidReason) {
                            try {
                                targetPresetSnapshots = await collectCharacterBoundPresetStates(
                                    presetRepo,
                                    handle,
                                    target.avatar,
                                    { allowUnreadable: undoable === false },
                                );
                            } catch (err) {
                                if (err?.code === 'PRESET_DOCUMENT_INVALID' || err instanceof UnreadableResourceError) {
                                    invalidReason = `Bound preset state for "${target.avatar}" is unreadable; retry with undoable: false to permanently delete it.`;
                                } else {
                                    throw err;
                                }
                            }
                        }

                        if (invalidReason) {
                            if (targets.length === 1) {
                                throw new CharacterInvalidResourceError(invalidReason);
                            }
                            failed.push({
                                avatar: target.avatar,
                                code: 'invalid_resource',
                                error: invalidReason,
                            });
                            continue;
                        }

                        deletableTargets.push(target);
                        if (deleteChats === true) {
                            if (chatNames.length > 0) {
                                deletedChats[target.avatar] = chatNames;
                            }
                            capturedChatDirTargets.push({ dirName: target.dirName, chatSnapshots });
                            repoRecords.push(...targetChatRepoRecords);
                        }
                        for (const snap of targetPresetSnapshots) {
                            boundPresetStateSnapshots.push(snap);
                            if (Object.keys(snap.states || {}).length > 0) {
                                repoRecords.push({
                                    kind: 'preset_state',
                                    apiId: snap.apiId,
                                    name: snap.name,
                                    states: cloneJsonRecord(snap.states),
                                });
                            }
                        }
                    }

                    if (deletableTargets.length === 0) {
                        return {
                            ok: true,
                            undoToken: null,
                            expiresAt: null,
                            deleted: [],
                            deletedChats: {},
                            deletedMediaPaths: [],
                            updatedGroups: [],
                            failed,
                            settingsDelta: { operations: [] },
                        };
                    }

                    const deletedAvatars = deletableTargets.map((t) => t.avatar);
                    const deletedAvatarSet = new Set(deletedAvatars);
                    const deletedIdentifierSet = new Set();
                    for (const target of deletableTargets) {
                        deletedIdentifierSet.add(target.avatar);
                        deletedIdentifierSet.add(target.dirName);
                    }

                    const settingsRepo = getSettingsRepo();
                    const liveSettings = (await settingsRepo.get(handle)) ?? null;
                    const worldRepo = getWorldInfoRepo();

                    // Resolve requested lorebooks and verify none remain bound by survivors before mutating.
                    const resolvedLorebooks = [];
                    const seenCanonicalWorlds = new Set();
                    const deletedWorldIdentityKeys = new Set();
                    for (const rawWorld of requestedLorebooks) {
                        const canonical = await resolveName(rawWorld);
                        if (!canonical || seenCanonicalWorlds.has(canonical)) {
                            continue;
                        }
                        const doc = await worldRepo.get(handle, canonical);
                        if (!doc) {
                            continue;
                        }
                        seenCanonicalWorlds.add(canonical);
                        const identityKey = await resolveWorldIdentityKey(resolveName, canonical);
                        if (identityKey !== null) {
                            deletedWorldIdentityKeys.add(identityKey);
                        }
                        resolvedLorebooks.push({ canonicalName: canonical, doc });
                    }

                    if (onlyIfUnboundLorebooks !== false && resolvedLorebooks.length > 0) {
                        const cleanedSettingsForCheck = stripDeletedCharLoreFromSettingsView(liveSettings, deletedIdentifierSet);
                        for (const world of resolvedLorebooks) {
                            await assertWorldNotBound(
                                requireCharactersDirectory(owner),
                                world.canonicalName,
                                null,
                                cleanedSettingsForCheck,
                                resolveName,
                                { excludeAvatars: deletedAvatars, owner },
                            );
                        }
                    }

                    // Collect filesystem moves without losing partial state if a later check throws.
                    const fsMoves = [];
                    const seenFsMovePaths = new Set();
                    const pushFsMove = (rawFrom, extra = {}) => {
                        const resolvedFrom = path.resolve(rawFrom);
                        if (seenFsMovePaths.has(resolvedFrom)) {
                            return;
                        }
                        seenFsMovePaths.add(resolvedFrom);
                        fsMoves.push({ from: resolvedFrom, ...extra });
                    };

                    const folderCandidates = new Set();
                    const resolvedCharsDir = path.resolve(requireCharactersDirectory(owner));
                    for (const target of deletableTargets) {
                        const folderName = await readCharacterFolderName(target.avatarPath);
                        if (folderName) {
                            folderCandidates.add(folderName);
                        }
                        pushFsMove(target.avatarPath, { kind: 'character_png' });
                        for (const sidecarPath of getAllCharacterStateSidecarPaths(target.avatarPath)) {
                            if (fs.existsSync(sidecarPath)) {
                                pushFsMove(sidecarPath, { kind: 'character_sidecar' });
                            }
                        }
                        if (typeof owner.directories?.cardApps === 'string' && owner.directories.cardApps) {
                            const cardAppsRoot = path.resolve(owner.directories.cardApps);
                            const safeCharId = sanitize(target.dirName);
                            if (safeCharId) {
                                const cardAppDir = path.resolve(cardAppsRoot, safeCharId);
                                if (cardAppDir !== cardAppsRoot && path.dirname(cardAppDir) === cardAppsRoot && fs.existsSync(cardAppDir)) {
                                    pushFsMove(cardAppDir, { kind: 'card_app_dir' });
                                }
                            }
                        }
                        const skillDir = resolveCharacterSkillScopeDir(owner, target.avatar);
                        if (skillDir && fs.existsSync(skillDir)) {
                            pushFsMove(skillDir, { kind: 'skill_dir', skillScope: true });
                        }
                    }

                    const movedOwnedDirs = [];
                    if (!skipAssetCascade && folderCandidates.size > 0) {
                        for (const folderName of folderCandidates) {
                            const shared = await isCharacterFolderNameShared(
                                resolvedCharsDir,
                                folderName,
                                { excludeAvatars: deletedAvatars, owner },
                            );
                            if (shared) {
                                console.warn(`Skipping asset cascade for "${folderName}": another card resolves to the same folder name.`);
                                continue;
                            }
                            const spriteDir = path.resolve(resolvedCharsDir, folderName);
                            if (spriteDir !== resolvedCharsDir && isPathUnderParent(resolvedCharsDir, spriteDir)) {
                                const stat = await fsPromises.lstat(spriteDir).catch(() => null);
                                if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
                                    pushFsMove(spriteDir, { kind: 'sprite_dir' });
                                    movedOwnedDirs.push(spriteDir);
                                }
                            }
                            if (typeof owner.directories?.userImages === 'string' && owner.directories.userImages) {
                                const userImagesRoot = path.resolve(owner.directories.userImages);
                                const galleryDir = path.resolve(userImagesRoot, folderName);
                                if (galleryDir !== userImagesRoot && isPathUnderParent(userImagesRoot, galleryDir)) {
                                    const stat = await fsPromises.lstat(galleryDir).catch(() => null);
                                    if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
                                        pushFsMove(galleryDir, { kind: 'gallery_dir' });
                                        movedOwnedDirs.push(galleryDir);
                                    }
                                }
                            }
                        }
                    }

                    const deletedMediaPaths = [];
                    for (const item of validatedMedia) {
                        deletedMediaPaths.push(item.clientPath);
                        if (!movedOwnedDirs.some((dirPath) => isPathUnderParent(dirPath, item.diskPath))) {
                            pushFsMove(item.diskPath, { kind: 'media' });
                        }
                    }

                    for (const world of resolvedLorebooks) {
                        repoRecords.push({
                            kind: 'world_info',
                            name: world.canonicalName,
                            doc: cloneJsonRecord(world.doc),
                        });
                    }

                    const groupRepo = getGroupRepo();
                    const groupRefs = await groupRepo.list(handle);
                    const groupUpdates = [];
                    const groupMemberRollback = [];
                    const updatedGroups = [];
                    for (const ref of groupRefs) {
                        const groupId = ref?.key?.id;
                        if (!groupId) {
                            continue;
                        }
                        const groupDoc = await groupRepo.get(handle, groupId);
                        if (!groupDoc) {
                            continue;
                        }
                        const members = Array.isArray(groupDoc.members) ? groupDoc.members : [];
                        const disabledMembers = Array.isArray(groupDoc.disabled_members) ? groupDoc.disabled_members : [];
                        const removedMembers = members.filter((m) => deletedAvatarSet.has(m));
                        const removedDisabled = disabledMembers.filter((m) => deletedAvatarSet.has(m));
                        if (removedMembers.length === 0 && removedDisabled.length === 0) {
                            continue;
                        }
                        const nextMembers = members.filter((m) => !deletedAvatarSet.has(m));
                        const nextDisabled = disabledMembers.filter((m) => !deletedAvatarSet.has(m));
                        const nextGroup = {
                            ...cloneJsonRecord(groupDoc),
                            members: nextMembers,
                            disabled_members: nextDisabled,
                        };
                        const resolvedGroupId = String(groupDoc.id ?? groupId);
                        groupUpdates.push({
                            groupId: String(groupId),
                            prevGroup: cloneJsonRecord(groupDoc),
                            nextGroup,
                        });
                        groupMemberRollback.push({
                            groupId: String(groupId),
                            members: removedMembers,
                            disabled_members: removedDisabled,
                        });
                        updatedGroups.push({
                            id: resolvedGroupId,
                            members: nextMembers,
                            disabled_members: nextDisabled,
                            chats: Array.isArray(nextGroup.chats) ? [...nextGroup.chats] : [],
                            chat_id: nextGroup.chat_id,
                        });
                    }

                    const { operations: settingsOps, rollbackRules: settingsRollback } = await collectSettingsCleanupPlan({
                        liveSettings,
                        deletedAvatars,
                        deletedIdentifierSet,
                        deletedAvatarSet,
                        deletedWorldIdentityKeys,
                        resolveName,
                    });

                    // Stage filesystem moves & manifest first so any fs failure aborts before Repo writes.
                    let staged = null;
                    if (undoable !== false) {
                        staged = await stageTrashEntry(owner, {
                            kind: 'character',
                            fsMoves,
                            repoRecords,
                            groupMemberRollback,
                            settingsRollback,
                            summary: { avatars: deletedAvatars },
                        });
                    }

                    const repoRollbacks = [];
                    try {
                        if (deleteChats === true) {
                            for (const { dirName, chatSnapshots } of capturedChatDirTargets) {
                                await chatRepo.deleteAllForCharacter(handle, dirName);
                                if (chatSnapshots.length > 0) {
                                    repoRollbacks.push(async () => {
                                        for (const snap of chatSnapshots) {
                                            await chatRepo.saveRaw(handle, dirName, snap.name, snap.record, { isGroup: false });
                                            for (const [ns, stateDoc] of Object.entries(snap.states || {})) {
                                                await chatRepo.setState(handle, dirName, snap.name, ns, stateDoc, { isGroup: false });
                                            }
                                        }
                                    });
                                }
                            }
                        }

                        for (const { groupId, prevGroup, nextGroup } of groupUpdates) {
                            await groupRepo.save(handle, groupId, nextGroup);
                            repoRollbacks.push(() => groupRepo.save(handle, groupId, prevGroup));
                        }

                        if (settingsOps.length > 0) {
                            const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                            await settingsRepo.patch(handle, settingsOps);
                            repoRollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                        }

                        for (const world of resolvedLorebooks) {
                            await worldRepo.delete(handle, world.canonicalName);
                            repoRollbacks.push(() => worldRepo.save(handle, world.canonicalName, world.doc));
                        }

                        for (const snap of boundPresetStateSnapshots) {
                            await presetRepo.deleteAllStates(handle, snap.apiId, snap.name);
                            repoRollbacks.push(async () => {
                                for (const [ns, stateDoc] of Object.entries(snap.states || {})) {
                                    await presetRepo.setState(handle, snap.apiId, snap.name, ns, stateDoc);
                                }
                            });
                        }

                        if (undoable === false) {
                            for (const move of fsMoves) {
                                await fsPromises.rm(move.from, { recursive: true, force: true });
                            }
                        }
                    } catch (err) {
                        for (let i = repoRollbacks.length - 1; i >= 0; i--) {
                            try {
                                await repoRollbacks[i]();
                            } catch (rollbackErr) {
                                console.error('[characters] failed to roll back batch deletion repo step:', rollbackErr);
                            }
                        }
                        if (staged) {
                            await rollbackStagedTrashEntry(owner, staged);
                        }
                        throw err;
                    }

                    // Clean up empty chat directories, avatar thumbnails, read caches, and skill index.
                    if (deleteChats === true) {
                        if (typeof owner.directories?.chats === 'string' && owner.directories.chats) {
                            for (const target of deletableTargets) {
                                const safeDirName = sanitize(target.dirName);
                                if (!safeDirName) {
                                    continue;
                                }
                                const removedChatsDir = path.join(owner.directories.chats, safeDirName);
                                await fsPromises.rm(removedChatsDir, { recursive: true, force: true }).catch(() => {});
                                await deleteRecentChatIndexEntriesUnderDirectory(owner, removedChatsDir);
                            }
                        } else {
                            await invalidateRecentChatIndex(owner);
                        }
                    }

                    if (typeof owner.directories?.thumbnailsAvatar === 'string' && owner.directories.thumbnailsAvatar) {
                        for (const avatar of deletedAvatars) {
                            invalidateThumbnail(owner.directories, 'avatar', avatar);
                        }
                    }
                    invalidateAllCharacterCaches(handle, {
                        filePaths: deletableTargets.map((t) => t.avatarPath),
                        avatars: deletedAvatars,
                    });
                    invalidateSkillMemoryIndex(handle);

                    return {
                        ok: true,
                        undoToken: staged?.tokenId ?? null,
                        expiresAt: staged?.expiresAt ?? null,
                        deleted: deletedAvatars,
                        deletedChats,
                        deletedMediaPaths,
                        updatedGroups,
                        failed,
                        settingsDelta: { operations: settingsOps },
                    };
                }),
            ),
        ),
    );
}
