import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { types } from 'node:util';

import bytes from 'bytes';
import sanitize from 'sanitize-filename';
import storage from 'node-persist';

import { isNoPngMetadataError, parse } from '../character-card-parser.js';
import { USER_DIRECTORY_TEMPLATE } from '../constants.js';
import { buildGroupedCharacterStructure } from '../character-resource-view.js';
import { createPrivateRepresentation } from '../http-resource-cache.js';
import { MemoryLimitedMap, getConfigEnvKeys, getConfigFilePath, getConfigValue } from '../util.js';
import {
    computeServerMemoryBudgets,
    isAutoBudgetValue,
    warnIfBudgetExceedsRecommended,
} from '../util/memory-budget.js';
import { getStoredCharaCardV2 } from './transforms.js';

function readCacheConfigValue(key, defaultValue, typeConverter = null) {
    if (getConfigFilePath() !== null) {
        return getConfigValue(key, defaultValue, typeConverter);
    }
    for (const envKey of getConfigEnvKeys(key)) {
        if (envKey in process.env) {
            return getConfigValue(key, defaultValue, typeConverter);
        }
    }
    return defaultValue;
}

/**
 * Resolve the shared byte budget covering both parsed character card strings
 * (`memoryCache`) and derived character resource views (`characterResourceViews`).
 *
 * @param {unknown} rawCapacity
 * @param {ReturnType<typeof computeServerMemoryBudgets>} [memoryBudgets]
 * @param {{ logger?: Pick<Console, 'warn'> }} [options]
 * @returns {number}
 */
export function resolveCharacterCacheBudgetBytes(
    rawCapacity,
    memoryBudgets = computeServerMemoryBudgets(),
    { logger = console } = {},
) {
    if (isAutoBudgetValue(rawCapacity)) {
        return memoryBudgets.characterCacheBytes;
    }

    const normalized = typeof rawCapacity === 'string' ? rawCapacity.trim() : rawCapacity;
    const parsed = bytes.parse(normalized);
    if (parsed === 0) {
        return 0;
    }
    if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed < 0) {
        logger?.warn?.(
            `[memory-budget] Invalid performance.memoryCacheCapacity (${String(rawCapacity)}); using memory-aware default of ${memoryBudgets.characterCacheBytes} bytes.`,
        );
        return memoryBudgets.characterCacheBytes;
    }

    const resolved = Math.floor(parsed);
    warnIfBudgetExceedsRecommended({
        configKey: 'performance.memoryCacheCapacity',
        configuredBytes: resolved,
        recommendedBytes: memoryBudgets.characterCacheBytes,
        effectiveMemoryBytes: memoryBudgets.effectiveMemoryBytes,
        logger,
    });
    return resolved;
}

const memoryCacheCapacity = readCacheConfigValue('performance.memoryCacheCapacity', 'auto');
const characterCacheBudgetBytes = resolveCharacterCacheBudgetBytes(memoryCacheCapacity);
const memoryCache = new MemoryLimitedMap(characterCacheBudgetBytes);
const characterResourceViews = new Map();
const characterResourceViewLoads = new Map();
const characterResourceViewBytes = new Map();
let characterResourceViewTotalBytes = 0;

function dropCharacterResourceView(key) {
    characterResourceViews.delete(key);
    const size = characterResourceViewBytes.get(key);
    if (size !== undefined) {
        characterResourceViewTotalBytes -= size;
        characterResourceViewBytes.delete(key);
    }
}

function evictOldestMemoryCacheEntry(protectedKey = null) {
    for (const key of memoryCache.keys()) {
        if (key === protectedKey) {
            continue;
        }
        return memoryCache.delete(key);
    }
    return false;
}

function evictOldestResourceViewEntry(protectedKey = null) {
    for (const key of characterResourceViews.keys()) {
        if (key === protectedKey) {
            continue;
        }
        dropCharacterResourceView(key);
        return true;
    }
    return false;
}

function getCombinedCharacterCacheBytes() {
    return memoryCache.totalMemory() + characterResourceViewTotalBytes;
}

function enforceCombinedCharacterCacheBudget({ preferEvict, protectedKey = null }) {
    while (getCombinedCharacterCacheBytes() > characterCacheBudgetBytes) {
        const evicted = preferEvict === 'memoryCache'
            ? (evictOldestMemoryCacheEntry(protectedKey) || evictOldestResourceViewEntry(null))
            : (evictOldestResourceViewEntry(protectedKey) || evictOldestMemoryCacheEntry(null));
        if (!evicted) {
            break;
        }
    }
}

function setCharacterMemoryCache(cacheKey, value) {
    if (isAndroid || characterCacheBudgetBytes <= 0 || typeof cacheKey !== 'string' || typeof value !== 'string') {
        return;
    }
    const entrySize = MemoryLimitedMap.estimateStringSize(value);
    if (entrySize > characterCacheBudgetBytes) {
        return;
    }
    memoryCache.set(cacheKey, value);
    enforceCombinedCharacterCacheBudget({ preferEvict: 'memoryCache', protectedKey: cacheKey });
}

/**
 * Returns the shared byte budget covering both character card string cache and
 * character resource views.
 * @returns {number}
 */
export function getCharacterCacheBudgetBytes() {
    return characterCacheBudgetBytes;
}

/**
 * Returns current byte usage across the shared character memory caches.
 * @returns {{ totalBytes: number, memoryCacheBytes: number, resourceViewBytes: number }}
 */
