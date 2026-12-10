import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { awaitMainUI } from '../_lib/page.js';
import { ensureSettingsGroupOpen, getExtensionSettingField, openExtensionSettingsCard } from '../_lib/ui-workbench.js';

test.describe.configure({ mode: 'default' });
test.use({ viewport: { width: 390, height: 844 } });

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '07-settings-layout' });
});

for (const locale of ['en', 'zh-cn', 'zh-tw']) {
    test(`illustration settings keep labels readable in ${locale}`, async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await page.locator('#user-settings-button .drawer-toggle').click();
        await Promise.all([
            page.waitForEvent('load'),
            page.locator('#ui_language_select').selectOption(locale),
        ]);
        await page.waitForFunction(() => document.getElementById('preloader') === null
            && performance.getEntriesByName('[init] complete').length > 0);
        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        for (const groupId of ['model', 'profile-agent', 'queue']) {
            await ensureSettingsGroupOpen(sdCard, groupId);
        }
        await expect((await getExtensionSettingField(sdCard, 'preset.explorationLlm.apiPresetName', { groupId: 'profile-agent' })).locator('select').first()).toBeVisible();

        // Cover a narrow phone, a standard phone, and the desktop settings panel.
        for (const width of [320, 390, 1280]) {
            await page.setViewportSize({ width, height: 844 });
            const rows = await sdCard.locator('.lss-field:not([hidden])').evaluateAll(elements => elements
                .filter(row => row.querySelector('select, input[type="number"]'))
                .map(row => {
                    const label = row.querySelector('.lss-label');
                    const control = row.querySelector('select, input[type="number"]');
                    return {
                        id: row.dataset.fieldKey || '',
                        row: row.getBoundingClientRect().toJSON(),
                        label: label.getBoundingClientRect().toJSON(),
                        control: control.getBoundingClientRect().toJSON(),
                    };
                }));

            expect(rows).toHaveLength(9);
            for (const { id, row, label, control } of rows) {
                const context = `${locale}, ${width}px, ${id}`;
                // Allow one CSS pixel for subpixel layout rounding.
                expect(label.width, `${context}: label remains legible`).toBeGreaterThan(20);
                expect(label.left, `${context}: label stays inside the row`).toBeGreaterThanOrEqual(row.left - 1);
                expect(label.right, `${context}: label stays inside the row`).toBeLessThanOrEqual(row.right + 1);
                expect(control.left, `${context}: control stays inside the row`).toBeGreaterThanOrEqual(row.left - 1);
                expect(control.right, `${context}: control stays inside the row`).toBeLessThanOrEqual(row.right + 1);
            }
        }
    });
}
