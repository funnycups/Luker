import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from './concurrent-map.js';
import { findCanonicalNameInList } from './lookup-name.js';
import { cloneLazyPresetArray, installLazyPresetSlots, peekPresetSlot } from './lazy-preset-slots.js';

const presetApplicationPromises = new Map();

function normalizeTrackedPresetApiId(apiId) {
    const key = String(apiId || '').trim();
    return key === 'koboldhorde' ? 'kobold' : key;
}

/**
 * Registers the active async preset application promise for an API so callers
 * such as `PresetManager.selectPreset()` can await hydration and UI updates.
 *
 * @param {string} apiId
 * @param {Promise<any>} promise
 * @returns {Promise<any>}
 */
export function trackPresetApplication(apiId, promise) {
    const key = normalizeTrackedPresetApiId(apiId);
    const tracked = Promise.resolve(promise);
    if (!key) {
        return tracked;
    }
    presetApplicationPromises.set(key, tracked);
    const cleanup = () => {
        if (presetApplicationPromises.get(key) === tracked) {
            presetApplicationPromises.delete(key);
        }
    };
    tracked.then(cleanup, cleanup);
    return tracked;
}

/**
 * Returns the currently pending preset application promise for an API, or an
 * already-resolved promise when idle.
 *
 * @param {string} apiId
 * @returns {Promise<any>}
 */
export function getTrackedPresetApplicationPromise(apiId) {
    const key = normalizeTrackedPresetApiId(apiId);
    if (!key) {
        return Promise.resolve();
    }
    return presetApplicationPromises.get(key) ?? Promise.resolve();
}

/**
 * Hydrates only `{ _summary: true }` placeholder entries in a template list in
 * place without re-fetching already-hydrated entries or overwriting concurrent
 * user edits.
 *
 * @param {object[]} list
 * @param {{ readDocument: (name: string, options?: { signal?: AbortSignal }) => Promise<any>, concurrency?: number, signal?: AbortSignal }} options
 * @returns {Promise<void>}
 */
export async function hydrateSummaryTemplateList(
    list,
    { readDocument, concurrency = BULK_RESOURCE_READ_CONCURRENCY, signal } = {},
) {
    if (!Array.isArray(list) || typeof readDocument !== 'function') {
        return;
    }

    const pendingNames = [];
    const seen = new Set();
    for (const entry of list) {
        if (entry && typeof entry === 'object' && entry._summary === true && typeof entry.name === 'string' && entry.name && !seen.has(entry.name)) {
            seen.add(entry.name);
            pendingNames.push(entry.name);
        }
    }

    if (pendingNames.length === 0) {
        return;
    }

    const fetchedEntries = await mapWithConcurrency(pendingNames, concurrency, async (name, _index, itemSignal) => {
        try {
            const doc = await readDocument(name, { signal: itemSignal });
            if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
                return null;
            }
            const stamped = typeof doc.name === 'string' && doc.name ? doc : { ...doc, name };
            return { name, doc: stamped };
        } catch (error) {
            if (error?.status === 404 || error?.status === 422) {
                return null;
            }
            throw error;
        }
    }, { signal, abortOnError: true });

    const byName = new Map();
    for (const entry of fetchedEntries) {
        if (entry) {
            byName.set(entry.name, entry.doc);
        }
    }

    for (let index = 0; index < list.length; index += 1) {
        const current = list[index];
        if (current && typeof current === 'object' && current._summary === true && byName.has(current.name)) {
            list[index] = byName.get(current.name);
        }
    }
}

export function normalizePresetNameIndexMap(presetNames) {
    if (Array.isArray(presetNames)) {
        return presetNames.reduce((acc, name, index) => {
            const presetName = String(name ?? '').trim();
            if (presetName) {
                acc[presetName] = index;
            }
            return acc;
        }, {});
    }

    if (presetNames && typeof presetNames === 'object') {
        return Object.entries(presetNames).reduce((acc, [name, index]) => {
            const presetName = String(name ?? '').trim();
            const presetIndex = Number(index);
            if (presetName && Number.isInteger(presetIndex) && presetIndex >= 0) {
                acc[presetName] = presetIndex;
            }
            return acc;
        }, {});
    }

    return {};
}

export function listHydratedIndexedPresetNames(nameMap, bodies) {
    if (!nameMap || typeof nameMap !== 'object' || !Array.isArray(bodies)) {
        return [];
    }
    const hydrated = [];
    for (const [name, index] of Object.entries(nameMap)) {
        const body = peekPresetSlot(bodies, index);
        if (name && body && typeof body === 'object') {
            hydrated.push(name);
        }
    }
    return hydrated;
}

export function hydrateIndexedPresetEntries({
    currentNames,
    currentBodies,
    nextNamesInput,
    nextBodiesInput,
    preserveExisting = false,
    lazy = null,
} = {}) {
    const existingByName = new Map();
    if (preserveExisting && currentNames && typeof currentNames === 'object' && Array.isArray(currentBodies)) {
        for (const [name, index] of Object.entries(currentNames)) {
            const existing = peekPresetSlot(currentBodies, index);
            if (name && existing && typeof existing === 'object') {
                existingByName.set(name, existing);
            }
        }
    }

    const names = normalizePresetNameIndexMap(nextNamesInput ?? currentNames);
    const nameAtIndex = new Map();
    for (const [name, index] of Object.entries(names)) {
        nameAtIndex.set(index, name);
    }

    const bodies = Array.isArray(nextBodiesInput)
        ? nextBodiesInput.map((item, index) => {
            if (preserveExisting) {
                const candidate = Array.isArray(nextNamesInput)
                    ? String(nextNamesInput[index] ?? '').trim()
                    : nameAtIndex.get(index);
                if (candidate && existingByName.has(candidate)) {
                    return existingByName.get(candidate);
                }
            }
            if (typeof item === 'string') {
                return JSON.parse(item);
            }
            if (item && typeof item === 'object' && !Array.isArray(item)) {
                return item;
            }
            return null;
        })
        : [];

    if (preserveExisting) {
        for (const [name, existingBody] of existingByName.entries()) {
            if (!(name in names)) {
                bodies.push(existingBody);
                names[name] = bodies.length - 1;
                nameAtIndex.set(bodies.length - 1, name);
            }
        }
    }

    if (lazy?.apiId) {
        installLazyPresetSlots(bodies, {
            apiId: lazy.apiId,
            nameForIndex: (index) => nameAtIndex.get(index) ?? '',
            ...(typeof lazy.loadSync === 'function' ? { loadSync: lazy.loadSync } : {}),
        });
    }

    return { names, bodies };
}

