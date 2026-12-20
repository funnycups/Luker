import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

import express from 'express';
import sanitize from 'sanitize-filename';

import { getChatRepo, getWorldInfoRepo } from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { TRANSIENT_MEDIA_DIRNAME, resolveConfinedMediaPath } from '../storage/media-path-guard.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { clientRelativePath, isPathUnderParent } from '../util.js';
import { extractLocalMediaPaths } from '../media-references.js';
import { isCharacterFolderNameShared } from '../character-assets.js';
import { getCharacterMetadataIndex, readCharacterData } from '../characters/cache.js';
import { getStoredCharaCardV2 } from '../characters/transforms.js';
import { MEDIA_ATTRIBUTION_NAMESPACE } from './media-attribution.js';
import { assertTransientMediaMutation } from '../transient-sessions.js';

export const router = express.Router();

const SAME_NAME_NOTE = 'same_name_shared_folder_skipped';

function toRepoOptions(target) {
    return { isGroup: target.isGroup, groupId: target.groupId };
}

function parseSafeAvatarFilename(rawAvatar, charactersDir) {
    if (typeof rawAvatar !== 'string') {
        return null;
    }
    const avatar = rawAvatar.trim();
    if (!avatar || avatar === '.' || avatar === '..' || /[/\\\x00]/.test(avatar)) {
        return null;
    }
    if (typeof charactersDir === 'string' && charactersDir.length > 0) {
        const resolvedDir = path.resolve(charactersDir);
        const resolved = path.resolve(resolvedDir, avatar);
        if (path.dirname(resolved) !== resolvedDir) {
            return null;
        }
    }
    return avatar;
}

function createWorldNameResolver(handle) {
    const worldRepo = getWorldInfoRepo();
    const cache = new Map();
    return async (rawName) => {
        const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
        if (!trimmed) {
            return null;
        }
        if (!cache.has(trimmed)) {
            cache.set(trimmed, worldRepo.resolveName(handle, trimmed));
        }
        return await cache.get(trimmed);
    };
}

function extractChatWorldInfoNames(header) {
    const raw = header?.chat_metadata?.world_info;
    const list = Array.isArray(raw) ? raw : [raw];
    const seen = new Set();
    const names = [];
    for (const entry of list) {
        if (typeof entry !== 'string') {
            continue;
        }
        const trimmed = entry.trim();
        if (!trimmed || seen.has(trimmed)) {
            continue;
        }
        seen.add(trimmed);
        names.push(trimmed);
    }
    return names;
}

/**
 * Inspects one chat via ChatRepo: returns unique client-relative media paths
 * (upload-time attribution sidecar + raw text scan) and raw bound lorebook names
 * from `chat.header.chat_metadata.world_info`.
 * @returns {Promise<{clientPaths: string[], rawWorldInfoNames: string[]}>}
 */
async function inspectChatDeletionData(handle, target) {
    const repo = getChatRepo();
    const options = toRepoOptions(target);
    const chat = await repo.get(handle, target.charDir, target.chatName, options);
    if (!chat) {
        return { clientPaths: [], rawWorldInfoNames: [] };
    }
    const state = await repo.getState(handle, target.charDir, target.chatName, MEDIA_ATTRIBUTION_NAMESPACE, options);
    const indexed = Array.isArray(state?.entries)
        ? state.entries.map(entry => entry?.path).filter(p => typeof p === 'string' && p)
        : [];
    const lines = [JSON.stringify(chat.header ?? {})];
    for (const message of Array.isArray(chat.body) ? chat.body : []) {
        lines.push(JSON.stringify(message));
    }
    const scanned = extractLocalMediaPaths(lines.join('\n'));
    return {
        clientPaths: [...new Set([...indexed, ...scanned])],
        rawWorldInfoNames: extractChatWorldInfoNames(chat.header),
    };
}

async function hasEmbeddedCharacterBook(cardPath) {
    try {
        const raw = await readCharacterData(cardPath);
        if (typeof raw !== 'string' || raw.length === 0) {
            return false;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return false;
        }
        const card = getStoredCharaCardV2(parsed, false);
        const embeddedBook = card?.data?.character_book;
        return Boolean(embeddedBook && typeof embeddedBook === 'object' && Array.isArray(embeddedBook.entries));
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            console.warn('Failed to inspect embedded character_book:', cardPath, error);
        }
        return false;
    }
}