export function getCharacterCacheUsageBytes() {
    const memoryCacheBytes = memoryCache.totalMemory();
    return {
        totalBytes: memoryCacheBytes + characterResourceViewTotalBytes,
        memoryCacheBytes,
        resourceViewBytes: characterResourceViewTotalBytes,
    };
}

// Some Android devices require tighter memory management
const isAndroid = process.platform === 'android';
// Use shallow character data for the character list
const useShallowCharacters = isAndroid || !!readCacheConfigValue('performance.lazyLoadCharacters', true, 'boolean');
const useDiskCache = !!readCacheConfigValue('performance.useDiskCache', true, 'boolean');

function canUseDiskCache() {
    return useDiskCache && typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT.length > 0;
}

const fileCacheGenerations = new Map();

function bumpFileCacheGeneration(filePath) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
        return;
    }
    const resolved = path.resolve(filePath);
    fileCacheGenerations.set(resolved, (fileCacheGenerations.get(resolved) ?? 0) + 1);
}

function getFileCacheGeneration(filePath) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
        return 0;
    }
    return fileCacheGenerations.get(path.resolve(filePath)) ?? 0;
}

function cacheKeyMatchesFile(cacheKey, filePath) {
    if (typeof cacheKey !== 'string' || typeof filePath !== 'string' || filePath.length === 0) {
        return false;
    }
    const prefix = `card-v2:${filePath}`;
    return cacheKey === filePath
        || cacheKey === prefix
        || cacheKey.startsWith(`${prefix}:`)
        || cacheKey.startsWith(`${prefix}-`);
}

function parseJsonStringLiteralWithoutGlobalParse(literal) {
    if (typeof literal !== 'string' || literal.length < 2 || literal[0] !== '"' || literal[literal.length - 1] !== '"') {
        return null;
    }
    const inner = literal.slice(1, -1);
    if (!inner.includes('\\')) {
        return inner;
    }
    try {
        return JSON.parse(literal);
    } catch {
        return null;
    }
}

function extractStoredNodePersistKey(datumFilePath) {
    let fd;
    try {
        fd = fs.openSync(datumFilePath, 'r');
        const head = Buffer.alloc(4096);
        const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
        if (bytesRead <= 0) {
            return null;
        }
        const snippet = head.toString('utf8', 0, bytesRead);
        const keyMarker = '{"key":';
        if (snippet.startsWith(keyMarker)) {
            const valueMarkerIndex = snippet.indexOf(',"value":');
            if (valueMarkerIndex > keyMarker.length) {
                return parseJsonStringLiteralWithoutGlobalParse(snippet.slice(keyMarker.length, valueMarkerIndex));
            }
        }
    } catch {
        return null;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* ignore close error */ }
        }
    }

    try {
        const parsed = JSON.parse(fs.readFileSync(datumFilePath, 'utf8'));
        return typeof parsed?.key === 'string' ? parsed.key : null;
    } catch {
        return null;
    }
}

/**
 * Returns whether the process is running on Android.
 * @returns {boolean}
 */
export function isAndroidPlatform() {
    return isAndroid;
}

/**
 * Returns whether character snapshots default to shallow mode.
 * @returns {boolean}
 */
export function useShallowCharactersDefault() {
    return useShallowCharacters;
}

/**
 * Returns whether persistent disk caching for parsed character cards is enabled.
 * @returns {boolean}
 */
export function isDiskCacheEnabled() {
    return useDiskCache;
}

class DiskCache {
    /**
     * @type {string}
     * @readonly
     */
    static DIRECTORY = 'characters';

    /**
     * @type {number}
     * @readonly
     */
    static SYNC_INTERVAL = 5 * 60 * 1000;

    /** @type {import('node-persist').LocalStorage | undefined} */
    #instance;

    /** @type {Promise<import('node-persist').LocalStorage> | undefined} */
    #instancePromise;

    /** @type {NodeJS.Timeout | undefined} */
    #syncInterval;

    /** @type {Map<string, Set<string>>} */
    #keysByFile = new Map();

    /** @type {Set<string>} */
    #trackedHashes = new Set();

    /** @type {Map<string, Set<string>>} */
    #coldKeysByDir = new Map();

    /**
     * Queue of user handles to sync.
     * @type {Set<string>}
     * @readonly
     */
    syncQueue = new Set();

    /**
     * Path to the cache directory.
     * @returns {string}
     */
    get cachePath() {
        return path.join(globalThis.DATA_ROOT, '_cache', DiskCache.DIRECTORY);
    }

    /**
     * Returns the list of hashed keys in the cache.
     * @returns {string[]}
     */
    get hashedKeys() {
        return fs.readdirSync(this.cachePath);
    }

