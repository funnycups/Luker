// Consolidated E2E suite for actionable luker-select dropdowns and multi-select
// bulk delete/export/undo flows across world books, chat-completion presets,
// connection profiles, and themes.

import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    BRYN_ENTRIES,
    markOnboarded,
    writePreset,
    writeWorldBook,
} from '../_lib/fixtures.js';
import {
    acceptTopmostPopup,
    awaitMainUI,
    cancelTopmostPopup,
    lukerSelectTrigger,
    openLukerSelect,
    openUserSettingsDisclosure,
    selectLukerOption,
    selectThemeOption,
} from '../_lib/page.js';
import { readCodeEditorText, replaceCodeEditorText } from '../_lib/code-editor.js';
import { openWorldInfoDrawer } from '../_lib/ui-worldinfo.js';
import { ensureOaiDrawerOpen, normalizeIterStudioSettings } from '../preset/_helpers.js';

const UNDO_BUTTON = '.prompt-manager-toggle-undo-button';

test.describe.serial('worldbook bulk delete (#116)', () => {
    const BOOKS = ['reef-conditions', 'reef-drifters', 'tide-tables'];
    let scope;
    let server;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'bulkdelete/worldbook' });
        server = await startServer({ scope, batchKey: 'bulkdelete', scenarioId: 'worldbook' });
        markOnboarded({ dataRoot: server.dataRoot });
        for (const name of BOOKS) {
            writeWorldBook({ dataRoot: server.dataRoot, name, entries: BRYN_ENTRIES });
        }
    });

    test.afterAll(async () => {
        await scope?.dispose();
    });

    test.beforeEach(async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
    });

    async function openEditorDropdown(page) {
        await openWorldInfoDrawer(page);
        await page.waitForFunction(() => {
            const select = document.querySelector('#world_editor_select');
            return !!select && Array.from(select.options).some((option) => option.value !== '');
        }, undefined, { timeout: 15_000 });
        const panel = await openLukerSelect(page, page.locator('#world_editor_select'));
        await panel.locator('.luker-select-option').first().waitFor({ state: 'visible', timeout: 5_000 });
        return panel;
    }

    function row(panel, label) {
        return panel.locator('.luker-select-option', { hasText: label }).first();
    }

    async function toggleRow(panel, label) {
        await row(panel, label).locator('.luker-select-option__checkbox').click();
    }

    async function editorOptionLabels(page) {
        return page.evaluate(() => Array.from(document.querySelector('#world_editor_select').options)
            .filter((option) => option.value !== '')
            .map((option) => option.textContent.trim())
            .sort());
    }

    async function expectEditorLabels(page, { contains = [], excludes = [] } = {}) {
        await expect.poll(async () => {
            const labels = await editorOptionLabels(page);
            return {
                missing: contains.filter((label) => !labels.includes(label)),
                stillPresent: excludes.filter((label) => labels.includes(label)),
            };
        }, { timeout: 10_000 }).toEqual({ missing: [], stillPresent: [] });
    }

    test('ticking two rows shows the toolbar and hides the per-row delete buttons', async ({ page }) => {
        const panel = await openEditorDropdown(page);
        await toggleRow(panel, 'reef-conditions');
        await toggleRow(panel, 'reef-drifters');

        const toolbar = panel.locator('.luker-select-bulk-toolbar');
        await expect(toolbar).toBeVisible();
        await expect(toolbar.locator('.luker-select-bulk-toolbar__count')).toContainText('2');
        await expect(panel.locator('.luker-select-option__delete').first()).toBeHidden();
    });

    test('a ticked row renders as checked', async ({ page }) => {
        const panel = await openEditorDropdown(page);
        const checked = panel.locator('.luker-select-option__checkbox:checked');

        await expect(checked).toHaveCount(0);
        await toggleRow(panel, 'reef-conditions');
        await expect(checked).toHaveCount(1);
        await toggleRow(panel, 'reef-drifters');
        await expect(checked).toHaveCount(2);
        await toggleRow(panel, 'reef-conditions');
        await expect(checked).toHaveCount(1);
    });

    test('clicking between two checkboxes ticks the row instead of switching books', async ({ page }) => {
        const panel = await openEditorDropdown(page);
        const selectedBefore = await page.evaluate(() => document.querySelector('#world_editor_select').value);

        await toggleRow(panel, 'reef-conditions');

        const target = row(panel, 'reef-drifters');
        await target.click({ position: { x: 3, y: 3 } });

        await expect(target.locator('.luker-select-option__checkbox')).toBeChecked();
        await expect(panel.locator('.luker-select-bulk-toolbar__count')).toContainText('2');
        await expect(target).toBeVisible();
        expect(await page.evaluate(() => document.querySelector('#world_editor_select').value)).toBe(selectedBefore);
    });

    test('unticking back to zero restores the normal rows', async ({ page }) => {
        const panel = await openEditorDropdown(page);
        await toggleRow(panel, 'reef-conditions');
        await toggleRow(panel, 'reef-drifters');
        await expect(panel.locator('.luker-select-bulk-toolbar')).toBeVisible();

        await toggleRow(panel, 'reef-conditions');
        await toggleRow(panel, 'reef-drifters');

        await expect(panel.locator('.luker-select-bulk-toolbar')).toHaveCount(0);
        await expect(panel.locator('.luker-select-option__delete').first()).toBeVisible();
    });

    test('bulk delete removes every ticked book and undo brings them all back', async ({ page }) => {
        const panel = await openEditorDropdown(page);
        await toggleRow(panel, 'reef-conditions');
        await toggleRow(panel, 'reef-drifters');

        await panel.locator('.luker-select-bulk-toolbar__delete').click();

        const popup = page.locator('.popup .popup-content').last();
        await expect(popup).toContainText('reef-conditions');
        await expect(popup).toContainText('reef-drifters');
        await acceptTopmostPopup(page);

        await expectEditorLabels(page, {
            contains: ['tide-tables'],
            excludes: ['reef-conditions', 'reef-drifters'],
        });

        await page.locator(UNDO_BUTTON).last().click();
        await expectEditorLabels(page, { contains: BOOKS });
    });

    test('bulk export downloads a zip with one JSON file per ticked book', async ({ page }, testInfo) => {
        const panel = await openEditorDropdown(page);
        await toggleRow(panel, 'reef-conditions');
        await toggleRow(panel, 'reef-drifters');

        const downloadPromise = page.waitForEvent('download');
        await panel.locator('.luker-select-bulk-toolbar__export').click();
        const download = await downloadPromise;

        expect(download.suggestedFilename()).toBe('worldbooks.zip');

        const downloadPath = testInfo.outputPath('worldbooks.zip');
        await download.saveAs(downloadPath);

        const zip = new AdmZip(downloadPath);
        const entries = zip.getEntries().map((entry) => entry.entryName).sort();
        expect(entries).toEqual(['reef-conditions.json', 'reef-drifters.json']);

        const exported = JSON.parse(zip.readAsText('reef-conditions.json'));
        expect(exported.entries).toBeTruthy();
        expect(Object.keys(exported.entries).length).toBeGreaterThan(0);
    });

    test('select-all covers the search result set only', async ({ page }) => {
        const panel = await openEditorDropdown(page);
        await panel.locator('.luker-select-search__input').fill('reef');
        await expect(row(panel, 'reef-drifters')).toBeVisible();

        await toggleRow(panel, 'reef-conditions');
        await panel.locator('.luker-select-bulk-toolbar__select-all').click();
        await expect(panel.locator('.luker-select-bulk-toolbar__count')).toContainText('2');

        await panel.locator('.luker-select-bulk-toolbar__delete').click();
        const popup = page.locator('.popup .popup-content').last();
        await expect(popup).toContainText('reef-conditions');
        await expect(popup).toContainText('reef-drifters');
        await expect(popup).not.toContainText('tide-tables');
        await cancelTopmostPopup(page);
    });

    test('every row that offers a per-row delete also offers a bulk checkbox', async ({ page }) => {
        const panel = await openEditorDropdown(page);

        const rowsWithDelete = await panel.locator('.luker-select-option')
            .filter({ has: page.locator('.luker-select-option__delete') }).count();
        const rowsWithCheckbox = await panel.locator('.luker-select-option')
            .filter({ has: page.locator('.luker-select-option__checkbox') }).count();

        expect(rowsWithDelete).toBeGreaterThan(0);
        expect(rowsWithCheckbox).toBe(rowsWithDelete);
    });

    test('closing the dropdown clears the selection and deleting the open book clears the editor', async ({ page }) => {
        const panel = await openEditorDropdown(page);
        await toggleRow(panel, 'reef-conditions');
        await expect(panel.locator('.luker-select-bulk-toolbar')).toBeVisible();

        await page.keyboard.press('Escape');
        const reopened = await openEditorDropdown(page);
        await expect(reopened.locator('.luker-select-bulk-toolbar')).toHaveCount(0);

        await page.keyboard.press('Escape');
        await selectLukerOption(page, page.locator('#world_editor_select'), { label: 'reef-conditions' });
        await page.locator('#world_popup_entries_list .world_entry').first()
            .waitFor({ state: 'visible', timeout: 10_000 });

        const deletePanel = await openEditorDropdown(page);
        await toggleRow(deletePanel, 'reef-conditions');
        await deletePanel.locator('.luker-select-bulk-toolbar__delete').click();
        await acceptTopmostPopup(page);

        await expect(page.locator('#world_popup_entries_list .world_entry')).toHaveCount(0, { timeout: 10_000 });
        await expectEditorLabels(page, {
            contains: ['tide-tables'],
            excludes: ['reef-conditions'],
        });

        await page.locator(UNDO_BUTTON).last().click();
        await expectEditorLabels(page, { contains: BOOKS });
    });

    test('a book whose contents cannot be read is not deleted', async ({ page }) => {
        const brokenName = 'broken-charts';
        writeWorldBook({ dataRoot: server.dataRoot, name: brokenName, entries: BRYN_ENTRIES });
        fs.writeFileSync(
            path.resolve(server.dataRoot, 'default-user/worlds', `${brokenName}.json`),
            '{ this file is not valid json',
        );

        await awaitMainUI(page, server.baseURL);
        const panel = await openEditorDropdown(page);

        const labels = await editorOptionLabels(page);
        expect(labels).toContain(brokenName);

        await toggleRow(panel, brokenName);
        await toggleRow(panel, 'tide-tables');

        await panel.locator('.luker-select-bulk-toolbar__delete').click();
        await acceptTopmostPopup(page);

        // Unreadable books prompt for explicit permanent deletion because they
        // cannot be moved to trash; declining keeps the unreadable file on disk
        // while the readable book in the same batch is deleted.
        const permanentConfirm = page.locator('dialog.popup[open] .popup-content', {
            hasText: /Permanently delete unreadable files/i,
        }).last();
        await expect(permanentConfirm).toContainText(brokenName);
        await cancelTopmostPopup(page);

        await expectEditorLabels(page, { excludes: ['tide-tables'], contains: [brokenName] });
    });
});

