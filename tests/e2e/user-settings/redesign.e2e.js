import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeTopDrawer,
    openUserSettingsDisclosure,
    openUserSettingsDrawer,
    reloadAndAwait,
    selectThemeOption,
    selectUserSettingsCategory,
} from '../_lib/page.js';
import {
    expectCodeEditorReadOnly,
    readCodeEditorText,
    waitForCodeEditor,
} from '../_lib/code-editor.js';

const USER_SETTINGS_CATEGORIES = ['appearance', 'chat', 'notifications', 'characters', 'advanced'];

let server;

function readPersistedSettings() {
    const settingsPath = path.join(server.dataRoot, 'default-user', 'settings.json');
    return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
}

async function assertOnlyCategoryVisible(page, activeCategory) {
    for (const category of USER_SETTINGS_CATEGORIES) {
        const panel = page.locator(`#us_panel_${category}`);
        const tab = page.locator(`#user-settings-block [role="tab"][data-us-category-tab="${category}"]`);
        if (category === activeCategory) {
            await expect(tab).toHaveAttribute('aria-selected', 'true');
            await expect(panel).toBeVisible();
        } else {
            await expect(tab).toHaveAttribute('aria-selected', 'false');
            await expect(panel).toBeHidden();
        }
    }
}

async function waitForAppBootAfterLanguageSwitch(page) {
    await page.waitForFunction(
        () => document.getElementById('preloader') === null
            && !!window.Luker?.getContext
            && performance.getEntriesByName('[init] complete').length > 0,
        null,
        { timeout: 60_000 },
    );
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({ scope, batchKey: 'user-settings', scenarioId: 'redesign' });
    markOnboarded({ dataRoot: server.dataRoot });
});

