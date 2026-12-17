import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { openUserSettingsDisclosure, selectThemeOption } from '../_lib/page.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { expectCodeEditorReadOnly, replaceCodeEditorText } from '../_lib/code-editor.js';

test.use({ browserName: 'webkit', viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true });

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({ scope, batchKey: 'regression', scenarioId: 'ios-safe-area-theme-bars' });
    markOnboarded({ dataRoot: server.dataRoot });
});

async function openApp(page, { bridge = true, baseURL = server.baseURL } = {}) {
    await page.route('**/css/mobile-styles.css', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: (await response.text()).replace(
            '@supports (-webkit-touch-callout: none)', '@supports (display: block)',
        ) });
    });
    if (bridge) {
        await page.addInitScript(() => {
            window.__lukerSystemBarCalls = [];
            window.LukerIOS = {
                setSystemBarsColor(topColor, bottomColor) {
                    window.__lukerSystemBarCalls.push({
                        top: String(topColor),
                        bottom: bottomColor == null ? String(topColor) : String(bottomColor),
                    });
                },
            };
        });
    }
    await page.goto(baseURL);
    await page.waitForFunction(() => !document.getElementById('preloader') && !!window.Luker?.getContext);
}

test('the iOS shell syncs top and bottom bar colors and keeps layout inside the safe area', async ({ page }) => {
    await openApp(page);

    await expect(page.locator('html')).toHaveClass(/luker-ios-app/);
    await expect(page.locator('html')).not.toHaveClass(/luker-ios-full-bleed/);

    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.length)).toBeGreaterThan(0);
    const initialCall = await page.evaluate(() => window.__lukerSystemBarCalls.at(-1));
    expect(initialCall.top).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
    expect(initialCall.bottom).toMatch(/^rgb\(\d+, \d+, \d+\)$/);

    const holder = await page.locator('#top-settings-holder').boundingBox();
    expect(holder?.y ?? -1).toBe(0);
    expect(holder?.height ?? 0).toBeGreaterThan(30);
    expect(holder?.height ?? 0).toBeLessThan(45);

    const sheld = await page.locator('#sheld').boundingBox();
    expect(sheld?.y ?? 0).toBeCloseTo(holder?.height ?? 0, 0);
    expect(Math.round((sheld?.y ?? 0) + (sheld?.height ?? 0))).toBe(932);

    const initialSendFormBottom = await page.locator('#send_form').evaluate((el) => Math.round(el.getBoundingClientRect().bottom));
    expect(initialSendFormBottom).toBeLessThanOrEqual(932);

    // Classic docked themes drop the composer's bottom border and corners so it meets
    // the iOS bottom safe area seamlessly; deriving an editable copy enables #customCSS.
    await page.locator('#user-settings-button').click();
    await expect(page.locator('#user-settings-block')).toHaveClass(/openDrawer/);
    await selectThemeOption(page, 'Dark Lite');
    await expect(page.locator('#themes')).toHaveValue('Dark Lite');

    const sendFormStyle = await page.locator('#send_form').evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
            bottom: Math.round(el.getBoundingClientRect().bottom),
            borderBottomWidth: cs.borderBottomWidth,
            borderBottomLeftRadius: cs.borderBottomLeftRadius,
            borderBottomRightRadius: cs.borderBottomRightRadius,
        };
    });
    expect(sendFormStyle.bottom).toBe(932);
    expect(sendFormStyle.borderBottomWidth).toBe('0px');
    expect(sendFormStyle.borderBottomLeftRadius).toBe('0px');
    expect(sendFormStyle.borderBottomRightRadius).toBe('0px');

    // Opening User Settings -> Custom CSS updates top and bottom bar colors
    // independently and preserves safe-area geometry even when CSS uses !important.
    await openUserSettingsDisclosure(page, 'us_appearance_custom');
    await page.locator('#ui_preset_derive_button').click();
    const customCssEditor = page.locator('#customCSS');
    await expectCodeEditorReadOnly(customCssEditor, false, { timeout: 10_000 });

    const customCss = [
        ':root { --topBarBlockSize: 30px !important; }',
        '#top-bar { display: none !important; height: 0 !important; }',
        '#top-settings-holder { position: fixed !important; top: 0 !important; height: 30px !important; min-height: 30px !important; max-height: 30px !important; background-color: rgb(239, 236, 230) !important; }',
        '#sheld { position: fixed !important; top: 30px !important; height: calc(100dvh - 30px) !important; max-height: calc(100dvh - 30px) !important; }',
        '#send_form { background-color: rgb(30, 41, 59) !important; }',
        '#left-nav-panel, #user-settings-block { position: fixed !important; top: 30px !important; max-height: calc(100dvh - 30px) !important; }',
    ].join('\n');

    await replaceCodeEditorText(page, customCssEditor, customCss);
    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.at(-1)))
        .toEqual({ top: 'rgb(239, 236, 230)', bottom: 'rgb(30, 41, 59)' });

    const themedHolder = await page.locator('#top-settings-holder').boundingBox();
    expect(Math.round(themedHolder?.y ?? -1)).toBe(0);
    expect(Math.round(themedHolder?.height ?? 0)).toBe(30);

    const themedSheld = await page.locator('#sheld').boundingBox();
    expect(Math.round(themedSheld?.y ?? -1)).toBe(30);
    expect(Math.round((themedSheld?.y ?? 0) + (themedSheld?.height ?? 0))).toBe(932);

    // Translucent bar colors composite against the underlying opaque body color.
    await replaceCodeEditorText(page, customCssEditor, [
        'html, body { background-color: rgb(20, 20, 25) !important; }',
        '#top-bar { display: none !important; }',
        '#top-settings-holder { background-color: rgba(255, 255, 255, 0.15) !important; }',
        '#send_form { background-color: rgba(255, 255, 255, 0.2) !important; }',
    ].join('\n'));
    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.at(-1)))
        .toEqual({ top: 'rgb(55, 55, 60)', bottom: 'rgb(67, 67, 71)' });

    // Close settings drawer, open left nav drawer, and verify its bounds stay in-viewport.
    await page.locator('#leftNavDrawerIcon').click();
    await expect(page.locator('#left-nav-panel')).toHaveClass(/openDrawer/);
    const panel = await page.locator('#left-nav-panel').boundingBox();
    expect(panel?.y ?? -1).toBeGreaterThanOrEqual(30);
    expect((panel?.y ?? 0) + (panel?.height ?? 0)).toBeLessThanOrEqual(932);
});

