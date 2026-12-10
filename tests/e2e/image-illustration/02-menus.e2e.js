import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName, sendMessageAndAwaitReply,
} from '../_lib/page.js';
import {
    closeWorkbench, openExtensionSettingsCard, setExtensionSettingMaster,
} from '../_lib/ui-workbench.js';

let server, mock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: ['A quiet reply.'] });
    server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '02-menus' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, api: 'custom' });
});

test.afterAll(async () => {
    await mock?.stop();
});

async function setIllustrationEnabled(page, enabled) {
    const card = await openExtensionSettingsCard(page, 'stable-diffusion');
    await setExtensionSettingMaster(card, enabled);
    await closeWorkbench(page);
}

test.describe('illustration menus', () => {
    test('menu entries and message buttons follow the enable switch', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.evaluate(() => document.querySelector('#api_button_openai').click());
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

        await expect(page.locator('body')).not.toHaveClass(/illustration-enabled/);
        await expect(page.locator('#sd_illustration_generate_last')).toBeHidden();

        await setIllustrationEnabled(page, true);
        await expect(page.locator('body')).toHaveClass(/illustration-enabled/);

        await page.locator('#extensionsMenuButton').click();
        await expect(page.locator('#sd_illustration_generate_last')).toBeVisible();
        await expect(page.locator('#sd_illustration_open_studio')).toBeVisible();

        const assistantButton = page.locator('.mes:not([is_user="true"]):not([is_system="true"]) .sd_illustration_gen').first();
        expect(await assistantButton.evaluate(el => getComputedStyle(el).display)).toBe('inline-block');

        await sendMessageAndAwaitReply(page, 'Hello there');
        const userButton = page.locator('.mes[is_user="true"] .sd_illustration_gen').last();
        expect(await userButton.evaluate(el => getComputedStyle(el).display)).toBe('none');

        await setIllustrationEnabled(page, false);
        await expect(page.locator('body')).not.toHaveClass(/illustration-enabled/);
        await expect(page.locator('#sd_illustration_generate_last')).toBeHidden();
        expect(await assistantButton.evaluate(el => getComputedStyle(el).display)).toBe('none');
    });
});
