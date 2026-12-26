import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./verify-worker.js', import.meta.url);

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

/**
 * Execute an S3 verification or pack task on the shared worker thread so
 * zlib inflation, hashing, and pack indexing never block the main event loop.
 *
 * @param {string} op
 * @param {object} payload
 * @returns {Promise<any>}
 */
export function runS3VerifyTask(op, payload) {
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
 * Evict worker-side closure cache for a removed shadow repository without
 * spawning a worker if none is running.
 *
 * @param {string} gitDir
 */
export function evictWorkerClosureCache(gitDir) {
    if (!worker) return;
    runS3VerifyTask('evictClosureCache', { gitDir }).catch(() => undefined);
}

/** Terminate the shared worker thread if it is currently running. */
export async function shutdownS3VerifyWorker() {
    const instance = worker;
    if (!instance) return;
    worker = null;
    rejectAllPending(new Error('S3 verification worker shut down'));
    await instance.terminate();
}
