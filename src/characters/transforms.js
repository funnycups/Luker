import _ from 'lodash';

import {
    assembleRuntimeCharacter,
    calculateDataSize,
    convertToV2,
    getCharaCardV2,
    getStoredCharaCardV2,
    legacyCharacterStorageFieldSpecs,
    projectRuntimeCharacterFields,
    toStoredV2Character,
} from '../../public/scripts/character/runtime-projection.js';
import { deepMerge, humanizedDateTime, tryParse } from '../util.js';
import { CharacterValidationError } from './errors.js';

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeContainer(value) {
    return Array.isArray(value) || _.isPlainObject(value);
}

/**
 * Checks whether a dot-path segment is forbidden for prototype-chain safety.
 * Rejects empty segments, explicit prototype keys, and properties inherited
 * from `Object.prototype`.
 * @param {string} segment Path segment
 * @returns {boolean}
 */
export function isForbiddenPathSegment(segment) {
    return typeof segment !== 'string'
        || segment.length === 0
        || FORBIDDEN_PATH_SEGMENTS.has(segment)
        || (segment in Object.prototype);
}

/**
 * Splits a dot-path into validated segments, returning `null` if empty or if
 * any segment is empty or references a forbidden prototype-chain key.
 * @param {string} dotPath Dot-separated path
 * @returns {string[] | null}
 */
export function parseSafeDotPath(dotPath) {
    if (typeof dotPath !== 'string' || dotPath.length === 0) {
        return null;
    }
    const segments = dotPath.split('.');
    for (const seg of segments) {
        if (isForbiddenPathSegment(seg)) {
            return null;
        }
    }
    return segments;
}

/**
 * Reads a value at a dot-path strictly through own properties of plain objects
 * and arrays. Never traverses prototype chains or functions.
 * @param {unknown} target Root object
 * @param {string} dotPath Dot-separated path
 * @returns {*}
 */
export function getOwnPath(target, dotPath) {
    const segments = parseSafeDotPath(dotPath);
    if (!segments) {
        return undefined;
    }
    let current = target;
    for (const seg of segments) {
        if (!isSafeContainer(current) || !Object.hasOwn(current, seg)) {
            return undefined;
        }
        current = current[seg];
    }
    return current;
}

/**
 * Sets a value at a dot-path strictly through own properties of plain objects
 * and arrays. Throws `CharacterValidationError` on forbidden segments,
 * inherited prototype properties, or non-container intermediates.
 * @param {object} target Root object (mutated in place)
 * @param {string} dotPath Dot-separated path
 * @param {*} value Value to write
 * @param {object} [options]
 * @param {boolean} [options.createMissing=true] Create missing intermediate plain objects
 */
export function setOwnPath(target, dotPath, value, { createMissing = true } = {}) {
    const segments = parseSafeDotPath(dotPath);
    if (!segments) {
        throw new CharacterValidationError(`Invalid or unsafe path: ${dotPath}`);
    }
    if (!isSafeContainer(target)) {
        throw new CharacterValidationError(`Target is not a writable container for path: ${dotPath}`);
    }

    let current = target;
    for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i];
        if (!Object.hasOwn(current, seg)) {
            if (seg in current) {
                throw new CharacterValidationError(`Path traverses inherited property "${seg}": ${dotPath}`);
            }
            if (!createMissing) {
                throw new CharacterValidationError(`Missing parent segment "${seg}" for path: ${dotPath}`);
            }
            if (Array.isArray(current)) {
                throw new CharacterValidationError(`Cannot auto-create object segment "${seg}" on array for path: ${dotPath}`);
            }
            current[seg] = {};
        } else if (!isSafeContainer(current[seg])) {
            throw new CharacterValidationError(`Intermediate segment "${seg}" is not a writable container for path: ${dotPath}`);
        }
        current = current[seg];
    }

    const leaf = segments[segments.length - 1];
    if (!Object.hasOwn(current, leaf) && (leaf in current)) {
        throw new CharacterValidationError(`Path targets inherited property "${leaf}": ${dotPath}`);
    }
    if (Array.isArray(current) && !/^(0|[1-9]\d*)$/.test(leaf)) {
        throw new CharacterValidationError(`Invalid array index "${leaf}" for path: ${dotPath}`);
    }
    current[leaf] = value;
}

