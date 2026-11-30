import fs from 'node:fs';
import path from 'node:path';
import { HAS_WASM } from '../../runtime-capabilities.js';
import { ByteBoundedLruMap, createTrackedDerivedMap, estimateHeapBytes } from '../../util/byte-budget.js';

// Embedded mobile Node runtimes (Android / jitless iOS) run under ~300-500 MB
// process ceilings, whereas desktop/server Node has a ~4 GB default old-space.
// Bounding parsed JSON documents + lazily attached serialized HTTP
// representations prevents repeated preset / world-book reads across accounts
// from exhausting the Node heap.
const IS_TIGHT_MEMORY_RUNTIME = process.platform === 'android' || !HAS_WASM;
const DEFAULT_JSON_FILE_CACHE_BYTES = IS_TIGHT_MEMORY_RUNTIME
    ? 16 * 1024 * 1024
    : 64 * 1024 * 1024;

function fingerprint(stat) {
    return `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function estimateEntryBytes(entry) {
    return entry._baseBytes + estimateHeapBytes(entry.derived);
}

/**
 * Creates an isolated byte-bounded LRU cache for parsed JSON files and their
 * fingerprint-bound derived HTTP representations.
 *
 * Parse failures throw and leave any previous cache entry untouched.
 * @param {number} [budgetBytes]
 */
export function createCurrentJsonFileCache(budgetBytes = DEFAULT_JSON_FILE_CACHE_BYTES) {
    const cache = new ByteBoundedLruMap(budgetBytes, { sizeOf: estimateEntryBytes });

    function readCurrentJsonFileEntry(filePath) {
        const key = path.resolve(filePath);
        let stat;
        try {
            stat = fs.statSync(key, { bigint: true });
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                cache.delete(key);
                return null;
            }
            throw error;
        }
        if (!stat.isFile()) {
            cache.delete(key);
            return null;
        }

        const fingerprintValue = fingerprint(stat);
        const cached = cache.get(key);
        if (cached?.fingerprint === fingerprintValue) {
            return cached;
        }

        const value = JSON.parse(fs.readFileSync(key, 'utf8'));
        const entry = {
            fingerprint: fingerprintValue,
            value,
            derived: createTrackedDerivedMap(() => {
                if (cache.peek(key) === entry) {
                    cache.updateSize(key);
                }
            }),
            _baseBytes: estimateHeapBytes(value) + 128,
        };
        cache.set(key, entry);
        return entry;
    }

    function readCurrentJsonFile(filePath) {
        return readCurrentJsonFileEntry(filePath)?.value ?? null;
    }

    function invalidateCurrentJsonFile(filePath) {
        cache.delete(path.resolve(filePath));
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
