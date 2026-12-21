import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import _ from 'lodash';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { writeWithMetadata } from '../character-card-parser.js';
import { assertWorldNotBound } from '../character-world-ownership.js';
import { ConflictError } from '../storage/errors.js';
import { getFileVersion } from '../storage/file-version.js';
import {
    getChatRepo,
    getSettingsRepo,
    getStorageEngine,
    getWorldInfoRepo,
    isStorageInitialized,
} from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { normalizeChatTimestampMs } from '../chats/transforms.js';
import { withWorldReferenceOperation, withWorldReferenceWrite } from '../storage/world-reference-coordination.js';
import { resolveOwnerDirectories, withOptionalSyncGate } from '../trash/service.js';
import { sanitizeFileName } from '../util.js';
import { loadAvatarImageBuffer } from './avatar.js';
import {
    invalidateAllCharacterCaches,
    invalidateCharacterCardMemoryCache,
    primeCharacterCardCache,
    queueDiskCacheSync,
    readCharacterData,
} from './cache.js';
import { CharacterValidationError } from './errors.js';
import { resolveCharacterOutputFileName, withCharacterFileLocks } from './locks.js';
import {
    assembleRuntimeCharacter,
    convertWorldInfoToCharacterBook,
    normalizeCharacterCardForStorageWithParsed,
    toShallow,
} from './transforms.js';

/** Maximum number of characters processed concurrently during bulk attribute merges. */
export const BULK_MERGE_CONCURRENCY = 10;

export function resolveHandle(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new CharacterValidationError('Invalid character owner: missing handle.');
    }
    return handle;
}

export function requireCharactersDirectory(owner) {
    const dirs = owner?.directories !== undefined ? owner.directories : resolveOwnerDirectories(owner);
    const charactersDir = dirs?.characters;
    if (typeof charactersDir !== 'string' || !charactersDir) {
        throw new CharacterValidationError('Invalid character owner: missing characters directory.');
    }
    return charactersDir;
}

/**
 * Gets the name of the chats folder for a character avatar file name.
 * @param {unknown} avatarUrl Avatar file name of the character
 * @returns {string} Folder name, or an empty string if the avatar file name is not a usable file name
 */
export function getCharacterChatsFolder(avatarUrl) {
    const avatarName = sanitizeFileName(avatarUrl);
    if (!avatarName || avatarName !== avatarUrl) {
        return '';
    }
    return sanitizeFileName(avatarName.replace(/\.png$/i, ''));
}

export function resolveCharacterPath(owner, avatarUrl) {
    const charactersDir = requireCharactersDirectory(owner);
    if (typeof avatarUrl !== 'string'
        || avatarUrl.length === 0
        || avatarUrl === '.'
        || avatarUrl === '..'
        || /[/\\\x00]/.test(avatarUrl)) {
        throw new CharacterValidationError('Invalid character avatar filename.');
    }
    const resolvedDir = path.resolve(charactersDir);
    const resolved = path.resolve(resolvedDir, avatarUrl);
    if (path.dirname(resolved) !== resolvedDir) {
        throw new CharacterValidationError('Character avatar escapes its directory.');
    }
    return resolved;
}

export { withOptionalSyncGate };

export async function mapWithConcurrency(items, concurrency, mapper) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }

    const safeConcurrency = Math.max(1, Math.min(Math.trunc(concurrency) || 1, items.length));
    const results = new Array(items.length);
    let nextIndex = 0;

    const worker = async () => {
        while (true) {
            const currentIndex = nextIndex++;
            if (currentIndex >= items.length) {
                return;
            }
            results[currentIndex] = await mapper(items[currentIndex], currentIndex);
        }
    };

    await Promise.all(Array.from({ length: safeConcurrency }, () => worker()));
    return results;
}

export async function calculateChatSize(handle, charDir) {
    const chatSize = 0;
    let dateLastChat = 0;
    if (!handle || !isStorageInitialized()) {
        return { chatSize, dateLastChat };
    }
    try {
        const entries = await getChatRepo().listForCharacter(handle, charDir, { orderBy: 'updatedAt' });
        for (const entry of entries) {
            const updatedAtMs = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
                ? normalizeChatTimestampMs(entry.updatedAt)
                : 0;
            if (updatedAtMs > dateLastChat) {
                dateLastChat = updatedAtMs;
            }
        }
    } catch (err) {
        console.warn(`calculateChatSize: ChatRepo failed for ${charDir}`, err?.message || err);
    }
    return { chatSize, dateLastChat };
}