test.describe.serial('preset bulk delete (#117)', () => {
    const PRESETS = ['reef-notes', 'reef-draft', 'tide-tables'];
    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'bulkdelete/preset' });
        mock = await startMockLLM({ scriptedReplies: ['*Seraphina folds the chart away.* The lantern still holds.'] });
        server = await startServer({
            scope,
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
        await scope?.dispose();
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

        await page.locator(UNDO_BUTTON).click();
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

        await page.locator(UNDO_BUTTON).click();
        await page.waitForFunction((names) => {
            const select = document.querySelector('#settings_preset_openai');
            if (!select) return false;
            const texts = Array.from(select.options).map((option) => option.textContent.trim());
            return names.every((name) => texts.includes(name));
        }, ['reef-notes', 'reef-draft'], { timeout: 15_000 });

        expect(await page.evaluate(() => window.Luker.getContext().chatCompletionSettings.preset_settings_openai)).toBe(activeBefore);
    });

    test('clicking between two checkboxes ticks the row instead of switching presets', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const panel = await openPresetDropdown(page);

        const activeBefore = await page.evaluate(() => window.Luker.getContext().chatCompletionSettings.preset_settings_openai);

        await toggleRow(panel, 'reef-notes');

        const targetRow = presetRow(panel, 'reef-draft');
        await targetRow.click({ position: { x: 3, y: 3 } });

        await expect(targetRow.locator('.luker-select-option__checkbox')).toBeChecked();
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

        await reopened.locator('.luker-select-bulk-toolbar__clear').click();
        const groupHeader = reopened.locator('.luker-select-group', { hasText: 'reef charts' }).first();
        await groupHeader.hover();
        await groupHeader.locator('.luker-select-group__action[data-action="delete"]').click();
        const deleteGroupDialog = page.locator('dialog.popup[open]').last();
        await deleteGroupDialog.locator('.popup-button-ok').click();
        await deleteGroupDialog.waitFor({ state: 'detached', timeout: 5_000 });
        await expect(reopened.locator('.luker-select-group', { hasText: 'reef charts' })).toHaveCount(0);
        await expect(presetRow(reopened, 'reef-notes')).toBeVisible();
        await page.evaluate(async () => {
            await window.Luker.getContext().saveSettings();
        });
        await expect.poll(() => {
            const raw = JSON.parse(fs.readFileSync(path.join(server.dataRoot, 'default-user', 'settings.json'), 'utf8'));
            return JSON.stringify(raw?.power_user?.preset_groups?.openai ?? []).includes('reef charts');
        }, { timeout: 10_000 }).toBe(false);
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

        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            const select = document.querySelector('#settings_preset_openai');
            const active = ctx.chatCompletionSettings.preset_settings_openai;
            const selectedText = select.selectedOptions[0]?.textContent.trim();
            return Boolean(active) && active !== 'tide-tables' && selectedText === active;
        }, undefined, { timeout: 20_000 });
    });
});

