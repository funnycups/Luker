// #58 — Native backup keep-latest & immediate retention pruning across UI entry points.
//
// End-to-end verification against a real Luker server and browser:
//   1. Manage Chat Files → Backups browser: "Keep only latest" previews & deletes older
//      duplicate chat backups per character (including CJK-hash keys) while leaving
//      non-native files intact, then refreshes the list.
//   2. Clean-Up (Data Maid): manually deleting the newest backup of a character before
//      clicking "Keep only latest" preserves the now-newest remaining backup instead of
//      emptying the group, updates header count/size live, hides the button when clean,
//      and keeps only the latest settings backup while preserving secrets_migration_*.
//   3. Admin Backup Settings: changing numberOfBackups without saving blocks immediate
//      cleanup with a form error; after saving, "Clean up old backups" previews and
//      prunes on-disk chat and settings backups to the saved limit.

import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, openOptionsAndClick, selectCharacterByName, selectUserSettingsCategory } from '../_lib/page.js';
import {
    accountWindow,
    answerWindowConfirm,
    closeAccountWindow,
    formError,
    openAdminPage,
    openUserSettingsDrawer,
    windowToast,
} from '../_lib/account-window.js';

function makeChatBackupContent(message) {
    return [
        JSON.stringify({ chat_metadata: {}, user_name: 'User', character_name: 'Seraphina' }),
        JSON.stringify({ name: 'Seraphina', is_user: false, mes: message, send_date: '2026-09-05T02:05:15.000Z' }),
    ].join('\n') + '\n';
}

function writeTimedBackup(backupsDir, name, content, mtimeMs) {
    fs.mkdirSync(backupsDir, { recursive: true });
    const filePath = path.join(backupsDir, name);
    fs.writeFileSync(filePath, content, 'utf8');
    fs.utimesSync(filePath, mtimeMs / 1000, mtimeMs / 1000);
}

function resetBackupsDir(backupsDir) {
    fs.rmSync(backupsDir, { recursive: true, force: true });
    fs.mkdirSync(backupsDir, { recursive: true });
}

async function confirmTopPopup(page, expectedText) {
    const popup = page.locator('dialog.popup[open]').last();
    await popup.waitFor({ state: 'visible', timeout: 10_000 });
    const popupId = await popup.getAttribute('data-id');
    if (expectedText !== undefined) {
        await expect(popup).toContainText(expectedText, { timeout: 10_000 });
    }
    await popup.locator('.popup-button-ok').click();
    await page.locator(`dialog.popup[data-id="${popupId}"][open]`).waitFor({ state: 'hidden', timeout: 10_000 });
}

