// End-to-end verification for the post-update "What's New" modal:
// 1. Fresh install seeds lastSeenVersion and does NOT open the modal.
// 2. Multi-version upgrade renders the unified native popup modal with localized
//    multi-version changelog entries, adapts to host light theme, rewrites relative
//    docs links to https://luker.cups.moe/..., and persists ack across page reloads.
// 3. Multi-user mode with an unread critical announcement waits until the
//    critical announcement popup is dismissed before showing the update modal.

import { test, expect } from '../harness/playwright.js';
import path from 'node:path';
import storage from 'node-persist';

import { startServer } from '../harness/server.js';
import { markOnboarded } from './_lib/fixtures.js';
import { awaitMainUI, closeAnyOpenTopSettingsDrawer, openTopDrawer } from './_lib/page.js';
import { ANNOUNCEMENTS_STORAGE_KEY } from '../../src/announcements.js';

async function configureZhCnAndLightThemeViaUi(page) {
    // Select zh-cn via User Settings UI (the app writes localStorage and reloads).
    await openTopDrawer(page, 'user-settings-button');
    const reloaded = page.waitForEvent('load');
    await page.locator('#ui_language_select').selectOption('zh-cn');
    await reloaded;
    await page.waitForFunction(() => document.getElementById('preloader') === null && !!window.Luker?.getContext);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-cn');

    // Switch Lens host theme palette to Mist (light) through User Settings UI so native popups follow it.
    await openTopDrawer(page, 'user-settings-button');
    const mistBtn = page.locator('#theme-palette-strip .theme-palette-item[data-mode="mist"]');
    await expect(mistBtn).toBeVisible({ timeout: 10_000 });
    const paletteSaved = page.waitForResponse(
        res => (new URL(res.url()).pathname === '/api/settings/patch' || new URL(res.url()).pathname === '/api/settings/save')
            && res.request().method() === 'POST',
    );
    await mistBtn.click();
    await paletteSaved;
    await expect(page.locator('html')).toHaveAttribute('data-theme-palette', 'mist');
    await closeAnyOpenTopSettingsDrawer(page);
}

async function mutateUserStorage(dataRoot, mutator) {
    const store = storage.create({
        dir: path.join(dataRoot, '_storage'),
        ttl: false,
        expiredInterval: 0,
    });
    await store.init();
    await mutator(store);
}

test('fresh install stays silent; multi-version upgrade displays changelog, rewrites links, and persists ack', async ({ page, resources }) => {
    const server = await startServer({ scope: resources, batchKey: 'server', scenarioId: 'single-user-upgrade' });
    const { dataRoot } = server;
    markOnboarded({ dataRoot });

    try {
        // 1. Fresh install: seeded at boot, must not display modal.
        const freshCheck = page.waitForResponse(
            res => res.url().endsWith('/api/users/whats-new') && res.status() === 200,
        );
        await awaitMainUI(page, server.baseURL);
        const freshRes = await freshCheck;
        expect(await freshRes.json()).toEqual({ show: false });
        await expect(page.locator('dialog.popup.wn-dialog')).toHaveCount(0);

        // Configure zh-cn language and host Lens Mist light theme through real UI controls before upgrade.
        await configureZhCnAndLightThemeViaUi(page);

        // 2. Simulate upgrading from 2.6.0 to current version on restart.
        await server.stop();
        await mutateUserStorage(dataRoot, async (store) => {
            const user = await store.getItem('user:default-user');
            expect(user).toBeTruthy();
            user.lastSeenVersion = '2.6.0';
            user.lastSeenRevision = '111111111';
            await store.setItem('user:default-user', user);
        });
        await server.restart();

        await awaitMainUI(page, server.baseURL);

        const dialog = page.locator('dialog.popup.popup--flush.wn-dialog');
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('html')).toHaveAttribute('data-theme-palette', 'mist');
        const dialogTitle = (await dialog.locator('.popup-title').textContent()) || '';
        expect(dialogTitle).toMatch(/Luker v/);
        expect(dialogTitle).toMatch(/[\u4e00-\u9fff]/);
        await expect(dialog.locator('.wn-range-pill')).toContainText('v2.6.0 → v');

        // Verify whats-new.css width (620px desktop dialog).
        const desktopDialogWidth = await dialog.evaluate(el => Math.round(el.getBoundingClientRect().width));
        expect(desktopDialogWidth).toBeGreaterThanOrEqual(600);

        // Verify light-theme inline <code> color is dark readable text derived from host Lens Mist ink.
        const codeColor = await dialog.locator('.wn-md code').first().evaluate((el) => {
            const style = getComputedStyle(el);
            return style.color;
        });
        expect(codeColor).toBe('rgb(30, 41, 59)');

        const versionText = await dialog.locator('.wn-body').textContent();
        expect(versionText).toContain('v2.8.0');
        expect(versionText).toContain('v2.7.0');
        expect(versionText).not.toContain('v2.6.0');
        expect(versionText).not.toContain('<span v-pre>');

        const docLink = dialog.locator('.wn-body a[href="https://luker.cups.moe/zh-CN/features/workbench"]');
        expect(await docLink.count()).toBeGreaterThanOrEqual(1);
        await expect(dialog.locator('a.wn-changelog-link')).toHaveAttribute('href', 'https://luker.cups.moe/zh-CN/changelog');

        // 3. Click real "知道了" button and verify ack persists across reload.
        const ackPromise = page.waitForResponse(
            res => res.url().endsWith('/api/users/whats-new/ack') && res.status() === 204,
        );
        await dialog.locator('button.popup-btn.is-primary').click();
        await ackPromise;
        await expect(dialog).toHaveCount(0);

        const postReloadCheck = page.waitForResponse(
            res => res.url().endsWith('/api/users/whats-new') && res.status() === 200,
        );
        await awaitMainUI(page, server.baseURL);
        expect(await (await postReloadCheck).json()).toEqual({ show: false });
        await expect(page.locator('dialog.popup.wn-dialog')).toHaveCount(0);
    } finally {
        await server.stop();
    }
});

