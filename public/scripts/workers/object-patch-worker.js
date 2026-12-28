import { cloneJsonStructureSharingPrimitives, compare as compareJsonPatch } from '../util/fast-json-patch.js';
import { createPatchTestOperation } from '../lib/json-fingerprint.js';

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null || Object.prototype.toString.call(value) === '[object Object]';
}

function decodeJsonPointerSegment(segment) {
    return String(segment || '').replace(/~1/g, '/').replace(/~0/g, '~');
}

function getJsonPointerValue(root, path) {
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

function attachObjectPatchTests(previousState, operations) {
    const sourceOperations = Array.isArray(operations)
        ? operations.filter(op => op && typeof op === 'object')
        : [];
    if (sourceOperations.length === 0) {
        return sourceOperations;
    }

    let lastTestedPath = null;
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

function isDiffableContainer(value) {
    return isPlainObject(value) || Array.isArray(value);
}

function buildObjectPatchOperations(previousState, nextState, options = {}) {
    const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
        ? options.maxOperations
        : 2000;
    const attachTests = options?.attachTests !== false;
    const alreadyNormalized = options?.alreadyNormalized === true;
    const leftAlreadyNormalized = options?.leftAlreadyNormalized === true;

    if (!isDiffableContainer(nextState)) {
        return [];
    }

    const previous = isDiffableContainer(previousState)
        ? previousState
        : (Array.isArray(nextState) ? [] : {});
    const operations = compareJsonPatch(previous, nextState, {
        alreadyNormalized,
        leftAlreadyNormalized,
        maxOperations,
    });
    if (operations.length > maxOperations) {
        return [{
            op: 'replace',
            path: '',
            value: alreadyNormalized ? nextState : cloneJsonStructureSharingPrimitives(nextState),
        }];
    }

    return attachTests ? attachObjectPatchTests(previous, operations) : operations;
}

export function handleObjectPatchWorkerMessage(data) {
    const id = Number(data?.id);
    if (!Number.isInteger(id)) {
        return null;
    }

    const maxOperations = Number(data?.maxOperations);
    const normalizedMaxOperations = Number.isInteger(maxOperations) && maxOperations > 0 ? maxOperations : 2000;
    const attachTests = data?.attachTests !== false;

    try {
        const operations = buildObjectPatchOperations(data?.previousState, data?.nextState, {
            maxOperations: normalizedMaxOperations,
            attachTests,
            alreadyNormalized: data?.alreadyNormalized === true,
            leftAlreadyNormalized: data?.leftAlreadyNormalized === true,
        });
        return { id, ok: true, operations };
    } catch (error) {
        return { id, ok: false, error: String(error?.message || error) };
    }
}

if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
    self.addEventListener('message', (event) => {
        const reply = handleObjectPatchWorkerMessage(event?.data);
        if (reply) {
            self.postMessage(reply);
        }
    });
}
