// Regression test: tapping Quick Reply buttons on mobile keeps #send_textarea
// focused when the user was already typing in the composer (so the virtual
// keyboard stays open), while still suppressing unsolicited programmatic focus
// when #send_textarea was not focused.

import { devices } from '@playwright/test';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({ scope, batchKey: 'regression', scenarioId: 'mobile-quick-reply-focus' });
    markOnboarded({ dataRoot: server.dataRoot });
});

async function setupQuickReplies(page) {
    await awaitMainUI(page, server.baseURL);
    await page.waitForFunction(() => !!globalThis.quickReplyApi, { timeout: 10_000 });

    await page.evaluate(async () => {
        const api = globalThis.quickReplyApi;
        api.settings.isEnabled = true;

        const insertSetName = 'mobile-focus-insert';
        if (!api.getSetByName(insertSetName)) {
            await api.createSet(insertSetName, { disableSend: true, placeBeforeInput: false, injectInput: true });
            api.createQuickReply(insertSetName, 'ActionTag', {
                icon: '',
                showLabel: true,
                message: '（轻轻颔首）',
                title: 'Insert action tag',
            });
            api.addGlobalSet(insertSetName, true);
        }

        const slashSetName = 'mobile-focus-slash';
        if (!api.getSetByName(slashSetName)) {
            await api.createSet(slashSetName, { disableSend: false, placeBeforeInput: false, injectInput: false });
            api.createQuickReply(slashSetName, 'FillDraft', {
                icon: '',
                showLabel: true,
                message: '/setinput 我先把地图摊在桌上。',
                title: 'Fill draft via slash command',
            });
            api.addGlobalSet(slashSetName, true);
        }

        await api.settings.save();
    });

    const actionBtn = page.locator('#qr--bar .qr--button', {
        has: page.locator('.qr--button-label', { hasText: 'ActionTag' }),
    }).first();
    const slashBtn = page.locator('#qr--bar .qr--button', {
        has: page.locator('.qr--button-label', { hasText: 'FillDraft' }),
    }).first();

    await actionBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await slashBtn.waitFor({ state: 'visible', timeout: 10_000 });

    return {
        input: page.locator('#send_textarea'),
        actionBtn,
        slashBtn,
    };
}

function registerMobileFocusSuite(label, deviceUseOptions) {
    test.describe(label, () => {
        test.use(deviceUseOptions);

        test('tapping Quick Reply buttons while #send_textarea is focused preserves focus', async ({ page }) => {
            const { input, actionBtn, slashBtn } = await setupQuickReplies(page);

            await input.tap();
            await expect(input).toBeFocused();
            await page.keyboard.insertText('好吧');
            await expect(input).toHaveValue('好吧');

            // Plain-text Quick Reply (disableSend: true, injectInput: true).
            await actionBtn.tap();
            await expect(input).toHaveValue(/好吧\s+（轻轻颔首）/);
            await expect(input).toBeFocused();

            // Slash-command Quick Reply (/setinput).
            await slashBtn.tap();
            await expect(input).toHaveValue('我先把地图摊在桌上。');
            await expect(input).toBeFocused();

            // Tapping outside composer/QR still blurs #send_textarea normally.
            await page.locator('#chat').tap({ position: { x: 20, y: 20 } });
            await expect(input).not.toBeFocused();
        });

        test('tapping Quick Reply when #send_textarea is not focused does not auto-focus it', async ({ page }) => {
            const { input, actionBtn } = await setupQuickReplies(page);

            await page.locator('#chat').tap({ position: { x: 20, y: 20 } });
            await expect(input).not.toBeFocused();

            // Unsolicited programmatic focus remains blocked on mobile.
            await input.evaluate(el => el.focus());
            await expect(input).not.toBeFocused();

            // Tapping a Quick Reply while unfocused inserts text without popping up the keyboard.
            await actionBtn.tap();
            await expect(input).toHaveValue(/（轻轻颔首）/);
            await expect(input).not.toBeFocused();
        });
    });
}

registerMobileFocusSuite('Android mobile Quick Reply focus', {
    viewport: devices['Pixel 7'].viewport,
    userAgent: devices['Pixel 7'].userAgent,
    isMobile: true,
    hasTouch: true,
});

registerMobileFocusSuite('iPhone mobile Quick Reply focus', {
    viewport: devices['iPhone 13'].viewport,
    userAgent: devices['iPhone 13'].userAgent,
    isMobile: true,
    hasTouch: true,
});
