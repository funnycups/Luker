// End-to-end verification of independent startup settings onboarding prompts:
//   1. Account-level Generation Complete Notification onboarding on desktop
//   2. Per-mobile-platform Background Keep-Alive onboarding (HarmonyOS, Android, Mobile Web)
//   3. Cross-device notification permission authorization on a new browser device

import { test, expect } from '../../harness/playwright.js';
import { devices } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { SETTINGS_ONBOARDING_IDS } from '../../../public/scripts/lib/settings-onboarding-state.js';
import { awaitMainUI, openUserSettingsDrawer, reloadAndAwait, selectUserSettingsCategory } from '../_lib/page.js';

let server;

function readUserSettings() {
    const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
    return JSON.parse(readFileSync(settingsPath, 'utf8'));
}

function resetSettingsOnboardingState() {
    const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.firstRun = false;
    settings.power_user = settings.power_user || {};
    settings.power_user.luker_onboarding_completed = [SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP];
    settings.power_user.message_complete_notification = false;
    settings.power_user.message_complete_notification_detail_mode = 'content';
    settings.power_user.luker_mobile_keep_alive_android_enabled = false;
    settings.power_user.luker_mobile_keep_alive_harmony_enabled = false;
    settings.power_user.luker_mobile_keep_alive_ios_enabled = false;
    settings.power_user.luker_mobile_keep_alive_web_audio_enabled = false;
    settings.power_user.luker_mobile_keep_alive_web_pip_enabled = false;
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));
}

function notificationDialog(page) {
    return page.locator('dialog.popup.so-dialog.so-notification-dialog');
}

function permissionDialog(page) {
    return page.locator('dialog.popup.so-dialog.so-notification-permission-dialog');
}

function keepAliveDialog(page) {
    return page.locator('dialog.popup.so-dialog.so-keep-alive-dialog');
}

function anySettingsOnboardingDialog(page) {
    return page.locator('dialog.popup.so-dialog');
}

async function reloadAndAwaitStartupOnboardingSettled(page) {
    const whatsNewResponse = page.waitForResponse(
        res => new URL(res.url()).pathname === '/api/users/whats-new',
        { timeout: 20_000 },
    );
    await reloadAndAwait(page, server.baseURL);
    await whatsNewResponse;
    // Allow microtasks after whatsNewPromise + updateCenter.runStartupCheck to enter settingsOnboarding.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

function installBrowserNotificationStub(context, { initialPermission = 'default', nextPermission = 'granted' } = {}) {
    return context.addInitScript(({ initial, next }) => {
        const permKey = '__e2e_notif_perm';
        if (!window.sessionStorage.getItem(permKey)) {
            window.sessionStorage.setItem(permKey, initial);
        }
        window.__e2eNotifRequestCount = 0;
        class FakeNotification {
            static get permission() {
                return window.sessionStorage.getItem(permKey) || initial;
            }
            static async requestPermission() {
                window.__e2eNotifRequestCount += 1;
                window.sessionStorage.setItem(permKey, next);
                return next;
            }
            close() {}
        }
        Object.defineProperty(window, 'Notification', {
            configurable: true,
            writable: true,
            value: FakeNotification,
        });
    }, { initial: initialPermission, next: nextPermission });
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'server',
        scenarioId: '57-settings-onboarding',
    });
    resetSettingsOnboardingState();
});

