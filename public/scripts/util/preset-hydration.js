import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from './concurrent-map.js';
import { findCanonicalNameInList } from './lookup-name.js';
import { cloneLazyPresetArray, installLazyPresetSlots, peekPresetSlot } from './lazy-preset-slots.js';

const presetApplicationPromises = new Map();
/** @type {Map<string, Set<string>>} */
const deletedPresetTombstonesByApi = new Map();

function normalizeTrackedPresetApiId(apiId) {
    const key = String(apiId || '').trim();
    return key === 'koboldhorde' ? 'kobold' : key;
}

/**
 * Records a locally deleted (or renamed-away) preset name for an API so that
 * an in-flight background preload snapshot cannot resurrect it during
 * `preserveExisting` hydration.
 *
 * @param {string} apiId
 * @param {string} name
 */
export function markPresetDeleted(apiId, name) {
    const key = normalizeTrackedPresetApiId(apiId);
    const presetName = String(name ?? '');
    if (!key || !presetName.trim()) {
        return;
    }
    let set = deletedPresetTombstonesByApi.get(key);
    if (!set) {
        set = new Set();
        deletedPresetTombstonesByApi.set(key, set);
    }
    set.add(presetName);
}

/**
 * Clears a deleted-preset tombstone when a preset of the same name is created,
 * renamed into, or restored from trash.
 *
 * @param {string} apiId
 * @param {string} name
 */
export function clearPresetDeleted(apiId, name) {
    const key = normalizeTrackedPresetApiId(apiId);
    const presetName = String(name ?? '');
    if (!key || !presetName.trim()) {
        return;
    }
    const set = deletedPresetTombstonesByApi.get(key);
    if (!set) {
        return;
    }
    set.delete(presetName);
    if (set.size === 0) {
        deletedPresetTombstonesByApi.delete(key);
    }
}

/**
 * Clears all deleted-preset tombstones for an API (e.g. on an authoritative
 * full settings reload with `preserveExisting: false`).
 *
 * @param {string} apiId
 */
export function clearDeletedPresetTombstones(apiId) {
    const key = normalizeTrackedPresetApiId(apiId);
    if (!key) {
        return;
    }
    deletedPresetTombstonesByApi.delete(key);
}

/**
 * Returns a snapshot of currently tombstoned preset names for an API.
 *
 * @param {string} apiId
 * @returns {Set<string>}
 */
export function getDeletedPresetNames(apiId) {
    const key = normalizeTrackedPresetApiId(apiId);
    const set = key ? deletedPresetTombstonesByApi.get(key) : null;
    return set ? new Set(set) : new Set();
}

function buildEffectiveDeletedSet(apiId, currentNameSet, explicitDeletedNames) {
    const effective = new Set();
    const key = normalizeTrackedPresetApiId(apiId);
    const tombstones = key ? deletedPresetTombstonesByApi.get(key) : null;
    if (tombstones) {
        for (const name of Array.from(tombstones)) {
            if (currentNameSet && currentNameSet.has(name)) {
                // Restored or re-created locally (e.g. undo toast) — no longer deleted.
                tombstones.delete(name);
            } else {
                effective.add(name);
            }
        }
        if (tombstones.size === 0) {
            deletedPresetTombstonesByApi.delete(key);
        }
    }
    if (explicitDeletedNames) {
        for (const name of explicitDeletedNames) {
            const raw = String(name ?? '');
            if (raw.trim()) {
                effective.add(raw);
            }
        }
    }
    return effective;
}

function parsePresetBodyItem(item) {
    if (typeof item === 'string') {
        return JSON.parse(item);
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
        return item;
    }
    return null;
}

/**
 * Re-synchronizes `<option value="N">` indices in an indexed preset `<select>`
 * after `hydrateIndexedPresetEntries` compacts or reorders the preset array,
 * preserving the currently selected preset by name without firing `change`.
 *
 * @param {HTMLSelectElement | null | undefined} selectElement
 * @param {Record<string, number> | null | undefined} nameIndexMap
 * @param {{
 *   skipOption?: (option: HTMLOptionElement) => boolean,
 *   skipSelectedRestore?: boolean,
 * }} [options]
 * @returns {string | null} Updated selected value if remapped, otherwise null
 */
