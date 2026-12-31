import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.describe('Recursive text splitting', () => {
    test.beforeEach(testSetup.awaitST);

    test('the smallest positive vector chunk size terminates', async ({ page }) => {
        const chunks = await page.evaluate(async () => {
            const { splitRecursive } = await import('/scripts/utils.js');
            return splitRecursive('a😀bc', 1);
        });
        expect(chunks).toEqual(['a', '😀', 'b', 'c']);
    });

    test('the character fallback does not split a Unicode code point across requests', async ({ page }) => {
        const results = await page.evaluate(async () => {
            const { splitRecursive } = await import('/scripts/utils.js');
            return [splitRecursive('a😀bc', 2), splitRecursive('one two', 3)];
        });
        expect(results).toEqual([['a', '😀', 'bc'], ['one', 'two']]);
    });
});
