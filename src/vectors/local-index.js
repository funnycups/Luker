import fs from 'node:fs';
import path from 'node:path';

import { getNativeBinding } from '../native/binding.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';

export const LVEC_FILE_NAME = 'index.lvec';
export const LEGACY_INDEX_FILE_NAME = 'index.json';

/** @type {Map<string, Promise<void>>} */
const collectionLocks = new Map();
/** @type {Map<string, Promise<void>>} */
const treeLocks = new Map();

function isSameOrSubpath(childResolved, parentResolved) {
    return childResolved === parentResolved
        || childResolved.startsWith(parentResolved.endsWith(path.sep) ? parentResolved : parentResolved + path.sep);
}

async function waitMatchingTreeLocks(resolvedFolder) {
    while (true) {
        const blockers = [];
        for (const [prefix, promise] of treeLocks.entries()) {
            if (isSameOrSubpath(resolvedFolder, prefix)) {
                blockers.push(promise);
            }
        }
        if (blockers.length === 0) {
            return;
        }
        await Promise.all(blockers);
    }
}

/**
 * Serializes mutations and migrations against a single vector collection folder.
 *
 * @template T
 * @param {string} folderPath
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withCollectionLock(folderPath, fn) {
    const key = path.resolve(folderPath);
    await waitMatchingTreeLocks(key);
    const prev = collectionLocks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const tail = prev.then(() => gate);
    collectionLocks.set(key, tail);
    try {
        await prev;
        return await fn();
    } finally {
        release();
        if (collectionLocks.get(key) === tail) {
            collectionLocks.delete(key);
        }
    }
}

/**
 * Serializes directory-wide deletions (`/purge`, `/purge-all`) against all
 * active collection operations at or beneath `rootPath`.
 *
 * @template T
 * @param {string} rootPath
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withDirectoryTreeLock(rootPath, fn) {
    const prefix = path.resolve(rootPath);
    const priorTrees = [];
    for (const [otherPrefix, promise] of treeLocks.entries()) {
        if (isSameOrSubpath(prefix, otherPrefix) || isSameOrSubpath(otherPrefix, prefix)) {
            priorTrees.push(promise);
        }
    }
    const activeChildren = [];
    for (const [folderKey, promise] of collectionLocks.entries()) {
        if (isSameOrSubpath(folderKey, prefix)) {
            activeChildren.push(promise);
        }
    }

    let releaseTree;
    const gate = new Promise((resolve) => {
        releaseTree = resolve;
    });
    const prevSelf = treeLocks.get(prefix) ?? Promise.resolve();
    const tail = prevSelf.then(() => gate);
    treeLocks.set(prefix, tail);
    try {
        if (priorTrees.length > 0) {
            await Promise.all(priorTrees);
        }
        if (activeChildren.length > 0) {
            await Promise.all(activeChildren);
        }
        return await fn();
    } finally {
        releaseTree();
        if (treeLocks.get(prefix) === tail) {
            treeLocks.delete(prefix);
        }
    }
}

/**
 * Returns the native C++20 SIMD vector namespace when available, or `null`.
 * @returns {Record<string, any> | null}
 */
export function getNativeVector() {
    const binding = getNativeBinding();
    if (!binding || !binding.capabilities?.vector || !binding.vector) {
        return null;
    }
    return binding.vector;
}

function requireNativeVector() {
    const nativeVec = getNativeVector();
    if (!nativeVec) {
        throw Object.assign(
            new Error('Native vector engine is unavailable. Build or install the luker_native addon to use local vector indexes.'),
            { code: 'LVEC_NATIVE_UNAVAILABLE' },
        );
    }
    return nativeVec;
}

/**
 * Error thrown when an `index.lvec` or legacy `index.json` file is corrupt.
 */
export class VectorIndexCorruptError extends Error {
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super(message, options);
        this.name = 'VectorIndexCorruptError';
        this.code = 'LVEC_CORRUPT';
    }
}

function isDiskWritable() {
    try {
        assertWritable();
        return true;
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return false;
        }
        throw err;
    }
}

