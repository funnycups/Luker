import { test, expect } from '../../harness/playwright.js';
import { chmodSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from '../../harness/server.js';
import { awaitMainUI } from '../_lib/page.js';
import { getExtensionSettingField, openExtensionSettingsCard } from '../_lib/ui-workbench.js';

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'extensions',
        scenarioId: 'settings-save-failure',
        extraConfig: { enableUserAccounts: false },
    });
});

test('a failed settings write reports an error and allows saving the same edit again', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const cardAppCard = await openExtensionSettingsCard(page, 'card-app');
    const fieldRow = await getExtensionSettingField(cardAppCard, 'cardAppStudioSystemPrompt', { groupId: 'prompts' });
    const field = fieldRow.locator('textarea').first();
    await expect(field).toBeVisible();
    const directory = join(server.dataRoot, 'default-user');
    const readPrompt = () => JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8'))
        .extension_settings.card_app.cardAppStudioSystemPrompt;
    const saved = 'Describe the supplied card content.\n';
    await field.fill(saved);
    await field.press('Tab');
    await expect.poll(readPrompt).toBe(saved);
    const unsaved = '  Keep this requested edit.\n\n';
    const mode = statSync(directory).mode & 0o777;
    chmodSync(directory, 0o555);
    try {
        const [response] = await Promise.all([
            page.waitForResponse(value => new URL(value.url()).pathname === '/api/settings/save'
                && value.request().method() === 'POST'
                && value.request().postDataJSON().extension_settings.card_app.cardAppStudioSystemPrompt === unsaved),
            (async () => {
                await field.fill(unsaved);
                await field.press('Tab');
            })(),
        ]);
        expect(response.status()).toBe(500);
        expect((await response.json()).details).toContain('EACCES');
        const errorTitle = await page.evaluate(() => window.Luker.getContext().translate('Settings could not be saved'));
        await expect(page.getByText(errorTitle, { exact: true })).toBeVisible();
        await expect(field).toHaveValue(unsaved);
        expect(readPrompt()).toBe(saved);
    } finally {
        chmodSync(directory, mode);
    }
    await field.focus();
    await field.press('Tab');
    await expect.poll(readPrompt).toBe(unsaved);
});
