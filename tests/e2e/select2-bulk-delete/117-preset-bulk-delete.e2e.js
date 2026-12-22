// #117 — Multi-select bulk delete on the OpenAI preset picker.
//
// Drives the real rendered luker-select dropdown (the checkbox rows and the
// batch toolbar), not the hidden native <select>.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import AdmZip from 'adm-zip';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded, writePreset } from '../_lib/fixtures.js';
import { awaitMainUI, openLukerSelect, selectLukerOption } from '../_lib/page.js';
import { normalizeIterStudioSettings, ensureOaiDrawerOpen } from '../preset/_helpers.js';

const PRESETS = ['reef-notes', 'reef-draft', 'tide-tables'];

let server, mock;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: ['*Seraphina folds the chart away.* The lantern still holds.'] });
    server = await startServer({ scope,
        batchKey: 'bulkdelete',
        scenarioId: 'preset',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    normalizeIterStudioSettings(server.dataRoot);
    for (const name of PRESETS) {
        writePreset({ dataRoot: server.dataRoot, name });
    }
});

test.afterAll(async () => {

    await mock?.stop();
});

function presetRow(panel, label) {
    return panel.locator('.luker-select-option', { hasText: label }).first();
}

async function openPresetDropdown(page) {
    await ensureOaiDrawerOpen(page);
    await page.waitForFunction((names) => {
        const select = document.querySelector('#settings_preset_openai');
        if (!select) return false;
        const texts = Array.from(select.options).map((option) => option.textContent.trim());
        return names.every((name) => texts.includes(name));
    }, PRESETS, { timeout: 20_000 });
    const panel = await openLukerSelect(page, page.locator('#settings_preset_openai'));
    await panel.locator('.luker-select-option').first().waitFor({ state: 'visible', timeout: 5_000 });
    return panel;
}

async function toggleRow(panel, label) {
    await presetRow(panel, label).locator('.luker-select-option__checkbox').click();
}

async function presetOptionLabels(page) {
    return page.evaluate(() => Array.from(document.querySelector('#settings_preset_openai').options)
        .map((option) => option.textContent.trim()));
}

test('bulk delete removes the ticked presets and undo brings them back', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const panel = await openPresetDropdown(page);

    await toggleRow(panel, 'reef-notes');
    await toggleRow(panel, 'reef-draft');

    const toolbar = panel.locator('.luker-select-bulk-toolbar');
    await expect(toolbar).toBeVisible();
    await expect(toolbar.locator('.luker-select-bulk-toolbar__count')).toContainText('2');

    await toolbar.locator('.luker-select-bulk-toolbar__delete').click();

    const popup = page.locator('.popup:visible').last();
    await expect(popup).toContainText('reef-notes');
    await expect(popup).toContainText('reef-draft');
    await popup.locator('.popup-button-ok').click();

    await page.waitForFunction((names) => {
        const select = document.querySelector('#settings_preset_openai');
        if (!select) return false;
        const texts = Array.from(select.options).map((option) => option.textContent.trim());
        return names.every((name) => !texts.includes(name));
    }, ['reef-notes', 'reef-draft'], { timeout: 10_000 });
    expect(await presetOptionLabels(page)).not.toContain('reef-draft');

    await page.locator('.prompt-manager-toggle-undo-button').click();
    await page.waitForFunction((names) => {
        const select = document.querySelector('#settings_preset_openai');
        if (!select) return false;
        const texts = Array.from(select.options).map((option) => option.textContent.trim());
        return names.every((name) => texts.includes(name));
    }, ['reef-notes', 'reef-draft'], { timeout: 10_000 });
});