test('multi-user mode waits for unread critical announcement before displaying What\'s New modal', async ({ page, resources }) => {
    const server = await startServer({
        scope: resources,
        batchKey: 'server',
        scenarioId: 'multi-user-announcement-order',
        extraConfig: { enableUserAccounts: true },
    });
    const { dataRoot } = server;
    markOnboarded({ dataRoot });

    try {
        await server.stop();
        await mutateUserStorage(dataRoot, async (store) => {
            const user = await store.getItem('user:default-user');
            expect(user).toBeTruthy();
            user.lastSeenVersion = '2.8.0';
            user.lastSeenRevision = '111111111';
            user.readAnnouncementIds = [];
            await store.setItem('user:default-user', user);
            await store.setItem(ANNOUNCEMENTS_STORAGE_KEY, {
                items: [{
                    id: 'ann-critical-1',
                    level: 'critical',
                    title: 'Scheduled Maintenance',
                    body: 'Please finish saving your chats.',
                    createdAt: Date.now(),
                    createdBy: 'default-user',
                }],
            });
        });

        await server.restart();

        await awaitMainUI(page, server.baseURL);

        // Critical announcement popup must appear first; What's New must NOT stack over it.
        const announcementItem = page.locator('.announcement-item[data-id="ann-critical-1"]');
        await expect(announcementItem).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('dialog.popup.wn-dialog')).toHaveCount(0);

        // Dismiss the critical announcement popup -> What's New appears immediately after.
        await page.locator('.popup-button-ok').click();
        await expect(announcementItem).toHaveCount(0);

        const dialog = page.locator('dialog.popup.wn-dialog');
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await expect(dialog.locator('.wn-range-pill')).toContainText('v2.8.0 → v');

        const ackPromise = page.waitForResponse(
            res => res.url().endsWith('/api/users/whats-new/ack') && res.status() === 204,
        );
        await dialog.locator('button.popup-btn.is-primary').click();
        await ackPromise;
        await expect(dialog).toHaveCount(0);
    } finally {
        await server.stop();
    }
});

test('announcements fetch failure still resolves gate and allows What\'s New modal to appear', async ({ page, resources }) => {
    const server = await startServer({
        scope: resources,
        batchKey: 'server',
        scenarioId: 'announcements-fail-whats-new',
        extraConfig: { enableUserAccounts: true },
    });
    const { dataRoot } = server;
    markOnboarded({ dataRoot });

    try {
        await server.stop();
        await mutateUserStorage(dataRoot, async (store) => {
            const user = await store.getItem('user:default-user');
            expect(user).toBeTruthy();
            user.lastSeenVersion = '2.8.0';
            user.lastSeenRevision = '111111111';
            await store.setItem('user:default-user', user);
        });

        await server.restart();

        // Simulate announcements backend failure: real announcements.js must still resolve its gate.
        await page.route('**/api/users/announcements/me/list', route => route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'simulated failure' }),
        }));
        await awaitMainUI(page, server.baseURL);

        const dialog = page.locator('dialog.popup.wn-dialog');
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await dialog.locator('button.popup-btn.is-primary').click();
        await expect(dialog).toHaveCount(0);
    } finally {
        await server.stop();
    }
});

