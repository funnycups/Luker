// Browser Storage Inspector: L1 enumeration, drilldown, and localStorage / IndexedDB / Cache Storage deletion.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { awaitMainUI } from '../_lib/page.js';
import { seedBrowserFixture, wipeBrowserFixture, openBrowserStorageInspector } from './_helpers.js';

test.describe.serial('Browser Storage Inspector', () => {
    let server;

    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        server = await startServer({
            scope,
            batchKey: 'browser-storage-inspector',
            scenarioId: 'browser-inspector',
        });
    });

    test('L1 shows 5 categories and drills localStorage, IndexedDB, and non-drillable Quota', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await wipeBrowserFixture(page);
        await seedBrowserFixture(page, {
            localStorage: {
                'luker-last-chat': 'Chat with Seraphina',
                'luker-theme': 'dark',
                'luker-draft': 'x'.repeat(500),
            },
            sessionStorage: {
                'session-nav-history': '/user-settings',
            },
            indexeddb: [
                { name: 'bryn-headland-lore', stores: ['characters', 'worldbooks'] },
                { name: 'aetherpost-index', stores: ['entries'] },
            ],
            caches: [
                { name: 'kokoro-voices', requests: ['/voices/af_heart.bin', '/voices/bf_lily.bin'] },
                { name: 'tts-cache', requests: ['/tts/hello.wav'] },
            ],
        });

        const inspector = await openBrowserStorageInspector(page);

        const rows = inspector.locator('.storageInspectorEntry');
        await expect(rows).toHaveCount(5);
        for (const k of ['localStorage', 'sessionStorage', 'indexeddb', 'cachestorage', 'quota']) {
            await expect(inspector.locator(`.storageInspectorEntry[data-key="${k}"]`)).toBeVisible();
        }

        // Drill localStorage -> L2 lists the 3 seeded keys.
        await inspector.locator('.storageInspectorEntry[data-key="localStorage"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });
        for (const k of ['luker-last-chat', 'luker-theme', 'luker-draft']) {
            await expect(inspector.locator(`.storageInspectorEntry[data-key="${k}"]`)).toBeVisible();
        }
        await expect(inspector.locator('.storageInspectorEntry .storageInspectorEntryDeleteButton')).toHaveCount(3);

        // Back to L1 via breadcrumb.
        await inspector.locator('.storageInspectorBreadcrumbCrumb').first().click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });

        // Drill IndexedDB -> L2 shows 2 DBs.
        await inspector.locator('.storageInspectorEntry[data-key="indexeddb"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });
        await expect(inspector.locator('.storageInspectorEntry[data-key="bryn-headland-lore"]')).toBeVisible();
        await expect(inspector.locator('.storageInspectorEntry[data-key="aetherpost-index"]')).toBeVisible();

        // Drill into bryn-headland-lore DB -> L3 shows the 2 stores.
        await inspector.locator('.storageInspectorEntry[data-key="bryn-headland-lore"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });
        await expect(inspector.locator('.storageInspectorEntry[data-key="characters"]')).toBeVisible();
        await expect(inspector.locator('.storageInspectorEntry[data-key="worldbooks"]')).toBeVisible();
        await expect(inspector.locator('.storageInspectorEntry[data-key="characters"] .storageInspectorEntryChevron')).toHaveCount(0);
        await expect(inspector.locator('.storageInspectorEntry[data-key="characters"] .storageInspectorEntryDeleteButton')).toHaveCount(1);

        // Back to L1 and verify Storage Quota is a non-drillable leaf.
        await inspector.locator('.storageInspectorBreadcrumbCrumb').first().click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });
        const quotaRow = inspector.locator('.storageInspectorEntry[data-key="quota"]');
        await expect(quotaRow.locator('.storageInspectorEntryChevron')).toHaveCount(0);
        await expect(quotaRow.locator('.storageInspectorEntryDeleteButton')).toHaveCount(0);
        expect(await quotaRow.evaluate(el => el.classList.contains('storageInspectorEntryDrillable'))).toBe(false);

        await wipeBrowserFixture(page);
    });

    test('deletes a localStorage key after confirmation and refreshes list', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await wipeBrowserFixture(page);
        await seedBrowserFixture(page, {
            localStorage: {
                'luker-last-chat': 'Chat with Seraphina',
                'luker-draft-x729': 'x'.repeat(400),
                'luker-theme': 'dark',
            },
        });

        const inspector = await openBrowserStorageInspector(page);
        await inspector.locator('.storageInspectorEntry[data-key="localStorage"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });
        await expect(inspector.locator('.storageInspectorEntry')).toHaveCount(3);

        const targetRow = inspector.locator('.storageInspectorEntry[data-key="luker-draft-x729"]');
        await targetRow.locator('.storageInspectorEntryDeleteButton').click();

        const confirmDialog = page.locator('dialog.popup[open]').last();
        await expect(confirmDialog).toContainText('luker-draft-x729');
        await confirmDialog.locator('.popup-button-ok').click();

        await expect(inspector.locator('.storageInspectorEntry')).toHaveCount(2);
        await expect(inspector.locator('.storageInspectorEntry[data-key="luker-draft-x729"]')).toHaveCount(0);

        const state = await page.evaluate(() => ({
            deleted: localStorage.getItem('luker-draft-x729'),
            keep1: localStorage.getItem('luker-last-chat'),
            keep2: localStorage.getItem('luker-theme'),
        }));
        expect(state.deleted).toBeNull();
        expect(state.keep1).toBe('Chat with Seraphina');
        expect(state.keep2).toBe('dark');

        await wipeBrowserFixture(page);
    });

    test('clears a single IndexedDB store while keeping the database', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await wipeBrowserFixture(page);
        await seedBrowserFixture(page, {
            indexeddb: [
                { name: 'bryn-headland-lore', stores: ['characters', 'worldbooks'] },
                { name: 'aetherpost-index', stores: ['entries'] },
            ],
        });

        const inspector = await openBrowserStorageInspector(page);
        await inspector.locator('.storageInspectorEntry[data-key="indexeddb"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });
        await inspector.locator('.storageInspectorEntry[data-key="bryn-headland-lore"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });

        await inspector.locator('.storageInspectorEntry[data-key="characters"] .storageInspectorEntryDeleteButton').click();
        await page.locator('dialog.popup[open]').last().locator('.popup-button-ok').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });

        await expect(inspector.locator('.storageInspectorEntry[data-key="characters"]')).toBeVisible();

        const dbs = await page.evaluate(async () => (await indexedDB.databases()).map(d => d.name));
        expect(dbs).toContain('bryn-headland-lore');
        expect(dbs).toContain('aetherpost-index');

        await wipeBrowserFixture(page);
    });

    test('deletes an entire IndexedDB database', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await wipeBrowserFixture(page);
        await seedBrowserFixture(page, {
            indexeddb: [
                { name: 'bryn-headland-lore', stores: ['characters'] },
                { name: 'aetherpost-index', stores: ['entries'] },
            ],
        });

        const inspector = await openBrowserStorageInspector(page);
        await inspector.locator('.storageInspectorEntry[data-key="indexeddb"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });

        await inspector.locator('.storageInspectorEntry[data-key="aetherpost-index"] .storageInspectorEntryDeleteButton').click();
        await page.locator('dialog.popup[open]').last().locator('.popup-button-ok').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });

        await expect(inspector.locator('.storageInspectorEntry[data-key="aetherpost-index"]')).toHaveCount(0);
        await expect(inspector.locator('.storageInspectorEntry[data-key="bryn-headland-lore"]')).toBeVisible();

        const dbs = await page.evaluate(async () => (await indexedDB.databases()).map(d => d.name));
        expect(dbs).not.toContain('aetherpost-index');
        expect(dbs).toContain('bryn-headland-lore');

        await wipeBrowserFixture(page);
    });

    test('deletes a single Cache Storage cache while preserving other caches', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await wipeBrowserFixture(page);
        await seedBrowserFixture(page, {
            caches: [
                { name: 'kokoro-voices', requests: ['/voices/af_heart.bin'] },
                { name: 'tts-cache', requests: ['/tts/hello.wav', '/tts/world.wav'] },
                { name: 'model-index', requests: ['/models/kokoro.json'] },
            ],
        });

        const inspector = await openBrowserStorageInspector(page);
        await inspector.locator('.storageInspectorEntry[data-key="cachestorage"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });
        await expect(inspector.locator('.storageInspectorEntry')).toHaveCount(3);

        await inspector.locator('.storageInspectorEntry[data-key="tts-cache"] .storageInspectorEntryDeleteButton').click();
        await page.locator('dialog.popup[open]').last().locator('.popup-button-ok').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached' });

        await expect(inspector.locator('.storageInspectorEntry')).toHaveCount(2);
        await expect(inspector.locator('.storageInspectorEntry[data-key="tts-cache"]')).toHaveCount(0);

        const names = await page.evaluate(() => caches.keys());
        expect(names).not.toContain('tts-cache');
        expect(names).toContain('kokoro-voices');
        expect(names).toContain('model-index');

        await wipeBrowserFixture(page);
    });
});
