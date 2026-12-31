// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Lightweight per-character allowance tracking and verbatim default matching
 * for character-card Layer-3 `customTools[]` entries.
 *
 * Pure data layer — zero DOM, zero `Luker.getContext()` at module load.
 *
 * Character allowances are stored on
 * `extension_settings.orchestrator.allowedCardCustomTools` as a sorted,
 * deduplicated `string[]` of character `avatar` keys (matching the
 * `character_allowed_regex` model).
 *
 * Built-in `DEFAULT_CUSTOM_TOOLS` entries whose canonical serialized definition
 * matches the shipped code verbatim are allowed without requiring an entry in
 * `allowedCardCustomTools` so clean loop/agenda/spec cards seeded with default
 * tools run without false-positive prompts.
 */

import { canonicalStringify } from './canonical-stringify.js';
import { sanitizeCustomTools } from './custom-tools-sanitize.js';
import { DEFAULT_CUSTOM_TOOLS } from './default-custom-tools.js';

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAvatarKey(avatar) {
    return typeof avatar === 'string' ? avatar.trim() : '';
}

function sameStringArray(left, right) {
    if (!Array.isArray(left) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) return false;
    }
    return true;
}

function canonicalToolPayload(tool) {
    if (!isPlainObject(tool)) return null;
    const sanitized = sanitizeCustomTools([tool])[0];
    if (sanitized) {
        return {
            name: sanitized.name,
            mode: sanitized.mode,
            description: sanitized.description,
            parameters: sanitized.parameters,
            body: sanitized.body,
            simulateBody: sanitized.simulateBody,
        };
    }
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    if (!name) return null;
    return {
        name,
        mode: tool.mode === 'read' ? 'read' : 'write',
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: isPlainObject(tool.parameters) ? tool.parameters : { type: 'object' },
        body: typeof tool.body === 'string' ? tool.body : '',
        simulateBody: typeof tool.simulateBody === 'string' ? tool.simulateBody : '',
    };
}

function serializeCanonicalTool(tool) {
    const payload = canonicalToolPayload(tool);
    return payload ? canonicalStringify(payload) : '';
}

const SHIPPED_DEFAULT_CANONICAL_TOOLS = Object.freeze(new Set(
    DEFAULT_CUSTOM_TOOLS.map(tool => serializeCanonicalTool(tool)).filter(Boolean),
));

/**
 * True when `tool` matches a built-in shipped entry in `DEFAULT_CUSTOM_TOOLS`
 * verbatim (same name, mode, description, parameters, body, simulateBody).
 *
 * @param {object} tool
 * @returns {boolean}
 */
export function isShippedDefaultCustomTool(tool) {
    const key = serializeCanonicalTool(tool);
    return Boolean(key) && SHIPPED_DEFAULT_CANONICAL_TOOLS.has(key);
}

/**
 * Sanitize persisted `settings.allowedCardCustomTools` into a sorted,
 * deduplicated `string[]` of non-empty trimmed character `avatar` keys.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function sanitizeAllowedCardCustomToolsList(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    for (const item of raw) {
        const key = normalizeAvatarKey(item);
        if (key) seen.add(key);
    }
    return [...seen].sort();
}

/**
 * True when `avatar` is listed in `settings.allowedCardCustomTools`.
 *
 * @param {object|null|undefined} settings
 * @param {string} avatar
 * @returns {boolean}
 */
export function isCardCustomToolsAllowed(settings, avatar) {
    const target = normalizeAvatarKey(avatar);
    if (!target || !Array.isArray(settings?.allowedCardCustomTools)) return false;
    return settings.allowedCardCustomTools.some(item => normalizeAvatarKey(item) === target);
}

/**
 * True when `tool` on card `avatar` is allowed to compile and execute:
 * either it is a verbatim shipped default tool, or `avatar` is explicitly
 * listed in `settings.allowedCardCustomTools`.
 *
 * @param {object|null|undefined} settings
 * @param {string} avatar
 * @param {object} tool
 * @returns {boolean}
 */
export function isCardCustomToolApproved(settings, avatar, tool) {
    if (!isPlainObject(tool)) return false;
    if (isShippedDefaultCustomTool(tool)) return true;
    return isCardCustomToolsAllowed(settings, avatar);
}

/**
 * Return the deduplicated subset of `tools` that are not verbatim shipped
 * defaults from `DEFAULT_CUSTOM_TOOLS`.
 *
 * @param {Array<object>} tools
 * @returns {Array<object>}
 */
export function getNonDefaultCustomTools(tools) {
    if (!Array.isArray(tools) || tools.length === 0) return [];
    const seen = new Set();
    const out = [];
    for (const tool of tools) {
        if (!isPlainObject(tool) || isShippedDefaultCustomTool(tool)) continue;
        const key = serializeCanonicalTool(tool);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(tool);
    }
    return out;
}

/**
 * Return the deduplicated subset of non-default `tools` on card `avatar` when
 * `avatar` is not yet in `settings.allowedCardCustomTools`.
 *
 * @param {object|null|undefined} settings
 * @param {string} avatar
 * @param {Array<object>} tools
 * @returns {Array<object>}
 */
export function getUnapprovedCardCustomTools(settings, avatar, tools) {
    if (isCardCustomToolsAllowed(settings, avatar)) return [];
    return getNonDefaultCustomTools(tools);
}

