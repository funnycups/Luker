import { fingerprintJsonValue, isJsonFingerprint } from '../lib/json-fingerprint.js';

function isObjectLike(value) {
    return value !== null && typeof value === 'object';
}

function isSkippedJsonMember(value) {
    const type = typeof value;
    return type === 'undefined' || type === 'function' || type === 'symbol';
}

function hasCustomToJson(value) {
    return value !== null && typeof value === 'object' && typeof value.toJSON === 'function';
}

function isPlainJsonCandidate(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    if (typeof value.toJSON === 'function') {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function resolveMemberForJsonCompare(value) {
    if (isSkippedJsonMember(value)) {
        return { present: false, value: undefined, normalized: true };
    }
    if (hasCustomToJson(value)) {
        const normalized = cloneComparableJsonValue(value);
        return normalized === undefined
            ? { present: false, value: undefined, normalized: true }
            : { present: true, value: normalized, normalized: true };
    }
    return { present: true, value, normalized: false };
}

function cloneJsonValue(value) {
    if (!isObjectLike(value)) {
        return value;
    }
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Normalize non-cloneable values as JSON below.
        }
    }

    return cloneComparableJsonValue(value);
}

function cloneComparableJsonValue(value) {
    if (value === null) {
        return null;
    }
    const type = typeof value;
    if (type === 'string' || type === 'boolean') {
        return value;
    }
    if (type === 'number') {
        return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
    }
    if (type === 'bigint') {
        return String(value);
    }
    if (type === 'undefined' || type === 'function' || type === 'symbol') {
        return undefined;
    }

    // Two siblings may legitimately share one object (the runtime character
    // aliases root `tags` to `data.tags`); JSON transport serializes that
    // value at both positions, while native `JSON.stringify` rejects a true
    // ancestor cycle with `TypeError`.
    const serialized = JSON.stringify(value, function replacer(key, nextValue) {
        if (typeof nextValue === 'function' || typeof nextValue === 'symbol') {
            return undefined;
        }
        if (typeof nextValue === 'bigint') {
            return String(nextValue);
        }
        return nextValue;
    });

    return serialized === undefined ? undefined : JSON.parse(serialized);
}

function isSameJsonValue(left, right) {
    if (left === right) {
        return true;
    }
    if (left === null || right === null) {
        return false;
    }
    const leftType = typeof left;
    if (leftType !== typeof right) {
        return false;
    }
    if (leftType !== 'object') {
        return false; // primitives already handled by ===
    }
    const leftIsArray = Array.isArray(left);
    if (leftIsArray !== Array.isArray(right)) {
        return false;
    }
    if (leftIsArray) {
        if (left.length !== right.length) {
            return false;
        }
        for (let i = 0; i < left.length; i++) {
            if (!isSameJsonValue(left[i], right[i])) {
                return false;
            }
        }
        return true;
    }
    // Object equality per RFC 6902 §7.7: two members are equal if their keys
    // and values match, regardless of insertion order. The previous
    // `JSON.stringify(left) === JSON.stringify(right)` shortcut compared the
    // serialized form, which is order-sensitive — so a chat[i] whose `extra`
    // field had been re-assigned (and thus moved to the end of insertion
    // order on the FE side) failed the test against a server copy that still
    // held the on-disk order, even when both were structurally identical.
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) {
        return false;
    }
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) {
            return false;
        }
        if (!isSameJsonValue(left[key], right[key])) {
            return false;
        }
    }
    return true;
}

function isUnsafePathSegment(segment) {
    return segment === '__proto__' || segment === 'prototype' || segment === 'constructor';
}

function escapePathSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapePathSegment(segment) {
    return String(segment).replace(/~1/g, '/').replace(/~0/g, '~');
}

function parsePath(path) {
    if (path === '' || path === undefined || path === null) {
        return [];
    }
    if (typeof path !== 'string' || !path.startsWith('/')) {
        throw new Error(`Invalid JSON Patch path: ${String(path)}`);
    }
    return path
        .slice(1)
        .split('/')
        .map(unescapePathSegment)
        .map(segment => {
            if (isUnsafePathSegment(segment)) {
                throw new Error(`Unsafe JSON Patch path segment: ${segment}`);
            }
            return segment;
        });
}

function joinPath(basePath, segment) {
    return `${basePath}/${escapePathSegment(segment)}`;
}

