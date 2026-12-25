import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import _ from 'lodash';
import mime from 'mime-types';

import {
    CARD_WRITE_MODES,
    projectCharacterCardToV2,
    projectCharacterCardToV3,
    read,
    writeWithMetadata,
} from '../character-card-parser.js';
import { buildCharacterSourceView } from '../character-resource-view.js';
import { packEmbedPayload } from '../skills/embed.js';
import { createSkillRepository } from '../skills/repository.js';
import { UnreadableResourceError } from '../storage/errors.js';
import { getChatRepo } from '../storage/index.js';
import { formatBytes } from '../util.js';
import {
    getCachedCharacterResourceView,
    getOrStartResourceViewLoad,
    isAndroidPlatform,
    readCharacterData,
    rememberCharacterResourceView,
    useShallowCharactersDefault,
} from './cache.js';
import { packCardAppFiles } from './card-app-files.js';
import {
    calculateChatSize,
    getCharacterChatsFolder,
    mapWithConcurrency,
    processCharacter,
    requireCharactersDirectory,
    resolveCharacterPath,
    resolveHandle,
    syncCharacterBookFromWorldInfo,
} from './common.js';
import {
    CharacterInvalidResourceError,
    CharacterNotFoundError,
    CharacterValidationError,
} from './errors.js';
import { readAllCharacterStateSidecars } from './state.js';
import {
    getStoredCharaCardV2,
    removeBundledSkillsFromExport,
    toStoredV2Character,
    unsetPrivateFields,
} from './transforms.js';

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
    try {
        return await processCharacter(avatarUrl, owner, { shallow: false, throwOnError: true });
    } catch (error) {
        if (error?.code === 'ENOENT') {
            throw new CharacterNotFoundError('Character not found.');
        }
        throw new CharacterInvalidResourceError(error?.message || 'Character card is unreadable.');
    }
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
    const characterDirectory = getCharacterChatsFolder(avatarUrl);
    if (!characterDirectory) {
        throw new CharacterValidationError('Invalid character avatar filename.');
    }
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
        let info;
        try {
            info = await repo.getInfo(handle, characterDirectory, entry.key.name);
        } catch (error) {
            if (!(error instanceof UnreadableResourceError)) {
                throw error;
            }
            console.warn(`listCharacterChats: skipping unreadable chat ${characterDirectory}/${entry.key.name}`, error.message);
            continue;
        }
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
            is_empty: info.messageCount === 0,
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
 * Exports a character card as PNG or JSON without mutating the on-disk card,
 * synchronizing bound world info, CardApp files, and optionally character-scope skills.
 * @param {object} owner Character owner `{ handle, directories }`
 * @param {string} avatarUrl Character PNG filename
 * @param {object} options Export options
 * @param {'png'|'json'} options.format Target export format
 * @param {'v3'|'v3-compat'|'v2'} [options.cardSpec='v3'] Target card specification mode
 * @param {boolean} [options.includeSkills=false] Include installed character-scope skills
 * @returns {Promise<{ format: 'png'|'json', contentType: string, fileName: string, buffer?: Buffer, json?: string, warnings: Array<{ reason: string, name?: string, error?: string }> }>}
 */
export async function exportCharacter(owner, avatarUrl, { format, cardSpec = 'v3', includeSkills = false } = {}) {
    if (format !== 'png' && format !== 'json') {
        throw new CharacterValidationError('Unsupported export format.');
    }
    if (!CARD_WRITE_MODES.includes(cardSpec)) {
        throw new CharacterValidationError('Unsupported export card spec.');
    }
    if (format === 'json' && cardSpec === 'v3-compat') {
        throw new CharacterValidationError('v3-compat export is only supported for PNG format.');
    }

    const filePath = resolveCharacterPath(owner, avatarUrl);
    if (!fs.existsSync(filePath)) {
        throw new CharacterNotFoundError('Character not found.');
    }

    if (format === 'png') {
        const rawBuffer = await fsPromises.readFile(filePath);
        const rawData = read(rawBuffer);
        const { card, warnings } = await prepareExportCharacterCard(owner, avatarUrl, rawData, Boolean(includeSkills));
        const { buffer } = writeWithMetadata(rawBuffer, JSON.stringify(card), { parsedData: card, mode: cardSpec });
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
    const exportedCard = cardSpec === 'v2'
        ? projectCharacterCardToV2(card)
        : projectCharacterCardToV3(card);
    return {
        format: 'json',
        contentType: 'application/json; charset=utf-8',
        fileName: `${avatarUrl.replace(/\.png$/i, '')}.json`,
        json: JSON.stringify(exportedCard, null, 4),
        warnings,
    };
}
