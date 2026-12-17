import fs from 'node:fs';
import path from 'node:path';
import { HAS_WASM } from '../../runtime-capabilities.js';
import { ByteBoundedLruMap, createTrackedDerivedMap, estimateHeapBytes } from '../../util/byte-budget.js';

/**
 * Selects the default JSON-file LRU cache budget from runtime heap ceilings:
 * - Jitless iOS runtimes (`!hasWasm`) run under ~300–500 MB Jetsam ceilings -> 16 MiB.
 * - 64-bit Android embedded Node runtimes run under ~2 GiB V8 old-space limits -> 32 MiB.
 * - Desktop and server Node runtimes default to ~4 GiB V8 old-space -> 64 MiB.
 *
 * Bounding parsed JSON documents + lazily attached derived HTTP metadata
 * prevents repeated preset and world-book reads across accounts from
 * exhausting the Node heap.
 * @param {{ platform?: string, hasWasm?: boolean }} [runtime]
 * @returns {number}
 */
export function resolveDefaultJsonFileCacheBytes({ platform = process.platform, hasWasm = HAS_WASM } = {}) {
    if (!hasWasm) {
        return 16 * 1024 * 1024;
    }
    if (platform === 'android') {
        return 32 * 1024 * 1024;
    }
    return 64 * 1024 * 1024;
}

const DEFAULT_JSON_FILE_CACHE_BYTES = resolveDefaultJsonFileCacheBytes();

function fingerprint(stat) {
    return `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function estimateEntryBytes(entry) {
    return entry._baseBytes + entry.derived.estimatedBytes;
}

/**
 * Creates an isolated byte-bounded LRU cache for parsed JSON files and their
 * fingerprint-bound derived HTTP representations.
 *
 * Callers reading a singleton document fanned out across many concurrent field
 * requests (such as `settings.json`) can pass `{ retainOversized: true }` so a
 * single active document that exceeds the LRU byte budget stays pinned across
 * follow-up reads without evicting smaller LRU entries or accumulating
 * multiple oversized documents.
 *
 * Parse failures throw and leave any previous cache entry untouched.
 * @param {number} [budgetBytes]
 */
export function createCurrentJsonFileCache(budgetBytes = DEFAULT_JSON_FILE_CACHE_BYTES) {
    const cache = new ByteBoundedLruMap(budgetBytes, { sizeOf: estimateEntryBytes });
    /** @type {{ key: string, entry: any } | null} */
    let pinnedOversized = null;

    function clearPinnedIfMatches(key) {
        if (pinnedOversized?.key === key) {
            pinnedOversized = null;
        }
    }

    function readCurrentJsonFileEntry(filePath, { retainOversized = false } = {}) {
        const key = path.resolve(filePath);
        let stat;
        try {
            stat = fs.statSync(key, { bigint: true });
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                cache.delete(key);
                clearPinnedIfMatches(key);
                return null;
            }
            throw error;
        }
        if (!stat.isFile()) {
            cache.delete(key);
            clearPinnedIfMatches(key);
            return null;
        }

        const fingerprintValue = fingerprint(stat);
        const cached = cache.get(key);
        if (cached?.fingerprint === fingerprintValue) {
            if (retainOversized) {
                cached._retainOversized = true;
            }
            return cached;
        }
        if (pinnedOversized?.key === key && pinnedOversized.entry.fingerprint === fingerprintValue) {
            return pinnedOversized.entry;
        }

        const value = JSON.parse(fs.readFileSync(key, 'utf8'));
        const entry = {
            fingerprint: fingerprintValue,
            value,
            derived: createTrackedDerivedMap(() => {
                if (cache.peek(key) === entry) {
                    const retained = cache.updateSize(key);
                    if (!retained && entry._retainOversized) {
                        pinnedOversized = { key, entry };
                    }
                }
            }),
            _baseBytes: estimateHeapBytes(value) + 128,
            _retainOversized: retainOversized,
        };
        if (cache.set(key, entry)) {
            clearPinnedIfMatches(key);
        } else if (retainOversized) {
            pinnedOversized = { key, entry };
        } else {
            clearPinnedIfMatches(key);
        }
        return entry;
    }

    function readCurrentJsonFile(filePath, options) {
        return readCurrentJsonFileEntry(filePath, options)?.value ?? null;
    }

    function invalidateCurrentJsonFile(filePath) {
        const key = path.resolve(filePath);
        cache.delete(key);
        clearPinnedIfMatches(key);
    }

    return {
        readCurrentJsonFileEntry,
        readCurrentJsonFile,
        invalidateCurrentJsonFile,
    };
}

const defaultCache = createCurrentJsonFileCache();

export const readCurrentJsonFileEntry = defaultCache.readCurrentJsonFileEntry;
export const readCurrentJsonFile = defaultCache.readCurrentJsonFile;
export const invalidateCurrentJsonFile = defaultCache.invalidateCurrentJsonFile;
