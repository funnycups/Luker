import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { getNativeGit } from '../../../native/sync-git.js';
import { serverDirectory } from '../../../server-directory.js';
import { syncError } from '../../errors.js';
import { decryptObject, encryptObject } from './crypto.js';

const WORKER_URL = pathToFileURL(path.join(serverDirectory, 'src', 'sync', 'backends', 's3', 'verify-worker.js'));

let worker = null;
let nextId = 1;
const pending = new Map();

function deserializeError(info) {
    const error = new Error(info?.message || 'S3 verification worker failed');
    if (info?.name) error.name = info.name;
    if (info?.code) error.code = info.code;
    return error;
}

function syncWorkerRef() {
    if (!worker) return;
    if (pending.size > 0) worker.ref();
    else worker.unref();
}

function rejectAllPending(error) {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
}

function ensureWorker() {
    if (worker) return worker;
    const instance = new Worker(WORKER_URL);
    instance.on('message', message => {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        syncWorkerRef();
        if (message.ok) entry.resolve(message.result);
        else entry.reject(deserializeError(message.error));
    });
    instance.on('error', error => {
        if (worker === instance) worker = null;
        rejectAllPending(error);
    });
    instance.on('exit', code => {
        if (worker === instance) worker = null;
        if (pending.size > 0) {
            rejectAllPending(new Error(`S3 verification worker exited with code ${code}`));
        }
    });
    worker = instance;
    syncWorkerRef();
    return instance;
}

async function runNativeS3VerifyTask(nativeGit, op, payload) {
    switch (op) {
        case 'inspectPacks':
            return nativeGit.verifyS3InspectPacksAsync(payload);
        case 'verifyClosures':
            return nativeGit.verifyS3ClosuresAsync({
                gitDir: payload.gitDir,
                oids: payload.oids,
                generation: payload.generation ?? 0,
            });
        case 'evictClosureCache':
            return nativeGit.evictS3ClosureCache(payload.gitDir);
        case 'prepareIncomingPack': {
            nativeGit.assertS3SafePath(payload.paths, payload.incomingFile);
            const stat = await fs.lstat(payload.incomingFile);
            if (!stat.isFile()) {
                throw syncError('S3_PACK_INVALID', 'Invalid installed S3 pack');
            }
            const envelope = await fs.readFile(payload.incomingFile);
            const pack = decryptObject({
                key: Buffer.from(payload.key),
                keyId: payload.keyId,
                context: payload.context,
                domain: 'pack',
                relativeKey: payload.relativeKey,
                envelope,
            });
            return nativeGit.prepareS3PackAsync({
                paths: payload.paths,
                qRoot: payload.qRoot,
                pack,
                knownObjects: payload.knownObjects,
            });
        }
        case 'packAndEncryptObjects': {
            const packed = await nativeGit.packS3ObjectsAsync({
                gitDir: payload.gitDir,
                oid: payload.oid,
                remoteOid: payload.remoteOid ?? '',
            });
            if (packed.empty) {
                return { empty: true };
            }
            const bytes = encryptObject({
                key: Buffer.from(payload.key),
                keyId: payload.keyId,
                context: payload.context,
                domain: 'pack',
                relativeKey: payload.relativeKey,
                plaintext: packed.packfile,
            });
            await fs.writeFile(payload.stagePath, bytes, { flag: 'wx', mode: 0o600 });
            return { empty: false, size: bytes.length };
        }
        default:
            throw new Error(`Unknown S3 verify worker op: ${op}`);
    }
}

/**
 * Execute an S3 verification or pack task via the native C++20 libuv thread-pool
 * engine when attached, or on the shared worker thread otherwise, so zlib
 * inflation, hashing, and pack indexing never block the main event loop.
 *
 * @param {string} op
 * @param {object} payload
 * @returns {Promise<any>}
 */
export function runS3VerifyTask(op, payload) {
    const nativeGit = getNativeGit();
    if (nativeGit) {
        return runNativeS3VerifyTask(nativeGit, op, payload);
    }

    const instance = ensureWorker();
    const id = nextId++;
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        syncWorkerRef();
        try {
            instance.postMessage({ id, op, payload });
        } catch (error) {
            pending.delete(id);
            syncWorkerRef();
            reject(error);
        }
    });
}

/**
 * Evict worker-side and native-side closure cache for a removed shadow
 * repository without spawning a worker if none is running.
 *
 * @param {string} gitDir
 */
export function evictWorkerClosureCache(gitDir) {
    const nativeGit = getNativeGit();
    if (nativeGit) {
        nativeGit.evictS3ClosureCache(gitDir);
    }
    if (!worker) return;
    const instance = worker;
    const id = nextId++;
    new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        syncWorkerRef();
        try {
            instance.postMessage({ id, op: 'evictClosureCache', payload: { gitDir } });
        } catch (error) {
            pending.delete(id);
            syncWorkerRef();
            reject(error);
        }
    }).catch(() => undefined);
}

/** Terminate the shared worker thread if it is currently running. */
export async function shutdownS3VerifyWorker() {
    const instance = worker;
    if (!instance) return;
    worker = null;
    rejectAllPending(new Error('S3 verification worker shut down'));
    await instance.terminate();
}
