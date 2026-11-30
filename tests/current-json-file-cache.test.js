import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveJsonResourceRepresentation } from '../src/http-resource-cache.js';
import { createCurrentJsonFileCache } from '../src/storage/engines/current-json-file.js';

describe('current-json-file byte-bounded LRU cache', () => {
    let tempDir;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-json-cache-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function writeJson(name, value) {
        const fp = path.join(tempDir, name);
        fs.writeFileSync(fp, JSON.stringify(value), 'utf8');
        return fp;
    }

    test('evicts least-recently-used entries when total parsed bytes exceed budget', () => {
        const fileA = writeJson('a.json', { text: 'a'.repeat(400) });
        const fileB = writeJson('b.json', { text: 'b'.repeat(400) });
        const fileC = writeJson('c.json', { text: 'c'.repeat(400) });

        // Each parsed entry is ~900 bytes in estimateHeapBytes; budget fits 2 entries, not 3.
        const bounded = createCurrentJsonFileCache(2200);

        const entryA1 = bounded.readCurrentJsonFileEntry(fileA);
        const entryB1 = bounded.readCurrentJsonFileEntry(fileB);
        expect(bounded.readCurrentJsonFileEntry(fileA)).toBe(entryA1); // touch A -> B is LRU
        expect(bounded.readCurrentJsonFileEntry(fileB)).toBe(entryB1);
        expect(bounded.readCurrentJsonFileEntry(fileA)).toBe(entryA1); // touch A again -> B is LRU

        const entryC1 = bounded.readCurrentJsonFileEntry(fileC);
        expect(entryC1.value.text).toHaveLength(400);

        // A and C remain cached; B was evicted and re-parses to a new entry object.
        expect(bounded.readCurrentJsonFileEntry(fileA)).toBe(entryA1);
        expect(bounded.readCurrentJsonFileEntry(fileC)).toBe(entryC1);
        const entryB2 = bounded.readCurrentJsonFileEntry(fileB);
        expect(entryB2).not.toBe(entryB1);
    });

    test('accounts for lazily populated derived HTTP representations and evicts LRU entries', () => {
        const fileA = writeJson('a.json', { text: 'a'.repeat(350) });
        const fileB = writeJson('b.json', { text: 'b'.repeat(350) });

        // Fits both parsed entries (~900 bytes each = ~1800) and one entry + derived repr (~2000),
        // but NOT both parsed entries plus entryB's serialized representation (~2900 > 2600).
        const bounded = createCurrentJsonFileCache(2600);

        const entryA = bounded.readCurrentJsonFileEntry(fileA);
        const entryB = bounded.readCurrentJsonFileEntry(fileB);
        expect(bounded.readCurrentJsonFileEntry(fileA)).toBe(entryA);
        expect(bounded.readCurrentJsonFileEntry(fileB)).toBe(entryB);

        // Populate derived representation on entryB -> pushes total bytes over 2000 -> evicts entryA (LRU).
        const repr = resolveJsonResourceRepresentation({
            account: 'u1',
            resource: 'world:b',
            value: entryB.value,
            cacheEntry: entryB,
        });
        expect(repr.text).toContain('b'.repeat(350));

        expect(bounded.readCurrentJsonFileEntry(fileB)).toBe(entryB);
        const entryA2 = bounded.readCurrentJsonFileEntry(fileA);
        expect(entryA2).not.toBe(entryA);
    });

    test('returns oversized file intact without caching it or evicting smaller entries when declined', () => {
        const smallFile = writeJson('small.json', { text: 's'.repeat(100) });
        const hugeFile = writeJson('huge.json', { text: 'h'.repeat(5000) });

        const bounded = createCurrentJsonFileCache(1200);
        const smallEntry = bounded.readCurrentJsonFileEntry(smallFile);
        const hugeEntry1 = bounded.readCurrentJsonFileEntry(hugeFile);
        const hugeEntry2 = bounded.readCurrentJsonFileEntry(hugeFile);

        expect(hugeEntry1.value.text).toBe('h'.repeat(5000));
        expect(hugeEntry2).not.toBe(hugeEntry1);
        expect(bounded.readCurrentJsonFileEntry(smallFile)).toBe(smallEntry);
    });
});