    /**
     * Processes the synchronization queue.
     * @returns {Promise<void>}
     */
    async #syncCacheEntries() {
        try {
            if (!canUseDiskCache() || this.syncQueue.size === 0) {
                return;
            }

            const directories = [...this.syncQueue].map(entry => ({
                characters: path.join(globalThis.DATA_ROOT, entry, USER_DIRECTORY_TEMPLATE.characters),
            }));
            this.syncQueue.clear();

            await this.verify(directories);
        } catch (error) {
            console.error('Error while synchronizing cache entries:', error);
        }
    }

    /**
     * Gets the disk cache instance.
     * @returns {Promise<import('node-persist').LocalStorage>}
     */
    async instance() {
        if (this.#instance) {
            return this.#instance;
        }
        if (this.#instancePromise) {
            return this.#instancePromise;
        }

        this.#instancePromise = (async () => {
            const instance = storage.create({
                dir: this.cachePath,
                ttl: false,
                forgiveParseErrors: true,
                expiredInterval: 0,
                // @ts-ignore
                maxFileDescriptors: 100,
            });
            await instance.init();
            this.#instance = instance;
            this.#syncInterval = setInterval(this.#syncCacheEntries.bind(this), DiskCache.SYNC_INTERVAL);
            this.#syncInterval.unref?.();
            return this.#instance;
        })();

        try {
            return await this.#instancePromise;
        } finally {
            this.#instancePromise = undefined;
        }
    }

    /**
     * Verifies disk cache entries against existing character PNG files and prunes stale items.
     * @param {import('../users.js').UserDirectoryList[]} directoriesList List of user directories
     * @returns {Promise<void>}
     */
    async verify(directoriesList) {
        try {
            if (!canUseDiskCache()) {
                return;
            }

            const cache = await this.instance();
            const validKeys = new Set();
            for (const dir of directoriesList) {
                const files = fs.readdirSync(dir.characters, { withFileTypes: true });
                for (const file of files.filter(f => f.isFile() && path.extname(f.name).toLowerCase() === '.png')) {
                    const filePath = path.join(dir.characters, file.name);
                    const cacheKey = getCacheKey(filePath);
                    validKeys.add(path.parse(cache.getDatumPath(cacheKey)).base);
                }
            }
            for (const key of this.hashedKeys) {
                if (!validKeys.has(key)) {
                    try {
                        await fs.promises.unlink(path.join(this.cachePath, key));
                    } catch (error) {
                        if (error?.code !== 'ENOENT') {
                            throw error;
                        }
                    }
                }
            }
        } catch (error) {
            console.error('Error while verifying disk cache:', error);
        }
    }

    /**
     * Records a disk-cache key under its resolved source file path for O(1) synchronous invalidation.
     * @param {string} filePath
     * @param {string} cacheKey
     * @returns {void}
     */
    trackKey(filePath, cacheKey) {
        if (typeof filePath !== 'string' || !filePath || typeof cacheKey !== 'string' || !cacheKey) {
            return;
        }
        const resolved = path.resolve(filePath);
        let keys = this.#keysByFile.get(resolved);
        if (!keys) {
            keys = new Set();
            this.#keysByFile.set(resolved, keys);
        }
        keys.add(cacheKey);
        this.#trackedHashes.add(crypto.createHash('sha256').update(cacheKey).digest('hex'));
    }

    #ensureColdIndex(cacheDir) {
        if (this.#coldKeysByDir.has(cacheDir)) {
            return this.#coldKeysByDir.get(cacheDir);
        }
        const coldKeys = new Set();
        this.#coldKeysByDir.set(cacheDir, coldKeys);
        let entries;
        try {
            entries = fs.readdirSync(cacheDir, { withFileTypes: true });
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                console.error('Error while scanning disk cache directory:', error);
            }
            return coldKeys;
        }
        for (const entry of entries) {
            if (!entry.isFile() || entry.name.startsWith('.') || this.#trackedHashes.has(entry.name)) {
                continue;
            }
            const storedKey = extractStoredNodePersistKey(path.join(cacheDir, entry.name));
            if (typeof storedKey === 'string' && storedKey.length > 0) {
                coldKeys.add(storedKey);
            }
        }
        return coldKeys;
    }

    #deleteKeySync(cacheDir, cacheKey) {
        if (typeof cacheKey !== 'string' || cacheKey.length === 0) {
            return;
        }
        const hash = crypto.createHash('sha256').update(cacheKey).digest('hex');
        this.#trackedHashes.delete(hash);
        const datumPath = path.join(cacheDir, hash);
        const writeQueue = this.#instance?.q;
        if (writeQueue && Array.isArray(writeQueue[datumPath])) {
            const queued = writeQueue[datumPath];
            delete writeQueue[datumPath];
            for (const item of queued) {
                item?.resolve?.({ file: datumPath, content: item.content });
            }
        }
        try {
            fs.unlinkSync(datumPath);
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                console.error('Error while deleting disk cache entry:', error);
            }
        }
    }

    /**
     * Synchronously removes persisted disk-cache entries matching any of `filePaths`.
     * @param {Iterable<string>} filePaths
     * @returns {void}
     */
    invalidateFiles(filePaths) {
        if (!filePaths || typeof filePaths === 'string' || typeof filePaths[Symbol.iterator] !== 'function') {
            return;
        }

        const targets = [];
        for (const rawPath of filePaths) {
            if (typeof rawPath === 'string' && rawPath.length > 0) {
                targets.push({ rawPath, resolvedPath: path.resolve(rawPath) });
            }
        }
        if (targets.length === 0) {
            return;
        }

        const keysToDelete = new Set();
        for (const { rawPath, resolvedPath } of targets) {
            const tracked = this.#keysByFile.get(resolvedPath);
            if (tracked) {
                for (const key of tracked) {
                    keysToDelete.add(key);
                }
                this.#keysByFile.delete(resolvedPath);
            }
            keysToDelete.add(`card-v2:${rawPath}`);
            keysToDelete.add(`card-v2:${resolvedPath}`);
            keysToDelete.add(getCacheKey(rawPath));
            if (resolvedPath !== rawPath) {
                keysToDelete.add(getCacheKey(resolvedPath));
            }
        }

        if (!canUseDiskCache()) {
            return;
        }

        const cacheDir = this.cachePath;
        if (!fs.existsSync(cacheDir)) {
            if (this.#instance?.q) {
                for (const key of keysToDelete) {
                    this.#deleteKeySync(cacheDir, key);
                }
            }
            return;
        }

        const coldKeys = this.#ensureColdIndex(cacheDir);
        if (coldKeys && coldKeys.size > 0) {
            for (const coldKey of [...coldKeys]) {
                if (targets.some(({ rawPath, resolvedPath }) => (
                    cacheKeyMatchesFile(coldKey, rawPath) || cacheKeyMatchesFile(coldKey, resolvedPath)
                ))) {
                    keysToDelete.add(coldKey);
                    coldKeys.delete(coldKey);
                }
            }
        }

        for (const key of keysToDelete) {
            this.#deleteKeySync(cacheDir, key);
        }
    }

    /**
     * Stops the background sync timer so callers and tests can shut down cleanly.
     * @returns {void}
     */
    dispose() {
        if (this.#syncInterval) {
            clearInterval(this.#syncInterval);
            this.#syncInterval = undefined;
        }
        this.#coldKeysByDir.clear();
    }
}

