import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.describe('JSON file import', () => {
    test.beforeEach(testSetup.awaitST);

    test('a malformed file rejects the caller instead of escaping the file reader callback', async ({ page }) => {
        const outcome = await page.evaluate(async () => {
            const { parseJsonFile } = await import('/scripts/utils.js');
            const listener = new AbortController();
            // Report an uncaught callback error immediately instead of waiting for a stalled import.
            const uncaught = new Promise(resolve => {
                window.addEventListener('error', event => resolve('uncaught ' + event.error?.name), { signal: listener.signal });
            });
            try {
                const file = new File(['{"entries":'], 'broken.json');
                const parsed = parseJsonFile(file).then(() => 'resolved', error => 'rejected ' + error.name);
                return await Promise.race([uncaught, parsed]);
            } finally {
                listener.abort();
            }
        });
        expect(outcome).toBe('rejected SyntaxError');
    });

    test('a valid UTF-8 file still resolves with its parsed contents', async ({ page }) => {
        const data = await page.evaluate(async () => {
            const { parseJsonFile } = await import('/scripts/utils.js');
            return parseJsonFile(new File(['{"name":"春天 🌱"}'], 'valid.json'));
        });
        expect(data).toEqual({ name: '春天 🌱' });
    });
});