function normalizeArrayIndex(indexToken, length, { allowEnd = false } = {}) {
    if (indexToken === '-' && allowEnd) {
        return length;
    }
    if (!/^\d+$/.test(String(indexToken))) {
        throw new Error(`Invalid array index in JSON Patch path: ${String(indexToken)}`);
    }
    const index = Number(indexToken);
    if (!Number.isInteger(index)) {
        throw new Error(`Invalid array index in JSON Patch path: ${String(indexToken)}`);
    }
    if (allowEnd) {
        if (index < 0 || index > length) {
            throw new Error(`Array index out of bounds: ${index}`);
        }
    } else if (index < 0 || index >= length) {
        throw new Error(`Array index out of bounds: ${index}`);
    }
    return index;
}

function getContainerAndKey(document, segments) {
    if (segments.length === 0) {
        return { container: null, key: null };
    }

    let cursor = document;
    for (let i = 0; i < segments.length - 1; i++) {
        const segment = segments[i];
        if (Array.isArray(cursor)) {
            const index = normalizeArrayIndex(segment, cursor.length);
            cursor = cursor[index];
            continue;
        }
        if (!isObjectLike(cursor)) {
            throw new Error('Invalid JSON Patch path: encountered non-container object.');
        }
        cursor = cursor[segment];
    }

    return {
        container: cursor,
        key: segments[segments.length - 1],
    };
}

function applyAdd(document, segments, value) {
    if (segments.length === 0) {
        return cloneJsonValue(value);
    }

    const { container, key } = getContainerAndKey(document, segments);
    if (Array.isArray(container)) {
        const index = normalizeArrayIndex(key, container.length, { allowEnd: true });
        container.splice(index, 0, cloneJsonValue(value));
        return document;
    }
    if (!isObjectLike(container)) {
        throw new Error('Invalid JSON Patch add path.');
    }

    container[key] = cloneJsonValue(value);
    return document;
}

function applyReplace(document, segments, value) {
    if (segments.length === 0) {
        return cloneJsonValue(value);
    }

    const { container, key } = getContainerAndKey(document, segments);
    if (Array.isArray(container)) {
        const index = normalizeArrayIndex(key, container.length);
        container[index] = cloneJsonValue(value);
        return document;
    }
    if (!isObjectLike(container) || !Object.hasOwn(container, key)) {
        throw new Error('Invalid JSON Patch replace path.');
    }

    container[key] = cloneJsonValue(value);
    return document;
}

function applyRemove(document, segments) {
    if (segments.length === 0) {
        return {};
    }

    const { container, key } = getContainerAndKey(document, segments);
    if (Array.isArray(container)) {
        const index = normalizeArrayIndex(key, container.length);
        container.splice(index, 1);
        return document;
    }
    if (!isObjectLike(container)) {
        throw new Error('Invalid JSON Patch remove path.');
    }

    delete container[key];
    return document;
}

/**
 * fast-json-patch compatible compare operation subset.
 * Generates RFC6902 operations using add/remove/replace.
 */