/**
 * Deletes an own property at a validated dot-path without traversing prototype
 * chains. Throws `CharacterValidationError` on forbidden segments.
 * @param {unknown} target Root object (mutated in place)
 * @param {string} dotPath Dot-separated path
 * @returns {boolean} True when an own property was deleted
 */
export function unsetOwnPath(target, dotPath) {
    const segments = parseSafeDotPath(dotPath);
    if (!segments) {
        throw new CharacterValidationError(`Invalid or unsafe path: ${dotPath}`);
    }
    let current = target;
    for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i];
        if (!isSafeContainer(current) || !Object.hasOwn(current, seg)) {
            return false;
        }
        current = current[seg];
    }
    if (!isSafeContainer(current)) {
        return false;
    }
    const leaf = segments[segments.length - 1];
    if (!Object.hasOwn(current, leaf)) {
        return false;
    }
    delete current[leaf];
    return true;
}

export {
    assembleRuntimeCharacter,
    calculateDataSize,
    convertToV2,
    getCharaCardV2,
    getStoredCharaCardV2,
    projectRuntimeCharacterFields,
    toStoredV2Character,
};

/**
 * Sentinel value that signals a field should be completely removed (unset)
 * from the character card rather than being set to any value. Use this in
 * the merge payload wherever a key should be deleted.
 *
 * Both the server and the frontend share this constant so that callers can
 * explicitly opt into deletion without overloading `null`.
 * @type {string}
 */
export const UNSET_SENTINEL = '__@@UNSET@@__';

/**
 * Only get fields that are used to display the character list.
 * @param {object} character Character object
 * @returns {{shallow: true, [key: string]: any}} Shallow character
 */
export function toShallow(character) {
    const dedicatedPersonas = _.get(character, 'data.extensions.luker.dedicated_personas', []);
    const normalizedDedicatedPersonas = Array.isArray(dedicatedPersonas)
        ? dedicatedPersonas
            .filter(entry => entry && typeof entry === 'object')
            .map(entry => ({
                avatar: String(entry.avatar ?? '').trim(),
                name: String(entry.name ?? '').trim(),
                description: String(entry.description ?? ''),
                position: Number.isFinite(Number(entry.position)) ? Number(entry.position) : undefined,
                depth: Number.isFinite(Number(entry.depth)) ? Number(entry.depth) : undefined,
                role: Number.isFinite(Number(entry.role)) ? Number(entry.role) : undefined,
                lorebook: String(entry.lorebook ?? ''),
                title: String(entry.title ?? ''),
            }))
            .filter(entry => entry.avatar && entry.name)
        : [];

    return {
        shallow: true,
        name: _.get(character, 'data.name', character.name),
        avatar: character.avatar,
        chat: character.chat,
        fav: _.get(character, 'data.extensions.fav', character.fav),
        date_added: character.date_added,
        create_date: character.create_date,
        date_last_chat: character.date_last_chat,
        chat_size: character.chat_size,
        data_size: character.data_size,
        tags: _.get(character, 'data.tags', character.tags),
        data: {
            name: _.get(character, 'data.name', ''),
            character_version: _.get(character, 'data.character_version', ''),
            creator: _.get(character, 'data.creator', ''),
            creator_notes: _.get(character, 'data.creator_notes', ''),
            tags: _.get(character, 'data.tags', []),
            extensions: {
                fav: _.get(character, 'data.extensions.fav', false),
                luker: {
                    dedicated_personas: normalizedDedicatedPersonas,
                },
                world: _.get(character, 'data.extensions.world', ''),
            },
        },
    };
}

/**
 * Resolves a character attribute edit field name to its canonical V2 path.
 * @param {string} field Requested field name or dot-path
 * @returns {string} Canonical dot-path
 */
