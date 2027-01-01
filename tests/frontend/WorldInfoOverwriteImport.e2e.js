import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.beforeEach(testSetup.awaitST);

/** Creates a lorebook and imports another one with the same name over it. */
async function importOverExisting(page, bookName) {
    await page.evaluate(async (bookName) => {
        const { Popup, POPUP_RESULT } = await import('./scripts/popup.js');
        const { createNewWorldInfo, importWorldInfo } = await import('./scripts/world-info.js');
        const { saveSettingsDebounced } = await import('./script.js');

        await createNewWorldInfo(bookName);
        // Deleting a book first flushes any pending settings save.
        saveSettingsDebounced();

        const originalConfirm = Popup.show.confirm;
        Popup.show.confirm = async () => POPUP_RESULT.AFFIRMATIVE;
        try {
            const book = { entries: { 0: { uid: 0, key: ['new'], content: 'Imported entry.' } } };
            await importWorldInfo(new File([JSON.stringify(book)], `${bookName}.json`, { type: 'application/json' }));
        } finally {
            Popup.show.confirm = originalConfirm;
        }
    }, bookName);
}

test('importing over an existing lorebook keeps the imported book', async ({ page }) => {
    const bookName = 'STAGE_REPRO_OVERWRITE';
    const requests = [];
    page.on('request', request => {
        const match = request.url().match(/\/api\/worldinfo\/(delete|import)$/);
        if (match) requests.push(match[1]);
    });

    const deleted = page.waitForResponse('**/api/worldinfo/delete');
    await importOverExisting(page, bookName);
    await deleted;

    const contents = await page.evaluate(async (bookName) => {
        const { getRequestHeaders } = await import('./script.js');
        const response = await fetch('/api/worldinfo/get', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name: bookName }),
        });
        const book = response.ok ? await response.json() : null;
        return Object.values(book?.entries ?? {}).map(entry => entry.content);
    }, bookName);

    expect(requests).toEqual(['delete', 'import']);
    expect(contents).toEqual(['Imported entry.']);
});

test('nothing is imported when the delete request cannot be sent', async ({ page }) => {
    let imports = 0;
    page.on('request', request => { imports += Number(request.url().endsWith('/api/worldinfo/import')); });
    await page.route('**/api/worldinfo/delete', route => route.abort());

    await importOverExisting(page, 'STAGE_REPRO_FAILED_DELETE');

    await expect(page.locator('#toast-container .toast-error')).toBeVisible();
    expect(imports).toBe(0);
});
