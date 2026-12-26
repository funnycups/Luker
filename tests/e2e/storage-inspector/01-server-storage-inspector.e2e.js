// Server Storage Inspector: single-user drilldown, sensitive-file guard, refresh, and admin views.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { awaitMainUI, createUserViaAdminUI } from '../_lib/page.js';
import { accountWindow, closeAccountWindow, openAdminPage, openStorageInspectorPage } from '../_lib/account-window.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { loginAs } from '../_lib/sync.js';
import { seedFixtureUser } from './_helpers.js';

test.describe.serial('Storage Inspector · single-user self drilldown, sensitive guard, and refresh', () => {
    let scope;
    let server;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'storage-inspector-self' });
        server = await startServer({
            scope,
            batchKey: 'storage-inspector',
            scenarioId: 'self-inspector',
        });
        markOnboarded({ dataRoot: server.dataRoot });
        await seedFixtureUser(server.dataRoot, 'default-user');
    });

    test.afterAll(async () => {
        await scope?.dispose();
    });

    test('drills L1 -> chats -> character -> chat -> back via breadcrumb and opens image gallery folders', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const inspector = await openStorageInspectorPage(page, 'server');

        expect(await inspector.locator('.storageInspectorBarSegment').count()).toBeGreaterThanOrEqual(3);
        expect(await inspector.locator('.storageInspectorEntry').count()).toBeGreaterThanOrEqual(5);
        await expect(inspector.locator('.storageInspectorEntry[data-key="chats"]')).toBeVisible();

        // Drill into Chats.
        await inspector.locator('.storageInspectorEntry[data-key="chats"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });
        await expect(inspector.locator('.storageInspectorBreadcrumbCurrent')).toHaveText(/Chats|聊天/);
        await expect(inspector.locator('.storageInspectorEntry[data-key="default_Seraphina"]')).toBeVisible();

        // Drill into character.
        await inspector.locator('.storageInspectorEntry[data-key="default_Seraphina"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });
        expect(await inspector.locator('.storageInspectorEntry[data-kind="chat-file"]').count()).toBeGreaterThanOrEqual(2);

        // Drill into first chat file -> L4 metadata + messages + sidecars.
        await inspector.locator('.storageInspectorEntry[data-kind="chat-file"]').first().click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });
        await expect(inspector.locator('.storageInspectorEntry[data-kind="chat-metadata"]')).toBeVisible();
        await expect(inspector.locator('.storageInspectorEntry[data-kind="chat-messages"]')).toBeVisible();
        expect(await inspector.locator('.storageInspectorEntry[data-kind="chat-sidecar"]').count()).toBeGreaterThanOrEqual(2);

        // Breadcrumb back to L1.
        await inspector.locator('.storageInspectorBreadcrumbCrumb').first().click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });
        await expect(inspector.locator('.storageInspectorEntry[data-key="chats"]')).toBeVisible();

        // Drill Images -> Chat Images -> character gallery folder.
        await inspector.locator('.storageInspectorEntry[data-key="images"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });
        await expect(inspector.locator('.storageInspectorBreadcrumbCurrent')).toHaveText(/Images|图片/);

        await inspector.locator('.storageInspectorEntry[data-key="user-images"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });
        const galleryFolder = inspector.locator('.storageInspectorEntry[data-key="default_Seraphina"]');
        await expect(galleryFolder).toBeVisible();
        await galleryFolder.click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });

        await expect(inspector.locator('.storageInspectorBreadcrumbCurrent')).toHaveText('default_Seraphina');
        await expect(inspector.locator('.storageInspectorEntry[data-key="Seraphina_2024-12-22@12h37m57s.png"]')).toBeVisible();
        await expect(inspector.locator('.storageInspectorError')).toBeHidden();
    });

    test('secrets.json shows lock, is not drillable, and deep inspect returns 400 E_NOT_INSPECTABLE', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const inspector = await openStorageInspectorPage(page, 'server');

        await inspector.locator('.storageInspectorEntry[data-key="other"]').click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });

        const secretsRow = inspector.locator('.storageInspectorEntry.storageInspectorSensitiveBlob');
        await expect(secretsRow).toBeVisible();
        await expect(secretsRow.locator('.storageInspectorEntryChevron')).toHaveCount(0);

        await secretsRow.click({ force: true });
        await expect(inspector.locator('.storageInspectorBreadcrumbCurrent')).toHaveText(/Other|其他/);

        const csrfResp = await page.request.get(`${server.baseURL}/csrf-token`);
        expect(csrfResp.ok()).toBe(true);
        const { token } = await csrfResp.json();
        const resp = await page.request.post(`${server.baseURL}/api/users/storage/inspect`, {
            data: { path: ['other', 'secrets.json', 'api_key_openai'] },
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        });
        expect(resp.status()).toBe(400);
        const body = await resp.json();
        expect(body.error.code).toBe('E_NOT_INSPECTABLE');
    });

    test('refresh button re-fetches the current view', async ({ page }) => {
        let inspectCalls = 0;
        page.on('request', (req) => {
            if (req.url().includes('/api/users/storage/inspect') && req.method() === 'POST') {
                inspectCalls++;
            }
        });

        await awaitMainUI(page, server.baseURL);
        const inspector = await openStorageInspectorPage(page, 'server');
        const initial = inspectCalls;
        expect(initial).toBeGreaterThanOrEqual(1);

        await inspector.locator('.storageInspectorRefreshButton').click();
        await expect.poll(() => inspectCalls, { timeout: 10_000 }).toBeGreaterThan(initial);
    });
});