function makeInvalidArgError(message) {
    return Object.assign(new Error(message), { code: 'LVEC_INVALID_ARG', status: 400 });
}

function validateFloat32Vector(raw, label = 'Vector') {
    if (raw instanceof Float32Array) {
        if (raw.length === 0) {
            throw makeInvalidArgError(`${label} cannot be empty`);
        }
        for (let i = 0; i < raw.length; i++) {
            if (!Number.isFinite(raw[i])) {
                throw makeInvalidArgError(`${label} contains non-finite value at index ${i}`);
            }
        }
        return raw;
    }
    if (raw instanceof Float64Array || Array.isArray(raw)) {
        if (raw.length === 0) {
            throw makeInvalidArgError(`${label} cannot be empty`);
        }
        const out = new Float32Array(raw.length);
        for (let i = 0; i < raw.length; i++) {
            const elem = raw[i];
            if (typeof elem !== 'number' || !Number.isFinite(elem)) {
                throw makeInvalidArgError(`${label} contains non-finite value at index ${i}`);
            }
            const f = Math.fround(elem);
            if (!Number.isFinite(f)) {
                throw makeInvalidArgError(`${label} value overflows float32 at index ${i}`);
            }
            out[i] = f;
        }
        return out;
    }
    throw makeInvalidArgError(`${label} must be a Float32Array, Float64Array, or Array of finite numbers`);
}

function validateFiniteHash(value, label = 'Vector item hash') {
    if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
        throw makeInvalidArgError(`${label} must be a finite number`);
    }
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num)) {
        throw makeInvalidArgError(`${label} must be a finite number`);
    }
    return Object.is(num, -0) ? 0 : num;
}

function computeInvNorm(vec) {
    let sumSq = 0;
    for (let i = 0; i < vec.length; i++) {
        const x = vec[i];
        sumSq += x * x;
    }
    if (sumSq <= 0 || !Number.isFinite(sumSq)) {
        return 0;
    }
    const inv = 1 / Math.sqrt(sumSq);
    return Number.isFinite(inv) ? Math.fround(inv) : 0;
}

function scoreInMemoryItems(items, dimension, queryVector, { topK = 10, threshold = 0, includeVectors = false } = {}) {
    const qf = validateFloat32Vector(queryVector, 'Query vector');
    if (items.length === 0 || topK <= 0) {
        return [];
    }
    if (dimension !== qf.length) {
        throw Object.assign(
            new Error(`Query vector dimension mismatch: index expects ${dimension}, query has ${qf.length}`),
            { code: 'LVEC_DIM_MISMATCH' },
        );
    }
    const qInv = computeInvNorm(qf);
    if (!(qInv > 0)) {
        return [];
    }
    const qNorm = new Float32Array(qf.length);
    for (let i = 0; i < qf.length; i++) {
        const scaled = qf[i] * qInv;
        qNorm[i] = Number.isFinite(scaled) ? scaled : 0;
    }

    const scored = [];
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!(item.invNorm > 0) || !Number.isFinite(item.invNorm)) {
            continue;
        }
        let dot = 0;
        const v = item.vector;
        for (let d = 0; d < qNorm.length; d++) {
            dot += qNorm[d] * v[d];
        }
        const candidate = dot * item.invNorm;
        if (!Number.isFinite(candidate)) {
            continue;
        }
        if (candidate >= threshold) {
            scored.push({ i, score: candidate });
        }
    }
    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.i - b.i));
    return scored.slice(0, topK).map(({ i, score }) => {
        const item = items[i];
        const hit = {
            rowIndex: i,
            score,
            hash: item.hash,
            metadataJson: item.metadataJson,
        };
        if (includeVectors) {
            hit.vector = Array.from(item.vector);
        }
        return hit;
    });
}

function normalizeNativeError(err) {
    if (err?.code === 'LVEC_CORRUPT') {
        return new VectorIndexCorruptError(err.message, { cause: err });
    }
    if (err?.code === 'LVEC_INVALID_ARG' && err.status === undefined) {
        err.status = 400;
    }
    return err;
}

