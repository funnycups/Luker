import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, lukerSelectTrigger, openUserSettingsDisclosure, selectCharacterByName, selectDropdownOption, selectThemeOption } from '../_lib/page.js';
import { expectCodeEditorReadOnly, readCodeEditorText, replaceCodeEditorText } from '../_lib/code-editor.js';

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({ scope, batchKey: 'themes', scenarioId: 'lens-palettes' });
    markOnboarded({ dataRoot: server.dataRoot });
});

async function installNativeBarSpies(page) {
    await page.addInitScript(() => {
        window.__androidBarCalls = [];
        window.__iosBarCalls = [];
        window.LukerAndroid = {
            setSystemBarsColor(statusColor, navColor) {
                window.__androidBarCalls.push([statusColor, navColor]);
            },
        };
        window.LukerIOS = {
            setSystemBarsColor(topColor, bottomColor) {
                window.__iosBarCalls.push([topColor, bottomColor]);
            },
        };
    });
}

async function openUserSettingsDrawer(page) {
    const closedIcon = page.locator('#user-settings-button .drawer-icon.closedIcon');
    if (await closedIcon.count()) {
        await page.locator('#user-settings-button .drawer-toggle').click();
    }
    await expect(lukerSelectTrigger(page.locator('#themes'))).toBeVisible();
}

async function closeUserSettingsDrawerIfOpen(page) {
    const openIcon = page.locator('#user-settings-button .drawer-icon.openIcon');
    if (await openIcon.count()) {
        await page.locator('#user-settings-button .drawer-toggle').click();
    }
}

async function selectTheme(page, themeName) {
    await openUserSettingsDrawer(page);
    await selectThemeOption(page, themeName);
    await expect(page.locator('#themes')).toHaveValue(themeName);
    await closeUserSettingsDrawerIfOpen(page);
}

