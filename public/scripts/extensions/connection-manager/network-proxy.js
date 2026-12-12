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
 * Resolve the network proxy by profile name, falling back to the selected
 * profile. An empty result means the request should use the global proxy.
 * @param {string} [profileName]
 * @returns {string}
 */
export function getNetworkProxy(profileName = '') {
    return getProfileNetworkProxy(resolveProfile(profileName));
}
