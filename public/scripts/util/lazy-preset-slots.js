// SPDX-License-Identifier: AGPL-3.0-or-later
import { getCachedResourceAccount } from '../resource-read.js';

/** @type {WeakMap<any[], { apiId: string, loadSync: (apiId: string, name: string) => any, slots: Map<number, string>, layoutVersion: number }>} */
const lazyArrayMeta = new WeakMap();

/**
 * Replaces an array index with a plain writable/enumerable/configurable data
 * property and marks that index as hydrated.
 *
 * @param {any[]} bodies
 * @param {number} index
 * @param {any} value
 */
export function setPresetSlotHydrated(bodies, index, value) {
    if (!Array.isArray(bodies) || !Number.isInteger(index) || index < 0) {
        return;
    }
    const meta = lazyArrayMeta.get(bodies);
    if (meta) {
        meta.slots.delete(index);
    }
    Object.defineProperty(bodies, index, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

/**
 * Reads a preset slot without invoking lazy hydration getters.
 * Returns `null` when the slot is still unhydrated.
 *
 * @param {any[]} bodies
 * @param {number} index
 * @returns {any}
 */
export function peekPresetSlot(bodies, index) {
    if (!Array.isArray(bodies) || !Number.isInteger(index) || index < 0 || index >= bodies.length) {
        return undefined;
    }
    const meta = lazyArrayMeta.get(bodies);
    if (meta?.slots.has(index)) {
        return null;
    }
    return bodies[index];
}

/**
 * Returns whether an array currently carries any unhydrated lazy preset slots.
 * Allows hot-path serializers to skip per-index WeakMap lookups on ordinary arrays.
 *
 * @param {unknown} bodies
 * @returns {boolean}
 */
export function hasLazyPresetSlots(bodies) {
    if (!Array.isArray(bodies)) {
        return false;
    }
    const meta = lazyArrayMeta.get(bodies);
    return Boolean(meta && meta.slots.size > 0);
}

/**
 * Returns the preset name of an unhydrated lazy slot without triggering
 * synchronous hydration, or `null` when the slot is already hydrated or the
 * array does not carry lazy preset slots.
 *
 * @param {any[]} bodies
 * @param {number} index
 * @returns {string | null}
 */
export function getLazyPresetSlotName(bodies, index) {
    if (!Array.isArray(bodies) || !Number.isInteger(index) || index < 0) {
        return null;
    }
    const meta = lazyArrayMeta.get(bodies);
    if (!meta || !meta.slots.has(index)) {
        return null;
    }
    return meta.slots.get(index) ?? null;
}

/**
 * Synchronously fetches a single preset document via XHR (`async = false`) to
 * preserve compatibility with synchronous preset array contracts when a caller
 * reads an unselected preset before any async hydration ran.
 *
 * @param {string} apiId
 * @param {string} name
 * @param {{ getAccount?: () => string | null, XMLHttpRequestCtor?: typeof XMLHttpRequest }} [options]
 * @returns {object | null}
 */
export function readPresetDocumentSync(apiId, name, {
    getAccount = getCachedResourceAccount,
    XMLHttpRequestCtor = globalThis.XMLHttpRequest,
} = {}) {
    const presetName = String(name ?? '');
    if (!presetName.trim() || !apiId) {
        return null;
    }
    const account = typeof getAccount === 'function' ? getAccount() : null;
    if (!account || typeof XMLHttpRequestCtor !== 'function') {
        return null;
    }

    const params = new URLSearchParams({ account, apiId: String(apiId), name: presetName });
    const url = `/api/presets/get?${params.toString()}`;
    const xhr = new XMLHttpRequestCtor();
    xhr.open('GET', url, false);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.send();

    if (xhr.status === 404) {
        return null;
    }
    if (xhr.status < 200 || xhr.status >= 300) {
        const error = new Error(`Preset sync read failed for "${apiId}/${presetName}" with HTTP ${xhr.status}`);
        console.error('[lazy-preset-slots]', error);
        throw error;
    }

    let parsed;
    try {
        parsed = JSON.parse(xhr.responseText);
    } catch (parseError) {
        const error = new Error(`Preset sync read returned invalid JSON for "${apiId}/${presetName}": ${parseError.message}`);
        console.error('[lazy-preset-slots]', error);
        throw error;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const error = new Error(`Preset sync read payload for "${apiId}/${presetName}" is not a JSON object`);
        console.error('[lazy-preset-slots]', error);
        throw error;
    }
    return parsed;
}

function defineLazySlot(bodies, meta, index, presetName, resolveValue = null) {
    meta.slots.set(index, presetName);
    Object.defineProperty(bodies, index, {
        enumerable: true,
        configurable: true,
        get() {
            const loaded = typeof resolveValue === 'function'
                ? resolveValue(index, presetName)
                : meta.loadSync(meta.apiId, presetName);
            if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
                setPresetSlotHydrated(bodies, index, loaded);
                return loaded;
            }
            return null;
        },
        set(nextValue) {
            setPresetSlotHydrated(bodies, index, nextValue);
        },
    });
}

/**
 * Installs lazy per-index accessors on unhydrated (`null`/`undefined`) slots
 * of a real preset `Array`. Accessing an unhydrated slot hydrates it once via
 * `loadSync(apiId, presetName)` and replaces the slot with a plain data
 * property; assigning to the slot (e.g. from async hydration) replaces it
 * without calling `loadSync`.
 *
 * @param {any[]} bodies
 * @param {{ apiId: string, nameForIndex: (index: number) => string, loadSync?: (apiId: string, name: string) => any }} options
 * @returns {any[]}
 */
export function installLazyPresetSlots(bodies, {
    apiId,
    nameForIndex,
    loadSync = readPresetDocumentSync,
} = {}) {
    if (!Array.isArray(bodies) || !apiId || typeof nameForIndex !== 'function' || typeof loadSync !== 'function') {
        return bodies;
    }

    const slots = new Map();
    const meta = { apiId: String(apiId), loadSync, slots, layoutVersion: 0 };
    lazyArrayMeta.set(bodies, meta);

    for (let index = 0; index < bodies.length; index += 1) {
        if (bodies[index] !== null && bodies[index] !== undefined) {
            continue;
        }
        const presetName = String(nameForIndex(index) ?? '');
        if (!presetName.trim()) {
            continue;
        }
        defineLazySlot(bodies, meta, index, presetName);
    }

    return bodies;
}

/**
 * Removes an element at `index` from a preset array without evaluating lazy
 * getters on subsequent indices, shifting both hydrated values and remaining
 * lazy accessors down by one.
 *
 * @param {any[]} bodies
 * @param {number} index
 */
export function removeLazyPresetSlot(bodies, index) {
    if (!Array.isArray(bodies) || !Number.isInteger(index) || index < 0 || index >= bodies.length) {
        return;
    }
    const meta = lazyArrayMeta.get(bodies);
    if (!meta || meta.slots.size === 0) {
        if (meta) {
            meta.layoutVersion += 1;
        }
        bodies.splice(index, 1);
        return;
    }

    meta.layoutVersion += 1;
    meta.slots.delete(index);
    const oldLength = bodies.length;
    for (let cursor = index + 1; cursor < oldLength; cursor += 1) {
        if (meta.slots.has(cursor)) {
            const presetName = meta.slots.get(cursor);
            meta.slots.delete(cursor);
            defineLazySlot(bodies, meta, cursor - 1, presetName);
        } else {
            const value = bodies[cursor];
            setPresetSlotHydrated(bodies, cursor - 1, value);
        }
    }

    const tailIndex = oldLength - 1;
    meta.slots.delete(tailIndex);
    delete bodies[tailIndex];
    bodies.length = tailIndex;
}

/**
 * Updates the backing preset name of an unhydrated lazy slot in place without
 * triggering synchronous hydration.
 *
 * @param {any[]} bodies
 * @param {number} index
 * @param {string} nextName
 * @returns {boolean}
 */
export function renameLazyPresetSlot(bodies, index, nextName) {
    if (!Array.isArray(bodies) || !Number.isInteger(index) || index < 0 || index >= bodies.length) {
        return false;
    }
    const normalizedName = String(nextName ?? '');
    if (!normalizedName.trim()) {
        return false;
    }
    const meta = lazyArrayMeta.get(bodies);
    if (!meta?.slots.has(index)) {
        return false;
    }
    meta.layoutVersion += 1;
    defineLazySlot(bodies, meta, index, normalizedName);
    return true;
}

/**
 * Shallow-clones a preset array without evaluating unhydrated lazy getters,
 * re-installing write-through lazy slots on the clone for any remaining
 * unhydrated indices. When a clone slot is read synchronously, hydration writes
 * back through to the underlying source array (unless the source array has
 * since been structurally shifted) so subsequent reads and clones reuse the
 * hydrated object without redundant synchronous XHR calls.
 *
 * @param {any[]} bodies
 * @param {{ replaceAt?: { index: number, value: any } | null, append?: any, hasAppend?: boolean }} [options]
 * @returns {any[]}
 */
export function cloneLazyPresetArray(bodies, { replaceAt = null, append = undefined, hasAppend = false } = {}) {
    if (!Array.isArray(bodies)) {
        return [];
    }
    const meta = lazyArrayMeta.get(bodies);
    const sourceLayoutVersion = meta ? meta.layoutVersion : 0;
    const shouldAppend = hasAppend || append !== undefined;
    const next = new Array(bodies.length + (shouldAppend ? 1 : 0));
    const lazyNames = new Map();

    for (let index = 0; index < bodies.length; index += 1) {
        if (replaceAt && replaceAt.index === index) {
            next[index] = replaceAt.value;
            continue;
        }
        if (meta?.slots.has(index)) {
            next[index] = null;
            lazyNames.set(index, meta.slots.get(index));
        } else {
            next[index] = bodies[index];
        }
    }

    if (shouldAppend) {
        next[bodies.length] = append;
    }

    if (meta && lazyNames.size > 0) {
        const nextSlots = new Map();
        const nextMeta = {
            apiId: meta.apiId,
            loadSync: meta.loadSync,
            slots: nextSlots,
            layoutVersion: 0,
        };
        lazyArrayMeta.set(next, nextMeta);

        const resolveThroughSource = (idx, presetName) => {
            if (meta.layoutVersion === sourceLayoutVersion && idx < bodies.length) {
                if (!meta.slots.has(idx)) {
                    const existing = peekPresetSlot(bodies, idx);
                    return existing && typeof existing === 'object' && !Array.isArray(existing)
                        ? existing
                        : null;
                }
                if (meta.slots.get(idx) === presetName) {
                    return bodies[idx];
                }
            }
            return meta.loadSync(meta.apiId, presetName);
        };

        for (const [idx, presetName] of lazyNames.entries()) {
            defineLazySlot(next, nextMeta, idx, presetName, resolveThroughSource);
        }
    }

    return next;
}