export function resolveCharacterEditFieldPath(field) {
    const normalizedField = String(field ?? '').trim();
    if (!normalizedField) {
        return '';
    }

    if (Object.hasOwn(legacyCharacterStorageFieldSpecs, normalizedField)) {
        return legacyCharacterStorageFieldSpecs[normalizedField].path;
    }

    const resolved = normalizedField === 'extensions'
        ? 'data.extensions'
        : normalizedField;

    if (!parseSafeDotPath(resolved)) {
        return '';
    }

    return resolved;
}

/**
 * Removes fields that are not meant to be shared.
 * @param {object} char Character object (mutated in place)
 */
export function unsetPrivateFields(char) {
    _.unset(char, 'fav');
    _.set(char, 'data.extensions.fav', false);
    _.unset(char, 'chat');
}

/**
 * Format character data to Spec V2 format.
 * @param {object} data Character data
 * @returns {object} Stored Spec V2 character
 */
export function charaFormatData(data) {
    // This is supposed to save all the foreign keys that ST doesn't care about
    const char = tryParse(data.json_data) || {};

    // Prevent erroneous 'json_data' recursive saving
    _.unset(char, 'json_data');

    // Checks if data.alternate_greetings is an array, a string, or neither, and acts accordingly. (expected to be an array of strings)
    const getAlternateGreetings = formData => {
        if (Array.isArray(formData.alternate_greetings)) return formData.alternate_greetings;
        if (typeof formData.alternate_greetings === 'string') return [formData.alternate_greetings];
        return [];
    };

    _.set(char, 'avatar', 'none');
    _.set(char, 'chat', data.ch_name + ' - ' + humanizedDateTime());

    // Spec V2 fields
    _.set(char, 'spec', 'chara_card_v2');
    _.set(char, 'spec_version', '2.0');
    _.set(char, 'data.name', data.ch_name);
    _.set(char, 'data.description', data.description || '');
    _.set(char, 'data.personality', data.personality || '');
    _.set(char, 'data.scenario', data.scenario || '');
    _.set(char, 'data.first_mes', data.first_mes || '');
    _.set(char, 'data.mes_example', data.mes_example || '');

    // New V2 fields
    _.set(char, 'data.creator_notes', data.creator_notes || '');
    _.set(char, 'data.system_prompt', data.system_prompt || '');
    _.set(char, 'data.post_history_instructions', data.post_history_instructions || '');
    _.set(char, 'data.tags', typeof data.tags == 'string' ? (data.tags.split(',').map(x => x.trim()).filter(x => x)) : data.tags || []);
    _.set(char, 'data.creator', data.creator || '');
    _.set(char, 'data.character_version', data.character_version || '');
    _.set(char, 'data.alternate_greetings', getAlternateGreetings(data));

    // Merge the extensions snapshot first so the dedicated form fields below
    // can override any stale values that round-tripped through the JSON.
    if (data.extensions) {
        try {
            const extensions = JSON.parse(data.extensions);
            _.set(char, 'data.extensions', deepMerge(char.data.extensions, extensions));
        } catch {
            console.warn(`Failed to parse extensions JSON: ${data.extensions}`);
        }
    }

    // ST extension fields to V2 object
    _.set(char, 'data.extensions.talkativeness', data.talkativeness || 0.5);
    _.set(char, 'data.extensions.fav', data.fav == 'true');
    _.set(char, 'data.extensions.world', data.world || '');

    // Spec extension: depth prompt
    const depth_default = 4;
    const role_default = 'system';
    const depth_value = !isNaN(Number(data.depth_prompt_depth)) ? Number(data.depth_prompt_depth) : depth_default;
    const role_value = data.depth_prompt_role ?? role_default;
    _.set(char, 'data.extensions.depth_prompt.prompt', data.depth_prompt_prompt ?? '');
    _.set(char, 'data.extensions.depth_prompt.depth', depth_value);
    _.set(char, 'data.extensions.depth_prompt.role', role_value);

    // `data.character_book` is the V2/V3 spec slot for an embedded world book.
    // Leave whatever value already sits on `data.character_book` intact here;
    // syncing from the bound world belongs exclusively to export handlers.

    return toStoredV2Character(char);
}

