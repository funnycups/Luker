import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import _ from 'lodash';
import mime from 'mime-types';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { isCharacterFolderNameShared, readCharacterFolderName } from '../character-assets.js';
import { read, writeWithMetadata } from '../character-card-parser.js';
import { buildCharacterSourceView } from '../character-resource-view.js';
import { assertWorldNotBound, validateBindingPrecondition } from '../character-world-ownership.js';
import { deleteRecentChatIndexEntriesUnderDirectory, invalidateRecentChatIndex } from '../chats/recent-index.js';
import { renameCharacterChats } from '../chats/service.js';
import { DEFAULT_AVATAR_PATH } from '../constants.js';
import { deleteCardAppFiles, extractCardAppFiles, packCardAppFiles } from '../endpoints/card-app.js';
import { invalidateThumbnail } from '../endpoints/thumbnails.js';
import { forbiddenRegExp } from '../middleware/validateFileName.js';
import { packEmbedPayload } from '../skills/embed.js';
import { invalidateSkillMemoryIndex } from '../skills/index-invalidation.js';
import { createSkillRepository } from '../skills/repository.js';
import { ConflictError } from '../storage/errors.js';
import { getFileVersion } from '../storage/file-version.js';
import {
    getChatRepo,
    getGroupRepo,
    getSettingsRepo,
    getStorageEngine,
    getWorldInfoRepo,
    isStorageInitialized,
} from '../storage/index.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import {
    resolveWorldIdentityKey,
    withCompositeWorldMutation,
    withWorldReferenceOperation,
    withWorldReferenceWrite,
} from '../storage/world-reference-coordination.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { resolveUserTrashRoot, stageTrashEntry } from '../trash/service.js';
import { clientRelativePath, deepMerge, formatBytes, isPathUnderParent, resolvePathWithinParent } from '../util.js';
import { TavernCardValidator } from '../validator/TavernCardValidator.js';
import { loadAvatarImageBuffer } from './avatar.js';
import {
    getCachedCharacterResourceView,
    getOrStartResourceViewLoad,
    invalidateAllCharacterCaches,
    invalidateCharacterCardMemoryCache,
    isAndroidPlatform,
    primeCharacterCardCache,
    queueDiskCacheSync,
    readCharacterData,
    rememberCharacterResourceView,
    useShallowCharactersDefault,
} from './cache.js';
import { writeCharacterChatPointer } from './chat-pointer.js';
import {
    CharacterForbiddenError,
    CharacterInvalidResourceError,
    CharacterNotFoundError,
    CharacterValidationError,
} from './errors.js';
import {
    importFromByaf,
    importFromCharX,
    importFromJson,
    importFromPng,
    importFromYaml,
} from './importers.js';
import { normalizeCharacterLockKey, resolveCharacterOutputFileName, withCharacterFileLocks } from './locks.js';
import {
    deleteAllCharacterStateSidecars,
    deleteCharacterStateSidecar,
    getAllCharacterStateSidecarPaths,
    normalizeCharacterStateNamespace,
    patchCharacterStateSidecar,
    readAllCharacterStateSidecars,
    readCharacterStateSidecar,
    renameAllCharacterStateSidecars,
    writeCharacterStateSidecar,
} from './state.js';
import {
    applyCharacterMergeUpdate,
    assembleRuntimeCharacter,
    charaFormatData,
    convertWorldInfoToCharacterBook,
    getStoredCharaCardV2,
    isValidCharacterStem,
    normalizeCharacterCardForStorageWithParsed,
    removeBundledSkillsFromExport,
    resolveCharacterEditFieldPath,
    toShallow,
    toStoredV2Character,
    unsetPrivateFields,
    validateReplacePaths,
} from './transforms.js';

/** Maximum number of characters processed concurrently during bulk attribute merges. */
const BULK_MERGE_CONCURRENCY = 10;

const FORMAT_IMPORTERS = Object.freeze({
    yaml: importFromYaml,
    yml: importFromYaml,
    json: importFromJson,
    png: importFromPng,
    charx: importFromCharX,
    byaf: importFromByaf,
});

function resolveHandle(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new CharacterValidationError('Invalid character owner: missing handle.');
    }
    return handle;
}

function requireCharactersDirectory(owner) {
    const charactersDir = owner?.directories?.characters;
    if (typeof charactersDir !== 'string' || !charactersDir) {
        throw new CharacterValidationError('Invalid character owner: missing characters directory.');
    }
    return charactersDir;
}

