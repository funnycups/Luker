// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolvePublicAssetUrl } from './asset-url.js';
import { isPlainObject } from './chat-integrity-recovery.js';
import { createPatchTestOperation } from './json-fingerprint.js';
import {
    applyPatch as applyJsonPatch,
    cloneJsonStructureSharingPrimitives,
    compare as compareJsonPatch,
} from '../util/fast-json-patch.js';
import { cloneAsJsonWire } from '../util/json-clone.js';

let objectPatchWorker = null;
let objectPatchWorkerSequence = 0;
const objectPatchWorkerPending = new Map();

export function normalizeJsonObject(value) {
    const normalized = cloneAsJsonWire(value);
    return isPlainObject(normalized) ? normalized : {};
}

export function decodeJsonPointerSegment(segment) {
    return String(segment || '').replace(/~1/g, '/').replace(/~0/g, '~');
}

export function getJsonPointerValue(root, path) {
    if (path === '') {
        return { found: true, value: root };
    }
    if (typeof path !== 'string' || !path.startsWith('/')) {
        return { found: false, value: undefined };
    }
    const segments = path.slice(1).split('/').map(decodeJsonPointerSegment);
    let cursor = root;
    for (const segment of segments) {
        if (Array.isArray(cursor)) {
            if (segment === '-') {
                return { found: false, value: undefined };
            }
            const index = Number(segment);
            if (!Number.isInteger(index) || index < 0 || index >= cursor.length) {
                return { found: false, value: undefined };
            }
            cursor = cursor[index];
            continue;
        }
        if (!cursor || typeof cursor !== 'object' || !(segment in cursor)) {
            return { found: false, value: undefined };
        }
        cursor = cursor[segment];
    }
    return { found: true, value: cursor };
}

export function attachDiffPatchTests(previousState, operations) {
    const sourceOperations = Array.isArray(operations)
        ? operations.filter(op => op && typeof op === 'object')
        : [];
    if (sourceOperations.length === 0) {
        return sourceOperations;
    }

    let lastTestedPath = null;
    /** @type {object[]} */
    const guardedOperations = [];

    for (const operation of sourceOperations) {
        const opName = String(operation.op || '').trim().toLowerCase();
        const path = typeof operation.path === 'string' ? operation.path : null;
        if (opName === 'test') {
            guardedOperations.push(operation);
            if (typeof path === 'string') {
                lastTestedPath = path;
            }
            continue;
        }

        const shouldAddTest = (opName === 'replace' || opName === 'remove')
            && typeof path === 'string'
            && path !== lastTestedPath;
        if (shouldAddTest) {
            const resolved = getJsonPointerValue(previousState, path);
            if (resolved.found) {
                guardedOperations.push(createPatchTestOperation(path, resolved.value));
                lastTestedPath = path;
            }
        }

        guardedOperations.push(operation);

        if (opName === 'add' || opName === 'remove') {
            lastTestedPath = null;
        }
    }

    return guardedOperations;
}

export function attachObjectPatchTests(previousState, operations) {
    const sourceOperations = Array.isArray(operations)
        ? operations.filter(op => op && typeof op === 'object')
        : [];
    if (sourceOperations.length === 0) {
        return sourceOperations;
    }

    let workingState = cloneAsJsonWire(previousState);
    let lastTestedPath = null;
    /** @type {object[]} */
    const guardedOperations = [];

    for (const operation of sourceOperations) {
        const opName = String(operation.op || '').trim().toLowerCase();
        const path = typeof operation.path === 'string' ? operation.path : null;
        if (opName === 'test') {
            guardedOperations.push(operation);
            if (typeof path === 'string') {
                lastTestedPath = path;
            }
            continue;
        }

        const shouldAddTest = (opName === 'replace' || opName === 'remove')
            && typeof path === 'string'
            && path !== lastTestedPath;
        if (shouldAddTest) {
            const resolved = getJsonPointerValue(workingState, path);
            if (resolved.found) {
                guardedOperations.push(createPatchTestOperation(path, resolved.value));
                lastTestedPath = path;
            }
        }

        guardedOperations.push(operation);

        try {
            const patchResult = applyJsonPatch(workingState, [operation], true, true);
            workingState = patchResult?.newDocument;
        } catch {
            // Keep operation list intact even if local simulation fails.
        }

        if (opName === 'add' || opName === 'remove') {
            lastTestedPath = null;
        }
    }

    return guardedOperations;
}

function isDiffableContainer(value) {
    return isPlainObject(value) || Array.isArray(value);
}

function buildDiffablePatchOperations(previousState, nextState, {
    maxOperations = 2000,
    alreadyNormalized = false,
    leftAlreadyNormalized = false,
    attachTests = true,
} = {}) {
    if (!isDiffableContainer(nextState)) {
        return [];
    }
    const previous = isDiffableContainer(previousState)
        ? previousState
        : (Array.isArray(nextState) ? [] : {});
    const operations = compareJsonPatch(previous, nextState, { alreadyNormalized, leftAlreadyNormalized, maxOperations });
    if (operations.length > maxOperations) {
        return [{
            op: 'replace',
            path: '',
            value: alreadyNormalized ? nextState : cloneJsonStructureSharingPrimitives(nextState),
        }];
    }
    return attachTests ? attachDiffPatchTests(previous, operations) : operations;
}

