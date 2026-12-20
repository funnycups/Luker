// public/scripts/extensions/connection-manager/request-timeout.js
//
// Standalone helper for reading a connection profile's request-timeout
// setting (seconds, 0 / absent = disabled). Lives in its own file so core
// LLM entry points can import it without a circular dependency on
// connection-manager/index.js. Profile resolution priority is shared with
// max-retries.js (exact name first, then the selected profile).

import { resolveProfile } from './max-retries.js';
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
 * Milliseconds for a profile name (exact match when non-empty; selected
 * profile only when empty and `allowActiveFallback` is true).
 * @param {string} [profileName]
 * @param {{ mode?: string | string[], allowActiveFallback?: boolean }} [options]
 * @returns {number} milliseconds, 0 when disabled / no profile
 */
export function getRequestTimeoutMs(profileName = '', options = {}) {
    return getProfileRequestTimeoutMs(resolveProfile(profileName, options));
}
