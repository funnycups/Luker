// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import storage from 'node-persist';

const UPDATE_SETTINGS_KEY = 'luker:update-settings:v1';

/** @typedef {'release' | 'prerelease' | 'dev'} UpdateRing */
/** @typedef {{ ring: UpdateRing | null, updatedAt: number | null }} UpdateSettings */
/** @typedef {{ ring: UpdateRing, updatedAt: number }} SavedUpdateSettings */

/**
 * Valid update rings ordered from most stable to bleeding edge.
 * @type {readonly UpdateRing[]}
 */
export const VALID_UPDATE_RINGS = Object.freeze(['release', 'prerelease', 'dev']);

/**
 * Default ring preselected in onboarding UI when no ring has been saved yet.
 * @type {UpdateRing}
 */
export const DEFAULT_ONBOARDING_RING = 'prerelease';

/**
 * Normalizes a candidate update ring value.
 * @param {unknown} value Raw ring value
 * @returns {UpdateRing | null} Normalized ring or null if invalid
 */
export function normalizeUpdateRing(value) {
    if (typeof value !== 'string') {
        return null;
    }

    const normalized = value.trim().toLowerCase();
    if (!VALID_UPDATE_RINGS.includes(/** @type {UpdateRing} */ (normalized))) {
        return null;
    }

    return /** @type {UpdateRing} */ (normalized);
}

/**
 * Reads instance-local update settings without auto-persisting a default.
 * @returns {Promise<UpdateSettings>} Current update settings
 */
export async function getUpdateSettings() {
    const stored = await storage.getItem(UPDATE_SETTINGS_KEY);
    const ring = normalizeUpdateRing(stored?.ring);
    if (ring === null) {
        return { ring: null, updatedAt: null };
    }

    const updatedAt = typeof stored?.updatedAt === 'number' && Number.isFinite(stored.updatedAt)
        ? stored.updatedAt
        : null;
    return { ring, updatedAt };
}

/**
 * Reads the persisted update ring, or null if unset.
 * @returns {Promise<UpdateRing | null>} Persisted ring or null
 */
export async function getUpdateRing() {
    const settings = await getUpdateSettings();
    return settings.ring;
}

/**
 * Validates and persists the selected update ring.
 * @param {unknown} ring Candidate update ring
 * @returns {Promise<SavedUpdateSettings>} Persisted update settings
 */
export async function saveUpdateRing(ring) {
    const normalized = normalizeUpdateRing(ring);
    if (normalized === null) {
        throw new Error(`Invalid update ring: ${String(ring)}`);
    }

    const payload = {
        ring: normalized,
        updatedAt: Date.now(),
    };
    await storage.setItem(UPDATE_SETTINGS_KEY, payload);
    return payload;
}
