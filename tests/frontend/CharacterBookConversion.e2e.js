import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.beforeEach(testSetup.awaitST);

// `expected` maps the uid in the lorebook to the position of the entry in the card.
for (const { name, ids, expected } of [
    { name: 'duplicate', ids: [0, 0, 0], expected: { 0: 0, 1: 1, 2: 2 } },
    { name: 'null', ids: [null, null], expected: { 0: 0, 1: 1 } },
    { name: 'partly missing', ids: [undefined, 0, 7], expected: { 0: 1, 1: 0, 7: 2 } },
    { name: 'partly duplicate', ids: [1, 1, 2, 3], expected: { 1: 0, 2: 2, 3: 3, 4: 1 } },
    { name: 'unique', ids: [5, 3, 9], expected: { 3: 1, 5: 0, 9: 2 } },
]) {
    test(`embedded lorebooks with ${name} entry ids keep every entry`, async ({ page }) => {
        const entries = await page.evaluate(async (ids) => {
            const { convertCharacterBook } = await import('./scripts/world-info.js');
            const book = convertCharacterBook({
                entries: ids.map((id, index) => ({ id, keys: [`key ${index}`], content: String(index), enabled: true, insertion_order: index })),
            });
            return Object.entries(book.entries).map(([key, { uid, content }]) => ({ key, uid, content }));
        }, ids);

        expect(Object.fromEntries(entries.map(entry => [entry.key, Number(entry.content)]))).toEqual(expected);
        expect(entries.every(entry => entry.key === String(entry.uid))).toBe(true);
    });
}