test.describe.serial('independent settings onboarding prompts', () => {
    test('first desktop boot prompts notification onboarding, persists incrementally via patch with toast, syncs User Settings, and does not re-prompt', async ({ browser }) => {
        const context = await browser.newContext();
        await installBrowserNotificationStub(context, { initialPermission: 'default', nextPermission: 'granted' });
        const page = await context.newPage();

        try {
            await awaitMainUI(page, server.baseURL);

            const dialog = notificationDialog(page);
            await expect(dialog).toBeVisible({ timeout: 20_000 });
            await expect(keepAliveDialog(page)).toHaveCount(0);

            const settingsSaveRequests = [];
            page.on('request', (req) => {
                const pathname = new URL(req.url()).pathname;
                if (pathname === '/api/settings/patch' || pathname === '/api/settings/save') {
                    settingsSaveRequests.push(pathname);
                }
            });
            const patchResponse = page.waitForResponse(
                res => new URL(res.url()).pathname === '/api/settings/patch' && res.status() === 200,
                { timeout: 10_000 },
            );

            await dialog.locator('[data-value="status"]').click();
            await expect(dialog.locator('[data-value="status"]')).toHaveAttribute('aria-checked', 'true');
            await dialog.locator('button.popup-btn.is-primary').click();
            await expect(dialog).toHaveCount(0, { timeout: 10_000 });
            await patchResponse;
            await expect(page.locator('#toast-container .toast-success')).toContainText('Notification settings saved.', { timeout: 10_000 });
            expect(settingsSaveRequests).toContain('/api/settings/patch');
            expect(settingsSaveRequests).not.toContain('/api/settings/save');

            await expect.poll(() => {
                const persisted = readUserSettings();
                return {
                    enabled: persisted.power_user.message_complete_notification,
                    mode: persisted.power_user.message_complete_notification_detail_mode,
                    completed: persisted.power_user.luker_onboarding_completed,
                };
            }).toMatchObject({
                enabled: true,
                mode: 'status',
                completed: expect.arrayContaining(['message_notification']),
            });

            await openUserSettingsDrawer(page);
            await selectUserSettingsCategory(page, 'notifications');
            await expect(page.locator('#message_complete_notification')).toBeChecked();
            await expect(page.locator('#message_complete_notification_detail_mode')).toHaveValue('status');

            // Reload on the same authorized browser -> no onboarding modal re-appears
            await reloadAndAwaitStartupOnboardingSettled(page);
            await expect(anySettingsOnboardingDialog(page)).toHaveCount(0);
        } finally {
            await context.close();
        }
    });

    test('switching to HarmonyOS, Android, and Mobile Web triggers only the new platform keep-alive prompt once each', async ({ browser }) => {
        // 1. HarmonyOS native shell (notifications already configured on account)
        const harmonyContext = await browser.newContext();
        await harmonyContext.addInitScript(() => {
            window.LukerHarmony = {
                setGenerationActive() {},
                notifyMessageFinished() {},
                setImmersiveModeEnabled() {},
                openExternalUrl() {},
            };
        });
        const harmonyPage = await harmonyContext.newPage();
        try {
            await awaitMainUI(harmonyPage, server.baseURL);
            const dialog = keepAliveDialog(harmonyPage);
            await expect(dialog).toBeVisible({ timeout: 20_000 });
            await expect(notificationDialog(harmonyPage)).toHaveCount(0);
            await expect(permissionDialog(harmonyPage)).toHaveCount(0);

            const harmonySaveRequests = [];
            harmonyPage.on('request', (req) => {
                const pathname = new URL(req.url()).pathname;
                if (pathname === '/api/settings/patch' || pathname === '/api/settings/save') {
                    harmonySaveRequests.push(pathname);
                }
            });
            const harmonyPatch = harmonyPage.waitForResponse(
                res => new URL(res.url()).pathname === '/api/settings/patch' && res.status() === 200,
                { timeout: 10_000 },
            );

            await dialog.locator('button.popup-btn.is-primary').click();
            await expect(dialog).toHaveCount(0, { timeout: 10_000 });
            await harmonyPatch;
            await expect(harmonyPage.locator('#toast-container .toast-success')).toContainText('Background keep-alive settings saved.', { timeout: 10_000 });
            expect(harmonySaveRequests).toContain('/api/settings/patch');
            expect(harmonySaveRequests).not.toContain('/api/settings/save');

            await expect.poll(() => readUserSettings().power_user).toMatchObject({
                luker_mobile_keep_alive_harmony_enabled: true,
                luker_onboarding_completed: expect.arrayContaining(['mobile_keep_alive:harmony']),
            });

            await openUserSettingsDrawer(harmonyPage);
            await selectUserSettingsCategory(harmonyPage, 'notifications');
            await expect(harmonyPage.locator('#luker_mobile_keep_alive')).toBeChecked();

            await reloadAndAwaitStartupOnboardingSettled(harmonyPage);
            await expect(anySettingsOnboardingDialog(harmonyPage)).toHaveCount(0);
        } finally {
            await harmonyContext.close();
        }

        // 2. Android native shell -> triggers keep-alive for Android only
        const androidContext = await browser.newContext();
        await androidContext.addInitScript(() => {
            window.__androidKeepAlive = false;
            window.LukerAndroid = {
                setBackgroundKeepAliveEnabled(enabled) { window.__androidKeepAlive = Boolean(enabled); },
                notifyMessageFinished() {},
            };
        });
        const androidPage = await androidContext.newPage();
        try {
            await awaitMainUI(androidPage, server.baseURL);
            const dialog = keepAliveDialog(androidPage);
            await expect(dialog).toBeVisible({ timeout: 20_000 });
            await expect(notificationDialog(androidPage)).toHaveCount(0);
            await expect(permissionDialog(androidPage)).toHaveCount(0);

            const androidPatch = androidPage.waitForResponse(
                res => new URL(res.url()).pathname === '/api/settings/patch' && res.status() === 200,
                { timeout: 10_000 },
            );
            await dialog.locator('button.popup-btn.is-primary').click();
            await expect(dialog).toHaveCount(0, { timeout: 10_000 });
            await androidPatch;

            await expect.poll(() => readUserSettings().power_user).toMatchObject({
                luker_mobile_keep_alive_android_enabled: true,
                luker_onboarding_completed: expect.arrayContaining(['mobile_keep_alive:android', 'mobile_keep_alive:harmony']),
            });
        } finally {
            await androidContext.close();
        }

        // 3. Mobile browser (Pixel 7, no native bridge) -> triggers web keep-alive only when notifications already granted
        const pixel = { ...devices['Pixel 7'] };
        delete pixel.defaultBrowserType;
        const mobileWebContext = await browser.newContext(pixel);
        await installBrowserNotificationStub(mobileWebContext, { initialPermission: 'granted', nextPermission: 'granted' });
        const mobileWebPage = await mobileWebContext.newPage();
        try {
            await awaitMainUI(mobileWebPage, server.baseURL);
            const dialog = keepAliveDialog(mobileWebPage);
            await expect(dialog).toBeVisible({ timeout: 20_000 });
            await expect(notificationDialog(mobileWebPage)).toHaveCount(0);
            await expect(permissionDialog(mobileWebPage)).toHaveCount(0);

            const mobilePatch = mobileWebPage.waitForResponse(
                res => new URL(res.url()).pathname === '/api/settings/patch' && res.status() === 200,
                { timeout: 10_000 },
            );
            await dialog.locator('[data-value="audio"]').click();
            await dialog.locator('button.popup-btn.is-primary').click();
            await expect(dialog).toHaveCount(0, { timeout: 10_000 });
            await mobilePatch;

            await expect.poll(() => readUserSettings().power_user).toMatchObject({
                luker_mobile_keep_alive_web_audio_enabled: true,
                luker_onboarding_completed: expect.arrayContaining(['mobile_keep_alive:web']),
            });

            await reloadAndAwaitStartupOnboardingSettled(mobileWebPage);
            await expect(anySettingsOnboardingDialog(mobileWebPage)).toHaveCount(0);
        } finally {
            await mobileWebContext.close();
        }
    });

    test('cross-device browser with pre-enabled notifications prompts lightweight permission dialog for dismiss and grant flows', async ({ browser }) => {
        // Flow A: dismiss on this device
        const dismissContext = await browser.newContext();
        await installBrowserNotificationStub(dismissContext, { initialPermission: 'default', nextPermission: 'granted' });
        const dismissPage = await dismissContext.newPage();
        try {
            await awaitMainUI(dismissPage, server.baseURL);
            const dialog = permissionDialog(dismissPage);
            await expect(dialog).toBeVisible({ timeout: 20_000 });
            await expect(notificationDialog(dismissPage)).toHaveCount(0);

            await dialog.locator('button.popup-btn.is-ghost').click();
            await expect(dialog).toHaveCount(0, { timeout: 10_000 });

            await reloadAndAwaitStartupOnboardingSettled(dismissPage);
            await expect(anySettingsOnboardingDialog(dismissPage)).toHaveCount(0);
        } finally {
            await dismissContext.close();
        }

        // Flow B: allow notifications on a fresh device
        const grantContext = await browser.newContext();
        await installBrowserNotificationStub(grantContext, { initialPermission: 'default', nextPermission: 'granted' });
        const grantPage = await grantContext.newPage();
        try {
            await awaitMainUI(grantPage, server.baseURL);
            const dialog = permissionDialog(grantPage);
            await expect(dialog).toBeVisible({ timeout: 20_000 });

            await dialog.locator('button.popup-btn.is-primary').click();
            await expect(dialog).toHaveCount(0, { timeout: 10_000 });
            const reqCount = await grantPage.evaluate(() => window.__e2eNotifRequestCount);
            expect(reqCount).toBe(1);

            await reloadAndAwaitStartupOnboardingSettled(grantPage);
            await expect(anySettingsOnboardingDialog(grantPage)).toHaveCount(0);
        } finally {
            await grantContext.close();
        }
    });
});
