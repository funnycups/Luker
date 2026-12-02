// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared pure character card V2 normalization and runtime projection helpers.
 *
 * Used identically by the server (`src/characters/transforms.js`,
 * `src/characters/service.js`) and the browser resource reader
 * (`public/scripts/character/resource-read.js`) so local client projection
 * matches `POST /api/characters/get` without transferring duplicate text.
 */

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Object.prototype.toString.call(value) !== '[object Object]') {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto === null) {
        return true;
    }
    let rootProto = proto;
    while (Object.getPrototypeOf(rootProto) !== null) {
        rootProto = Object.getPrototypeOf(rootProto);
    }
    return proto === rootProto;
}

function getPath(target, dotPath) {
    if (!target || typeof target !== 'object') {
        return undefined;
    }
    const parts = dotPath.split('.');
    let current = target;
    for (const part of parts) {
        if (current == null || typeof current !== 'object') {
            return undefined;
        }
        current = current[part];
    }
    return current;
}

function setPath(target, dotPath, value) {
    const parts = dotPath.split('.');
    let current = target;
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (!current[part] || typeof current[part] !== 'object' || Array.isArray(current[part])) {
            current[part] = {};
        }
        current = current[part];
    }
    current[parts[parts.length - 1]] = value;
}

function cloneJsonValue(value) {
    if (Array.isArray(value)) {
        return value.map(cloneJsonValue);
    }
    if (isPlainObject(value)) {
        const copy = {};
        for (const key of Object.keys(value)) {
            const clonedChild = cloneJsonValue(value[key]);
            if (key === '__proto__') {
                Object.defineProperty(copy, key, {
                    value: clonedChild,
                    enumerable: true,
                    writable: true,
                    configurable: true,
                });
            } else {
                copy[key] = clonedChild;
            }
        }
        return copy;
    }
    return value;
}

function normalizeTalkativeness(value) {
    if (value === undefined || value === null || value === '') {
        return 0.5;
    }
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : 0.5;
}

function normalizeFav(value) {
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'true') return true;
        if (normalized === 'false' || normalized === '') return false;
    }
    return Boolean(value);
}

function normalizeTags(value) {
    if (Array.isArray(value)) {
        return value.map(tag => String(tag ?? '').trim()).filter(Boolean);
    }
    if (typeof value === 'string') {
        return value.split(',').map(tag => tag.trim()).filter(Boolean);
    }
    return [];
}

function normalizeDepth(value) {
    if (value === undefined || value === null || value === '') {
        return 4;
    }
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : 4;
}

/**
 * Legacy root-field to canonical V2 storage mappings.
 */
export const legacyCharacterStorageFieldSpecs = Object.freeze({
    name: { path: 'data.name', normalize: value => String(value ?? '') },
    description: { path: 'data.description', normalize: value => String(value ?? '') },
    personality: { path: 'data.personality', normalize: value => String(value ?? '') },
    scenario: { path: 'data.scenario', normalize: value => String(value ?? '') },
    first_mes: { path: 'data.first_mes', normalize: value => String(value ?? '') },
    mes_example: { path: 'data.mes_example', normalize: value => String(value ?? '') },
    creatorcomment: { path: 'data.creator_notes', normalize: value => String(value ?? '') },
    creator_notes: { path: 'data.creator_notes', normalize: value => String(value ?? '') },
    system_prompt: { path: 'data.system_prompt', normalize: value => String(value ?? '') },
    post_history_instructions: { path: 'data.post_history_instructions', normalize: value => String(value ?? '') },
    tags: { path: 'data.tags', normalize: normalizeTags },
    creator: { path: 'data.creator', normalize: value => String(value ?? '') },
    character_version: { path: 'data.character_version', normalize: value => String(value ?? '') },
    alternate_greetings: {
        path: 'data.alternate_greetings',
        normalize: value => Array.isArray(value)
            ? value.map(item => String(item ?? ''))
            : (typeof value === 'string' ? [value] : []),
    },
    talkativeness: { path: 'data.extensions.talkativeness', normalize: normalizeTalkativeness },
    fav: { path: 'data.extensions.fav', normalize: normalizeFav },
    world: { path: 'data.extensions.world', normalize: value => String(value ?? '') },
    depth_prompt_prompt: { path: 'data.extensions.depth_prompt.prompt', normalize: value => String(value ?? '') },
    depth_prompt_depth: { path: 'data.extensions.depth_prompt.depth', normalize: normalizeDepth },
    depth_prompt_role: { path: 'data.extensions.depth_prompt.role', normalize: value => String(value ?? 'system') || 'system' },
});

const legacyCharacterStorageRootFields = Object.freeze([
    ...Object.keys(legacyCharacterStorageFieldSpecs),
    'extensions',
]);

