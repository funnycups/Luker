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
    return proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null;
}

function cloneJsonStructureSharingPrimitivesInternal(value, ancestors) {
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

    if (typeof value.toJSON === 'function') {
        return cloneJsonStructureSharingPrimitivesInternal(value.toJSON(), ancestors);
    }
    if (!Array.isArray(value)) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null && Object.getPrototypeOf(proto) !== null) {
            const tag = Object.prototype.toString.call(value);
            if (tag === '[object String]') {
                return String(value);
            }
            if (tag === '[object Number]') {
                const primitive = Number(value);
                return Number.isFinite(primitive) ? (Object.is(primitive, -0) ? 0 : primitive) : null;
            }
            if (tag === '[object Boolean]') {
                return value.valueOf();
            }
        }
    }

    if (ancestors.has(value)) {
        throw new TypeError('Converting circular structure to JSON');
    }
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            const len = value.length;
            const out = new Array(len);
            for (let i = 0; i < len; i++) {
                if (!(i in value)) {
                    out[i] = null;
                    continue;
                }
                const cloned = cloneJsonStructureSharingPrimitivesInternal(value[i], ancestors);
                out[i] = cloned === undefined ? null : cloned;
            }
            return out;
        }

        const out = {};
        const keys = Object.keys(value);
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const cloned = cloneJsonStructureSharingPrimitivesInternal(value[key], ancestors);
            if (cloned === undefined) {
                continue;
            }
            if (key === '__proto__') {
                Object.defineProperty(out, key, {
                    value: cloned,
                    enumerable: true,
                    writable: true,
                    configurable: true,
                });
            } else {
                out[key] = cloned;
            }
        }
        return out;
    } finally {
        ancestors.delete(value);
    }
}

/**
 * Recursively clones JSON container shells (objects and arrays) with exact JSON
 * wire normalization while sharing immutable primitive values (including
 * strings) by pointer reference — zero string byte duplication and zero
 * intermediate JSON serialization buffers.
 *
 * Throws `TypeError` on ancestor cycles while expanding legitimate sibling
 * shared references identically to JSON transport.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneJsonStructureSharingPrimitives(value) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return /** @type {any} */ (Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null);
    }
    if (typeof value === 'bigint') {
        return /** @type {any} */ (String(value));
    }
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
        return /** @type {any} */ (undefined);
    }
    return cloneJsonStructureSharingPrimitivesInternal(value, new Set());
}

function cloneJsonValue(value) {
    return cloneJsonStructureSharingPrimitives(value);
}