test('Lens theme declarative palettes switch styles, persist across reload, sync native bars, and clean up on theme switch', async ({ page }) => {
    await installNativeBarSpies(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await awaitMainUI(page, server.baseURL);

    // Select Lens theme through the real User Settings UI (auto mode resolves to Night under dark scheme)
    await selectTheme(page, 'Lens');

    await expect.poll(() => page.evaluate(() => ({
        active: document.documentElement.classList.contains('theme-palettes-active'),
        palette: document.documentElement.dataset.themePalette,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
    }))).toEqual({
        active: true,
        palette: 'night',
        meta: '#07090f',
    });

    // In default auto mode, switching OS color scheme to light switches to Mist automatically
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => page.evaluate(() => ({
        palette: document.documentElement.dataset.themePalette,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
    }))).toEqual({
        palette: 'mist',
        meta: '#e8ecf3',
    });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themePalette)).toBe('night');

    // Night ambient layer sits behind #bg1 so user background images remain visible
    const layerOrder = await page.evaluate(() => {
        const before = getComputedStyle(document.body, '::before');
        const bg1 = getComputedStyle(document.getElementById('bg1'));
        return {
            beforeDisplay: before.display,
            beforeZIndex: Number(before.zIndex),
            bg1ZIndex: Number(bg1.zIndex),
        };
    });
    expect(layerOrder.beforeDisplay).toBe('block');
    expect(layerOrder.beforeZIndex).toBeLessThan(layerOrder.bg1ZIndex);

    // Open User Settings drawer and verify 5 palette radios in #theme-palette-row
    await expect(page.locator('#options #theme-palette-strip')).toHaveCount(0);
    await openUserSettingsDrawer(page);
    const paletteRow = page.locator('#theme-palette-row');
    await expect(paletteRow).toBeVisible();
    const strip = paletteRow.locator('#theme-palette-strip');
    await expect(strip).toBeVisible();
    const radios = strip.locator('[role="radio"]');
    await expect(radios).toHaveCount(5);

    // Click Mist (light frosted)
    await strip.locator('[data-mode="mist"]').click();
    await expect.poll(() => page.evaluate(() => ({
        palette: document.documentElement.dataset.themePalette,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
    }))).toEqual({
        palette: 'mist',
        bodyBg: 'rgb(232, 236, 243)',
        meta: '#e8ecf3',
    });
    const lastIosMist = await page.evaluate(() => window.__iosBarCalls.at(-1));
    const lastAndroidMist = await page.evaluate(() => window.__androidBarCalls.at(-1));
    expect(lastIosMist).toBeTruthy();
    expect(lastAndroidMist).toEqual(lastIosMist);
    const mistRgb = lastIosMist[0].match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    expect(mistRgb).not.toBeNull();
    expect(Number(mistRgb[1])).toBeGreaterThan(200);
    expect(Number(mistRgb[2])).toBeGreaterThan(200);
    expect(Number(mistRgb[3])).toBeGreaterThan(200);

    // Click Paper (flat warm light, 0 backdrop blur, no ambient layer)
    await strip.locator('[data-mode="paper"]').click();
    await expect.poll(() => page.evaluate(() => ({
        palette: document.documentElement.dataset.themePalette,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        beforeDisplay: getComputedStyle(document.body, '::before').display,
        topBarBlur: getComputedStyle(document.getElementById('top-bar')).backdropFilter,
        barsMatch: JSON.stringify(window.__androidBarCalls.at(-1)) === JSON.stringify(window.__iosBarCalls.at(-1)),
        androidBottom: window.__androidBarCalls.at(-1)?.[1],
    }))).toEqual({
        palette: 'paper',
        meta: '#efece5',
        beforeDisplay: 'none',
        topBarBlur: 'none',
        barsMatch: true,
        androidBottom: 'rgb(239, 236, 229)',
    });

    // Keyboard navigation with ArrowLeft moves from Paper -> Ink with roving tabindex
    const paperBtn = strip.locator('[data-mode="paper"]');
    await paperBtn.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(strip.locator('[data-mode="ink"]')).toBeFocused();
    await expect(strip.locator('[data-mode="ink"]')).toHaveAttribute('aria-checked', 'true');
    await expect(strip.locator('[data-mode="ink"]')).toHaveAttribute('tabindex', '0');
    await expect(paperBtn).toHaveAttribute('tabindex', '-1');
    await expect.poll(() => page.evaluate(() => ({
        palette: document.documentElement.dataset.themePalette,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
    }))).toEqual({
        palette: 'ink',
        meta: '#0f1219',
    });

    // Confirm non-default palette persists into settings.json under power_user.theme_overrides
    const settingsPath = path.join(server.dataRoot, 'default-user', 'settings.json');
    await expect.poll(() => {
        const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        return persisted.power_user?.theme_overrides?.Lens?.palette ?? null;
    }, { timeout: 5000 }).toBe('ink');

    await awaitMainUI(page, server.baseURL);

    await expect.poll(() => page.evaluate(() => ({
        active: document.documentElement.classList.contains('theme-palettes-active'),
        palette: document.documentElement.dataset.themePalette,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        barsMatch: JSON.stringify(window.__androidBarCalls.at(-1)) === JSON.stringify(window.__iosBarCalls.at(-1)),
        androidBottom: window.__androidBarCalls.at(-1)?.[1],
    }))).toEqual({
        active: true,
        palette: 'ink',
        meta: '#0f1219',
        barsMatch: true,
        androidBottom: 'rgb(15, 18, 25)',
    });

    // Switch away to Azure: palette row hides, attributes clear, and meta + Android receive Azure's rendered bar colors
    await selectTheme(page, 'Azure');
    await expect.poll(() => page.evaluate(() => ({
        active: document.documentElement.classList.contains('theme-palettes-active'),
        palette: document.documentElement.dataset.themePalette ?? null,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        barsMatch: JSON.stringify(window.__androidBarCalls.at(-1)) === JSON.stringify(window.__iosBarCalls.at(-1)),
        androidTop: window.__androidBarCalls.at(-1)?.[0],
    }))).toEqual({
        active: false,
        palette: null,
        meta: 'rgba(23, 30, 33, 0.61)',
        barsMatch: true,
        androidTop: expect.stringMatching(/^rgb\(\d+, \d+, \d+\)$/),
    });

    await openUserSettingsDrawer(page);
    await expect(page.locator('#theme-palette-row')).toBeHidden();
});

test('imported themes honor declarative palettes without leaking palettes from Lens', async ({ page }) => {
    await installNativeBarSpies(page);
    await awaitMainUI(page, server.baseURL);

    // Start with Lens active so power_user.palettes is populated
    await selectTheme(page, 'Lens');
    await openUserSettingsDrawer(page);

    // Import a plain theme without palettes while Lens is active
    const plainTheme = {
        name: 'Plain Imported',
        blur_tint_color: 'rgba(18, 24, 32, 1)',
        custom_css: '',
    };
    await page.locator('#ui_preset_import_file').setInputFiles({
        name: 'plain-imported.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(plainTheme), 'utf8'),
    });
    await expect(page.locator('#themes option[value="Plain Imported"]')).toHaveCount(1);

    // Import a third-party theme with its own 2-palette declaration
    const dualTheme = {
        name: 'Dual Tone',
        blur_tint_color: 'rgba(42, 31, 22, 1)',
        palettes: {
            default: 'warm',
            items: [
                { id: 'warm', label: 'Warm', title: 'Warm Mode', theme_color: '#2a1f16', swatch: '#d99b66' },
                { id: 'cool', label: 'Cool', title: 'Cool Mode', theme_color: '#14202b', swatch: '#5fa8d3' },
            ],
        },
        custom_css: ':root[data-theme-palette="cool"] { --SmartThemeBodyColor: rgba(210, 230, 255, 1) !important; --SmartThemeBlurTintColor: #14202b !important; }',
    };
    await page.locator('#ui_preset_import_file').setInputFiles({
        name: 'dual-tone.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(dualTheme), 'utf8'),
    });
    await expect(page.locator('#themes option[value="Dual Tone"]')).toHaveCount(1);

    // Selecting Plain Imported must NOT inherit Lens palettes
    await selectThemeOption(page, 'Plain Imported');
    await expect.poll(() => page.evaluate(() => ({
        active: document.documentElement.classList.contains('theme-palettes-active'),
        palette: document.documentElement.dataset.themePalette ?? null,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
    }))).toEqual({
        active: false,
        palette: null,
        meta: 'rgba(18, 24, 32, 1)',
    });

    // Selecting Dual Tone renders its own 2-button palette row (no Auto) inside User Settings and switches cleanly
    await selectThemeOption(page, 'Dual Tone');
    const paletteRow = page.locator('#theme-palette-row');
    await expect(paletteRow).toBeVisible();
    const strip = paletteRow.locator('#theme-palette-strip');
    await expect(strip).toBeVisible();
    await expect(strip.locator('[role="radio"]')).toHaveCount(2);

    await strip.locator('[data-mode="cool"]').click();
    await expect.poll(() => page.evaluate(() => ({
        palette: document.documentElement.dataset.themePalette,
        bodyColor: getComputedStyle(document.documentElement).getPropertyValue('--SmartThemeBodyColor').trim(),
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        lastAndroid: window.__androidBarCalls.at(-1),
    }))).toEqual({
        palette: 'cool',
        bodyColor: 'rgba(210, 230, 255, 1)',
        meta: '#14202b',
        lastAndroid: ['rgb(20, 32, 43)', 'rgb(20, 32, 43)'],
    });
});

