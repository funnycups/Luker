// SPDX-License-Identifier: AGPL-3.0-or-later
// Heap-byte accounting for diagnostic ring buffers (log capture, backend log
// buffer, request inspector). Count-only caps cannot bound memory when a
// single entry can carry a full provider request body — real-world DEBUG
// entries run ~0.5 MB and image-bearing inspector entries clone those bytes
// twice — so these buffers also enforce a byte budget and evict oldest-first
// once it is exceeded.

/**
 * Recursively estimate the heap bytes retained by `value`.
 *
 * A deliberately coarse upper bound, not an exact accounting: strings count
 * as two bytes per char (V8's worst case for non-Latin1 content), objects and
 * arrays carry a fixed header allowance, and shared references are counted
 * once. Good enough to decide "is this buffer above its budget" — the
 * decision only needs to land within a small factor, and overestimating is
 * the safe direction.
 *
 * @param {*} value
 * @param {WeakSet<object>} [seen] cycle / shared-reference guard
 * @returns {number} approximate bytes
 */
export function estimateHeapBytes(value, seen = new WeakSet()) {
    if (value === null || value === undefined) return 8;
    switch (typeof value) {
        case 'string': return 16 + value.length * 2;
        case 'number': return 8;
        case 'bigint': return 32;
        case 'boolean': return 8;
        case 'symbol': return 32;
        case 'function': return 32;
        case 'object': break;
        default: return 16;
    }

    if (seen.has(value)) return 0;
    seen.add(value);

    if (Array.isArray(value)) {
        let total = 32;
        for (let i = 0; i < value.length; i++) {
            total += estimateHeapBytes(value[i], seen);
        }
        return total;
    }
    if (value instanceof Map) {
        let total = 64;
        for (const [key, entry] of value) {
            total += estimateHeapBytes(key, seen) + estimateHeapBytes(entry, seen);
        }
        return total;
    }
    if (value instanceof Set) {
        let total = 64;
        for (const entry of value) {
            total += estimateHeapBytes(entry, seen);
        }
        return total;
    }
    if (ArrayBuffer.isView(value)) return 64 + value.byteLength;

    let total = 64;
    for (const key of Object.keys(value)) {
        total += estimateHeapBytes(value[key], seen);
    }
    return total;
}

/**
 * Running byte total over a set of tracked objects. The owning buffer drives
 * eviction (it knows its own ordering policy); the ledger only tracks sizes
 * and answers "are we over budget".
 */
export class ByteBudgetLedger {
    /** @type {number} */
    #bytes = 0;
    /** @type {number} */
    #budgetBytes;
    /** @type {WeakMap<object, number>} */
    #tracked = new WeakMap();

    /**
     * @param {number} budgetBytes maximum tracked bytes before the owner must evict
     */
    constructor(budgetBytes) {
        this.#budgetBytes = Math.max(1, Math.floor(Number(budgetBytes) || 1));
    }