export async function processCharacter(item, owner, { shallow }) {
    try {
        const imgFile = path.join(requireCharactersDirectory(owner), item);
        const imgData = await readCharacterData(imgFile);
        if (imgData === undefined) {
            throw new Error('Failed to read character file');
        }

        const charStat = fs.statSync(imgFile);
        const charStem = item.replace(/\.png$/i, '');
        const handle = typeof owner?.handle === 'string' ? owner.handle.trim() : '';
        const { chatSize, dateLastChat } = handle
            ? await calculateChatSize(handle, charStem)
            : { chatSize: 0, dateLastChat: 0 };

        const character = assembleRuntimeCharacter({
            parsed: JSON.parse(imgData),
            raw: imgData,
            avatar: item,
            meta: {
                date_added: charStat.ctimeMs,
                date_last_chat: dateLastChat,
                chat_size: chatSize,
            },
        });
        return shallow ? toShallow(character) : character;
    } catch (err) {
        console.error(`Could not process character: ${item}`);
        if (err instanceof SyntaxError) {
            console.error(`${item} does not contain a valid JSON object.`);
        } else {
            console.error('An unexpected error occurred: ', err);
        }

        return {
            date_added: 0,
            date_last_chat: 0,
            chat_size: 0,
        };
    }
}

export async function healCharacterWorldBinding(char, handle) {
    const bound = String(_.get(char, 'data.extensions.world', '') || '').trim();
    if (!bound) return;
    try {
        const canonicalName = await getWorldInfoRepo().resolveName(handle, bound);
        if (!canonicalName) return;
        if (canonicalName !== bound) {
            console.info(`Healing extensions.world: "${bound}" -> "${canonicalName}"`);
            _.set(char, 'data.extensions.world', canonicalName);
        }
    } catch (err) {
        console.warn('healCharacterWorldBinding failed', err);
    }
}

export async function syncCharacterBookFromWorldInfo(char, handle, worldInfoName) {
    const normalizedWorldInfoName = String(worldInfoName || '').trim();
    if (!normalizedWorldInfoName) {
        return { ok: true };
    }

    try {
        const canonicalName = await getWorldInfoRepo().resolveName(handle, normalizedWorldInfoName);
        if (!canonicalName) {
            return { ok: false, reason: 'world_not_found', name: normalizedWorldInfoName };
        }
        const file = await getWorldInfoRepo().get(handle, canonicalName);
        if (!file) {
            return { ok: false, reason: 'world_unreadable', name: normalizedWorldInfoName };
        }

        if (_.isObjectLike(file.entries) && !Array.isArray(file.entries)) {
            _.set(char, 'data.character_book', convertWorldInfoToCharacterBook(normalizedWorldInfoName, file.entries));
            return { ok: true };
        }

        if (file?.originalData && Array.isArray(file.originalData.entries)) {
            const fallbackCharacterBook = JSON.parse(JSON.stringify(file.originalData));
            fallbackCharacterBook.name = String(fallbackCharacterBook.name || normalizedWorldInfoName);
            _.set(char, 'data.character_book', fallbackCharacterBook);
            return { ok: true };
        }

        return { ok: false, reason: 'world_unreadable', name: normalizedWorldInfoName };
    } catch (err) {
        return { ok: false, reason: 'world_read_error', name: normalizedWorldInfoName, error: String(err?.message || err) };
    }
}

export async function removeEmptyDirIfPresent(dirPath) {
    if (!dirPath || !fs.existsSync(dirPath)) {
        return;
    }
    let stat;
    try {
        stat = await fsPromises.lstat(dirPath);
    } catch {
        return;
    }
    if (!stat.isDirectory()) {
        return;
    }
    const entries = await fsPromises.readdir(dirPath);
    for (const entry of entries) {
        await removeEmptyDirIfPresent(path.join(dirPath, entry));
    }
    const remaining = await fsPromises.readdir(dirPath);
    if (remaining.length === 0) {
        await fsPromises.rmdir(dirPath);
    }
}