test('palette row stays within viewport and mobile drawers disable backdrop blur on narrow screens', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await awaitMainUI(page, server.baseURL);
    await selectTheme(page, 'Lens');

    // Open User Settings drawer on mobile, confirm full-screen drawer disables blur, and verify every palette radio fits inside drawer and viewport
    await openUserSettingsDrawer(page);
    const paletteRow = page.locator('#theme-palette-row');
    await expect(paletteRow).toBeVisible();
    await paletteRow.scrollIntoViewIfNeeded();

    const layout = await page.evaluate(() => {
        const drawer = document.querySelector('#user-settings-block')?.closest('.drawer-content');
        const row = document.getElementById('theme-palette-row');
        const strip = row.querySelector('#theme-palette-strip');
        const drawerRect = drawer.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const items = Array.from(strip.querySelectorAll('[role="radio"]')).map((btn) => {
            const r = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {
                mode: btn.dataset.mode,
                width: r.width,
                height: r.height,
                left: r.left,
                right: r.right,
                hitOk: Boolean(hit && btn.contains(hit)),
            };
        });
        return {
            drawerBlur: getComputedStyle(drawer).backdropFilter,
            viewportWidth: window.innerWidth,
            drawerLeft: drawerRect.left,
            drawerRight: drawerRect.right,
            rowLeft: rowRect.left,
            rowRight: rowRect.right,
            items,
        };
    });

    expect(layout.drawerBlur).toBe('none');
    expect(layout.drawerLeft).toBeGreaterThanOrEqual(0);
    expect(layout.drawerRight).toBeLessThanOrEqual(layout.viewportWidth + 1);
    expect(layout.rowLeft).toBeGreaterThanOrEqual(layout.drawerLeft - 1);
    expect(layout.rowRight).toBeLessThanOrEqual(layout.drawerRight + 1);
    expect(layout.items).toHaveLength(5);
    for (const item of layout.items) {
        expect(item.width).toBeGreaterThan(0);
        expect(item.height).toBeGreaterThanOrEqual(40);
        expect(item.left).toBeGreaterThanOrEqual(0);
        expect(item.right).toBeLessThanOrEqual(layout.viewportWidth + 1);
        expect(item.hitOk).toBe(true);
    }
});

