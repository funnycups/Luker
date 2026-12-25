import { getRequestHeaders } from '../script.js';
import {
    invalidatePresetListResourceReads,
    invalidatePresetResourceReads,
} from './lib/preset-resource-invalidation.js';
import { clearPresetDeleted } from './util/preset-hydration.js';

/**
 * Saves a preset to the server with a full write.
 *
 * @param {object} options
 * @param {string} options.apiId
 * @param {string} options.name
 * @param {object} options.preset
 * @returns {Promise<{ ok: boolean, response: Response, data: any, mode: 'full', operations: [] }>}
 */
export async function persistPreset(options) {
    const apiId = String(options?.apiId || '').trim();
    const name = String(options?.name || '').trim();
    const preset = options?.preset && typeof options.preset === 'object' && !Array.isArray(options.preset)
        ? options.preset
        : {};

    const response = await fetch('/api/presets/save', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ apiId, name, preset }),
    });

    const data = response.ok ? await response.json() : null;
    if (response.ok) {
        const savedName = data?.name || name;
        clearPresetDeleted(apiId, savedName);
        const namesToInvalidate = savedName && savedName !== name ? [name, savedName] : [savedName || name];
        invalidatePresetResourceReads(apiId, namesToInvalidate);
        if (options?.invalidateList || (savedName && savedName !== name)) {
            invalidatePresetListResourceReads(apiId);
        }
    }
    return {
        ok: response.ok,
        response,
        data,
        mode: 'full',
        operations: [],
    };
}
