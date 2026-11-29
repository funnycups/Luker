// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import {
    createPatchTestOperation,
    fingerprintJsonValue,
    isJsonFingerprint,
    JSON_FINGERPRINT_LENGTH,
    JSON_FINGERPRINT_UNDEFINED,
} from '../public/scripts/lib/json-fingerprint.js';

describe('json-fingerprint', () => {
    test('produces a fixed-width digest independent of object key insertion order', () => {
        const a = fingerprintJsonValue({ alpha: 1, beta: { x: true, y: [1, 'two', null] } });
        const b = fingerprintJsonValue({ beta: { y: [1, 'two', null], x: true }, alpha: 1 });

        expect(a).toBe(b);
        expect(a.length).toBe(JSON_FINGERPRINT_LENGTH);
        expect(isJsonFingerprint(a)).toBe(true);
    });

    test('distinguishes structurally different values and single-character edits in large strings', () => {
        const base = 'const x = "' + 'a'.repeat(200_000) + '";';
        const mutated = base.slice(0, -2) + 'b";';

        expect(fingerprintJsonValue(base)).not.toBe(fingerprintJsonValue(mutated));
        expect(fingerprintJsonValue(0)).not.toBe(fingerprintJsonValue('0'));
        expect(fingerprintJsonValue(null)).not.toBe(fingerprintJsonValue(false));
        expect(fingerprintJsonValue([])).not.toBe(fingerprintJsonValue({}));
        expect(fingerprintJsonValue(undefined)).toBe(JSON_FINGERPRINT_UNDEFINED);
        expect(isJsonFingerprint(JSON_FINGERPRINT_UNDEFINED)).toBe(false);
    });

    test('matches JSON wire normalization for undefined fields, sparse arrays, non-finite numbers, -0, and shared siblings', () => {
        const shared = { tag: 'ok' };
        expect(fingerprintJsonValue({ a: 1, b: undefined, fn() {} }))
            .toBe(fingerprintJsonValue({ a: 1 }));
        // eslint-disable-next-line no-sparse-arrays
        expect(fingerprintJsonValue([1, , undefined, NaN, Infinity]))
            .toBe(fingerprintJsonValue([1, null, null, null, null]));
        expect(fingerprintJsonValue(-0)).toBe(fingerprintJsonValue(0));
        expect(fingerprintJsonValue({ first: shared, second: shared }))
            .toBe(fingerprintJsonValue({ first: { tag: 'ok' }, second: { tag: 'ok' } }));
        expect(fingerprintJsonValue({ d: new Date('2026-01-02T03:04:05.000Z') }))
            .toBe(fingerprintJsonValue({ d: '2026-01-02T03:04:05.000Z' }));
    });

    test('throws TypeError on circular structures and BigInt values', () => {
        const cyclic = { name: 'loop' };
        cyclic.self = cyclic;

        expect(() => fingerprintJsonValue(cyclic)).toThrow(TypeError);
        expect(() => fingerprintJsonValue({ id: 1n })).toThrow(TypeError);
    });

    test('createPatchTestOperation keeps short scalars inline and hashes long strings and objects', () => {
        expect(createPatchTestOperation('/count', 42)).toEqual({ op: 'test', path: '/count', value: 42 });
        expect(createPatchTestOperation('/flag', true)).toEqual({ op: 'test', path: '/flag', value: true });
        expect(createPatchTestOperation('/empty', null)).toEqual({ op: 'test', path: '/empty', value: null });
        expect(createPatchTestOperation('/short', 'hello')).toEqual({ op: 'test', path: '/short', value: 'hello' });

        const longStr = 'x'.repeat(JSON_FINGERPRINT_LENGTH + 1);
        const hashedStrOp = createPatchTestOperation('/script', longStr);
        expect(hashedStrOp).toEqual({ op: 'test', path: '/script', hash: fingerprintJsonValue(longStr) });
        expect('value' in hashedStrOp).toBe(false);

        const obj = { nested: 'payload' };
        const hashedObjOp = createPatchTestOperation('/entry', obj);
        expect(hashedObjOp).toEqual({ op: 'test', path: '/entry', hash: fingerprintJsonValue(obj) });
        expect('value' in hashedObjOp).toBe(false);
    });
});
