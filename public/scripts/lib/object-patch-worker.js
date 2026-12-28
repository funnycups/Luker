// SPDX-License-Identifier: AGPL-3.0-or-later

import { isPlainObject } from './chat-integrity-recovery.js';
import { createPatchTestOperation } from './json-fingerprint.js';
import {
    applyPatch as applyJsonPatch,
    cloneJsonStructureSharingPrimitives,
    compare as compareJsonPatch,
} from '../util/fast-json-patch.js';
import { cloneAsJsonWire } from '../util/json-clone.js';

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

export function buildDiffablePatchOperations(previousState, nextState, {
    maxOperations = 2000,
    alreadyNormalized = false,
    leftAlreadyNormalized = false,
    rightAlreadyNormalized = false,
    attachTests = true,
} = {}) {
    if (!isDiffableContainer(nextState)) {
        return [];
    }
    const resolvedMaxOperations = Number.isInteger(maxOperations) && maxOperations > 0
        ? maxOperations
        : 2000;
    const previous = isDiffableContainer(previousState)
        ? previousState
        : (Array.isArray(nextState) ? [] : {});
    const operations = compareJsonPatch(previous, nextState, {
        alreadyNormalized,
        leftAlreadyNormalized,
        rightAlreadyNormalized,
        maxOperations: resolvedMaxOperations,
    });
    if (operations.length > resolvedMaxOperations) {
        const nextIsNormalized = alreadyNormalized || rightAlreadyNormalized;
        return [{
            op: 'replace',
            path: '',
            value: nextIsNormalized ? nextState : cloneJsonStructureSharingPrimitives(nextState),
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
    const rightAlreadyNormalized = options?.rightAlreadyNormalized === true;
    const attachTests = options?.attachTests !== false;
    if (!isPlainObject(nextState)) {
        return [];
    }
    const previous = isPlainObject(previousState) ? previousState : {};
    return buildDiffablePatchOperations(previous, nextState, {
        maxOperations,
        alreadyNormalized,
        leftAlreadyNormalized,
        rightAlreadyNormalized,
        attachTests,
    });
}

export async function buildObjectPatchOperationsAsync(previousState, nextState, options = {}) {
    return buildObjectPatchOperations(previousState, nextState, options);
}
