import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import _ from 'lodash';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { isCharacterFolderNameShared } from '../character-assets.js';
import { invalidateRecentChatIndex } from '../chats/recent-index.js';
import { renameCharacterChats } from '../chats/service.js';
import { invalidateThumbnail } from '../media/thumbnails.js';
import { invalidateSkillMemoryIndex } from '../skills/index-invalidation.js';
import { planCharacterBoundPresetStateRename } from '../presets/bound-state-lifecycle.js';
import { ConflictError } from '../storage/errors.js';
import { getChatRepo, getGroupRepo, getPresetRepo, getSettingsRepo, getStorageEngine } from '../storage/index.js';
import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from '../storage/json-utils.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import { withCompositeWorldMutation, withWorldReferenceOperation, withWorldReferenceWrite } from '../storage/world-reference-coordination.js';
import { resolvePathWithinParent } from '../util.js';
import { invalidateAllCharacterCaches, readCharacterData } from './cache.js';
import { writeCharacterChatPointer } from './chat-pointer.js';
import {
    moveDirectoryAsync,
    removeEmptyDirIfPresent,
    requireCharactersDirectory,
    resolveCharacterPath,
    resolveCharacterSkillScopeDir,
    resolveHandle,
    resolveUniqueCharacterName,
    withOptionalSyncGate,
    writeCharacterCard,
} from './common.js';
import { CharacterNotFoundError, CharacterValidationError } from './errors.js';
import { normalizeCharacterLockKey, withCharacterFileLocks } from './locks.js';
import { getCharacter } from './read.js';
import { getAllCharacterStateSidecarPaths, renameAllCharacterStateSidecars } from './state.js';
import { getStoredCharaCardV2 } from './transforms.js';

function assertNoSidecarRenameCollision(sourceCharacterPath, targetCharacterPath) {
    const sourceParsed = path.parse(sourceCharacterPath);
    const targetParsed = path.parse(targetCharacterPath);
    const sourcePrefix = `${sourceParsed.name}.state.`;
    const targetPrefix = `${targetParsed.name}.state.`;
    for (const sourceFilePath of getAllCharacterStateSidecarPaths(sourceCharacterPath)) {
        const namespaceWithSuffix = path.basename(sourceFilePath).slice(sourcePrefix.length);
        const targetFilePath = path.join(targetParsed.dir, `${targetPrefix}${namespaceWithSuffix}`);
        if (fs.existsSync(targetFilePath)) {
            throw new ConflictError('rename_target_exists', { target: targetFilePath });
        }
    }
}

function normalizeFolderNameFromDisplay(displayName) {
    const sanitized = sanitize(String(displayName ?? '').trim());
    if (!sanitized || sanitized === '.' || sanitized === '..') {
        return '';
    }
    return sanitized;
}

/**
 * Renames a character card, migrating chats, card-app files, skills, state sidecars,
 * thumbnails, and read caches while preserving same-stem extension casing.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Existing character PNG filename
 * @param {string} options.newName New display name
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ avatar: string }>}
 */
