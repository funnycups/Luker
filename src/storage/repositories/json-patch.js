import _ from 'lodash';

import { PatchTestFailedError, PatchMissingParentError, UnsupportedPatchOpError, UnsafePatchPathError } from '../errors.js';
import { fingerprintJsonValue, isJsonFingerprint } from '../../../public/scripts/lib/json-fingerprint.js';

function isPlainObjectDoc(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function applyJsonPatch(doc, ops, { mutate = false } = {}) {
    let result = mutate ? doc : _.cloneDeep(doc);
    for (const op of ops) {
        if (typeof op?.path !== 'string' || (op.path !== '' && !op.path.startsWith('/'))) {
            throw new UnsafePatchPathError(op?.path);
        }
        const segs = op.path === '' ? [] : op.path.split('/').slice(1).map(decode);
        assertSafePath(result, segs, op.path);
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
                addAt(result, segs, op.value);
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
function assertSafePath(doc, segs, path) {
    let current = doc;
    for (const segment of segs) {
        if (segment === '__proto__') {
            throw new UnsafePatchPathError(path);
        }
        if ((segment === 'constructor' || segment === 'prototype')
            && (current === null || typeof current !== 'object'
                || !Object.prototype.hasOwnProperty.call(current, segment))) {
            throw new UnsafePatchPathError(path);
        }
        if (current === null || typeof current !== 'object') {
            return;
        }
        current = current[segment];
    }
}
function getAt(o, segs) { return segs.reduce((c, s) => (c == null ? c : c[s]), o); }
function setAt(o, segs, v, path) {
    const p = getAt(o, segs.slice(0, -1));
    if (p == null) throw new PatchMissingParentError('replace', path);
    p[segs[segs.length - 1]] = v;
}
function addAt(o, segs, v) {
    const p = ensureParent(o, segs);
    const k = segs[segs.length - 1];
    if (Array.isArray(p)) { const i = k === '-' ? p.length : Number(k); p.splice(i, 0, v); } else p[k] = v;
}
function ensureParent(o, segs) {
    let c = o;
    for (let i = 0; i < segs.length - 1; i++) {
        if (c[segs[i]] == null) c[segs[i]] = {};
        c = c[segs[i]];
    }
    return c;
}
function removeAt(o, segs, path) {
    const p = getAt(o, segs.slice(0, -1));
    if (p == null) throw new PatchMissingParentError('remove', path);
    const k = segs[segs.length - 1];
    if (Array.isArray(p)) p.splice(Number(k), 1); else delete p[k];
}
