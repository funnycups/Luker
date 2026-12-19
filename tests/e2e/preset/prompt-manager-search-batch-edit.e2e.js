import { test, expect } from '../../harness/playwright.js';

import { startServer } from '../../harness/server.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import { ensureOaiDrawerOpen } from './_helpers.js';

test.use({ viewport: { width: 1280, height: 1400 } });

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'preset',
        scenarioId: 'pm-search-batch-edit',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: 'http://127.0.0.1:1/v1' });
});

test('batch edit keeps search bar visible, selects only clicked matches, and prunes hidden selections when filter changes', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await ensureOaiDrawerOpen(page);

    await page.waitForFunction(() => {
        const list = document.getElementById('completion_prompt_manager_list');
        return Boolean(list && list.querySelectorAll('li.completion_prompt_manager_prompt_draggable').length >= 10);
    }, null, { timeout: 15_000 });

    const initialOrder = await page.evaluate(() => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        return pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
            identifier: entry.identifier,
            enabled: Boolean(entry.enabled),
        }));
    });

    const searchInput = page.locator('#completion_prompt_manager_search');
    await searchInput.fill('World Info');

    await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
            .map(el => el.getAttribute('data-pm-identifier')),
    ), { timeout: 5_000 }).toEqual(['worldInfoBefore', 'worldInfoAfter']);

    // Enter batch edit mode while search filter is active.
    await page.locator('#completion_prompt_manager_group_btn').click();

    // Search bar stays visible and retains its filter query.
    await expect(searchInput).toBeVisible();
    await expect(searchInput).toHaveValue('World Info');

    const beforeRow = page.locator('#completion_prompt_manager_list li.prompt-manager-group-editing[data-pm-identifier="worldInfoBefore"]');
    const afterRow = page.locator('#completion_prompt_manager_list li.prompt-manager-group-editing[data-pm-identifier="worldInfoAfter"]');
    await expect(beforeRow).toBeVisible();
    await expect(afterRow).toBeVisible();

    // Select the two non-contiguous matching prompts.
    await beforeRow.click();
    await afterRow.click();

    // Only the 2 explicitly clicked items are selected (no silent range-fill of hidden entries).
    await expect(page.locator('.prompt-manager-group-edit-selected-count')).toContainText('2');
    await expect(page.locator('.prompt-manager-group-create-btn')).toHaveCSS('pointer-events', 'none');

    // Batch toggle must only affect the 2 selected items, leaving all hidden entries untouched.
    await page.locator('.prompt-manager-group-toggle-btn').click();

    const expectedAfterFirstToggle = initialOrder.map(entry => (
        entry.identifier === 'worldInfoBefore' || entry.identifier === 'worldInfoAfter'
            ? { ...entry, enabled: false }
            : entry
    ));

    await expect.poll(() => page.evaluate(() => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        return pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
            identifier: entry.identifier,
            enabled: Boolean(entry.enabled),
        }));
    }), { timeout: 5_000 }).toEqual(expectedAfterFirstToggle);

    // Changing the search filter in batch edit mode prunes selections that are no longer visible.
    await searchInput.fill('Prompt');

    await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('#completion_prompt_manager_list li.prompt-manager-group-editing[data-pm-identifier]'))
            .map(el => el.getAttribute('data-pm-identifier')),
    ), { timeout: 5_000 }).toEqual(['main', 'nsfw']);

    await expect(page.locator('.prompt-manager-group-edit-selected-count')).toHaveText('');

    // Selecting and toggling `nsfw` must not re-toggle previously hidden `worldInfoBefore`/`worldInfoAfter`.
    await page.locator('#completion_prompt_manager_list li.prompt-manager-group-editing[data-pm-identifier="nsfw"]').click();
    await expect(page.locator('.prompt-manager-group-edit-selected-count')).toContainText('1');
    await page.locator('.prompt-manager-group-toggle-btn').click();

    const expectedAfterSecondToggle = expectedAfterFirstToggle.map(entry => (
        entry.identifier === 'nsfw'
            ? { ...entry, enabled: false }
            : entry
    ));

    await expect.poll(() => page.evaluate(() => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        return pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
            identifier: entry.identifier,
            enabled: Boolean(entry.enabled),
        }));
    }), { timeout: 5_000 }).toEqual(expectedAfterSecondToggle);
});
