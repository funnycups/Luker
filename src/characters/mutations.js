import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import _ from 'lodash';
import sanitize from 'sanitize-filename';

import { read } from '../character-card-parser.js';
import { validateBindingPrecondition } from '../character-world-ownership.js';
import { DEFAULT_AVATAR_PATH } from '../constants.js';
import { invalidateThumbnail } from '../media/thumbnails.js';
import { forbiddenRegExp } from '../middleware/validateFileName.js';
import { ConflictError } from '../storage/errors.js';
import { getStorageEngine } from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import { withWorldReferenceOperation, withWorldReferenceWrite } from '../storage/world-reference-coordination.js';
import { deepMerge, sanitizeFileName } from '../util.js';
import { TavernCardValidator } from '../validator/TavernCardValidator.js';
import { invalidateAllCharacterCaches, readCharacterData } from './cache.js';
import { extractCardAppFiles } from './card-app-files.js';
import {
    BULK_MERGE_CONCURRENCY,
    healCharacterWorldBinding,
    requireCharactersDirectory,
    resolveCharacterPath,
    resolveHandle,
    resolveUniqueCharacterName,
    withOptionalSyncGate,
    writeCharacterCard,
} from './common.js';
import { CharacterInvalidResourceError, CharacterNotFoundError, CharacterValidationError } from './errors.js';
import {
    importFromByaf,
    importFromCharX,
    importFromJson,
    importFromPng,
    importFromYaml,
} from './importers.js';
import { normalizeCharacterLockKey, withCharacterFileLocks } from './locks.js';
import { getCharacter } from './read.js';
import {
    applyCharacterMergeUpdate,
    charaFormatData,
    getOwnPath,
    getStoredCharaCardV2,
    isValidCharacterStem,
    parseSafeDotPath,
    resolveCharacterEditFieldPath,
    setOwnPath,
    toStoredV2Character,
    validateReplacePaths,
} from './transforms.js';

