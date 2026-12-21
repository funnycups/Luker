// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Image Generation sizing & UX redesign E2E:
// verifies orthogonal pixel-budget / resolution-tier / aspect-only / model-controlled
// sizing controls, backend capability gating, live sizing & prefix summaries,
// collapsed legacy triggers drawer, and Workbench Image Studio top-bar jump.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    openExtensionsDrawer,
    openInlineDrawer,
} from '../_lib/page.js';

let server;
let mock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: ['ok'] });
    server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '05-sizing-and-ux' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
});

test.afterAll(async () => {
    await mock?.stop();
});

async function openGenerationSettings(page) {
    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'sd_container');
}

test.describe('image generation sizing and UX redesign', () => {
    test('adapts controls across backend families, updates live summaries, and jumps from Workbench Studio pill', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openGenerationSettings(page);

        // 1. No duplicate sdcpp block; legacy triggers drawer starts collapsed at bottom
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

        // 2. Pixel-budget backend (ComfyUI): 1 MP + 2:3 collapses custom sliders and syncs 832x1216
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

        // Switching to custom expands width/height controls
        await page.locator('#sd_size_preset').selectOption('custom');
        await expect(page.locator('#sd_custom_dimensions_block')).toBeVisible();
        await expect(page.locator('#sd_width_value')).toBeVisible();

        // 3. NovelAI Anlas Guard warning when budget > 1 MP
        await page.locator('#sd_source').selectOption('novel');
        await page.locator('#sd_size_preset').selectOption('2mp');
        await page.locator('#sd_novel_anlas_guard').check();
        await expect(sizingSummary).toHaveClass(/\bis-warn\b/);
        await expect(sizingSummary).toContainText(/Anlas Guard|1 MP/i);

        // 4. Google AI Gemini 3 resolution tier + capability gating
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

        // 5. MiniMax aspect-only & HuggingFace model-controlled
        await page.locator('#sd_source').selectOption('minimax');
        await expect(page.locator('#sd_default_aspect_ratio')).toBeVisible();
        await expect(page.locator('#sd_size_preset')).toBeHidden();
        await expect(page.locator('#sd_resolution_tier')).toBeHidden();
        await expect(page.locator('#sd_negative_prompt_block')).toBeHidden();

        await page.locator('#sd_source').selectOption('huggingface');
        await expect(page.locator('#sd_model_block')).toBeHidden();
        await expect(page.locator('#sd_huggingface_model_id')).toBeVisible();
        await expect(sizingSummary).toHaveClass(/\bis-dormant\b/);

        // 6. Common prompt prefix lightweight tip (natural-language warn vs tag active vs empty hidden)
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

        // 7. Workbench Image Studio top-bar status pill & direct jump back to #sd_sizing_section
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
    });
});
