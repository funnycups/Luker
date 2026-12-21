// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

const VERTEX_REGION_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Validates and trims a Vertex AI location string. Empty/unset returns `''`
 * (which resolves to the global Vertex AI host).
 *
 * @param {unknown} region Vertex AI location
 * @returns {string} Trimmed valid region, or `''` when unset
 */
export function normalizeVertexRegion(region) {
    if (region === undefined || region === null) {
        return '';
    }
    if (typeof region !== 'string') {
        throw new Error('Invalid Vertex AI region.');
    }
    const trimmed = region.trim();
    if (!trimmed) {
        return '';
    }
    if (!VERTEX_REGION_RE.test(trimmed)) {
        throw new Error('Invalid Vertex AI region.');
    }
    return trimmed;
}

/**
 * Vertex AI API hostnames by location.
 *
 * https://cloud.google.com/vertex-ai/generative-ai/docs/learn/locations
 *
 * `global` and an empty location use the un-prefixed host. `us` and `eu` are
 * multi-regions: they have dedicated `aiplatform.{location}.rep.googleapis.com`
 * hosts, and the `{location}-aiplatform.googleapis.com` template only applies
 * to single regions.
 *
 * @param {string} region Vertex AI location
 * @returns {string} Host without a trailing slash
 */
export function getVertexApiHost(region) {
    const trimmed = normalizeVertexRegion(region);

    if (!trimmed || trimmed === 'global') {
        return 'https://aiplatform.googleapis.com';
    }

    if (trimmed === 'us' || trimmed === 'eu') {
        return `https://aiplatform.${trimmed}.rep.googleapis.com`;
    }

    return `https://${trimmed}-aiplatform.googleapis.com`;
}