function cloneComparableJsonValue(value) {
    return cloneJsonStructureSharingPrimitives(value);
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

function buildPointerFromSegments(segments) {
    if (segments.length === 0) {
        return '';
    }
    let path = '';
    for (let i = 0; i < segments.length; i++) {
        const raw = String(segments[i]);
        const escaped = (raw.indexOf('~') === -1 && raw.indexOf('/') === -1)
            ? raw
            : escapePathSegment(raw);
        path += `/${escaped}`;
    }
    return path;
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
    const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
        ? options.maxOperations
        : Infinity;

    const pathSegments = [];
    const reachedCap = () => operations.length > maxOperations;

    const walkNormalized = (left, right) => {
        if (reachedCap() || left === right) {
            return;
        }

        if (Array.isArray(left) && Array.isArray(right)) {
            const shared = Math.min(left.length, right.length);
            for (let i = 0; i < shared; i++) {
                if (reachedCap()) return;
                if (left[i] === right[i]) continue;
                pathSegments.push(i);
                walkNormalized(left[i], right[i]);
                pathSegments.pop();
            }
            for (let i = left.length - 1; i >= right.length; i--) {
                if (reachedCap()) return;
                pathSegments.push(i);
                operations.push({ op: 'remove', path: buildPointerFromSegments(pathSegments) });
                pathSegments.pop();
            }
            for (let i = shared; i < right.length; i++) {
                if (reachedCap()) return;
                pathSegments.push(i);
                operations.push({ op: 'add', path: buildPointerFromSegments(pathSegments), value: cloneComparableJsonValue(right[i]) });
                pathSegments.pop();
            }
            return;
        }

        const leftObject = isObjectLike(left) && !Array.isArray(left);
        const rightObject = isObjectLike(right) && !Array.isArray(right);

        if (leftObject && rightObject) {
            for (const key in left) {
                if (!Object.hasOwn(left, key)) continue;
                if (reachedCap()) return;
                if (!Object.hasOwn(right, key)) {
                    pathSegments.push(key);
                    operations.push({ op: 'remove', path: buildPointerFromSegments(pathSegments) });
                    pathSegments.pop();
                }
            }
            for (const key in right) {
                if (!Object.hasOwn(right, key)) continue;
                if (reachedCap()) return;
                if (!Object.hasOwn(left, key)) {
                    pathSegments.push(key);
                    operations.push({ op: 'add', path: buildPointerFromSegments(pathSegments), value: cloneComparableJsonValue(right[key]) });
                    pathSegments.pop();
                }
            }
            for (const key in right) {
                if (!Object.hasOwn(right, key)) continue;
                if (reachedCap()) return;
                if (Object.hasOwn(left, key)) {
                    const leftVal = left[key];
                    const rightVal = right[key];
                    if (leftVal === rightVal) continue;
                    pathSegments.push(key);
                    walkNormalized(leftVal, rightVal);
                    pathSegments.pop();
                }
            }
            return;
        }

        operations.push({ op: 'replace', path: buildPointerFromSegments(pathSegments), value: cloneComparableJsonValue(right) });
    };

    if (leftAlreadyNormalized && !rightAlreadyNormalized) {
        const rightAncestors = new Set();

        const normalizeArrayElementForAdd = (element) => {
            if (isSkippedJsonMember(element)) {
                return null;
            }
            const cloned = cloneJsonStructureSharingPrimitivesInternal(element, rightAncestors);
            return cloned === undefined ? null : cloned;
        };

        const walkUnnormalizedRight = (left, right) => {
            if (reachedCap() || left === right) {
                return;
            }

            if (right === null || typeof right !== 'object') {
                if (typeof right === 'number') {
                    const normalized = Number.isFinite(right) ? (Object.is(right, -0) ? 0 : right) : null;
                    if (left === normalized) {
                        return;
                    }
                    operations.push({ op: 'replace', path: buildPointerFromSegments(pathSegments), value: normalized });
                    return;
                }
                if (typeof right === 'bigint') {
                    const normalized = String(right);
                    if (left === normalized) {
                        return;
                    }
                    operations.push({ op: 'replace', path: buildPointerFromSegments(pathSegments), value: normalized });
                    return;
                }
                if (isSkippedJsonMember(right)) {
                    const normalized = cloneComparableJsonValue(right);
                    if (left === normalized) {
                        return;
                    }
                    operations.push({ op: 'replace', path: buildPointerFromSegments(pathSegments), value: normalized });
                    return;
                }
                operations.push({ op: 'replace', path: buildPointerFromSegments(pathSegments), value: right });
                return;
            }

            if (rightAncestors.has(right)) {
                throw new TypeError('Converting circular structure to JSON');
            }

            if (Array.isArray(right)) {
                if (!Array.isArray(left)) {
                    operations.push({
                        op: 'replace',
                        path: buildPointerFromSegments(pathSegments),
                        value: cloneJsonStructureSharingPrimitivesInternal(right, rightAncestors),
                    });
                    return;
                }
                rightAncestors.add(right);
                try {
                    const shared = Math.min(left.length, right.length);
                    for (let i = 0; i < shared; i++) {
                        if (reachedCap()) return;
                        const element = i in right ? right[i] : undefined;
                        if (left[i] === element) continue;
                        pathSegments.push(i);
                        if (isSkippedJsonMember(element)) {
                            walkNormalized(left[i], null);
                        } else if (hasCustomToJson(element)) {
                            const normalized = cloneJsonStructureSharingPrimitivesInternal(element, rightAncestors);
                            walkNormalized(left[i], normalized === undefined ? null : normalized);
                        } else {
                            walkUnnormalizedRight(left[i], element);
                        }
                        pathSegments.pop();
                    }
                    for (let i = left.length - 1; i >= right.length; i--) {
                        if (reachedCap()) return;
                        pathSegments.push(i);
                        operations.push({ op: 'remove', path: buildPointerFromSegments(pathSegments) });
                        pathSegments.pop();
                    }
                    for (let i = shared; i < right.length; i++) {
                        if (reachedCap()) return;
                        pathSegments.push(i);
                        const element = i in right ? right[i] : undefined;
                        operations.push({ op: 'add', path: buildPointerFromSegments(pathSegments), value: normalizeArrayElementForAdd(element) });
                        pathSegments.pop();
                    }
                } finally {
                    rightAncestors.delete(right);
                }
                return;
            }

            if (isPlainJsonCandidate(right)) {
                if (!isObjectLike(left) || Array.isArray(left)) {
                    operations.push({
                        op: 'replace',
                        path: buildPointerFromSegments(pathSegments),
                        value: cloneJsonStructureSharingPrimitivesInternal(right, rightAncestors),
                    });
                    return;
                }

                rightAncestors.add(right);
                try {
                    let resolvedToJson = null;
                    for (const key in right) {
                        if (!Object.hasOwn(right, key)) continue;
                        const rawVal = right[key];
                        if (hasCustomToJson(rawVal)) {
                            const normalized = cloneJsonStructureSharingPrimitivesInternal(rawVal, rightAncestors);
                            if (normalized !== undefined) {
                                resolvedToJson ??= new Map();
                                resolvedToJson.set(key, normalized);
                            }
                        }
                    }

                    for (const key in left) {
                        if (!Object.hasOwn(left, key)) continue;
                        if (reachedCap()) return;
                        const hasInRight = Object.hasOwn(right, key)
                            && !isSkippedJsonMember(right[key])
                            && (!hasCustomToJson(right[key]) || (resolvedToJson !== null && resolvedToJson.has(key)));
                        if (!hasInRight) {
                            pathSegments.push(key);
                            operations.push({ op: 'remove', path: buildPointerFromSegments(pathSegments) });
                            pathSegments.pop();
                        }
                    }

                    for (const key in right) {
                        if (!Object.hasOwn(right, key)) continue;
                        if (reachedCap()) return;
                        const rawVal = right[key];
                        if (isSkippedJsonMember(rawVal)) continue;
                        const isToJson = hasCustomToJson(rawVal);
                        if (isToJson && (resolvedToJson === null || !resolvedToJson.has(key))) continue;

                        if (!Object.hasOwn(left, key)) {
                            const value = isToJson
                                ? resolvedToJson.get(key)
                                : cloneJsonStructureSharingPrimitivesInternal(rawVal, rightAncestors);
                            pathSegments.push(key);
                            operations.push({ op: 'add', path: buildPointerFromSegments(pathSegments), value });
                            pathSegments.pop();
                        }
                    }

                    for (const key in right) {
                        if (!Object.hasOwn(right, key)) continue;
                        if (reachedCap()) return;
                        const rawVal = right[key];
                        if (isSkippedJsonMember(rawVal)) continue;
                        const isToJson = hasCustomToJson(rawVal);
                        if (isToJson && (resolvedToJson === null || !resolvedToJson.has(key))) continue;
                        if (!Object.hasOwn(left, key)) continue;

                        const leftVal = left[key];
                        if (!isToJson && leftVal === rawVal) continue;

                        pathSegments.push(key);
                        if (isToJson) {
                            walkNormalized(leftVal, resolvedToJson.get(key));
                        } else {
                            walkUnnormalizedRight(leftVal, rawVal);
                        }
                        pathSegments.pop();
                    }
                } finally {
                    rightAncestors.delete(right);
                }
                return;
            }

            walkNormalized(left, cloneJsonStructureSharingPrimitivesInternal(right, rightAncestors));
        };

        walkUnnormalizedRight(documentA, documentB);
        return operations;
    }

    const leftRoot = leftAlreadyNormalized ? documentA : cloneComparableJsonValue(documentA);
    const rightRoot = rightAlreadyNormalized ? documentB : cloneComparableJsonValue(documentB);
    walkNormalized(leftRoot, rightRoot);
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

function shallowCloneNode(node, clonedContainers) {
    if (!isObjectLike(node) || clonedContainers.has(node)) {
        return node;
    }
    const copy = Array.isArray(node)
        ? node.slice()
        : (Object.getPrototypeOf(node) === null
            ? Object.assign(Object.create(null), node)
            : { ...node });
    clonedContainers.add(copy);
    return copy;
}

function resolvePersistentContainerAndKey(root, segments, clonedContainers) {
    const nextRoot = shallowCloneNode(root, clonedContainers);
    let cursor = nextRoot;
    for (let i = 0; i < segments.length - 1; i++) {
        const segment = segments[i];
        if (Array.isArray(cursor)) {
            const index = normalizeArrayIndex(segment, cursor.length);
            const child = cursor[index];
            if (isObjectLike(child)) {
                cursor[index] = shallowCloneNode(child, clonedContainers);
            }
            cursor = cursor[index];
            continue;
        }
        if (!isObjectLike(cursor)) {
            throw new Error('Invalid JSON Patch path: encountered non-container object.');
        }
        const child = cursor[segment];
        if (isObjectLike(child)) {
            cursor[segment] = shallowCloneNode(child, clonedContainers);
        }
        cursor = cursor[segment];
    }
    return {
        nextRoot,
        container: cursor,
        key: segments[segments.length - 1],
    };
}

/**
 * Applies committed RFC 6902 mutation operations (skipping `test`) using
 * structural path-copying so `baseState` is never mutated and untouched
 * subtrees are shared by reference without full-tree cloning.
 *
 * Atomicity: if any operation in the batch throws (invalid path, out-of-bounds
 * index, missing parent), `baseState` remains completely unchanged.
 */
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

    const clonedContainers = new WeakSet();
    let nextDocument = baseState;

    for (const rawOperation of mutationOperations) {
        const op = String(rawOperation.op || '').trim().toLowerCase();
        const segments = parsePath(rawOperation.path);

        if (op === 'add') {
            if (!Object.hasOwn(rawOperation, 'value')) {
                throw new Error('JSON Patch add operation requires value.');
            }
            if (segments.length === 0) {
                nextDocument = cloneJsonValue(rawOperation.value);
                if (isObjectLike(nextDocument)) {
                    clonedContainers.add(nextDocument);
                }
                continue;
            }
            const { nextRoot, container, key } = resolvePersistentContainerAndKey(nextDocument, segments, clonedContainers);
            if (Array.isArray(container)) {
                const index = normalizeArrayIndex(key, container.length, { allowEnd: true });
                container.splice(index, 0, cloneJsonValue(rawOperation.value));
            } else if (isObjectLike(container)) {
                container[key] = cloneJsonValue(rawOperation.value);
            } else {
                throw new Error('Invalid JSON Patch add path.');
            }
            nextDocument = nextRoot;
            continue;
        }

        if (op === 'replace') {
            if (!Object.hasOwn(rawOperation, 'value')) {
                throw new Error('JSON Patch replace operation requires value.');
            }
            if (segments.length === 0) {
                nextDocument = cloneJsonValue(rawOperation.value);
                if (isObjectLike(nextDocument)) {
                    clonedContainers.add(nextDocument);
                }
                continue;
            }
            const { nextRoot, container, key } = resolvePersistentContainerAndKey(nextDocument, segments, clonedContainers);
            if (Array.isArray(container)) {
                const index = normalizeArrayIndex(key, container.length);
                container[index] = cloneJsonValue(rawOperation.value);
            } else if (isObjectLike(container) && Object.hasOwn(container, key)) {
                container[key] = cloneJsonValue(rawOperation.value);
            } else {
                throw new Error('Invalid JSON Patch replace path.');
            }
            nextDocument = nextRoot;
            continue;
        }

        if (op === 'remove') {
            if (segments.length === 0) {
                nextDocument = {};
                clonedContainers.add(nextDocument);
                continue;
            }
            const { nextRoot, container, key } = resolvePersistentContainerAndKey(nextDocument, segments, clonedContainers);
            if (Array.isArray(container)) {
                const index = normalizeArrayIndex(key, container.length);
                container.splice(index, 1);
            } else if (isObjectLike(container)) {
                delete container[key];
            } else {
                throw new Error('Invalid JSON Patch remove path.');
            }
            nextDocument = nextRoot;
            continue;
        }

        throw new Error(`Unsupported JSON Patch operation: ${op}`);
    }

    return nextDocument;
}
