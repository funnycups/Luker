// SPDX-License-Identifier: AGPL-3.0-or-later
// Chunked restore upload sessions.
//
// Restore ZIPs arrive as raw octet-stream chunks keyed by their byte offset
// (`chunks/<offset>.part`, renamed to `<offset>.chunk` once complete) so a
// failed chunk retries idempotently without renumbering the rest of the
// queue. `finalizeRestoreUpload` validates the offset chain and concatenates
// the chunks into `archive.zip`.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import writeFileAtomic from 'write-file-atomic';

import { UPLOADS_DIRECTORY } from './constants.js';
import { QuotaExceededError } from './users/quota-middleware.js';

export const RESTORE_UPLOAD_SESSIONS_ROOT = 'restore-sessions';
// Abandoned sessions are swept periodically and on init; 24h mirrors the
// cross-mode scratch GC so every upload-side leftover shares one retention policy.
export const RESTORE_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const RESTORE_UPLOAD_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
export const RESTORE_UPLOAD_ID_PATTERN = /^[0-9a-f]{32}$/;
// UI update throttle for assemble progress; purely cosmetic — emitting on
// every pipeline tick would flood the NDJSON progress stream.
const ASSEMBLE_PROGRESS_THROTTLE_MS = 100;

/** @type {Map<string, number>} Active in-flight chunk/finalize/restore leases keyed by uploadId */
const ACTIVE_UPLOAD_SESSION_LEASES = new Map();

/**
 * Marks a restore upload session as actively in use (chunk stream, finalize,
 * or archive extraction) so concurrent session pruning and background sweeps
 * never delete an active directory.
 * @param {string} uploadId
 * @returns {() => void} Idempotent release function
 */
export function acquireRestoreUploadLease(uploadId) {
    const id = String(uploadId || '');
    if (!RESTORE_UPLOAD_ID_PATTERN.test(id)) {
        return () => {};
    }
    ACTIVE_UPLOAD_SESSION_LEASES.set(id, (ACTIVE_UPLOAD_SESSION_LEASES.get(id) || 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const next = (ACTIVE_UPLOAD_SESSION_LEASES.get(id) || 1) - 1;
        if (next > 0) {
            ACTIVE_UPLOAD_SESSION_LEASES.set(id, next);
        } else {
            ACTIVE_UPLOAD_SESSION_LEASES.delete(id);
        }
    };
}

export function isRestoreUploadSessionActive(uploadId) {
    return (ACTIVE_UPLOAD_SESSION_LEASES.get(String(uploadId || '')) || 0) > 0;
}

export function getRestoreUploadSessionsRoot(dataRoot) {
    return path.join(dataRoot, UPLOADS_DIRECTORY, RESTORE_UPLOAD_SESSIONS_ROOT);
}

function resolveSessionsRootFromUploadsOrData({ dataRoot, uploadsRoot }) {
    if (typeof uploadsRoot === 'string' && uploadsRoot.trim().length > 0) {
        return path.basename(uploadsRoot) === RESTORE_UPLOAD_SESSIONS_ROOT
            ? uploadsRoot
            : path.join(uploadsRoot, RESTORE_UPLOAD_SESSIONS_ROOT);
    }
    return getRestoreUploadSessionsRoot(dataRoot);
}

export function getRestoreUploadSessionDir(dataRoot, uploadId) {
    if (!RESTORE_UPLOAD_ID_PATTERN.test(String(uploadId || ''))) {
        return null;
    }
    return path.join(getRestoreUploadSessionsRoot(dataRoot), uploadId);
}

export function getRestoreUploadArchivePath(dataRoot, uploadId) {
    const dir = getRestoreUploadSessionDir(dataRoot, uploadId);
    return dir ? path.join(dir, 'archive.zip') : null;
}

function getRestoreUploadMetaPath(dataRoot, uploadId) {
    const dir = getRestoreUploadSessionDir(dataRoot, uploadId);
    return dir ? path.join(dir, 'meta.json') : null;
}

function getRestoreUploadChunksDir(dataRoot, uploadId) {
    const dir = getRestoreUploadSessionDir(dataRoot, uploadId);
    return dir ? path.join(dir, 'chunks') : null;
}

export async function createRestoreUploadSession({ dataRoot, handle, fileName, size, createdAt = new Date().toISOString() }) {
    const uploadId = crypto.randomBytes(16).toString('hex');
    const dir = getRestoreUploadSessionDir(dataRoot, uploadId);
    await fsPromises.mkdir(path.join(dir, 'chunks'), { recursive: true });
    const meta = { handle, fileName, size, createdAt };
    await writeFileAtomic(getRestoreUploadMetaPath(dataRoot, uploadId), JSON.stringify(meta), 'utf8');
    return { uploadId, meta };
}

export async function readRestoreUploadMeta(dataRoot, uploadId) {
    const metaPath = getRestoreUploadMetaPath(dataRoot, uploadId);
    if (!metaPath) {
        return null;
    }
    try {
        return JSON.parse(await fsPromises.readFile(metaPath, 'utf8'));
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return null;
        }
        throw err;
    }
}

