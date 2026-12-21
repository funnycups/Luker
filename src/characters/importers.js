import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';

import _ from 'lodash';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import yaml from 'yaml';

import { ByafParser } from '../byaf.js';
import { CharXParser, persistCharXAssets } from '../charx.js';
import { refreshRecentChatIndexEntry } from '../chats/recent-index.js';
import { DEFAULT_AVATAR_PATH } from '../constants.js';
import { importRisuSprites } from '../media/sprites.js';
import { getChatRepo } from '../storage/index.js';
import {
    clientRelativePath,
    getArrayBufferSlice,
    getImportImageExtension,
    getUniqueName,
    humanizedDateTime,
    sanitizeFileName,
    sanitizeSafeCharacterReplacements,
} from '../util.js';
import { readCharacterData } from './cache.js';
import { CharacterValidationError } from './errors.js';
import {
    buildV1StoredCard,
    convertToV2,
    getStoredCharaCardV2,
    isValidCharacterStem,
    unsetPrivateFields,
} from './transforms.js';

/**
 * Supported character import format identifiers.
 * @type {readonly string[]}
 */
export const SUPPORTED_IMPORT_FORMATS = Object.freeze([
    'yaml',
    'yml',
    'json',
    'png',
    'charx',
    'byaf',
]);

/**
 * Gets the avatar image for a character imported from a file without an embedded image.
 * Keeps the current avatar if an existing character is being replaced.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string|undefined} preservedFileName Preserved file name
 * @returns {string} Path to the avatar image
 */
function getImportAvatarPath(directories, preservedFileName) {
    if (preservedFileName) {
        const avatarPath = path.join(directories.characters, `${preservedFileName}.png`);
        if (fs.existsSync(avatarPath)) {
            return avatarPath;
        }
    }

    return DEFAULT_AVATAR_PATH;
}

function assertImporterArgs(owner, inputPath, writeCard, resolveUniqueName) {
    if (typeof owner?.directories?.characters !== 'string' || !owner.directories.characters) {
        throw new CharacterValidationError('Invalid character owner: missing characters directory.');
    }
    if (typeof inputPath !== 'string' || !inputPath) {
        throw new CharacterValidationError('Import inputPath is required.');
    }
    if (typeof writeCard !== 'function') {
        throw new CharacterValidationError('writeCard callback is required.');
    }
    if (typeof resolveUniqueName !== 'function') {
        throw new CharacterValidationError('resolveUniqueName callback is required.');
    }
}

/**
 * Imports a character from a YAML file without modifying or removing `inputPath`.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} inputPath Source YAML file path
 * @param {object} options Import callbacks and overrides
 * @param {string} [options.preservedFileName] Existing target stem to overwrite
 * @param {(payload: object) => Promise<object|boolean>} options.writeCard Card persistence callback
 * @param {(baseName: string, opts?: object) => Promise<string>} options.resolveUniqueName Unique stem resolver
 * @returns {Promise<string>} Target character stem or empty string when unrecognized
 */
export async function importFromYaml(owner, inputPath, { preservedFileName, writeCard, resolveUniqueName } = {}) {
    assertImporterArgs(owner, inputPath, writeCard, resolveUniqueName);
    const fileText = fs.readFileSync(inputPath, 'utf8');
    const yamlData = yaml.parse(fileText);
    if (!yamlData || typeof yamlData !== 'object') {
        throw new CharacterValidationError('Invalid YAML character data.');
    }
    console.info('Importing from YAML');
    yamlData.name = sanitizeFileName(typeof yamlData.name === 'string' ? yamlData.name : String(yamlData.name ?? ''));
    const fileName = preservedFileName || (yamlData.name ? await resolveUniqueName(yamlData.name) : '');
    if (!isValidCharacterStem(fileName)) {
        return '';
    }
    const char = convertToV2({
        name: yamlData.name,
        description: yamlData.context ?? '',
        first_mes: yamlData.greeting ?? '',
        create_date: new Date().toISOString(),
        chat: `${yamlData.name} - ${humanizedDateTime()}`,
        personality: '',
        creatorcomment: '',
        avatar: 'none',
        mes_example: '',
        scenario: '',
        talkativeness: 0.5,
        creator: '',
        tags: '',
    });
    const avatarPath = getImportAvatarPath(owner.directories, preservedFileName);
    const result = await writeCard({
        inputFile: avatarPath,
        data: JSON.stringify(char),
        outputFile: fileName,
    });
    return result ? fileName : '';
}

