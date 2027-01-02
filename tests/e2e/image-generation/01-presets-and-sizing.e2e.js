// tests/e2e/image-generation/01-presets-and-sizing.e2e.js
//
// Consolidated Image Generation presets and sizing/UX redesign E2E tests:
//   - Generation presets switching via settings panel, /imagine-preset, and restart persistence
//   - Backend sizing controls (pixel budget, resolution tier, aspect-only, model-controlled),
//     Anlas Guard warning, prompt prefix tip, and Workbench Studio status pill jump

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    openExtensionsDrawer,
    openInlineDrawer,
    selectCharacterByName,
} from '../_lib/page.js';
import { startSdWebUiMock } from '../_lib/sdMock.js';

async function openGenerationSettings(page) {
    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'sd_container');
}

async function setSteps(page, steps) {
    const input = page.locator('#sd_steps_value');
    await input.fill(String(steps));
    await input.press('Enter');
    await input.blur();
    await expect(input).toHaveValue(String(steps));
    await page.waitForFunction((expected) => {
        const sd = window.Luker?.getContext?.()?.extensionSettings?.sd;
        const bucket = sd?.generationPresets;
        const current = bucket?.presets?.find(preset => preset.id === bucket.currentId);
        return sd?.steps === expected && current?.config?.steps === expected;
    }, steps);
}

async function openPresetDialog(page) {
    await page.locator('#sd_generation_preset_new').click();
    const input = page.locator('dialog.popup[open] .popup-input');
    await expect(input).toBeVisible();
    return input;
}