/**
 * Normalizes a serialized character card JSON string into canonical stored Spec V2 JSON
 * and returns the parsed object alongside the serialized payload so callers avoid reparsing.
 * Non-string or non-object JSON payloads are returned untouched.
 * @param {string} data Serialized character card JSON
 * @returns {{ payload: string, parsed: any }}
 */
export function normalizeCharacterCardForStorageWithParsed(data) {
    if (typeof data !== 'string' || data.length === 0) {
        return { payload: data, parsed: undefined };
    }

    const parsed = tryParse(data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { payload: data, parsed };
    }

    const character = parsed.spec === undefined
        ? convertToV2(parsed)
        : parsed;
    const stored = toStoredV2Character(character);

    return {
        payload: JSON.stringify(stored),
        parsed: stored,
    };
}

/**
 * Normalizes a serialized character card JSON string into canonical stored Spec V2 JSON.
 * Non-string or non-object JSON payloads are returned untouched.
 * @param {string} data Serialized character card JSON
 * @returns {string} Normalized JSON string (or original input if not a JSON object)
 */
export function normalizeCharacterCardForStorage(data) {
    return normalizeCharacterCardForStorageWithParsed(data).payload;
}

/**
 * Builds a stored Spec V2 character card from V1 or Gradio card fields.
 * @param {object} [fields] V1 or Gradio character fields
 * @param {string} [fields.name] Character display name
 * @param {string} [fields.description] Character description
 * @param {string} [fields.creatorcomment] Legacy creator comment field
 * @param {string} [fields.creator_notes] Creator notes field
 * @param {string} [fields.personality] Character personality
 * @param {string} [fields.first_mes] Initial greeting
 * @param {string} [fields.mes_example] Example dialogue
 * @param {string} [fields.scenario] Scenario description
 * @param {number|string} [fields.talkativeness] Talkativeness factor
 * @param {string} [fields.creator] Character creator
 * @param {string|string[]} [fields.tags] Character tags
 * @returns {object} Stored Spec V2 character card
 */
export function buildV1StoredCard({
    name,
    description,
    creatorcomment,
    creator_notes,
    personality,
    first_mes,
    mes_example,
    scenario,
    talkativeness,
    creator,
    tags,
} = {}) {
    const safeName = name ?? '';
    const cleanedCreatorNotes = typeof creator_notes === 'string'
        ? creator_notes.replace('Creator\'s notes go here.', '')
        : creator_notes;

    return convertToV2({
        name: safeName,
        description: description ?? '',
        creatorcomment: creatorcomment ?? cleanedCreatorNotes ?? '',
        personality: personality ?? '',
        first_mes: first_mes ?? '',
        avatar: 'none',
        chat: `${safeName} - ${humanizedDateTime()}`,
        mes_example: mes_example ?? '',
        scenario: scenario ?? '',
        create_date: new Date().toISOString(),
        talkativeness: talkativeness ?? 0.5,
        creator: creator ?? '',
        tags: tags ?? '',
    });
}

/**
 * Recursively walks `source` and removes any key from `target` whose
 * corresponding value in `source` equals the {@link UNSET_SENTINEL}.
 * Called after {@link deepMerge} so that the sentinel gets replaced by
 * an actual key deletion.
 * @param {object} target The merged character object to clean up
 * @param {object} source The original update payload (pre-merge clone)
 */
export function processUnsetSentinels(target, source) {
    if (!source || typeof source !== 'object' || !target || typeof target !== 'object') {
        return;
    }
    if (Array.isArray(source) && Array.isArray(target)) {
        for (let i = 0; i < source.length && i < target.length; i++) {
            if (source[i] && typeof source[i] === 'object' && target[i] && typeof target[i] === 'object') {
                processUnsetSentinels(target[i], source[i]);
            }
        }
        return;
    }
    for (const key of Object.keys(source)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            continue;
        }
        if (!Object.hasOwn(target, key)) {
            continue;
        }
        if (source[key] === UNSET_SENTINEL) {
            delete target[key];
        } else if (source[key] && typeof source[key] === 'object' && target[key] && typeof target[key] === 'object') {
            processUnsetSentinels(target[key], source[key]);
        }
    }
}

