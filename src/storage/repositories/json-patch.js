import _ from 'lodash';

import { PatchTestFailedError, PatchMissingParentError, UnsupportedPatchOpError, UnsafePatchPathError } from '../errors.js';
import { fingerprintJsonValue, isJsonFingerprint } from '../../../public/scripts/lib/json-fingerprint.js';

const CANONICAL_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

function isPlainObjectDoc(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isObjectContainer(value) {
    return Array.isArray(value) || _.isPlainObject(value);
}

function isPrototypeKey(segment) {
    return segment === '__proto__'
        || segment === 'constructor'
        || segment === 'prototype'
        || (segment in Object.prototype);
}

function isCanonicalArrayIndex(segment) {
    return CANONICAL_ARRAY_INDEX_RE.test(segment);
}

export function applyJsonPatch(doc, ops, { mutate = false } = {}) {
    let result = mutate ? doc : _.cloneDeep(doc);
    for (const op of ops) {
        if (typeof op?.path !== 'string' || (op.path !== '' && !op.path.startsWith('/'))) {
            throw new UnsafePatchPathError(op?.path);
        }
        const segs = op.path === '' ? [] : op.path.split('/').slice(1).map(decode);
        assertSafePath(result, segs, op.path, op.op);
        if (op.op === 'test') {
            const current = getAt(result, segs);
            if (Object.hasOwn(op, 'hash')) {
                if (!isJsonFingerprint(op.hash) || fingerprintJsonValue(current) !== op.hash) {
                    throw new PatchTestFailedError(op.path);
                }
            } else if (!_.isEqual(current, op.value)) {
                throw new PatchTestFailedError(op.path);
            }
            continue;
        }
        if (op.op === 'replace') {
            if (segs.length === 0) {
                if (!isPlainObjectDoc(op.value)) {
                    throw new UnsupportedPatchOpError(op.op);
                }
                result = _.cloneDeep(op.value);
            } else {
                setAt(result, segs, op.value, op.path);
            }
            continue;
        }
        if (op.op === 'add') {
            if (segs.length === 0) {
                if (!isPlainObjectDoc(op.value)) {
                    throw new UnsupportedPatchOpError(op.op);
                }
                result = _.cloneDeep(op.value);
            } else {
                addAt(result, segs, op.value, op.path);
            }
            continue;
        }
        if (op.op === 'remove') {
            if (segs.length === 0) {
                throw new UnsupportedPatchOpError(op.op);
            }
            removeAt(result, segs, op.path);
            continue;
        }
        throw new UnsupportedPatchOpError(op.op);
    }
    return result;
}

function decode(s) { return s.replace(/~1/g, '/').replace(/~0/g, '~'); }

function assertSafePath(doc, segs, path, opName) {
    let current = doc;
    let missing = false;
    for (let i = 0; i < segs.length; i++) {
        const segment = segs[i];
        const isLast = i === segs.length - 1;
        if (segment === '__proto__') {
            throw new UnsafePatchPathError(path);
        }
        if (missing) {
            if (isPrototypeKey(segment)) {
                throw new UnsafePatchPathError(path);
            }
            continue;
        }
        if (!isObjectContainer(current)) {
            throw new UnsafePatchPathError(path);
        }
        if (Array.isArray(current)) {
            if (!isLast) {
                if (!isCanonicalArrayIndex(segment)) {
                    throw new UnsafePatchPathError(path);
                }
                const idx = Number(segment);
                if (idx >= current.length) {
                    missing = true;
                    current = undefined;
                    continue;
                }
                current = current[idx];
                continue;
            }
            if (opName === 'add') {
                if (segment !== '-' && (!isCanonicalArrayIndex(segment) || Number(segment) > current.length)) {
                    throw new UnsafePatchPathError(path);
                }
                continue;
            }
            if (opName === 'replace' || opName === 'remove') {
                if (!isCanonicalArrayIndex(segment) || Number(segment) >= current.length) {
                    throw new UnsafePatchPathError(path);
                }
                continue;
            }
            if (!isCanonicalArrayIndex(segment)) {
                throw new UnsafePatchPathError(path);
            }
            continue;
        }
        const hasOwn = Object.hasOwn(current, segment);
        if (!hasOwn) {
            if (isPrototypeKey(segment) || (segment in current)) {
                throw new UnsafePatchPathError(path);
            }
            missing = true;
            current = undefined;
            continue;
        }
        current = current[segment];
    }
}

function getAt(o, segs) {
    let current = o;
    for (const s of segs) {
        if (current === null || typeof current !== 'object') {
            return undefined;
        }
        if (Array.isArray(current)) {
            if (!isCanonicalArrayIndex(s)) {
                return undefined;
            }
            const idx = Number(s);
            if (idx >= current.length) {
                return undefined;
            }
            current = current[idx];
            continue;
        }
        if (!Object.hasOwn(current, s)) {
            return undefined;
        }
        current = current[s];
    }
    return current;
}

function setAt(o, segs, v, path) {
    const p = getAt(o, segs.slice(0, -1));
    if (!isObjectContainer(p)) {
        throw new PatchMissingParentError('replace', path);
    }
    const k = segs[segs.length - 1];
    if (Array.isArray(p)) {
        if (!isCanonicalArrayIndex(k) || Number(k) >= p.length) {
            throw new UnsafePatchPathError(path);
        }
        p[Number(k)] = v;
        return;
    }
    if (k === '__proto__' || (!Object.hasOwn(p, k) && (isPrototypeKey(k) || (k in p)))) {
        throw new UnsafePatchPathError(path);
    }
    p[k] = v;
}

function addAt(o, segs, v, path) {
    const p = ensureParent(o, segs, path);
    const k = segs[segs.length - 1];
    if (Array.isArray(p)) {
        if (k !== '-' && (!isCanonicalArrayIndex(k) || Number(k) > p.length)) {
            throw new UnsafePatchPathError(path);
        }
        const i = k === '-' ? p.length : Number(k);
        p.splice(i, 0, v);
        return;
    }
    if (k === '__proto__' || (!Object.hasOwn(p, k) && (isPrototypeKey(k) || (k in p)))) {
        throw new UnsafePatchPathError(path);
    }
    p[k] = v;
}

function ensureParent(o, segs, path) {
    let c = o;
    for (let i = 0; i < segs.length - 1; i++) {
        const seg = segs[i];
        if (!isObjectContainer(c) || seg === '__proto__') {
            throw new UnsafePatchPathError(path);
        }
        if (Array.isArray(c)) {
            if (!isCanonicalArrayIndex(seg)) {
                throw new UnsafePatchPathError(path);
            }
            const idx = Number(seg);
            if (idx >= c.length || !isObjectContainer(c[idx])) {
                throw new UnsafePatchPathError(path);
            }
            c = c[idx];
            continue;
        }
        if (!Object.hasOwn(c, seg)) {
            if (isPrototypeKey(seg) || (seg in c)) {
                throw new UnsafePatchPathError(path);
            }
            c[seg] = {};
        } else if (!isObjectContainer(c[seg])) {
            throw new UnsafePatchPathError(path);
        }
        c = c[seg];
    }
    if (!isObjectContainer(c)) {
        throw new UnsafePatchPathError(path);
    }
    return c;
}

function removeAt(o, segs, path) {
    const p = getAt(o, segs.slice(0, -1));
    if (!isObjectContainer(p)) {
        throw new PatchMissingParentError('remove', path);
    }
    const k = segs[segs.length - 1];
    if (Array.isArray(p)) {
        if (!isCanonicalArrayIndex(k) || Number(k) >= p.length) {
            throw new UnsafePatchPathError(path);
        }
        p.splice(Number(k), 1);
        return;
    }
    if (k === '__proto__' || (!Object.hasOwn(p, k) && (isPrototypeKey(k) || (k in p)))) {
        throw new UnsafePatchPathError(path);
    }
    delete p[k];
}
