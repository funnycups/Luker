import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.describe('Image generation as a function tool', () => {
    test.beforeEach(testSetup.goST);

    test('tells the model when no image was generated', async ({ page }) => {
        await page.route('**/api/sd/sdcpp/generate', route => route.fulfill({ status: 500, body: 'Out of memory' }));
        await page.waitForFunction(() => document.querySelector('dialog[open] .onboarding')
            || window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
        const welcome = page.locator('dialog[open]').filter({ has: page.locator('.onboarding') });
        if (await welcome.count()) {
            await welcome.getByRole('textbox').fill('Image test user');
            await welcome.locator('.popup-button-ok').click();
        }
        await page.waitForFunction(() => window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));

        await page.locator('#extensions-settings-button > .drawer-toggle').click();
        await page.locator('#sd_container .inline-drawer-toggle').first().click();
        await expect(page.locator('#sd_function_tool')).toBeAttached({ timeout: 15_000 });

        const result = await page.evaluate(async () => {
            const { extensionSettings, ToolManager } = window.SillyTavern.getContext();
            Object.assign(extensionSettings.sd, { source: 'sdcpp', sdcpp_url: 'http://localhost:1234' });
            $('#sd_function_tool').prop('checked', true).trigger('input');
            const result = await ToolManager.invokeFunctionTool('GenerateImage', { prompt: 'A harbour at night' });
            return { isError: result instanceof Error, text: String(result) };
        });
        expect(result).toEqual({ isError: true, text: expect.stringContaining('No image was generated') });
    });
});
