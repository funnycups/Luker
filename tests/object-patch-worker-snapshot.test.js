import { describe, expect, test } from '@jest/globals';

import { handleObjectPatchWorkerMessage } from '../public/scripts/workers/object-patch-worker.js';
import { fingerprintJsonValue } from '../public/scripts/lib/json-fingerprint.js';
import { applyJsonPatch } from '../src/storage/repositories/json-patch.js';

describe('object-patch-worker stateless message protocol', () => {
    test('computes RFC 6902 patch operations with test guards for stateless worker requests', () => {
        const reply = handleObjectPatchWorkerMessage({
            id: 42,
            previousState: { a: 1 },
            nextState: { a: 2 },
            maxOperations: 2000,
            attachTests: true,
        });

        expect(reply).toEqual({
            id: 42,
            ok: true,
            operations: [
                { op: 'test', path: '/a', value: 1 },
                { op: 'replace', path: '/a', value: 2 },
            ],
        });
    });

    test('emits compact hashed test ops for large replaced strings and removed objects instead of duplicating old payloads', () => {
        const hugeOld = 'const data = "' + 'a'.repeat(100_000) + '";';
        const hugeNew = hugeOld + '//1';
        const removedEntry = { id: 'entry-1', body: 'b'.repeat(50_000) };
        const initial = {
            extension_settings: {
                scripts: [{ id: 's1', content: hugeOld }, removedEntry],
            },
        };
        const next = {
            extension_settings: {
                scripts: [{ id: 's1', content: hugeNew }],
            },
        };

        const reply = handleObjectPatchWorkerMessage({
            id: 1,
            previousState: initial,
            nextState: next,
            maxOperations: 4000,
            attachTests: true,
        });

        expect(reply.ok).toBe(true);
        const testOps = reply.operations.filter(op => op.op === 'test');
        expect(testOps).toEqual([
            { op: 'test', path: '/extension_settings/scripts/0/content', hash: fingerprintJsonValue(hugeOld) },
            { op: 'test', path: '/extension_settings/scripts/1', hash: fingerprintJsonValue(removedEntry) },
        ]);
        // Wire payload carries the new script once, not twice.
        expect(JSON.stringify(reply.operations).length).toBeLessThan(hugeNew.length + 1000);
        // Server-side applyJsonPatch verifies and applies the worker's operations end-to-end.
        expect(applyJsonPatch(initial, reply.operations)).toEqual(next);
    });
});