export const diskCache = new DiskCache();

/**
 * Gets the cache key for the specified image file.
 * @param {string} inputFile Path to the image file
 * @returns {string} Cache key
 */
export function getCacheKey(inputFile) {
    if (fs.existsSync(inputFile)) {
        let stat;
        try {
            stat = fs.statSync(inputFile, { bigint: true });
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return `card-v2:${inputFile}`;
            }
            stat = fs.statSync(inputFile);
        }
        const size = stat.size ?? 0;
        const ino = stat.ino ?? 0;
        const mtime = stat.mtimeNs ?? stat.mtimeMs;
        const ctime = stat.ctimeNs ?? stat.ctimeMs;
        return `card-v2:${inputFile}:${size}:${ino}:${mtime}:${ctime}`;
    }

    return `card-v2:${inputFile}`;
}

/**
 * Reads the character card from the specified image file using memory and disk caches.
 * @param {string} inputFile Path to the image file
 * @param {string} [inputFormat='png'] Source image format
 * @returns {Promise<string | undefined>} Character card JSON payload
 */
export async function readCharacterData(inputFile, inputFormat = 'png') {
    const startGeneration = getFileCacheGeneration(inputFile);
    const cacheKey = getCacheKey(inputFile);
    if (memoryCache.has(cacheKey)) {
        return memoryCache.get(cacheKey);
    }
    if (canUseDiskCache()) {
        try {
            const cache = await diskCache.instance();
            if (getFileCacheGeneration(inputFile) === startGeneration) {
                const cachedData = await cache.getItem(cacheKey);
                if (cachedData && getFileCacheGeneration(inputFile) === startGeneration) {
                    diskCache.trackKey(inputFile, cacheKey);
                    return cachedData;
                }
            }
        } catch (error) {
            console.warn('Error while reading from disk cache:', error);
        }
    }

    const result = await parse(inputFile, inputFormat);
    if (getFileCacheGeneration(inputFile) === startGeneration && getCacheKey(inputFile) === cacheKey) {
        if (!isAndroid && !memoryCache.has(cacheKey)) {
            setCharacterMemoryCache(cacheKey, result);
        }
        if (canUseDiskCache()) {
            try {
                const cache = await diskCache.instance();
                if (getFileCacheGeneration(inputFile) === startGeneration && getCacheKey(inputFile) === cacheKey) {
                    diskCache.trackKey(inputFile, cacheKey);
                    await cache.setItem(cacheKey, result);
                }
            } catch (error) {
                console.warn('Error while writing to disk cache:', error);
            }
        }
    }
    return result;
}

/**
 * Invalidates in-memory character card cache entries matching the given file paths.
 * @param {Iterable<string>} filePaths File paths to invalidate
 * @returns {void}
 */
export function invalidateCharacterCardMemoryCache(filePaths) {
    if (!filePaths || typeof filePaths === 'string' || typeof filePaths[Symbol.iterator] !== 'function') {
        return;
    }

    const candidatePaths = [];
    for (const filePath of filePaths) {
        if (typeof filePath === 'string' && filePath.length > 0) {
            candidatePaths.push(filePath);
            const resolved = path.resolve(filePath);
            if (resolved !== filePath) {
                candidatePaths.push(resolved);
            }
        }
    }
    if (candidatePaths.length === 0) {
        return;
    }

    for (const key of [...memoryCache.keys()]) {
        if (candidatePaths.some(candidate => cacheKeyMatchesFile(key, candidate))) {
            memoryCache.delete(key);
        }
    }
}

/**
 * Queues a user handle for periodic disk cache pruning.
 * @param {string} handle User profile handle
 * @returns {void}
 */
export function queueDiskCacheSync(handle) {
    if (canUseDiskCache() && typeof handle === 'string' && handle.length > 0) {
        diskCache.syncQueue.add(handle);
    }
}