async function readSafeCharacterMetadataIndex(owner) {
    try {
        return { index: await getCharacterMetadataIndex(owner), unreadableDirectory: false };
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return { index: new Map(), unreadableDirectory: false };
        }
        console.warn('Failed to read character metadata index:', error);
        return { index: new Map(), unreadableDirectory: true };
    }
}

/**
 * Normalizes client paths into existing files under user/images.
 * @returns {Promise<Array<{path: string, size: number}>>}
 */
async function toExistingItems(userRoot, clientPaths) {
    const seen = new Set();
    const items = [];
    for (const clientPath of clientPaths) {
        const resolved = await resolveConfinedMediaPath(userRoot, clientPath, {
            allowedRoots: [path.join(userRoot, 'user', 'images')],
            allowSandboxTmp: true,
            rejectSymlinks: true,
            requireFile: true,
            mustExist: true,
        });
        if (!resolved || seen.has(resolved.diskPath)) {
            continue;
        }
        seen.add(resolved.diskPath);
        items.push({ path: resolved.clientPath, size: resolved.stat.size });
    }
    return items.sort((a, b) => a.path.localeCompare(b.path));
}

async function collectFilesUnder(dirAbs, out) {
    const entries = await fsPromises.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
        const entryPath = path.join(dirAbs, entry.name);
        if (entry.isDirectory()) {
            await collectFilesUnder(entryPath, out);
        } else if (entry.isFile()) {
            out.push(entryPath);
        }
    }
    return out;
}

/**
 * Aggregates deduplicated media candidates, per-avatar path lists, and bound
 * lorebooks across one or more characters being deleted together.
 *
 * @param {object} owner Standard owner `{ handle, directories }` (also accepts legacy `{ profile: { handle }, directories }`)
 * @param {string[]} avatars Character avatar PNG filenames
 * @param {{ includeChats?: boolean }} [options]
 * @returns {Promise<{
 *   groups: Array<{ kind: string, items: Array<{ path: string, size: number }> }>,
 *   notes: string[],
 *   byAvatar: Record<string, string[]>,
 *   boundLorebooks: {
 *     chatBound: Array<{ name: string, chats: string[], avatar: string }>,
 *     characterImported: Array<{ name: string, avatar: string }>,
 *   },
 * }>}
 */