/**
 * Calculates the total string length of the values in a character `data` object.
 * @param {object | undefined} data Character data object
 * @returns {number} Total string length
 */
export function calculateDataSize(data) {
    return data && typeof data === 'object'
        ? Object.values(data).reduce((acc, val) => acc + String(val).length, 0)
        : 0;
}

/**
 * Normalizes a character object to canonical stored Spec V2 shape by hoisting missing
 * legacy root fields into `data.*` and stripping legacy root duplicates.
 * @param {object} character Character object
 * @returns {object} Stored Spec V2 character
 */
export function toStoredV2Character(character) {
    if (!character || typeof character !== 'object' || Array.isArray(character)) {
        return character;
    }

    delete character.json_data;

    if (!isPlainObject(character.data)) {
        character.data = {};
    }

    if (!isPlainObject(character.data.extensions)) {
        character.data.extensions = {};
    }

    if (isPlainObject(character.data.character_book)) {
        if (!Array.isArray(character.data.character_book.entries)) {
            character.data.character_book.entries = [];
        }
        if (!isPlainObject(character.data.character_book.extensions)) {
            character.data.character_book.extensions = {};
        }
    }

    for (const [field, spec] of Object.entries(legacyCharacterStorageFieldSpecs)) {
        if (!Object.prototype.hasOwnProperty.call(character, field)) {
            continue;
        }

        // `data.<field>` is the canonical V2 slot; the legacy root field is a
        // backwards-compat shim. When both are present, the canonical value wins.
        const canonicalValue = getPath(character, spec.path);
        const sourceValue = canonicalValue === undefined ? character[field] : canonicalValue;
        setPath(character, spec.path, spec.normalize(sourceValue));
    }

    if (isPlainObject(character.extensions)) {
        // Canonical `data.extensions` keys win wholesale; keys present only in legacy root are kept.
        character.data.extensions = { ...character.extensions, ...character.data.extensions };
    }

    for (const field of legacyCharacterStorageRootFields) {
        delete character[field];
    }

    return character;
}

/**
 * Projects canonical Spec V2 fields onto legacy root properties for runtime consumers.
 * @param {object} char Character object in Spec V2 format
 * @returns {object} Runtime character object
 */
export function projectRuntimeCharacterFields(char) {
    if (char.data === undefined) {
        console.warn(`Char ${char.name} has Spec v2 data missing`);
        return char;
    }

    delete char.json_data;

    const fieldMappings = {
        name: 'name',
        description: 'description',
        personality: 'personality',
        scenario: 'scenario',
        first_mes: 'first_mes',
        mes_example: 'mes_example',
        talkativeness: 'extensions.talkativeness',
        fav: 'extensions.fav',
        tags: 'tags',
    };

    for (const [charField, v2Path] of Object.entries(fieldMappings)) {
        const v2Value = getPath(char.data, v2Path);
        if (v2Value !== undefined) {
            char[charField] = v2Value;
            continue;
        }

        switch (v2Path) {
            case 'extensions.talkativeness':
                char[charField] = 0.5;
                break;
            case 'extensions.fav':
                char[charField] = false;
                break;
            case 'tags':
                char[charField] = [];
                break;
            default:
                char[charField] = '';
                break;
        }
    }

    // Do NOT mint a placeholder `<name> - <NOW>` here. Returning '' lets the
    // client take the explicit "no active chat" branch instead of creating a phantom chat.
    if (char.chat == null) {
        char.chat = '';
    }

    return char;
}

/**
 * Converts a V1 (or unspec'd) character object into canonical stored Spec V2 format
 * without mutating the caller's object or depending on non-deterministic timestamps.
 * @param {object} char Character object
 * @returns {object} Stored Spec V2 character object
 */