/**
 * Primes memory and disk caches with the preferred parsed payload for a newly written PNG.
 * @param {string} outputImagePath Written character PNG path
 * @param {string} preferredData Preferred card JSON string (e.g., from embedded V3 chunk)
 * @returns {Promise<void>}
 */
export async function primeCharacterCardCache(outputImagePath, preferredData) {
    if (typeof outputImagePath !== 'string' || !outputImagePath || typeof preferredData !== 'string') {
        return;
    }

    const startGeneration = getFileCacheGeneration(outputImagePath);
    const outputCacheKey = getCacheKey(outputImagePath);
    if (outputCacheKey) {
        if (!isAndroid) {
            setCharacterMemoryCache(outputCacheKey, preferredData);
        }
        if (canUseDiskCache()) {
            try {
                const cache = await diskCache.instance();
                if (getFileCacheGeneration(outputImagePath) === startGeneration) {
                    diskCache.trackKey(outputImagePath, outputCacheKey);
                    await cache.setItem(outputCacheKey, preferredData);
                }
            } catch (error) {
                console.warn('Error while writing output character payload to disk cache:', error);
            }
        }
    }
}

// Bounded by file descriptor headroom across platforms to avoid EMFILE during cold scans.
const METADATA_INDEX_CONCURRENCY = isAndroid ? 4 : 16;
const characterMetaIndex = new Map();
const characterMetaGenerations = new Map();
const characterMetaLoads = new Map();
const handleMetaDirs = new Map();

function resolveCharactersDirectory(ownerOrDir) {
    const dir = typeof ownerOrDir === 'string'
        ? ownerOrDir
        : ownerOrDir?.directories?.characters;
    if (typeof dir !== 'string' || dir.length === 0) {
        throw new TypeError('Expected a characters directory path or an owner with directories.characters.');
    }
    return path.resolve(dir);
}

function registerHandleMetaDir(handle, dirKey) {
    if (typeof handle !== 'string' || handle.length === 0) {
        return;
    }
    let dirs = handleMetaDirs.get(handle);
    if (!dirs) {
        dirs = new Set();
        handleMetaDirs.set(handle, dirs);
    }
    dirs.add(dirKey);
}

function bumpMetaDirectoryGeneration(dirKey) {
    characterMetaGenerations.set(dirKey, (characterMetaGenerations.get(dirKey) ?? 0) + 1);
    characterMetaLoads.delete(dirKey);
}

function invalidateCharacterMetaIndex(handle, filePaths, avatars) {
    const touchedDirs = new Set();

    if (filePaths && typeof filePaths !== 'string' && typeof filePaths[Symbol.iterator] === 'function') {
        for (const filePath of filePaths) {
            if (typeof filePath !== 'string' || filePath.length === 0) {
                continue;
            }
            const resolved = path.resolve(filePath);
            const dirKey = path.dirname(resolved);
            const avatar = path.basename(resolved);
            characterMetaIndex.get(dirKey)?.delete(avatar);
            touchedDirs.add(dirKey);
            if (characterMetaIndex.has(resolved)) {
                characterMetaIndex.delete(resolved);
                touchedDirs.add(resolved);
            }
        }
    }

    if (handle && avatars && typeof avatars !== 'string' && typeof avatars[Symbol.iterator] === 'function') {
        const dirKeys = handleMetaDirs.get(handle);
        if (dirKeys) {
            for (const avatar of avatars) {
                if (typeof avatar !== 'string' || avatar.length === 0) {
                    continue;
                }
                for (const dirKey of dirKeys) {
                    characterMetaIndex.get(dirKey)?.delete(avatar);
                    touchedDirs.add(dirKey);
                }
            }
        }
    }

    for (const dirKey of touchedDirs) {
        bumpMetaDirectoryGeneration(dirKey);
    }
}

async function mapWithConcurrency(items, concurrency, mapper) {
    if (items.length === 0) {
        return [];
    }
    const limit = Math.max(1, Math.min(concurrency, items.length));
    const results = new Array(items.length);
    let nextIndex = 0;

    const worker = async () => {
        while (true) {
            const index = nextIndex++;
            if (index >= items.length) {
                return;
            }
            results[index] = await mapper(items[index], index);
        }
    };

    await Promise.all(Array.from({ length: limit }, () => worker()));
    return results;
}

async function readCharacterMetadataEntry(filePath, avatar, stat) {
    try {
        const raw = await readCharacterData(filePath);
        if (typeof raw !== 'string' || raw.length === 0) {
            throw new Error('Empty character card metadata.');
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Invalid character card JSON.');
        }
        const card = getStoredCharaCardV2(parsed, false);
        const sanitizedName = sanitize(String(card?.data?.name ?? card?.name ?? '').trim());
        const folderName = (sanitizedName === '.' || sanitizedName === '..') ? '' : sanitizedName;
        const boundWorld = String(card?.data?.extensions?.world || '').trim();
        const rawDedicatedPersonas = card?.data?.extensions?.luker?.dedicated_personas;
        const dedicatedPersonaLorebooks = Array.isArray(rawDedicatedPersonas)
            ? rawDedicatedPersonas
                .map((entry) => String(entry?.lorebook || '').trim())
                .filter(Boolean)
            : [];
        return {
            avatar,
            entry: {
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                folderName,
                boundWorld,
                dedicatedPersonaLorebooks,
            },
            cacheable: true,
        };
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return { avatar, missing: true };
        }
        if (isNoPngMetadataError(error)) {
            return {
                avatar,
                entry: {
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    folderName: '',
                    boundWorld: '',
                    dedicatedPersonaLorebooks: [],
                    notCharacterCard: true,
                },
                cacheable: true,
            };
        }
        return {
            avatar,
            entry: {
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                folderName: '',
                boundWorld: '',
                dedicatedPersonaLorebooks: [],
                error: (error instanceof Error || types.isNativeError(error)) ? error : new Error(String(error)),
            },
            cacheable: true,
        };
    }
}