/**
 * Imports a character card from a CharX archive without modifying or removing `inputPath`.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} inputPath Source CharX archive path
 * @param {object} options Import callbacks and overrides
 * @param {string} [options.preservedFileName] Existing target stem to overwrite
 * @param {(payload: object) => Promise<object|boolean>} options.writeCard Card persistence callback
 * @param {(baseName: string, opts?: object) => Promise<string>} options.resolveUniqueName Unique stem resolver
 * @returns {Promise<string>} Target character stem or empty string when unrecognized
 */
export async function importFromCharX(owner, inputPath, { preservedFileName, writeCard, resolveUniqueName } = {}) {
    assertImporterArgs(owner, inputPath, writeCard, resolveUniqueName);
    const fileBuffer = fs.readFileSync(inputPath);
    // Create a properly-sized ArrayBuffer (Node's buffer pool can cause oversized .buffer).
    const data = getArrayBufferSlice(fileBuffer);

    const parser = new CharXParser(data);
    const { card, avatar, auxiliaryAssets, extractedBuffers } = await parser.parse();

    const processedCard = getStoredCharaCardV2(card);
    unsetPrivateFields(processedCard);
    processedCard.create_date = new Date().toISOString();
    _.set(processedCard, 'data.name', sanitize(String(_.get(processedCard, 'data.name', processedCard.name) ?? '')));

    const processedCardName = sanitizeFileName(String(_.get(processedCard, 'data.name', 'Unnamed') ?? ''));
    const fileName = preservedFileName || (processedCardName ? await resolveUniqueName(processedCardName) : '');
    if (!isValidCharacterStem(fileName)) {
        return '';
    }
    // Sprite directories are keyed by sanitized display name rather than unique PNG stem.
    const characterFolder = processedCardName;

    if (auxiliaryAssets.length > 0) {
        try {
            const summary = persistCharXAssets(auxiliaryAssets, extractedBuffers, owner.directories, characterFolder);
            if (summary.sprites || summary.backgrounds || summary.misc) {
                console.log(`CharX: Imported ${summary.sprites} sprite(s), ${summary.backgrounds} background(s), ${summary.misc} misc asset(s) for ${characterFolder}`);
            }
        } catch (error) {
            console.warn(`CharX: Failed to persist auxiliary assets for ${characterFolder}`, error);
        }
    }

    const result = await writeCard({
        inputFile: avatar,
        data: JSON.stringify(processedCard),
        outputFile: fileName,
    });
    return result ? fileName : '';
}

/**
 * Imports a character card and scenario chats from a BYAF archive without modifying or removing `inputPath`.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} inputPath Source BYAF archive path
 * @param {object} options Import callbacks and overrides
 * @param {string} [options.preservedFileName] Existing target stem to overwrite
 * @param {string} [options.userName] Active user display name for scenario messages
 * @param {(payload: object) => Promise<object|boolean>} options.writeCard Card persistence callback
 * @param {(baseName: string, opts?: object) => Promise<string>} options.resolveUniqueName Unique stem resolver
 * @returns {Promise<string>} Target character stem or empty string when unrecognized
 */
