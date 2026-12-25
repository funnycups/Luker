// #149 — Pinned desktop sidebars must yield when rendered in narrow/mobile or
// full-width drawer layouts so opening another top-bar drawer closes the old
// drawer instead of leaving it obscuring the newly opened panel, while keeping
// the persisted desktop pin preference intact.

import fs from 'node:fs';
import path from 'node:path';

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';

let server;

function readAccountStorage() {
    const settingsPath = path.join(server.dataRoot, 'default-user', 'settings.json');
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return raw.accountStorage ?? {};
}

async function waitForAnimationFrame(page) {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function isTopmostAtViewportCenter(page, selector) {
    return page.evaluate((sel) => {
        const panel = document.querySelector(sel);
        if (!panel) return false;
        const rect = panel.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const cx = Math.min(Math.max(rect.left + rect.width / 2, 1), window.innerWidth - 1);
        const cy = Math.min(Math.max(rect.top + rect.height / 2, 1), window.innerHeight - 1);
        const hit = document.elementFromPoint(cx, cy);
        return Boolean(hit && (hit === panel || panel.contains(hit)));
    }, selector);
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'regression',
        scenarioId: 'mobile-pinned-drawer-switch',
    });
    markOnboarded({ dataRoot: server.dataRoot });
});

test.describe('#149 — pinned drawer behavior across responsive layouts', () => {
    test('closes previously pinned drawers on narrow viewport switch and preserves desktop pin preference', async ({ page }) => {
        // 1. Desktop wide viewport: pin Character Management (#right-nav-panel)
        await page.setViewportSize({ width: 1440, height: 900 });
        await awaitMainUI(page, server.baseURL);

        await page.locator('#rightNavDrawerIcon').click();
        await expect(page.locator('#right-nav-panel')).toHaveClass(/openDrawer/);

        await page.locator('label[for="rm_button_panel_pin"]').click();
        await expect(page.locator('#rm_button_panel_pin')).toBeChecked();
        await expect(page.locator('#right-nav-panel')).toHaveClass(/pinnedOpen/);
        await expect.poll(() => readAccountStorage().NavLockOn, { timeout: 5_000 }).toBe('true');

        // Wide desktop keeps the pinned sidebar open when opening another drawer
        await page.locator('#API-status-top').click();
        await expect(page.locator('#rm_api_block')).toHaveClass(/openDrawer/);
        await expect(page.locator('#right-nav-panel')).toHaveClass(/openDrawer/);

        // 2. Shrink viewport to <= 768px (inside <= 1000px full-screen drawer layout):
        // pinned sidebars lose runtime pinned state and yield so #rm_api_block is unobstructed
        await page.setViewportSize({ width: 768, height: 900 });
        await waitForAnimationFrame(page);

        await expect(page.locator('#right-nav-panel')).not.toHaveClass(/pinnedOpen/);
        await expect(page.locator('#right-nav-panel')).not.toHaveClass(/openDrawer/);
        await expect(page.locator('#rm_api_block')).toHaveClass(/openDrawer/);
        await expect.poll(() => isTopmostAtViewportCenter(page, '#rm_api_block')).toBe(true);

        // Open Character Management in narrow layout, then switch to User Settings:
        // Character Management must auto-close and never cover User Settings
        await page.locator('#rightNavDrawerIcon').click();
        await expect(page.locator('#right-nav-panel')).toHaveClass(/openDrawer/);
        await expect(page.locator('#rm_api_block')).not.toHaveClass(/openDrawer/);

        await page.locator('#user-settings-button .drawer-icon').click();
        await expect(page.locator('#right-nav-panel')).not.toHaveClass(/openDrawer/);
        await expect(page.locator('#user-settings-block')).toHaveClass(/openDrawer/);
        await expect.poll(() => isTopmostAtViewportCenter(page, '#user-settings-block')).toBe(true);

        // World Info pin button is also hidden in narrow layout
        await page.locator('#WIDrawerIcon').click();
        await expect(page.locator('#WorldInfo')).toHaveClass(/openDrawer/);
        await expect(page.locator('#user-settings-block')).not.toHaveClass(/openDrawer/);
        await expect(page.locator('#WI_panel_pin_div')).toBeHidden();

        // 3. Return to wide desktop viewport: persisted pin preference automatically restores
        await page.setViewportSize({ width: 1440, height: 900 });
        await waitForAnimationFrame(page);

        await expect(page.locator('#rm_button_panel_pin')).toBeChecked();
        await expect(page.locator('#right-nav-panel')).toHaveClass(/pinnedOpen/);
        expect(readAccountStorage().NavLockOn).toBe('true');

        // 4. Fresh reload at narrow viewport with persisted NavLockOn='true' & NavOpened='true':
        // must not auto-open full-screen sidebar and must close it when switching drawers
        await page.setViewportSize({ width: 390, height: 844 });
        await awaitMainUI(page, server.baseURL);

        // Wait past the 300ms OpenNavPanels startup timer
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 450)));
        await expect(page.locator('#right-nav-panel')).not.toHaveClass(/openDrawer/);
        await expect(page.locator('#right-nav-panel')).not.toHaveClass(/pinnedOpen/);

        await page.locator('#rightNavDrawerIcon').click();
        await expect(page.locator('#right-nav-panel')).toHaveClass(/openDrawer/);

        await page.locator('#API-status-top').click();
        await expect(page.locator('#right-nav-panel')).not.toHaveClass(/openDrawer/);
        await expect(page.locator('#rm_api_block')).toHaveClass(/openDrawer/);
        await expect.poll(() => isTopmostAtViewportCenter(page, '#rm_api_block')).toBe(true);
        expect(readAccountStorage().NavLockOn).toBe('true');

        // 5. Wide viewport with chat_width >= 75% expands .fillRight to fullscreen:
        // switching drawers must also close #right-nav-panel instead of obscuring API Connections
        await page.setViewportSize({ width: 1440, height: 900 });
        await waitForAnimationFrame(page);
        await expect(page.locator('#right-nav-panel')).toHaveClass(/pinnedOpen/);

        await page.locator('#user-settings-button .drawer-icon').click();
        await expect(page.locator('#user-settings-block')).toHaveClass(/openDrawer/);
        const chatWidthCounter = page.locator('#chat_width_slider_counter');
        await chatWidthCounter.fill('80');
        await chatWidthCounter.press('Tab');
        await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--sheldWidth').trim())).toBe('80vw');

        await expect(page.locator('#right-nav-panel')).not.toHaveClass(/pinnedOpen/);
        await expect(page.locator('#rm_button_panel_pin_div')).toHaveClass(/displayNone/);

        await page.locator('#rightNavDrawerIcon').click();
        await expect(page.locator('#right-nav-panel')).toHaveClass(/openDrawer/);
        await expect(page.locator('#rm_button_panel_pin_div')).toBeHidden();

        await page.locator('#API-status-top').click();
        await expect(page.locator('#right-nav-panel')).not.toHaveClass(/openDrawer/);
        await expect(page.locator('#rm_api_block')).toHaveClass(/openDrawer/);
        await expect.poll(() => isTopmostAtViewportCenter(page, '#rm_api_block')).toBe(true);

        // Restore chat_width back to 50% -> pinned state and pin button come back
        await page.locator('#user-settings-button .drawer-icon').click();
        await chatWidthCounter.fill('50');
        await chatWidthCounter.press('Tab');
        await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--sheldWidth').trim())).toBe('50vw');
        await expect(page.locator('#right-nav-panel')).toHaveClass(/pinnedOpen/);
        await expect(page.locator('#rm_button_panel_pin_div')).not.toHaveClass(/displayNone/);

        await page.locator('#rightNavDrawerIcon').click();
        await expect(page.locator('#rm_button_panel_pin_div')).toBeVisible();
    });
});