export async function collectCharactersBatchCandidates(owner, avatars, { includeChats = true } = {}) {
    if (!Array.isArray(avatars) || avatars.length === 0) {
        throw Object.assign(new Error('avatars array is required'), { status: 400 });
    }
    const handle = owner?.handle ?? owner?.profile?.handle;
    const dirs = owner?.directories;
    if (typeof handle !== 'string' || !handle.trim() || !dirs) {
        throw Object.assign(new Error('valid owner with handle and directories is required'), { status: 400 });
    }
    const userRoot = dirs.root;
    const normalizedOwner = { handle, directories: dirs };

    const uniqueAvatars = [];
    const seenAvatars = new Set();
    for (const rawAvatar of avatars) {
        const avatarFile = parseSafeAvatarFilename(rawAvatar, dirs.characters);
        if (!avatarFile) {
            throw Object.assign(new Error('avatars must contain valid character filenames'), { status: 400 });
        }
        if (!seenAvatars.has(avatarFile)) {
            seenAvatars.add(avatarFile);
            uniqueAvatars.push(avatarFile);
        }
    }

    const { index, unreadableDirectory } = await readSafeCharacterMetadataIndex(normalizedOwner);
    const resolveWorldName = createWorldNameResolver(handle);
    const sharedFolderCache = new Map();
    const folderFilesCache = new Map();
    const allImages = new Map();
    const allSprites = new Map();
    const notesSet = new Set();
    const byAvatarDiskPaths = new Map();
    const chatBoundMap = new Map();
    const chatBoundWorldNames = new Set();
    const characterImportedCandidates = [];

    for (const avatarFile of uniqueAvatars) {
        const avatarDiskPaths = new Set();
        byAvatarDiskPaths.set(avatarFile, avatarDiskPaths);

        const meta = index.get(avatarFile);
        const folderName = (!unreadableDirectory && meta && !meta.error && meta.folderName && meta.folderName !== '.' && meta.folderName !== '..')
            ? meta.folderName
            : '';

        if (folderName) {
            if (!sharedFolderCache.has(folderName)) {
                sharedFolderCache.set(
                    folderName,
                    isCharacterFolderNameShared(dirs.characters, folderName, {
                        excludeAvatars: uniqueAvatars,
                        owner: normalizedOwner,
                    }),
                );
            }
            const shared = await sharedFolderCache.get(folderName);
            if (shared) {
                notesSet.add(SAME_NAME_NOTE);
            } else {
                if (!folderFilesCache.has(folderName)) {
                    folderFilesCache.set(folderName, (async () => {
                        const galleryDir = path.join(dirs.userImages, folderName);
                        const spriteDir = path.join(dirs.characters, folderName);
                        const [galleryPaths, spritePaths] = await Promise.all([
                            collectFilesUnder(galleryDir, []),
                            collectFilesUnder(spriteDir, []),
                        ]);
                        return { galleryPaths, spritePaths };
                    })());
                }
                const { galleryPaths, spritePaths } = await folderFilesCache.get(folderName);
                for (const filePath of galleryPaths) {
                    allImages.set(filePath, filePath);
                    avatarDiskPaths.add(filePath);
                }
                for (const filePath of spritePaths) {
                    allSprites.set(filePath, filePath);
                    avatarDiskPaths.add(filePath);
                }
            }
        } else if (unreadableDirectory) {
            notesSet.add(SAME_NAME_NOTE);
        }

        if (includeChats) {
            const charDir = avatarFile.replace(/\.png$/i, '');
            if (charDir) {
                const chatRepo = getChatRepo();
                for (const entry of await chatRepo.listForCharacter(handle, charDir)) {
                    const chatName = entry.key.name;
                    const target = { charDir, chatName, isGroup: false, groupId: undefined };
                    const { clientPaths, rawWorldInfoNames } = await inspectChatDeletionData(handle, target);
                    for (const clientPath of clientPaths) {
                        const resolved = await resolveConfinedMediaPath(userRoot, clientPath, {
                            allowedRoots: [dirs.userImages],
                            userImagesDir: dirs.userImages,
                            allowSandboxTmp: true,
                            rejectSymlinks: true,
                            requireFile: true,
                            mustExist: true,
                        });
                        if (resolved) {
                            allImages.set(resolved.diskPath, resolved.diskPath);
                            avatarDiskPaths.add(resolved.diskPath);
                        }
                    }
                    for (const rawWorldName of rawWorldInfoNames) {
                        const canonicalWorld = await resolveWorldName(rawWorldName);
                        if (!canonicalWorld) {
                            continue;
                        }
                        chatBoundWorldNames.add(canonicalWorld);
                        const chatBoundKey = `${canonicalWorld}\0${avatarFile}`;
                        let existing = chatBoundMap.get(chatBoundKey);
                        if (!existing) {
                            existing = { name: canonicalWorld, chats: new Set(), avatar: avatarFile };
                            chatBoundMap.set(chatBoundKey, existing);
                        }
                        existing.chats.add(chatName);
                    }
                }
            }
        }

        if (!unreadableDirectory && meta && !meta.error && meta.boundWorld) {
            characterImportedCandidates.push({ avatar: avatarFile, boundWorld: meta.boundWorld });
        }
    }

    const characterImportedMap = new Map();
    for (const candidate of characterImportedCandidates) {
        const canonicalWorld = await resolveWorldName(candidate.boundWorld);
        if (!canonicalWorld || chatBoundWorldNames.has(canonicalWorld) || characterImportedMap.has(canonicalWorld)) {
            continue;
        }
        const cardPath = path.join(dirs.characters, candidate.avatar);
        if (await hasEmbeddedCharacterBook(cardPath)) {
            characterImportedMap.set(canonicalWorld, {
                name: canonicalWorld,
                avatar: candidate.avatar,
            });
        }
    }

    const statCache = new Map();
    const statToItem = async (diskPath) => {
        if (!statCache.has(diskPath)) {
            statCache.set(diskPath, (async () => {
                const stat = await fsPromises.stat(diskPath).catch(() => null);
                if (!stat?.isFile()) {
                    return null;
                }
                return { path: clientRelativePath(userRoot, diskPath), size: stat.size };
            })());
        }
        return await statCache.get(diskPath);
    };

    const withStats = async (paths) => {
        const items = [];
        for (const diskPath of paths) {
            const item = await statToItem(diskPath);
            if (item) {
                items.push(item);
            }
        }
        return items.sort((a, b) => a.path.localeCompare(b.path));
    };

    const groups = [];
    const imageItems = await withStats([...allImages.values()]);
    const spriteItems = await withStats([...allSprites.values()]);
    if (imageItems.length) groups.push({ kind: 'image', items: imageItems });
    if (spriteItems.length) groups.push({ kind: 'sprite', items: spriteItems });

    const byAvatar = {};
    for (const [avatarFile, diskPaths] of byAvatarDiskPaths) {
        const resolvedPaths = new Set();
        for (const diskPath of diskPaths) {
            const item = await statToItem(diskPath);
            if (item) {
                resolvedPaths.add(item.path);
            }
        }
        byAvatar[avatarFile] = [...resolvedPaths].sort((a, b) => a.localeCompare(b));
    }

    const chatBound = [...chatBoundMap.values()]
        .map(entry => ({
            name: entry.name,
            chats: [...entry.chats].sort((a, b) => a.localeCompare(b)),
            avatar: entry.avatar,
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.avatar.localeCompare(b.avatar));
    const characterImported = [...characterImportedMap.values()]
        .sort((a, b) => a.name.localeCompare(b.name));

    return {
        groups,
        notes: [...notesSet],
        byAvatar,
        boundLorebooks: {
            chatBound,
            characterImported,
        },
    };
}

/**
 * Candidate files for a character: its name-keyed gallery + sprite folders
 * (skipped when another card shares the sanitized name) plus every file its
 * chats reference, and any bound lorebooks when present.
 * @returns {Promise<{groups: Array<{kind: string, items: Array<{path: string, size: number}>}>, notes: string[], boundLorebooks?: {chatBound: Array<{name: string, chats: string[], avatar: string}>, characterImported: Array<{name: string, avatar: string}>}}>}
 */
export async function collectCharacterCandidates(owner, avatar) {
    const avatarFile = parseSafeAvatarFilename(avatar, owner?.directories?.characters);
    if (!avatarFile) {
        return { groups: [], notes: [] };
    }
    const batch = await collectCharactersBatchCandidates(owner, [avatarFile], { includeChats: true });
    const result = {
        groups: batch.groups,
        notes: batch.notes,
    };
    if (batch.boundLorebooks.chatBound.length > 0 || batch.boundLorebooks.characterImported.length > 0) {
        result.boundLorebooks = batch.boundLorebooks;
    }
    return result;
}

router.post('/deletion-candidates', async (request, response) => {
    try {
        const scope = String(request.body?.scope || '');
        if (scope === 'chat') {
            const rawCharDir = String(request.body?.char_dir || '').trim();
            const rawChatName = String(request.body?.chat_name || '').trim();
            const isGroup = Boolean(request.body?.is_group);
            if (!rawChatName) {
                return response.status(400).send({ error: 'chat_name is required' });
            }
            const chatName = sanitize(stripJsonlExt(rawChatName));
            if (!chatName) {
                return response.status(400).send({ error: 'chat_name is required' });
            }
            const charDir = isGroup ? '' : sanitize(rawCharDir);
            const target = { charDir, chatName, isGroup, groupId: isGroup ? chatName : undefined };
            const handle = request.user.profile.handle;
            const { clientPaths, rawWorldInfoNames } = await inspectChatDeletionData(handle, target);
            const items = await toExistingItems(request.user.directories.root, clientPaths);
            const resolveWorldName = createWorldNameResolver(handle);
            const chatBoundNames = new Set();
            for (const rawWorldName of rawWorldInfoNames) {
                const canonical = await resolveWorldName(rawWorldName);
                if (canonical) {
                    chatBoundNames.add(canonical);
                }
            }
            const payload = {
                groups: items.length ? [{ kind: 'image', items }] : [],
                notes: [],
            };
            if (chatBoundNames.size > 0) {
                const avatar = isGroup ? '' : (charDir ? `${charDir}.png` : '');
                payload.boundLorebooks = {
                    chatBound: [...chatBoundNames]
                        .sort((a, b) => a.localeCompare(b))
                        .map(name => ({ name, chats: [chatName], avatar })),
                    characterImported: [],
                };
            }
            return response.send(payload);
        }

        if (scope === 'character') {
            const avatar = parseSafeAvatarFilename(request.body?.avatar, request.user?.directories?.characters);
            if (!avatar) {
                return response.status(400).send({ error: 'valid avatar is required' });
            }
            const owner = { handle: request.user.profile.handle, directories: request.user.directories };
            const result = await collectCharacterCandidates(owner, avatar);
            return response.send(result);
        }

        if (scope === 'characters') {
            const rawIncludeChats = request.body?.includeChats;
            if (rawIncludeChats !== undefined && typeof rawIncludeChats !== 'boolean') {
                return response.status(400).send({ error: 'includeChats must be a boolean' });
            }
            const owner = { handle: request.user.profile.handle, directories: request.user.directories };
            const result = await collectCharactersBatchCandidates(
                owner,
                request.body?.avatars,
                { includeChats: rawIncludeChats ?? true },
            );
            return response.send(result);
        }

        return response.status(400).send({ error: 'unsupported scope' });
    } catch (error) {
        if (error?.status === 400) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error collecting media deletion candidates:', error);
        return response.status(500).send({ error: true });
    }
});

async function resolveRealDirIfPresent(dirPath) {
    try {
        return await fsPromises.realpath(dirPath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return null;
        }
        throw error;
    }
}

/**
 * Unlinks the requested client paths that resolve to existing files under the
 * allowed roots. Validates transient `_sandbox_tmp` authorization on the
 * resolved canonical target before unlinking any file so directory symlinks
 * inside `user/images` cannot bypass session ownership checks.
 * @returns {Promise<{deleted: string[], skipped: string[], failed: string[]}>}
 */
async function deleteGuardedMediaFiles(request, userRoot, allowedRoots, paths) {
    const outcome = { deleted: [], skipped: [], failed: [] };
    const seenRealPaths = new Set();
    const targetsToDelete = [];
    const userImagesDir = allowedRoots[0];
    const realTransientDir = await resolveRealDirIfPresent(path.join(userImagesDir, TRANSIENT_MEDIA_DIRNAME));

    for (const rawPath of paths) {
        if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) {
            outcome.skipped.push(rawPath);
            continue;
        }
        const resolved = await resolveConfinedMediaPath(userRoot, rawPath, {
            allowedRoots,
            userImagesDir,
            allowSandboxTmp: true,
            rejectSymlinks: true,
            requireFile: true,
            mustExist: true,
        });
        if (resolved && realTransientDir && (resolved.realPath === realTransientDir || isPathUnderParent(realTransientDir, resolved.realPath))) {
            const relToTransient = path.relative(realTransientDir, resolved.realPath);
            const canonicalTransientPath = relToTransient
                ? path.join(userImagesDir, TRANSIENT_MEDIA_DIRNAME, relToTransient)
                : path.join(userImagesDir, TRANSIENT_MEDIA_DIRNAME);
            assertTransientMediaMutation(request, canonicalTransientPath);
        } else {
            assertTransientMediaMutation(request, path.normalize(path.join(userRoot, rawPath)));
        }
        if (!resolved) {
            outcome.skipped.push(rawPath);
            continue;
        }
        if (seenRealPaths.has(resolved.realPath)) {
            continue;
        }
        seenRealPaths.add(resolved.realPath);
        targetsToDelete.push({ rawPath, ...resolved });
    }

    for (const target of targetsToDelete) {
        try {
            await fsPromises.unlink(target.realPath);
            outcome.deleted.push(target.clientPath);
        } catch (error) {
            console.warn('Failed to delete media file:', target.realPath, error);
            outcome.failed.push(target.rawPath);
        }
    }

    return outcome;
}

router.post('/delete', async (request, response, next) => {
    try {
        assertWritable();
        const paths = Array.isArray(request.body?.paths) ? request.body.paths : null;
        if (!paths) {
            return response.status(400).send({ error: 'paths array is required' });
        }
        const userRoot = request.user.directories.root;
        const allowedRoots = [request.user.directories.userImages, request.user.directories.characters];
        return response.send(await deleteGuardedMediaFiles(request, userRoot, allowedRoots, paths));
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting media files:', error);
        return response.status(error.status || 500).send({ error: error.message });
    }
});
