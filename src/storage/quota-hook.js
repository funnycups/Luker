// SPDX-License-Identifier: AGPL-3.0-or-later

/** @type {((handle: string, oldBytes: number, newBytes: number) => Promise<void>) | null} */
let netGrowthHook = null;

/** @type {((handle: string) => void) | null} */
let evictUsageHook = null;

/**
 * Registers user quota enforcement and cache eviction callbacks from the user
 * layer without creating a `src/storage -> src/users` module cycle.
 * @param {{
 *   assertNetGrowth?: ((handle: string, oldBytes: number, newBytes: number) => Promise<void>) | null,
 *   evictUsageCache?: ((handle: string) => void) | null,
 * }} hooks
 */
export function registerStorageQuotaHooks({ assertNetGrowth = null, evictUsageCache = null } = {}) {
    netGrowthHook = typeof assertNetGrowth === 'function' ? assertNetGrowth : null;
    evictUsageHook = typeof evictUsageCache === 'function' ? evictUsageCache : null;
}

/**
 * Verifies net storage growth (`newBytes - oldBytes`) against the owner's quota
 * when user quota enforcement is registered and active.
 * @param {string} handle
 * @param {number} oldBytes
 * @param {number} newBytes
 * @returns {Promise<void>}
 */
export async function assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes) {
    if (netGrowthHook) {
        await netGrowthHook(handle, oldBytes, newBytes);
    }
}

/**
 * Evicts any cached storage usage entry for `handle`.
 * @param {string | null | undefined} handle
 */
export function evictStorageUsageCache(handle) {
    if (evictUsageHook) {
        evictUsageHook(handle);
    }
}
