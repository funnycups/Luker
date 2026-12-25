// SPDX-License-Identifier: AGPL-3.0-or-later

import { invalidateResourceReadsByPrefix, invalidateResourceReadsWhere } from '../resource-read.js';

const PRESET_ENVELOPE_PATH = '/api/presets/envelope';
const PRESET_EXTENSION_PATH = '/api/presets/extension';
const PRESET_STATE_GET_PATH = '/api/presets/state/get';
const PRESET_LIST_PATH = '/api/presets/list';
const THEME_GET_PATH = '/api/themes/get';
const THEME_LIST_PATH = '/api/themes/list';

function normalizePresetReadApiId(apiId) {
    const normalized = String(apiId || '').trim();
    if (!normalized) {
        return '';
    }
    return normalized === 'koboldhorde' ? 'kobold' : normalized;
}

/**
 * Invalidates in-flight resource reads for specific preset documents and their
 * extension/state reads without aborting unrelated presets or API categories.
 *
 * @param {string} apiId
 * @param {string | string[]} names
 */
export function invalidatePresetResourceReads(apiId, names = []) {
    const normalizedApiId = normalizePresetReadApiId(apiId);
    const targets = new Set(
        (Array.isArray(names) ? names : [names])
            .map((name) => String(name || '').trim())
            .filter(Boolean),
    );
    if (!normalizedApiId || targets.size === 0) {
        return;
    }
    invalidateResourceReadsWhere((url) => {
        let queryStart = -1;
        if (url.startsWith(`${PRESET_ENVELOPE_PATH}?`)) {
            queryStart = PRESET_ENVELOPE_PATH.length + 1;
        } else if (url.startsWith(`${PRESET_EXTENSION_PATH}?`)) {
            queryStart = PRESET_EXTENSION_PATH.length + 1;
        } else if (url.startsWith(`${PRESET_STATE_GET_PATH}?`)) {
            queryStart = PRESET_STATE_GET_PATH.length + 1;
        } else {
            return false;
        }
        const query = new URLSearchParams(url.slice(queryStart));
        if (normalizePresetReadApiId(query.get('apiId')) !== normalizedApiId) {
            return false;
        }
        return targets.has(String(query.get('name') || '').trim());
    });
}

/**
 * Invalidates in-flight `/api/presets/list` reads for one preset API category
 * (or all categories when `apiId` is omitted).
 *
 * @param {string} [apiId]
 */
export function invalidatePresetListResourceReads(apiId = '') {
    const normalizedApiId = normalizePresetReadApiId(apiId);
    if (!normalizedApiId) {
        invalidateResourceReadsByPrefix(`${PRESET_LIST_PATH}?`);
        return;
    }
    invalidateResourceReadsWhere((url) => {
        if (!url.startsWith(`${PRESET_LIST_PATH}?`)) {
            return false;
        }
        const query = new URLSearchParams(url.slice(PRESET_LIST_PATH.length + 1));
        return normalizePresetReadApiId(query.get('apiId')) === normalizedApiId;
    });
}

/**
 * Invalidates in-flight `/api/themes/` resource reads.
 * When `names` is provided, only matching `/api/themes/get` reads are aborted
 * (plus `/api/themes/list` when `includeList` is true). When `names` is omitted,
 * all `/api/themes/` reads are invalidated.
 *
 * @param {string | string[] | null} [names]
 * @param {{ includeList?: boolean }} [options]
 */
export function invalidateThemeResourceReads(names = null, { includeList = true } = {}) {
    if (names === null || names === undefined) {
        invalidateResourceReadsByPrefix('/api/themes/');
        return;
    }
    const targets = new Set(
        (Array.isArray(names) ? names : [names])
            .map((name) => String(name || '').trim())
            .filter(Boolean),
    );
    if (targets.size > 0) {
        invalidateResourceReadsWhere((url) => {
            if (!url.startsWith(`${THEME_GET_PATH}?`)) {
                return false;
            }
            const query = new URLSearchParams(url.slice(THEME_GET_PATH.length + 1));
            return targets.has(String(query.get('name') || '').trim());
        });
    }
    if (includeList) {
        invalidateResourceReadsByPrefix(`${THEME_LIST_PATH}?`);
    }
}