/**
 * Validate a `replacePaths` array supplied to character attribute merging.
 *
 * Every entry must be a string that starts with `data.extensions.` and has
 * at least one non-empty segment after that prefix.
 *
 * Non-array input is treated as "no replace paths" (ok with empty list).
 *
 * @param {unknown} replacePaths
 * @returns {{ ok: true, paths: string[] } | { ok: false, error: string }}
 */
export function validateReplacePaths(replacePaths) {
    if (!Array.isArray(replacePaths)) {
        return { ok: true, paths: [] };
    }
    const ROOT = 'data.extensions';
    const PREFIX = 'data.extensions.';
    const out = [];
    for (const entry of replacePaths) {
        if (typeof entry !== 'string') {
            return { ok: false, error: `replacePaths entry must be a string, got ${typeof entry}` };
        }
        if (entry !== ROOT && !entry.startsWith(PREFIX)) {
            return { ok: false, error: `replacePaths entry must start with "data.extensions.": ${entry}` };
        }
        const tail = entry.slice(PREFIX.length);
        if (entry === ROOT || tail.length === 0) {
            return { ok: false, error: `replacePaths entry must have a non-empty segment after "data.extensions.": ${entry}` };
        }
        const segments = tail.split('.');
        if (segments.some(seg => seg.length === 0)) {
            return { ok: false, error: `replacePaths entry has an empty path segment: ${entry}` };
        }
        const forbidden = segments.find(seg => isForbiddenPathSegment(seg));
        if (forbidden) {
            return { ok: false, error: `replacePaths entry contains forbidden segment "${forbidden}": ${entry}` };
        }
        out.push(entry);
    }
    return { ok: true, paths: out };
}

/**
 * Apply replacePaths to the merged-character target before deepMerge runs.
 *
 * @param {object} target Character object loaded from disk (mutated)
 * @param {object} update Update payload (mutated — paths are lifted out)
 * @param {string[]} replacePaths Validated dot-paths to apply wholesale
 */
export function applyReplacePaths(target, update, replacePaths) {
    if (!Array.isArray(replacePaths) || replacePaths.length === 0) return;
    for (const dotPath of replacePaths) {
        if (!parseSafeDotPath(dotPath)) {
            throw new CharacterValidationError(`Invalid or unsafe replacePath: ${dotPath}`);
        }
        const value = getOwnPath(update, dotPath);
        if (value === undefined) continue;
        if (value === UNSET_SENTINEL) {
            unsetOwnPath(target, dotPath);
        } else {
            const nextValue = _.cloneDeep(value);
            if (nextValue && typeof nextValue === 'object') {
                processUnsetSentinels(nextValue, value);
            }
            setOwnPath(target, dotPath, nextValue);
        }
        unsetOwnPath(update, dotPath);
    }
}

/**
 * Applies a merge-attributes update to a parsed stored card: wholesale
 * replacements first, then the deep merge, then `__@@UNSET@@__` removals.
 * @param {object} character Parsed stored card
 * @param {object} updateData The merge payload to apply
 * @param {string[]} [replacePaths] Validated dot-paths under `data.extensions.*` to replace wholesale
 * @returns {object} The updated card
 */
export function applyCharacterMergeUpdate(character, updateData, replacePaths) {
    const update = _.cloneDeep(updateData);
    _.unset(update, 'json_data');
    _.unset(character, 'json_data');
    // Canonicalize first so replacements and removals act on the only
    // remaining copy; a legacy root `extensions` would otherwise be merged
    // back under `data.extensions` on write.
    character = getStoredCharaCardV2(character, false);

    applyReplacePaths(character, update, replacePaths);

    character = deepMerge(character, update);
    processUnsetSentinels(character, update);
    // Re-normalize after merging so newly merged fields such as
    // `data.character_book` satisfy V2 storage invariants before validation.
    return toStoredV2Character(character);
}

