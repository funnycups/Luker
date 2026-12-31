import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.describe('Chat timestamps', () => {
    test.beforeEach(testSetup.awaitST);

    test('legacy epoch seconds and milliseconds sort as the same instant', async ({ page }) => {
        const times = await page.evaluate(() => {
            const { timestampToMoment } = window.Luker.getContext();
            return [1700000000, '1700000000', 1700000000000, '2023-11-14T22:13:20Z']
                .map(time => timestampToMoment(time).valueOf());
        });
        expect(times).toEqual(Array(4).fill(1700000000000));
    });

    test('out-of-range imported chat dates are invalid without throwing', async ({ page }) => {
        const valid = await page.evaluate(() => {
            const { timestampToMoment } = window.Luker.getContext();
            return ['9999999999999999', new Date(NaN), 'not a timestamp']
                .map(time => timestampToMoment(time).isValid());
        });
        expect(valid).toEqual([false, false, false]);
    });
});