export function compare(documentA, documentB, options = {}) {
    const operations = [];
    // Compare against strict JSON clones so `undefined` object fields are ignored
    // exactly like JSON transport, preventing invalid ops without `value`.
    // Callers whose inputs already come directly from JSON.parse pass
    // `alreadyNormalized: true` (both sides) or `leftAlreadyNormalized: true`
    // (left side only, allowing O(1) skips on shared subtrees without pre-cloning right).
    const alreadyNormalized = options?.alreadyNormalized === true;
    const leftAlreadyNormalized = alreadyNormalized || options?.leftAlreadyNormalized === true;
    const rightAlreadyNormalized = alreadyNormalized || options?.rightAlreadyNormalized === true;

    const walkNormalized = (left, right, path = '') => {
        if (isSameJsonValue(left, right)) {
            return;
        }

        if (Array.isArray(left) && Array.isArray(right)) {
            const shared = Math.min(left.length, right.length);
            for (let i = 0; i < shared; i++) {
                walkNormalized(left[i], right[i], joinPath(path, i));
            }
            for (let i = left.length - 1; i >= right.length; i--) {
                operations.push({ op: 'remove', path: joinPath(path, i) });
            }
            for (let i = shared; i < right.length; i++) {
                operations.push({ op: 'add', path: joinPath(path, i), value: cloneComparableJsonValue(right[i]) });
            }
            return;
        }

        const leftObject = isObjectLike(left) && !Array.isArray(left);
        const rightObject = isObjectLike(right) && !Array.isArray(right);

        if (leftObject && rightObject) {
            for (const key of Object.keys(left)) {
                if (!Object.hasOwn(right, key)) {
                    operations.push({ op: 'remove', path: joinPath(path, key) });
                }
            }
            for (const key of Object.keys(right)) {
                if (!Object.hasOwn(left, key)) {
                    operations.push({ op: 'add', path: joinPath(path, key), value: cloneComparableJsonValue(right[key]) });
                }
            }
            for (const key of Object.keys(right)) {
                if (Object.hasOwn(left, key)) {
                    walkNormalized(left[key], right[key], joinPath(path, key));
                }
            }
            return;
        }

        operations.push({ op: 'replace', path, value: cloneComparableJsonValue(right) });
    };

    if (leftAlreadyNormalized && !rightAlreadyNormalized) {
        const normalizeArrayElementForAdd = (element) => {
            if (isSkippedJsonMember(element)) {
                return null;
            }
            const cloned = cloneComparableJsonValue(element);
            return cloned === undefined ? null : cloned;
        };

        const walkUnnormalizedRight = (left, right, path = '') => {
            if (left === right) {
                return;
            }

            if (right === null || typeof right !== 'object') {
                if (typeof right === 'number') {
                    const normalized = Number.isFinite(right) ? (Object.is(right, -0) ? 0 : right) : null;
                    if (left === normalized) {
                        return;
                    }
                    operations.push({ op: 'replace', path, value: normalized });
                    return;
                }
                if (typeof right === 'bigint') {
                    const normalized = String(right);
                    if (left === normalized) {
                        return;
                    }
                    operations.push({ op: 'replace', path, value: normalized });
                    return;
                }
                if (isSkippedJsonMember(right)) {
                    const normalized = cloneComparableJsonValue(right);
                    if (left === normalized) {
                        return;
                    }
                    operations.push({ op: 'replace', path, value: normalized });
                    return;
                }
                operations.push({ op: 'replace', path, value: right });
                return;
            }

            if (Array.isArray(right)) {
                if (!Array.isArray(left)) {
                    operations.push({ op: 'replace', path, value: cloneComparableJsonValue(right) });
                    return;
                }
                const shared = Math.min(left.length, right.length);
                for (let i = 0; i < shared; i++) {
                    const element = right[i];
                    if (isSkippedJsonMember(element)) {
                        walkNormalized(left[i], null, joinPath(path, i));
                    } else if (hasCustomToJson(element)) {
                        const normalized = cloneComparableJsonValue(element);
                        walkNormalized(left[i], normalized === undefined ? null : normalized, joinPath(path, i));
                    } else {
                        walkUnnormalizedRight(left[i], element, joinPath(path, i));
                    }
                }
                for (let i = left.length - 1; i >= right.length; i--) {
                    operations.push({ op: 'remove', path: joinPath(path, i) });
                }
                for (let i = shared; i < right.length; i++) {
                    operations.push({ op: 'add', path: joinPath(path, i), value: normalizeArrayElementForAdd(right[i]) });
                }
                return;
            }

            if (isPlainJsonCandidate(right)) {
                if (!isObjectLike(left) || Array.isArray(left)) {
                    operations.push({ op: 'replace', path, value: cloneComparableJsonValue(right) });
                    return;
                }

                const rightKeys = Object.keys(right);
                let resolvedToJson = null;
                const presentRightKeys = [];
                for (let i = 0; i < rightKeys.length; i++) {
                    const key = rightKeys[i];
                    const member = resolveMemberForJsonCompare(right[key]);
                    if (!member.present) {
                        continue;
                    }
                    presentRightKeys.push(key);
                    if (member.normalized) {
                        resolvedToJson ??= new Map();
                        resolvedToJson.set(key, member.value);
                    }
                }

                for (const key of Object.keys(left)) {
                    const hasInRight = Object.hasOwn(right, key)
                        && !isSkippedJsonMember(right[key])
                        && (!hasCustomToJson(right[key]) || (resolvedToJson !== null && resolvedToJson.has(key)));
                    if (!hasInRight) {
                        operations.push({ op: 'remove', path: joinPath(path, key) });
                    }
                }
                for (let i = 0; i < presentRightKeys.length; i++) {
                    const key = presentRightKeys[i];
                    if (!Object.hasOwn(left, key)) {
                        const value = resolvedToJson !== null && resolvedToJson.has(key)
                            ? resolvedToJson.get(key)
                            : cloneComparableJsonValue(right[key]);
                        operations.push({ op: 'add', path: joinPath(path, key), value });
                    }
                }
                for (let i = 0; i < presentRightKeys.length; i++) {
                    const key = presentRightKeys[i];
                    if (Object.hasOwn(left, key)) {
                        if (resolvedToJson !== null && resolvedToJson.has(key)) {
                            walkNormalized(left[key], resolvedToJson.get(key), joinPath(path, key));
                        } else {
                            walkUnnormalizedRight(left[key], right[key], joinPath(path, key));
                        }
                    }
                }
                return;
            }

            walkNormalized(left, cloneComparableJsonValue(right), path);
        };

        walkUnnormalizedRight(documentA, documentB, '');
        return operations;
    }

    const leftRoot = leftAlreadyNormalized ? documentA : cloneComparableJsonValue(documentA);
    const rightRoot = rightAlreadyNormalized ? documentB : cloneComparableJsonValue(documentB);
    walkNormalized(leftRoot, rightRoot, '');
    return operations;
}