test('undoing a batch delete keeps the preset that is active now active', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);

    const activeBefore = await page.evaluate(() => window.Luker.getContext().chatCompletionSettings.preset_settings_openai);
    expect(activeBefore).toBeTruthy();

    const panel = await openPresetDropdown(page);
    await toggleRow(panel, 'reef-notes');
    await toggleRow(panel, 'reef-draft');
    await panel.locator('.luker-select-bulk-toolbar__delete').click();
    await page.locator('.popup .popup-button-ok').last().click();

    await page.waitForFunction((names) => {
        const select = document.querySelector('#settings_preset_openai');
        if (!select) return false;
        const texts = Array.from(select.options).map((option) => option.textContent.trim());
        return names.every((name) => !texts.includes(name));
    }, ['reef-notes', 'reef-draft'], { timeout: 15_000 });

    await page.locator('.prompt-manager-toggle-undo-button').click();
    await page.waitForFunction((names) => {
        const select = document.querySelector('#settings_preset_openai');
        if (!select) return false;
        const texts = Array.from(select.options).map((option) => option.textContent.trim());
        return names.every((name) => texts.includes(name));
    }, ['reef-notes', 'reef-draft'], { timeout: 15_000 });

    // Restoring each preset must not make it the active one. Selecting every
    // restored preset would leave the last one restored active, silently
    // overwriting the settings the user is working with.
    expect(await page.evaluate(() => window.Luker.getContext().chatCompletionSettings.preset_settings_openai)).toBe(activeBefore);
});

test('clicking between two checkboxes ticks the row instead of switching presets', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const panel = await openPresetDropdown(page);

    const activeBefore = await page.evaluate(() => window.Luker.getContext().chatCompletionSettings.preset_settings_openai);

    await toggleRow(panel, 'reef-notes');

    // The click lands on the row's padding, a few pixels left of the
    // checkbox's center: the near miss that used to select the option,
    // switch presets and close the dropdown, dropping the batch selection.
    const row = presetRow(panel, 'reef-draft');
    await row.click({ position: { x: 3, y: 3 } });

    await expect(row.locator('.luker-select-option__checkbox')).toBeChecked();
    await expect(panel.locator('.luker-select-bulk-toolbar__count')).toContainText('2');
    await expect(panel).toBeVisible();
    expect(await page.evaluate(() => window.Luker.getContext().chatCompletionSettings.preset_settings_openai)).toBe(activeBefore);
});

test('every row that offers a per-row delete also offers a bulk checkbox', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const panel = await openPresetDropdown(page);

    const deleteButtons = await panel.locator('.luker-select-option__delete').count();
    const checkboxes = await panel.locator('.luker-select-option__checkbox').count();

    expect(deleteButtons).toBeGreaterThan(0);
    expect(checkboxes).toBe(deleteButtons);
});