export async function renameCharacter(owner, { avatarUrl, newName, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    const oldAvatarPath = resolveCharacterPath(owner, avatarUrl);
    if (typeof newName !== 'string' || !newName) {
        throw new CharacterValidationError('Both avatarUrl and newName are required.');
    }

    const sanitizedNewName = sanitize(newName);
    if (!sanitizedNewName) {
        throw new CharacterValidationError('New character name is invalid after sanitization.');
    }

    const oldAvatarName = avatarUrl;
    const oldInternalName = oldAvatarName.replace(/\.png$/i, '');
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, async () => {
            const newInternalName = await resolveUniqueCharacterName(owner, sanitizedNewName, {
                excludeInternalName: oldInternalName,
            });
            const sameInternalName = newInternalName === oldInternalName;
            const newAvatarName = sameInternalName ? oldAvatarName : `${newInternalName}.png`;
            const newAvatarPath = resolveCharacterPath(owner, newAvatarName);

            return await withCharacterFileLocks([oldAvatarPath, newAvatarPath], async () => {
                if (!fs.existsSync(oldAvatarPath)) {
                    throw new CharacterNotFoundError('Character not found.');
                }
                const rawOldData = await readCharacterData(oldAvatarPath);
                if (rawOldData === undefined) {
                    throw new Error('Failed to read character file');
                }

                const oldData = getStoredCharaCardV2(JSON.parse(rawOldData));
                _.set(oldData, 'data.name', sanitizedNewName);
                const newData = JSON.stringify(oldData);

                const cardAppsDir = owner.directories?.cardApps;
                const oldCardAppsPath = typeof cardAppsDir === 'string' && cardAppsDir
                    ? path.join(cardAppsDir, oldInternalName)
                    : '';
                const newCardAppsPath = typeof cardAppsDir === 'string' && cardAppsDir
                    ? path.join(cardAppsDir, newInternalName)
                    : '';
                if (!sameInternalName && oldCardAppsPath && fs.existsSync(oldCardAppsPath) && fs.existsSync(newCardAppsPath)) {
                    throw new Error(`CardApp directory already exists: ${newCardAppsPath}`);
                }

                const oldSkillDir = resolveCharacterSkillScopeDir(owner, oldAvatarName);
                const newSkillDir = resolveCharacterSkillScopeDir(owner, newAvatarName);
                if (oldAvatarName !== newAvatarName && oldSkillDir && newSkillDir && fs.existsSync(oldSkillDir)) {
                    const sameCaseAlias = normalizeCharacterLockKey(oldSkillDir) === normalizeCharacterLockKey(newSkillDir);
                    if (!sameCaseAlias && fs.existsSync(newSkillDir)) {
                        throw new ConflictError('rename_target_exists', { target: newSkillDir });
                    }
                }

                const presetRepo = getPresetRepo();
                const boundPresetStatePlans = !sameInternalName
                    ? await planCharacterBoundPresetStateRename(presetRepo, handle, oldAvatarName, newAvatarName)
                    : [];

                await writeCharacterCard(owner, {
                    inputFile: oldAvatarPath,
                    data: newData,
                    outputFile: newInternalName,
                    outputFileName: newAvatarName,
                    syncGate: false,
                });

                if (!sameInternalName) {
                    await getChatRepo().renameCharDir(handle, oldInternalName, newInternalName);

                    if (typeof owner.directories?.chats === 'string' && owner.directories.chats) {
                        const oldChatsPath = path.join(owner.directories.chats, oldInternalName);
                        const newChatsPath = path.join(owner.directories.chats, newInternalName);
                        await moveDirectoryAsync(oldChatsPath, newChatsPath);
                    }

                    if (oldCardAppsPath && newCardAppsPath && fs.existsSync(oldCardAppsPath) && !fs.existsSync(newCardAppsPath)) {
                        await fsPromises.mkdir(path.dirname(newCardAppsPath), { recursive: true });
                        await fsPromises.rename(oldCardAppsPath, newCardAppsPath);
                    }

                    renameAllCharacterStateSidecars(oldAvatarPath, newAvatarPath);

                    for (const plan of boundPresetStatePlans) {
                        await presetRepo.renameStates(handle, plan.apiId, plan.oldKey, plan.newKey);
                    }

                    if (oldSkillDir && newSkillDir && fs.existsSync(oldSkillDir)) {
                        await fsPromises.mkdir(path.dirname(newSkillDir), { recursive: true });
                        await fsPromises.rename(oldSkillDir, newSkillDir);
                    }

                    await withWorldReferenceWrite(getStorageEngine(), handle, async () => {
                        await fsPromises.unlink(oldAvatarPath);
                    });

                    if (typeof owner.directories?.thumbnailsAvatar === 'string' && owner.directories.thumbnailsAvatar) {
                        invalidateThumbnail(owner.directories, 'avatar', oldAvatarName);
                    }
                    invalidateAllCharacterCaches(handle, {
                        filePaths: [oldAvatarPath],
                        avatars: [oldAvatarName],
                    });
                    invalidateSkillMemoryIndex(handle);
                }

                await invalidateRecentChatIndex(owner);
                return { avatar: newAvatarName };
            });
        }),
    );
}