/**
 * Measures stored payload bytes inside a single restore upload session
 * (excluding a specific chunk offset when that offset is being overwritten).
 * @param {string} sessionDir
 * @param {{ excludeChunkOffset?: number | null }} [options]
 * @returns {Promise<number>}
 */
async function measureSessionStoredBytes(sessionDir, { excludeChunkOffset = null } = {}) {
    let total = 0;
    const archiveStat = await fsPromises.stat(path.join(sessionDir, 'archive.zip')).catch(() => null);
    if (archiveStat?.isFile()) {
        total += archiveStat.size;
    }
    const chunksDir = path.join(sessionDir, 'chunks');
    const chunkNames = await fsPromises.readdir(chunksDir).catch(() => []);
    const excludedChunkName = Number.isInteger(excludeChunkOffset) && excludeChunkOffset >= 0
        ? `${excludeChunkOffset}.chunk`
        : '';
    const excludedPartName = Number.isInteger(excludeChunkOffset) && excludeChunkOffset >= 0
        ? `${excludeChunkOffset}.part`
        : '';
    for (const name of chunkNames) {
        if (name === excludedChunkName || name === excludedPartName) {
            continue;
        }
        const stat = await fsPromises.stat(path.join(chunksDir, name)).catch(() => null);
        if (stat?.isFile()) {
            total += stat.size;
        }
    }
    return total;
}

/**
 * Lists all pending restore upload sessions belonging to `handle`, sorted
 * oldest-first, along with total declared and stored bytes.
 * @param {{ dataRoot: string, handle: string, currentUploadId?: string, excludeChunkOffset?: number | null }} options
 * @returns {Promise<{ totalDeclaredBytes: number, totalStoredBytes: number, sessions: Array<{ uploadId: string, size: number, storedBytes: number, createdMs: number }> }>}
 */
export async function getPendingRestoreUploadsForHandle({
    dataRoot,
    handle,
    currentUploadId = '',
    excludeChunkOffset = null,
}) {
    const root = getRestoreUploadSessionsRoot(dataRoot);
    let names;
    try {
        names = await fsPromises.readdir(root);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { totalDeclaredBytes: 0, totalStoredBytes: 0, sessions: [] };
        }
        throw err;
    }

    const sessions = [];
    let totalDeclaredBytes = 0;
    let totalStoredBytes = 0;

    for (const name of names) {
        if (!RESTORE_UPLOAD_ID_PATTERN.test(name)) {
            continue;
        }
        const meta = await readRestoreUploadMeta(dataRoot, name).catch(() => null);
        if (!meta || meta.handle !== handle) {
            continue;
        }
        const sessionDir = path.join(root, name);
        const storedBytes = await measureSessionStoredBytes(sessionDir, {
            excludeChunkOffset: name === currentUploadId ? excludeChunkOffset : null,
        });
        const declaredSize = Number.isFinite(meta.size) && meta.size > 0 ? meta.size : 0;
        const parsedCreated = Date.parse(meta.createdAt || '');
        const createdMs = Number.isFinite(parsedCreated)
            ? parsedCreated
            : ((await fsPromises.stat(sessionDir).catch(() => null))?.mtimeMs || 0);
        sessions.push({
            uploadId: name,
            size: declaredSize,
            storedBytes,
            createdMs,
            active: isRestoreUploadSessionActive(name),
        });
        totalDeclaredBytes += declaredSize;
        totalStoredBytes += storedBytes;
    }

    sessions.sort((a, b) => a.createdMs - b.createdMs);
    return { totalDeclaredBytes, totalStoredBytes, sessions };
}

