// Real-browser end-to-end verification for:
// 1. Actionable Select2 #themes picker: search, built-in read-only isolation,
//    inline single delete of an unused theme without switching active theme,
//    multi-select bulk delete (both inactive-only and including active theme),
//    undo restoration, and bulk ZIP export.
// 2. Extension API `Luker.getContext().themes.{list,getActive,delete}` including
//    inactive deletion, draft/override cleanup, built-in read-only rejection,
//    and same-name user/built-in collision migration.

import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, openUserSettingsDisclosure, selectThemeOption } from '../_lib/page.js';
import { readCodeEditorText, replaceCodeEditorText } from '../_lib/code-editor.js';

const RESULTS_ID = '#select2-themes-results';

let server;

test.describe.configure({ mode: 'serial' });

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

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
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

async function openUserSettingsDrawer(page) {
    const closedIcon = page.locator('#user-settings-button .drawer-icon.closedIcon');
    if (await closedIcon.count()) {
        await page.locator('#user-settings-button .drawer-toggle').click();
    }
    await expect(page.locator('#themes + .select2-container')).toBeVisible({ timeout: 10_000 });
}

function themeDropdown(page) {
    return page.locator('.select2-dropdown').filter({ has: page.locator(RESULTS_ID) });
}

function themeRow(page, label) {
    const escaped = String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return themeDropdown(page)
        .locator('.select2-results__option')
        .filter({ has: page.locator('.luker-action-select2-option__label', { hasText: new RegExp(`^${escaped}$`) }) })
        .first();
}

async function openThemeDropdown(page) {
    await openUserSettingsDrawer(page);
    await page.locator('#themes + .select2-container .select2-selection').click();
    await expect(themeDropdown(page)).toBeVisible({ timeout: 5_000 });
}

async function listThemeOptionValues(page) {
    return page.evaluate(() => Array.from(document.querySelector('#themes').options).map((o) => o.value));
}

test('built-in themes have no delete/checkbox controls, while inline delete removes an unused user theme without switching active theme and supports undo', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await openUserSettingsDrawer(page);
    await selectThemeOption(page, 'Lens');
    await expect(page.locator('#themes')).toHaveValue('Lens');

    await openThemeDropdown(page);

    // Built-in themes must never render row checkboxes or inline delete buttons.
    const lensRow = themeRow(page, 'Lens');
    await expect(lensRow).toBeVisible();
    await expect(lensRow.locator('.luker-action-select2-option__checkbox')).toHaveCount(0);
    await expect(lensRow.locator('.luker-action-select2-option__delete')).toHaveCount(0);

    // User themes expose both checkbox and inline delete button.
    const harborRow = themeRow(page, 'Harbor Dusk');
    await expect(harborRow.locator('.luker-action-select2-option__checkbox')).toHaveCount(1);
    await expect(harborRow.locator('.luker-action-select2-option__delete')).toHaveCount(1);

    // Click inline delete on unused user theme Harbor Dusk.
    await harborRow.hover();
    await harborRow.locator('.luker-action-select2-option__delete').click();

    const confirmPopup = page.locator('.popup:visible').last();
    await expect(confirmPopup).toContainText('Harbor Dusk');
    await confirmPopup.locator('.popup-button-ok').click();

    await expect.poll(() => listThemeOptionValues(page)).not.toContain('Harbor Dusk');
    expect(userThemeFileExists(server.dataRoot, 'Harbor Dusk')).toBe(false);
    // Active theme must stay Lens with zero switching.
    expect(await page.evaluate(() => window.Luker.getContext().themes.getActive())).toEqual({
        name: 'Lens',
        source: 'builtin',
        builtin: true,
        key: 'Lens',
        active: true,
    });

    // Undo restores Harbor Dusk to disk and dropdown without switching away from Lens.
    await page.locator('.prompt-manager-toggle-undo-button').click();
    await expect.poll(() => listThemeOptionValues(page)).toContain('Harbor Dusk');
    expect(userThemeFileExists(server.dataRoot, 'Harbor Dusk')).toBe(true);
    expect(await page.evaluate(() => window.Luker.getContext().themes.getActive()?.name)).toBe('Lens');
});