function buildCharacterRenameSettingsOps(
    liveSettings,
    { oldAvatarName, newAvatarName, oldInternalName, newInternalName, oldFolder, newFolder, userImagesDir },
) {
    const workingDoc = isPlainRecord(liveSettings) ? cloneJsonRecord(liveSettings) : {};
    const ops = [];

    const emitAndApply = (opObj) => {
        const cloned = cloneJsonRecord(opObj);
        applyJsonPatch(workingDoc, [cloned], { mutate: true });
        ops.push(cloned);
    };

    const ensureObjectContainer = (segments) => {
        let current = workingDoc;
        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            if (!isPlainRecord(current)) {
                return false;
            }
            const pointer = `/${segments.slice(0, i + 1).map(encodeJsonPointerSegment).join('/')}`;
            const hasOwn = Object.prototype.hasOwnProperty.call(current, seg);
            if (!hasOwn || current[seg] === undefined || current[seg] === null) {
                emitAndApply({
                    op: hasOwn ? 'replace' : 'add',
                    path: pointer,
                    value: {},
                });
            }
            current = current[seg];
        }
        return isPlainRecord(current);
    };

    const renameCharListEntries = (entries, basePointer) => {
        if (!Array.isArray(entries)) {
            return;
        }
        for (let idx = 0; idx < entries.length; idx++) {
            const entry = entries[idx];
            if (!isPlainRecord(entry)) {
                continue;
            }
            if (entry.name === oldInternalName && oldInternalName !== newInternalName) {
                emitAndApply({ op: 'replace', path: `${basePointer}/${idx}/name`, value: newInternalName });
            } else if (entry.name === oldAvatarName && oldAvatarName !== newAvatarName) {
                emitAndApply({ op: 'replace', path: `${basePointer}/${idx}/name`, value: newAvatarName });
            }
        }
    };

    // 1. tag_map
    if (oldAvatarName !== newAvatarName
        && isPlainRecord(workingDoc.tag_map)
        && Object.prototype.hasOwnProperty.call(workingDoc.tag_map, oldAvatarName)) {
        const tagsVal = cloneJsonRecord(workingDoc.tag_map[oldAvatarName]);
        const hasTarget = Object.prototype.hasOwnProperty.call(workingDoc.tag_map, newAvatarName);
        emitAndApply({
            op: hasTarget ? 'replace' : 'add',
            path: `/tag_map/${encodeJsonPointerSegment(newAvatarName)}`,
            value: tagsVal,
        });
        emitAndApply({
            op: 'remove',
            path: `/tag_map/${encodeJsonPointerSegment(oldAvatarName)}`,
        });
    }

    // 2. world_info_settings.world_info.charLore & legacy world_info.charLore
    if (isPlainRecord(workingDoc.world_info_settings?.world_info)) {
        renameCharListEntries(workingDoc.world_info_settings.world_info.charLore, '/world_info_settings/world_info/charLore');
    }
    if (isPlainRecord(workingDoc.world_info)) {
        renameCharListEntries(workingDoc.world_info.charLore, '/world_info/charLore');
    }

    // 3. extension_settings.note.chara
    if (isPlainRecord(workingDoc.extension_settings?.note)) {
        renameCharListEntries(workingDoc.extension_settings.note.chara, '/extension_settings/note/chara');
    }

    // 4. extension_settings.gallery.folders (never move user/images/<oldFolder>; re-bind in settings instead)
    const existingFolders = isPlainRecord(workingDoc.extension_settings?.gallery?.folders)
        ? workingDoc.extension_settings.gallery.folders
        : null;
    const hasOldGalleryKey = Boolean(existingFolders && Object.prototype.hasOwnProperty.call(existingFolders, oldAvatarName));
    const existingGalleryBinding = hasOldGalleryKey
        && typeof existingFolders[oldAvatarName] === 'string'
        && existingFolders[oldAvatarName].length > 0
        ? existingFolders[oldAvatarName]
        : null;
    const oldGalleryDirExists = Boolean(
        userImagesDir
        && oldFolder
        && oldFolder !== newFolder
        && fs.existsSync(path.join(userImagesDir, oldFolder)),
    );
    const targetGalleryFolder = existingGalleryBinding ?? (oldGalleryDirExists ? oldFolder : null);

    if (oldAvatarName !== newAvatarName) {
        if (targetGalleryFolder !== null) {
            if (ensureObjectContainer(['extension_settings', 'gallery', 'folders'])) {
                const foldersObj = workingDoc.extension_settings.gallery.folders;
                const hasNewKey = Object.prototype.hasOwnProperty.call(foldersObj, newAvatarName);
                emitAndApply({
                    op: hasNewKey ? 'replace' : 'add',
                    path: `/extension_settings/gallery/folders/${encodeJsonPointerSegment(newAvatarName)}`,
                    value: targetGalleryFolder,
                });
                if (Object.prototype.hasOwnProperty.call(foldersObj, oldAvatarName)) {
                    emitAndApply({
                        op: 'remove',
                        path: `/extension_settings/gallery/folders/${encodeJsonPointerSegment(oldAvatarName)}`,
                    });
                }
            }
        } else if (hasOldGalleryKey) {
            emitAndApply({
                op: 'remove',
                path: `/extension_settings/gallery/folders/${encodeJsonPointerSegment(oldAvatarName)}`,
            });
        }
    } else if (existingGalleryBinding === null && oldGalleryDirExists) {
        if (ensureObjectContainer(['extension_settings', 'gallery', 'folders'])) {
            const foldersObj = workingDoc.extension_settings.gallery.folders;
            const hasNewKey = Object.prototype.hasOwnProperty.call(foldersObj, newAvatarName);
            emitAndApply({
                op: hasNewKey ? 'replace' : 'add',
                path: `/extension_settings/gallery/folders/${encodeJsonPointerSegment(newAvatarName)}`,
                value: oldFolder,
            });
        }
    }

    // 5. active_character
    if (oldAvatarName !== newAvatarName && workingDoc.active_character === oldAvatarName) {
        emitAndApply({ op: 'replace', path: '/active_character', value: newAvatarName });
    }

    return ops;
}

