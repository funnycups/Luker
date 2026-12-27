// public/scripts/extensions/connection-manager/max-retries.js
//
// Standalone helper for reading a connection profile's max-request-retries
// setting and the sibling retry-status-whitelist setting. Lives in its own
// file (rather than index.js) so consumers like core LLM entry points can
// import it without inducing a circular dependency with connection-manager/
// index.js (which imports from openai.js).

import { extension_settings } from '../../extensions.js';
import {
    clampMaxRetries,
    formatRetryStatusWhitelist,
    matchesWhitelist,
    parseRetryStatusWhitelist,
} from './profile-normalization.js';
import { buildEffectiveRuntimeProfile } from './profile-draft-state.js';

export {
    clampMaxRetries,
    formatRetryStatusWhitelist,
    matchesWhitelist,
    parseRetryStatusWhitelist,
};

/**
 * Check whether a connection profile belongs to an eligible mode.
 * Defaults to generation profiles (`cc` / `tc` / legacy untyped) so same-named
 * `embed` or `rerank` profiles are never accidentally matched for chat/text
 * completion requests.
 *
 * @param {any} profile
 * @param {string | string[]} [mode]
 * @returns {boolean}
 */
function matchesProfileMode(profile, mode) {
    const profileMode = String(profile?.mode || '').trim();
    if (Array.isArray(mode)) {
        if (mode.length === 0) return true;
        if (!profileMode) {
            return mode.includes('cc') || mode.includes('tc');
        }
        return mode.includes(profileMode);
    }
    const normalizedMode = String(mode || '').trim();
    if (normalizedMode) {
        if (!profileMode) {
            return normalizedMode === 'cc' || normalizedMode === 'tc';
        }
        return profileMode === normalizedMode;
    }
    return profileMode !== 'embed' && profileMode !== 'rerank';
}

/**
 * Resolve the network-layer retry count from a connection profile.
 *
 * Lookup priority:
 *   1. `profileName` (case-sensitive) — used by `generateTask` callers that
 *      already know which profile they're targeting via `apiPresetName`.
 *      When non-empty and not found, returns 0 without falling back to the
 *      active main-chat profile.
 *   2. The active profile (`selectedProfile`) — fallback for main-chat
 *      requests when `profileName` is empty and `allowActiveFallback` is true.
 *
 * Returns 0 when nothing resolves, the field is unset, or out of range.
 * @param {string} [profileName] Optional profile name to look up first.
 * @param {{ mode?: string | string[], allowActiveFallback?: boolean }} [options]
 * @returns {number}
 */
export function getMaxRequestRetries(profileName = '', options = {}) {
    const profile = resolveProfile(profileName, options);
    return clampMaxRetries(profile?.['max-request-retries']);
}

/**
 * Resolve the per-profile retry status whitelist. Same lookup priority as
 * `getMaxRequestRetries`. Returns an empty array when nothing resolves or
 * the field is unset — callers treat that as "use the built-in default
 * retriable set (429 + 5xx)".
 *
 * Legacy field `retry-status-blacklist` (semantics-inverted predecessor) is
 * intentionally NOT auto-translated: silent semantic flip on a user's
 * persisted config would be worse than the field appearing empty. A warning
 * is emitted once per lookup so the user sees why their old list is gone.
 *
 * @param {string} [profileName] Optional profile name to look up first.
 * @param {{ mode?: string | string[], allowActiveFallback?: boolean }} [options]
 * @returns {WhitelistEntry[]}
 */
export function getRetryStatusWhitelist(profileName = '', options = {}) {
    const profile = resolveProfile(profileName, options);
    if (!profile) return [];
    if (profile['retry-status-blacklist'] && !profile['retry-status-whitelist']) {
        console.warn(
            '[connection-manager] Profile has a legacy "retry-status-blacklist" field. '
            + 'The field has been renamed to "retry-status-whitelist" with inverted semantics '
            + '(codes listed will be retried, not skipped). The old value is ignored — '
            + 'please re-enter the codes you want to retry in the Advanced settings.',
        );
    }
    return parseRetryStatusWhitelist(profile['retry-status-whitelist']);
}

/**
 * Resolve a connection profile by explicit name or active selection.
 *
 * When `profileName` is non-empty, lookup is restricted to compatible modes
 * and returns `null` if no matching profile exists (never silently falling
 * back to `cmSettings.selectedProfile`).
 *
 * @param {string} [profileName]
 * @param {{ mode?: string | string[], allowActiveFallback?: boolean }} [options]
 * @returns {any|null}
 */
export function resolveProfile(profileName = '', { mode, allowActiveFallback = true } = {}) {
    const cmSettings = extension_settings?.connectionManager;
    const profiles = cmSettings?.profiles;
    if (!Array.isArray(profiles) || profiles.length === 0) return null;

    const trimmedName = String(profileName || '').trim();
    if (trimmedName) {
        return profiles.find(p => p?.name === trimmedName && matchesProfileMode(p, mode)) || null;
    }

    if (!allowActiveFallback) {
        return null;
    }

    const activeProfileId = cmSettings?.selectedProfile;
    if (!activeProfileId) return null;
    const active = profiles.find(p => p?.id === activeProfileId) || null;
    if (!active || !matchesProfileMode(active, mode)) return null;
    return buildEffectiveRuntimeProfile(active, cmSettings);
}