test('without the native bridge the page keeps standard layout and skips iOS bar styling', async ({ page }) => {
    await openApp(page, { bridge: false });

    await expect(page.locator('html')).not.toHaveClass(/luker-ios-app/);
    await expect(page.locator('html')).not.toHaveClass(/luker-ios-full-bleed/);

    const borderBottom = await page.locator('#send_form').evaluate((el) => getComputedStyle(el).borderBottomWidth);
    expect(borderBottom).toBe('1px');
});

test('iOS bars re-sync after custom CSS @import stylesheets settle and color scheme or root class changes', async ({ page, resources }) => {
    const isolatedServer = await startServer({
        scope: resources,
        batchKey: 'regression',
        scenarioId: 'ios-safe-area-custom-style-import',
    });
    markOnboarded({ dataRoot: isolatedServer.dataRoot });

    await page.emulateMedia({ colorScheme: 'light' });
    await page.route('https://theme-fonts.test/ok.css', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        await route.fulfill({ status: 200, contentType: 'text/css', body: '/* stub font sheet */' });
    });
    await page.route('https://theme-fonts.test/missing.css', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' });
    });

    await openApp(page, { baseURL: isolatedServer.baseURL });

    await page.locator('#user-settings-button').click();
    await expect(page.locator('#user-settings-block')).toHaveClass(/openDrawer/);
    await selectThemeOption(page, 'Dark Lite');
    await expect(page.locator('#themes')).toHaveValue('Dark Lite');

    await openUserSettingsDisclosure(page, 'us_appearance_custom');
    await page.locator('#ui_preset_derive_button').click();
    const customCssEditor = page.locator('#customCSS');
    await expectCodeEditorReadOnly(customCssEditor, false, { timeout: 10_000 });

    const importThemeCss = [
        '@import url("https://theme-fonts.test/ok.css");',
        '#top-bar, #top-settings-holder, #form_sheld { background-color: rgb(3, 79, 70) !important; }',
        '#send_form { background: transparent !important; border: 0 !important; }',
        '@media (prefers-color-scheme: light) {',
        '  :root:not(.custom-night) #top-bar,',
        '  :root:not(.custom-night) #top-settings-holder,',
        '  :root:not(.custom-night) #form_sheld { background-color: rgb(255, 255, 235) !important; }',
        '}',
        ':root.custom-day #top-bar,',
        ':root.custom-day #top-settings-holder,',
        ':root.custom-day #form_sheld { background-color: rgb(248, 244, 232) !important; }',
    ].join('\n');

    await replaceCodeEditorText(page, customCssEditor, importThemeCss);
    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.at(-1)), { timeout: 5_000 })
        .toEqual({ top: 'rgb(255, 255, 235)', bottom: 'rgb(255, 255, 235)' });

    // Persist the theme and reload to verify cold startup sync after @import settles.
    const themeSavePromise = page.waitForResponse((res) => res.url().includes('/api/themes/save') && res.status() === 200);
    await page.locator('#ui-preset-update-button').click();
    await themeSavePromise;
    await expect.poll(() => {
        const settingsPath = resolve(isolatedServer.dataRoot, 'default-user', 'settings.json');
        return JSON.parse(readFileSync(settingsPath, 'utf8')).power_user?.theme;
    }, { timeout: 10_000 }).toBe('Dark Lite (Custom)');

    await page.reload();
    await page.waitForFunction(() => !document.getElementById('preloader') && !!window.Luker?.getContext);
    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.at(-1)), { timeout: 5_000 })
        .toEqual({ top: 'rgb(255, 255, 235)', bottom: 'rgb(255, 255, 235)' });

    // Toggling OS color scheme updates bars for pure-CSS media-query themes.
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.at(-1)), { timeout: 5_000 })
        .toEqual({ top: 'rgb(3, 79, 70)', bottom: 'rgb(3, 79, 70)' });

    // Toggling a root class (e.g. a theme mode toggle on <html>) updates bars immediately.
    await page.evaluate(() => document.documentElement.classList.add('custom-day'));
    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.at(-1)), { timeout: 5_000 })
        .toEqual({ top: 'rgb(248, 244, 232)', bottom: 'rgb(248, 244, 232)' });

    await page.evaluate(() => document.documentElement.classList.remove('custom-day'));
    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.at(-1)), { timeout: 5_000 })
        .toEqual({ top: 'rgb(3, 79, 70)', bottom: 'rgb(3, 79, 70)' });

    // Failing @import stylesheets fire an error event on <style> in WebKit and must also re-sync.
    await page.locator('#user-settings-button').click();
    await expect(page.locator('#user-settings-block')).toHaveClass(/openDrawer/);
    await openUserSettingsDisclosure(page, 'us_appearance_custom');
    await replaceCodeEditorText(page, customCssEditor, [
        '@import url("https://theme-fonts.test/missing.css");',
        '#top-bar, #top-settings-holder, #form_sheld { background-color: rgb(18, 52, 86) !important; }',
        '#send_form { background: transparent !important; border: 0 !important; }',
    ].join('\n'));
    await expect.poll(() => page.evaluate(() => window.__lukerSystemBarCalls.at(-1)), { timeout: 5_000 })
        .toEqual({ top: 'rgb(18, 52, 86)', bottom: 'rgb(18, 52, 86)' });
});