test.describe('User Settings drawer redesign', () => {
    test.describe.configure({ mode: 'serial' });

    test('desktop category switching, persistence, reload reset, and localized docs link', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await awaitMainUI(page, server.baseURL);

        await openUserSettingsDrawer(page);

        const docsLink = page.locator('#user_settings_docs_link');
        await expect(docsLink).toHaveAttribute('href', 'https://luker.cups.moe/features/user-settings-additions.html');
        await expect(docsLink).toHaveAttribute('target', '_blank');

        for (const category of USER_SETTINGS_CATEGORIES) {
            await selectUserSettingsCategory(page, category);
            await assertOnlyCategoryVisible(page, category);
        }

        await selectUserSettingsCategory(page, 'chat');
        const confirmDelete = page.locator('#confirm_message_delete');
        await expect(confirmDelete).toBeChecked();
        await confirmDelete.uncheck();
        await expect(confirmDelete).not.toBeChecked();

        await expect.poll(() => readPersistedSettings().power_user?.confirm_message_delete, { timeout: 5_000 }).toBe(false);

        await closeTopDrawer(page, 'user-settings-button');
        await openUserSettingsDrawer(page);
        await assertOnlyCategoryVisible(page, 'chat');

        await reloadAndAwait(page, server.baseURL);
        await openUserSettingsDrawer(page);
        await assertOnlyCategoryVisible(page, 'appearance');

        await selectUserSettingsCategory(page, 'chat');
        await expect(page.locator('#confirm_message_delete')).not.toBeChecked();

        // Restore default so downstream tests start from clean settings.json.
        await page.locator('#confirm_message_delete').check();
        await expect.poll(() => readPersistedSettings().power_user?.confirm_message_delete, { timeout: 5_000 }).toBe(true);

        // Verify localized documentation link resolves when switching to Simplified Chinese.
        const languageReload = page.waitForEvent('load');
        await page.locator('#ui_language_select').selectOption('zh-cn');
        await languageReload;
        await waitForAppBootAfterLanguageSwitch(page);
        await openUserSettingsDrawer(page);
        await expect(page.locator('#user_settings_docs_link')).toHaveAttribute(
            'href',
            'https://luker.cups.moe/zh-CN/features/user-settings-additions.html',
        );
    });

    test('Lens palette color-override hint stays hidden on read-only built-in Lens and toggles on editable Lens copy', async ({ page }) => {
        await page.emulateMedia({ colorScheme: 'dark' });
        await page.setViewportSize({ width: 1280, height: 900 });
        await awaitMainUI(page, server.baseURL);

        await openUserSettingsDrawer(page);
        await expect(page.locator('#themes')).toHaveValue('Lens');
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themePalette)).toBe('night');

        await openUserSettingsDisclosure(page, 'us_appearance_custom');
        const paletteHint = page.locator('#us_theme_colors_palette_hint');
        await expect(paletteHint).toBeHidden();

        // Built-in read-only Lens keeps the color-override hint hidden even on Mist (pickers are read-only)
        const paletteStrip = page.locator('#theme-palette-strip');
        await paletteStrip.locator('[data-mode="mist"]').click();
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themePalette)).toBe('mist');
        await expect(paletteHint).toBeHidden();
        await expect.poll(() => readPersistedSettings().power_user?.theme_overrides?.Lens?.palette ?? null, { timeout: 5_000 }).toBe('mist');

        // Deriving an editable copy unlocks pickers and reveals the color-override hint on Mist, hiding it on Night/Auto
        await page.locator('#ui_preset_derive_button').click();
        await expect(page.locator('#themes')).toHaveValue('Lens (Custom)');
        await expect(paletteHint).toBeVisible();

        await paletteStrip.locator('[data-mode="auto"]').click();
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themePalette)).toBe('night');
        await expect(paletteHint).toBeHidden();

        // Restore default built-in Lens + Auto palette and delete temporary editable copy
        await selectThemeOption(page, 'Lens');
        await expect(page.locator('#themes')).toHaveValue('Lens');
        await paletteStrip.locator('[data-mode="auto"]').click();
        await expect.poll(() => readPersistedSettings().power_user?.theme_overrides?.Lens?.palette ?? null, { timeout: 5_000 }).toBeNull();
        await page.evaluate(async () => {
            await window.Luker.getContext().themes.delete('Lens (Custom)');
        });
    });

    test('cross-category live search, smooth streaming composite match, multi-keystroke restore, tab exit, and empty state', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await awaitMainUI(page, server.baseURL);

        await openUserSettingsDrawer(page);
        await selectUserSettingsCategory(page, 'chat');
        await expect(page.locator('#smooth_streaming')).not.toBeChecked();
        await selectUserSettingsCategory(page, 'appearance');

        const drawer = page.locator('#user-settings-block');
        const search = page.locator('#settingsSearch');
        const appearanceMore = page.locator('#us_appearance_more');
        await expect(appearanceMore).not.toHaveAttribute('open', '');

        // Multi-keystroke typing into search expands disclosure; Escape restores closed snapshot.
        await search.click();
        await search.pressSequentially('waifu');
        await expect(drawer).toHaveClass(/\bis-searching\b/);
        await expect(appearanceMore).toHaveAttribute('open', '');
        await expect(page.locator('#waifuMode')).toBeVisible();

        await search.pressSequentially(' m');
        await expect(appearanceMore).toHaveAttribute('open', '');
        await expect(page.locator('#waifuMode')).toBeVisible();

        await search.press('Escape');
        await expect(search).toHaveValue('');
        await expect(drawer).not.toHaveClass(/\bis-searching\b/);
        await expect(appearanceMore).not.toHaveAttribute('open', '');

        // Matches across option labels and other categories.
        await search.fill('Bubbles');
        await expect(page.locator('#us_panel_appearance')).toBeVisible();
        await expect(page.locator('#chat_display')).toBeVisible();

        await search.fill('jailbreak');
        await expect(page.locator('#us_panel_characters')).toBeVisible();
        await expect(page.locator('#us_panel_appearance')).toBeHidden();
        await expect(page.locator('#prefer_character_jailbreak')).toBeVisible();

        // Smooth Streaming composite item matches sub-option keyword even while Smooth Streaming is off.
        await search.fill('thinking');
        await expect(page.locator('#us_panel_chat')).toBeVisible();
        await expect(page.locator('[data-us-item="smooth-streaming"]')).not.toHaveAttribute('data-us-search-hidden', 'true');
        await expect(page.locator('#smooth_streaming_control')).toBeVisible();

        // Clicking a category tab while searching clears search and lands on that category.
        await search.fill('jailbreak');
        await expect(page.locator('#prefer_character_jailbreak')).toBeVisible();
        await page.locator('#user-settings-block [role="tab"][data-us-category-tab="notifications"]').click();
        await expect(search).toHaveValue('');
        await expect(drawer).not.toHaveClass(/\bis-searching\b/);
        await assertOnlyCategoryVisible(page, 'notifications');

        // Gibberish query shows empty state, and clear button exits search cleanly.
        await search.fill('zzznomatch999');
        const emptyState = page.locator('#us_search_empty');
        await expect(emptyState).toBeVisible();
        await page.locator('#us_search_empty_clear').click();
        await expect(search).toHaveValue('');
        await expect(emptyState).toBeHidden();
        await expect(drawer).not.toHaveClass(/\bis-searching\b/);
        await assertOnlyCategoryVisible(page, 'notifications');
    });

    test('Custom CSS CodeMirror renders non-zero height and Create editable copy reveals and focuses editor', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await awaitMainUI(page, server.baseURL);

        await openUserSettingsDrawer(page);
        await expect(page.locator('#themes')).toHaveValue('Lens');

        const customCss = page.locator('#customCSS');
        await expect(customCss.locator('.cm-editor')).toHaveCount(0);

        // Searching "custom css" from another category mounts and measures CodeMirror immediately.
        await selectUserSettingsCategory(page, 'chat');
        await assertOnlyCategoryVisible(page, 'chat');
        const search = page.locator('#settingsSearch');
        await search.fill('custom css');
        await expect(page.locator('#us_panel_appearance')).toBeVisible();
        await expect(page.locator('#us_appearance_custom')).toHaveAttribute('open', '');
        await waitForCodeEditor(customCss);
        const searchEditorBox = await customCss.locator('.cm-editor').boundingBox();
        expect(searchEditorBox).not.toBeNull();
        expect(searchEditorBox.height).toBeGreaterThan(80);

        await page.locator('#settingsSearchClear').click();
        await expect(search).toHaveValue('');
        await expect(page.locator('#us_appearance_custom')).not.toHaveAttribute('open', '');
        await assertOnlyCategoryVisible(page, 'chat');

        await selectUserSettingsCategory(page, 'appearance');
        await openUserSettingsDisclosure(page, 'us_appearance_custom');
        await waitForCodeEditor(customCss);
        await expectCodeEditorReadOnly(customCss, true);
        await expect(page.locator('#customCSS_builtin_notice')).toBeVisible();

        const initialEditorBox = await customCss.locator('.cm-editor').boundingBox();
        expect(initialEditorBox).not.toBeNull();
        expect(initialEditorBox.height).toBeGreaterThan(80);

        await page.locator('#ui_preset_derive_button').click();
        await expect(page.locator('#themes')).toHaveValue('Lens (Custom)');
        await expect(page.locator('#customCSS_builtin_notice')).toBeHidden();
        await expect(page.locator('#us_appearance_custom')).toHaveAttribute('open', '');
        await expect(customCss).toBeVisible();
        await expectCodeEditorReadOnly(customCss, false);

        const derivedEditorBox = await customCss.locator('.cm-editor').boundingBox();
        expect(derivedEditorBox).not.toBeNull();
        expect(derivedEditorBox.height).toBeGreaterThan(80);

        await expect(customCss.locator('.cm-content')).toBeFocused();
        await page.keyboard.type('/* e2e-focus-check */ ');
        await expect.poll(() => readCodeEditorText(customCss)).toContain('/* e2e-focus-check */');
        await expect(page.locator('#customCSS_draft_notice')).toBeVisible();

        // Discard draft and switch back to built-in Lens to leave default state tidy.
        await page.locator('#customCSS_draft_secondary_btn').click();
        await expect(page.locator('#customCSS_draft_notice')).toBeHidden();
        await selectThemeOption(page, 'Lens');
        await expect(page.locator('#themes')).toHaveValue('Lens');
        await expect.poll(() => readPersistedSettings().power_user?.theme, { timeout: 5_000 }).toBe('Lens');
    });
});