export function convertToV2(char) {
    const source = isPlainObject(char) ? cloneJsonValue(char) : {};
    delete source.json_data;

    const existingData = isPlainObject(source.data) ? source.data : {};
    const existingExt = isPlainObject(existingData.extensions) ? existingData.extensions : {};

    const pick = (v2Path, fallback) => {
        const v2Val = getPath(source, v2Path);
        return v2Val !== undefined ? v2Val : fallback;
    };

    const name = pick('data.name', source.name);
    const description = pick('data.description', source.description);
    const personality = pick('data.personality', source.personality);
    const scenario = pick('data.scenario', source.scenario);
    const firstMes = pick('data.first_mes', source.first_mes);
    const mesExample = pick('data.mes_example', source.mes_example);
    const creatorNotes = pick('data.creator_notes', source.creatorcomment);
    const talkativeness = pick('data.extensions.talkativeness', source.talkativeness);
    const fav = pick('data.extensions.fav', source.fav);
    const creator = pick('data.creator', source.creator);
    const tags = pick('data.tags', source.tags);
    const world = pick('data.extensions.world', source.world);
    const depthPromptPrompt = pick('data.extensions.depth_prompt.prompt', source.depth_prompt_prompt);
    const depthPromptDepth = pick('data.extensions.depth_prompt.depth', source.depth_prompt_depth);
    const depthPromptRole = pick('data.extensions.depth_prompt.role', source.depth_prompt_role);
    const alternateGreetings = existingData.alternate_greetings;

    source.avatar = 'none';
    source.chat = source.chat ?? '';
    source.spec = 'chara_card_v2';
    source.spec_version = '2.0';

    setPath(source, 'data.name', name ?? '');
    setPath(source, 'data.description', description || '');
    setPath(source, 'data.personality', personality || '');
    setPath(source, 'data.scenario', scenario || '');
    setPath(source, 'data.first_mes', firstMes || '');
    setPath(source, 'data.mes_example', mesExample || '');
    setPath(source, 'data.creator_notes', creatorNotes || '');
    setPath(source, 'data.system_prompt', existingData.system_prompt || '');
    setPath(source, 'data.post_history_instructions', existingData.post_history_instructions || '');
    setPath(source, 'data.tags', normalizeTags(tags));
    setPath(source, 'data.creator', creator || '');
    setPath(source, 'data.character_version', existingData.character_version || '');
    setPath(
        source,
        'data.alternate_greetings',
        Array.isArray(alternateGreetings)
            ? alternateGreetings
            : (typeof alternateGreetings === 'string' ? [alternateGreetings] : []),
    );

    setPath(source, 'data.extensions.talkativeness', normalizeTalkativeness(talkativeness));
    setPath(source, 'data.extensions.fav', normalizeFav(fav));
    setPath(source, 'data.extensions.world', world || '');
    setPath(source, 'data.extensions.depth_prompt.prompt', depthPromptPrompt ?? '');
    setPath(source, 'data.extensions.depth_prompt.depth', normalizeDepth(depthPromptDepth));
    setPath(source, 'data.extensions.depth_prompt.role', depthPromptRole ?? 'system');

    // Preserve any extra keys already on `data.extensions`.
    if (isPlainObject(existingExt)) {
        for (const key of Object.keys(existingExt)) {
            if (!Object.prototype.hasOwnProperty.call(source.data.extensions, key)) {
                source.data.extensions[key] = existingExt[key];
            }
        }
    }

    const result = toStoredV2Character(source);
    result.chat = char?.chat ?? '';
    result.create_date = char?.create_date;
    return result;
}

/**
 * Converts a character object to stored Spec V2 format.
 * @param {object} jsonObject Character object
 * @param {boolean} [hoistDate=true] Set `create_date` to current ISO timestamp if missing
 * @returns {object} Character object in stored Spec V2 format
 */
export function getStoredCharaCardV2(jsonObject, hoistDate = true) {
    if (jsonObject.spec === undefined) {
        jsonObject = convertToV2(jsonObject);
        if (hoistDate && !jsonObject.create_date) {
            jsonObject.create_date = new Date().toISOString();
        }
    } else {
        jsonObject = toStoredV2Character(jsonObject);
        if (hoistDate && !jsonObject.create_date) {
            jsonObject.create_date = new Date().toISOString();
        }
    }
    return jsonObject;
}

/**
 * Converts a character object to runtime Spec V2 format with legacy root-field projections.
 * @param {object} jsonObject Character object
 * @param {boolean} [hoistDate=true] Set `create_date` to current ISO timestamp if missing
 * @returns {object} Character object in runtime Spec V2 format
 */
export function getCharaCardV2(jsonObject, hoistDate = true) {
    return projectRuntimeCharacterFields(getStoredCharaCardV2(jsonObject, hoistDate));
}

/**
 * Builds the complete runtime character object from a parsed raw card JSON,
 * the lossless raw JSON text, its avatar filename, and server runtime metadata.
 *
 * Does not mutate `parsed`.
 *
 * @param {{
 *   parsed: object,
 *   raw: string,
 *   avatar: string,
 *   meta: { date_added: number, date_last_chat: number, chat_size: number },
 * }} input
 * @returns {object}
 */
export function assembleRuntimeCharacter({ parsed, raw, avatar, meta }) {
    const cloned = cloneJsonValue(parsed);
    const character = getCharaCardV2(cloned, false);
    character.avatar = avatar;
    character.json_data = raw;
    character.date_added = meta.date_added;
    character.create_date = character.create_date || new Date(Math.round(meta.date_added)).toISOString();
    character.chat_size = meta.chat_size;
    character.date_last_chat = meta.date_last_chat;
    character.data_size = calculateDataSize(character.data);
    return character;
}