test('mobile viewport keeps What\'s New modal within viewport, sits in top layer above Workbench pill, and scrolls cleanly', async ({ page, resources }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const server = await startServer({ scope: resources, batchKey: 'server', scenarioId: 'mobile-whats-new-layout' });
    const { dataRoot } = server;
    markOnboarded({ dataRoot });

    try {
        await awaitMainUI(page, server.baseURL);
        await configureZhCnAndLightThemeViaUi(page);

        await server.stop();
        await mutateUserStorage(dataRoot, async (store) => {
            const user = await store.getItem('user:default-user');
            expect(user).toBeTruthy();
            user.lastSeenVersion = '2.6.0';
            user.lastSeenRevision = '111111111';
            await store.setItem('user:default-user', user);
        });
        await server.restart();

        await awaitMainUI(page, server.baseURL);

        const dialog = page.locator('dialog.popup.popup--flush.wn-dialog');
        await expect(dialog).toBeVisible({ timeout: 15_000 });

        const metrics = await page.evaluate(() => {
            const vpW = window.innerWidth;
            const vpH = window.innerHeight;
            const dlg = document.querySelector('dialog.popup.wn-dialog');
            const head = dlg?.querySelector('.wn-head');
            const body = dlg?.querySelector('.wn-body');
            const foot = dlg?.querySelector('.wn-foot');
            const closeBtn = dlg?.querySelector('.wn-head .popup-ibtn');
            const gotItBtn = dlg?.querySelector('.wn-foot button.popup-btn.is-primary');
            const rect = (el) => {
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return {
                    top: Math.round(r.top),
                    left: Math.round(r.left),
                    right: Math.round(r.right),
                    bottom: Math.round(r.bottom),
                    width: Math.round(r.width),
                    height: Math.round(r.height),
                };
            };
            const closeRect = closeBtn?.getBoundingClientRect();
            const gotItRect = gotItBtn?.getBoundingClientRect();
            const hitClose = closeRect
                ? document.elementFromPoint(closeRect.left + closeRect.width / 2, closeRect.top + closeRect.height / 2)
                : null;
            const hitGotIt = gotItRect
                ? document.elementFromPoint(gotItRect.left + gotItRect.width / 2, gotItRect.top + gotItRect.height / 2)
                : null;
            return {
                vpW,
                vpH,
                isTopLayerModal: Boolean(dlg?.matches(':modal')),
                dialog: rect(dlg),
                head: rect(head),
                body: rect(body),
                foot: rect(foot),
                bodyScrollHeight: body?.scrollHeight ?? 0,
                bodyClientHeight: body?.clientHeight ?? 0,
                bodyTouchAction: body ? getComputedStyle(body).touchAction : '',
                bodyOverscroll: body ? getComputedStyle(body).overscrollBehaviorY : '',
                closeHitInsideClose: Boolean(hitClose && closeBtn?.contains(hitClose)),
                gotItHitInsideGotIt: Boolean(hitGotIt && gotItBtn?.contains(hitGotIt)),
                activeIsPrimaryBtn: document.activeElement === gotItBtn,
            };
        });

        // 1. Native <dialog> must open in browser Top Layer (automatically above Workbench layer & pill).
        expect(metrics.isTopLayerModal).toBe(true);

        // 2. Dialog, header, body, and footer must sit strictly within the viewport with zero clipping.
        expect(metrics.dialog.top).toBeGreaterThanOrEqual(8);
        expect(metrics.dialog.left).toBeGreaterThanOrEqual(8);
        expect(metrics.dialog.right).toBeLessThanOrEqual(metrics.vpW - 8);
        expect(metrics.dialog.bottom).toBeLessThanOrEqual(metrics.vpH - 8);
        expect(metrics.head.top).toBeGreaterThanOrEqual(metrics.dialog.top);
        expect(metrics.head.height).toBeGreaterThanOrEqual(40);
        expect(metrics.foot.bottom).toBeLessThanOrEqual(metrics.dialog.bottom);
        expect(metrics.foot.height).toBeGreaterThanOrEqual(48);
        expect(metrics.closeHitInsideClose).toBe(true);
        expect(metrics.gotItHitInsideGotIt).toBe(true);

        // 3. Multi-version changelog body overflows and scrolls cleanly inside the dialog without moving header/footer.
        expect(metrics.bodyScrollHeight).toBeGreaterThan(metrics.bodyClientHeight);
        expect(metrics.bodyTouchAction).toContain('pan-y');
        expect(metrics.bodyOverscroll).toBe('contain');
        const bodyBox = await dialog.locator('.wn-body').boundingBox();
        expect(bodyBox).not.toBeNull();
        await page.mouse.move(bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height / 2);
        await page.mouse.wheel(0, 240);
        await expect.poll(() => page.evaluate(() => document.querySelector('.wn-body')?.scrollTop ?? 0)).toBeGreaterThan(0);

        // 4. Initial focus does not paint a stray ring on the primary button.
        expect(metrics.activeIsPrimaryBtn).toBe(false);

        // 5. Real dismiss via close button works cleanly on mobile.
        const ackPromise = page.waitForResponse(
            res => res.url().endsWith('/api/users/whats-new/ack') && res.status() === 204,
        );
        await dialog.locator('.wn-head .popup-ibtn').click();
        await ackPromise;
        await expect(dialog).toHaveCount(0);
    } finally {
        await server.stop();
    }
});