async function buildCharacterMetadataIndex(dirKey, startGen) {
    const dirEntries = await fs.promises.readdir(dirKey, { withFileTypes: true });
    const pngFiles = dirEntries
        .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.png')
        .map(entry => entry.name);
    const existingDirIndex = characterMetaIndex.get(dirKey);

    const results = await mapWithConcurrency(pngFiles, METADATA_INDEX_CONCURRENCY, async (avatar) => {
        const filePath = path.join(dirKey, avatar);
        let stat;
        try {
            stat = await fs.promises.stat(filePath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return { avatar, missing: true };
            }
            return {
                avatar,
                entry: {
                    mtimeMs: -1,
                    size: -1,
                    folderName: '',
                    boundWorld: '',
                    dedicatedPersonaLorebooks: [],
                    error: error instanceof Error ? error : new Error(String(error)),
                },
                cacheable: false,
            };
        }

        if ((characterMetaGenerations.get(dirKey) ?? 0) === startGen) {
            const cached = existingDirIndex?.get(avatar);
            if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
                return { avatar, entry: cached, cacheable: true };
            }
        }

        return await readCharacterMetadataEntry(filePath, avatar, stat);
    });

    const snapshot = new Map();
    const nextCache = new Map();
    for (const item of results) {
        if (!item || item.missing) {
            continue;
        }
        snapshot.set(item.avatar, item.entry);
        if (item.cacheable) {
            nextCache.set(item.avatar, item.entry);
        }
    }

    if ((characterMetaGenerations.get(dirKey) ?? 0) === startGen) {
        characterMetaIndex.set(dirKey, nextCache);
    }

    return snapshot;
}

/**
 * Returns a cached per-directory metadata index of character PNGs, refreshing changed or added files
 * and evicting removed files based on `(mtimeMs, size)`.
 * @param {object | string} ownerOrDir Character owner `{ handle?, directories: { characters } }` or characters directory path
 * @returns {Promise<Map<string, { mtimeMs: number, size: number, folderName: string, boundWorld: string, dedicatedPersonaLorebooks: string[], notCharacterCard?: boolean, error?: Error }>>}
 */
export async function getCharacterMetadataIndex(ownerOrDir) {
    const dirKey = resolveCharactersDirectory(ownerOrDir);
    if (ownerOrDir && typeof ownerOrDir === 'object' && typeof ownerOrDir.handle === 'string' && ownerOrDir.handle) {
        registerHandleMetaDir(ownerOrDir.handle, dirKey);
    }

    const startGen = characterMetaGenerations.get(dirKey) ?? 0;
    const pending = characterMetaLoads.get(dirKey);
    if (pending && pending.generation === startGen) {
        return new Map(await pending.promise);
    }

    const loadPromise = buildCharacterMetadataIndex(dirKey, startGen);
    const loadRecord = { generation: startGen, promise: loadPromise };
    characterMetaLoads.set(dirKey, loadRecord);
    try {
        const snapshot = await loadPromise;
        return new Map(snapshot);
    } finally {
        if (characterMetaLoads.get(dirKey) === loadRecord) {
            characterMetaLoads.delete(dirKey);
        }
    }
}

function representationByteSize(representation) {
    if (!representation || typeof representation !== 'object') {
        return 0;
    }
    return Buffer.byteLength(representation.text ?? '', 'utf8')
        + Buffer.byteLength(representation.etag ?? '', 'utf8')
        + Buffer.byteLength(representation.resource ?? '', 'utf8');
}

function rawLayoutByteSize(rawLayout) {
    if (!Array.isArray(rawLayout)) {
        return 0;
    }
    let total = 0;
    for (const part of rawLayout) {
        if (typeof part === 'string') {
            total += Buffer.byteLength(part, 'utf8');
        } else if (part && typeof part.path === 'string') {
            total += Buffer.byteLength(part.path, 'utf8');
        }
    }
    return total;
}

function characterResourceViewSize(entry) {
    const fieldBytes = entry.view?.values instanceof Map
        ? [...entry.view.values.values()].reduce((total, value) => total + Buffer.byteLength(value, 'utf8'), 0)
        : 0;
    const rawLayoutBytes = rawLayoutByteSize(entry.view?.rawLayout);
    const fieldReprBytes = entry.fieldRepresentations instanceof Map
        ? [...entry.fieldRepresentations.values()].reduce((total, repr) => total + representationByteSize(repr), 0)
        : 0;
    const groupReprBytes = entry.groupRepresentations instanceof Map
        ? [...entry.groupRepresentations.values()].reduce((total, repr) => total + representationByteSize(repr), 0)
        : 0;
    const dirReprBytes = representationByteSize(entry.fieldsDirectoryRepresentation);
    const groupedDirReprBytes = representationByteSize(entry.groupedFieldsDirectoryRepresentation);
    return Buffer.byteLength(entry.raw ?? '', 'utf8')
        + fieldBytes
        + rawLayoutBytes
        + fieldReprBytes
        + groupReprBytes
        + dirReprBytes
        + groupedDirReprBytes;
}

