import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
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
    await expect(page.locator('#themes')).toBeVisible();
}

async function closeUserSettingsDrawerIfOpen(page) {
    const openIcon = page.locator('#user-settings-button .drawer-icon.openIcon');
    if (await openIcon.count()) {
        await page.locator('#user-settings-button .drawer-toggle').click();
    }
}

async function selectTheme(page, themeName) {
    await openUserSettingsDrawer(page);
    await page.locator('#themes').selectOption(themeName);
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

    // Night ambient glow renders on #bg1::after with pointer-events disabled
    const ambientGlow = await page.evaluate(() => {
        const after = getComputedStyle(document.getElementById('bg1'), '::after');
        return {
            display: after.display,
            pointerEvents: after.pointerEvents,
        };
    });
    expect(ambientGlow.display).not.toBe('none');
    expect(ambientGlow.pointerEvents).toBe('none');

    // Open User Settings drawer and verify 5 palette radios in #theme-palette-row (no strip left in #options)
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
        lastAndroid: window.__androidBarCalls.at(-1),
    }))).toEqual({
        palette: 'mist',
        bodyBg: 'rgb(232, 236, 243)',
        meta: '#e8ecf3',
        lastAndroid: ['#e8ecf3', '#e8ecf3'],
    });
    const lastIosMist = await page.evaluate(() => window.__iosBarCalls.at(-1));
    expect(lastIosMist).toBeTruthy();
    const mistRgb = lastIosMist[0].match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    expect(mistRgb).not.toBeNull();
    expect(Number(mistRgb[1])).toBeGreaterThan(200);
    expect(Number(mistRgb[2])).toBeGreaterThan(200);
    expect(Number(mistRgb[3])).toBeGreaterThan(200);

    // Click Paper (flat warm light, 0 backdrop blur, no ambient glow on #bg1::after)
    await strip.locator('[data-mode="paper"]').click();
    await expect.poll(() => page.evaluate(() => ({
        palette: document.documentElement.dataset.themePalette,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        afterDisplay: getComputedStyle(document.getElementById('bg1'), '::after').display,
        topBarBlur: getComputedStyle(document.getElementById('top-bar')).backdropFilter,
        lastAndroid: window.__androidBarCalls.at(-1),
    }))).toEqual({
        palette: 'paper',
        meta: '#efece5',
        afterDisplay: 'none',
        topBarBlur: 'none',
        lastAndroid: ['#efece5', '#efece5'],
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

    // Wait for debounced settings save before reloading
    await page.waitForTimeout(1500);
    await awaitMainUI(page, server.baseURL);

    await expect.poll(() => page.evaluate(() => ({
        active: document.documentElement.classList.contains('theme-palettes-active'),
        palette: document.documentElement.dataset.themePalette,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        lastAndroid: window.__androidBarCalls.at(-1),
    }))).toEqual({
        active: true,
        palette: 'ink',
        meta: '#0f1219',
        lastAndroid: ['#0f1219', '#0f1219'],
    });

    // Switch away to Azure: palette row hides, attributes clear, and meta + Android receive Azure's blur tint (not stale #333)
    await selectTheme(page, 'Azure');
    await expect.poll(() => page.evaluate(() => ({
        active: document.documentElement.classList.contains('theme-palettes-active'),
        palette: document.documentElement.dataset.themePalette ?? null,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        lastAndroid: window.__androidBarCalls.at(-1),
    }))).toEqual({
        active: false,
        palette: null,
        meta: 'rgba(23, 30, 33, 0.61)',
        lastAndroid: ['rgba(23, 30, 33, 0.61)', 'rgba(23, 30, 33, 0.61)'],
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
        custom_css: ':root[data-theme-palette="cool"] { --SmartThemeBodyColor: rgba(210, 230, 255, 1) !important; }',
    };
    await page.locator('#ui_preset_import_file').setInputFiles({
        name: 'dual-tone.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(dualTheme), 'utf8'),
    });
    await expect(page.locator('#themes option[value="Dual Tone"]')).toHaveCount(1);

    // Selecting Plain Imported must NOT inherit Lens palettes
    await page.locator('#themes').selectOption('Plain Imported');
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
    await page.locator('#themes').selectOption('Dual Tone');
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
        lastAndroid: ['#14202b', '#14202b'],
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

    // Built-in Lens mounts managed static <link> before <style id="custom-style"> (no version query param)
    const builtinState = await page.evaluate(() => {
        const headChildren = Array.from(document.head.children);
        const link = document.getElementById('builtin-theme-style');
        const customStyle = document.getElementById('custom-style');
        return {
            linkHref: link?.getAttribute('href') ?? null,
            linkBeforeCustom: Boolean(link && customStyle && headChildren.indexOf(link) < headChildren.indexOf(customStyle)),
            customStyleText: customStyle?.textContent ?? '',
            updateDisabled: document.getElementById('ui-preset-update-button')?.classList.contains('disabled') ?? false,
            deleteDisabled: document.getElementById('ui-preset-delete-button')?.classList.contains('disabled') ?? false,
        };
    });
    expect(builtinState).toEqual({
        linkHref: 'css/themes/lens.css',
        linkBeforeCustom: true,
        customStyleText: '',
        updateDisabled: true,
        deleteDisabled: true,
    });
    await expect(page.locator('#customCSS_builtin_notice')).toBeVisible();
    const customCssEditor = page.locator('#customCSS');
    await expectCodeEditorReadOnly(customCssEditor, true);

    // Verify settings.json on disk does NOT duplicate custom_css or palettes
    await page.waitForTimeout(1200);
    const settingsPath = path.join(server.dataRoot, 'default-user', 'settings.json');
    const persistedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(persistedSettings.power_user.theme).toBe('Lens');
    expect(Object.prototype.hasOwnProperty.call(persistedSettings.power_user, 'custom_css')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(persistedSettings.power_user, 'palettes')).toBe(false);

    // Built-in themes are NOT copied into user's themes directory
    const userThemesDir = path.join(server.dataRoot, 'default-user', 'themes');
    expect(fs.existsSync(path.join(userThemesDir, 'Lens.json'))).toBe(false);

    // Click one-click "Create editable copy" to derive an independent user theme from built-in Lens
    await page.locator('#ui_preset_derive_button').click();
    await expect(page.locator('#themes')).toHaveValue('Lens (Custom)');
    await expect(page.locator('#customCSS_builtin_notice')).toBeHidden();
    await expectCodeEditorReadOnly(customCssEditor, false);

    const derivedState = await page.evaluate(() => ({
        hasBuiltinLink: Boolean(document.getElementById('builtin-theme-style')),
        customCssLen: (document.getElementById('custom-style')?.textContent || '').length,
        updateDisabled: document.getElementById('ui-preset-update-button')?.classList.contains('disabled') ?? false,
        deleteDisabled: document.getElementById('ui-preset-delete-button')?.classList.contains('disabled') ?? false,
    }));
    expect(derivedState.hasBuiltinLink).toBe(false);
    expect(derivedState.customCssLen).toBeGreaterThan(10000);
    expect(derivedState.updateDisabled).toBe(false);
    expect(derivedState.deleteDisabled).toBe(false);

    // Derived theme on disk is self-contained with no builtin_stylesheet coupling
    const derivedPath = path.join(userThemesDir, 'Lens (Custom).json');
    expect(fs.existsSync(derivedPath)).toBe(true);
    const derivedOnDisk = JSON.parse(fs.readFileSync(derivedPath, 'utf8'));
    expect(derivedOnDisk.builtin).toBeUndefined();
    expect(derivedOnDisk.builtin_stylesheet).toBeUndefined();
    expect(derivedOnDisk.custom_css.length).toBeGreaterThan(10000);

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

test('Reading & Appearance drawer toggles minimal mode cleanly without overwriting fast_ui_mode in settings.json', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await awaitMainUI(page, server.baseURL);
    await selectTheme(page, 'Lens');
    await openUserSettingsDrawer(page);

    // Ensure Night palette is active so #bg1::after ambient glow is visible before minimal mode
    await page.locator('#theme-palette-row [data-mode="night"]').click();
    await expect.poll(() => page.evaluate(() => ({
        palette: document.documentElement.dataset.themePalette,
        afterDisplay: getComputedStyle(document.getElementById('bg1'), '::after').display,
    }))).toEqual({
        palette: 'night',
        afterDisplay: 'block',
    });

    // Expand Reading & Appearance drawer and toggle minimal mode ON
    const appearanceDrawer = page.locator('#theme-appearance-drawer');
    await expect(appearanceDrawer).toBeVisible();
    await appearanceDrawer.locator('.inline-drawer-toggle').click();

    const minimalCheckbox = page.locator('#ui_minimal_mode');
    await expect(minimalCheckbox).toBeVisible();
    await minimalCheckbox.check();

    await expect.poll(() => page.evaluate(() => ({
        minimalAttr: document.documentElement.getAttribute('data-ui-minimal'),
        afterDisplay: getComputedStyle(document.getElementById('bg1'), '::after').display,
    }))).toEqual({
        minimalAttr: 'true',
        afterDisplay: 'none',
    });

    // Confirm override persists to settings.json without clobbering fast_ui_mode
    const settingsPath = path.join(server.dataRoot, 'default-user', 'settings.json');
    await expect.poll(() => {
        const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        return {
            minimalOverride: persisted.power_user?.theme_overrides?.Lens?.minimal_mode ?? null,
            fastUiMode: persisted.power_user?.fast_ui_mode ?? null,
        };
    }, { timeout: 5000 }).toEqual({
        minimalOverride: true,
        fastUiMode: false,
    });

    // Toggle minimal mode OFF and verify clean restoration
    await minimalCheckbox.uncheck();
    await expect.poll(() => page.evaluate(() => ({
        minimalAttr: document.documentElement.getAttribute('data-ui-minimal'),
        afterDisplay: getComputedStyle(document.getElementById('bg1'), '::after').display,
    }))).toEqual({
        minimalAttr: null,
        afterDisplay: 'block',
    });
});