/**
 * Converts World Info entries into an embedded V2/V3 `character_book` structure.
 * @param {string} name Name of World Info file
 * @param {object} entries Entries object
 * @returns {{ entries: object[], name: string, extensions: object }} Character book object
 */
export function convertWorldInfoToCharacterBook(name, entries) {
    /** @type {{ entries: object[]; name: string; extensions: object }} */
    const result = { entries: [], name, extensions: {} };

    for (const index in entries) {
        const entry = entries[index];

        const originalEntry = {
            id: entry.uid,
            keys: entry.key,
            secondary_keys: entry.keysecondary,
            comment: entry.comment,
            content: entry.content,
            constant: entry.constant,
            selective: entry.selective,
            insertion_order: entry.order,
            enabled: !entry.disable,
            position: entry.position == 0 ? 'before_char' : 'after_char',
            use_regex: true, // ST keys are always regex
            extensions: {
                ...entry.extensions,
                position: entry.position,
                exclude_recursion: entry.excludeRecursion,
                display_index: entry.displayIndex,
                probability: entry.probability ?? null,
                useProbability: entry.useProbability ?? false,
                depth: entry.depth ?? 4,
                selectiveLogic: entry.selectiveLogic ?? 0,
                outlet_name: entry.outletName ?? '',
                group: entry.group ?? '',
                group_override: entry.groupOverride ?? false,
                group_weight: entry.groupWeight ?? null,
                prevent_recursion: entry.preventRecursion ?? false,
                delay_until_recursion: entry.delayUntilRecursion ?? false,
                scan_depth: entry.scanDepth ?? null,
                match_whole_words: entry.matchWholeWords ?? null,
                use_group_scoring: entry.useGroupScoring ?? false,
                case_sensitive: entry.caseSensitive ?? null,
                automation_id: entry.automationId ?? '',
                role: entry.role ?? 0,
                vectorized: entry.vectorized ?? false,
                sticky: entry.sticky ?? null,
                cooldown: entry.cooldown ?? null,
                delay: entry.delay ?? null,
                match_persona_description: entry.matchPersonaDescription ?? false,
                match_character_description: entry.matchCharacterDescription ?? false,
                match_character_personality: entry.matchCharacterPersonality ?? false,
                match_character_depth_prompt: entry.matchCharacterDepthPrompt ?? false,
                match_scenario: entry.matchScenario ?? false,
                match_creator_notes: entry.matchCreatorNotes ?? false,
                triggers: entry.triggers ?? [],
                ignore_budget: entry.ignoreBudget ?? false,
            },
        };

        result.entries.push(originalEntry);
    }

    return result;
}

/**
 * Remove every bundled skills payload from an exported card copy: the
 * card's own, each card-bound chat completion preset's, and the legacy
 * single bound preset fields.
 * @param {object} char Exported character copy (mutated in place)
 */
export function removeBundledSkillsFromExport(char) {
    const luker = _.get(char, 'data.extensions.luker');
    if (!_.isPlainObject(luker)) return;
    delete luker.embedded_skills_source;
    const boundPresets = Array.isArray(luker.chat_completion_preset?.presets) ? luker.chat_completion_preset.presets : [];
    const presetBodies = [
        ...boundPresets.map(entry => entry?.preset),
        luker.chat_completion_preset?.preset,
        luker.bound_preset,
        luker.preset,
    ];
    for (const body of presetBodies) {
        _.unset(body, 'extensions.luker.embedded_skills_source');
    }
}

/**
 * Checks whether a character PNG stem is safe and non-empty (rejects whitespace-only,
 * dot segments `.` / `..`, path separators, and null bytes while preserving intentional leading spaces).
 * @param {unknown} stem Candidate character filename stem
 * @returns {boolean} True when the stem is valid for storage and chat routing
 */
export function isValidCharacterStem(stem) {
    if (typeof stem !== 'string') {
        return false;
    }
    const trimmed = stem.trim();
    return trimmed.length > 0
        && trimmed !== '.'
        && trimmed !== '..'
        && !/[/\\\x00]/.test(stem);
}
