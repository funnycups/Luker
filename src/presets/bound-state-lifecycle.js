import {
    isBoundPresetStateKeyForAvatar,
    rewriteBoundPresetStateKeyAvatar,
} from '../../public/scripts/lib/bound-preset-state-key.js';
import { ConflictError, UnreadableResourceError } from '../storage/errors.js';
import { cloneJsonRecord } from '../storage/json-utils.js';
import { PRESET_FOLDER_BY_API_ID } from '../storage/repositories/preset-repo.js';

const DISTINCT_PRESET_API_IDS = Object.freeze((() => {
    const seenDirKeys = new Set();
    const apiIds = [];
    for (const [apiId, dirKey] of Object.entries(PRESET_FOLDER_BY_API_ID)) {
        if (seenDirKeys.has(dirKey)) {
            continue;
        }
        seenDirKeys.add(dirKey);
        apiIds.push(apiId);
    }
    return apiIds;
})());

/**
 * Collects every character-bound preset state sidecar owned by `avatar`
 * across all preset categories.
 *
 * @param {import('../storage/repositories/preset-repo.js').PresetRepo} presetRepo
 * @param {string} handle
 * @param {string} avatar
 * @param {{ allowUnreadable?: boolean }} [options]
 * @returns {Promise<Array<{ apiId: string, name: string, states: Record<string, any>, hasUnreadable?: boolean }>>}
 */
export async function collectCharacterBoundPresetStates(presetRepo, handle, avatar, { allowUnreadable = false } = {}) {
    const trimmedAvatar = String(avatar ?? '').trim();
    if (!trimmedAvatar) {
        return [];
    }

    const snapshots = [];
    for (const apiId of DISTINCT_PRESET_API_IDS) {
        const records = await presetRepo.listStateRecords(handle, apiId);
        /** @type {Map<string, string[]>} */
        const namespacesByKey = new Map();
        for (const rec of records) {
            if (!rec?.name || !rec?.namespace) {
                continue;
            }
            if (!isBoundPresetStateKeyForAvatar(rec.name, trimmedAvatar)) {
                continue;
            }
            let list = namespacesByKey.get(rec.name);
            if (!list) {
                list = [];
                namespacesByKey.set(rec.name, list);
            }
            list.push(rec.namespace);
        }

        for (const [key, namespaces] of namespacesByKey.entries()) {
            const states = {};
            let hasUnreadable = false;
            for (const ns of namespaces) {
                try {
                    const doc = await presetRepo.getState(handle, apiId, key, ns);
                    if (doc !== null && doc !== undefined) {
                        states[ns] = cloneJsonRecord(doc);
                    }
                } catch (err) {
                    if (err?.code === 'PRESET_DOCUMENT_INVALID' || err instanceof UnreadableResourceError) {
                        if (allowUnreadable) {
                            console.warn(`[presets] skipping unreadable character-bound preset state ${apiId}/${key} [${ns}]:`, err.message);
                            hasUnreadable = true;
                            continue;
                        }
                        throw err;
                    }
                    throw err;
                }
            }
            if (Object.keys(states).length > 0 || hasUnreadable) {
                snapshots.push({ apiId, name: key, states, ...(hasUnreadable ? { hasUnreadable: true } : {}) });
            }
        }
    }

    return snapshots;
}

/**
 * Builds an atomic rename plan for all character-bound preset state sidecars
 * owned by `oldAvatar`, checking for target namespace collisions before any write.
 *
 * @param {import('../storage/repositories/preset-repo.js').PresetRepo} presetRepo
 * @param {string} handle
 * @param {string} oldAvatar
 * @param {string} newAvatar
 * @returns {Promise<Array<{ apiId: string, oldKey: string, newKey: string, states: Record<string, any> }>>}
 */
export async function planCharacterBoundPresetStateRename(presetRepo, handle, oldAvatar, newAvatar) {
    const fromAvatar = String(oldAvatar ?? '').trim();
    const toAvatar = String(newAvatar ?? '').trim();
    if (!fromAvatar || !toAvatar || fromAvatar === toAvatar) {
        return [];
    }

    const existing = await collectCharacterBoundPresetStates(presetRepo, handle, fromAvatar);
    const plans = [];
    for (const entry of existing) {
        const newKey = rewriteBoundPresetStateKeyAvatar(entry.name, fromAvatar, toAvatar);
        if (!newKey || newKey === entry.name) {
            continue;
        }
        for (const ns of Object.keys(entry.states)) {
            if ((await presetRepo.getState(handle, entry.apiId, newKey, ns)) != null) {
                throw new ConflictError('preset_state_rename_collision', { newName: newKey, namespace: ns });
            }
        }
        plans.push({
            apiId: entry.apiId,
            oldKey: entry.name,
            newKey,
            states: entry.states,
        });
    }
    return plans;
}