test.describe.serial('connection profile bulk delete (#118)', () => {
    const PROFILE_NAMES = ['reef-watch', 'tide-relay', 'salt-mark'];
    const PROFILE_MODELS = { 'reef-watch': 'mock-reef', 'tide-relay': 'mock-tide', 'salt-mark': 'mock-salt' };
    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'bulkdelete/profiles' });
        mock = await startMockLLM({ scriptedReplies: ['*Ash nods, the lantern steady between you.* The relay holds.'] });
        server = await startServer({ scope, batchKey: 'bulkdelete', scenarioId: 'profiles' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, model: PROFILE_MODELS[PROFILE_NAMES.at(-1)] });
        for (const name of PROFILE_NAMES) {
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name, model: PROFILE_MODELS[name] });
        }
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    function profileRow(panel, label) {
        return panel.locator('.luker-select-option').filter({ hasText: label }).first();
    }

    async function openApiConnectionsDrawer(page) {
        const block = page.locator('#rm_api_block');
        const isOpen = await block.evaluate((el) => !el.classList.contains('closedDrawer')).catch(() => false);
        if (!isOpen) {
            await page.locator('#sys-settings-button .drawer-toggle').first().click();
        }
        await block.waitFor({ state: 'visible', timeout: 10_000 });
    }

    async function openProfileDropdown(page) {
        await openApiConnectionsDrawer(page);
        await page.waitForFunction(() => {
            const select = document.querySelector('#connection_profiles');
            return !!select && Array.from(select.options).some((option) => option.value !== '');
        }, undefined, { timeout: 15_000 });
        const panel = await openLukerSelect(page, page.locator('#connection_profiles'));
        await panel.locator('.luker-select-option').first().waitFor({ state: 'visible', timeout: 5_000 });
        return panel;
    }

    async function toggleRow(panel, label) {
        await profileRow(panel, label).locator('.luker-select-option__checkbox').click();
    }

    async function selectProfileRow(page, panel, label) {
        await profileRow(panel, label).locator('.luker-select-option__label').click();
        await page.waitForFunction((name) => {
            const manager = window.Luker.getContext().extensionSettings.connectionManager;
            const selected = manager.profiles.find((profile) => profile.id === manager.selectedProfile);
            return selected?.name === name;
        }, label, { timeout: 15_000 });
    }

    async function expectProfileLabels(page, { contains = [], excludes = [] }) {
        await page.waitForFunction(({ contains, excludes }) => {
            const labels = Array.from(document.querySelector('#connection_profiles').options)
                .map((option) => (option.textContent || '').trim());
            return contains.every((name) => labels.includes(name)) && excludes.every((name) => !labels.includes(name));
        }, { contains, excludes }, { timeout: 15_000 });
    }

    async function recordLoadedEvents(page) {
        await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            window.__bulkLoadedEvents = [];
            ctx.eventSource.on(ctx.eventTypes.CONNECTION_PROFILE_LOADED, (name) => {
                window.__bulkLoadedEvents.push(String(name));
            });
        });
    }

    async function confirmBulkDelete(page, panel, expectedNames) {
        const toolbar = panel.locator('.luker-select-bulk-toolbar');
        await expect(toolbar).toBeVisible({ timeout: 5_000 });
        await toolbar.locator('.luker-select-bulk-toolbar__delete').click();

        const popup = page.locator('.popup:visible').last();
        for (const name of expectedNames) {
            await expect(popup).toContainText(name);
        }
        await popup.locator('.popup-button-ok').click();
    }

    test('bulk delete removes the ticked profiles and undo brings them back', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const panel = await openProfileDropdown(page);

        await toggleRow(panel, 'reef-watch');
        await toggleRow(panel, 'tide-relay');

        const toolbar = panel.locator('.luker-select-bulk-toolbar');
        await expect(toolbar).toBeVisible();
        await expect(toolbar.locator('.luker-select-bulk-toolbar__count')).toContainText('2');
        await expect(panel.locator('.luker-select-option__delete').first()).toBeHidden();

        await confirmBulkDelete(page, panel, ['reef-watch', 'tide-relay']);
        await expectProfileLabels(page, { contains: ['salt-mark'], excludes: ['reef-watch', 'tide-relay'] });

        await page.locator(UNDO_BUTTON).click();
        await expectProfileLabels(page, { contains: ['reef-watch', 'tide-relay'] });
    });

    test('select-all covers exactly the rows that offer a per-row delete', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const panel = await openProfileDropdown(page);

        const deleteButtons = await panel.locator('.luker-select-option__delete').count();
        const checkboxes = await panel.locator('.luker-select-option__checkbox').count();
        expect(deleteButtons).toBeGreaterThan(0);
        expect(checkboxes).toBe(deleteButtons);

        await toggleRow(panel, 'salt-mark');

        const toolbar = panel.locator('.luker-select-bulk-toolbar');
        await expect(toolbar).toBeVisible();
        await toolbar.locator('.luker-select-bulk-toolbar__select-all').click();
        await expect(toolbar.locator('.luker-select-bulk-toolbar__count')).toContainText(`: ${checkboxes}`);
    });

    test('clicking between two checkboxes ticks the row instead of switching profiles', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const panel = await openProfileDropdown(page);

        const selectedBefore = await page.evaluate(() => window.Luker.getContext().extensionSettings.connectionManager.selectedProfile);

        await toggleRow(panel, 'reef-watch');

        const target = profileRow(panel, 'tide-relay');
        await target.click({ position: { x: 3, y: 3 } });

        await expect(target.locator('.luker-select-option__checkbox')).toBeChecked();
        await expect(panel.locator('.luker-select-bulk-toolbar__count')).toContainText('2');
        await expect(target).toBeVisible();
        expect(await page.evaluate(() => window.Luker.getContext().extensionSettings.connectionManager.selectedProfile)).toBe(selectedBefore);
    });

    test('deleting the active profile falls back to <None> and undo applies it again', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await recordLoadedEvents(page);

        const panel = await openProfileDropdown(page);
        await selectProfileRow(page, panel, 'tide-relay');

        const { activeId, activeModel, activeModelField } = await page.evaluate(() => {
            const manager = window.Luker.getContext().extensionSettings.connectionManager;
            const profile = manager.profiles.find((item) => item.id === manager.selectedProfile);
            const field = profile?.api === 'custom' ? 'custom_model' : 'openai_model';
            return { activeId: manager.selectedProfile, activeModel: profile?.model || '', activeModelField: field };
        });
        expect(activeId).toBeTruthy();
        expect(activeModel).toBeTruthy();
        await page.waitForFunction(
            ({ field, model }) => window.Luker.getContext().chatCompletionSettings[field] === model,
            { field: activeModelField, model: activeModel },
            { timeout: 15_000 },
        );

        const deletePanel = await openProfileDropdown(page);
        await toggleRow(deletePanel, 'tide-relay');
        await confirmBulkDelete(page, deletePanel, ['tide-relay', 'tide']);

        await page.waitForFunction(() => window.Luker.getContext().extensionSettings.connectionManager.selectedProfile === null, undefined, { timeout: 10_000 });
        await expect(page.locator('#connection_profiles')).toHaveValue('', { timeout: 10_000 });

        await page.evaluate(() => { window.__bulkLoadedEvents = []; });
        await page.locator(UNDO_BUTTON).click();

        await page.waitForFunction((id) => window.Luker.getContext().extensionSettings.connectionManager.selectedProfile === id, activeId, { timeout: 10_000 });
        await expectProfileLabels(page, { contains: ['tide-relay'] });
        await expect.poll(() => page.evaluate(() => window.__bulkLoadedEvents), { timeout: 15_000 }).toContain('tide-relay');

        await page.waitForFunction(
            ({ field, model }) => window.Luker.getContext().chatCompletionSettings[field] === model,
            { field: activeModelField, model: activeModel },
            { timeout: 15_000 },
        );
    });

    test('committing the delete tells consumers the active profile is gone', async ({ page }) => {
        test.setTimeout(60_000);

        await awaitMainUI(page, server.baseURL);
        await recordLoadedEvents(page);

        const panel = await openProfileDropdown(page);
        await selectProfileRow(page, panel, 'salt-mark');

        const deletePanel = await openProfileDropdown(page);
        await toggleRow(deletePanel, 'salt-mark');
        await confirmBulkDelete(page, deletePanel, ['salt-mark']);

        expect(await page.evaluate(() => window.__bulkLoadedEvents)).not.toContain('<None>');

        await page.waitForFunction(() => window.__bulkLoadedEvents.includes('<None>'), undefined, { timeout: 20_000 });
    });

    test('undo applies the restored profile instead of leaving the newly picked one applied', async ({ page }) => {
        test.setTimeout(90_000);

        await awaitMainUI(page, server.baseURL);
        await recordLoadedEvents(page);

        const panel = await openProfileDropdown(page);
        await selectProfileRow(page, panel, 'reef-watch');
        const { activeId, activeModel, activeModelField } = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const manager = ctx.extensionSettings.connectionManager;
            const profile = manager.profiles.find((item) => item.id === manager.selectedProfile);
            const field = profile?.api === 'custom' ? 'custom_model' : 'openai_model';
            return { activeId: manager.selectedProfile, activeModel: profile?.model || '', activeModelField: field };
        });
        expect(activeModel).toBe('mock-reef');
        await page.waitForFunction(({ field, model }) => window.Luker.getContext().chatCompletionSettings[field] === model, { field: activeModelField, model: activeModel }, { timeout: 20_000 });

        const deletePanel = await openProfileDropdown(page);
        await toggleRow(deletePanel, 'reef-watch');
        await confirmBulkDelete(page, deletePanel, ['reef-watch']);
        await page.waitForFunction(() => window.Luker.getContext().extensionSettings.connectionManager.selectedProfile === null, undefined, { timeout: 15_000 });

        const switchPanel = await openProfileDropdown(page);
        await selectProfileRow(page, switchPanel, 'tide-relay');
        await page.waitForFunction(() => window.Luker.getContext().chatCompletionSettings.custom_model === 'mock-tide', undefined, { timeout: 20_000 });

        await page.evaluate(() => { window.__bulkLoadedEvents = []; });
        await page.locator(UNDO_BUTTON).click();

        await page.waitForFunction(({ id, field, model }) => {
            const ctx = window.Luker.getContext();
            return ctx.extensionSettings.connectionManager.selectedProfile === id
                && ctx.chatCompletionSettings[field] === model;
        }, { id: activeId, field: activeModelField, model: activeModel }, { timeout: 20_000 });
    });

    test('committing after another profile was picked does not announce <None>', async ({ page }) => {
        test.setTimeout(90_000);

        await awaitMainUI(page, server.baseURL);
        await recordLoadedEvents(page);

        const panel = await openProfileDropdown(page);
        await selectProfileRow(page, panel, 'reef-watch');

        const deletePanel = await openProfileDropdown(page);
        await toggleRow(deletePanel, 'reef-watch');
        await confirmBulkDelete(page, deletePanel, ['reef-watch']);
        await page.waitForFunction(() => window.Luker.getContext().extensionSettings.connectionManager.selectedProfile === null, undefined, { timeout: 15_000 });

        const switchPanel = await openProfileDropdown(page);
        await selectProfileRow(page, switchPanel, 'tide-relay');

        await page.evaluate(() => { window.__bulkLoadedEvents = []; });
        await page.waitForTimeout(6000);

        expect(await page.evaluate(() => window.__bulkLoadedEvents)).not.toContain('<None>');
    });

    test('failed bulk delete save restores the profiles and skips the undo toast', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const panel = await openProfileDropdown(page);
        await toggleRow(panel, 'tide-relay');

        const settingsWrite = /\/api\/settings\/(?:save|patch)$/;
        await page.route(settingsWrite, route => route.fulfill({ status: 500, json: { error: 'Test write failure' } }));
        try {
            await confirmBulkDelete(page, panel, ['tide-relay']);
            await expect(page.getByText('Settings could not be saved', { exact: true })).toBeVisible();
            await expect(page.locator(UNDO_BUTTON)).toHaveCount(0);
            await expectProfileLabels(page, { contains: ['tide-relay'] });
        } finally {
            await page.unroute(settingsWrite);
        }
    });
});

