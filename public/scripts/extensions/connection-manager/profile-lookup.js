// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildEffectiveRuntimeProfile } from './profile-draft-state.js';
import { normalizeNetworkProxyUrl } from './profile-normalization.js';

export { normalizeNetworkProxyUrl };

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
export function matchesProfileMode(profile, mode) {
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
 * Resolve a connection profile from `cmSettings` by explicit name or active selection.
 *
 * @param {any} cmSettings
 * @param {string} [profileName]
 * @param {{ mode?: string | string[], allowActiveFallback?: boolean }} [options]
 * @returns {any|null}
 */
export function resolveProfileFromSettings(cmSettings, profileName = '', { mode, allowActiveFallback = true } = {}) {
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

/**
 * @param {any} profile
 * @returns {string}
 */
export function getProfileNetworkProxy(profile) {
    const raw = String(profile?.['network-proxy'] ?? '').trim();
    if (/^pac\+/i.test(raw)) {
        return '';
    }
    return raw;
}

/**
 * @param {any} cmSettings
 * @param {string} [profileName]
 * @param {{ mode?: string | string[], allowActiveFallback?: boolean }} [options]
 * @returns {string}
 */
export function getNetworkProxyFromSettings(cmSettings, profileName = '', options = {}) {
    return getProfileNetworkProxy(resolveProfileFromSettings(cmSettings, profileName, options));
}