export function syncIndexedPresetSelectOptionValues(selectElement, nameIndexMap, {
    skipOption = null,
    skipSelectedRestore = false,
} = {}) {
    if (!selectElement || !nameIndexMap || typeof nameIndexMap !== 'object') {
        return null;
    }
    const options = Array.from(selectElement.querySelectorAll('option'));
    if (options.length === 0) {
        return null;
    }

    const isSkipped = (opt) => Boolean(
        opt.dataset?.presetGroupHeader === 'true'
        || opt.getAttribute?.('data-luker-char-bound') === '1'
        || (typeof skipOption === 'function' && skipOption(opt)),
    );

    const resolveOptionPresetName = (opt) => {
        const rawText = String(opt?.textContent || '');
        if (Object.prototype.hasOwnProperty.call(nameIndexMap, rawText)) {
            return rawText;
        }
        return rawText.replace(/^[\u00A0]+/, '').trim();
    };

    const selectedOption = selectElement.selectedOptions?.[0]
        ?? options.find((opt) => opt.selected)
        ?? null;
    const selectedNameBefore = (!skipSelectedRestore && selectedOption && !isSkipped(selectedOption))
        ? resolveOptionPresetName(selectedOption)
        : '';

    let remappedSelectedOption = null;
    for (const option of options) {
        if (isSkipped(option)) {
            continue;
        }
        const optionName = resolveOptionPresetName(option);
        const nextIndex = nameIndexMap[optionName];
        if (Number.isInteger(nextIndex)) {
            const nextValue = String(nextIndex);
            if (option.value !== nextValue) {
                option.value = nextValue;
            }
            if (selectedNameBefore && optionName === selectedNameBefore) {
                remappedSelectedOption = option;
            }
        }
    }

    if (selectedNameBefore) {
        const updatedIndex = nameIndexMap[selectedNameBefore];
        if (Number.isInteger(updatedIndex)) {
            const nextValue = String(updatedIndex);
            if (selectElement.value !== nextValue) {
                selectElement.value = nextValue;
            }
            if (remappedSelectedOption && !remappedSelectedOption.selected) {
                remappedSelectedOption.selected = true;
            }
            return nextValue;
        }
    }
    return null;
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
            const presetName = String(name ?? '');
            if (presetName.trim()) {
                acc[presetName] = index;
            }
            return acc;
        }, {});
    }

    if (presetNames && typeof presetNames === 'object') {
        return Object.entries(presetNames).reduce((acc, [name, index]) => {
            const presetName = String(name ?? '');
            const presetIndex = Number(index);
            if (presetName.trim() && Number.isInteger(presetIndex) && presetIndex >= 0) {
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
    apiId = lazy?.apiId,
    deletedNames = null,
} = {}) {
    const resolvedApiId = normalizeTrackedPresetApiId(apiId);
    if (!preserveExisting && resolvedApiId) {
        clearDeletedPresetTombstones(resolvedApiId);
    }

    const currentNameSet = new Set();
    const currentOrderedNames = [];
    const existingByName = new Map();
    if (preserveExisting && currentNames && typeof currentNames === 'object' && Array.isArray(currentBodies)) {
        const currentSorted = Object.entries(currentNames)
            .map(([rawName, rawIdx]) => [String(rawName ?? ''), Number(rawIdx)])
            .filter(([name, idx]) => Boolean(name.trim()) && Number.isInteger(idx) && idx >= 0)
            .sort((a, b) => a[1] - b[1]);
        for (const [name, index] of currentSorted) {
            if (!currentNameSet.has(name)) {
                currentNameSet.add(name);
                currentOrderedNames.push(name);
            }
            const existing = peekPresetSlot(currentBodies, index);
            if (existing && typeof existing === 'object') {
                existingByName.set(name, existing);
            }
        }
    }

    const deletedSet = preserveExisting
        ? buildEffectiveDeletedSet(resolvedApiId, currentNameSet, deletedNames)
        : new Set();

    const rawNamesMap = normalizePresetNameIndexMap(nextNamesInput ?? currentNames);
    const hasBodiesInput = Array.isArray(nextBodiesInput);
    const hasPreservedMissingNames = preserveExisting && currentOrderedNames.some(
        (name) => !deletedSet.has(name) && !Object.prototype.hasOwnProperty.call(rawNamesMap, name),
    );
    const shouldPopulateBodies = hasBodiesInput || (preserveExisting && (existingByName.size > 0 || (hasPreservedMissingNames && Array.isArray(currentBodies) && currentBodies.length > 0)));
    const names = {};
    const nameAtIndex = new Map();
    const bodies = [];

    if (deletedSet.size === 0 && !shouldPopulateBodies) {
        Object.assign(names, rawNamesMap);
        for (const [name, index] of Object.entries(names)) {
            nameAtIndex.set(index, name);
        }
    } else if (deletedSet.size === 0 && hasBodiesInput) {
        Object.assign(names, rawNamesMap);
        for (const [name, index] of Object.entries(names)) {
            nameAtIndex.set(index, name);
        }
        for (let index = 0; index < nextBodiesInput.length; index += 1) {
            if (preserveExisting) {
                const candidate = Array.isArray(nextNamesInput)
                    ? String(nextNamesInput[index] ?? '')
                    : nameAtIndex.get(index);
                if (candidate && existingByName.has(candidate)) {
                    bodies.push(existingByName.get(candidate));
                    continue;
                }
            }
            bodies.push(parsePresetBodyItem(nextBodiesInput[index]));
        }
    } else {
        const sortedEntries = Object.entries(rawNamesMap).sort((a, b) => a[1] - b[1]);
        for (const [name, rawIndex] of sortedEntries) {
            if (deletedSet.has(name)) {
                continue;
            }
            const nextIndex = shouldPopulateBodies ? bodies.length : Object.keys(names).length;
            names[name] = nextIndex;
            nameAtIndex.set(nextIndex, name);
            if (shouldPopulateBodies) {
                if (preserveExisting && existingByName.has(name)) {
                    bodies.push(existingByName.get(name));
                } else if (hasBodiesInput) {
                    bodies.push(parsePresetBodyItem(nextBodiesInput[rawIndex]));
                } else {
                    bodies.push(null);
                }
            }
        }
    }

    if (preserveExisting) {
        for (const name of currentOrderedNames) {
            if (deletedSet.has(name) || name in names) {
                continue;
            }
            if (shouldPopulateBodies) {
                bodies.push(existingByName.has(name) ? existingByName.get(name) : null);
                names[name] = bodies.length - 1;
                nameAtIndex.set(bodies.length - 1, name);
            } else {
                const nextIndex = Object.keys(names).length;
                names[name] = nextIndex;
                nameAtIndex.set(nextIndex, name);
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
    apiId = lazy?.apiId,
    deletedNames = null,
} = {}) {
    const resolvedApiId = normalizeTrackedPresetApiId(apiId);
    if (!preserveExisting && resolvedApiId) {
        clearDeletedPresetTombstones(resolvedApiId);
    }

    const currentNameSet = new Set();
    const currentOrderedNames = [];
    const existingByName = new Map();
    if (preserveExisting && Array.isArray(currentNames) && Array.isArray(currentBodies)) {
        for (let index = 0; index < currentNames.length; index += 1) {
            const name = currentNames[index];
            if (typeof name !== 'string' || !name.trim()) {
                continue;
            }
            if (!currentNameSet.has(name)) {
                currentNameSet.add(name);
                currentOrderedNames.push(name);
            }
            const existing = peekPresetSlot(currentBodies, index);
            if (existing && typeof existing === 'object') {
                existingByName.set(name, existing);
            }
        }
    }

    const deletedSet = preserveExisting
        ? buildEffectiveDeletedSet(resolvedApiId, currentNameSet, deletedNames)
        : new Set();

    const rawNames = Array.isArray(nextNamesInput) ? nextNamesInput : [];
    const rawNameSet = new Set(rawNames);
    const hasBodiesInput = Array.isArray(nextBodiesInput);
    const hasPreservedMissingNames = preserveExisting && currentOrderedNames.some(
        (name) => !deletedSet.has(name) && !rawNameSet.has(name),
    );
    const shouldPopulateBodies = hasBodiesInput || (preserveExisting && (existingByName.size > 0 || (hasPreservedMissingNames && Array.isArray(currentBodies) && currentBodies.length > 0)));
    const names = [];
    const bodies = [];

    for (let index = 0; index < rawNames.length; index += 1) {
        const name = rawNames[index];
        if (typeof name === 'string' && name.trim() && deletedSet.has(name)) {
            continue;
        }
        names.push(name);
        if (shouldPopulateBodies) {
            if (preserveExisting && typeof name === 'string' && name && existingByName.has(name)) {
                bodies.push(existingByName.get(name));
            } else if (hasBodiesInput) {
                bodies.push(parsePresetBodyItem(nextBodiesInput[index]));
            } else {
                bodies.push(null);
            }
        }
    }

    if (preserveExisting) {
        const presentNames = new Set(names);
        for (const name of currentOrderedNames) {
            if (deletedSet.has(name) || presentNames.has(name)) {
                continue;
            }
            names.push(name);
            if (shouldPopulateBodies) {
                bodies.push(existingByName.has(name) ? existingByName.get(name) : null);
            }
            presentNames.add(name);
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