function rebalanceCharacterResourceView(handle, avatar, entry) {
    if (!handle || !avatar || !entry || characterCacheBudgetBytes <= 0) {
        return;
    }
    const key = characterResourceCacheKey(handle, avatar);
    if (characterResourceViews.get(key) !== entry) {
        return;
    }

    const newSize = characterResourceViewSize(entry);
    if (newSize > characterCacheBudgetBytes) {
        dropCharacterResourceView(key);
        return;
    }

    const oldSize = characterResourceViewBytes.get(key) ?? 0;
    characterResourceViews.delete(key);
    characterResourceViews.set(key, entry);
    characterResourceViewBytes.set(key, newSize);
    characterResourceViewTotalBytes += newSize - oldSize;

    enforceCombinedCharacterCacheBudget({ preferEvict: 'resourceViews', protectedKey: key });
}

function characterResourceCacheKey(handle, avatar) {
    return `${handle}\0${avatar}`;
}

/**
 * Retrieves a cached character resource view entry and refreshes its LRU recency.
 * @param {string} handle User profile handle
 * @param {string} avatar Character avatar filename
 * @returns {object | undefined}
 */
export function getCachedCharacterResourceView(handle, avatar) {
    if (!handle || !avatar) {
        return undefined;
    }

    const key = characterResourceCacheKey(handle, avatar);
    const entry = characterResourceViews.get(key);
    if (entry !== undefined) {
        // Refresh insertion order so active views remain at the MRU end.
        characterResourceViews.delete(key);
        characterResourceViews.set(key, entry);
    }
    return entry;
}

/**
 * Stores a character resource view entry under the configured byte budget, evicting LRU entries as needed.
 * @param {string} handle User profile handle
 * @param {string} avatar Character avatar filename
 * @param {object} entry Resource view cache entry
 * @returns {void}
 */
export function rememberCharacterResourceView(handle, avatar, entry) {
    if (isAndroid || !handle || !avatar || !entry || characterCacheBudgetBytes <= 0) {
        return;
    }

    const key = characterResourceCacheKey(handle, avatar);
    const size = characterResourceViewSize(entry);
    if (size > characterCacheBudgetBytes) {
        dropCharacterResourceView(key);
        return;
    }

    dropCharacterResourceView(key);
    characterResourceViews.set(key, entry);
    characterResourceViewBytes.set(key, size);
    characterResourceViewTotalBytes += size;
    enforceCombinedCharacterCacheBudget({ preferEvict: 'resourceViews', protectedKey: key });
}

/**
 * Coalesces concurrent resource view builds for the same `(handle, avatar)` pair.
 * @template T
 * @param {string} handle User profile handle
 * @param {string} avatar Character avatar filename
 * @param {() => Promise<T>} loader Async builder invoked when no load is in flight
 * @returns {Promise<T>}
 */
export async function getOrStartResourceViewLoad(handle, avatar, loader) {
    if (!handle || !avatar) {
        throw new TypeError('Expected non-empty handle and avatar.');
    }
    if (typeof loader !== 'function') {
        throw new TypeError('Expected a resource view loader function.');
    }

    const key = characterResourceCacheKey(handle, avatar);
    const pending = characterResourceViewLoads.get(key);
    if (pending) {
        return pending;
    }

    const loading = (async () => await loader())();
    characterResourceViewLoads.set(key, loading);
    try {
        return await loading;
    } finally {
        if (characterResourceViewLoads.get(key) === loading) {
            characterResourceViewLoads.delete(key);
        }
    }
}

/**
 * Invalidates the cached resource view and any pending load promise for `(handle, avatar)`.
 * @param {string} handle User profile handle
 * @param {string} avatar Character avatar filename
 * @returns {void}
 */
export function invalidateCharacterResourceView(handle, avatar) {
    if (handle && avatar) {
        const key = characterResourceCacheKey(handle, avatar);
        dropCharacterResourceView(key);
        characterResourceViewLoads.delete(key);
    }
}

/**
 * Invalidates card memory cache entries, persistent disk cache entries, metadata index,
 * and resource views for a character mutation.
 * @param {string} handle User profile handle
 * @param {object} [targets]
 * @param {Iterable<string>} [targets.filePaths=[]] Character PNG paths to clear from caches
 * @param {Iterable<string>} [targets.avatars=[]] Character avatar filenames to clear from resource views
 * @returns {void}
 */