/**
 * Stream one chunk onto disk. The body goes to `<offset>.part` and is only
 * renamed to `<offset>.chunk` after the whole request arrived, so an
 * interrupted upload never leaves a chunk the finalize pass would trust.
 * Retrying the same offset truncates the stale `.part` (write streams default
 * to the 'w' flag).
 */
export async function writeRestoreUploadChunk({
    dataRoot,
    uploadId,
    offset,
    stream,
    declaredSize,
    maxQuotaBytes = Infinity,
    quotaUsedBytes = 0,
    quotaLimitBytes = -1,
}) {
    const releaseLease = acquireRestoreUploadLease(uploadId);
    const chunksDir = getRestoreUploadChunksDir(dataRoot, uploadId);
    const partPath = path.join(chunksDir, `${offset}.part`);
    const finalPath = path.join(chunksDir, `${offset}.chunk`);
    const remaining = declaredSize - offset;
    const enforceQuota = Number.isFinite(maxQuotaBytes);
    let bytes = 0;
    const counter = new Transform({
        transform(chunk, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > remaining) {
                callback(new RangeError('chunk_exceeds_declared_size'));
                return;
            }
            if (enforceQuota && bytes > maxQuotaBytes) {
                callback(new QuotaExceededError(quotaUsedBytes + bytes, quotaLimitBytes));
                return;
            }
            callback(null, chunk);
        },
    });
    try {
        try {
            await pipeline(stream, counter, fs.createWriteStream(partPath));
        } catch (err) {
            await fsPromises.rm(partPath, { force: true }).catch(() => {});
            throw err;
        }
        if (bytes === 0) {
            await fsPromises.rm(partPath, { force: true }).catch(() => {});
            throw new RangeError('empty_chunk');
        }
        await fsPromises.rename(partPath, finalPath);
        return { bytes };
    } finally {
        releaseLease();
    }
}

export async function finalizeRestoreUpload({ dataRoot, uploadId, meta, onProgress = null }) {
    const releaseLease = acquireRestoreUploadLease(uploadId);
    try {
        const dir = getRestoreUploadSessionDir(dataRoot, uploadId);
        const archivePath = path.join(dir, 'archive.zip');
        const declaredSize = meta.size;

        // Idempotent: a completed archive short-circuits a finalize retry — the
        // concat below is the expensive part.
        try {
            const stat = await fsPromises.stat(archivePath);
            if (stat.isFile() && stat.size === declaredSize) {
                return { size: declaredSize };
            }
        } catch (err) {
            if (err?.code !== 'ENOENT') {
                throw err;
            }
        }

        const chunksDir = path.join(dir, 'chunks');
        const names = await fsPromises.readdir(chunksDir).catch((err) => {
            if (err?.code === 'ENOENT') return [];
            throw err;
        });
        const chunks = [];
        for (const name of names) {
            const match = /^(\d+)\.chunk$/.exec(name);
            if (!match) {
                continue; // *.part and anything unexpected are never trusted
            }
            const chunkPath = path.join(chunksDir, name);
            const stat = await fsPromises.stat(chunkPath);
            chunks.push({ offset: Number(match[1]), size: stat.size, path: chunkPath });
        }
        chunks.sort((a, b) => a.offset - b.offset);

        let cursor = 0;
        for (const chunk of chunks) {
            if (chunk.offset !== cursor) {
                throw makeUploadIncompleteError(`missing chunk at offset ${cursor}`, cursor);
            }
            cursor += chunk.size;
        }
        if (cursor !== declaredSize) {
            throw makeUploadIncompleteError(`assembled ${cursor} of ${declaredSize} bytes`, cursor);
        }

        const partPath = `${archivePath}.part`;
        await fsPromises.rm(partPath, { force: true });
        let copied = 0;
        let lastEmit = 0;
        const counter = new Transform({
            transform(data, _encoding, callback) {
                copied += data.length;
                if (onProgress) {
                    const now = Date.now();
                    if (now - lastEmit >= ASSEMBLE_PROGRESS_THROTTLE_MS || copied === declaredSize) {
                        lastEmit = now;
                        onProgress({ copied, total: declaredSize });
                    }
                }
                callback(null, data);
            },
        });
        const chunkSource = Readable.from(async function* () {
            for (const chunk of chunks) {
                yield* fs.createReadStream(chunk.path);
            }
        }());
        await pipeline(chunkSource, counter, fs.createWriteStream(partPath));
        await fsPromises.rename(partPath, archivePath);
        await fsPromises.rm(chunksDir, { recursive: true, force: true });
        return { size: declaredSize };
    } finally {
        releaseLease();
    }
}