export async function moveDirectoryAsync(srcDir, dstDir, rollbacks = null) {
    if (!srcDir || !dstDir || srcDir === dstDir || !fs.existsSync(srcDir)) {
        return;
    }
    if (!fs.existsSync(dstDir)) {
        await fsPromises.mkdir(path.dirname(dstDir), { recursive: true });
        await fsPromises.rename(srcDir, dstDir);
        if (rollbacks) {
            rollbacks.push(async () => {
                if (fs.existsSync(dstDir) && !fs.existsSync(srcDir)) {
                    await fsPromises.mkdir(path.dirname(srcDir), { recursive: true });
                    await fsPromises.rename(dstDir, srcDir);
                }
            });
        }
        return;
    }

    const movedEntries = [];
    const removedDirs = [];
    const rollbackMovedEntries = async () => {
        for (let i = removedDirs.length - 1; i >= 0; i--) {
            await fsPromises.mkdir(removedDirs[i], { recursive: true });
        }
        for (let i = movedEntries.length - 1; i >= 0; i--) {
            const { from, to } = movedEntries[i];
            if (fs.existsSync(to) && !fs.existsSync(from)) {
                await fsPromises.mkdir(path.dirname(from), { recursive: true });
                await fsPromises.rename(to, from);
            }
        }
        await fsPromises.mkdir(srcDir, { recursive: true });
    };

    const moveEntries = async (curSrc, curDst) => {
        const entries = await fsPromises.readdir(curSrc, { withFileTypes: true });
        for (const entry of entries) {
            const srcEntry = path.join(curSrc, entry.name);
            const dstEntry = path.join(curDst, entry.name);
            if (entry.isDirectory() && fs.existsSync(dstEntry) && fs.statSync(dstEntry).isDirectory()) {
                await moveEntries(srcEntry, dstEntry);
            } else {
                await fsPromises.rename(srcEntry, dstEntry);
                movedEntries.push({ from: srcEntry, to: dstEntry });
            }
        }
        await fsPromises.rmdir(curSrc);
        removedDirs.push(curSrc);
    };

    try {
        await moveEntries(srcDir, dstDir);
    } catch (err) {
        try {
            await rollbackMovedEntries();
        } catch (rollbackErr) {
            console.error('[characters] failed to roll back directory move entries:', rollbackErr);
        }
        throw err;
    }

    if (rollbacks) {
        rollbacks.push(rollbackMovedEntries);
    }
}

export function resolveCharacterSkillScopeDir(owner, avatarFileName) {
    const dirs = owner?.directories !== undefined ? owner.directories : resolveOwnerDirectories(owner);
    const userRoot = dirs?.root;
    if (typeof userRoot !== 'string' || !userRoot || typeof avatarFileName !== 'string' || !avatarFileName) {
        return '';
    }
    const skillsCharacterRoot = path.resolve(userRoot, 'skills', 'character');
    const resolved = path.resolve(skillsCharacterRoot, avatarFileName);
    if (resolved === skillsCharacterRoot || path.dirname(resolved) !== skillsCharacterRoot) {
        return '';
    }
    return resolved;
}

/**
 * Resolves a unique internal character filename stem that does not collide with
 * existing PNG cards, on-disk chat/card-app directories, or repository chats.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} baseName Preferred base filename stem
 * @param {object} [options]
 * @param {string} [options.excludeInternalName] Existing stem to treat as available (e.g. during rename)
 * @returns {Promise<string>} Unique stem
 */
export async function resolveUniqueCharacterName(owner, baseName, options = {}) {
    const charactersDir = requireCharactersDirectory(owner);
    const chatsDir = owner?.directories?.chats;
    const cardAppsDir = owner?.directories?.cardApps;
    const handle = typeof owner?.handle === 'string' ? owner.handle.trim() : '';
    const checkChatRepo = Boolean(handle) && isStorageInitialized();
    const excludedName = typeof options?.excludeInternalName === 'string' ? options.excludeInternalName : '';

    const internalNameExists = async (name) => {
        if (!name) {
            return false;
        }
        if (excludedName && name === excludedName) {
            return false;
        }
        if (fs.existsSync(path.join(charactersDir, `${name}.png`))) {
            return true;
        }
        if (typeof chatsDir === 'string' && chatsDir && fs.existsSync(path.join(chatsDir, name))) {
            return true;
        }
        if (typeof cardAppsDir === 'string' && cardAppsDir && fs.existsSync(path.join(cardAppsDir, name))) {
            return true;
        }
        if (checkChatRepo) {
            const repoChats = await getChatRepo().listForCharacter(handle, name, { limit: 1 });
            if (repoChats.length > 0) {
                return true;
            }
        }
        return false;
    };

    let i = 1;
    const normalizedBase = String(baseName ?? '');
    let candidate = normalizedBase;
    while (await internalNameExists(candidate)) {
        candidate = normalizedBase + i;
        i++;
    }
    return candidate;
}

/**
 * Persists a character card PNG atomically under sync gate, world-reference coordination,
 * and per-file re-entrant locks, priming memory and disk caches with the canonical written payload.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options Write options
 * @param {string|Buffer} options.inputFile Source avatar file path or image buffer
 * @param {string} options.data Character card JSON string
 * @param {string} [options.outputFile] Target stem
 * @param {object} [options.crop] Optional crop parameters
 * @param {boolean} [options.allowMissingInputFallback=true] Fallback to default avatar if source is missing
 * @param {boolean} [options.requireExistingOutput=false] Reject when target PNG does not already exist
 * @param {boolean} [options.normalize=true] Normalize payload to stored Spec V2 before writing
 * @param {string} [options.expectedVersion] Optimistic concurrency version check
 * @param {object} [options.ifMatch] World binding precondition `{ characterVersion, world: { name, version } }`
 * @param {string} [options.outputFileName] Explicit target filename preserving extension casing
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ version: string, outputFileName: string, outputImagePath: string }>}
 */