export function buildObjectPatchOperations(previousState, nextState, options = {}) {
    const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
        ? options.maxOperations
        : 2000;
    const alreadyNormalized = options?.alreadyNormalized === true;
    const leftAlreadyNormalized = options?.leftAlreadyNormalized === true;
    const attachTests = options?.attachTests !== false;
    if (!isPlainObject(nextState)) {
        return [];
    }
    const previous = isPlainObject(previousState) ? previousState : {};
    return buildDiffablePatchOperations(previous, nextState, {
        maxOperations,
        alreadyNormalized,
        leftAlreadyNormalized,
        attachTests,
    });
}

export function cleanupObjectPatchWorker(error = null) {
    if (objectPatchWorker) {
        objectPatchWorker.terminate();
        objectPatchWorker = null;
    }

    if (objectPatchWorkerPending.size > 0) {
        const pendingRequests = Array.from(objectPatchWorkerPending.values());
        objectPatchWorkerPending.clear();
        const rejectionError = error || new Error('Object patch worker terminated');
        for (const request of pendingRequests) {
            clearTimeout(request.timeoutId);
            request.reject(rejectionError);
        }
    }
}

function ensureObjectPatchWorker() {
    if (typeof Worker === 'undefined') {
        return null;
    }

    if (objectPatchWorker) {
        return objectPatchWorker;
    }

    try {
        objectPatchWorker = new Worker(resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'), { type: 'module' });
    } catch (error) {
        console.warn('Failed to initialize object patch worker', error);
        objectPatchWorker = null;
        return null;
    }

    objectPatchWorker.addEventListener('message', (event) => {
        const id = Number(event?.data?.id);
        if (!Number.isInteger(id)) {
            return;
        }

        const pending = objectPatchWorkerPending.get(id);
        if (!pending) {
            return;
        }

        clearTimeout(pending.timeoutId);
        objectPatchWorkerPending.delete(id);

        if (event.data?.ok) {
            pending.resolve(event.data.operations || []);
        } else {
            pending.reject(new Error(String(event.data?.error || 'Object patch worker failed')));
        }
    });

    objectPatchWorker.addEventListener('error', (event) => {
        console.warn('Object patch worker crashed', event?.error || event);
        cleanupObjectPatchWorker(event?.error || new Error('Object patch worker crashed'));
    });

    return objectPatchWorker;
}

export async function buildObjectPatchOperationsWithWorker(previousState, nextState, options = {}) {
    const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
        ? options.maxOperations
        : 2000;
    const timeoutMs = Number.isInteger(options?.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : 15000;
    const attachTests = options?.attachTests !== false;
    const alreadyNormalized = options?.alreadyNormalized === true;
    const leftAlreadyNormalized = options?.leftAlreadyNormalized === true;

    const worker = ensureObjectPatchWorker();
    if (!worker) {
        return buildDiffablePatchOperations(previousState, nextState, {
            maxOperations,
            alreadyNormalized,
            leftAlreadyNormalized,
            attachTests,
        });
    }

    return await new Promise((resolve, reject) => {
        const id = ++objectPatchWorkerSequence;
        const timeoutId = setTimeout(() => {
            objectPatchWorkerPending.delete(id);
            reject(new Error('Object patch worker timeout'));
        }, timeoutMs);

        objectPatchWorkerPending.set(id, { resolve, reject, timeoutId });

        try {
            worker.postMessage({
                id,
                previousState,
                nextState,
                maxOperations,
                attachTests,
                alreadyNormalized,
                leftAlreadyNormalized,
            });
        } catch (error) {
            clearTimeout(timeoutId);
            objectPatchWorkerPending.delete(id);
            reject(error);
        }
    });
}

export async function buildObjectPatchOperationsAsync(previousState, nextState, options = {}) {
    const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
        ? options.maxOperations
        : 2000;
    const alreadyNormalized = options?.alreadyNormalized === true;
    const leftAlreadyNormalized = options?.leftAlreadyNormalized === true;
    const attachTests = options?.attachTests !== false;
    const next = isPlainObject(nextState) ? nextState : null;
    if (!next) {
        return [];
    }

    const previous = isPlainObject(previousState) ? previousState : {};

    try {
        return await buildObjectPatchOperationsWithWorker(previous, next, {
            ...options,
            attachTests,
            alreadyNormalized,
            leftAlreadyNormalized,
        });
    } catch (error) {
        console.warn('Falling back to synchronous object patch diff', error);
        return buildObjectPatchOperations(previous, next, {
            maxOperations,
            alreadyNormalized,
            leftAlreadyNormalized,
            attachTests,
        });
    }
}