/**
 * Parses a legacy `index.json` (plus any external `metadataFile` companions)
 * into validated in-memory items without mutating disk.
 *
 * @param {string} folderPath
 * @returns {Promise<{ items: Array<{ hash: number, vector: Float32Array, invNorm: number, metadataJson: string }>, dimension: number, externalMetaFiles: string[] }>}
 */
async function parseLegacyVectorIndex(folderPath) {
    const legacyPath = path.join(folderPath, LEGACY_INDEX_FILE_NAME);
    let parsed;
    try {
        const raw = await fs.promises.readFile(legacyPath, 'utf8');
        parsed = JSON.parse(raw);
    } catch (err) {
        throw new VectorIndexCorruptError(`Legacy vector index corrupted at ${legacyPath}: ${err.message}`, { cause: err });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.items)) {
        throw new VectorIndexCorruptError(`Legacy vector index has invalid schema at ${legacyPath}`);
    }

    /** @type {string[]} */
    const externalMetaFiles = [];
    /** @type {Array<{ hash: number, vector: Float32Array, invNorm: number, metadataJson: string }>} */
    const items = [];
    let dimension = 0;

    for (const rawItem of parsed.items) {
        if (!rawItem || !Array.isArray(rawItem.vector) || rawItem.vector.length === 0) {
            throw new VectorIndexCorruptError(`Legacy vector item has invalid vector at ${legacyPath}`);
        }
        let metadata = (rawItem.metadata && typeof rawItem.metadata === 'object' && !Array.isArray(rawItem.metadata))
            ? rawItem.metadata
            : {};
        if (typeof rawItem.metadataFile === 'string' && rawItem.metadataFile) {
            const safeBase = path.basename(rawItem.metadataFile);
            if (safeBase !== rawItem.metadataFile) {
                throw new VectorIndexCorruptError(`Legacy vector item has unsafe metadataFile "${rawItem.metadataFile}" at ${legacyPath}`);
            }
            const metaPath = path.join(folderPath, safeBase);
            let parsedMeta;
            try {
                parsedMeta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
            } catch (err) {
                throw new VectorIndexCorruptError(`Legacy vector metadata corrupted at ${metaPath}: ${err.message}`, { cause: err });
            }
            if (!parsedMeta || typeof parsedMeta !== 'object' || Array.isArray(parsedMeta)) {
                throw new VectorIndexCorruptError(`Legacy vector metadata has invalid schema at ${metaPath}`);
            }
            metadata = parsedMeta;
            externalMetaFiles.push(metaPath);
        }

        const fvec = new Float32Array(rawItem.vector.length);
        for (let i = 0; i < rawItem.vector.length; i++) {
            const num = Number(rawItem.vector[i]);
            const f = Math.fround(num);
            if (!Number.isFinite(num) || !Number.isFinite(f)) {
                throw new VectorIndexCorruptError(`Legacy vector item contains non-finite coordinate at ${legacyPath}`);
            }
            fvec[i] = f;
        }
        if (dimension === 0) {
            dimension = fvec.length;
        } else if (fvec.length !== dimension) {
            throw new VectorIndexCorruptError(
                `Legacy vector index has inconsistent dimensions (${dimension} vs ${fvec.length}) at ${legacyPath}`,
            );
        }

        let hash = 0;
        if (metadata.hash !== undefined && metadata.hash !== null) {
            const parsedHash = Number(metadata.hash);
            if (!Number.isFinite(parsedHash) || typeof metadata.hash === 'boolean' || metadata.hash === '') {
                throw new VectorIndexCorruptError(`Legacy vector item has non-finite hash at ${legacyPath}`);
            }
            hash = Object.is(parsedHash, -0) ? 0 : parsedHash;
        }

        items.push({
            hash,
            vector: fvec,
            invNorm: computeInvNorm(fvec),
            metadataJson: JSON.stringify(metadata),
        });
    }

    return { items, dimension, externalMetaFiles };
}

