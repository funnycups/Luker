// Storage backend migration lifecycle: fs -> sqlite, sqlite -> fs, and failed migration recovery.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, selectCharacterByName, sendMessageAndAwaitReply, reloadAndAwait } from '../_lib/page.js';
import { accountWindow, answerWindowConfirm, openAdminPage } from '../_lib/account-window.js';
import { migrateViaAdminUI, closeAdminPanel, fetchStorageStatus } from '../_lib/storage-ui.js';

test.describe.serial('storage mode migration lifecycle', () => {
    test('migrate fs -> sqlite via admin UI preserves an in-progress chat', async ({ page, resources }) => {
        const mock = await startMockLLM({
            scriptedReplies: [
                '*Ash sets the spyglass down and answers without turning.* "Hold that thought. I see something at the north breaker — count three slow breaths before you speak."',
            ],
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'storage', scenarioId: 'fs-to-sqlite' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await sendMessageAndAwaitReply(
                page,
                'The lantern is fluttering — what mark do you read from the north reef?',
            );

            const preChatSnapshot = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chat.map(m => String(m.mes || ''));
            });
            expect(preChatSnapshot.some(m => /lantern is fluttering|north reef/.test(m))).toBe(true);

            const preStatus = await fetchStorageStatus(page);
            expect(preStatus.currentMode).toBe('fs');

            await migrateViaAdminUI(page, 'sqlite');

            const postStatus = await fetchStorageStatus(page);
            expect(postStatus.currentMode).toBe('sqlite');
            expect(postStatus.lastMigration).toBeTruthy();
            await closeAdminPanel(page);

            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 2;
            }, { timeout: 10_000 });

            const postChatSnapshot = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chat.map(m => String(m.mes || ''));
            });
            expect(postChatSnapshot.some(m => /lantern is fluttering|north reef/.test(m))).toBe(true);
            expect(postChatSnapshot.some(m => /north breaker|spyglass/.test(m))).toBe(true);
        } finally {
            await mock?.stop();
        }
    });

    test('migrate sqlite -> fs via admin UI preserves a chat sent while in sqlite', async ({ page, resources }) => {
        const mock = await startMockLLM({
            scriptedReplies: [
                '*Seraphina marks the chart with a stub of charcoal.* "If the gulls fly seaward at first light, the swell will calm before noon — write that down."',
            ],
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'storage', scenarioId: 'sqlite-to-fs' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);

            await migrateViaAdminUI(page, 'sqlite');
            const sqliteStatus = await fetchStorageStatus(page);
            expect(sqliteStatus.currentMode).toBe('sqlite');
            await closeAdminPanel(page);

            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await sendMessageAndAwaitReply(
                page,
                'Mark this in the log: the gulls turn at the first hour past dawn.',
            );

            const preChatSnapshot = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chat.map(m => String(m.mes || ''));
            });
            expect(preChatSnapshot.some(m => /gulls turn|first hour past dawn/.test(m))).toBe(true);

            await migrateViaAdminUI(page, 'fs');
            const fsStatus = await fetchStorageStatus(page);
            expect(fsStatus.currentMode).toBe('fs');
            expect(fsStatus.lastMigration).toBeTruthy();
            await closeAdminPanel(page);

            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 2;
            }, { timeout: 10_000 });

            const postChatSnapshot = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chat.map(m => String(m.mes || ''));
            });
            expect(postChatSnapshot.some(m => /gulls turn|first hour past dawn/.test(m))).toBe(true);
            expect(postChatSnapshot.some(m => /gulls fly seaward|swell will calm/.test(m))).toBe(true);
        } finally {
            await mock?.stop();
        }
    });

    test('a failed migration can be retried from the admin UI', async ({ page, resources }) => {
        const server = await startServer({ scope: resources, batchKey: 'storage', scenarioId: 'migrate-failure-recovery' });
        markOnboarded({ dataRoot: server.dataRoot });

        await awaitMainUI(page, server.baseURL);
        await openAdminPage(page, 'adminBackend');
        const win = accountWindow(page);
        const currentModeEl = win.locator('[data-current-mode]');
        await currentModeEl.waitFor({ state: 'visible', timeout: 10_000 });

        await win.locator('[data-act="adm-backend-target"][data-mode="mysql"]').click();
        await win.locator('[data-model="top.db.mysqlUrl"]').fill('mysql://luker:luker@127.0.0.1:1/luker');

        const migrateResponse = page.waitForResponse(response =>
            response.url().includes('/api/users/storage/migrate')
            && response.request().method() === 'POST');
        await win.locator('[data-act="adm-migrate"]').click();
        await answerWindowConfirm(page);
        const response = await migrateResponse;
        expect(response.status()).toBe(500);

        const migrateButton = win.locator('[data-act="adm-migrate"]');
        await expect(migrateButton).toBeEnabled({ timeout: 10_000 });
        await expect(win.locator('[data-act="adm-backend-target"][data-mode="sqlite"]')).toBeEnabled();

        const status = await fetchStorageStatus(page);
        expect(status.migrationInProgress).toBe(false);
        expect(Object.values(status.state?.perUser || {}).some(entry => entry.status === 'failed')).toBe(true);

        const resetButton = win.locator('[data-act="adm-migrate-reset"]');
        await expect(resetButton).toBeVisible();

        await resetButton.click();
        await answerWindowConfirm(page);
        await expect.poll(async () => (await fetchStorageStatus(page)).state).toBeNull();

        await win.locator('[data-act="adm-backend-target"][data-mode="sqlite"]').click();
        await win.locator('[data-act="adm-migrate"]').click();
        await answerWindowConfirm(page);
        await expect(currentModeEl).toHaveAttribute('data-current-mode', 'sqlite', { timeout: 60_000 });
    });
});