test('built-in themes lazy-load without duplicating CSS into settings, enforce read-only UI, and support independent derivation with Theme API writeback', async ({ page }) => {
    const themeGetsDuringBoot = [];
    const onRequest = (req) => {
        const url = new URL(req.url());
        if (url.pathname === '/api/themes/get') {
            themeGetsDuringBoot.push(url.searchParams.get('name'));
        }
    };
    page.on('request', onRequest);

    await awaitMainUI(page, server.baseURL);
    page.off('request', onRequest);

    // Boot must NOT eagerly fetch all unselected theme documents
    expect(themeGetsDuringBoot.length).toBeLessThanOrEqual(1);

    // Select built-in Lens via real UI
    await selectTheme(page, 'Lens');
    await openUserSettingsDrawer(page);
    await openUserSettingsDisclosure(page, 'us_appearance_custom');

    // Built-in Lens mounts managed static <link> before <style id="custom-style"> (no version query param)
    // and hides rename/update/delete buttons while displaying the read-only badge and locking skin controls.
    const builtinState = await page.evaluate(() => {
        const headChildren = Array.from(document.head.children);
        const link = document.getElementById('builtin-theme-style');
        const customStyle = document.getElementById('custom-style');
        const pickers = Array.from(document.querySelectorAll('#color-picker-block toolcool-color-picker'));
        return {
            linkHref: link?.getAttribute('href') ?? null,
            linkBeforeCustom: Boolean(link && customStyle && headChildren.indexOf(link) < headChildren.indexOf(customStyle)),
            customStyleText: customStyle?.textContent ?? '',
            readonlyBadgeHidden: document.getElementById('ui_theme_readonly_badge')?.hidden ?? true,
            renameHidden: document.getElementById('ui-preset-rename-button')?.hidden ?? false,
            updateHidden: document.getElementById('ui-preset-update-button')?.hidden ?? false,
            deleteHidden: document.getElementById('ui-preset-delete-button')?.hidden ?? false,
            pickersReadonly: document.getElementById('color-picker-block')?.dataset?.readonly === 'true'
                && pickers.length === 10
                && pickers.every((p) => p.hasAttribute('disabled')),
            blurDisabled: document.getElementById('blur_strength')?.disabled ?? false,
            shadowDisabled: document.getElementById('shadow_width')?.disabled ?? false,
            noShadowsDisabled: document.getElementById('noShadowsmode')?.disabled ?? false,
        };
    });
    expect(builtinState).toEqual({
        linkHref: 'css/themes/lens.css',
        linkBeforeCustom: true,
        customStyleText: '',
        readonlyBadgeHidden: false,
        renameHidden: true,
        updateHidden: true,
        deleteHidden: true,
        pickersReadonly: true,
        blurDisabled: true,
        shadowDisabled: true,
        noShadowsDisabled: true,
    });
    await expect(page.locator('#customCSS_builtin_notice')).toBeVisible();
    const customCssEditor = page.locator('#customCSS');
    await expectCodeEditorReadOnly(customCssEditor, true);

    // Verify settings.json on disk does NOT duplicate custom_css, palettes, or skin scalars
    await page.waitForTimeout(1200);
    const settingsPath = path.join(server.dataRoot, 'default-user', 'settings.json');
    const persistedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(persistedSettings.power_user.theme).toBe('Lens');
    expect(Object.prototype.hasOwnProperty.call(persistedSettings.power_user, 'custom_css')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(persistedSettings.power_user, 'palettes')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(persistedSettings.power_user, 'main_text_color')).toBe(false);

    // Built-in themes are NOT copied into user's themes directory
    const userThemesDir = path.join(server.dataRoot, 'default-user', 'themes');
    expect(fs.existsSync(path.join(userThemesDir, 'Lens.json'))).toBe(false);

    // Verify per-theme chat_display / avatar_style overrides + reset buttons and global font_scale persistence on built-in Lens
    await expect(page.locator('#chat_display_reset_btn')).toBeHidden();
    await expect(page.locator('#avatar_style_reset_btn')).toBeHidden();
    await selectDropdownOption(page, page.locator('#chat_display'), '0');
    await selectDropdownOption(page, page.locator('#avatar_style'), '2');
    await expect(page.locator('#chat_display_reset_btn')).toBeVisible();
    await expect(page.locator('#avatar_style_reset_btn')).toBeVisible();
    await page.locator('#font_scale_counter').fill('1.12');
    await page.locator('#font_scale_counter').press('Tab');
    await expect.poll(() => JSON.parse(fs.readFileSync(settingsPath, 'utf8')).power_user?.font_scale, { timeout: 5_000 })
        .toBe(1.12);
    await expect.poll(() => JSON.parse(fs.readFileSync(settingsPath, 'utf8')).power_user?.theme_overrides?.Lens, { timeout: 5_000 })
        .toEqual({ chat_display: 0, avatar_style: 2 });
    await page.locator('#avatar_style_reset_btn').click();
    await expect(page.locator('#avatar_style_reset_btn')).toBeHidden();
    await expect.poll(() => JSON.parse(fs.readFileSync(settingsPath, 'utf8')).power_user?.theme_overrides?.Lens, { timeout: 5_000 })
        .toEqual({ chat_display: 0 });

    // Click one-click "Create editable copy" to derive an independent user theme from built-in Lens
    // (bakes effective chat_display=0 into derived theme JSON and strips baked layout keys from derived override)
    await page.locator('#ui_preset_derive_button').click();
    await expect(page.locator('#themes')).toHaveValue('Lens (Custom)');
    await expect(page.locator('#customCSS_builtin_notice')).toBeHidden();
    await expectCodeEditorReadOnly(customCssEditor, false);
    await expect(page.locator('#chat_display_reset_btn')).toBeHidden();

    const derivedState = await page.evaluate(() => ({
        hasBuiltinLink: Boolean(document.getElementById('builtin-theme-style')),
        customCssLen: (document.getElementById('custom-style')?.textContent || '').length,
        readonlyBadgeHidden: document.getElementById('ui_theme_readonly_badge')?.hidden ?? false,
        renameHidden: document.getElementById('ui-preset-rename-button')?.hidden ?? true,
        updateHidden: document.getElementById('ui-preset-update-button')?.hidden ?? true,
        updateDirtyAttr: document.getElementById('ui-preset-update-button')?.dataset?.dirty ?? null,
        updateHasDisabledClass: document.getElementById('ui-preset-update-button')?.classList.contains('disabled') ?? true,
        deleteHidden: document.getElementById('ui-preset-delete-button')?.hidden ?? true,
        fontScale: Number(document.getElementById('font_scale_counter')?.value ?? 0),
    }));
    expect(derivedState.hasBuiltinLink).toBe(false);
    expect(derivedState.customCssLen).toBeGreaterThan(10000);
    expect(derivedState.readonlyBadgeHidden).toBe(true);
    expect(derivedState.renameHidden).toBe(false);
    expect(derivedState.updateHidden).toBe(false);
    expect(derivedState.updateDirtyAttr).toBe('false');
    expect(derivedState.updateHasDisabledClass).toBe(false);
    expect(derivedState.deleteHidden).toBe(false);
    expect(derivedState.fontScale).toBe(1.12);

    // Derived theme on disk is self-contained with baked chat_display=0 and zero Tier 3 preference fields
    const derivedPath = path.join(userThemesDir, 'Lens (Custom).json');
    expect(fs.existsSync(derivedPath)).toBe(true);
    const derivedOnDisk = JSON.parse(fs.readFileSync(derivedPath, 'utf8'));
    expect(derivedOnDisk.builtin).toBeUndefined();
    expect(derivedOnDisk.builtin_stylesheet).toBeUndefined();
    expect(derivedOnDisk.chat_display).toBe(0);
    expect(derivedOnDisk.avatar_style).toBe(3);
    expect(derivedOnDisk.font_scale).toBeUndefined();
    expect(derivedOnDisk.custom_css.length).toBeGreaterThan(10000);

    // Clicking clean #ui-preset-update-button via real pointer coordinates proves pointer-events:auto is active
    // despite aria-disabled="true" and shows the up-to-date info toast without issuing /api/themes/save
    const preCleanClicks = [];
    const onSaveReq = (req) => {
        if (req.url().includes('/api/themes/save')) preCleanClicks.push(req.url());
    };
    page.on('request', onSaveReq);
    const updateBtn = page.locator('#ui-preset-update-button');
    await expect(updateBtn).toHaveAttribute('data-dirty', 'false');
    await expect(updateBtn).toHaveAttribute('aria-disabled', 'true');
    await updateBtn.scrollIntoViewIfNeeded();
    const updateBox = await updateBtn.boundingBox();
    expect(updateBox).not.toBeNull();
    await page.mouse.click(updateBox.x + updateBox.width / 2, updateBox.y + updateBox.height / 2);
    await expect(page.locator('#toast-container')).toContainText('Theme file is already up to date');
    page.off('request', onSaveReq);
    expect(preCleanClicks).toEqual([]);

    // Toggling Tier 1 skin scalar (#noShadowsmode) stages unified draft, lights up #ui-preset-update-button, and never writes settings.json
    await page.locator('#noShadowsmode').click();
    await expect(page.locator('#ui-preset-update-button')).toHaveAttribute('data-dirty', 'true');
    await expect(page.locator('#ui-preset-update-button')).toHaveClass(/luker-theme-update-dirty/);
    await expect(page.locator('#customCSS_draft_notice')).toBeVisible();
    await page.locator('#customCSS_draft_secondary_btn').click();
    await expect(page.locator('#ui-preset-update-button')).toHaveAttribute('data-dirty', 'false');
    await expect(page.locator('#customCSS_draft_notice')).toBeHidden();

    // Edit Custom CSS via real CodeMirror input -> stays as an unsaved local draft until explicitly saved
    const requestedUrls = [];
    const trackRequest = (req) => requestedUrls.push(req.url());
    page.on('request', trackRequest);
    const markerRule = '\n/* e2e-marker */ #send_form { --e2e-theme-patch: 42px; }';
    const currentCss = await readCodeEditorText(customCssEditor);
    await replaceCodeEditorText(page, customCssEditor, currentCss + markerRule);
    await page.waitForTimeout(500);
    page.off('request', trackRequest);

    expect(requestedUrls.filter((url) => url.includes('/api/themes/patch'))).toEqual([]);
    await expect(page.locator('#customCSS_draft_notice')).toBeVisible();
    const unpatchedOnDisk = JSON.parse(fs.readFileSync(derivedPath, 'utf8'));
    expect(unpatchedOnDisk.custom_css).not.toContain('--e2e-theme-patch: 42px;');

    // Explicitly save the draft via the draft notice primary button -> writes via /api/themes/save, NEVER settings.json
    const savePromise = page.waitForResponse((res) => res.url().includes('/api/themes/save') && res.status() === 200);
    await page.locator('#customCSS_draft_primary_btn').click();
    await savePromise;
    await expect(page.locator('#customCSS_draft_notice')).toBeHidden();

    const updatedOnDisk = JSON.parse(fs.readFileSync(derivedPath, 'utf8'));
    expect(updatedOnDisk.custom_css).toContain('--e2e-theme-patch: 42px;');
    const settingsAfterEdit = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(Object.prototype.hasOwnProperty.call(settingsAfterEdit.power_user, 'custom_css')).toBe(false);

    // Reload page and confirm edited CSS persists cleanly from Theme API
    await awaitMainUI(page, server.baseURL);
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.getElementById('send_form')).getPropertyValue('--e2e-theme-patch').trim())).toBe('42px');

    // Derive from the NON-built-in theme via "Save as a new theme" and verify complete independence
    await openUserSettingsDrawer(page);
    await page.locator('#ui-preset-save-button').click();
    const popupInput = page.locator('.popup-input');
    await expect(popupInput).toBeVisible();
    await popupInput.fill('Lens Independent Fork');
    await page.locator('.popup-button-ok').click();
    await expect(page.locator('#themes')).toHaveValue('Lens Independent Fork');
    await openUserSettingsDisclosure(page, 'us_appearance_custom');

    await replaceCodeEditorText(page, customCssEditor, '/* fork only */ #send_form { --e2e-fork-only: 99px; }');
    await expect(page.locator('#customCSS_draft_notice')).toBeVisible();
    const forkSavePromise = page.waitForResponse((res) => res.url().includes('/api/themes/save') && res.status() === 200);
    await page.locator('#customCSS_draft_primary_btn').click();
    await forkSavePromise;

    // Original user theme must remain completely untouched
    const originalAfterForkEdit = JSON.parse(fs.readFileSync(derivedPath, 'utf8'));
    expect(originalAfterForkEdit.custom_css).toContain('--e2e-theme-patch: 42px;');
    expect(originalAfterForkEdit.custom_css).not.toContain('--e2e-fork-only');
});