test.describe('Image generation presets and sizing UX', () => {
    test('switches presets from the settings panel and /imagine-preset and persists across restart', async ({ page, resources }) => {
        const sdMock = await startSdWebUiMock();
        const mock = await startMockLLM({ scriptedReplies: ['*Ash trims the lantern wick and waits for the tide.*'] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'image-illustration', scenarioId: '01-presets' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.locator('#sys-settings-button > .drawer-toggle').click();
            await page.locator('#api_button_openai').click();
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await closeAnyOpenTopSettingsDrawer(page);

            await openGenerationSettings(page);

            await page.locator('#sd_source').selectOption('auto');
            await page.locator('#sd_auto_url').fill(sdMock.baseURL);
            await page.locator('#sd_auto_validate').click();
            await expect(page.locator('#sd_model option').first()).toBeAttached({ timeout: 15_000 });

            const readPresetConfig = () => page.evaluate(() => {
                const bucket = window.Luker.getContext().extensionSettings.sd.generationPresets;
                return bucket.presets.find(preset => preset.id === bucket.currentId).config;
            });
            const configAfterReload = await readPresetConfig();
            expect(configAfterReload.model).toBe('');
            expect(configAfterReload.sampler).toBe('DDIM');
            expect(configAfterReload.scheduler).toBe('normal');
            expect(configAfterReload.vae).toBe('');

            await page.locator('#sd_model').selectOption({ index: 0 });
            await expect(page.locator('#sd_model')).toHaveValue('mock-model [abc]');
            expect((await readPresetConfig()).model).toBe('mock-model [abc]');

            const presetSelect = page.locator('#sd_generation_preset');
            await expect(presetSelect).toBeVisible();
            await expect(presetSelect.locator('option')).toHaveCount(1);
            await expect(presetSelect.locator('option:checked')).toHaveText('Default');

            await setSteps(page, 11);

            const nameInput = await openPresetDialog(page);
            await nameInput.fill('Second');
            await page.locator('dialog.popup[open] .popup-button-ok').click();
            await expect(page.locator('dialog.popup[open]')).toHaveCount(0);
            await expect(presetSelect.locator('option')).toHaveCount(2);
            await expect(presetSelect.locator('option:checked')).toHaveText('Second');

            await setSteps(page, 22);

            await presetSelect.selectOption({ label: 'Default' });
            await expect(page.locator('#sd_steps_value')).toHaveValue('11');
            await expect(page.locator('#sd_model')).toHaveValue(/mock-model/);
            await expect(page.locator('#sd_sampler')).toHaveValue('DDIM');

            await presetSelect.selectOption({ label: 'Second' });
            await expect(page.locator('#sd_steps_value')).toHaveValue('22');

            await closeAnyOpenTopSettingsDrawer(page);
            const textarea = page.locator('#send_textarea');
            await textarea.fill('/imagine-preset Default');
            await page.locator('#send_but').click();
            await expect(presetSelect.locator('option:checked')).toHaveText('Default', { timeout: 15_000 });
            await expect(page.locator('#sd_steps_value')).toHaveValue('11');
            const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
            await expect.poll(() => {
                try {
                    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
                    const sd = saved?.extension_settings?.sd;
                    const bucket = sd?.generationPresets;
                    const current = bucket?.presets?.find(preset => preset.id === bucket.currentId);
                    const byName = Object.fromEntries((bucket?.presets || []).map(preset => [preset.name, preset.config?.steps]));
                    return current?.name === 'Default' && sd?.steps === 11 && byName.Default === 11 && byName.Second === 22;
                } catch {
                    return false;
                }
            }, { timeout: 15_000 }).toBe(true);

            await server.restart();
            await awaitMainUI(page, server.baseURL);
            await openGenerationSettings(page);
            const reopenedSelect = page.locator('#sd_generation_preset');
            await expect(reopenedSelect.locator('option:checked')).toHaveText('Default');
            await expect(page.locator('#sd_steps_value')).toHaveValue('11');

            const presets = await page.evaluate(() => window.Luker.getContext().extensionSettings.sd.generationPresets);
            const byName = Object.fromEntries(presets.presets.map(preset => [preset.name, preset.config.steps]));
            expect(byName.Default).toBe(11);
            expect(byName.Second).toBe(22);
        } finally {
            await mock?.stop();
            await sdMock?.stop();
        }
    });

    test('adapts sizing controls across backend families, updates live summaries, and jumps from Workbench Studio pill', async ({ page, resources }) => {
        const mock = await startMockLLM({ scriptedReplies: ['ok'] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'image-illustration', scenarioId: '05-sizing-and-ux' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);
            await openGenerationSettings(page);

            await expect(page.locator('#sd_sdcpp_url')).toHaveCount(1);
            const legacyDrawer = page.locator('#sd_legacy_triggers_drawer');
            await expect(legacyDrawer).toBeVisible();
            await expect(legacyDrawer).not.toHaveAttribute('open', '');
            await expect(page.locator('#sd_refine_mode')).toBeHidden();

            await legacyDrawer.locator('summary').click();
            await expect(page.locator('#sd_refine_mode')).toBeVisible();
            await expect(page.locator('.luker-bsum[data-bsum-id="sd-mode-summary"]').first()).toBeVisible();
            await legacyDrawer.locator('summary').click();
            await expect(page.locator('#sd_refine_mode')).toBeHidden();

            const sizingSummary = page.locator('.luker-bsum[data-bsum-id="sd-sizing-summary"]').first();
            const prefixTip = page.locator('.luker-bsum[data-bsum-id="sd-prefix-tip"]').first();

            await page.locator('#sd_source').selectOption('comfy');
            await expect(page.locator('#sd_size_preset')).toBeVisible();
            await expect(page.locator('#sd_default_aspect_ratio')).toBeVisible();
            await expect(page.locator('#sd_resolution_tier')).toBeHidden();
            await expect(page.locator('#sd_steps_block')).toBeVisible();
            await expect(page.locator('#sd_scale_block')).toBeVisible();
            await expect(page.locator('#sd_seed_block')).toBeVisible();
            await expect(page.locator('#sd_negative_prompt_block')).toBeVisible();

            await page.locator('#sd_size_preset').selectOption('1mp');
            await page.locator('#sd_default_aspect_ratio').selectOption('2:3');
            await expect(page.locator('#sd_custom_dimensions_block')).toBeHidden();
            await expect(sizingSummary).toBeVisible();
            await expect(sizingSummary).toContainText('1 MP');
            await expect(sizingSummary).toContainText('2:3');
            await expect(sizingSummary).toContainText('832×1216');
            await expect(sizingSummary).toContainText('1024×1024');
            await expect(sizingSummary).toContainText('1344×768');

            const syncedDims = await page.evaluate(() => ({
                width: window.Luker.getContext().extensionSettings.sd.width,
                height: window.Luker.getContext().extensionSettings.sd.height,
                size_preset: window.Luker.getContext().extensionSettings.sd.size_preset,
                default_aspect_ratio: window.Luker.getContext().extensionSettings.sd.default_aspect_ratio,
            }));
            expect(syncedDims).toEqual({
                width: 832,
                height: 1216,
                size_preset: '1mp',
                default_aspect_ratio: '2:3',
            });

            await page.locator('#sd_size_preset').selectOption('custom');
            await expect(page.locator('#sd_custom_dimensions_block')).toBeVisible();
            await expect(page.locator('#sd_width_value')).toBeVisible();

            await page.locator('#sd_source').selectOption('novel');
            await page.locator('#sd_size_preset').selectOption('2mp');
            await page.locator('#sd_novel_anlas_guard').check();
            await expect(sizingSummary).toHaveClass(/\bis-warn\b/);
            await expect(sizingSummary).toContainText(/Anlas Guard|1 MP/i);

            await page.locator('#sd_source').selectOption('google');
            await expect(page.locator('#sd_model option').first()).toBeAttached({ timeout: 15_000 });
            const gemini3Model = await page.evaluate(() => {
                const opts = Array.from(document.querySelectorAll('#sd_model option')).map(o => o.value);
                return opts.find(v => /gemini-3/i.test(v)) || '';
            });
            expect(gemini3Model).not.toBe('');
            await page.locator('#sd_model').selectOption(gemini3Model);
            await expect(page.locator('#sd_resolution_tier')).toBeVisible();
            await expect(page.locator('#sd_default_aspect_ratio')).toBeVisible();
            await expect(page.locator('#sd_size_preset')).toBeHidden();
            await expect(page.locator('#sd_steps_block')).toBeHidden();
            await expect(page.locator('#sd_scale_block')).toBeHidden();
            await expect(page.locator('#sd_negative_prompt_block')).toBeVisible();
            await expect(page.locator('#sd_seed_block')).toBeVisible();

            await page.locator('#sd_resolution_tier').selectOption('2K');
            await page.locator('#sd_default_aspect_ratio').selectOption('16:9');
            await expect(sizingSummary).toContainText('2K');
            await expect(sizingSummary).toContainText('16:9');

            await page.locator('#sd_source').selectOption('minimax');
            await expect(page.locator('#sd_default_aspect_ratio')).toBeVisible();
            await expect(page.locator('#sd_size_preset')).toBeHidden();
            await expect(page.locator('#sd_resolution_tier')).toBeHidden();
            await expect(page.locator('#sd_negative_prompt_block')).toBeHidden();

            await page.locator('#sd_source').selectOption('huggingface');
            await expect(page.locator('#sd_model_block')).toBeHidden();
            await expect(page.locator('#sd_huggingface_model_id')).toBeVisible();
            await expect(sizingSummary).toHaveClass(/\bis-dormant\b/);

            await page.locator('#sd_source').selectOption('openai');
            await expect(page.locator('#sd_negative_prompt_block')).toBeHidden();
            await page.locator('#sd_prompt_prefix').fill('cinematic lighting, soft shadows');
            await expect(prefixTip).toBeVisible();
            await expect(prefixTip).toHaveClass(/\bis-warn\b/);

            await page.locator('#sd_prompt_prefix').fill('');
            await expect(prefixTip).toBeHidden();

            await page.locator('#sd_prompt_prefix').fill('masterpiece, best quality');
            await page.locator('#sd_source').selectOption('comfy');
            await expect(prefixTip).toBeVisible();
            await expect(prefixTip).toHaveClass(/\bis-active\b/);

            await page.locator('#sd_size_preset').selectOption('1mp');
            await page.locator('#sd_default_aspect_ratio').selectOption('2:3');
            await page.locator('#sd_open_workbench_studio').click();

            const pill = page.locator('[data-sd-role="settings-shortcut"]');
            await expect(pill).toBeVisible({ timeout: 15_000 });
            await expect(pill).toContainText('ComfyUI');
            await expect(pill).toContainText('1 MP');

            await pill.click();
            await expect(page.locator('#sd_sizing_section')).toBeVisible({ timeout: 10_000 });
            await expect(page.locator('#sd_size_preset')).toBeVisible();
        } finally {
            await mock?.stop();
        }
    });
});
