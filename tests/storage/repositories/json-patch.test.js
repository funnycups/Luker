import { applyJsonPatch } from '../../../src/storage/repositories/json-patch.js';
import { fingerprintJsonValue } from '../../../public/scripts/lib/json-fingerprint.js';
import {
    PatchTestFailedError,
    PatchMissingParentError,
    UnsupportedPatchOpError,
    UnsafePatchPathError,
} from '../../../src/storage/errors.js';

describe('applyJsonPatch', () => {
    test('replace at top level', () => {
        expect(applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '/a', value: 2 }])).toEqual({ a: 2 });
    });
    test('add at nested path', () => {
        expect(applyJsonPatch({ a: { b: 1 } }, [{ op: 'add', path: '/a/c', value: 2 }]))
            .toEqual({ a: { b: 1, c: 2 } });
    });
    test('add auto-creates missing intermediate objects', () => {
        expect(applyJsonPatch({}, [{ op: 'add', path: '/a/b/c', value: 1 }]))
            .toEqual({ a: { b: { c: 1 } } });
    });
    test('remove deletes object key', () => {
        expect(applyJsonPatch({ a: 1, b: 2 }, [{ op: 'remove', path: '/a' }])).toEqual({ b: 2 });
    });
    test('remove deletes array element', () => {
        expect(applyJsonPatch({ xs: [10, 20, 30] }, [{ op: 'remove', path: '/xs/1' }]))
            .toEqual({ xs: [10, 30] });
    });
    test('op succeeds when value matches', () => {
        expect(applyJsonPatch({ a: 1 }, [
            { op: 'test', path: '/a', value: 1 },
            { op: 'replace', path: '/a', value: 2 },
        ])).toEqual({ a: 2 });
    });
    test('op throws when value mismatches', () => {
        expect(() => applyJsonPatch({ a: 1 }, [{ op: 'test', path: '/a', value: 99 }]))
            .toThrow(/json patch test failed/);
    });
    test('add appends to array with /-', () => {
        expect(applyJsonPatch({ xs: [1, 2] }, [{ op: 'add', path: '/xs/-', value: 3 }]))
            .toEqual({ xs: [1, 2, 3] });
    });
    test('decodes pointer escapes (~0 → ~, ~1 → /)', () => {
        expect(applyJsonPatch({ 'a/b': 1, 'c~d': 2 }, [
            { op: 'replace', path: '/a~1b', value: 9 },
            { op: 'replace', path: '/c~0d', value: 8 },
        ])).toEqual({ 'a/b': 9, 'c~d': 8 });
    });
    test('allows replacing an existing own property named prototype', () => {
        expect(applyJsonPatch({ data: { prototype: 'old' } }, [
            { op: 'replace', path: '/data/prototype', value: 'new' },
        ])).toEqual({ data: { prototype: 'new' } });
    });

    test('rejects prototype-polluting path segments', () => {
        const origHasOwnCall = Object.prototype.hasOwnProperty.call;
        const origToStringCall = Object.prototype.toString.call;
        const origValueOfCall = Object.prototype.valueOf.call;
        const origIsPrototypeOfCall = Object.prototype.isPrototypeOf.call;
        const origDefineGetterCall = Object.prototype.__defineGetter__.call;
        const origPushCall = Array.prototype.push.call;

        try {
            expect(() => applyJsonPatch({ data: {} }, [
                { op: 'add', path: '/data/__proto__/polluted', value: true },
            ])).toThrow(UnsafePatchPathError);
            expect(() => applyJsonPatch({}, [
                { op: 'add', path: '/a/b/__proto__/polluted', value: true },
            ])).toThrow(UnsafePatchPathError);
            expect(() => applyJsonPatch({}, [
                { op: 'add', path: '/a/b/hasOwnProperty/call', value: 'pwn' },
            ])).toThrow(UnsafePatchPathError);
            expect(() => applyJsonPatch({ data: {} }, [
                { op: 'add', path: '/data/constructor/prototype/polluted', value: true },
            ])).toThrow(UnsafePatchPathError);
            expect(() => applyJsonPatch({ data: {} }, [
                { op: 'add', path: '/data/prototype', value: 'x' },
            ])).toThrow(UnsafePatchPathError);

            for (const op of ['replace', 'add', 'remove', 'test']) {
                for (const badPath of [
                    '/hasOwnProperty/call',
                    '/toString/call',
                    '/valueOf/call',
                    '/isPrototypeOf/call',
                    '/__defineGetter__/call',
                    '/xs/push/call',
                ]) {
                    const patchOp = op === 'remove'
                        ? { op, path: badPath }
                        : { op, path: badPath, value: 'pwn' };
                    expect(() => applyJsonPatch({ xs: [1, 2] }, [patchOp])).toThrow(UnsafePatchPathError);
                }
            }

            // Inherited leaf property cannot be overwritten or deleted
            expect(() => applyJsonPatch({}, [{ op: 'replace', path: '/hasOwnProperty', value: 'x' }]))
                .toThrow(UnsafePatchPathError);
            expect(() => applyJsonPatch({}, [{ op: 'add', path: '/toString', value: 'x' }]))
                .toThrow(UnsafePatchPathError);
            expect(() => applyJsonPatch({}, [{ op: 'remove', path: '/valueOf' }]))
                .toThrow(UnsafePatchPathError);

            // Traversing through scalar or function intermediate values is rejected
            expect(() => applyJsonPatch({ a: 'scalar' }, [{ op: 'replace', path: '/a/b', value: 1 }]))
                .toThrow(UnsafePatchPathError);
            expect(() => applyJsonPatch({ a: 'scalar' }, [{ op: 'add', path: '/a/b', value: 1 }]))
                .toThrow(UnsafePatchPathError);
            expect(() => applyJsonPatch({ fn: () => {} }, [{ op: 'replace', path: '/fn/call', value: 1 }], { mutate: true }))
                .toThrow(UnsafePatchPathError);

            expect({}.polluted).toBeUndefined();
            expect(Object.prototype.hasOwnProperty.call).toBe(origHasOwnCall);
            expect(Object.prototype.toString.call).toBe(origToStringCall);
            expect(Object.prototype.valueOf.call).toBe(origValueOfCall);
            expect(Object.prototype.isPrototypeOf.call).toBe(origIsPrototypeOfCall);
            expect(Object.prototype.__defineGetter__.call).toBe(origDefineGetterCall);
            expect(Array.prototype.push.call).toBe(origPushCall);
        } finally {
            Object.prototype.hasOwnProperty.call = origHasOwnCall;
            Object.prototype.toString.call = origToStringCall;
            Object.prototype.valueOf.call = origValueOfCall;
            Object.prototype.isPrototypeOf.call = origIsPrototypeOfCall;
            Object.prototype.__defineGetter__.call = origDefineGetterCall;
            Array.prototype.push.call = origPushCall;
            delete Object.prototype.polluted;
        }
    });

    test('unsupported op throws', () => {
        expect(() => applyJsonPatch({}, [{ op: 'move', path: '/a', from: '/b' }]))
            .toThrow(/unsupported json patch op/);
    });
    test('add at numeric array index inserts (not replaces)', () => {
        expect(applyJsonPatch({ xs: [10, 20, 30] }, [{ op: 'add', path: '/xs/1', value: 99 }]))
            .toEqual({ xs: [10, 99, 20, 30] });
    });
    test('replace on missing parent throws structured error with path', () => {
        expect(() => applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '/b/c', value: 9 }]))
            .toThrow(/replace failed: missing parent at \/b/);
    });
    test('remove on missing parent throws structured error with path', () => {
        expect(() => applyJsonPatch({ a: { b: 1 } }, [{ op: 'remove', path: '/x/y' }]))
            .toThrow(/remove failed: missing parent at \/x/);
    });
    test('remove on missing leaf key (parent exists) is a silent no-op', () => {
        expect(applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '/b' }])).toEqual({ a: 1 });
    });
    test('does not mutate input (Object.freeze guard)', () => {
        const input = Object.freeze({ a: Object.freeze({ b: 1 }) });
        // No throw — cloneDeep should produce a fresh writable copy.
        expect(() => applyJsonPatch(input, [{ op: 'add', path: '/a/c', value: 2 }])).not.toThrow();
        expect(input).toEqual({ a: { b: 1 } });
    });

    test('mutates input in place when { mutate: true } is explicitly requested', () => {
        const input = { entries: { 0: { content: 'old' } } };
        const result = applyJsonPatch(input, [{ op: 'replace', path: '/entries/0/content', value: 'new' }], { mutate: true });
        expect(result).toBe(input);
        expect(result.entries[0].content).toBe('new');
    });

    test('failure throws PatchTestFailedError', () => {
        expect(() => applyJsonPatch({ a: 1 }, [{ op: 'test', path: '/a', value: 99 }]))
            .toThrow(PatchTestFailedError);
    });

    test('replace on missing parent throws PatchMissingParentError', () => {
        let caught = null;
        try {
            applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '/b/c', value: 9 }]);
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(PatchMissingParentError);
        expect(caught?.op).toBe('replace');
        expect(caught?.path).toBe('/b/c');
    });

    test('remove on missing parent throws PatchMissingParentError', () => {
        let caught = null;
        try {
            applyJsonPatch({ a: { b: 1 } }, [{ op: 'remove', path: '/x/y' }]);
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(PatchMissingParentError);
        expect(caught?.op).toBe('remove');
        expect(caught?.path).toBe('/x/y');
    });

    test('unsupported op throws UnsupportedPatchOpError', () => {
        let caught = null;
        try {
            applyJsonPatch({}, [{ op: 'move', path: '/a', from: '/b' }]);
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(UnsupportedPatchOpError);
        expect(caught?.op).toBe('move');
    });

    test('root pointer replace and add replace the whole document with a deep clone', () => {
        const nextReplace = { whole: { nested: 1 } };
        const replaced = applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '', value: nextReplace }]);
        expect(replaced).toEqual({ whole: { nested: 1 } });
        nextReplace.whole.nested = 99;
        expect(replaced).toEqual({ whole: { nested: 1 } });

        const added = applyJsonPatch({ a: 1 }, [
            { op: 'add', path: '', value: { fresh: true } },
            { op: 'add', path: '/extra', value: 2 },
        ]);
        expect(added).toEqual({ fresh: true, extra: 2 });
    });

    test('root pointer test verifies the whole document', () => {
        expect(applyJsonPatch({ a: 1, b: 2 }, [
            { op: 'test', path: '', value: { a: 1, b: 2 } },
            { op: 'replace', path: '/a', value: 3 },
        ])).toEqual({ a: 3, b: 2 });

        expect(() => applyJsonPatch({ a: 1 }, [
            { op: 'test', path: '', value: { a: 2 } },
        ])).toThrow(PatchTestFailedError);
    });

    test('root pointer remove throws UnsupportedPatchOpError', () => {
        let caught;
        try {
            applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '' }]);
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(UnsupportedPatchOpError);
        expect(caught.op).toBe('remove');
    });

    test('root pointer replace or add with non-plain-object value throws UnsupportedPatchOpError immediately', () => {
        for (const badValue of [null, [1, 2, 3], 'scalar', 42, undefined]) {
            expect(() => applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '', value: badValue }]))
                .toThrow(UnsupportedPatchOpError);
            expect(() => applyJsonPatch({ a: 1 }, [
                { op: 'add', path: '', value: badValue },
                { op: 'add', path: '/x', value: 1 },
            ])).toThrow(UnsupportedPatchOpError);
        }
    });

    test('non-empty path without leading slash throws UnsupportedPatchOpError', () => {
        expect(() => applyJsonPatch({ a: 1 }, [{ op: 'replace', path: 'a', value: 2 }]))
            .toThrow(UnsupportedPatchOpError);
    });

    test('hashed test op verifies large strings and order-independent objects and rejects mismatches or missing keys', () => {
        const longOld = 'function run() { return "' + 'x'.repeat(2000) + '"; }';
        const longNew = longOld + '//edited';
        expect(applyJsonPatch({ script: longOld }, [
            { op: 'test', path: '/script', hash: fingerprintJsonValue(longOld) },
            { op: 'replace', path: '/script', value: longNew },
        ])).toEqual({ script: longNew });

        expect(() => applyJsonPatch({ script: longOld + '!' }, [
            { op: 'test', path: '/script', hash: fingerprintJsonValue(longOld) },
        ])).toThrow(PatchTestFailedError);

        // Key-order independent object digest
        expect(applyJsonPatch({ cfg: { b: 2, a: 1 } }, [
            { op: 'test', path: '/cfg', hash: fingerprintJsonValue({ a: 1, b: 2 }) },
            { op: 'remove', path: '/cfg' },
        ])).toEqual({});

        // Malformed hash or missing key must fail instead of falling through to value: undefined
        expect(() => applyJsonPatch({}, [
            { op: 'test', path: '/missing', hash: 'jfp1:undefined' },
        ])).toThrow(PatchTestFailedError);
        expect(() => applyJsonPatch({}, [
            { op: 'test', path: '/missing', hash: '' },
        ])).toThrow(PatchTestFailedError);
    });

    test('enforces canonical array indices and rejects /tags/length, /tags/abc, negative, leading-zero, and out-of-bounds array paths', () => {
        const doc = { tags: ['alpha', 'beta'], items: [{ id: 1 }] };

        for (const op of ['replace', 'add', 'remove', 'test']) {
            for (const badPath of [
                '/tags/length',
                '/tags/abc',
                '/tags/-1',
                '/tags/01',
                '/tags/1.5',
                '/items/-/id',
                '/items/length/id',
                '/items/abc/id',
            ]) {
                const patchOp = op === 'remove'
                    ? { op, path: badPath }
                    : { op, path: badPath, value: 0 };
                expect(() => applyJsonPatch(doc, [patchOp])).toThrow(UnsafePatchPathError);
            }
        }

        // '-' is valid only on leaf `add`, never on `replace`, `remove`, or `test`.
        expect(() => applyJsonPatch(doc, [{ op: 'replace', path: '/tags/-', value: 'x' }])).toThrow(UnsafePatchPathError);
        expect(() => applyJsonPatch(doc, [{ op: 'remove', path: '/tags/-' }])).toThrow(UnsafePatchPathError);
        expect(() => applyJsonPatch(doc, [{ op: 'test', path: '/tags/-', value: 'x' }])).toThrow(UnsafePatchPathError);

        // Out-of-bounds indices cannot create sparse holes or silently no-op on arrays.
        expect(() => applyJsonPatch(doc, [{ op: 'replace', path: '/tags/2', value: 'x' }])).toThrow(UnsafePatchPathError);
        expect(() => applyJsonPatch(doc, [{ op: 'remove', path: '/tags/2' }])).toThrow(UnsafePatchPathError);
        expect(() => applyJsonPatch(doc, [{ op: 'add', path: '/tags/3', value: 'x' }])).toThrow(UnsafePatchPathError);
        expect(() => applyJsonPatch(doc, [{ op: 'add', path: '/items/2/id', value: 9 }])).toThrow(UnsafePatchPathError);

        // Inserting at `index === array.length` and traversing valid existing indices still work.
        expect(applyJsonPatch(doc, [
            { op: 'add', path: '/tags/2', value: 'gamma' },
            { op: 'replace', path: '/items/0/id', value: 42 },
        ])).toEqual({
            tags: ['alpha', 'beta', 'gamma'],
            items: [{ id: 42 }],
        });
    });
});