export function listHydratedOrderedPresetNames(names, bodies) {
    if (!Array.isArray(names) || !Array.isArray(bodies)) {
        return [];
    }
    const hydrated = [];
    for (let index = 0; index < names.length; index += 1) {
        const name = names[index];
        const body = peekPresetSlot(bodies, index);
        if (typeof name === 'string' && name && body && typeof body === 'object') {
            hydrated.push(name);
        }
    }
    return hydrated;
}

export function hydrateOrderedPresetEntries({
    currentNames,
    currentBodies,
    nextNamesInput,
    nextBodiesInput,
    preserveExisting = false,
    lazy = null,
} = {}) {
    const existingByName = new Map();
    if (preserveExisting && Array.isArray(currentNames) && Array.isArray(currentBodies)) {
        for (let index = 0; index < currentNames.length; index += 1) {
            const name = currentNames[index];
            const existing = peekPresetSlot(currentBodies, index);
            if (typeof name === 'string' && name && existing && typeof existing === 'object') {
                existingByName.set(name, existing);
            }
        }
    }

    const names = Array.isArray(nextNamesInput) ? [...nextNamesInput] : [];
    const bodies = Array.isArray(nextBodiesInput)
        ? nextBodiesInput.map((item, index) => {
            if (preserveExisting) {
                const name = names[index];
                if (typeof name === 'string' && name && existingByName.has(name)) {
                    return existingByName.get(name);
                }
            }
            if (typeof item === 'string') {
                return JSON.parse(item);
            }
            if (item && typeof item === 'object' && !Array.isArray(item)) {
                return item;
            }
            return null;
        })
        : [];

    if (preserveExisting) {
        const presentNames = new Set(names);
        for (const [name, existingBody] of existingByName.entries()) {
            if (!presentNames.has(name)) {
                names.push(name);
                bodies.push(existingBody);
                presentNames.add(name);
            }
        }
    }

    if (lazy?.apiId) {
        installLazyPresetSlots(bodies, {
            apiId: lazy.apiId,
            nameForIndex: (index) => names[index] ?? '',
            ...(typeof lazy.loadSync === 'function' ? { loadSync: lazy.loadSync } : {}),
        });
    }

    return { names, bodies };
}

/**
 * Synthesizes the public `getPresetList()` view for an active card-bound
 * preset without mutating the underlying raw preset collections.
 *
 * When the active card-bound preset shares a name with a global preset, the
 * active card-bound body shadows that slot (whether the global slot is null or
 * already hydrated) so callers always read the currently active preset body
 * consistently before and after background preload.
 *
 * @param {{ presets: any[], preset_names: Record<string, number>, settings: object }} raw
 * @param {{ name?: string, body?: object } | null | undefined} ghost
 * @returns {{ presets: any[], preset_names: Record<string, number>, settings: object }}
 */
export function synthesizeCardBoundPresetList(raw, ghost) {
    if (!ghost?.name || !ghost?.body || !raw?.preset_names || !Array.isArray(raw?.presets)) {
        return raw;
    }

    if (Object.prototype.hasOwnProperty.call(raw.preset_names, ghost.name)) {
        const existingIndex = raw.preset_names[ghost.name];
        if (Number.isInteger(existingIndex) && existingIndex >= 0 && existingIndex < raw.presets.length) {
            const nextPresets = cloneLazyPresetArray(raw.presets, {
                replaceAt: { index: existingIndex, value: ghost.body },
            });
            return {
                presets: nextPresets,
                preset_names: { ...raw.preset_names },
                settings: raw.settings,
            };
        }
    }

    const synthIndex = raw.presets.length;
    return {
        presets: cloneLazyPresetArray(raw.presets, { append: ghost.body, hasAppend: true }),
        preset_names: { ...raw.preset_names, [ghost.name]: synthIndex },
        settings: raw.settings,
    };
}

/**
 * Looks up a preset body directly in a raw `{ presets, preset_names }` store,
 * bypassing active card-bound ghost synthesis.
 *
 * @param {{ presets?: any[], preset_names?: string[] | Record<string, number> } | null | undefined} raw
 * @param {string} name
 * @returns {any | null}
 */
export function lookupPresetInRawList(raw, name) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed || !raw || !Array.isArray(raw.presets) || !raw.preset_names) {
        return null;
    }

    if (Array.isArray(raw.preset_names)) {
        const canonical = findCanonicalNameInList(raw.preset_names, trimmed) || trimmed;
        const index = raw.preset_names.indexOf(canonical);
        return index !== -1 ? (raw.presets[index] ?? null) : null;
    }

    const canonical = findCanonicalNameInList(Object.keys(raw.preset_names), trimmed) || trimmed;
    const index = Object.prototype.hasOwnProperty.call(raw.preset_names, canonical)
        ? raw.preset_names[canonical]
        : undefined;
    return Number.isInteger(index) ? (raw.presets[index] ?? null) : null;
}