test.describe.serial('theme picker bulk delete and extension API', () => {
    let scope;
    let server;

    function writeUserTheme(dataRoot, name, extra = {}) {
        const dir = path.join(dataRoot, 'default-user', 'themes');
        fs.mkdirSync(dir, { recursive: true });
        const doc = {
            name,
            main_text_color: 'rgba(220, 220, 220, 1)',
            custom_css: `/* ${name} */`,
            ...extra,
        };
        fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(doc, null, 2), 'utf8');
    }

    function userThemeFileExists(dataRoot, name) {
        return fs.existsSync(path.join(dataRoot, 'default-user', 'themes', `${name}.json`));
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'bulkdelete/themes' });
        server = await startServer({
            scope,
            batchKey: 'bulkdelete',
            scenarioId: 'themes',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        writeUserTheme(server.dataRoot, 'Harbor Dusk');
        writeUserTheme(server.dataRoot, 'Paper Fog');
        writeUserTheme(server.dataRoot, 'Amber Glass');
    });

    test.afterAll(async () => {
        await scope?.dispose();
    });

    async function openUserSettingsDrawer(page) {
        const closedIcon = page.locator('#user-settings-button .drawer-icon.closedIcon');
        if (await closedIcon.count()) {
            await page.locator('#user-settings-button .drawer-toggle').click();
        }
        await expect(lukerSelectTrigger(page.locator('#themes'))).toBeVisible({ timeout: 10_000 });
    }

    function themeRow(page, panel, label) {
        const escaped = String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return panel
            .locator('.luker-select-option')
            .filter({ has: page.locator('.luker-select-option__label', { hasText: new RegExp(`^${escaped}$`) }) })
            .first();
    }

    async function openThemeDropdown(page) {
        await openUserSettingsDrawer(page);
        return openLukerSelect(page, page.locator('#themes'));
    }

    async function listThemeOptionValues(page) {
        return page.evaluate(() => Array.from(document.querySelector('#themes').options).map((o) => o.value));
    }

    test('built-in themes have no delete/checkbox controls, while inline delete removes an unused user theme without switching active theme and supports undo', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openUserSettingsDrawer(page);
        await selectThemeOption(page, 'Lens');
        await expect(page.locator('#themes')).toHaveValue('Lens');

        const panel = await openThemeDropdown(page);

        const lensRow = themeRow(page, panel, 'Lens');
        await expect(lensRow).toBeVisible();
        await expect(lensRow.locator('.luker-select-option__checkbox')).toHaveCount(0);
        await expect(lensRow.locator('.luker-select-option__delete')).toHaveCount(0);

        const harborRow = themeRow(page, panel, 'Harbor Dusk');
        await expect(harborRow.locator('.luker-select-option__checkbox')).toHaveCount(1);
        await expect(harborRow.locator('.luker-select-option__delete')).toHaveCount(1);

        await harborRow.hover();
        await harborRow.locator('.luker-select-option__delete').click();

        const confirmPopup = page.locator('.popup:visible').last();
        await expect(confirmPopup).toContainText('Harbor Dusk');
        await confirmPopup.locator('.popup-button-ok').click();

        await expect.poll(() => listThemeOptionValues(page)).not.toContain('Harbor Dusk');
        expect(userThemeFileExists(server.dataRoot, 'Harbor Dusk')).toBe(false);
        expect(await page.evaluate(() => window.Luker.getContext().themes.getActive())).toEqual({
            name: 'Lens',
            source: 'builtin',
            builtin: true,
            key: 'Lens',
            active: true,
        });

        await page.locator(UNDO_BUTTON).click();
        await expect.poll(() => listThemeOptionValues(page)).toContain('Harbor Dusk');
        expect(userThemeFileExists(server.dataRoot, 'Harbor Dusk')).toBe(true);
        expect(await page.evaluate(() => window.Luker.getContext().themes.getActive()?.name)).toBe('Lens');
    });

    test('multi-select bulk export downloads selected user themes as a ZIP and bulk delete + undo keeps active theme intact', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openUserSettingsDrawer(page);
        await selectThemeOption(page, 'Lens');

        const panel = await openThemeDropdown(page);
        await themeRow(page, panel, 'Harbor Dusk').locator('.luker-select-option__checkbox').click();
        await themeRow(page, panel, 'Paper Fog').locator('.luker-select-option__checkbox').click();

        const toolbar = panel.locator('.luker-select-bulk-toolbar');
        await expect(toolbar).toBeVisible();
        await expect(toolbar.locator('.luker-select-bulk-toolbar__count')).toContainText('2');

        const downloadPromise = page.waitForEvent('download');
        await toolbar.locator('.luker-select-bulk-toolbar__export').click();
        const download = await downloadPromise;
        expect(download.suggestedFilename()).toBe('themes.zip');
        const zipPath = await download.path();
        const zip = new AdmZip(zipPath);
        const entryNames = zip.getEntries().map((e) => e.entryName).sort();
        expect(entryNames).toEqual(['Harbor Dusk.json', 'Paper Fog.json']);

        const deletePanel = await openThemeDropdown(page);
        await themeRow(page, deletePanel, 'Harbor Dusk').locator('.luker-select-option__checkbox').click();
        await themeRow(page, deletePanel, 'Paper Fog').locator('.luker-select-option__checkbox').click();
        await deletePanel.locator('.luker-select-bulk-toolbar__delete').click();

        const confirmPopup = page.locator('.popup:visible').last();
        await expect(confirmPopup).toContainText('Harbor Dusk');
        await expect(confirmPopup).toContainText('Paper Fog');
        await confirmPopup.locator('.popup-button-ok').click();

        await expect.poll(async () => {
            const values = await listThemeOptionValues(page);
            return !values.includes('Harbor Dusk') && !values.includes('Paper Fog');
        }).toBe(true);
        expect(userThemeFileExists(server.dataRoot, 'Harbor Dusk')).toBe(false);
        expect(userThemeFileExists(server.dataRoot, 'Paper Fog')).toBe(false);
        expect(await page.evaluate(() => window.Luker.getContext().themes.getActive()?.name)).toBe('Lens');

        await page.locator(UNDO_BUTTON).click();
        await expect.poll(async () => {
            const values = await listThemeOptionValues(page);
            return values.includes('Harbor Dusk') && values.includes('Paper Fog');
        }).toBe(true);
        expect(userThemeFileExists(server.dataRoot, 'Harbor Dusk')).toBe(true);
        expect(userThemeFileExists(server.dataRoot, 'Paper Fog')).toBe(true);
        expect(await page.evaluate(() => window.Luker.getContext().themes.getActive()?.name)).toBe('Lens');
    });

    test('bulk deleting a selection that includes the active user theme falls back cleanly and undo restores the active theme', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openUserSettingsDrawer(page);
        await selectThemeOption(page, 'Amber Glass');
        await expect(page.locator('#themes')).toHaveValue('Amber Glass');

        const panel = await openThemeDropdown(page);
        await themeRow(page, panel, 'Amber Glass').locator('.luker-select-option__checkbox').click();
        await themeRow(page, panel, 'Paper Fog').locator('.luker-select-option__checkbox').click();
        await panel.locator('.luker-select-bulk-toolbar__delete').click();

        await page.locator('.popup:visible .popup-button-ok').last().click();

        await expect.poll(async () => {
            const values = await listThemeOptionValues(page);
            return !values.includes('Amber Glass') && !values.includes('Paper Fog');
        }).toBe(true);
        expect(await page.evaluate(() => window.Luker.getContext().themes.getActive()?.name)).not.toBe('Amber Glass');

        await page.locator(UNDO_BUTTON).click();
        await expect.poll(() => page.evaluate(() => window.Luker.getContext().themes.getActive()?.name)).toBe('Amber Glass');
        await expect(page.locator('#themes')).toHaveValue('Amber Glass');
    });

    test('Luker.getContext().themes API deletes unused user themes without switching, cleans drafts/overrides, rejects built-ins, and migrates colliding built-in overrides', async ({ page }) => {
        writeUserTheme(server.dataRoot, 'Lens', { custom_css: '/* colliding user lens */' });

        await awaitMainUI(page, server.baseURL);
        await openUserSettingsDrawer(page);

        await selectThemeOption(page, 'Harbor Dusk');
        await expect(page.locator('#themes')).toHaveValue('Harbor Dusk');
        await openUserSettingsDisclosure(page, 'us_appearance_custom');
        const customCssEditor = page.locator('#customCSS');
        const originalHarborCss = await readCodeEditorText(customCssEditor);
        await replaceCodeEditorText(page, customCssEditor, `${originalHarborCss}\n/* unsaved draft */`);
        await expect(page.locator('#customCSS_draft_notice')).toBeVisible({ timeout: 5_000 });
        await page.locator('#theme-appearance-drawer .inline-drawer-toggle').click();
        await page.locator('#theme_ui_font_preset').selectOption('sys-serif');

        await selectThemeOption(page, 'Lens (Built-in)');
        await expect(page.locator('#themes')).toHaveValue('builtin:Lens');

        await page.locator('#theme-palette-strip [data-mode="mist"]').click();
        await expect.poll(() => page.evaluate(() => window.Luker.getContext().powerUserSettings.theme_overrides?.['builtin:Lens']?.palette))
            .toBe('mist');

        const snapshotBefore = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return {
                active: ctx.themes.getActive(),
                lensEntries: ctx.themes.list().filter((entry) => entry.name === 'Lens'),
                hasHarbor: ctx.themes.list().some((entry) => entry.name === 'Harbor Dusk' && !entry.builtin),
                harborDraftBefore: localStorage.getItem('luker_theme_css_draft:Harbor Dusk::default-user'),
                harborOverrideBefore: ctx.powerUserSettings.theme_overrides?.['Harbor Dusk'] ?? null,
            };
        });
        expect(snapshotBefore.active).toEqual({
            name: 'Lens',
            source: 'builtin',
            builtin: true,
            key: 'builtin:Lens',
            active: true,
        });
        expect(snapshotBefore.lensEntries).toHaveLength(2);
        expect(snapshotBefore.hasHarbor).toBe(true);
        expect(snapshotBefore.harborDraftBefore).toContain('unsaved draft');
        expect(snapshotBefore.harborOverrideBefore).toEqual({ ui_font: { preset: 'sys-serif' } });

        const deleteUnusedResult = await page.evaluate(async () => {
            const ctx = window.Luker.getContext();
            const res = await ctx.themes.delete('Harbor Dusk');
            return {
                res,
                draftRemaining: localStorage.getItem('luker_theme_css_draft:Harbor Dusk::default-user'),
                overrideRemaining: ctx.powerUserSettings.theme_overrides?.['Harbor Dusk'] ?? null,
                activeStill: ctx.themes.getActive(),
            };
        });
        expect(deleteUnusedResult.res.deleted).toBe(true);
        expect(deleteUnusedResult.res.wasActive).toBe(false);
        expect(deleteUnusedResult.draftRemaining).toBeNull();
        expect(deleteUnusedResult.overrideRemaining).toBeNull();
        expect(deleteUnusedResult.activeStill?.key).toBe('builtin:Lens');
        expect(userThemeFileExists(server.dataRoot, 'Harbor Dusk')).toBe(false);
        await expect.poll(() => listThemeOptionValues(page)).not.toContain('Harbor Dusk');

        const collisionDelete = await page.evaluate(async () => {
            const ctx = window.Luker.getContext();
            const res = await ctx.themes.delete('Lens');
            return {
                res,
                themeSource: ctx.powerUserSettings.theme_source ?? null,
                overrides: ctx.powerUserSettings.theme_overrides,
                selectValue: document.querySelector('#themes').value,
            };
        });
        expect(collisionDelete.res.wasActive).toBe(false);
        expect(collisionDelete.res.activeTheme).toEqual({
            name: 'Lens',
            source: 'builtin',
            builtin: true,
            key: 'Lens',
            active: true,
        });
        expect(collisionDelete.themeSource).toBeNull();
        expect(collisionDelete.overrides.Lens?.palette).toBe('mist');
        expect(collisionDelete.overrides['builtin:Lens']).toBeUndefined();
        expect(collisionDelete.selectValue).toBe('Lens');

        await page.locator('#theme-palette-strip [data-mode="ink"]').click();
        await expect.poll(() => page.evaluate(() => ({
            lensPalette: window.Luker.getContext().powerUserSettings.theme_overrides?.Lens?.palette ?? null,
            staleBuiltinKey: window.Luker.getContext().powerUserSettings.theme_overrides?.['builtin:Lens'] ?? null,
        }))).toEqual({
            lensPalette: 'ink',
            staleBuiltinKey: null,
        });

        const readonlyError = await page.evaluate(async () => {
            try {
                await window.Luker.getContext().themes.delete('Lens');
                return null;
            } catch (err) {
                return { code: err?.code ?? null, status: err?.status ?? null };
            }
        });
        expect(readonlyError).toEqual({ code: 'builtin_theme_readonly', status: 403 });
    });
});