export function invalidateAllCharacterCaches(handle, targets = {}) {
    const { filePaths = [], avatars = [] } = targets || {};
    const expandedPaths = new Set();
    if (filePaths && typeof filePaths !== 'string' && typeof filePaths[Symbol.iterator] === 'function') {
        for (const filePath of filePaths) {
            if (typeof filePath === 'string' && filePath.length > 0) {
                expandedPaths.add(filePath);
            }
        }
    }
    const hasAvatarsIterable = avatars && typeof avatars !== 'string' && typeof avatars[Symbol.iterator] === 'function';
    if (handle && hasAvatarsIterable) {
        const knownDirs = new Set(handleMetaDirs.get(handle) || []);
        if (typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT.length > 0) {
            knownDirs.add(path.join(globalThis.DATA_ROOT, handle, USER_DIRECTORY_TEMPLATE.characters));
        }
        for (const avatar of avatars) {
            if (typeof avatar === 'string' && avatar.length > 0) {
                for (const dirKey of knownDirs) {
                    expandedPaths.add(path.join(dirKey, avatar));
                }
            }
        }
    }

    for (const filePath of expandedPaths) {
        bumpFileCacheGeneration(filePath);
    }
    invalidateCharacterCardMemoryCache(expandedPaths);
    diskCache.invalidateFiles(expandedPaths);
    invalidateCharacterMetaIndex(handle, filePaths, avatars);

    if (!handle || !hasAvatarsIterable) {
        return;
    }
    for (const avatar of avatars) {
        if (typeof avatar === 'string' && avatar.length > 0) {
            invalidateCharacterResourceView(handle, avatar);
        }
    }
}

/**
 * Returns the cached or newly built private representation for a single character field.
 * @param {object} entry Cached resource view entry
 * @param {string} account Authenticated user handle
 * @param {string} avatar Character avatar filename
 * @param {string} fieldPath JSON Pointer field path
 * @returns {object}
 */
export function getCharacterFieldRepresentation(entry, account, avatar, fieldPath) {
    let representation = entry.fieldRepresentations.get(fieldPath);
    if (!representation) {
        representation = createPrivateRepresentation({
            account,
            resource: `character:${avatar}:field:${fieldPath}`,
            text: entry.view.values.get(fieldPath),
            contentType: 'application/json; charset=utf-8',
        });
        entry.fieldRepresentations.set(fieldPath, representation);
        rebalanceCharacterResourceView(account, avatar, entry);
    }
    return representation;
}

function getGroupedCharacterStructure(entry) {
    if (!entry.groupedStructure) {
        entry.groupedStructure = buildGroupedCharacterStructure(entry.view);
    }
    return entry.groupedStructure;
}

/**
 * Returns the cached or newly built private representation for a single character group.
 * Returns `null` when the requested group contains no fields in this card.
 * @param {object} entry Cached resource view entry
 * @param {string} account Authenticated user handle
 * @param {string} avatar Character avatar filename
 * @param {string} groupId Static character group identifier
 * @returns {object | null}
 */
export function getCharacterGroupRepresentation(entry, account, avatar, groupId) {
    if (!(entry.groupRepresentations instanceof Map)) {
        entry.groupRepresentations = new Map();
    }
    const cached = entry.groupRepresentations.get(groupId);
    if (cached) {
        return cached;
    }
    const { groups } = getGroupedCharacterStructure(entry);
    const fields = groups.get(groupId);
    if (!fields) {
        return null;
    }
    const representation = createPrivateRepresentation({
        account,
        resource: `character:${avatar}:group:${groupId}`,
        text: JSON.stringify({ group: groupId, fields }),
        contentType: 'application/json; charset=utf-8',
    });
    entry.groupRepresentations.set(groupId, representation);
    rebalanceCharacterResourceView(account, avatar, entry);
    return representation;
}

/**
 * Returns the cached or newly built private representation for the character fields directory.
 * @param {object} entry Cached resource view entry
 * @param {string} account Authenticated user handle
 * @param {string} avatar Character avatar filename
 * @returns {object}
 */
export function getCharacterFieldsDirectoryRepresentation(entry, account, avatar) {
    if (!entry.fieldsDirectoryRepresentation) {
        const fields = entry.view.fields.map((fieldPath) => ({
            path: fieldPath,
            etag: getCharacterFieldRepresentation(entry, account, avatar, fieldPath).etag,
        }));
        entry.fieldsDirectoryRepresentation = createPrivateRepresentation({
            account,
            resource: `character:${avatar}:fields`,
            text: JSON.stringify({
                rawLayout: entry.view.rawLayout,
                fields,
            }),
            contentType: 'application/json; charset=utf-8',
        });
        rebalanceCharacterResourceView(account, avatar, entry);
    }
    return entry.fieldsDirectoryRepresentation;
}

/**
 * Returns the cached or newly built private representation for the grouped character fields directory.
 * @param {object} entry Cached resource view entry
 * @param {string} account Authenticated user handle
 * @param {string} avatar Character avatar filename
 * @returns {object}
 */
export function getCharacterGroupedFieldsDirectoryRepresentation(entry, account, avatar) {
    if (!entry.groupedFieldsDirectoryRepresentation) {
        const { groups, standaloneFields } = getGroupedCharacterStructure(entry);
        const groupEntries = [];
        for (const groupId of groups.keys()) {
            groupEntries.push({
                id: groupId,
                etag: getCharacterGroupRepresentation(entry, account, avatar, groupId).etag,
            });
        }
        const fields = standaloneFields.map((fieldPath) => ({
            path: fieldPath,
            etag: getCharacterFieldRepresentation(entry, account, avatar, fieldPath).etag,
        }));
        entry.groupedFieldsDirectoryRepresentation = createPrivateRepresentation({
            account,
            resource: `character:${avatar}:fields:grouped`,
            text: JSON.stringify({
                rawLayout: entry.view.rawLayout,
                groups: groupEntries,
                fields,
            }),
            contentType: 'application/json; charset=utf-8',
        });
        rebalanceCharacterResourceView(account, avatar, entry);
    }
    return entry.groupedFieldsDirectoryRepresentation;
}
