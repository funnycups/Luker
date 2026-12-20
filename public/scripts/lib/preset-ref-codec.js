// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Encoding used by the ghost `<option value>` in #settings_preset_openai,
 * and reused by st-context.js getSelected() to reverse the decode.
 *
 * The prefix `__luker_card__::` is a DOM-visible sentinel that flags the
 * option as pointing to a character-bound preset rather than the global
 * preset library. The tail encodes `<avatar>::<name>` with
 * encodeURIComponent so that `::` occurring inside a preset name (or an
 * avatar filename) survives round-trip through decode.
 *
 * NOTE: this prefix is intentionally distinct from the server-side state
 * key prefix `__lc__::` used by composeStateTarget in st-context.js — they
 * live at different layers with different escaping needs.
 */

export const CARD_BOUND_OPTION_PREFIX = '__luker_card__::';

export function encodeCardBoundOptionValue(avatar, name) {
    return CARD_BOUND_OPTION_PREFIX + encodeURIComponent(avatar) + '::' + encodeURIComponent(name);
}

export function decodeCardBoundOptionValue(value) {
    if (typeof value !== 'string' || !value.startsWith(CARD_BOUND_OPTION_PREFIX)) return null;
    const tail = value.slice(CARD_BOUND_OPTION_PREFIX.length);
    const parts = tail.split('::');
    if (parts.length !== 2) return null;
    try {
        return { avatar: decodeURIComponent(parts[0]), name: decodeURIComponent(parts[1]) };
    } catch {
        return null;
    }
}

export const CHARACTER_PRESET_REGEX_ALLOW_PREFIX = 'character::';

/**
 * Returns the origin-qualified allowlist key stored in
 * `extension_settings.preset_allowed_regex[apiId]` (and used to scope
 * `AlertRegex_` prompt deduplication).
 *
 * Global presets use their bare name for compatibility with existing user
 * allowlists. Character-bound presets use `character::<enc(avatar)>::<enc(name)>`
 * which cannot collide with any valid global preset name because `:` is
 * rejected by global preset storage validation.
 *
 * @param {string} presetName
 * @param {{ kind?: string, avatar?: string } | null} [origin]
 * @returns {string}
 */
export function getPresetRegexAllowKey(presetName, origin = null) {
    const name = String(presetName ?? '').trim();
    if (!name) return '';
    if (origin && typeof origin === 'object' && origin.kind === 'character' && origin.avatar) {
        return `${CHARACTER_PRESET_REGEX_ALLOW_PREFIX}${encodeURIComponent(String(origin.avatar).trim())}::${encodeURIComponent(name)}`;
    }
    return name;
}

/**
 * Returns the allowlist key prefix matching every character-bound preset
 * belonging to `avatar`.
 *
 * @param {string} avatar
 * @returns {string}
 */
export function getCharacterPresetRegexAllowPrefix(avatar) {
    const trimmed = String(avatar ?? '').trim();
    if (!trimmed) return '';
    return `${CHARACTER_PRESET_REGEX_ALLOW_PREFIX}${encodeURIComponent(trimmed)}::`;
}
