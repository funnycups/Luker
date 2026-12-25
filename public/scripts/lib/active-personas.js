// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure helpers for resolving the active persona set by combining global
 * `power_user.personas` with the currently selected character's
 * `data.extensions.luker.dedicated_personas`.
 */

/**
 * Returns normalized dedicated persona entries from a character card.
 *
 * @param {object | null | undefined} character
 * @returns {Array<{ avatar: string, name: string, description: string }>}
 */
export function getCharacterDedicatedPersonas(character) {
    const raw = character?.data?.extensions?.luker?.dedicated_personas;
    if (!Array.isArray(raw)) {
        return [];
    }
    const out = [];
    const seen = new Set();
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const avatar = String(entry.avatar ?? '').trim();
        const name = String(entry.name ?? '').trim();
        if (!avatar || !name || seen.has(avatar)) {
            continue;
        }
        seen.add(avatar);
        out.push({ avatar, name, description: String(entry.description ?? '') });
    }
    return out;
}

/**
 * Returns the active single-chat character, or null in group chats / no selection.
 *
 * @param {{ characters?: any[], thisChid?: number | string | null, selectedGroup?: any }} ctx
 * @returns {object | null}
 */
export function getActiveCharacterForPersonas({ characters, thisChid, selectedGroup } = {}) {
    if (selectedGroup) {
        return null;
    }
    if (thisChid === undefined || thisChid === null || thisChid === '') {
        return null;
    }
    const idx = Number(thisChid);
    if (!Number.isInteger(idx) || idx < 0 || !Array.isArray(characters)) {
        return null;
    }
    return characters[idx] || null;
}

/**
 * Returns all personas visible in the current context: the active character's
 * dedicated personas overlaid on top of global `power_user.personas` (deduplicated
 * by avatar, with the dedicated entry taking precedence on overlap).
 *
 * @param {{ powerUser?: object, characters?: any[], thisChid?: number | string | null, selectedGroup?: any }} ctx
 * @returns {Array<{ avatar: string, name: string, isDedicated: boolean }>}
 */
export function listActivePersonas({ powerUser, characters, thisChid, selectedGroup } = {}) {
    /** @type {Map<string, { avatar: string, name: string, isDedicated: boolean }>} */
    const byAvatar = new Map();
    const activeChar = getActiveCharacterForPersonas({ characters, thisChid, selectedGroup });
    for (const entry of getCharacterDedicatedPersonas(activeChar)) {
        byAvatar.set(entry.avatar, { avatar: entry.avatar, name: entry.name, isDedicated: true });
    }
    const globalPersonas = powerUser?.personas;
    if (globalPersonas && typeof globalPersonas === 'object') {
        for (const [avatar, rawName] of Object.entries(globalPersonas)) {
            if (!avatar || byAvatar.has(avatar)) {
                continue;
            }
            byAvatar.set(avatar, { avatar, name: String(rawName ?? ''), isDedicated: false });
        }
    }
    return [...byAvatar.values()];
}

/**
 * Checks whether `avatar` is a known persona in either `power_user.personas`
 * or the active character's `dedicated_personas`.
 *
 * @param {string} avatar
 * @param {{ powerUser?: object, characters?: any[], thisChid?: number | string | null, selectedGroup?: any }} ctx
 * @returns {boolean}
 */
export function isKnownActivePersonaAvatar(avatar, { powerUser, characters, thisChid, selectedGroup } = {}) {
    const trimmed = String(avatar || '').trim();
    if (!trimmed) {
        return false;
    }
    if (powerUser?.personas && Object.prototype.hasOwnProperty.call(powerUser.personas, trimmed)) {
        return true;
    }
    const activeChar = getActiveCharacterForPersonas({ characters, thisChid, selectedGroup });
    return getCharacterDedicatedPersonas(activeChar).some((entry) => entry.avatar === trimmed);
}