test.describe.serial('#58 — native backup pruning UI', () => {
    let server;

    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        server = await startServer({
            scope,
            batchKey: 'server',
            scenarioId: 'backup-prune-ui',
            extraConfig: {
                enableUserAccounts: false,
                backups: {
                    chat: {
                        enabled: false,
                    },
                },
            },
        });
        markOnboarded({ dataRoot: server.dataRoot });
    });

    test('prunes duplicates from Chat Backups browser, Clean-Up (Data Maid), and Admin Backup Settings', async ({ page }) => {
        test.setTimeout(180_000);
        const backupsDir = path.resolve(server.dataRoot, 'default-user', 'backups');

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

        // 1. Chat Backups browser: keep only latest per character while preserving non-native files.
        resetBackupsDir(backupsDir);
        writeTimedBackup(backupsDir, 'chat_seraphina_20260905-010000.jsonl', makeChatBackupContent('older 1'), 1_700_000_001_000);
        writeTimedBackup(backupsDir, 'chat_seraphina_20260905-020000.jsonl', makeChatBackupContent('older 2'), 1_700_000_002_000);
        writeTimedBackup(backupsDir, 'chat_seraphina_20260905-030000.jsonl', makeChatBackupContent('latest s'), 1_700_000_003_000);
        writeTimedBackup(backupsDir, 'chat_____abcd1234_20260905-010000.jsonl', makeChatBackupContent('cjk old'), 1_700_000_001_000);
        writeTimedBackup(backupsDir, 'chat_____abcd1234_20260905-020000.jsonl', makeChatBackupContent('cjk new'), 1_700_000_001_000);
        writeTimedBackup(backupsDir, 'chat_manual.jsonl', makeChatBackupContent('manual keep'), 1_700_000_000_000);

        const backupsButton = page.locator('#select_chat_popup button.menu_button:has(.fa-box-open)');
        const backupsList = page.locator('#select_chat_popup .chatBackupsList');

        await openOptionsAndClick(page, 'option_select_chat');
        await backupsButton.waitFor({ state: 'visible', timeout: 10_000 });
        await backupsButton.click();
        await expect(backupsList.locator('.chatBackupsListItem')).toHaveCount(6, { timeout: 10_000 });

        const keepLatestBtn = backupsList.locator('.chatBackupsKeepLatestButton');
        await expect(keepLatestBtn).toBeVisible();
        await keepLatestBtn.click();
        await confirmTopPopup(page, '3 older backup(s)');

        await expect(backupsList.locator('.chatBackupsListItem')).toHaveCount(3, { timeout: 10_000 });
        expect(fs.readdirSync(backupsDir).sort()).toEqual([
            'chat_____abcd1234_20260905-020000.jsonl',
            'chat_manual.jsonl',
            'chat_seraphina_20260905-030000.jsonl',
        ]);

        // Clicking Keep only latest again reports nothing to remove without opening confirm.
        await keepLatestBtn.click();
        await expect(page.locator('#toast-container .toast-info').last()).toBeVisible({ timeout: 10_000 });

        await backupsButton.click();
        await page.locator('#select_chat_cross').click();
        await page.locator('#select_chat_popup').waitFor({ state: 'hidden', timeout: 10_000 });

        // 2. Clean-Up (Data Maid): manual delete of newest before Keep only latest + settings backups.
        resetBackupsDir(backupsDir);
        writeTimedBackup(backupsDir, 'chat_alpha_20260905-010000.jsonl', makeChatBackupContent('alpha-1'), 1_700_000_001_000);
        writeTimedBackup(backupsDir, 'chat_alpha_20260905-020000.jsonl', makeChatBackupContent('alpha-2'), 1_700_000_002_000);
        writeTimedBackup(backupsDir, 'chat_alpha_20260905-030000.jsonl', makeChatBackupContent('alpha-3'), 1_700_000_003_000);
        writeTimedBackup(backupsDir, 'settings_default-user_20260905-010000.json', '{"v":1}', 1_700_000_001_000);
        writeTimedBackup(backupsDir, 'settings_default-user_20260905-020000.json', '{"v":2}', 1_700_000_002_000);
        writeTimedBackup(backupsDir, 'secrets_migration_1700000000000.json', '{}', 1_700_000_000_000);

        await openUserSettingsDrawer(page);
        await selectUserSettingsCategory(page, 'notifications');
        await page.locator('#data_maid_button').click();

        const maidDialog = page.locator('.dataMaidDialogContainer');
        await maidDialog.waitFor({ state: 'visible', timeout: 10_000 });
        await maidDialog.locator('.dataMaidStartButton').click();

        const chatCat = maidDialog.locator('.dataMaidCategory', { hasText: 'Chat Backups' }).first();
        const settingsCat = maidDialog.locator('.dataMaidCategory', { hasText: 'Settings Backups' }).first();
        await chatCat.waitFor({ state: 'visible', timeout: 30_000 });
        await settingsCat.waitFor({ state: 'visible', timeout: 30_000 });

        // Expand Chat Backups and manually delete the newest file (alpha-3).
        await chatCat.locator('.inline-drawer-toggle').click();
        await expect(chatCat.locator('.dataMaidItem')).toHaveCount(3, { timeout: 10_000 });
        const newestRow = chatCat.locator('.dataMaidItem', { hasText: 'chat_alpha_20260905-030000.jsonl' }).first();
        await newestRow.locator('.dataMaidItemDelete').click();
        await confirmTopPopup(page);
        await expect(chatCat.locator('.dataMaidItem')).toHaveCount(2, { timeout: 10_000 });

        // Now click Keep only latest on Chat Backups: must keep alpha-2 and delete only alpha-1.
        await chatCat.locator('.dataMaidKeepLatest').click();
        await confirmTopPopup(page, '1 older backup(s)');

        await expect(chatCat.locator('.dataMaidItem')).toHaveCount(1, { timeout: 10_000 });
        await expect(chatCat.locator('.dataMaidCategoryCount')).toHaveText('1');
        await expect(chatCat.locator('.dataMaidKeepLatest')).toBeHidden();

        // Click Keep only latest on Settings Backups (without even expanding it).
        await settingsCat.locator('.dataMaidKeepLatest').click();
        await confirmTopPopup(page, '1 older backup(s)');

        await expect(settingsCat.locator('.dataMaidCategoryCount')).toHaveText('1', { timeout: 10_000 });
        await expect(settingsCat.locator('.dataMaidKeepLatest')).toBeHidden();

        expect(fs.readdirSync(backupsDir).sort()).toEqual([
            'chat_alpha_20260905-020000.jsonl',
            'secrets_migration_1700000000000.json',
            'settings_default-user_20260905-020000.json',
        ]);

        // Close Data Maid popup.
        await page.locator('dialog.popup[open]').last().locator('.popup-button-ok').click();
        await expect(maidDialog).toHaveCount(0, { timeout: 10_000 });

        // 3. Admin Backup Settings: unsaved-form guard + immediate cleanup enforcing saved limit.
        resetBackupsDir(backupsDir);
        writeTimedBackup(backupsDir, 'chat_beta_20260905-010000.jsonl', makeChatBackupContent('b1'), 1_700_000_001_000);
        writeTimedBackup(backupsDir, 'chat_beta_20260905-020000.jsonl', makeChatBackupContent('b2'), 1_700_000_002_000);
        writeTimedBackup(backupsDir, 'settings_default-user_20260905-010000.json', '{"s":1}', 1_700_000_001_000);
        writeTimedBackup(backupsDir, 'settings_default-user_20260905-020000.json', '{"s":2}', 1_700_000_002_000);
        writeTimedBackup(backupsDir, 'secrets_migration_1700000000000.json', '{}', 1_700_000_000_000);

        await openAdminPage(page, 'adminBackups');
        const win = accountWindow(page);
        const numInput = win.locator('[data-model="top.form.numberOfBackups"]');
        await expect(numInput).toHaveValue('50');

        // Unsaved edit guard blocks cleanup before Save.
        await numInput.fill('1');
        await win.locator('[data-act="adm-backups-prune"]').click();
        await expect(formError(page)).toContainText('Save your backup settings first');
        expect(fs.readdirSync(backupsDir)).toHaveLength(5);

        // Save limit = 1, then clean up old backups.
        const saveResPromise = page.waitForResponse(
            res => res.url().includes('/api/users/backups/config/save') && res.request().method() === 'POST',
        );
        await win.locator('[data-act="adm-backups-save"]').click();
        expect((await saveResPromise).status()).toBe(200);

        await win.locator('[data-act="adm-backups-prune"]').click();
        await answerWindowConfirm(page, { confirm: true, text: '2 old backup(s)' });
        await expect(windowToast(page, 'Cleaned up 2 old backup(s)')).toBeVisible({ timeout: 10_000 });

        expect(fs.readdirSync(backupsDir).sort()).toEqual([
            'chat_beta_20260905-020000.jsonl',
            'secrets_migration_1700000000000.json',
            'settings_default-user_20260905-020000.json',
        ]);

        await closeAccountWindow(page);
    });
});