test('Reading & Appearance applies per-theme UI font, reading font, and typography across themes without disrupting code blocks or nested card markup', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await selectCharacterByName(page, 'Seraphina');
    await expect(page.locator('#chat .mes .mes_text').first()).toBeVisible();

    const sampleMessage = [
        '/sendas name="Narrator" First story paragraph.',
        '',
        'Second story paragraph.',
        '',
        '```js',
        'const intact = true;',
        '```',
        '',
        '<div class="status-card" style="font-family: monospace; font-size: 12px; line-height: 1.25;"><p class="card-p1" style="margin-bottom: 2px;">HP: 100</p><p class="card-p2">MP: 50</p></div>',
    ].join('\n');
    const sendInput = page.locator('#send_textarea');
    await sendInput.waitFor({ state: 'visible', timeout: 10_000 });
    await sendInput.click();
    await sendInput.fill(sampleMessage);
    await sendInput.press('Enter');
    await expect(page.locator('#chat .mes .mes_text .custom-status-card .custom-card-p1')).toBeVisible({ timeout: 10_000 });

    await selectTheme(page, 'Lens');

    // Capture baseline computed styles for nested status card and code block under Lens defaults
    const baseline = await page.evaluate(() => {
        const cardEl = document.querySelector('#chat .mes .mes_text .custom-status-card');
        const mesText = cardEl.closest('.mes_text');
        const codeEl = mesText.querySelector('pre code');
        const nestedP1 = cardEl.querySelector('.custom-card-p1');
        return {
            codeFont: getComputedStyle(codeEl).fontFamily,
            nestedPFont: getComputedStyle(nestedP1).fontFamily,
            nestedPFontSize: parseFloat(getComputedStyle(nestedP1).fontSize),
            nestedPLineHeight: parseFloat(getComputedStyle(nestedP1).lineHeight),
            nestedPMarginBottom: parseFloat(getComputedStyle(nestedP1).marginBottom),
        };
    });

    await openUserSettingsDrawer(page);

    // Default state injects zero override attributes
    const initialAttrs = await page.evaluate(() => ({
        uiFont: document.documentElement.getAttribute('data-ui-font'),
        readingFont: document.documentElement.getAttribute('data-reading-font'),
        readingSize: document.documentElement.getAttribute('data-reading-size'),
        readingWeight: document.documentElement.getAttribute('data-reading-weight'),
        readingLineHeight: document.documentElement.getAttribute('data-reading-line-height'),
        readingParaSpacing: document.documentElement.getAttribute('data-reading-para-spacing'),
    }));
    expect(initialAttrs).toEqual({
        uiFont: null,
        readingFont: null,
        readingSize: null,
        readingWeight: null,
        readingLineHeight: null,
        readingParaSpacing: null,
    });

    // Expand Reading & Appearance drawer and configure UI font, reading font, and reading typography
    const drawer = page.locator('#theme-appearance-drawer');
    await expect(drawer).toBeVisible();
    await drawer.locator('.inline-drawer-toggle').click();

    await page.locator('#theme_ui_font_preset').selectOption('sys-sans');
    await page.locator('#theme_reading_font_preset').selectOption('sys-serif');
    await drawer.locator('.theme-weight-item[data-weight="300"]').click();
    await page.locator('#theme_typo_font_size_offset').fill('3');
    await page.locator('#theme_typo_font_size_offset').dispatchEvent('change');
    await page.locator('#theme_typo_line_height').fill('1.6');
    await page.locator('#theme_typo_line_height').dispatchEvent('change');
    await page.locator('#theme_typo_para_spacing').fill('1.5');
    await page.locator('#theme_typo_para_spacing').dispatchEvent('change');

    // Verify real computed styles: UI vs reading font split, direct paragraph spacing, code block & nested status card preserved
    const styles = await page.evaluate(() => {
        const cardEl = document.querySelector('#chat .mes .mes_text .custom-status-card');
        const mesText = cardEl.closest('.mes_text');
        const directP1 = mesText.querySelector(':scope > p');
        const codeEl = mesText.querySelector('pre code');
        const nestedP1 = cardEl.querySelector('.custom-card-p1');
        return {
            bodyFont: getComputedStyle(document.body).fontFamily,
            mesFont: getComputedStyle(mesText).fontFamily,
            mesWeight: getComputedStyle(mesText).fontWeight,
            directPLineHeight: parseFloat(getComputedStyle(directP1).lineHeight),
            directPFontSize: parseFloat(getComputedStyle(directP1).fontSize),
            directPMarginBottom: parseFloat(getComputedStyle(directP1).marginBottom),
            codeFont: getComputedStyle(codeEl).fontFamily,
            nestedPFont: getComputedStyle(nestedP1).fontFamily,
            nestedPFontSize: parseFloat(getComputedStyle(nestedP1).fontSize),
            nestedPMarginBottom: parseFloat(getComputedStyle(nestedP1).marginBottom),
            nestedPLineHeight: parseFloat(getComputedStyle(nestedP1).lineHeight),
            badgeHidden: document.getElementById('theme-appearance-badge')?.hidden ?? true,
        };
    });
    expect(styles.bodyFont).not.toBe(styles.mesFont);
    expect(styles.mesFont.toLowerCase()).toContain('serif');
    expect(styles.mesWeight).toBe('300');
    expect(styles.directPFontSize).toBeGreaterThanOrEqual(17);
    expect(styles.directPLineHeight / styles.directPFontSize).toBeCloseTo(1.6, 1);
    expect(styles.directPMarginBottom / styles.directPFontSize).toBeCloseTo(1.5, 1);
    expect(styles.codeFont).toBe(baseline.codeFont);
    expect(styles.codeFont.toLowerCase()).toContain('mono');
    expect(styles.nestedPFont).toBe(baseline.nestedPFont);
    expect(styles.nestedPFontSize).toBeCloseTo(baseline.nestedPFontSize, 1);
    expect(styles.nestedPMarginBottom).toBeCloseTo(2, 0);
    expect(styles.nestedPLineHeight).toBeCloseTo(baseline.nestedPLineHeight, 1);
    expect(styles.badgeHidden).toBe(false);

    // Confirm sparse persistence in settings.json under Lens
    const settingsPath = path.join(server.dataRoot, 'default-user', 'settings.json');
    await expect.poll(() => {
        const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        return persisted.power_user?.theme_overrides?.Lens ?? null;
    }, { timeout: 5000 }).toEqual({
        ui_font: { preset: 'sys-sans' },
        reading_font: { preset: 'sys-serif' },
        typography: {
            font_size_offset: 3,
            font_weight: 300,
            line_height: 1.6,
            para_spacing: 1.5,
        },
    });

    // Switch to non-Lens theme (Azure): Lens overrides clear cleanly, and Azure supports its own independent overrides
    await selectThemeOption(page, 'Azure');
    await expect.poll(() => page.evaluate(() => ({
        uiFont: document.documentElement.getAttribute('data-ui-font'),
        readingFont: document.documentElement.getAttribute('data-reading-font'),
        readingSize: document.documentElement.getAttribute('data-reading-size'),
    }))).toEqual({
        uiFont: null,
        readingFont: null,
        readingSize: null,
    });

    await page.locator('#theme_reading_font_preset').selectOption('sys-kaiti');
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-reading-font'))).toBe('custom');

    // Switch back to Lens, reload page, and confirm Lens overrides survive reload
    await selectThemeOption(page, 'Lens');
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-ui-font'))).toBe('custom');
    await page.waitForTimeout(1000);
    await awaitMainUI(page, server.baseURL);

    await expect.poll(() => page.evaluate(() => ({
        uiFont: document.documentElement.getAttribute('data-ui-font'),
        readingFont: document.documentElement.getAttribute('data-reading-font'),
        readingWeight: document.documentElement.style.getPropertyValue('--luker-reading-weight'),
    }))).toEqual({
        uiFont: 'custom',
        readingFont: 'custom',
        readingWeight: '300',
    });

    // One-click reset clears Lens overrides both in DOM and sparsely in settings.json
    await openUserSettingsDrawer(page);
    const drawerAfterReload = page.locator('#theme-appearance-drawer');
    await drawerAfterReload.locator('.inline-drawer-toggle').click();
    await page.locator('#theme-appearance-reset-btn').click();

    await expect.poll(() => page.evaluate(() => ({
        uiFont: document.documentElement.getAttribute('data-ui-font'),
        readingFont: document.documentElement.getAttribute('data-reading-font'),
        readingSize: document.documentElement.getAttribute('data-reading-size'),
        badgeHidden: document.getElementById('theme-appearance-badge')?.hidden ?? false,
    }))).toEqual({
        uiFont: null,
        readingFont: null,
        readingSize: null,
        badgeHidden: true,
    });

    await expect.poll(() => {
        const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        return persisted.power_user?.theme_overrides?.Lens ?? null;
    }, { timeout: 5000 }).toBeNull();

    // Verify per-role assistant-only override styles assistant replies without changing user messages
    await page.evaluate(() => {
        const chat = document.getElementById('chat');
        const userMes = document.createElement('div');
        userMes.className = 'mes';
        userMes.setAttribute('mesid', '9998');
        userMes.setAttribute('is_user', 'true');
        userMes.setAttribute('is_system', 'false');
        userMes.innerHTML = '<div class="mes_block"><div class="mes_text"><p>User baseline line.</p></div></div>';
        chat.appendChild(userMes);

        const botMes = document.createElement('div');
        botMes.className = 'mes';
        botMes.setAttribute('mesid', '9999');
        botMes.setAttribute('is_user', 'false');
        botMes.setAttribute('is_system', 'false');
        botMes.innerHTML = '<div class="mes_block"><div class="mes_text"><p>Assistant reply paragraph one.</p><p>Assistant reply paragraph two.</p></div></div>';
        chat.appendChild(botMes);
    });

    const roleBaseline = await page.evaluate(() => {
        const userText = document.querySelector('#chat .mes[mesid="9998"] .mes_text');
        const botText = document.querySelector('#chat .mes[mesid="9999"] .mes_text');
        return {
            userFont: getComputedStyle(userText).fontFamily,
            userSize: parseFloat(getComputedStyle(userText).fontSize),
            botFont: getComputedStyle(botText).fontFamily,
            botSize: parseFloat(getComputedStyle(botText).fontSize),
        };
    });

    await drawerAfterReload.locator('.theme-role-tab[data-reading-role="assistant"]').click();
    await page.locator('#theme_reading_font_preset').selectOption('sys-serif');
    await page.locator('#theme_typo_font_size_offset').fill('4');
    await page.locator('#theme_typo_font_size_offset').dispatchEvent('change');

    const roleApplied = await page.evaluate(() => {
        const userText = document.querySelector('#chat .mes[mesid="9998"] .mes_text');
        const botText = document.querySelector('#chat .mes[mesid="9999"] .mes_text');
        const preview = document.getElementById('theme-reading-preview');
        const previewUserText = preview?.querySelector('.theme-preview-msg[data-preview-role="user"] .theme-preview-text');
        const previewBotText = preview?.querySelector('.theme-preview-msg[data-preview-role="assistant"] .theme-preview-text');
        return {
            userFont: getComputedStyle(userText).fontFamily,
            userSize: parseFloat(getComputedStyle(userText).fontSize),
            botFont: getComputedStyle(botText).fontFamily,
            botSize: parseFloat(getComputedStyle(botText).fontSize),
            previewActiveRole: preview?.dataset.activeRole ?? null,
            previewUserFont: previewUserText ? getComputedStyle(previewUserText).fontFamily : '',
            previewUserSize: previewUserText ? parseFloat(getComputedStyle(previewUserText).fontSize) : 0,
            previewBotFont: previewBotText ? getComputedStyle(previewBotText).fontFamily : '',
            previewBotSize: previewBotText ? parseFloat(getComputedStyle(previewBotText).fontSize) : 0,
        };
    });

    expect(roleApplied.userFont).toBe(roleBaseline.userFont);
    expect(roleApplied.userSize).toBeCloseTo(roleBaseline.userSize, 1);
    expect(roleApplied.botFont.toLowerCase()).toContain('serif');
    expect(roleApplied.botSize).toBeCloseTo(roleBaseline.botSize + 4, 1);
    expect(roleApplied.previewActiveRole).toBe('assistant');
    expect(roleApplied.previewUserFont).toBe(roleBaseline.userFont);
    expect(roleApplied.previewUserSize).toBeCloseTo(roleBaseline.userSize, 1);
    expect(roleApplied.previewBotFont.toLowerCase()).toContain('serif');
    expect(roleApplied.previewBotSize).toBeCloseTo(roleBaseline.botSize + 4, 1);

    await expect.poll(() => {
        const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        return persisted.power_user?.theme_overrides?.Lens?.reading_roles ?? null;
    }, { timeout: 5000 }).toEqual({
        assistant: {
            reading_font: { preset: 'sys-serif' },
            typography: { font_size_offset: 4 },
        },
    });
});
