// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Layer 1 — Batch-update character form fields and extension-backed fields
 * (`talkativeness`, `depth_prompt.*`) while preserving sibling extension keys.
 */

const FORM_FIELD_TO_PATH = Object.freeze({
    name: 'name',
    description: 'description',
    personality: 'personality',
    scenario: 'scenario',
    first_mes: 'first_mes',
    mes_example: 'mes_example',
    system_prompt: 'system_prompt',
    post_history_instructions: 'post_history_instructions',
    creator_notes: 'creator_notes',
    creator: 'creator',
    character_version: 'character_version',
});

const EXT_FIELD_TO_PATH = Object.freeze({
    talkativeness: ['talkativeness'],
    depth_prompt_prompt: ['depth_prompt', 'prompt'],
    depth_prompt_depth: ['depth_prompt', 'depth'],
    depth_prompt_role: ['depth_prompt', 'role'],
});

function resolveCharacterTarget(characterIdOrAvatar, list) {
    if (!Array.isArray(list) && (!list || typeof list !== 'object')) {
        return null;
    }
    if (typeof characterIdOrAvatar === 'number' && Number.isInteger(characterIdOrAvatar) && characterIdOrAvatar >= 0) {
        const character = list[characterIdOrAvatar];
        return character ? { characterId: characterIdOrAvatar, character } : null;
    }
    const key = String(characterIdOrAvatar ?? '').trim();
    if (!key) return null;
    if (/^\d+$/.test(key)) {
        const numericId = Number(key);
        const character = list[numericId];
        if (character) {
            return { characterId: numericId, character };
        }
    }
    if (Array.isArray(list)) {
        const normalized = key.replace(/\.png$/i, '');
        const idx = list.findIndex((item) => {
            const avatar = String(item?.avatar || '');
            return avatar === key || avatar.replace(/\.png$/i, '') === normalized;
        });
        if (idx >= 0 && list[idx]) {
            return { characterId: idx, character: list[idx] };
        }
    }
    return null;
}

async function resolveDeps(deps = {}) {
    const needScript = deps.characters === undefined
        || typeof deps.updateCharacterData !== 'function';
    const needExt = typeof deps.writeExtensionField !== 'function';
    const [scriptMod, extMod] = await Promise.all([
        needScript ? import('../../script.js') : Promise.resolve(null),
        needExt ? import('../extensions.js') : Promise.resolve(null),
    ]);
    return {
        characters: deps.characters ?? scriptMod.characters,
        updateCharacterData: deps.updateCharacterData ?? scriptMod.updateCharacterData,
        unshallowCharacter: deps.unshallowCharacter ?? scriptMod?.unshallowCharacter,
        writeExtensionField: deps.writeExtensionField ?? extMod.writeExtensionField,
    };
}

/**
 * Update form-level and extension-level character fields in one batch call.
 *
 * Supported keys:
 * - Form fields: `name`, `description`, `personality`, `scenario`, `first_mes`,
 *   `mes_example`, `system_prompt`, `post_history_instructions`, `creator_notes`,
 *   `creator`, `character_version`, `tags` (comma-separated string or string[])
 * - Extension fields: `talkativeness`, `depth_prompt_prompt`,
 *   `depth_prompt_depth`, `depth_prompt_role`
 *
 * @param {number | string} characterIdOrAvatar Character index or avatar filename/id
 * @param {Record<string, any>} fields Key-value pairs to update
 * @param {{
 *   characters?: any[],
 *   updateCharacterData?: Function,
 *   unshallowCharacter?: Function,
 *   writeExtensionField?: Function,
 * }} [deps] Optional dependency overrides (defaults to core Layer-1 bindings)
 * @returns {Promise<void>}
 */
export async function updateCharacterFields(characterIdOrAvatar, fields, deps = {}) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
        throw new TypeError('updateCharacterFields requires a plain fields object');
    }

    let {
        characters: list,
        updateCharacterData: updateCharacterDataFn,
        unshallowCharacter: unshallowCharacterFn,
        writeExtensionField: writeExtensionFieldFn,
    } = await resolveDeps(deps);

    const target = resolveCharacterTarget(characterIdOrAvatar, list);
    if (!target) {
        throw new Error(`Character "${characterIdOrAvatar}" is not available`);
    }

    const { characterId } = target;
    let character = target.character;
    if (character?.shallow) {
        if (typeof unshallowCharacterFn !== 'function') {
            ({ unshallowCharacter: unshallowCharacterFn } = await import('../../script.js'));
        }
        if (typeof unshallowCharacterFn === 'function') {
            await unshallowCharacterFn(characterId);
            character = list?.[characterId] ?? character;
        }
    }
    const prevExt = (character?.data?.extensions && typeof character.data.extensions === 'object')
        ? character.data.extensions
        : {};

    const formPatch = {};
    /** @type {Record<string, any>} */
    const extPatchesByTopKey = {};

    for (const [key, value] of Object.entries(fields)) {
        if (key === 'tags') {
            formPatch.tags = typeof value === 'string'
                ? value.split(',').map((x) => x.trim()).filter(Boolean)
                : (Array.isArray(value) ? value : []);
            continue;
        }
        if (FORM_FIELD_TO_PATH[key]) {
            formPatch[FORM_FIELD_TO_PATH[key]] = value;
            continue;
        }
        const extPath = EXT_FIELD_TO_PATH[key];
        if (extPath) {
            const [topKey, ...rest] = extPath;
            if (!Object.prototype.hasOwnProperty.call(extPatchesByTopKey, topKey)) {
                const prev = prevExt[topKey];
                if (rest.length === 0) {
                    extPatchesByTopKey[topKey] = prev;
                } else {
                    extPatchesByTopKey[topKey] = (prev && typeof prev === 'object' && !Array.isArray(prev))
                        ? { ...prev }
                        : {};
                }
            }
            if (rest.length === 0) {
                extPatchesByTopKey[topKey] = value;
            } else {
                let cursor = extPatchesByTopKey[topKey];
                for (let i = 0; i < rest.length - 1; i++) {
                    const seg = rest[i];
                    if (!cursor[seg] || typeof cursor[seg] !== 'object' || Array.isArray(cursor[seg])) {
                        cursor[seg] = {};
                    }
                    cursor = cursor[seg];
                }
                cursor[rest[rest.length - 1]] = value;
            }
            continue;
        }
        console.warn(`[character/update-fields] unknown field "${key}", skipping`);
    }

    if (Object.keys(formPatch).length > 0) {
        await updateCharacterDataFn(characterId, formPatch, { immediate: true });
    }
    for (const [topKey, value] of Object.entries(extPatchesByTopKey)) {
        if (await writeExtensionFieldFn(characterId, topKey, value) === false) {
            throw new Error(`Failed to save character extension: ${topKey}`);
        }
    }
}