const FORMAT_IMPORTERS = Object.freeze({
    yaml: importFromYaml,
    yml: importFromYaml,
    json: importFromJson,
    png: importFromPng,
    charx: importFromCharX,
    byaf: importFromByaf,
});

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

    const sanitizedChName = sanitizeFileName(String(body.ch_name ?? ''));
    const hasExplicitFileName = body.file_name !== undefined && body.file_name !== null;
    if (hasExplicitFileName) {
        if (!isValidCharacterStem(body.file_name) || !sanitizeFileName(body.file_name)) {
            throw new CharacterValidationError('Invalid character filename.');
        }
        resolveCharacterPath(owner, `${body.file_name}.png`);
    } else if (!isValidCharacterStem(sanitizedChName)) {
        throw new CharacterValidationError('Invalid character name.');
    }
    const explicitFileName = hasExplicitFileName ? sanitizeFileName(body.file_name) : '';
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
        const decodedSegments = operation.path.startsWith('/')
            ? operation.path.slice(1).split('/').map(seg => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
            : [];
        const forbiddenSegment = decodedSegments.some(
            segment => segment === '__proto__'
                || segment === 'constructor'
                || segment === 'prototype'
                || (segment in Object.prototype),
        );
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

                const cardExists = fs.existsSync(avatarPath);
                if (!cardExists && !avatarFilePath) {
                    throw new CharacterNotFoundError(`Character card "${avatarUrl}" does not exist.`);
                }
                if (cardExists) {
                    let existingRaw;
                    try {
                        existingRaw = await readCharacterData(avatarPath);
                    } catch (error) {
                        if (error?.code === 'ENOENT' && !avatarFilePath) {
                            throw new CharacterNotFoundError(`Character card "${avatarUrl}" does not exist.`);
                        }
                        if (error?.code !== 'ENOENT') {
                            throw new CharacterInvalidResourceError(
                                `Failed to read existing character card "${avatarUrl}" before edit: ${error?.message || error}`,
                            );
                        }
                    }
                    if (existingRaw !== undefined) {
                        if (typeof existingRaw !== 'string' || existingRaw.length === 0) {
                            throw new CharacterInvalidResourceError(
                                `Existing character card "${avatarUrl}" has empty metadata; refusing to overwrite embedded fields.`,
                            );
                        }
                        let parsedExisting;
                        try {
                            parsedExisting = JSON.parse(existingRaw);
                        } catch (error) {
                            throw new CharacterInvalidResourceError(
                                `Failed to parse existing character card JSON for "${avatarUrl}" before edit: ${error?.message || error}`,
                            );
                        }
                        if (!parsedExisting || typeof parsedExisting !== 'object' || Array.isArray(parsedExisting)) {
                            throw new CharacterInvalidResourceError(
                                `Existing character card JSON for "${avatarUrl}" must be an object.`,
                            );
                        }
                        const existingChar = getStoredCharaCardV2(parsedExisting, false);
                        char = toStoredV2Character(deepMerge(existingChar, char));
                    }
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
        const rawField = String(field ?? '').trim();
        throw new CharacterValidationError(rawField ? `Invalid or unsafe field path: ${rawField}` : 'Invalid field.');
    }
    if (targetPath === 'json_data') {
        throw new CharacterValidationError('Cannot edit json_data field.');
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
                if (getOwnPath(char, targetPath) === undefined) {
                    throw new CharacterValidationError('Invalid field.');
                }
                setOwnPath(char, targetPath, value, { createMissing: false });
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

    let shouldSkip = () => false;
    if (filter && typeof filter.path === 'string') {
        if (!parseSafeDotPath(filter.path)) {
            throw new CharacterValidationError(`Invalid or unsafe filter.path: ${filter.path}`);
        }
        shouldSkip = (character) => getOwnPath(character, filter.path) === undefined;
    }

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, async () => {
            const updated = [];
            const skipped = [];
            const failed = [];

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
                        if (fs.existsSync(newFilename)) {
                            return { retry: true };
                        }
                        const tempFilename = path.join(owner.directories.characters, `.dup-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
                        let renamed = false;
                        try {
                            await fsPromises.writeFile(tempFilename, rawBuffer);
                            if (fs.existsSync(newFilename)) {
                                return { retry: true };
                            }
                            fs.renameSync(tempFilename, newFilename);
                            renamed = true;
                        } finally {
                            if (!renamed) {
                                fs.rmSync(tempFilename, { force: true });
                            }
                        }
                        const duplicateAvatar = path.parse(newFilename).base;
                        invalidateAllCharacterCaches(handle, {
                            filePaths: [newFilename],
                            avatars: [duplicateAvatar],
                        });
                        return { path: duplicateAvatar, newFilename };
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
    requireCharactersDirectory(owner);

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
    let preservedAvatarPath = null;
    if (typeof preservedName === 'string' && preservedName.length > 0) {
        if (preservedName === '.' || preservedName === '..' || /[/\\\x00]/.test(preservedName)) {
            throw new CharacterValidationError('Invalid preserved character filename.');
        }
        preservedFileName = sanitizeFileName(path.parse(preservedName).name);
        if (!preservedFileName) {
            throw new CharacterValidationError('Invalid preserved character filename.');
        }
        preservedAvatarPath = resolveCharacterPath(owner, `${preservedFileName}.png`);
    }

    const trimmedChat = typeof preservedChat === 'string' ? preservedChat.trim() : '';
    const safePreservedChat = (!trimmedChat || trimmedChat === '.' || trimmedChat === '..' || trimmedChat.includes('/') || trimmedChat.includes('\\'))
        ? undefined
        : trimmedChat;

    const finalizeImportedCharacter = async (charFilePath, charId) => {
        if (typeof owner.directories?.cardApps === 'string' && owner.directories.cardApps) {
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
        }

        if (preservedFileName && safePreservedChat) {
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
        }
    };

    return await withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(getStorageEngine(), handle, async () => {
            const imported = await withCharacterFileLocks(preservedAvatarPath ? [preservedAvatarPath] : [], async () => {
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

                const sameTargetLock = Boolean(
                    preservedAvatarPath
                    && normalizeCharacterLockKey(charFilePath) === normalizeCharacterLockKey(preservedAvatarPath),
                );
                if (sameTargetLock) {
                    await finalizeImportedCharacter(charFilePath, charId);
                }

                return { fileName, charId, charFilePath, finalized: sameTargetLock };
            });

            if (!imported.finalized) {
                await withCharacterFileLocks([imported.charFilePath], () =>
                    finalizeImportedCharacter(imported.charFilePath, imported.charId));
            }

            return { fileName: imported.fileName };
        }),
    );
}
