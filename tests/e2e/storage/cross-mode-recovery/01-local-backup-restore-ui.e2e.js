// Local cross-mode backup/restore UI flows: fs <-> sqlite, multi-chunk upload, and abort cleanup.

import { test, expect } from '../../../harness/playwright.js';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { startServer } from '../../../harness/server.js';
import { startMockLLM } from '../../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../../_lib/fixtures.js';
import { awaitMainUI } from '../../_lib/page.js';
import { openBackupManagerViaUI, runCrossModeRecoveryFlow } from './_lib/recovery-flow.js';
import { accountWindow, answerWindowConfirm } from '../../_lib/account-window.js';

test.describe.serial('local cross-mode backup and restore UI', () => {
    test.describe.configure({ timeout: 240_000 });
    test('cross-mode recovery: fs -> sqlite preserves chat through engine swap', async ({ resources, page }) => {
        const tempDir = (await resources.directory('xmode-fs-to-sqlite')).path;
        await runCrossModeRecoveryFlow({
            scope: resources,
            page,
            sourceMode: 'fs',
            destMode: 'sqlite',
            specId: '01-fs-to-sqlite',
            tempDir,
        });
    });

    test('cross-mode recovery: sqlite -> fs preserves chat through engine swap', async ({ resources, page }) => {
        const tempDir = (await resources.directory('xmode-sqlite-to-fs')).path;
        await runCrossModeRecoveryFlow({
            scope: resources,
            page,
            sourceMode: 'sqlite',
            destMode: 'fs',
            specId: '02-sqlite-to-fs',
            tempDir,
        });
    });

    test('backup restore: fs -> fs round-trips a multi-chunk archive', async ({ resources, page }) => {
        const tempDir = (await resources.directory('xmode-fs-multichunk')).path;
        await runCrossModeRecoveryFlow({
            scope: resources,
            page,
            sourceMode: 'fs',
            destMode: 'fs',
            specId: '13-fs-multichunk',
            tempDir,
            seedLargeAssetBytes: 20 * 1024 * 1024,
        });
    });

    test('restore failure drops the server-side upload session', async ({ resources, page }) => {
        const tempDir = (await resources.directory('xmode-fs-restore-abort')).path;
        const mock = await startMockLLM();

        const isRestorePostPath = (url) => url.pathname === '/api/users/restore-backup';
        const abortRestorePost = (route) => {
            if (route.request().method() === 'POST') {
                return route.abort('failed');
            }
            return route.continue();
        };

        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'xmode',
                scenarioId: '14-fs-restore-abort',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);

            await openBackupManagerViaUI(page, 'backup');
            const backupZipPath = path.join(tempDir, 'backup.zip');
            const [download] = await Promise.all([
                page.waitForEvent('download', { timeout: 30_000 }),
                accountWindow(page).locator('[data-act="backup-go"]').click(),
            ]);
            await download.saveAs(backupZipPath);
            expect(statSync(backupZipPath).size).toBeGreaterThan(1024);

            const sessionCreates = [];
            const recordRequest = (req) => {
                if (req.method() === 'POST' && isRestorePostPath(new URL(req.url()))) {
                    sessionCreates.push(req.url());
                }
            };
            page.on('request', recordRequest);
            await page.route(isRestorePostPath, abortRestorePost);

            try {
                await openBackupManagerViaUI(page, 'restore');
                const win = accountWindow(page);
                await win.locator('[data-act="mode"][data-set="restore"][data-mode="replace"]').click();
                await win.locator('input[data-role="file"]').setInputFiles(backupZipPath);
                await win.locator('.dw-file').waitFor({ state: 'visible', timeout: 10_000 });

                await win.locator('[data-act="restore-go"]').click();
                await answerWindowConfirm(page);

                await expect(win.locator('.dw-banner.error', { hasText: 'Failed to restore backup' }).last())
                    .toBeVisible({ timeout: 60_000 });
                expect(sessionCreates.length).toBeGreaterThanOrEqual(1);

                const sessionsRoot = path.join(server.dataRoot, '_uploads', 'restore-sessions');
                await expect.poll(() => {
                    try {
                        return readdirSync(sessionsRoot).length;
                    } catch (err) {
                        if (err?.code === 'ENOENT') return 0;
                        throw err;
                    }
                }, {
                    timeout: 15_000,
                    message: 'restore upload session directory should be removed after a failed restore request',
                }).toBe(0);
            } finally {
                page.off('request', recordRequest);
                await page.unroute(isRestorePostPath, abortRestorePost);
            }
        } finally {
            await mock?.stop();
        }
    });
});