function rewriteGroupChatMessages(body, { oldAvatarName, newAvatarName, newDisplayName }) {
    if (!Array.isArray(body) || body.length === 0) {
        return { changed: false, nextBody: body };
    }

    const encodedOld = encodeURIComponent(oldAvatarName);
    const encodedNew = encodeURIComponent(newAvatarName);
    let changed = false;

    const nextBody = body.map((message) => {
        if (!message || typeof message !== 'object' || Object.hasOwn(message, 'chat_metadata')) {
            return message;
        }
        if (message.is_user || message.is_system) {
            return message;
        }
        if (typeof message.original_avatar === 'string' && message.original_avatar.length > 0 && message.original_avatar !== oldAvatarName) {
            return message;
        }

        const hasForceAvatar = typeof message.force_avatar === 'string' && message.force_avatar.length > 0;
        const matchesEncoded = hasForceAvatar && message.force_avatar.includes(encodedOld);
        const matchesRaw = hasForceAvatar && encodedOld !== oldAvatarName && message.force_avatar.includes(oldAvatarName);
        const matchesOriginal = message.original_avatar === oldAvatarName;
        if (!matchesEncoded && !matchesRaw && !matchesOriginal) {
            return message;
        }

        let nextForceAvatar = message.force_avatar;
        if (matchesEncoded) {
            nextForceAvatar = message.force_avatar.replace(encodedOld, encodedNew);
        } else if (matchesRaw) {
            nextForceAvatar = message.force_avatar.replace(oldAvatarName, newAvatarName);
        }

        const msgChanged = message.name !== newDisplayName
            || nextForceAvatar !== message.force_avatar
            || message.original_avatar !== newAvatarName;
        if (!msgChanged) {
            return message;
        }

        changed = true;
        return {
            ...message,
            name: newDisplayName,
            ...(nextForceAvatar !== undefined ? { force_avatar: nextForceAvatar } : {}),
            original_avatar: newAvatarName,
        };
    });

    return { changed, nextBody };
}

async function captureSoloChatSnapshots(chatRepo, handle, charDir) {
    const entries = await chatRepo.listForCharacter(handle, charDir);
    const snapshots = [];
    const existingNames = new Set();
    for (const entry of entries) {
        const name = entry?.key?.name;
        if (!name) {
            continue;
        }
        existingNames.add(name);
        let record;
        try {
            record = await chatRepo.get(handle, charDir, name, { isGroup: false });
        } catch {
            continue;
        }
        if (!record) {
            continue;
        }
        const namespaces = await chatRepo.listStateNamespaces(handle, charDir, name, { isGroup: false });
        const states = {};
        if (namespaces.length > 0) {
            const batch = await chatRepo.getStateBatch(handle, charDir, name, namespaces, { isGroup: false });
            for (const [ns, doc] of Object.entries(batch || {})) {
                if (doc !== null && doc !== undefined) {
                    states[ns] = cloneJsonRecord(doc);
                }
            }
        }
        snapshots.push({ name, record: cloneJsonRecord(record), states });
    }
    return { existingNames, snapshots };
}

/**
 * Atomically renames a character card across PNG metadata, solo chats, card-app files,
 * state sidecars, character-scoped skills, unshared expression sprites, group memberships,
 * group chat messages, and settings references inside the storage coordination DAG.
 *
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Existing character PNG filename
 * @param {string} options.newName New display name
 * @param {boolean} [options.renameChats=true] Update speaker name in solo chats
 * @param {boolean} [options.renameSprites=true] Move unshared expression sprites folder when name changes
 * @param {string} [options.previousDisplayName=''] Optional prior display name for auto-named chat files
 * @param {boolean} [options.renameChatFiles=false] Also rename auto-named solo chat files
 * @param {string} [options.activeChat=''] Active solo chat base/filename
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true, oldAvatar: string, newAvatar: string, character: object, updatedGroups: Array<object>, settingsDelta: { operations: Array<object> }, renamedSpriteFolder: string | null }>}
 */