test('select-all covers rendered selectable rows when a group is collapsed', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const panel = await openPresetDropdown(page);

    // Group reef-notes and reef-draft through the dropdown's own controls.
    await presetRow(panel, 'reef-notes').locator('.luker-select-option__group').click();
    const createMenu = page.locator('.luker-select-ctx-menu').last();
    await createMenu.waitFor({ state: 'visible', timeout: 5_000 });
    await createMenu.locator('.luker-select-ctx-menu__item.is-new').click();
    const createGroupDialog = page.locator('dialog.popup[open]').last();
    await createGroupDialog.locator('.popup-input').fill('reef charts');
    await createGroupDialog.locator('.popup-button-ok').click();
    await createGroupDialog.waitFor({ state: 'detached', timeout: 5_000 });
    await expect(panel.locator('.luker-select-group', { hasText: 'reef charts' })).toBeVisible({ timeout: 10_000 });

    await presetRow(panel, 'reef-draft').locator('.luker-select-option__group').click();
    const moveMenu = page.locator('.luker-select-ctx-menu').last();
    await moveMenu.waitFor({ state: 'visible', timeout: 5_000 });
    await moveMenu.locator('.luker-select-ctx-menu__item', { hasText: 'Move to group: reef charts' }).first().click();
    await expect(panel.locator('.luker-select-group', { hasText: 'reef charts' }).locator('.luker-select-group__count')).toHaveText('(2)');

    // Reopen so the group renders in its collapsed default state.
    await page.keyboard.press('Escape');
    const reopened = await openPresetDropdown(page);

    await expect(reopened.locator('.luker-select-group', { hasText: 'reef charts' })).toHaveAttribute('aria-expanded', 'false');
    await expect(reopened.locator('.luker-select-option', { hasText: 'reef-notes' })).toHaveCount(0);
    await expect(reopened.locator('.luker-select-option', { hasText: 'reef-draft' })).toHaveCount(0);

    await toggleRow(reopened, 'tide-tables');
    const rendered = await reopened.locator('.luker-select-option__checkbox').count();
    expect(rendered).toBeGreaterThan(0);

    await reopened.locator('.luker-select-bulk-toolbar__select-all').click();
    await expect(reopened.locator('.luker-select-bulk-toolbar__count')).toContainText(`: ${rendered}`);

    // Clear batch mode and delete the temporary group so later serial tests start ungrouped.
    await reopened.locator('.luker-select-bulk-toolbar__clear').click();
    const groupHeader = reopened.locator('.luker-select-group', { hasText: 'reef charts' }).first();
    await groupHeader.hover();
    await groupHeader.locator('.luker-select-group__action[data-action="delete"]').click();
    const deleteGroupDialog = page.locator('dialog.popup[open]').last();
    await deleteGroupDialog.locator('.popup-button-ok').click();
    await deleteGroupDialog.waitFor({ state: 'detached', timeout: 5_000 });
    await expect(reopened.locator('.luker-select-group', { hasText: 'reef charts' })).toHaveCount(0);
    await expect(presetRow(reopened, 'reef-notes')).toBeVisible();
});

test('bulk export downloads a zip with one JSON file per ticked preset', async ({ page }, testInfo) => {
    await awaitMainUI(page, server.baseURL);
    const panel = await openPresetDropdown(page);

    await toggleRow(panel, 'reef-notes');
    await toggleRow(panel, 'reef-draft');

    const downloadPromise = page.waitForEvent('download');
    await panel.locator('.luker-select-bulk-toolbar__export').click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toBe('presets.zip');

    const downloadPath = testInfo.outputPath('presets.zip');
    await download.saveAs(downloadPath);

    const zip = new AdmZip(downloadPath);
    const entries = zip.getEntries().map((entry) => entry.entryName).sort();
    expect(entries).toEqual(['reef-draft.json', 'reef-notes.json']);

    const exported = JSON.parse(zip.readAsText('reef-notes.json'));
    expect(exported).toBeTruthy();
    expect(exported.temperature).toBeDefined();
});

test('deleting the active preset leaves the picker and the runtime agreeing', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);

    await ensureOaiDrawerOpen(page);
    await selectLukerOption(page, page.locator('#settings_preset_openai'), { label: 'tide-tables' });
    const discardBtn = page.locator('dialog.popup[open]').getByRole('button', { name: /Discard and switch preset/i });
    await discardBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await discardBtn.click();
    await page.waitForFunction(() => window.Luker.getContext().chatCompletionSettings.preset_settings_openai === 'tide-tables', undefined, { timeout: 15_000 });

    const panel = await openPresetDropdown(page);
    await toggleRow(panel, 'tide-tables');
    await panel.locator('.luker-select-bulk-toolbar__delete').click();
    await page.locator('.popup .popup-button-ok').last().click();

    // The picker and the applied settings must name the same preset. Falling
    // back in the dropdown while the runtime still names the deleted preset
    // leaves every subsequent save writing into a preset that is gone.
    await page.waitForFunction(() => {
        const ctx = window.Luker.getContext();
        const select = document.querySelector('#settings_preset_openai');
        const active = ctx.chatCompletionSettings.preset_settings_openai;
        const selectedText = select.selectedOptions[0]?.textContent.trim();
        return Boolean(active) && active !== 'tide-tables' && selectedText === active;
    }, undefined, { timeout: 20_000 });
});
