import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test('switching to Google AI Studio finishes the new status check', async ({ page }) => {
    await page.route('**/api/secrets/read', route => route.fulfill({
        json: { api_key_makersuite: [{ id: 'test', label: 'Test key', active: true }] },
    }));
    await page.route('**/api/backends/chat-completions/status', route => route.fulfill({
        json: { data: [{ id: 'test-google-model' }] },
    }));

    await testSetup.awaitST({ page });
    await page.evaluate(async () => {
        const { changeMainAPI } = await import('./script.js');
        const { readSecretState } = await import('./scripts/secrets.js');
        await readSecretState();
        changeMainAPI('openai');
        $('#chat_completion_source').val('openai').trigger('change');
    });
    await page.locator('#API-status-top').click();
    const source = page.locator('#chat_completion_source');
    await expect(source).toHaveValue('openai');
    await source.selectOption('makersuite');

    await expect(page.locator('#api_button_openai')).not.toHaveClass(/disabled/);
    await expect(page.locator('#openai_api .online_status_indicator')).toHaveClass(/success/);
    await expect(page.locator('#google_other_models option')).toHaveText(['test-google-model']);
});