export async function renameCharacterAtomic(
    owner,
    {
        avatarUrl,
        newName,
        renameChats = true,
        renameSprites = true,
        previousDisplayName = '',
        renameChatFiles = false,
        activeChat = '',
        syncGate = true,
    } = {},
) {
    const handle = resolveHandle(owner);
    const charactersDir = requireCharactersDirectory(owner);
    const oldAvatarPath = resolveCharacterPath(owner, avatarUrl);
    if (typeof newName !== 'string' || !newName) {
        throw new CharacterValidationError('Both avatarUrl and newName are required.');
    }

    const sanitizedNewName = sanitize(newName);
    if (!sanitizedNewName) {
        throw new CharacterValidationError('New character name is invalid after sanitization.');
    }
    assertWritable();

    const oldAvatarName = avatarUrl;
    const oldInternalName = oldAvatarName.replace(/\.png$/i, '');
    assertWritable();
    const engine = getStorageEngine();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, async () => {
            while (true) {
                const newInternalName = await resolveUniqueCharacterName(owner, sanitizedNewName, {
                    excludeInternalName: oldInternalName,
                });
                const sameInternalName = newInternalName === oldInternalName;
                const newAvatarName = sameInternalName ? oldAvatarName : `${newInternalName}.png`;
                const newAvatarPath = resolveCharacterPath(owner, newAvatarName);

                const outcome = await withCharacterFileLocks([oldAvatarPath, newAvatarPath], () =>
                    withCompositeWorldMutation(engine, handle, [], async () => {
                        if (!fs.existsSync(oldAvatarPath)) {
                            throw new CharacterNotFoundError('Character not found.');
                        }
                        if (!sameInternalName && fs.existsSync(newAvatarPath)) {
                            return { retry: true };
                        }

                        const rawOldData = await readCharacterData(oldAvatarPath);
                        if (rawOldData === undefined) {
                            throw new Error('Failed to read character file');
                        }

                        const oldData = getStoredCharaCardV2(JSON.parse(rawOldData));
                        const oldDisplayName = String(oldData?.data?.name ?? oldData?.name ?? '').trim();
                        const oldFolder = normalizeFolderNameFromDisplay(oldDisplayName);
                        const newFolder = normalizeFolderNameFromDisplay(sanitizedNewName);

                        _.set(oldData, 'data.name', sanitizedNewName);
                        const newData = JSON.stringify(oldData);

                        const cardAppsDir = owner.directories?.cardApps;
                        const oldCardAppsPath = typeof cardAppsDir === 'string' && cardAppsDir
                            ? path.join(cardAppsDir, oldInternalName)
                            : '';
                        const newCardAppsPath = typeof cardAppsDir === 'string' && cardAppsDir
                            ? path.join(cardAppsDir, newInternalName)
                            : '';
                        if (!sameInternalName && oldCardAppsPath && fs.existsSync(oldCardAppsPath) && fs.existsSync(newCardAppsPath)) {
                            throw new ConflictError('rename_target_exists', { target: newCardAppsPath });
                        }

                        const oldSkillDir = resolveCharacterSkillScopeDir(owner, oldAvatarName);
                        const newSkillDir = resolveCharacterSkillScopeDir(owner, newAvatarName);
                        if (oldAvatarName !== newAvatarName && oldSkillDir && newSkillDir && fs.existsSync(oldSkillDir)) {
                            const sameCaseAlias = normalizeCharacterLockKey(oldSkillDir) === normalizeCharacterLockKey(newSkillDir);
                            if (!sameCaseAlias && fs.existsSync(newSkillDir)) {
                                throw new ConflictError('rename_target_exists', { target: newSkillDir });
                            }
                        }

                        if (!sameInternalName) {
                            assertNoSidecarRenameCollision(oldAvatarPath, newAvatarPath);
                        }

                        const presetRepo = getPresetRepo();
                        const boundPresetStatePlans = !sameInternalName
                            ? await planCharacterBoundPresetStateRename(presetRepo, handle, oldAvatarName, newAvatarName)
                            : [];

                        let spriteMovePlan = null;
                        if (renameSprites !== false && oldFolder && newFolder && oldFolder !== newFolder) {
                            const resolvedCharsDir = path.resolve(charactersDir);
                            const oldSpriteDir = resolvePathWithinParent(resolvedCharsDir, oldFolder);
                            const newSpriteDir = resolvePathWithinParent(resolvedCharsDir, newFolder);
                            if (oldSpriteDir && newSpriteDir && oldSpriteDir !== resolvedCharsDir && newSpriteDir !== resolvedCharsDir) {
                                const oldSpriteStat = await fsPromises.lstat(oldSpriteDir).catch(() => null);
                                const newSpriteExists = await fsPromises.lstat(newSpriteDir).then(() => true, (err) => err?.code !== 'ENOENT');
                                if (oldSpriteStat && !oldSpriteStat.isSymbolicLink() && oldSpriteStat.isDirectory() && !newSpriteExists) {
                                    const shared = await isCharacterFolderNameShared(resolvedCharsDir, oldFolder, {
                                        excludeAvatars: [oldAvatarName],
                                        owner,
                                    });
                                    if (!shared) {
                                        spriteMovePlan = { from: oldSpriteDir, to: newSpriteDir, folder: newFolder };
                                    }
                                }
                            }
                        }

                        const settingsRepo = getSettingsRepo();
                        const liveSettings = (await settingsRepo.get(handle)) ?? null;
                        const userImagesDir = typeof owner.directories?.userImages === 'string' && owner.directories.userImages
                            ? owner.directories.userImages
                            : '';
                        const settingsOps = buildCharacterRenameSettingsOps(liveSettings, {
                            oldAvatarName,
                            newAvatarName,
                            oldInternalName,
                            newInternalName,
                            oldFolder,
                            newFolder,
                            userImagesDir,
                        });

                        const groupRepo = getGroupRepo();
                        const chatRepo = getChatRepo();
                        const groupRefs = await groupRepo.list(handle);
                        const groupUpdatePlans = [];
                        const groupChatPlans = [];
                        const updatedGroups = [];
                        const seenGroupChatIds = new Set();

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
                            if (!members.includes(oldAvatarName) && !disabledMembers.includes(oldAvatarName)) {
                                continue;
                            }

                            const nextMembers = oldAvatarName !== newAvatarName
                                ? members.map((m) => (m === oldAvatarName ? newAvatarName : m))
                                : [...members];
                            const nextDisabled = oldAvatarName !== newAvatarName
                                ? disabledMembers.map((m) => (m === oldAvatarName ? newAvatarName : m))
                                : [...disabledMembers];

                            const nextGroup = {
                                ...cloneJsonRecord(groupDoc),
                                members: nextMembers,
                                disabled_members: nextDisabled,
                            };
                            const resolvedGroupId = String(groupDoc.id ?? groupId);

                            if (oldAvatarName !== newAvatarName) {
                                groupUpdatePlans.push({
                                    groupId: String(groupId),
                                    prevGroup: cloneJsonRecord(groupDoc),
                                    nextGroup,
                                });
                            }
                            updatedGroups.push({
                                id: resolvedGroupId,
                                members: nextMembers,
                                disabled_members: nextDisabled,
                                chats: Array.isArray(nextGroup.chats) ? [...nextGroup.chats] : [],
                                chat_id: nextGroup.chat_id,
                            });

                            for (const rawChatId of Array.isArray(groupDoc.chats) ? groupDoc.chats : []) {
                                const cleanChatId = stripJsonlExt(String(rawChatId ?? '').trim());
                                if (!cleanChatId || seenGroupChatIds.has(cleanChatId)) {
                                    continue;
                                }
                                seenGroupChatIds.add(cleanChatId);
                                const existingChat = await chatRepo.get(handle, '', cleanChatId, { isGroup: true, groupId: cleanChatId });
                                if (!existingChat || !Array.isArray(existingChat.body)) {
                                    continue;
                                }
                                const { changed, nextBody } = rewriteGroupChatMessages(existingChat.body, {
                                    oldAvatarName,
                                    newAvatarName,
                                    newDisplayName: sanitizedNewName,
                                });
                                if (changed) {
                                    groupChatPlans.push({
                                        chatId: cleanChatId,
                                        existingChat: cloneJsonRecord(existingChat),
                                        nextBody,
                                    });
                                }
                            }
                        }

                        const origOldBuffer = sameInternalName ? await fsPromises.readFile(oldAvatarPath) : null;
                        const rollbacks = [];
                        let renamedSpriteFolder = null;
                        let chatMigration = null;

                        try {
                            await writeCharacterCard(owner, {
                                inputFile: oldAvatarPath,
                                data: newData,
                                outputFile: newInternalName,
                                outputFileName: newAvatarName,
                                syncGate: false,
                            });
                            rollbacks.push(async () => {
                                if (sameInternalName) {
                                    writeFileAtomicSync(oldAvatarPath, origOldBuffer);
                                    invalidateAllCharacterCaches(handle, {
                                        filePaths: [oldAvatarPath],
                                        avatars: [oldAvatarName],
                                    });
                                } else {
                                    await fsPromises.rm(newAvatarPath, { force: true });
                                    invalidateAllCharacterCaches(handle, {
                                        filePaths: [newAvatarPath],
                                        avatars: [newAvatarName],
                                    });
                                }
                            });

                            if (!sameInternalName) {
                                const newChatsPath = typeof owner.directories?.chats === 'string' && owner.directories.chats
                                    ? path.join(owner.directories.chats, newInternalName)
                                    : '';
                                const newChatsPathExistedBefore = Boolean(newChatsPath && fs.existsSync(newChatsPath));
                                const movedChatCount = await chatRepo.renameCharDir(handle, oldInternalName, newInternalName);
                                if (movedChatCount > 0 || !newChatsPathExistedBefore) {
                                    rollbacks.push(async () => {
                                        if (movedChatCount > 0) {
                                            await chatRepo.renameCharDir(handle, newInternalName, oldInternalName);
                                        }
                                        if (!newChatsPathExistedBefore && newChatsPath) {
                                            await removeEmptyDirIfPresent(newChatsPath);
                                        }
                                    });
                                }

                                if (typeof owner.directories?.chats === 'string' && owner.directories.chats) {
                                    const oldChatsPath = path.join(owner.directories.chats, oldInternalName);
                                    await moveDirectoryAsync(oldChatsPath, newChatsPath, rollbacks);
                                }

                                if (oldCardAppsPath && newCardAppsPath && fs.existsSync(oldCardAppsPath)) {
                                    await fsPromises.mkdir(path.dirname(newCardAppsPath), { recursive: true });
                                    await fsPromises.rename(oldCardAppsPath, newCardAppsPath);
                                    rollbacks.push(async () => {
                                        if (fs.existsSync(newCardAppsPath) && !fs.existsSync(oldCardAppsPath)) {
                                            await fsPromises.rename(newCardAppsPath, oldCardAppsPath);
                                        }
                                    });
                                }

                                const oldSidecars = getAllCharacterStateSidecarPaths(oldAvatarPath);
                                if (oldSidecars.length > 0) {
                                    renameAllCharacterStateSidecars(oldAvatarPath, newAvatarPath);
                                    rollbacks.push(() => {
                                        renameAllCharacterStateSidecars(newAvatarPath, oldAvatarPath);
                                    });
                                }

                                for (const plan of boundPresetStatePlans) {
                                    await presetRepo.renameStates(handle, plan.apiId, plan.oldKey, plan.newKey);
                                    rollbacks.push(async () => {
                                        await presetRepo.deleteAllStates(handle, plan.apiId, plan.newKey);
                                        for (const [ns, stateDoc] of Object.entries(plan.states)) {
                                            await presetRepo.setState(handle, plan.apiId, plan.oldKey, ns, stateDoc);
                                        }
                                    });
                                }

                                if (oldSkillDir && newSkillDir && fs.existsSync(oldSkillDir)) {
                                    await fsPromises.mkdir(path.dirname(newSkillDir), { recursive: true });
                                    await fsPromises.rename(oldSkillDir, newSkillDir);
                                    rollbacks.push(async () => {
                                        if (fs.existsSync(newSkillDir) && !fs.existsSync(oldSkillDir)) {
                                            await fsPromises.rename(newSkillDir, oldSkillDir);
                                        }
                                    });
                                }
                            }

                            if (spriteMovePlan) {
                                await fsPromises.mkdir(path.dirname(spriteMovePlan.to), { recursive: true });
                                await fsPromises.rename(spriteMovePlan.from, spriteMovePlan.to);
                                renamedSpriteFolder = spriteMovePlan.folder;
                                rollbacks.push(async () => {
                                    if (fs.existsSync(spriteMovePlan.to) && !fs.existsSync(spriteMovePlan.from)) {
                                        await fsPromises.rename(spriteMovePlan.to, spriteMovePlan.from);
                                    }
                                });
                            }

                            if (renameChats !== false) {
                                const { existingNames, snapshots: soloSnapshots } = await captureSoloChatSnapshots(chatRepo, handle, newInternalName);
                                rollbacks.push(async () => {
                                    const currentEntries = await chatRepo.listForCharacter(handle, newInternalName);
                                    for (const entry of currentEntries) {
                                        const chatName = entry?.key?.name;
                                        if (chatName && !existingNames.has(chatName)) {
                                            await chatRepo.delete(handle, newInternalName, chatName, { isGroup: false });
                                        }
                                    }
                                    for (const snap of soloSnapshots) {
                                        await chatRepo.saveRaw(handle, newInternalName, snap.name, snap.record, { isGroup: false });
                                        for (const [ns, stateDoc] of Object.entries(snap.states || {})) {
                                            await chatRepo.setState(handle, newInternalName, snap.name, ns, stateDoc, { isGroup: false });
                                        }
                                    }
                                });
                                chatMigration = await renameCharacterChats(owner, {
                                    avatarUrl: newAvatarName,
                                    newName: sanitizedNewName,
                                    previousDisplayName: previousDisplayName || oldDisplayName,
                                    renameChatFiles: Boolean(renameChatFiles),
                                    activeChat: String(activeChat || oldData?.chat || ''),
                                    syncGate: false,
                                });
                                if (chatMigration?.renamedActiveChat) {
                                    await writeCharacterChatPointer(owner, newAvatarName, chatMigration.renamedActiveChat);
                                }
                            }

                            for (const plan of groupChatPlans) {
                                await chatRepo.save(
                                    handle,
                                    '',
                                    plan.chatId,
                                    plan.existingChat.header,
                                    plan.nextBody,
                                    plan.existingChat.integrity || null,
                                    { isGroup: true, groupId: plan.chatId },
                                );
                                rollbacks.push(() => chatRepo.saveRaw(
                                    handle,
                                    '',
                                    plan.chatId,
                                    plan.existingChat,
                                    { isGroup: true, groupId: plan.chatId },
                                ));
                            }

                            for (const plan of groupUpdatePlans) {
                                await groupRepo.save(handle, plan.groupId, plan.nextGroup);
                                rollbacks.push(() => groupRepo.save(handle, plan.groupId, plan.prevGroup));
                            }

                            if (settingsOps.length > 0) {
                                if (liveSettings == null) {
                                    const seeded = applyJsonPatch({}, settingsOps);
                                    await settingsRepo.save(handle, seeded);
                                    rollbacks.push(() => settingsRepo.save(handle, {}));
                                } else {
                                    const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                                    await settingsRepo.patch(handle, settingsOps);
                                    rollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                                }
                            }

                            if (!sameInternalName) {
                                await fsPromises.unlink(oldAvatarPath);
                            }
                        } catch (err) {
                            for (let i = rollbacks.length - 1; i >= 0; i--) {
                                try {
                                    await rollbacks[i]();
                                } catch (rollbackErr) {
                                    console.error('[characters] failed to roll back atomic rename step:', rollbackErr);
                                }
                            }
                            throw err;
                        }

                        if (!sameInternalName) {
                            if (typeof owner.directories?.thumbnailsAvatar === 'string' && owner.directories.thumbnailsAvatar) {
                                invalidateThumbnail(owner.directories, 'avatar', oldAvatarName);
                            }
                            invalidateAllCharacterCaches(handle, {
                                filePaths: [oldAvatarPath],
                                avatars: [oldAvatarName],
                            });
                            invalidateSkillMemoryIndex(handle);
                        }

                        await invalidateRecentChatIndex(owner);
                        const character = await getCharacter(owner, newAvatarName);
                        if (chatMigration?.renamedActiveChat) {
                            character.chat = chatMigration.renamedActiveChat;
                        }

                        return {
                            ok: true,
                            oldAvatar: oldAvatarName,
                            newAvatar: newAvatarName,
                            character,
                            updatedGroups,
                            settingsDelta: { operations: settingsOps },
                            renamedSpriteFolder,
                            failedChatFiles: chatMigration?.failedFiles ?? [],
                            ...(renameChatFiles
                                ? {
                                    renamedChatFiles: chatMigration?.renamedFiles ?? [],
                                }
                                : {}),
                        };
                    }),
                );

                if (outcome?.retry) {
                    continue;
                }
                return outcome;
            }
        }),
    );
}