function resolveCharacterPath(owner, avatarUrl) {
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

async function withOptionalSyncGate(owner, syncGate, fn) {
    const userRoot = owner?.directories?.root;
    if (syncGate !== false && typeof userRoot === 'string' && userRoot.length > 0) {
        const handle = String(owner?.handle || '').trim() || null;
        return runGatedWrite({ userRoot, handle }, fn);
    }
    return fn();
}

async function mapWithConcurrency(items, concurrency, mapper) {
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

async function calculateChatSize(handle, charDir) {
    const chatSize = 0;
    let dateLastChat = 0;
    if (!handle || !isStorageInitialized()) {
        return { chatSize, dateLastChat };
    }
    try {
        const entries = await getChatRepo().listForCharacter(handle, charDir, { orderBy: 'updatedAt' });
        for (const entry of entries) {
            const updatedAtMs = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
            if (updatedAtMs > dateLastChat) {
                dateLastChat = updatedAtMs;
            }
        }
    } catch (err) {
        console.warn(`calculateChatSize: ChatRepo failed for ${charDir}`, err?.message || err);
    }
    return { chatSize, dateLastChat };
}

async function processCharacter(item, owner, { shallow }) {
    try {
        const imgFile = path.join(owner.directories.characters, item);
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

async function healCharacterWorldBinding(char, handle) {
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

async function syncCharacterBookFromWorldInfo(char, handle, worldInfoName) {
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

async function applyCharacterSkillsToExport(char, characterFile, userRoot, includeSkills) {
    removeBundledSkillsFromExport(char);
    if (!includeSkills) {
        return { ok: true };
    }
    if (typeof userRoot !== 'string' || !userRoot) {
        return { ok: false, reason: 'skills_pack_failed', error: 'User root directory is unavailable.' };
    }
    try {
        const repository = createSkillRepository(userRoot);
        const scope = { kind: 'character', characterFile };
        const list = await repository.list({ scope });
        const names = list.map(entry => entry.name);
        if (names.length === 0) {
            return { ok: true };
        }
        const payload = await packEmbedPayload({ repository, scope, names });
        _.set(char, 'data.extensions.luker.embedded_skills_source', payload);
        return { ok: true };
    } catch (err) {
        return { ok: false, reason: 'skills_pack_failed', error: String(err?.message || err) };
    }
}

async function prepareExportCharacterCard(owner, avatarUrl, rawJsonText, includeSkills) {
    const handle = resolveHandle(owner);
    let parsed;
    try {
        parsed = JSON.parse(rawJsonText);
    } catch {
        throw new CharacterValidationError('Invalid character card JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CharacterValidationError('Invalid character card JSON.');
    }

    const jsonObject = getStoredCharaCardV2(parsed);
    const warnings = [];
    const recordWarning = (outcome) => {
        if (!outcome || outcome.ok) return;
        warnings.push({
            reason: outcome.reason,
            ...(outcome.name ? { name: outcome.name } : {}),
            ...(outcome.error ? { error: outcome.error } : {}),
        });
    };

    recordWarning(await syncCharacterBookFromWorldInfo(jsonObject, handle, _.get(jsonObject, 'data.extensions.world')));
    unsetPrivateFields(jsonObject);

    const exportCharId = avatarUrl.replace(/\.png$/i, '');
    if (typeof owner.directories?.cardApps === 'string' && owner.directories.cardApps) {
        packCardAppFiles(jsonObject, exportCharId, owner.directories.cardApps);
    }

    recordWarning(await applyCharacterSkillsToExport(jsonObject, avatarUrl, owner.directories?.root, includeSkills));

    return {
        card: toStoredV2Character(jsonObject),
        warnings,
    };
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

/**
 * Lists all readable characters for an owner in full or shallow form.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} [options]
 * @param {boolean} [options.shallow] Override shallow projection default
 * @returns {Promise<object[]>}
 */
export async function getCharactersSnapshot(owner, { shallow } = {}) {
    const charactersDir = requireCharactersDirectory(owner);
    const useShallow = shallow !== undefined ? shallow : useShallowCharactersDefault();
    const files = fs.readdirSync(charactersDir);
    const pngFiles = files.filter(file => path.extname(file).toLowerCase() === '.png');

    if (!isAndroidPlatform()) {
        const processingPromises = pngFiles.map(file => processCharacter(file, owner, { shallow: useShallow }));
        return (await Promise.all(processingPromises)).filter(character => _.get(character, 'data.name', character.name));
    }

    const characters = await mapWithConcurrency(
        pngFiles,
        1,
        file => processCharacter(file, owner, { shallow: useShallow }),
    );
    return characters.filter(character => _.get(character, 'data.name', character.name));
}

/**
 * Reads and projects a single character card with its repository chat statistics.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @returns {Promise<object>}
 */
export async function getCharacter(owner, avatarUrl) {
    resolveHandle(owner);
    const filePath = resolveCharacterPath(owner, avatarUrl);
    if (!fs.existsSync(filePath)) {
        throw new CharacterNotFoundError('Character not found.');
    }
    return await processCharacter(avatarUrl, owner, { shallow: false });
}

/**
 * Builds or retrieves a cached fine-grained source view for a character card,
 * keyed strictly by the card's raw JSON bytes (decoupled from chat stats).
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatar Character PNG filename
 * @returns {Promise<object>}
 */
export async function getCharacterResourceView(owner, avatar) {
    const handle = resolveHandle(owner);
    const imagePath = resolveCharacterPath(owner, avatar);

    let raw;
    try {
        raw = await readCharacterData(imagePath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            throw new CharacterNotFoundError('Character not found.');
        }
        throw new CharacterInvalidResourceError(error?.message || 'Character card is unreadable.');
    }
    if (raw === undefined) {
        throw new CharacterNotFoundError('Character card is missing.');
    }

    const cached = getCachedCharacterResourceView(handle, avatar);
    if (cached?.raw === raw) {
        return cached;
    }

    return await getOrStartResourceViewLoad(handle, avatar, async () => {
        let view;
        try {
            view = buildCharacterSourceView({ raw, account: handle, avatar });
        } catch (error) {
            if (error?.code === 'invalid_resource') {
                throw new CharacterInvalidResourceError(error.message);
            }
            throw error;
        }

        const entry = {
            raw,
            view,
            fieldRepresentations: new Map(),
            fieldsDirectoryRepresentation: null,
        };
        rememberCharacterResourceView(handle, avatar, entry);
        return entry;
    });
}

/**
 * Reads volatile server-computed runtime metadata for a character card.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatar Character PNG filename
 * @returns {Promise<{ date_added: number, date_last_chat: number, chat_size: number }>}
 */
export async function getCharacterRuntimeMeta(owner, avatar) {
    const handle = resolveHandle(owner);
    const imagePath = resolveCharacterPath(owner, avatar);

    let charStat;
    try {
        charStat = fs.statSync(imagePath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            throw new CharacterNotFoundError('Character not found.');
        }
        throw error;
    }

    const { chatSize, dateLastChat } = await calculateChatSize(handle, avatar.replace(/\.png$/i, ''));
    return {
        date_added: charStat.ctimeMs,
        date_last_chat: dateLastChat,
        chat_size: chatSize,
    };
}

/**
 * Reads the base64-encoded PNG card and all state sidecars for snapshot sync.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @returns {Promise<{ avatar_url: string, card: string, states: Array<{ namespace: string, data: object }> }>}
 */
export async function getCharacterSnapshot(owner, avatarUrl) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    if (!fs.existsSync(characterPath)) {
        throw new CharacterNotFoundError('Character not found.');
    }

    const card = fs.readFileSync(characterPath).toString('base64');
    const states = readAllCharacterStateSidecars(characterPath);
    return { avatar_url: avatarUrl, card, states };
}

/**
 * Lists chats belonging to a character from the chat repository.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @param {object} [options]
 * @param {boolean} [options.simple=false] Return lightweight `{ file_id, file_name }` entries
 * @param {boolean} [options.metadata=false] Include `chat_metadata` in full entries
 * @returns {Promise<object[]>}
 */
export async function listCharacterChats(owner, avatarUrl, { simple = false, metadata = false } = {}) {
    const handle = resolveHandle(owner);
    resolveCharacterPath(owner, avatarUrl);
    const characterDirectory = avatarUrl.replace(/\.png$/i, '');
    const repo = getChatRepo();
    const entries = await repo.listForCharacter(handle, characterDirectory, { orderBy: 'name' });

    if (entries.length === 0) {
        return [];
    }

    if (simple) {
        return entries.map((entry) => ({
            file_name: `${entry.key.name}.jsonl`,
            file_id: entry.key.name,
        }));
    }

    const withMetadata = Boolean(metadata);
    const chatData = [];
    for (const entry of entries) {
        const info = await repo.getInfo(handle, characterDirectory, entry.key.name);
        if (!info) continue;
        const lastMessage = info.lastMessage;
        const sortRaw = lastMessage?.send_date ?? info.updatedAt;
        const sortTime = (typeof sortRaw === 'number')
            ? sortRaw
            : Date.parse(String(sortRaw)) || info.updatedAt;
        const item = {
            file_id: entry.key.name,
            file_name: `${entry.key.name}.jsonl`,
            file_size: formatBytes(info.byteSize),
            chat_items: info.messageCount,
            mes: lastMessage?.mes || '[The chat is empty]',
            last_mes: lastMessage?.send_date || new Date(info.updatedAt).toISOString(),
            sort_time: sortTime,
            match: true,
        };
        if (withMetadata) {
            item.chat_metadata = info.chatMetadata;
        }
        chatData.push(item);
    }
    return chatData;
}

/**
 * Reads a single character state sidecar JSON object.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @param {unknown} namespace State namespace
 * @returns {Promise<object | null>}
 */
export async function getCharacterState(owner, avatarUrl, namespace) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace) {
        throw new CharacterValidationError('Invalid character state namespace.');
    }
    return readCharacterStateSidecar(characterPath, safeNamespace);
}

/**
 * Reads multiple character state sidecar JSON objects keyed by normalized namespace.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @param {unknown[]} namespaces State namespaces
 * @returns {Promise<Record<string, object | null>>}
 */
export async function getCharacterStateBatch(owner, avatarUrl, namespaces) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const rawNamespaces = Array.isArray(namespaces) ? namespaces : [];
    const seen = new Set();
    const normalized = [];
    for (const ns of rawNamespaces) {
        const n = normalizeCharacterStateNamespace(ns);
        if (!n || seen.has(n)) continue;
        seen.add(n);
        normalized.push(n);
    }
    if (normalized.length === 0) {
        throw new CharacterValidationError('Expected namespaces to be a non-empty array of strings.');
    }

    const data = {};
    for (const ns of normalized) {
        data[ns] = readCharacterStateSidecar(characterPath, ns);
    }
    return data;
}

/**
 * Exports a character card as PNG or JSON without mutating the on-disk card,
 * synchronizing bound world info, CardApp files, and optionally character-scope skills.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @param {object} options Export options
 * @param {'png'|'json'} options.format Target export format
 * @param {boolean} [options.includeSkills=false] Include installed character-scope skills
 * @returns {Promise<{ format: 'png'|'json', contentType: string, fileName: string, buffer?: Buffer, json?: string, warnings: Array<{ reason: string, name?: string, error?: string }> }>}
 */
export async function exportCharacter(owner, avatarUrl, { format, includeSkills = false } = {}) {
    if (format !== 'png' && format !== 'json') {
        throw new CharacterValidationError('Unsupported export format.');
    }

    const filePath = resolveCharacterPath(owner, avatarUrl);
    if (!fs.existsSync(filePath)) {
        throw new CharacterNotFoundError('Character not found.');
    }

    if (format === 'png') {
        const rawBuffer = await fsPromises.readFile(filePath);
        const rawData = read(rawBuffer);
        const { card, warnings } = await prepareExportCharacterCard(owner, avatarUrl, rawData, Boolean(includeSkills));
        const { buffer } = writeWithMetadata(rawBuffer, JSON.stringify(card), { parsedData: card });
        const contentType = mime.lookup(filePath) || 'image/png';
        return {
            format: 'png',
            contentType,
            fileName: path.basename(filePath),
            buffer,
            warnings,
        };
    }

    let rawJson;
    try {
        rawJson = await readCharacterData(filePath);
    } catch (error) {
        throw new CharacterValidationError('Failed to read character card.', { details: error?.message });
    }
    if (rawJson === undefined) {
        throw new CharacterValidationError('Failed to read character card.');
    }
    const { card, warnings } = await prepareExportCharacterCard(owner, avatarUrl, rawJson, Boolean(includeSkills));
    return {
        format: 'json',
        contentType: 'application/json; charset=utf-8',
        fileName: `${avatarUrl.replace(/\.png$/i, '')}.json`,
        json: JSON.stringify(card, null, 4),
        warnings,
    };
}

/**
 * Creates a new character card PNG without pre-creating empty disk chat directories.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {object} options.body Form/payload character fields
 * @param {string} [options.avatarFilePath] Optional uploaded avatar image path
 * @param {object} [options.crop] Optional avatar crop settings
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ avatarName: string, version: string }>}
 */
export async function createCharacter(owner, { body, avatarFilePath, crop, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    requireCharactersDirectory(owner);
    if (!body || typeof body !== 'object') {
        throw new CharacterValidationError('Character payload body is required.');
    }

    const sanitizedChName = sanitize(String(body.ch_name ?? ''));
    const hasExplicitFileName = body.file_name !== undefined && body.file_name !== null;
    if (hasExplicitFileName) {
        if (!isValidCharacterStem(body.file_name)) {
            throw new CharacterValidationError('Invalid character filename.');
        }
        resolveCharacterPath(owner, `${body.file_name}.png`);
    } else if (!isValidCharacterStem(sanitizedChName)) {
        throw new CharacterValidationError('Invalid character name.');
    }
    const explicitFileName = hasExplicitFileName ? body.file_name : '';
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, async () => {
            const charObject = charaFormatData({ ...body, ch_name: sanitizedChName });
            await healCharacterWorldBinding(charObject, handle);
            const char = JSON.stringify(charObject);
            const internalName = explicitFileName || await resolveUniqueCharacterName(owner, sanitizedChName);
            if (!isValidCharacterStem(internalName)) {
                throw new CharacterValidationError('Invalid character filename.');
            }
            const avatarName = `${internalName}.png`;
            const inputFile = avatarFilePath || DEFAULT_AVATAR_PATH;

            const { version } = await writeCharacterCard(owner, {
                inputFile,
                data: char,
                outputFile: internalName,
                crop: avatarFilePath ? crop : undefined,
                syncGate: false,
            });
            return { avatarName, version };
        }),
    );
}

async function removeEmptyDirIfPresent(dirPath) {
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

async function moveDirectoryAsync(srcDir, dstDir, rollbacks = null) {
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

function resolveCharacterSkillScopeDir(owner, avatarFileName) {
    const userRoot = owner?.directories?.root;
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

/**
 * Applies RFC 6902 JSON Patch operations to editable `/data/*` fields of a character card,
 * rejecting `/data/extensions*`, prototype-polluting segments, and empty character names.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {object[]} options.operations RFC 6902 patch operations
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true }>}
 */
export async function patchCharacter(owner, { avatarUrl, operations, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    const avatarPath = resolveCharacterPath(owner, avatarUrl);

    if (!Array.isArray(operations)) {
        throw new CharacterValidationError('operations must be an array.');
    }
    for (const operation of operations) {
        if (!operation || typeof operation !== 'object' || typeof operation.path !== 'string') {
            throw new CharacterValidationError('Invalid patch operation.');
        }
        const segments = operation.path.split('/');
        const forbiddenSegment = segments.some(segment => segment === '__proto__' || segment === 'constructor' || segment === 'prototype');
        if (!operation.path.startsWith('/data/')
            || operation.path === '/data/extensions'
            || operation.path.startsWith('/data/extensions/')
            || forbiddenSegment) {
            throw new CharacterValidationError('Character patches may only target editable data fields.');
        }
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, () =>
            withCharacterFileLocks([avatarPath], async () => {
                if (!fs.existsSync(avatarPath)) {
                    throw new CharacterNotFoundError('Character not found.');
                }
                const raw = await readCharacterData(avatarPath);
                if (typeof raw !== 'string' || raw.length === 0) {
                    throw new CharacterNotFoundError('Character data missing.');
                }

                const parsed = JSON.parse(raw);
                const stored = parsed.spec === undefined
                    ? getStoredCharaCardV2(parsed, false)
                    : parsed;
                const next = applyJsonPatch(stored, operations, { mutate: true });
                const nextName = next?.data?.name;
                if (typeof nextName !== 'string' || nextName.trim() === '' || nextName.trim() === '.') {
                    throw new CharacterValidationError('Character name must not be empty.');
                }

                const targetFile = avatarUrl.replace(/\.png$/i, '');
                await writeCharacterCard(owner, {
                    inputFile: avatarPath,
                    data: JSON.stringify(next),
                    outputFile: targetFile,
                    allowMissingInputFallback: false,
                    requireExistingOutput: true,
                    normalize: parsed.spec === undefined,
                    outputFileName: avatarUrl,
                    syncGate: false,
                });
                return { ok: true };
            }),
        ),
    );
}

/**
 * Updates a character card from form-style fields while preserving unknown extensions
 * and optionally replacing its avatar image.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {object} options.body Character edit fields including `avatar_url` and `ch_name`
 * @param {string} [options.avatarFilePath] Optional replacement avatar image path
 * @param {object} [options.crop] Optional avatar crop parameters
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ version: string }>}
 */
export async function editCharacter(owner, { body, avatarFilePath, crop, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    if (!body || typeof body !== 'object') {
        throw new CharacterValidationError('No character edit payload detected.');
    }
    if (body.ch_name === '' || body.ch_name === undefined || body.ch_name === '.') {
        throw new CharacterValidationError('Invalid name.');
    }

    const avatarUrl = body.avatar_url;
    const avatarPath = resolveCharacterPath(owner, avatarUrl);
    const targetFile = avatarUrl.replace(/\.png$/i, '');
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, () =>
            withCharacterFileLocks([avatarPath], async () => {
                let char = charaFormatData(body);
                await healCharacterWorldBinding(char, handle);

                try {
                    const existingRaw = await readCharacterData(avatarPath);
                    if (typeof existingRaw === 'string' && existingRaw.length > 0) {
                        try {
                            const existingChar = getStoredCharaCardV2(JSON.parse(existingRaw), false);
                            char = toStoredV2Character(deepMerge(existingChar, char));
                        } catch (error) {
                            console.warn('Failed to parse existing character while preserving extension fields in editCharacter', error);
                        }
                    }
                } catch (error) {
                    console.warn('Failed to read existing character while preserving extension fields in editCharacter', error);
                }

                char.chat = body.chat;
                char.create_date = body.create_date;
                const serialized = JSON.stringify(char);

                if (!avatarFilePath) {
                    const { version } = await writeCharacterCard(owner, {
                        inputFile: avatarPath,
                        data: serialized,
                        outputFile: targetFile,
                        allowMissingInputFallback: false,
                        requireExistingOutput: true,
                        normalize: false,
                        outputFileName: avatarUrl,
                        syncGate: false,
                    });
                    return { version };
                }

                const { version } = await writeCharacterCard(owner, {
                    inputFile: avatarFilePath,
                    data: serialized,
                    outputFile: targetFile,
                    crop,
                    normalize: false,
                    outputFileName: avatarUrl,
                    syncGate: false,
                });
                if (typeof owner.directories?.thumbnailsAvatar === 'string' && owner.directories.thumbnailsAvatar) {
                    invalidateThumbnail(owner.directories, 'avatar', avatarUrl);
                }
                return { version };
            }),
        ),
    );
}

/**
 * Replaces an existing character's avatar PNG image while keeping its embedded card metadata.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Target character PNG filename
 * @param {string} options.avatarFilePath Source replacement image path
 * @param {object} [options.crop] Optional avatar crop parameters
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ version: string }>}
 */
export async function editCharacterAvatar(owner, { avatarUrl, avatarFilePath, crop, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    if (typeof avatarFilePath !== 'string' || !avatarFilePath || !fs.existsSync(avatarFilePath)) {
        throw new CharacterValidationError('Avatar source file does not exist.');
    }
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, () =>
            withCharacterFileLocks([characterPath], async () => {
                if (!fs.existsSync(characterPath)) {
                    throw new CharacterValidationError('Character file does not exist.');
                }
                const data = await readCharacterData(characterPath);
                if (!data) {
                    throw new CharacterValidationError('Failed to read character data.');
                }

                const fileName = avatarUrl.replace(/\.png$/i, '');
                const { version } = await writeCharacterCard(owner, {
                    inputFile: avatarFilePath,
                    data,
                    outputFile: fileName,
                    crop,
                    outputFileName: avatarUrl,
                    requireExistingOutput: true,
                    syncGate: false,
                });

                if (typeof owner.directories?.thumbnailsAvatar === 'string' && owner.directories.thumbnailsAvatar) {
                    invalidateThumbnail(owner.directories, 'avatar', avatarUrl);
                }

                return { version };
            }),
        ),
    );
}

/**
 * Updates a single existing attribute field on a character card.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Target character PNG filename
 * @param {string} options.chName Character name validation value
 * @param {string} options.field Field name or canonical `data.*` dot-path
 * @param {*} options.value Replacement value
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ version: string }>}
 */
export async function editCharacterAttribute(owner, { avatarUrl, chName, field, value, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    const avatarPath = resolveCharacterPath(owner, avatarUrl);

    if (chName === '' || chName === undefined || chName === '.') {
        throw new CharacterValidationError('Invalid name.');
    }
    if (field === 'json_data') {
        throw new CharacterValidationError('Cannot edit json_data field.');
    }
    const targetPath = resolveCharacterEditFieldPath(field);
    if (!targetPath) {
        throw new CharacterValidationError('Invalid field.');
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, () =>
            withCharacterFileLocks([avatarPath], async () => {
                const charJSON = await readCharacterData(avatarPath);
                if (typeof charJSON !== 'string') {
                    throw new Error('Failed to read character file');
                }

                const char = JSON.parse(charJSON);
                if (_.get(char, targetPath) === undefined) {
                    throw new CharacterValidationError('Invalid field.');
                }
                _.set(char, targetPath, value);
                const newCharJSON = JSON.stringify(getStoredCharaCardV2(char, false));
                const targetFile = avatarUrl.replace(/\.png$/i, '');

                const { version } = await writeCharacterCard(owner, {
                    inputFile: avatarPath,
                    data: newCharJSON,
                    outputFile: targetFile,
                    allowMissingInputFallback: false,
                    requireExistingOutput: true,
                    normalize: false,
                    outputFileName: avatarUrl,
                    syncGate: false,
                });
                return { version };
            }),
        ),
    );
}

/**
 * Merges attribute updates into a single character card with optional `replacePaths`,
 * `UNSET_SENTINEL` deletions, schema validation, and OCC/world-binding preconditions.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {object} options.update Merge payload containing `avatar` and optional `ifMatch` / `replacePaths`
 * @param {string} [options.expectedVersion] Optional explicit expected character version override
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ version: string }>}
 */
export async function mergeCharacterAttributes(owner, { update, expectedVersion, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    if (!update || typeof update !== 'object' || Array.isArray(update)) {
        throw new CharacterValidationError('Update payload object is required.');
    }

    const payload = _.cloneDeep(update);
    const precondition = validateBindingPrecondition(payload.ifMatch);
    _.unset(payload, 'ifMatch');

    const validation = validateReplacePaths(payload.replacePaths);
    if (!validation.ok) {
        throw new CharacterValidationError(`Invalid replacePaths: ${validation.error}`);
    }
    _.unset(payload, 'replacePaths');

    const avatarUrl = payload.avatar;
    const avatarPath = resolveCharacterPath(owner, avatarUrl);

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, () =>
            withCharacterFileLocks([avatarPath], async () => {
                const pngStringData = await readCharacterData(avatarPath);
                if (!pngStringData) {
                    throw new CharacterValidationError('Invalid character file.');
                }

                const character = applyCharacterMergeUpdate(JSON.parse(pngStringData), payload, validation.paths);
                const validator = new TavernCardValidator(character);
                if (!validator.validate()) {
                    throw new CharacterValidationError(
                        `Validation failed for ${_.get(character, 'data.name', character.name)}`,
                        { details: validator.lastValidationError },
                    );
                }

                const targetImg = avatarUrl.replace(/\.png$/i, '');
                const { version } = await writeCharacterCard(owner, {
                    inputFile: avatarPath,
                    data: JSON.stringify(character),
                    outputFile: targetImg,
                    allowMissingInputFallback: false,
                    requireExistingOutput: true,
                    expectedVersion: expectedVersion ?? precondition?.characterVersion,
                    ifMatch: precondition,
                    outputFileName: avatarUrl,
                    syncGate: false,
                });
                return { version };
            }),
        ),
    );
}

async function mergeSingleCharacterForBulk(owner, avatarPath, avatar, data, shouldSkip, replacePaths) {
    return await withCharacterFileLocks([avatarPath], async () => {
        const pngStringData = await readCharacterData(avatarPath);
        if (!pngStringData) {
            return { ok: false, error: 'Invalid character file' };
        }

        let character = JSON.parse(pngStringData);
        if (typeof shouldSkip === 'function' && shouldSkip(character)) {
            return { ok: false, skipped: true };
        }

        character = applyCharacterMergeUpdate(character, data, replacePaths);
        const validator = new TavernCardValidator(character);
        if (!validator.validate()) {
            return { ok: false, error: validator.lastValidationError ?? 'Validation failed' };
        }

        const targetImg = avatar.replace(/\.png$/i, '');
        await writeCharacterCard(owner, {
            inputFile: avatarPath,
            data: JSON.stringify(character),
            outputFile: targetImg,
            allowMissingInputFallback: false,
            requireExistingOutput: true,
            outputFileName: avatar,
            syncGate: false,
        });
        return { ok: true };
    });
}

/**
 * Merges attribute updates across multiple characters in bounded-concurrency batches,
 * isolating per-card failures so unaffected characters still persist.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string[]} options.avatars Target character filenames (empty array scans all cards)
 * @param {object} options.data Plain merge update object
 * @param {{ path?: string }} [options.filter] Optional filter requiring `filter.path` to be defined
 * @param {string[]} [options.replacePaths] Validated `data.extensions.*` paths to replace wholesale
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ updated: string[], skipped: string[], failed: string[] }>}
 */
export async function bulkMergeCharacterAttributes(owner, { avatars, data, filter, replacePaths, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    const charactersDir = requireCharactersDirectory(owner);
    assertWritable();

    if (!Array.isArray(avatars)) {
        throw new CharacterValidationError('Expected avatars array.');
    }
    if (!_.isPlainObject(data)) {
        throw new CharacterValidationError('No valid update data provided.');
    }

    const validation = validateReplacePaths(replacePaths);
    if (!validation.ok) {
        throw new CharacterValidationError(`Invalid replacePaths: ${validation.error}`);
    }

    let targetAvatars;
    if (avatars.length > 0) {
        for (const avatar of avatars) {
            if (typeof avatar !== 'string' || forbiddenRegExp.test(avatar) || path.extname(avatar).toLowerCase() !== '.png') {
                throw new CharacterValidationError(`Invalid avatar filename: ${avatar}`);
            }
            resolveCharacterPath(owner, avatar);
        }
        targetAvatars = avatars;
    } else {
        const files = fs.readdirSync(charactersDir);
        targetAvatars = files.filter(file => path.extname(file).toLowerCase() === '.png');
    }

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, async () => {
            const updated = [];
            const skipped = [];
            const failed = [];

            let shouldSkip = () => false;
            if (filter && typeof filter.path === 'string') {
                shouldSkip = (character) => _.get(character, filter.path) === undefined;
            }

            const processOne = async (avatar) => {
                const avatarPath = path.join(charactersDir, avatar);
                try {
                    const result = await mergeSingleCharacterForBulk(
                        owner,
                        avatarPath,
                        avatar,
                        data,
                        shouldSkip,
                        validation.paths,
                    );
                    if (result.ok) {
                        updated.push(avatar);
                    } else if (result.skipped) {
                        skipped.push(avatar);
                    } else {
                        console.warn(`Bulk merge failed for ${avatar}:`, result.error);
                        failed.push(avatar);
                    }
                } catch (error) {
                    console.error(`Bulk merge failed for ${avatar}:`, error);
                    failed.push(avatar);
                }
            };

            for (let i = 0; i < targetAvatars.length; i += BULK_MERGE_CONCURRENCY) {
                const batch = targetAvatars.slice(i, i + BULK_MERGE_CONCURRENCY);
                await Promise.allSettled(batch.map(processOne));
            }

            return { updated, skipped, failed };
        }),
    );
}

/**
 * Deletes a character card, its state sidecars, thumbnail, read caches, CardApp files,
 * and optionally its chats and unshared name-keyed asset directories.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {boolean} [options.deleteChats=false] Also delete all chats for this character
 * @param {boolean} [options.skipAssetCascade=false] Keep name-keyed sprites and gallery folders
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true }>}
 */
export async function deleteCharacter(owner, { avatarUrl, deleteChats = false, skipAssetCascade = false, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    if (typeof avatarUrl === 'string' && avatarUrl && avatarUrl !== sanitize(avatarUrl)) {
        throw new CharacterForbiddenError('Malicious filename prevented');
    }
    const avatarPath = resolveCharacterPath(owner, avatarUrl);

    const dirName = avatarUrl.replace(/\.png$/i, '');
    if (!dirName.length) {
        throw new CharacterForbiddenError('Malicious dirname prevented');
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, () =>
            withCharacterFileLocks([avatarPath], () =>
                withWorldReferenceWrite(getStorageEngine(), handle, async () => {
                    if (!fs.existsSync(avatarPath)) {
                        throw new CharacterNotFoundError('Character not found.');
                    }

                    // Resolve the name-keyed asset folder before unlinking the card.
                    const ownedFolderName = await readCharacterFolderName(avatarPath);

                    deleteAllCharacterStateSidecars(avatarPath);
                    fs.unlinkSync(avatarPath);
                    if (typeof owner.directories?.thumbnailsAvatar === 'string' && owner.directories.thumbnailsAvatar) {
                        invalidateThumbnail(owner.directories, 'avatar', avatarUrl);
                    }
                    invalidateAllCharacterCaches(handle, {
                        filePaths: [avatarPath],
                        avatars: [avatarUrl],
                    });

                    if (ownedFolderName && !skipAssetCascade) {
                        const sharedName = await isCharacterFolderNameShared(
                            owner.directories.characters,
                            ownedFolderName,
                            { excludeAvatars: [String(avatarUrl)] },
                        );
                        if (sharedName) {
                            console.warn(`Skipping asset cascade for "${ownedFolderName}": another card resolves to the same folder name.`);
                        } else {
                            const ownedDirs = [
                                path.join(owner.directories.characters, ownedFolderName),
                            ];
                            if (typeof owner.directories?.userImages === 'string' && owner.directories.userImages) {
                                ownedDirs.push(path.join(owner.directories.userImages, ownedFolderName));
                            }
                            for (const ownedDir of ownedDirs) {
                                try {
                                    await fsPromises.rm(ownedDir, { recursive: true, force: true });
                                } catch (error) {
                                    console.warn('Failed to delete character-owned assets:', ownedDir, error);
                                }
                            }
                        }
                    }

                    if (deleteChats === true) {
                        await getChatRepo().deleteAllForCharacter(handle, dirName);
                        if (typeof owner.directories?.chats === 'string' && owner.directories.chats) {
                            const removedChatsDir = path.join(owner.directories.chats, sanitize(dirName));
                            await fsPromises.rm(removedChatsDir, { recursive: true, force: true });
                            await deleteRecentChatIndexEntriesUnderDirectory(owner, removedChatsDir);
                        } else {
                            await invalidateRecentChatIndex(owner);
                        }
                    }

                    if (typeof owner.directories?.cardApps === 'string' && owner.directories.cardApps) {
                        deleteCardAppFiles(dirName, owner.directories.cardApps);
                    }

                    if (typeof owner.directories?.root === 'string' && owner.directories.root) {
                        const skillsCharacterRoot = path.resolve(owner.directories.root, 'skills', 'character');
                        const skillDir = path.resolve(skillsCharacterRoot, avatarUrl);
                        if (skillDir !== skillsCharacterRoot && path.dirname(skillDir) === skillsCharacterRoot) {
                            try {
                                await fsPromises.rm(skillDir, { recursive: true, force: true });
                            } catch (error) {
                                console.warn('Failed to delete character-scoped skills:', skillDir, error);
                            }
                        }
                    }
                    invalidateSkillMemoryIndex(handle);

                    return { ok: true };
                }),
            ),
        ),
    );
}

const TRANSIENT_MEDIA_DIRNAME = '_sandbox_tmp';

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonRecord(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function encodeJsonPointerSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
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
        const dirName = raw.replace(/\.png$/i, '');
        if (!dirName.length) {
            throw new CharacterForbiddenError('Malicious dirname prevented');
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
    const transientDir = userImagesDir ? path.join(userImagesDir, TRANSIENT_MEDIA_DIRNAME) : null;

    const seenDisk = new Set();
    const validated = [];

    for (const rawPath of mediaPaths) {
        if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || !rawPath.startsWith('/')) {
            throw new CharacterValidationError(`Invalid media path: ${String(rawPath)}`);
        }
        const diskPath = path.resolve(resolvedRoot, `.${path.posix.normalize(rawPath)}`);
        const underUserImages = Boolean(
            userImagesDir
            && diskPath !== userImagesDir
            && isPathUnderParent(userImagesDir, diskPath)
            && (!transientDir || !isPathUnderParent(transientDir, diskPath)),
        );
        const underCharacterSubdir = Boolean(
            diskPath !== resolvedCharsDir
            && isPathUnderParent(resolvedCharsDir, diskPath)
            && path.dirname(diskPath) !== resolvedCharsDir,
        );
        if (!underUserImages && !underCharacterSubdir) {
            throw new CharacterValidationError(`Invalid media path: ${rawPath}`);
        }

        if (seenDisk.has(diskPath)) {
            continue;
        }
        seenDisk.add(diskPath);

        let stat;
        try {
            stat = await fsPromises.lstat(diskPath);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                continue;
            }
            throw err;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) {
            throw new CharacterValidationError(`Media path must be a regular file: ${rawPath}`);
        }

        const realTarget = await fsPromises.realpath(diskPath);
        const allowedBaseReal = await fsPromises.realpath(underUserImages ? userImagesDir : resolvedCharsDir);
        if (!isPathUnderParent(allowedBaseReal, realTarget)) {
            throw new CharacterValidationError(`Media path escapes allowed root: ${rawPath}`);
        }

        validated.push({
            clientPath: clientRelativePath(resolvedRoot, diskPath),
            diskPath,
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

    const isDeletedWorldRef = async (candidate) => {
        if (deletedWorldIdentityKeys.size === 0 || typeof candidate !== 'string' || !candidate.trim()) {
            return false;
        }
        const identity = await resolveWorldIdentityKey(resolveName, candidate);
        return identity !== null && deletedWorldIdentityKeys.has(identity);
    };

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

    // 3. world_info_settings.world_info & legacy top-level world_info
    const worldContainers = [];
    if (isPlainRecord(liveSettings.world_info_settings?.world_info)) {
        worldContainers.push({
            basePath: '/world_info_settings/world_info',
            container: liveSettings.world_info_settings.world_info,
        });
    }
    if (isPlainRecord(liveSettings.world_info)) {
        worldContainers.push({
            basePath: '/world_info',
            container: liveSettings.world_info,
        });
    }

    for (const { basePath, container } of worldContainers) {
        if (Array.isArray(container.charLore)) {
            const charLoreOps = [];
            const charLoreRollback = [];
            for (let idx = 0; idx < container.charLore.length; idx++) {
                const entry = container.charLore[idx];
                if (isPlainRecord(entry) && deletedIdentifierSet.has(entry.name)) {
                    charLoreOps.push({ op: 'remove', path: `${basePath}/charLore/${idx}` });
                    charLoreRollback.push({
                        type: 'array_item',
                        path: `${basePath}/charLore`,
                        index: idx,
                        matchBy: 'name',
                        mergeArrayField: 'extraBooks',
                        value: cloneJsonRecord(entry),
                    });
                    continue;
                }
                if (deletedWorldIdentityKeys.size > 0 && isPlainRecord(entry) && Array.isArray(entry.extraBooks)) {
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
            }
            for (let i = charLoreOps.length - 1; i >= 0; i--) {
                operations.push(charLoreOps[i]);
            }
            rollbackRules.push(...charLoreRollback);
        }

        if (deletedWorldIdentityKeys.size > 0) {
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
    }

    // 4. active_character
    if (typeof liveSettings.active_character === 'string' && deletedAvatarSet.has(liveSettings.active_character)) {
        operations.push({ op: 'remove', path: '/active_character' });
        rollbackRules.push({
            type: 'conditional_scalar',
            path: '/active_character',
            value: liveSettings.active_character,
            whenAbsentOrEmpty: true,
        });
    }

    // 5. Persona lorebook bindings
    if (deletedWorldIdentityKeys.size > 0 && isPlainRecord(liveSettings.power_user)) {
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

async function rollbackStagedFsMoves(owner, staged) {
    if (!staged?.tokenId || !staged?.manifest) {
        return;
    }
    const entryDir = path.join(resolveUserTrashRoot(owner), staged.tokenId);
    const filesDir = path.join(entryDir, 'files');
    const moves = Array.isArray(staged.manifest.fsMoves) ? staged.manifest.fsMoves : [];
    let allRestored = true;
    for (let i = moves.length - 1; i >= 0; i--) {
        const move = moves[i];
        const stagedPath = resolvePathWithinParent(filesDir, move.trashRelPath);
        if (!stagedPath) {
            allRestored = false;
            continue;
        }
        try {
            await fsPromises.mkdir(path.dirname(move.from), { recursive: true });
            await fsPromises.rename(stagedPath, move.from);
        } catch (err) {
            allRestored = false;
            console.error('[characters] failed to roll back staged trash move:', move.from, err);
        }
    }
    if (allRestored) {
        await fsPromises.rm(entryDir, { recursive: true, force: true }).catch(() => {});
    }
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

                    const deletedAvatars = existingTargets.map((t) => t.avatar);
                    const deletedAvatarSet = new Set(deletedAvatars);
                    const deletedIdentifierSet = new Set();
                    for (const target of existingTargets) {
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
                                owner.directories.characters,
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
                    for (const target of existingTargets) {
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
                        if (typeof owner.directories?.root === 'string' && owner.directories.root) {
                            const skillsCharRoot = path.resolve(owner.directories.root, 'skills', 'character');
                            const skillDir = path.resolve(skillsCharRoot, target.avatar);
                            if (skillDir !== skillsCharRoot && path.dirname(skillDir) === skillsCharRoot && fs.existsSync(skillDir)) {
                                pushFsMove(skillDir, { kind: 'skill_dir', skillScope: true });
                            }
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

                    // Collect chat & world records + group/settings mutations before touching anything.
                    const chatRepo = getChatRepo();
                    const repoRecords = [];
                    const deletedChats = {};
                    const capturedChatDirTargets = [];
                    if (deleteChats === true) {
                        for (const target of existingTargets) {
                            const entries = await chatRepo.listForCharacter(handle, target.dirName);
                            const chatSnapshots = [];
                            const chatNames = [];
                            for (const entry of entries) {
                                const chatName = entry?.key?.name;
                                if (!chatName) {
                                    continue;
                                }
                                const record = await chatRepo.get(handle, target.dirName, chatName, { isGroup: false });
                                if (!record) {
                                    continue;
                                }
                                const namespaces = await chatRepo.listStateNamespaces(handle, target.dirName, chatName, { isGroup: false });
                                const states = {};
                                if (namespaces.length > 0) {
                                    const batch = await chatRepo.getStateBatch(handle, target.dirName, chatName, namespaces, { isGroup: false });
                                    for (const [ns, doc] of Object.entries(batch || {})) {
                                        if (doc !== null && doc !== undefined) {
                                            states[ns] = cloneJsonRecord(doc);
                                        }
                                    }
                                }
                                chatSnapshots.push({ name: chatName, record: cloneJsonRecord(record), states });
                                chatNames.push(chatName);
                                repoRecords.push({
                                    kind: 'chat',
                                    charDir: target.dirName,
                                    name: chatName,
                                    record: cloneJsonRecord(record),
                                    states,
                                });
                            }
                            if (chatNames.length > 0) {
                                deletedChats[target.avatar] = chatNames;
                            }
                            capturedChatDirTargets.push({ dirName: target.dirName, chatSnapshots });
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
                                if (chatSnapshots.length > 0) {
                                    await chatRepo.deleteAllForCharacter(handle, dirName);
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
                            await rollbackStagedFsMoves(owner, staged);
                        }
                        throw err;
                    }

                    // Clean up empty chat directories, avatar thumbnails, read caches, and skill index.
                    if (deleteChats === true) {
                        if (typeof owner.directories?.chats === 'string' && owner.directories.chats) {
                            for (const target of existingTargets) {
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
                        filePaths: existingTargets.map((t) => t.avatarPath),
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

/**
 * Duplicates a character PNG card under an incremented `<name>_<N>` filename
 * while asserting any bound world info reference still exists.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Source character PNG filename
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ path: string }>}
 */
export async function duplicateCharacter(owner, { avatarUrl, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    const filename = resolveCharacterPath(owner, avatarUrl);
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, async () => {
            if (!fs.existsSync(filename)) {
                throw new CharacterNotFoundError('Character not found.');
            }

            const nameParts = path.basename(filename, path.extname(filename)).split('_');
            const lastPart = nameParts[nameParts.length - 1];
            const ext = path.extname(filename);
            const baseName = !isNaN(Number(lastPart)) && nameParts.length > 1
                ? nameParts.slice(0, -1).join('_')
                : nameParts.join('_');
            let suffix = !isNaN(Number(lastPart)) && nameParts.length > 1
                ? parseInt(lastPart, 10) + 1
                : 1;

            while (true) {
                let duplicateBaseName = `${baseName}_${suffix}`;
                while (await resolveUniqueCharacterName(owner, duplicateBaseName) !== duplicateBaseName) {
                    suffix++;
                    duplicateBaseName = `${baseName}_${suffix}`;
                }

                const newFilename = path.join(owner.directories.characters, `${duplicateBaseName}${ext}`);
                const outcome = await withCharacterFileLocks([filename, newFilename], () =>
                    withWorldReferenceWrite(getStorageEngine(), handle, async (assertReferences) => {
                        if (!fs.existsSync(filename)) {
                            return { missing: true };
                        }
                        if (fs.existsSync(newFilename)) {
                            return { retry: true };
                        }
                        const rawBuffer = await fsPromises.readFile(filename);
                        const parsed = JSON.parse(read(rawBuffer));
                        await assertReferences([parsed.data?.extensions?.world]);
                        fs.copyFileSync(filename, newFilename, fs.constants.COPYFILE_EXCL);
                        return { path: path.parse(newFilename).base, newFilename };
                    }),
                );

                if (outcome.missing) {
                    throw new CharacterNotFoundError('Character not found.');
                }
                if (outcome.retry) {
                    suffix++;
                    continue;
                }
                console.info(`${filename} was copied to ${outcome.newFilename}`);
                return { path: outcome.path };
            }
        }),
    );
}

/**
 * Duplicates multiple unique character PNG cards in one request, returning
 * `{ sourceAvatar, avatar, character }` entries and isolating per-card failures.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string[]} options.avatars Source character PNG filenames
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true, created: Array<{ sourceAvatar: string, avatar: string, character: object }>, failed: Array<{ avatar: string, code: string, error: string }> }>}
 */
export async function batchDuplicateCharacters(owner, { avatars, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    requireCharactersDirectory(owner);

    if (!Array.isArray(avatars) || avatars.length === 0) {
        throw new CharacterValidationError('avatars must be a non-empty array.');
    }

    const validatedAvatars = [];
    const seenAvatars = new Set();
    for (const rawAvatar of avatars) {
        if (typeof rawAvatar !== 'string' || !rawAvatar.trim()) {
            throw new CharacterValidationError('Each avatar entry must be a non-empty string.');
        }
        if (rawAvatar !== sanitize(rawAvatar) || forbiddenRegExp.test(rawAvatar) || path.extname(rawAvatar).toLowerCase() !== '.png') {
            throw new CharacterValidationError(`Invalid avatar filename: ${rawAvatar}`);
        }
        resolveCharacterPath(owner, rawAvatar);
        if (!seenAvatars.has(rawAvatar)) {
            seenAvatars.add(rawAvatar);
            validatedAvatars.push(rawAvatar);
        }
    }

    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, async () => {
            const created = [];
            const failed = [];

            for (const avatar of validatedAvatars) {
                try {
                    const { path: newAvatar } = await duplicateCharacter(owner, {
                        avatarUrl: avatar,
                        syncGate: false,
                    });
                    const runtimeCharacter = await getCharacter(owner, newAvatar);
                    created.push({
                        sourceAvatar: avatar,
                        avatar: newAvatar,
                        character: runtimeCharacter,
                    });
                } catch (err) {
                    if (err instanceof CharacterNotFoundError) {
                        failed.push({ avatar, code: 'not_found', error: err.message });
                    } else if (err instanceof ConflictError) {
                        failed.push({ avatar, code: err.code || 'conflict', error: err.message });
                    } else {
                        failed.push({
                            avatar,
                            code: err?.code || 'duplicate_failed',
                            error: String(err?.message || err || 'Failed to duplicate character.'),
                        });
                    }
                }
            }

            return { ok: true, created, failed };
        }),
    );
}

/**
 * Imports a character card from an external file without deleting `filePath`,
 * extracting embedded CardApp files and preserving the active chat pointer when replacing.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.filePath Source file path (left intact on disk)
 * @param {string} options.format Import format (`yaml`, `yml`, `json`, `png`, `charx`, `byaf`)
 * @param {string} [options.preservedName] Existing character filename/stem to overwrite
 * @param {string} [options.preservedChat] Chat name to retain when replacing an existing card
 * @param {string} [options.userName] Active user name for BYAF scenario imports
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ fileName: string }>}
 */
export async function importCharacter(owner, { filePath, format, preservedName, preservedChat, userName, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    const charactersDir = requireCharactersDirectory(owner);

    if (typeof filePath !== 'string' || !filePath) {
        throw new CharacterValidationError('Import filePath is required.');
    }

    const importFunction = Object.prototype.hasOwnProperty.call(FORMAT_IMPORTERS, format)
        ? FORMAT_IMPORTERS[format]
        : null;
    if (!importFunction) {
        throw new CharacterValidationError(`Unsupported format: ${format}`);
    }
    assertWritable();

    let preservedFileName;
    if (typeof preservedName === 'string' && preservedName.length > 0) {
        if (preservedName === '.' || preservedName === '..' || /[/\\\x00]/.test(preservedName)) {
            throw new CharacterValidationError('Invalid preserved character filename.');
        }
        preservedFileName = path.parse(preservedName).name;
        if (!preservedFileName || preservedFileName === '.' || preservedFileName === '..') {
            throw new CharacterValidationError('Invalid preserved character filename.');
        }
        resolveCharacterPath(owner, `${preservedFileName}.png`);
    }

    const trimmedChat = typeof preservedChat === 'string' ? preservedChat.trim() : '';
    const safePreservedChat = (!trimmedChat || trimmedChat === '.' || trimmedChat === '..' || trimmedChat.includes('/') || trimmedChat.includes('\\'))
        ? undefined
        : trimmedChat;

    const preservedAvatarPath = preservedFileName
        ? path.join(charactersDir, `${preservedFileName}.png`)
        : null;

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, () =>
            withCharacterFileLocks(preservedAvatarPath ? [preservedAvatarPath] : [], async () => {
                const fileName = await importFunction(owner, filePath, {
                    preservedFileName,
                    userName,
                    writeCard: (payload) => writeCharacterCard(owner, { ...payload, syncGate: false }),
                    resolveUniqueName: (baseName, opts) => resolveUniqueCharacterName(owner, baseName, opts),
                });

                if (!fileName) {
                    throw new CharacterValidationError('Failed to import character.', { code: 'import_empty' });
                }

                const charId = fileName.replace(/\.png$/i, '');
                const charFilePath = resolveCharacterPath(owner, `${fileName}.png`);
                if (preservedFileName && typeof owner.directories?.thumbnailsAvatar === 'string' && owner.directories.thumbnailsAvatar) {
                    invalidateThumbnail(owner.directories, 'avatar', `${preservedFileName}.png`);
                }

                await withCharacterFileLocks([charFilePath], async () => {
                    if (typeof owner.directories?.cardApps === 'string' && owner.directories.cardApps) {
                        try {
                            const rawData = await readCharacterData(charFilePath);
                            if (rawData) {
                                const charData = JSON.parse(rawData);
                                if (extractCardAppFiles(charData, charId, owner.directories.cardApps)) {
                                    await writeCharacterCard(owner, {
                                        inputFile: charFilePath,
                                        data: JSON.stringify(charData),
                                        outputFile: charId,
                                        requireExistingOutput: true,
                                        syncGate: false,
                                    });
                                }
                            }
                        } catch (cardAppErr) {
                            if (cardAppErr instanceof ConflictError) throw cardAppErr;
                            console.warn('[card-app] Failed to extract CardApp files during import:', cardAppErr);
                        }
                    }

                    if (preservedFileName && safePreservedChat) {
                        try {
                            const rawData = await readCharacterData(charFilePath);
                            if (rawData) {
                                const charData = JSON.parse(rawData);
                                charData.chat = safePreservedChat;
                                await writeCharacterCard(owner, {
                                    inputFile: charFilePath,
                                    data: JSON.stringify(charData),
                                    outputFile: charId,
                                    requireExistingOutput: true,
                                    syncGate: false,
                                });
                            }
                        } catch (preservedChatError) {
                            if (preservedChatError instanceof ConflictError) throw preservedChatError;
                            console.warn('Failed to preserve the chat pointer during import:', preservedChatError);
                        }
                    }
                });

                return { fileName };
            }),
        ),
    );
}

/**
 * Writes a character state sidecar object for an existing character.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {unknown} options.namespace State namespace
 * @param {object} options.data State JSON object
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true }>}
 */
export async function setCharacterState(owner, { avatarUrl, namespace, data, syncGate = true } = {}) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace) {
        throw new CharacterValidationError('Invalid character state namespace.');
    }
    if (!_.isObjectLike(data) || Array.isArray(data)) {
        throw new CharacterValidationError('Character state must be a JSON object.');
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withCharacterFileLocks([characterPath], async () => {
            if (!fs.existsSync(characterPath)) {
                throw new CharacterNotFoundError('Character not found.');
            }
            writeCharacterStateSidecar(characterPath, safeNamespace, data);
            return { ok: true };
        }),
    );
}

/**
 * Applies RFC 6902 JSON Patch operations to a character state sidecar, seeding `{}` if absent.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {unknown} options.namespace State namespace
 * @param {object[]} options.operations JSON Patch operations
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true, applied: number, created: boolean }>}
 */
export async function patchCharacterState(owner, { avatarUrl, namespace, operations, syncGate = true } = {}) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace) {
        throw new CharacterValidationError('Invalid character state namespace.');
    }
    if (!Array.isArray(operations) || operations.length === 0) {
        throw new CharacterValidationError('Expected a non-empty array of JSON Patch operations.');
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withCharacterFileLocks([characterPath], async () => {
            if (!fs.existsSync(characterPath)) {
                throw new CharacterNotFoundError('Character not found.');
            }
            const result = patchCharacterStateSidecar(characterPath, safeNamespace, operations);
            return {
                ok: true,
                applied: result.applied,
                created: result.created,
            };
        }),
    );
}

/**
 * Deletes a character state sidecar file if present.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {object} options
 * @param {string} options.avatarUrl Character PNG filename
 * @param {unknown} options.namespace State namespace
 * @param {boolean} [options.syncGate=true] Whether to wrap with sync write gate
 * @returns {Promise<{ ok: true, deleted: boolean }>}
 */
export async function deleteCharacterState(owner, { avatarUrl, namespace, syncGate = true } = {}) {
    const characterPath = resolveCharacterPath(owner, avatarUrl);
    const safeNamespace = normalizeCharacterStateNamespace(namespace);
    if (!safeNamespace) {
        throw new CharacterValidationError('Invalid character state namespace.');
    }
    assertWritable();

    return await withOptionalSyncGate(owner, syncGate, () =>
        withCharacterFileLocks([characterPath], async () => {
            const deleted = deleteCharacterStateSidecar(characterPath, safeNamespace);
            return { ok: true, deleted };
        }),
    );
}