async function discoverLegacyExternalMetaFiles(folderPath, legacyPath) {
    /** @type {string[]} */
    const externalMetaFiles = [];
    try {
        const parsed = JSON.parse(await fs.promises.readFile(legacyPath, 'utf8'));
        if (parsed && Array.isArray(parsed.items)) {
            for (const rawItem of parsed.items) {
                if (typeof rawItem?.metadataFile === 'string' && rawItem.metadataFile) {
                    const safeBase = path.basename(rawItem.metadataFile);
                    if (safeBase === rawItem.metadataFile) {
                        externalMetaFiles.push(path.join(folderPath, safeBase));
                    }
                }
            }
        }
    } catch {
        // Leftover index.json cleanup after crash: valid index.lvec is already committed.
    }
    return externalMetaFiles;
}

/**
 * Performs an explicit one-time migration from a legacy `index.json` vector
 * directory to `index.lvec`, deleting the legacy files only after the atomic
 * `index.lvec` file has been committed. If a prior process crashed after
 * committing `index.lvec` but before removing `index.json`, completes the
 * cleanup on resume.
 *
 * Lock order is strictly `wrapWrite` (sync write gate) -> `withCollectionLock`
 * to prevent lock-order inversion with gated write endpoints.
 *
 * @param {string} folderPath
 * @param {{ wrapWrite?: <T>(fn: () => Promise<T>) => Promise<T> }} [options]
 * @returns {Promise<boolean>} true if a migration or resumed cleanup was performed
 */
export async function migrateLegacyVectorIndexIfNeeded(folderPath, { wrapWrite } = {}) {
    const lvecPath = path.join(folderPath, LVEC_FILE_NAME);
    const legacyPath = path.join(folderPath, LEGACY_INDEX_FILE_NAME);
    if (!fs.existsSync(legacyPath)) {
        return false;
    }
    if (fs.existsSync(lvecPath) && !isDiskWritable()) {
        return false;
    }

    assertWritable();
    const nativeVec = requireNativeVector();

    const executeLocked = () => withCollectionLock(folderPath, async () => {
        if (!fs.existsSync(legacyPath)) {
            return false;
        }
        assertWritable();

        if (fs.existsSync(lvecPath)) {
            try {
                await nativeVec.inspectAsync(lvecPath);
            } catch (err) {
                throw normalizeNativeError(err);
            }
            const leftoverMetaFiles = await discoverLegacyExternalMetaFiles(folderPath, legacyPath);
            await fs.promises.rm(legacyPath, { force: true });
            for (const metaPath of leftoverMetaFiles) {
                await fs.promises.rm(metaPath, { force: true });
            }
            return true;
        }

        const { items: migratedItems, externalMetaFiles } = await parseLegacyVectorIndex(folderPath);
        try {
            if (migratedItems.length === 0) {
                await nativeVec.createEmptyAsync(lvecPath);
            } else {
                await nativeVec.upsertBatchAsync(
                    lvecPath,
                    migratedItems.map(({ hash, vector, metadataJson }) => ({ hash, vector, metadataJson })),
                );
            }
        } catch (err) {
            if (err?.code === 'LVEC_DIM_MISMATCH') {
                throw new VectorIndexCorruptError(`Legacy vector index dimension mismatch at ${legacyPath}: ${err.message}`, { cause: err });
            }
            throw normalizeNativeError(err);
        }

        await fs.promises.rm(legacyPath, { force: true });
        for (const metaPath of externalMetaFiles) {
            await fs.promises.rm(metaPath, { force: true });
        }
        return true;
    });

    return typeof wrapWrite === 'function' ? await wrapWrite(executeLocked) : await executeLocked();
}

/**
 * Local vector collection backed by compact binary `index.lvec` v1 and
 * asynchronous native C++20 SIMD cosine retrieval.
 */
export class LocalVectorIndex {
    /** @type {string} */
    #folderPath;
    /** @type {string} */
    #lvecPath;
    /** @type {(<T>(fn: () => Promise<T>) => Promise<T>) | undefined} */
    #wrapMigrationWrite;