    get bytes() { return this.#bytes; }
    get budgetBytes() { return this.#budgetBytes; }
    isOver() { return this.#bytes > this.#budgetBytes; }

    /**
     * Start tracking an object. If the object is already tracked this is a
     * no-op — use `retouch` to re-estimate after a mutation.
     * @param {object} obj
     * @returns {number} the estimated size
     */
    track(obj) {
        if (this.#tracked.has(obj)) return this.#tracked.get(obj);
        const size = estimateHeapBytes(obj);
        this.#tracked.set(obj, size);
        this.#bytes += size;
        return size;
    }

    /**
     * Re-estimate an already-tracked object after its contents changed
     * (e.g. an inspector record gaining its wireRequest / responseParts).
     * @param {object} obj
     * @returns {number} the new estimated size
     */
    retouch(obj) {
        const previous = this.#tracked.get(obj) ?? 0;
        const size = estimateHeapBytes(obj);
        this.#tracked.set(obj, size);
        this.#bytes += size - previous;
        return size;
    }

    /**
     * Stop tracking an object (call when it leaves the owning buffer).
     * @param {object} obj
     * @returns {number} the bytes released
     */
    untrack(obj) {
        const previous = this.#tracked.get(obj);
        if (previous === undefined) return 0;
        this.#tracked.delete(obj);
        this.#bytes -= previous;
        return previous;
    }

    /**
     * Forget everything. Used when the owning buffer is cleared wholesale.
     */
    reset() {
        this.#tracked = new WeakMap();
        this.#bytes = 0;
    }
}

/**
 * Creates a native `Map` that tracks its estimated heap bytes incrementally
 * and notifies its owner whenever entries are added, replaced, deleted, or
 * cleared so byte-bounded caches stay accurate as derived representations
 * (e.g. validators or serialized HTTP bodies) are attached lazily.
 *
 * Uses a real `Map` instance (rather than a subclass) so cross-realm checks
 * and serializers see native `Map` behavior.
 * @param {() => void} [onChange]
 * @returns {Map<any, any> & { readonly estimatedBytes: number }}
 */
export function createTrackedDerivedMap(onChange) {
    const map = new Map();
    const nativeSet = Map.prototype.set;
    const nativeDelete = Map.prototype.delete;
    const nativeClear = Map.prototype.clear;
    const entryBytes = new Map();
    let totalBytes = 64;

    Object.defineProperties(map, {
        estimatedBytes: {
            get() {
                return totalBytes;
            },
            configurable: true,
        },
        set: {
            value(key, value) {
                const previous = entryBytes.get(key) ?? 0;
                const next = estimateHeapBytes(key) + estimateHeapBytes(value);
                entryBytes.set(key, next);
                totalBytes += next - previous;
                nativeSet.call(this, key, value);
                onChange?.();
                return this;
            },
            configurable: true,
            writable: true,
        },
        delete: {
            value(key) {
                const removed = nativeDelete.call(this, key);
                if (removed) {
                    const previous = entryBytes.get(key) ?? 0;
                    entryBytes.delete(key);
                    totalBytes -= previous;
                    onChange?.();
                }
                return removed;
            },
            configurable: true,
            writable: true,
        },
        clear: {
            value() {
                if (this.size === 0) return;
                nativeClear.call(this);
                entryBytes.clear();
                totalBytes = 64;
                onChange?.();
            },
            configurable: true,
            writable: true,
        },
    });
    return map;
}

/**
 * Byte-bounded LRU cache keyed by arbitrary Map keys.
 *
 * Uses ES Map insertion order for O(1) LRU promotion (delete + set) and
 * oldest-first eviction so retained heap bytes never exceed `budgetBytes`.
 * An entry whose own estimated size exceeds `budgetBytes` is declined rather
 * than truncating data or breaching the budget.
 */
export class ByteBoundedLruMap {
    /** @type {Map<any, any>} */
    #entries = new Map();
    /** @type {Map<any, number>} */
    #sizes = new Map();
    /** @type {number} */
    #totalBytes = 0;
    /** @type {number} */
    #budgetBytes;
    /** @type {(value: any) => number} */
    #sizeOf;

    /**
     * @param {number} budgetBytes maximum retained bytes before evicting LRU entries
     * @param {{ sizeOf?: (value: any) => number }} [options]
     */
    constructor(budgetBytes, { sizeOf = estimateHeapBytes } = {}) {
        this.#budgetBytes = Math.max(0, Math.floor(Number(budgetBytes) || 0));
        this.#sizeOf = typeof sizeOf === 'function' ? sizeOf : estimateHeapBytes;
    }

    get size() { return this.#entries.size; }
    get totalBytes() { return this.#totalBytes; }
    get budgetBytes() { return this.#budgetBytes; }

    has(key) { return this.#entries.has(key); }

    peek(key) { return this.#entries.get(key); }

    get(key) {
        if (!this.#entries.has(key)) return undefined;
        const value = this.#entries.get(key);
        this.#entries.delete(key);
        this.#entries.set(key, value);
        return value;
    }

    set(key, value, explicitSize) {
        this.delete(key);
        if (this.#budgetBytes <= 0) return false;
        const size = explicitSize !== undefined
            ? Math.max(0, Number(explicitSize) || 0)
            : this.#sizeOf(value);
        if (size > this.#budgetBytes) {
            return false;
        }
        while (this.#totalBytes + size > this.#budgetBytes && this.#entries.size > 0) {
            const oldestKey = this.#entries.keys().next().value;
            this.delete(oldestKey);
        }
        this.#entries.set(key, value);
        this.#sizes.set(key, size);
        this.#totalBytes += size;
        return true;
    }

    /**
     * Re-estimate a cached entry after an in-place mutation (e.g. attaching
     * derived HTTP representations). Promotes `key` to MRU and evicts older
     * entries as needed, or drops `key` if it now exceeds the whole budget.
     * @param {any} key
     * @param {number} [explicitSize]
     * @returns {boolean} true if `key` remains cached
     */
    updateSize(key, explicitSize) {
        if (!this.#entries.has(key)) return false;
        const value = this.#entries.get(key);
        const oldSize = this.#sizes.get(key) ?? 0;
        const newSize = explicitSize !== undefined
            ? Math.max(0, Number(explicitSize) || 0)
            : this.#sizeOf(value);
        if (newSize > this.#budgetBytes) {
            this.delete(key);
            return false;
        }
        this.#entries.delete(key);
        this.#entries.set(key, value);
        this.#sizes.set(key, newSize);
        this.#totalBytes += newSize - oldSize;
        while (this.#totalBytes > this.#budgetBytes && this.#entries.size > 1) {
            const oldestKey = this.#entries.keys().next().value;
            if (oldestKey === key) break;
            this.delete(oldestKey);
        }
        return true;
    }

    delete(key) {
        if (!this.#entries.has(key)) return false;
        this.#entries.delete(key);
        const size = this.#sizes.get(key) ?? 0;
        this.#sizes.delete(key);
        this.#totalBytes -= size;
        return true;
    }

    clear() {
        this.#entries.clear();
        this.#sizes.clear();
        this.#totalBytes = 0;
    }

    entries() { return this.#entries.entries(); }
    keys() { return this.#entries.keys(); }
}