export async function writeCharacterCard(owner, options = {}) {
    const handle = resolveHandle(owner);
    const charactersDir = requireCharactersDirectory(owner);
    const {
        inputFile,
        data,
        outputFile,
        crop,
        allowMissingInputFallback = true,
        requireExistingOutput = false,
        normalize = true,
        expectedVersion,
        ifMatch,
        outputFileName,
        syncGate = true,
    } = options && typeof options === 'object' ? options : {};

    if (typeof data !== 'string') {
        throw new CharacterValidationError('Character card data must be a JSON string.');
    }
    if ((typeof outputFile !== 'string' || outputFile.length === 0)
        && (typeof outputFileName !== 'string' || outputFileName.length === 0)) {
        throw new CharacterValidationError('Target outputFile or outputFileName is required.');
    }

    const requestedOutputFileName = resolveCharacterOutputFileName(charactersDir, inputFile, outputFile, { outputFileName });
    if (!sanitizeFileName(path.parse(requestedOutputFileName).name)) {
        throw new CharacterValidationError('Character file name is empty after sanitizing.');
    }
    const requestedOutputPath = resolveCharacterPath(owner, requestedOutputFileName);
    assertWritable();
    let resolvedOutputFileName = requestedOutputFileName;
    let outputImagePath = requestedOutputPath;

    if (fs.existsSync(requestedOutputPath)) {
        try {
            const realPath = fs.realpathSync.native(requestedOutputPath);
            const canonicalCharsDir = fs.realpathSync.native(charactersDir);
            if (path.dirname(realPath) === canonicalCharsDir) {
                resolvedOutputFileName = path.basename(realPath);
                outputImagePath = path.join(charactersDir, resolvedOutputFileName);
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                throw error;
            }
        }
    }

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, () =>
            withCharacterFileLocks([outputImagePath], () =>
                withWorldReferenceWrite(getStorageEngine(), handle, async (assertReferences) => {
                    const inputImage = await loadAvatarImageBuffer(inputFile, crop, { allowMissingInputFallback });
                    let payload;
                    let parsedPayload;
                    if (normalize) {
                        const normalized = normalizeCharacterCardForStorageWithParsed(data);
                        payload = normalized.payload;
                        parsedPayload = normalized.parsed !== undefined ? normalized.parsed : JSON.parse(payload);
                    } else {
                        payload = data;
                        parsedPayload = JSON.parse(payload);
                    }
                    const { buffer: outputImage, preferredData } = writeWithMetadata(inputImage, payload, { parsedData: parsedPayload });

                    await assertReferences([parsedPayload?.data?.extensions?.world]);
                    if (ifMatch) {
                        if (await getWorldInfoRepo().getVersion(handle, ifMatch.world.name) !== ifMatch.world.version) {
                            throw new ConflictError('world_changed');
                        }
                        await assertWorldNotBound(
                            charactersDir,
                            ifMatch.world.name,
                            resolvedOutputFileName,
                            await getSettingsRepo().get(handle),
                            await getWorldInfoRepo().captureIdentity(handle),
                        );
                    }
                    if (requireExistingOutput && !fs.existsSync(outputImagePath)) {
                        throw new Error(`Target character image is missing: ${outputImagePath}`);
                    }
                    if (expectedVersion !== undefined && getFileVersion(outputImagePath) !== expectedVersion) {
                        throw new ConflictError('character_changed');
                    }

                    const cachePaths = [outputImagePath];
                    if (requestedOutputPath !== outputImagePath) {
                        cachePaths.push(requestedOutputPath);
                    }
                    if (!Buffer.isBuffer(inputFile) && typeof inputFile === 'string') {
                        cachePaths.push(inputFile);
                        queueDiskCacheSync(handle);
                    }
                    invalidateCharacterCardMemoryCache(cachePaths);

                    writeFileAtomicSync(outputImagePath, outputImage);
                    const version = getFileVersion(outputImagePath);

                    // Reads prefer the canonical V3 chunk when present; prime caches with that exact payload.
                    const cacheAvatars = [resolvedOutputFileName];
                    if (requestedOutputFileName !== resolvedOutputFileName) {
                        cacheAvatars.push(requestedOutputFileName);
                    }
                    if (!Buffer.isBuffer(inputFile) && typeof inputFile === 'string') {
                        cacheAvatars.push(path.basename(inputFile));
                    }
                    invalidateAllCharacterCaches(handle, { filePaths: cachePaths, avatars: cacheAvatars });
                    await primeCharacterCardCache(outputImagePath, preferredData);

                    return {
                        version,
                        outputFileName: resolvedOutputFileName,
                        outputImagePath,
                    };
                }),
            ),
        ),
    );
}