export async function importFromByaf(owner, inputPath, { preservedFileName, userName, writeCard, resolveUniqueName } = {}) {
    assertImporterArgs(owner, inputPath, writeCard, resolveUniqueName);
    const data = getArrayBufferSlice(await fsPromises.readFile(inputPath));
    console.info('Importing from BYAF');

    const byafData = await new ByafParser(data).parse();
    const card = getStoredCharaCardV2(byafData.card);
    const cardName = String(_.get(card, 'data.name', card.name) || '');
    const displayName = typeof byafData.character.displayName === 'string' && byafData.character.displayName.trim()
        ? byafData.character.displayName
        : '';
    const rawName = displayName || cardName;
    const sanitizedBaseName = rawName.trim()
        ? sanitizeFileName(rawName, { replacement: sanitizeSafeCharacterReplacements })
        : '';
    const fileName = preservedFileName || (sanitizedBaseName ? await resolveUniqueName(sanitizedBaseName) : '');
    if (!isValidCharacterStem(fileName)) {
        return '';
    }

    // Do not import chats and auxiliary images when replacing an existing card.
    if (!preservedFileName) {
        const createChatAsCurrentPersona = async (scenario) => {
            const chatName = sanitize(`${scenario.title || cardName} - ${humanizedDateTime()} imported.jsonl`, { replacement: sanitizeSafeCharacterReplacements });
            const charDir = path.basename(fileName);
            const baseName = path.parse(chatName).name;
            const jsonlText = ByafParser.getChatFromScenario(scenario, userName, cardName, byafData.chatBackgrounds);
            const parsedLines = jsonlText.split('\n').filter(line => line.trim().length > 0).map(line => JSON.parse(line));
            const header = parsedLines[0];
            const messages = parsedLines.slice(1);
            await getChatRepo().save(owner.handle, charDir, baseName, header, messages, null);
            if (typeof owner.directories?.chats === 'string' && owner.directories.chats) {
                const chatFilePath = path.join(owner.directories.chats, charDir, chatName);
                await refreshRecentChatIndexEntry(
                    owner,
                    chatFilePath,
                    { avatar: `${charDir}.png` },
                );
            }
            console.log(`Created ${chatName} chat from BYAF import`);
            return chatName;
        };

        if (typeof owner.directories?.userImages === 'string' && owner.directories.userImages
            && typeof owner.directories?.root === 'string' && owner.directories.root) {
            for (const bg of byafData.chatBackgrounds) {
                const extension = getImportImageExtension(bg.paths?.[0]);
                if (!extension) {
                    console.warn(`Skipped background ${bg.paths?.[0]} from BYAF import: not a supported image type`);
                    continue;
                }
                const baseName = `${path.basename(fileName)}_bg`;
                const filePath = path.join(owner.directories.userImages, fileName);
                if (!fs.existsSync(filePath)) fs.mkdirSync(filePath, { recursive: true });
                const file = getUniqueName(baseName, (name) => fs.existsSync(path.join(filePath, `${name}${extension}`)));
                if (Buffer.isBuffer(bg.data)) {
                    const newFile = `${file}${extension}`;
                    writeFileAtomicSync(path.join(filePath, newFile), bg.data);
                    bg.name = clientRelativePath(owner.directories.root, path.join(filePath, newFile));
                    console.log(`Created ${newFile} background from BYAF import`);
                }
            }
        }

        const chats = [];
        if (Array.isArray(byafData.scenarios)) {
            for (const scenario of byafData.scenarios) {
                chats.push(await createChatAsCurrentPersona(scenario));
            }
        }

        if (chats.length > 0) {
            card.chat = path.basename(chats[0], path.extname(chats[0]));
        }

        const altImagesName = sanitize(cardName);
        for (const icon of altImagesName ? byafData.images.slice(1) : []) {
            const altImagesFolder = path.join(owner.directories.characters, altImagesName);
            if (!fs.existsSync(altImagesFolder)) fs.mkdirSync(altImagesFolder, { recursive: true });
            const extension = getImportImageExtension(icon.filename);
            if (!extension) {
                console.warn(`Skipped alternate icon ${icon.filename} from BYAF import: not a supported image type`);
                continue;
            }
            const file = getUniqueName(`${sanitize(icon.label, { replacement: sanitizeSafeCharacterReplacements }) || 'alt'}`, (name) => fs.existsSync(path.join(altImagesFolder, `${name}${extension}`)));
            if (Buffer.isBuffer(icon.image)) {
                writeFileAtomicSync(path.join(altImagesFolder, `${file}${extension}`), icon.image);
                console.log(`Created ${file}${extension} alternate icon from BYAF import`);
            }
        }
    }

    const result = await writeCard({
        inputFile: byafData.images[0].image,
        data: JSON.stringify(card),
        outputFile: fileName,
    });

    return result ? fileName : '';
}

/**
 * Imports a character from a JSON file (V2/V3, V1, or Gradio) without modifying or removing `inputPath`.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} inputPath Source JSON file path
 * @param {object} options Import callbacks and overrides
 * @param {string} [options.preservedFileName] Existing target stem to overwrite
 * @param {(payload: object) => Promise<object|boolean>} options.writeCard Card persistence callback
 * @param {(baseName: string, opts?: object) => Promise<string>} options.resolveUniqueName Unique stem resolver
 * @returns {Promise<string>} Target character stem or empty string when unrecognized
 */