test('Android and HarmonyOS bridges sync rendered top and bottom bars across @import, color scheme, and dynamic styles', async ({ page, resources }) => {
    const isolatedServer = await startServer({
        scope: resources,
        batchKey: 'regression',
        scenarioId: 'android-harmony-system-bar-sync',
    });
    markOnboarded({ dataRoot: isolatedServer.dataRoot });

    await page.emulateMedia({ colorScheme: 'light' });
    await page.route('https://theme-fonts.test/android-ok.css', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        await route.fulfill({ status: 200, contentType: 'text/css', body: '/* stub font sheet */' });
    });

    await page.addInitScript(() => {
        window.__androidBarCalls = [];
        window.__harmonyBarCalls = [];
        window.LukerAndroid = {
            setSystemBarsColor(topColor, bottomColor) {
                window.__androidBarCalls.push({
                    top: String(topColor),
                    bottom: bottomColor == null ? String(topColor) : String(bottomColor),
                });
            },
        };
        window.LukerHarmony = {
            setSystemBarsColor(topColor, bottomColor) {
                window.__harmonyBarCalls.push({
                    top: String(topColor),
                    bottom: bottomColor == null ? String(topColor) : String(bottomColor),
                });
            },
        };
    });

    await openApp(page, { bridge: false, baseURL: isolatedServer.baseURL });

    await page.locator('#user-settings-button').click();
    await expect(page.locator('#user-settings-block')).toHaveClass(/openDrawer/);
    await page.locator('#themes').selectOption('Dark Lite');
    await expect(page.locator('#themes')).toHaveValue('Dark Lite');
    await openUserSettingsDisclosure(page, 'us_appearance_custom');
    await page.locator('#ui_preset_derive_button').click();
    const customCssEditor = page.locator('#customCSS');
    await expectCodeEditorReadOnly(customCssEditor, false, { timeout: 10_000 });

    const importCss = [
        '@import url("https://theme-fonts.test/android-ok.css");',
        '#top-bar, #top-settings-holder { background-color: rgb(3, 79, 70) !important; }',
        '#form_sheld { background-color: rgb(2, 64, 58) !important; }',
        '#send_form { background: transparent !important; border: 0 !important; }',
        '@media (prefers-color-scheme: light) {',
        '  #top-bar, #top-settings-holder { background-color: rgb(255, 255, 235) !important; }',
        '  #form_sheld { background-color: rgb(248, 244, 232) !important; }',
        '}',
    ].join('\n');

    await replaceCodeEditorText(page, customCssEditor, importCss);
    await expect.poll(() => page.evaluate(() => ({
        android: window.__androidBarCalls.at(-1),
        harmony: window.__harmonyBarCalls.at(-1),
    })), { timeout: 5_000 }).toEqual({
        android: { top: 'rgb(255, 255, 235)', bottom: 'rgb(248, 244, 232)' },
        harmony: { top: 'rgb(255, 255, 235)', bottom: 'rgb(248, 244, 232)' },
    });

    // OS color scheme toggle updates both Android and HarmonyOS bridges.
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => page.evaluate(() => ({
        android: window.__androidBarCalls.at(-1),
        harmony: window.__harmonyBarCalls.at(-1),
    })), { timeout: 5_000 }).toEqual({
        android: { top: 'rgb(3, 79, 70)', bottom: 'rgb(2, 64, 58)' },
        harmony: { top: 'rgb(3, 79, 70)', bottom: 'rgb(2, 64, 58)' },
    });

    // Dynamically injected extension <style> tag in <head> triggers immediate re-sync.
    await page.evaluate(() => {
        const extStyle = document.createElement('style');
        extStyle.id = 'test-extension-bar-override';
        extStyle.textContent = '#top-bar, #top-settings-holder { background-color: rgb(21, 32, 43) !important; } #form_sheld { background-color: rgb(32, 43, 54) !important; }';
        document.head.appendChild(extStyle);
    });
    await expect.poll(() => page.evaluate(() => ({
        android: window.__androidBarCalls.at(-1),
        harmony: window.__harmonyBarCalls.at(-1),
    })), { timeout: 5_000 }).toEqual({
        android: { top: 'rgb(21, 32, 43)', bottom: 'rgb(32, 43, 54)' },
        harmony: { top: 'rgb(21, 32, 43)', bottom: 'rgb(32, 43, 54)' },
    });
});