/**
 * Idempotently record `avatar` in `settings.allowedCardCustomTools`.
 *
 * @param {object|null|undefined} settings
 * @param {string} avatar
 * @returns {boolean} true if `settings.allowedCardCustomTools` changed
 */
export function allowCardCustomTools(settings, avatar) {
    if (!isPlainObject(settings)) return false;
    const target = normalizeAvatarKey(avatar);
    if (!target) return false;
    const next = sanitizeAllowedCardCustomToolsList([
        ...(Array.isArray(settings.allowedCardCustomTools) ? settings.allowedCardCustomTools : []),
        target,
    ]);
    if (sameStringArray(settings.allowedCardCustomTools, next)) {
        return false;
    }
    settings.allowedCardCustomTools = next;
    return true;
}

/**
 * Remove `avatar` from `settings.allowedCardCustomTools`.
 *
 * @param {object|null|undefined} settings
 * @param {string} avatar
 * @returns {boolean} true if an entry existed and was removed
 */
export function revokeCardCustomToolsAllowance(settings, avatar) {
    const target = normalizeAvatarKey(avatar);
    if (!target || !isPlainObject(settings) || !Array.isArray(settings.allowedCardCustomTools)) {
        return false;
    }
    const hadKey = settings.allowedCardCustomTools.some(item => normalizeAvatarKey(item) === target);
    if (!hadKey) return false;
    settings.allowedCardCustomTools = sanitizeAllowedCardCustomToolsList(settings.allowedCardCustomTools)
        .filter(item => item !== target);
    return true;
}

/**
 * Migrate `oldAvatar` to `newAvatar` in `settings.allowedCardCustomTools`
 * when a character card is renamed.
 *
 * @param {object|null|undefined} settings
 * @param {string} oldAvatar
 * @param {string} newAvatar
 * @returns {boolean} true if `oldAvatar` was present and migrated
 */
export function renameCardCustomToolsAllowance(settings, oldAvatar, newAvatar) {
    const from = normalizeAvatarKey(oldAvatar);
    const to = normalizeAvatarKey(newAvatar);
    if (!from || !to || from === to || !isPlainObject(settings) || !Array.isArray(settings.allowedCardCustomTools)) {
        return false;
    }
    const hadOld = settings.allowedCardCustomTools.some(item => normalizeAvatarKey(item) === from);
    if (!hadOld) return false;
    settings.allowedCardCustomTools = sanitizeAllowedCardCustomToolsList(
        settings.allowedCardCustomTools.map(item => (normalizeAvatarKey(item) === from ? to : item)),
    );
    return true;
}

/**
 * Return a shallow-cloned mode preset payload with non-default `customTools`
 * removed (retaining any verbatim shipped default tools and marking
 * `seededDefaultCustomTools = true` so sanitizers do not re-seed when empty).
 *
 * @param {string} mode
 * @param {object} profile
 * @returns {object}
 */
export function stripNonDefaultCustomToolsFromModeProfile(mode, profile) {
    if (!isPlainObject(profile)) return profile;
    if (mode === 'spec') {
        const currentSpec = isPlainObject(profile.spec) ? profile.spec : {};
        const retained = Array.isArray(currentSpec.customTools)
            ? currentSpec.customTools.filter(isShippedDefaultCustomTool)
            : [];
        return {
            ...profile,
            spec: {
                ...currentSpec,
                customTools: retained,
                seededDefaultCustomTools: true,
            },
        };
    }
    const retained = Array.isArray(profile.customTools)
        ? profile.customTools.filter(isShippedDefaultCustomTool)
        : [];
    return {
        ...profile,
        customTools: retained,
        seededDefaultCustomTools: true,
    };
}

/**
 * Inspect an effective runtime `profile` for unapproved character-card
 * customTools, returning both the non-default unapproved tool entries and a
 * cloned in-memory profile with only shipped-default tools retained.
 *
 * Non-character profiles (global, chat, single, unit-test synthetic profiles)
 * pass through unchanged with an empty `unapprovedTools` array.
 *
 * @param {object|null|undefined} profile
 * @param {object|null|undefined} settings
 * @returns {{ profile: object|null|undefined, unapprovedTools: Array<object> }}
 */
export function filterApprovedProfileCustomTools(profile, settings) {
    if (!isPlainObject(profile) || profile.source !== 'character') {
        return { profile, unapprovedTools: [] };
    }
    const avatar = normalizeAvatarKey(profile.key);
    const combined = [];
    if (Array.isArray(profile.customTools)) combined.push(...profile.customTools);
    if (isPlainObject(profile.spec) && Array.isArray(profile.spec.customTools)) {
        combined.push(...profile.spec.customTools);
    }
    const unapprovedTools = getUnapprovedCardCustomTools(settings, avatar, combined);
    if (unapprovedTools.length === 0) {
        return { profile, unapprovedTools: [] };
    }

    const next = { ...profile };
    if (Array.isArray(next.customTools)) {
        next.customTools = next.customTools.filter(tool => isCardCustomToolApproved(settings, avatar, tool));
        next.seededDefaultCustomTools = true;
    }
    if (isPlainObject(next.spec) && Array.isArray(next.spec.customTools)) {
        next.spec = {
            ...next.spec,
            customTools: next.spec.customTools.filter(tool => isCardCustomToolApproved(settings, avatar, tool)),
            seededDefaultCustomTools: true,
        };
    }
    return { profile: next, unapprovedTools };
}
