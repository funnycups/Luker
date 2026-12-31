// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveProfileFromSettings } from './profile-lookup.js';
import { clampRequestTimeout } from './profile-normalization.js';

export { clampRequestTimeout };

/**
 * Milliseconds for an already-resolved profile object.
 * @param {{['request-timeout']?: unknown}|null|undefined} profile
 * @returns {number} milliseconds, 0 when disabled
 */
export function getProfileRequestTimeoutMs(profile) {
    const seconds = clampRequestTimeout(profile?.['request-timeout']);
    return seconds > 0 ? Math.round(seconds * 1000) : 0;
}

/**
 * Milliseconds for a profile name resolved against explicit `cmSettings`.
 * @param {any} cmSettings
 * @param {string} [profileName]
 * @param {{ mode?: string | string[], allowActiveFallback?: boolean }} [options]
 * @returns {number}
 */
export function getRequestTimeoutMsFromSettings(cmSettings, profileName = '', options = {}) {
    return getProfileRequestTimeoutMs(resolveProfileFromSettings(cmSettings, profileName, options));
}

/**
 * Bind a request-timeout resolver to a `cmSettings` accessor.
 * @param {() => any} getConnectionManagerSettings
 */
export function createRequestTimeoutResolver(getConnectionManagerSettings) {
    return function getRequestTimeoutMs(profileName = '', options = {}) {
        return getRequestTimeoutMsFromSettings(getConnectionManagerSettings?.(), profileName, options);
    };
}