export async function importFromJson(owner, inputPath, { preservedFileName, writeCard, resolveUniqueName } = {}) {
    assertImporterArgs(owner, inputPath, writeCard, resolveUniqueName);
    const data = fs.readFileSync(inputPath, 'utf8');
    let jsonData = JSON.parse(data);
    const avatarPath = getImportAvatarPath(owner.directories, preservedFileName);

    if (jsonData.spec !== undefined) {
        console.info(`Importing from ${jsonData.spec} json`);
        const baseName = sanitizeFileName(String(jsonData.data?.name || jsonData.name || ''));
        const pngName = preservedFileName || (baseName ? await resolveUniqueName(baseName) : '');
        if (!isValidCharacterStem(pngName)) {
            return '';
        }
        importRisuSprites(owner.directories, jsonData);
        unsetPrivateFields(jsonData);
        jsonData = getStoredCharaCardV2(jsonData);
        jsonData.create_date = new Date().toISOString();
        const result = await writeCard({
            inputFile: avatarPath,
            data: JSON.stringify(jsonData),
            outputFile: pngName,
        });
        return result ? pngName : '';
    }

    if (jsonData.name !== undefined) {
        console.info('Importing from v1 json');
        jsonData.name = sanitizeFileName(String(jsonData.name ?? ''));
        const pngName = preservedFileName || (jsonData.name ? await resolveUniqueName(jsonData.name) : '');
        if (!isValidCharacterStem(pngName)) {
            return '';
        }
        const char = buildV1StoredCard({
            name: jsonData.name,
            description: jsonData.description,
            creatorcomment: jsonData.creatorcomment,
            creator_notes: jsonData.creator_notes,
            personality: jsonData.personality,
            first_mes: jsonData.first_mes,
            mes_example: jsonData.mes_example,
            scenario: jsonData.scenario,
            talkativeness: jsonData.talkativeness,
            creator: jsonData.creator,
            tags: jsonData.tags,
        });
        const result = await writeCard({
            inputFile: avatarPath,
            data: JSON.stringify(char),
            outputFile: pngName,
        });
        return result ? pngName : '';
    }

    if (jsonData.char_name !== undefined) {
        console.info('Importing from gradio json');
        jsonData.char_name = sanitizeFileName(String(jsonData.char_name ?? ''));
        const pngName = preservedFileName || (jsonData.char_name ? await resolveUniqueName(jsonData.char_name) : '');
        if (!isValidCharacterStem(pngName)) {
            return '';
        }
        const char = buildV1StoredCard({
            name: jsonData.char_name,
            description: jsonData.char_persona,
            creatorcomment: jsonData.creatorcomment,
            creator_notes: jsonData.creator_notes,
            personality: '',
            first_mes: jsonData.char_greeting,
            mes_example: jsonData.example_dialogue,
            scenario: jsonData.world_scenario,
            talkativeness: jsonData.talkativeness,
            creator: jsonData.creator,
            tags: jsonData.tags,
        });
        const result = await writeCard({
            inputFile: avatarPath,
            data: JSON.stringify(char),
            outputFile: pngName,
        });
        return result ? pngName : '';
    }

    return '';
}

/**
 * Imports a character from an embedded PNG file without modifying or removing `inputPath`.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} inputPath Source PNG file path
 * @param {object} options Import callbacks and overrides
 * @param {string} [options.preservedFileName] Existing target stem to overwrite
 * @param {(payload: object) => Promise<object|boolean>} options.writeCard Card persistence callback
 * @param {(baseName: string, opts?: object) => Promise<string>} options.resolveUniqueName Unique stem resolver
 * @returns {Promise<string>} Target character stem or empty string when unrecognized
 */
export async function importFromPng(owner, inputPath, { preservedFileName, writeCard, resolveUniqueName } = {}) {
    assertImporterArgs(owner, inputPath, writeCard, resolveUniqueName);
    const imgData = await readCharacterData(inputPath);
    if (imgData === undefined) {
        throw new Error('Failed to read character data');
    }

    let jsonData = JSON.parse(imgData);

    if (typeof jsonData.data?.name === 'string') {
        jsonData.data.name = sanitize(jsonData.data.name);
    }
    jsonData.name = sanitize(String(jsonData.data?.name || jsonData.name || ''));
    const pngName = preservedFileName || await resolveUniqueName(jsonData.name);
    if (!isValidCharacterStem(pngName)) {
        return '';
    }

    if (jsonData.spec !== undefined) {
        console.info(`Found a ${jsonData.spec} character file.`);
        importRisuSprites(owner.directories, jsonData);
        unsetPrivateFields(jsonData);
        jsonData = getStoredCharaCardV2(jsonData);
        jsonData.create_date = new Date().toISOString();
        const result = await writeCard({
            inputFile: inputPath,
            data: JSON.stringify(jsonData),
            outputFile: pngName,
        });
        return result ? pngName : '';
    }

    if (jsonData.name !== undefined) {
        console.info('Found a v1 character file.');
        const char = buildV1StoredCard({
            name: jsonData.name,
            description: jsonData.description,
            creatorcomment: jsonData.creatorcomment,
            creator_notes: jsonData.creator_notes,
            personality: jsonData.personality,
            first_mes: jsonData.first_mes,
            mes_example: jsonData.mes_example,
            scenario: jsonData.scenario,
            talkativeness: jsonData.talkativeness,
            creator: jsonData.creator,
            tags: jsonData.tags,
        });
        const result = await writeCard({
            inputFile: inputPath,
            data: JSON.stringify(char),
            outputFile: pngName,
        });
        return result ? pngName : '';
    }

    return '';
}
