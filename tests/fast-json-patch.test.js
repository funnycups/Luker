import { describe, expect, jest, test } from '@jest/globals';

import { applyPatch, compare } from '../public/scripts/util/fast-json-patch.js';
import { fingerprintJsonValue } from '../public/scripts/lib/json-fingerprint.js';

describe('JSON Patch shared references', () => {
    test('projects a shared array into an additional property', () => {
        const tags = ['navigation', 'coastal'];
        const before = { data: { tags } };
        const after = { data: { tags }, tags };

        const patch = compare(before, after);

        expect(patch).toEqual([
            { op: 'add', path: '/tags', value: ['navigation', 'coastal'] },
        ]);
        expect(applyPatch(before, patch).newDocument).toEqual({
            data: { tags: ['navigation', 'coastal'] },
            tags: ['navigation', 'coastal'],
        });
    });

    test('treats shared source values as equal to independent JSON copies', () => {
        const shared = { enabled: true };
        const before = { first: shared, second: shared };
        const after = { first: { enabled: true }, second: { enabled: true } };

        expect(compare(before, after)).toEqual([]);
    });

    test('preserves repeated objects in array positions', () => {
        const shared = { content: 'The lantern marks the safe passage.' };
        const after = { entries: [shared, shared] };

        const patch = compare({ entries: [] }, after);

        expect(patch).toEqual([
            { op: 'add', path: '/entries/0', value: { content: 'The lantern marks the safe passage.' } },
            { op: 'add', path: '/entries/1', value: { content: 'The lantern marks the safe passage.' } },
        ]);
    });

    test('preserves aliases when cloning a patch value containing a function', () => {
        const shared = ['navigation'];
        const value = { first: shared, second: shared, callback() {} };

        const result = applyPatch({}, [{ op: 'add', path: '/value', value }]).newDocument;

        expect(result).toEqual({ value: { first: ['navigation'], second: ['navigation'] } });
        expect(result.value.first).not.toBe(shared);
        expect(result.value.second).not.toBe(shared);
    });

    test.each(['source', 'target'])('rejects a true cycle in the %s instead of dropping data', side => {
        const cyclic = { name: 'root' };
        cyclic.self = cyclic;

        expect(() => compare(side === 'source' ? cyclic : {}, side === 'target' ? cyclic : {}))
            .toThrow(TypeError);
    });

    test('supports hashed test operations and rejects mismatched or malformed hashes', () => {
        const big = 'payload-' + 'z'.repeat(1000);
        const res = applyPatch({ script: big, meta: { b: 2, a: 1 } }, [
            { op: 'test', path: '/script', hash: fingerprintJsonValue(big) },
            { op: 'test', path: '/meta', hash: fingerprintJsonValue({ a: 1, b: 2 }) },
            { op: 'replace', path: '/script', value: 'updated' },
        ]);
        expect(res.newDocument).toEqual({ script: 'updated', meta: { b: 2, a: 1 } });

        expect(() => applyPatch({ script: big + '!' }, [
            { op: 'test', path: '/script', hash: fingerprintJsonValue(big) },
        ])).toThrow(/JSON Patch test failed/);

        expect(() => applyPatch({}, [
            { op: 'test', path: '/missing', hash: 'jfp1:undefined' },
        ])).toThrow(/JSON Patch test failed/);
    });

    test('leftAlreadyNormalized skips shared subtrees and matches default compare across JSON normalization edge cases', () => {
        const unchangedBig = { entries: Array.from({ length: 50 }, (_, i) => ({ id: i, text: `item-${i}` })) };
        const left = JSON.parse(JSON.stringify({
            keep: unchangedBig,
            drop: 'gone',
            arr: [1, 2, 3],
            sameDate: '2026-01-01T00:00:00.000Z',
            emptyObj: {},
            num: 0,
            big: '10',
        }));
        const right = {
            keep: left.keep,
            drop: undefined,
            ignoredFn: () => {},
            ignoredSym: Symbol('s'),
            ignoredToJson: { toJSON: () => undefined },
            arr: [1, undefined, Number.NaN, 4n],
            sameDate: new Date('2026-01-01T00:00:00.000Z'),
            emptyObj: new Date('2026-02-02T00:00:00.000Z'),
            num: -0,
            big: 10n,
            added: { nested: Number.POSITIVE_INFINITY, undef: undefined },
        };

        const expectedPatch = compare(left, right);
        const stringifySpy = jest.spyOn(JSON, 'stringify');
        try {
            const fastPatch = compare(left, right, { leftAlreadyNormalized: true });
            expect(fastPatch).toEqual(expectedPatch);
            // Must not stringify the whole root or unchanged shared subtree.
            const stringifiedArgs = stringifySpy.mock.calls.map(call => call[0]);
            expect(stringifiedArgs).not.toContain(left);
            expect(stringifiedArgs).not.toContain(right);
            expect(stringifiedArgs).not.toContain(left.keep);
        } finally {
            stringifySpy.mockRestore();
        }

        const cyclic = { name: 'loop' };
        cyclic.self = cyclic;
        expect(() => compare({ a: 1 }, { a: cyclic }, { leftAlreadyNormalized: true })).toThrow(TypeError);
    });
});