/**
 * fast-json-patch compatible applyPatch subset.
 * Supports add/remove/replace/test operations and returns { newDocument } metadata.
 */
export function applyPatch(document, patch, validateOperation = true, mutateDocument = false) {
    if (!Array.isArray(patch)) {
        throw new Error('JSON Patch document must be an array.');
    }

    let nextDocument = mutateDocument ? document : cloneJsonValue(document);
    const results = [];

    for (const rawOperation of patch) {
        if (!rawOperation || typeof rawOperation !== 'object') {
            throw new Error('JSON Patch operation must be an object.');
        }
        const op = String(rawOperation.op || '').trim().toLowerCase();
        const path = rawOperation.path;
        const segments = parsePath(path);

        if (validateOperation && !op) {
            throw new Error('JSON Patch operation is missing op.');
        }

        if (op === 'add') {
            if (!Object.hasOwn(rawOperation, 'value')) {
                throw new Error('JSON Patch add operation requires value.');
            }
            nextDocument = applyAdd(nextDocument, segments, rawOperation.value);
            results.push({ newDocument: nextDocument });
            continue;
        }

        if (op === 'replace') {
            if (!Object.hasOwn(rawOperation, 'value')) {
                throw new Error('JSON Patch replace operation requires value.');
            }
            nextDocument = applyReplace(nextDocument, segments, rawOperation.value);
            results.push({ newDocument: nextDocument });
            continue;
        }

        if (op === 'remove') {
            nextDocument = applyRemove(nextDocument, segments);
            results.push({ newDocument: nextDocument });
            continue;
        }

        if (op === 'test') {
            const { container, key } = getContainerAndKey(nextDocument, segments);
            const currentValue = segments.length === 0
                ? nextDocument
                : (Array.isArray(container)
                    ? container[normalizeArrayIndex(key, container.length)]
                    : container?.[key]);
            const passed = Object.hasOwn(rawOperation, 'hash')
                ? (isJsonFingerprint(rawOperation.hash) && fingerprintJsonValue(currentValue) === rawOperation.hash)
                : isSameJsonValue(currentValue, rawOperation.value);
            if (!passed) {
                throw new Error(`JSON Patch test failed at path ${String(path)}`);
            }
            results.push({ test: true, newDocument: nextDocument });
            continue;
        }

        throw new Error(`Unsupported JSON Patch operation: ${op}`);
    }

    results.newDocument = nextDocument;
    return results;
}

export function applyCommittedSnapshotOperations(baseState, operations) {
    if (!isObjectLike(baseState) || !Array.isArray(operations) || operations.length === 0) {
        return baseState;
    }
    const mutationOperations = operations.filter((op) => {
        if (!op || typeof op !== 'object') {
            return false;
        }
        return String(op.op || '').trim().toLowerCase() !== 'test';
    });
    if (mutationOperations.length === 0) {
        return baseState;
    }
    return applyPatch(baseState, mutationOperations, false, true).newDocument;
}