    /**
     * @param {string} folderPath
     * @param {{ wrapMigrationWrite?: <T>(fn: () => Promise<T>) => Promise<T> }} [options]
     */
    constructor(folderPath, { wrapMigrationWrite } = {}) {
        this.#folderPath = folderPath;
        this.#lvecPath = path.join(folderPath, LVEC_FILE_NAME);
        this.#wrapMigrationWrite = wrapMigrationWrite;
    }

    get folderPath() {
        return this.#folderPath;
    }

    get lvecPath() {
        return this.#lvecPath;
    }

    /**
     * Returns true if either `index.lvec` or a legacy `index.json` exists.
     * @returns {Promise<boolean>}
     */
    async isIndexCreated() {
        return fs.existsSync(this.#lvecPath)
            || fs.existsSync(path.join(this.#folderPath, LEGACY_INDEX_FILE_NAME));
    }

    /**
     * True when the collection currently only exists as a legacy `index.json`.
     * @returns {boolean}
     */
    #isUnmigratedLegacy() {
        return !fs.existsSync(this.#lvecPath)
            && fs.existsSync(path.join(this.#folderPath, LEGACY_INDEX_FILE_NAME));
    }

    /**
     * Ensures any legacy `index.json` is migrated before reading or writing.
     * @returns {Promise<boolean>}
     */
    async ensureMigrated() {
        return migrateLegacyVectorIndexIfNeeded(this.#folderPath, {
            wrapWrite: this.#wrapMigrationWrite,
        });
    }

    /**
     * Creates an empty `index.lvec` file if none exists.
     * @returns {Promise<void>}
     */
    async createIndex() {
        assertWritable();
        const nativeVec = requireNativeVector();
        if (await this.isIndexCreated()) {
            await this.ensureMigrated();
            return;
        }
        await withCollectionLock(this.#folderPath, async () => {
            if (fs.existsSync(this.#lvecPath)) {
                return;
            }
            try {
                await nativeVec.createEmptyAsync(this.#lvecPath);
            } catch (err) {
                throw normalizeNativeError(err);
            }
        });
    }

    /**
     * Lists stored item hashes without loading the vector matrix or metadata blob.
     * Serves unmigrated legacy `index.json` purely in memory during read-only mode.
     * @returns {Promise<number[]>}
     */
    async listHashes() {
        if (this.#isUnmigratedLegacy() && !isDiskWritable()) {
            const legacy = await parseLegacyVectorIndex(this.#folderPath);
            return legacy.items.map((item) => item.hash);
        }
        const nativeVec = requireNativeVector();
        await this.ensureMigrated();
        return withCollectionLock(this.#folderPath, async () => {
            try {
                return await nativeVec.listHashesAsync(this.#lvecPath);
            } catch (err) {
                throw normalizeNativeError(err);
            }
        });
    }

    /**
     * Appends a batch of items atomically (preserving multi-chunk items that
     * share a document or message hash).
     * @param {Array<{ vector: number[] | Float32Array, metadata: Record<string, any> }>} items
     * @returns {Promise<{ count: number, dimension: number }>}
     */
    async upsertItems(items) {
        assertWritable();
        const nativeVec = requireNativeVector();
        if (!Array.isArray(items)) {
            throw makeInvalidArgError('upsertItems requires an Array of items');
        }
        await this.ensureMigrated();
        if (items.length === 0) {
            return { count: 0, dimension: 0 };
        }
        const prepared = items.map((item) => {
            if (!item || typeof item !== 'object') {
                throw makeInvalidArgError('Each vector item must be an object');
            }
            const vec = validateFloat32Vector(item.vector, 'Item vector');
            const meta = item.metadata;
            if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
                throw makeInvalidArgError('Item metadata must be an object carrying a finite numeric hash');
            }
            const hash = validateFiniteHash(meta.hash, 'Item metadata.hash');
            return {
                hash,
                vector: vec,
                metadataJson: JSON.stringify(meta),
            };
        });

        return withCollectionLock(this.#folderPath, async () => {
            try {
                const info = await nativeVec.upsertBatchAsync(this.#lvecPath, prepared);
                return { count: info.count, dimension: info.dimension };
            } catch (err) {
                throw normalizeNativeError(err);
            }
        });
    }

    /**
     * Deletes all items whose `metadata.hash` is in `hashes`.
     * @param {number[]} hashes
     * @returns {Promise<{ deleted: number, remaining: number }>}
     */
    async deleteByHashes(hashes) {
        assertWritable();
        const nativeVec = requireNativeVector();
        if (!Array.isArray(hashes)) {
            throw makeInvalidArgError('deleteByHashes requires an Array of finite numeric hashes');
        }
        const cleanHashes = hashes.map((h) => validateFiniteHash(h, 'Delete hash'));
        await this.ensureMigrated();
        return withCollectionLock(this.#folderPath, async () => {
            try {
                return await nativeVec.deleteByHashesAsync(this.#lvecPath, cleanHashes);
            } catch (err) {
                throw normalizeNativeError(err);
            }
        });
    }

    /**
     * Queries Top-K items by cosine similarity.
     * Serves unmigrated legacy `index.json` purely in memory during read-only mode.
     * @param {number[] | Float32Array} queryVector
     * @param {number} topK
     * @param {{ threshold?: number, includeVectors?: boolean }} [options]
     * @returns {Promise<Array<{ item: { metadata: Record<string, any>, vector?: number[] }, score: number }>>}
     */
    async queryItems(queryVector, topK, { threshold = -Infinity, includeVectors = false } = {}) {
        const qvec = validateFloat32Vector(queryVector, 'Query vector');
        if (typeof topK !== 'number' || !Number.isFinite(topK) || topK < 0) {
            throw makeInvalidArgError('topK must be a non-negative finite number');
        }
        if (typeof threshold !== 'number' || Number.isNaN(threshold)) {
            throw makeInvalidArgError('threshold must be a number');
        }

        let rawHits;
        if (this.#isUnmigratedLegacy() && !isDiskWritable()) {
            const legacy = await parseLegacyVectorIndex(this.#folderPath);
            rawHits = scoreInMemoryItems(legacy.items, legacy.dimension, qvec, { topK, threshold, includeVectors });
        } else {
            const nativeVec = requireNativeVector();
            await this.ensureMigrated();
            rawHits = await withCollectionLock(this.#folderPath, async () => {
                try {
                    return await nativeVec.queryAsync(this.#lvecPath, qvec, { topK, threshold, includeVectors });
                } catch (err) {
                    throw normalizeNativeError(err);
                }
            });
        }

        return rawHits.map((hit) => {
            let metadata;
            try {
                metadata = JSON.parse(hit.metadataJson);
            } catch (err) {
                throw new VectorIndexCorruptError(`Corrupt LVEC metadata JSON at ${this.#lvecPath}: ${err.message}`, { cause: err });
            }
            const item = { metadata };
            if (includeVectors && Array.isArray(hit.vector)) {
                item.vector = hit.vector;
            }
            return { item, score: hit.score };
        });
    }
}

/**
 * Queries multiple vector collection directories off-thread via native
 * `queryMultiAsync` and returns globally sorted Top-K hits. Respects read-only
 * mode by scoring unmigrated legacy `index.json` in memory without touching disk.
 *
 * @param {Array<{ collectionId: string, folderPath: string }>} collections
 * @param {number[] | Float32Array} queryVector
 * @param {{ topK?: number, threshold?: number, wrapMigrationWrite?: <T>(fn: () => Promise<T>) => Promise<T> }} [options]
 * @returns {Promise<Array<{ collectionId: string, score: number, hash: number, metadata: Record<string, any> }>>}
 */
export async function queryMultiLocalIndexes(
    collections,
    queryVector,
    { topK = 10, threshold = 0, wrapMigrationWrite } = {},
) {
    const qvec = validateFloat32Vector(queryVector, 'Query vector');
    if (typeof topK !== 'number' || !Number.isFinite(topK) || topK < 0) {
        throw makeInvalidArgError('topK must be a non-negative finite number');
    }
    if (typeof threshold !== 'number' || Number.isNaN(threshold)) {
        throw makeInvalidArgError('threshold must be a number');
    }
    if (!Array.isArray(collections) || collections.length === 0 || topK === 0) {
        return [];
    }

    const writable = isDiskWritable();
    /** @type {Array<{ collectionId: string, lvecPath: string, folderPath: string, legacyInMemory: boolean, collectionIndex: number }>} */
    const active = [];
    for (let i = 0; i < collections.length; i++) {
        const col = collections[i];
        const idx = new LocalVectorIndex(col.folderPath, { wrapMigrationWrite });
        if (!await idx.isIndexCreated()) {
            continue;
        }
        const legacyOnly = !fs.existsSync(idx.lvecPath) && fs.existsSync(path.join(col.folderPath, LEGACY_INDEX_FILE_NAME));
        if (legacyOnly && !writable) {
            active.push({
                collectionId: col.collectionId,
                lvecPath: idx.lvecPath,
                folderPath: col.folderPath,
                legacyInMemory: true,
                collectionIndex: i,
            });
            continue;
        }
        await idx.ensureMigrated();
        active.push({
            collectionId: col.collectionId,
            lvecPath: idx.lvecPath,
            folderPath: col.folderPath,
            legacyInMemory: false,
            collectionIndex: i,
        });
    }
    if (active.length === 0) {
        return [];
    }

    const hasLegacyInMemory = active.some((a) => a.legacyInMemory);
    if (!hasLegacyInMemory) {
        const nativeVec = requireNativeVector();
        let rawHits;
        try {
            rawHits = await nativeVec.queryMultiAsync(
                active.map((a) => a.lvecPath),
                qvec,
                { topK, threshold, includeVectors: false },
            );
        } catch (err) {
            throw normalizeNativeError(err);
        }
        return rawHits.map((hit) => {
            const col = active[hit.collectionIndex];
            let metadata;
            try {
                metadata = JSON.parse(hit.metadataJson);
            } catch (err) {
                throw new VectorIndexCorruptError(`Corrupt LVEC metadata JSON at ${col.lvecPath}: ${err.message}`, { cause: err });
            }
            return {
                collectionId: col.collectionId,
                score: hit.score,
                hash: Number(metadata.hash),
                metadata,
            };
        });
    }

    // Read-only mode containing one or more unmigrated legacy `index.json` directories
    const hasNativeTargets = active.some((a) => !a.legacyInMemory);
    const nativeVec = hasNativeTargets ? requireNativeVector() : null;
    const merged = [];
    for (let idx = 0; idx < active.length; idx++) {
        const col = active[idx];
        let hits;
        if (col.legacyInMemory) {
            const legacy = await parseLegacyVectorIndex(col.folderPath);
            hits = scoreInMemoryItems(legacy.items, legacy.dimension, qvec, { topK, threshold, includeVectors: false });
        } else {
            try {
                hits = await nativeVec.queryAsync(col.lvecPath, qvec, { topK, threshold, includeVectors: false });
            } catch (err) {
                throw normalizeNativeError(err);
            }
        }
        for (let r = 0; r < hits.length; r++) {
            const hit = hits[r];
            let metadata;
            try {
                metadata = JSON.parse(hit.metadataJson);
            } catch (err) {
                throw new VectorIndexCorruptError(`Corrupt LVEC metadata JSON at ${col.lvecPath}: ${err.message}`, { cause: err });
            }
            merged.push({
                collectionIndex: idx,
                rowIndex: hit.rowIndex ?? r,
                collectionId: col.collectionId,
                score: hit.score,
                hash: Number(metadata.hash),
                metadata,
            });
        }
    }
    merged.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.collectionIndex !== b.collectionIndex) return a.collectionIndex - b.collectionIndex;
        return a.rowIndex - b.rowIndex;
    });
    return merged.slice(0, topK).map(({ collectionId, score, hash, metadata }) => ({
        collectionId,
        score,
        hash,
        metadata,
    }));
}