function makeUploadIncompleteError(message, missingOffset) {
    const error = new Error(`upload_incomplete: ${message}`);
    error.code = 'UPLOAD_INCOMPLETE';
    error.missingOffset = missingOffset;
    return error;
}

export async function deleteRestoreUploadSession({ dataRoot, uploadId }) {
    const dir = getRestoreUploadSessionDir(dataRoot, uploadId);
    if (!dir) {
        return false;
    }
    await fsPromises.rm(dir, { recursive: true, force: true });
    return true;
}

export async function sweepStaleRestoreUploadSessions({ dataRoot, uploadsRoot, maxAgeMs = RESTORE_UPLOAD_TTL_MS, now = Date.now() }) {
    const root = resolveSessionsRootFromUploadsOrData({ dataRoot, uploadsRoot });
    let names;
    try {
        names = await fsPromises.readdir(root);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { scanned: 0, removed: 0 };
        }
        throw err;
    }
    let scanned = 0;
    let removed = 0;
    for (const name of names) {
        if (!RESTORE_UPLOAD_ID_PATTERN.test(name)) {
            continue;
        }
        scanned += 1;
        if (isRestoreUploadSessionActive(name)) {
            continue;
        }
        const dir = path.join(root, name);
        let newestMs = 0;
        // Chunk writes refresh `chunks/` mtime, not the session dir's, so
        // both must be considered or a long in-flight upload gets swept.
        for (const candidate of [dir, path.join(dir, 'chunks')]) {
            try {
                newestMs = Math.max(newestMs, (await fsPromises.stat(candidate)).mtimeMs);
            } catch { /* missing candidate — ignore */ }
        }
        if (newestMs > 0 && now - newestMs > maxAgeMs) {
            try {
                await fsPromises.rm(dir, { recursive: true, force: true });
                removed += 1;
            } catch { /* best-effort */ }
        }
    }
    return { scanned, removed };
}

/**
 * Starts a periodic unref'd sweeper that removes expired chunked restore upload
 * sessions under `uploadsRoot`. Returns a stop function for graceful shutdown.
 * @param {string} uploadsRoot Path to `<dataRoot>/_uploads` (or its `restore-sessions` subdir)
 * @param {{ intervalMs?: number, maxAgeMs?: number }} [options]
 * @returns {() => void}
 */
export function startRestoreUploadSessionSweeper(
    uploadsRoot,
    { intervalMs = RESTORE_UPLOAD_SWEEP_INTERVAL_MS, maxAgeMs = RESTORE_UPLOAD_TTL_MS, onSweep = null } = {},
) {
    let stopped = false;
    const timer = setInterval(() => {
        if (stopped) {
            return;
        }
        sweepStaleRestoreUploadSessions({ uploadsRoot, maxAgeMs })
            .then((result) => {
                onSweep?.(result);
            })
            .catch((err) => {
                console.warn('[restore-uploads] periodic sweep failed:', err?.message || err);
            });
    }, intervalMs);

    if (typeof timer.unref === 'function') {
        timer.unref();
    }

    return function stopRestoreUploadSessionSweeper() {
        if (stopped) {
            return;
        }
        stopped = true;
        clearInterval(timer);
    };
}