test('multi-select bulk export downloads selected user themes as a ZIP and bulk delete + undo keeps active theme intact', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await openUserSettingsDrawer(page);
    await selectThemeOption(page, 'Lens');

    await openThemeDropdown(page);
    await themeRow(page, 'Harbor Dusk').locator('.luker-action-select2-option__checkbox').click();
    await themeRow(page, 'Paper Fog').locator('.luker-action-select2-option__checkbox').click();

    const toolbar = page.locator('.luker-bulk-delete-toolbar');
    await expect(toolbar).toBeVisible();
    await expect(toolbar.locator('.luker-bulk-delete-toolbar__count')).toContainText('2');

    // Bulk export ZIP.
    const downloadPromise = page.waitForEvent('download');
    await toolbar.locator('.luker-bulk-delete-toolbar__export').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('themes.zip');
    const zipPath = await download.path();
    const zip = new AdmZip(zipPath);
    const entryNames = zip.getEntries().map((e) => e.entryName).sort();
    expect(entryNames).toEqual(['Harbor Dusk.json', 'Paper Fog.json']);

    // Bulk delete two unused user themes with one confirmation.
    await openThemeDropdown(page);
    await themeRow(page, 'Harbor Dusk').locator('.luker-action-select2-option__checkbox').click();
    await themeRow(page, 'Paper Fog').locator('.luker-action-select2-option__checkbox').click();
    await page.locator('.luker-bulk-delete-toolbar__delete').click();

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

    // Undo restores both themes while keeping Lens active.
    await page.locator('.prompt-manager-toggle-undo-button').click();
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

    await openThemeDropdown(page);
    await themeRow(page, 'Amber Glass').locator('.luker-action-select2-option__checkbox').click();
    await themeRow(page, 'Paper Fog').locator('.luker-action-select2-option__checkbox').click();
    await page.locator('.luker-bulk-delete-toolbar__delete').click();

    await page.locator('.popup:visible .popup-button-ok').last().click();

    await expect.poll(async () => {
        const values = await listThemeOptionValues(page);
        return !values.includes('Amber Glass') && !values.includes('Paper Fog');
    }).toBe(true);
    expect(await page.evaluate(() => window.Luker.getContext().themes.getActive()?.name)).not.toBe('Amber Glass');

    // Undo brings both back and restores Amber Glass as the active theme.
    await page.locator('.prompt-manager-toggle-undo-button').click();
    await expect.poll(() => page.evaluate(() => window.Luker.getContext().themes.getActive()?.name)).toBe('Amber Glass');
    await expect(page.locator('#themes')).toHaveValue('Amber Glass');
});

test('Luker.getContext().themes API deletes unused user themes without switching, cleans drafts/overrides, rejects built-ins, and migrates colliding built-in overrides', async ({ page }) => {
    // Seed a user theme named "Lens" colliding with built-in "Lens".
    writeUserTheme(server.dataRoot, 'Lens', { custom_css: '/* colliding user lens */' });

    await awaitMainUI(page, server.baseURL);
    await openUserSettingsDrawer(page);

    // Create a real unsaved Custom CSS draft and override on Harbor Dusk through the UI,
    // then switch back to built-in Lens before deleting Harbor Dusk via context.themes.delete().
    await selectThemeOption(page, 'Harbor Dusk');
    await expect(page.locator('#themes')).toHaveValue('Harbor Dusk');
    await openUserSettingsDisclosure(page, 'us_appearance_custom');
    const customCssEditor = page.locator('#customCSS');
    const originalHarborCss = await readCodeEditorText(customCssEditor);
    await replaceCodeEditorText(page, customCssEditor, `${originalHarborCss}\n/* unsaved draft */`);
    await expect(page.locator('#customCSS_draft_notice')).toBeVisible({ timeout: 5_000 });
    await page.locator('#theme-appearance-drawer .inline-drawer-toggle').click();
    await page.locator('#theme_ui_font_preset').selectOption('sys-serif');

    // Switch back to built-in Lens (displayed as "Lens (Built-in)" while colliding).
    await selectThemeOption(page, 'Lens (Built-in)');
    await expect(page.locator('#themes')).toHaveValue('builtin:Lens');

    // Pick a non-default palette on built-in Lens so theme_overrides['builtin:Lens'] is populated.
    await page.locator('#theme-palette-strip [data-mode="mist"]').click();
    await expect.poll(() => page.evaluate(() => window.Luker.getContext().powerUserSettings.theme_overrides?.['builtin:Lens']?.palette))
        .toBe('mist');

    // Verify list() and getActive() report both Lens entries and Harbor Dusk.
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

    // Delete Harbor Dusk via context.themes.delete().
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

    // Delete the colliding user theme "Lens" via context.themes.delete('Lens'):
    // built-in Lens stays active without reapplying, overrides migrate from builtin:Lens -> Lens,
    // and clicking another palette writes to Lens (not stale builtin:Lens).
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

    // Attempting to delete the now built-in-only "Lens" rejects with builtin_theme_readonly.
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
