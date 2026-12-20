// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Standalone helper for reading a connection profile's network proxy and for
// validating the URL before it is persisted. Lives outside index.js so core
// request paths can import it without pulling in the connection-manager UI.
import { resolveProfile } from './max-retries.js';
export { normalizeNetworkProxyUrl } from './profile-normalization.js';

/**
 * @param {any} profile
 * @returns {string}
 */
export function getProfileNetworkProxy(profile) {
    return String(profile?.['network-proxy'] ?? '').trim();
}

/**
 * Resolve the network proxy by profile name, or from the selected profile
 * when `profileName` is empty and `allowActiveFallback` is true. An empty
 * result means the request should use the global proxy.
 * @param {string} [profileName]
 * @param {{ mode?: string | string[], allowActiveFallback?: boolean }} [options]
 * @returns {string}
 */
export function getNetworkProxy(profileName = '', options = {}) {
    return getProfileNetworkProxy(resolveProfile(profileName, options));
}