test.describe.serial('Storage Inspector · admin per-user and aggregate views', () => {
    let scope;
    let server;

    test.beforeAll(async ({ workerResources, browser }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'storage-inspector-admin' });
        server = await startServer({
            scope,
            batchKey: 'storage-inspector',
            scenarioId: 'admin-views',
            extraConfig: { enableUserAccounts: true },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        const bootCtx = await browser.newContext();
        try {
            const bootPage = await bootCtx.newPage();
            await awaitMainUI(bootPage, server.baseURL);
            await createUserViaAdminUI(bootPage, { handle: 'alice', name: 'Alice Merren', password: 'pw-alice' });
            await closeAccountWindow(bootPage);
            await createUserViaAdminUI(bootPage, { handle: 'bob', name: 'Bob Casca', password: 'pw-bob' });
            await closeAccountWindow(bootPage);
        } finally {
            await bootCtx.close();
        }

        await seedFixtureUser(server.dataRoot, 'alice');
        await seedFixtureUser(server.dataRoot, 'bob');
    });

    test.afterAll(async () => {
        await scope?.dispose();
    });

    test('admin sees picker, switches to bob, and inspects bob\'s Chats', async ({ page }) => {
        await loginAs(page, server.baseURL, { handle: 'default-user', password: '' });
        await openAdminPage(page, 'adminStorage');
        const win = accountWindow(page);

        const picker = win.locator('[data-region="adm-storage"]');
        await picker.locator('[data-act="adm-storage-open"][data-target="alice"]').waitFor({ state: 'visible', timeout: 10_000 });

        const rows = picker.locator('[data-act="adm-storage-open"]');
        expect(await rows.count()).toBeGreaterThanOrEqual(3);
        await expect(picker.locator('[data-act="adm-storage-open"][data-target="__all__"]')).toBeVisible();
        await expect(picker.locator('[data-act="adm-storage-open"][data-target="alice"]')).toBeVisible();
        await expect(picker.locator('[data-act="adm-storage-open"][data-target="bob"]')).toBeVisible();

        await picker.locator('[data-act="adm-storage-open"][data-target="bob"]').click();
        const inspector = win.locator('[data-region="adm-inspector"] .storageInspectorContainer');
        await inspector.waitFor({ state: 'visible', timeout: 10_000 });
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });

        await expect(inspector.locator('.storageInspectorEntry[data-key="chats"]')).toBeVisible();
    });

    test('aggregate L1 sums categories; L2 shows per-user rows; click redirects to that user', async ({ page }) => {
        await loginAs(page, server.baseURL, { handle: 'default-user', password: '' });
        await openAdminPage(page, 'adminStorage');
        const win = accountWindow(page);
        const picker = win.locator('[data-region="adm-storage"]');
        await picker.locator('[data-act="adm-storage-open"][data-target="alice"]').waitFor({ state: 'visible', timeout: 10_000 });

        await picker.locator('[data-act="adm-storage-open"][data-target="__all__"]').click();
        const inspector = win.locator('[data-region="adm-inspector"] .storageInspectorContainer');
        await inspector.waitFor({ state: 'visible', timeout: 10_000 });
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });

        const chatsRow = inspector.locator('.storageInspectorEntry[data-key="chats"]');
        await expect(chatsRow).toBeVisible();

        await chatsRow.click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });
        const userRows = inspector.locator('.storageInspectorEntry[data-kind="aggregate-user-row"]');
        expect(await userRows.count()).toBeGreaterThanOrEqual(2);

        const targetHandle = await userRows.first().getAttribute('data-key');
        expect(targetHandle).toMatch(/^(alice|bob)$/);
        await userRows.first().click();
        await inspector.locator('.storageInspectorLoading.displayNone').waitFor({ state: 'attached', timeout: 15_000 });

        await expect(inspector.locator('.storageInspectorBreadcrumbs')).toContainText(/Chats|聊天/);
    });
});
