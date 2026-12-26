// Consolidated E2E suite for settings panel persistence across restarts,
// UI language switching (i18n), and multi-user announcements broadcast/dismiss.

import { request as pwRequest } from '@playwright/test';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait, selectUserSettingsCategory } from '../_lib/page.js';

const PANEL_TOGGLES = [
    {
        panel: 'User Settings (UI behaviour)',
        toggleId: 'messageTimestampsEnabled',
        drawerButtonId: 'user-settings-button',
        userSettingsCategory: 'chat',
    },
    {
        panel: 'Power User (auto-load chat)',
        toggleId: 'auto-load-chat-checkbox',
        drawerButtonId: 'user-settings-button',
        userSettingsCategory: 'chat',
    },
    {
        panel: 'AI Response Formatting (Trim Incomplete Sentences)',
        toggleId: 'trim_sentences_checkbox',
        drawerButtonId: 'advanced-formatting-button',
    },
    {
        panel: 'AI Response Formatting (Trim Spaces)',
        toggleId: 'trim_spaces',
        drawerButtonId: 'advanced-formatting-button',
    },
];

async function ensureDrawerOpen(page, drawerButtonId, userSettingsCategory = null) {
    const button = page.locator(`#${drawerButtonId}`);
    await button.waitFor({ state: 'attached', timeout: 5000 });
    const closed = await page.locator(`#${drawerButtonId} .drawer-icon.closedIcon`).count();
    if (closed > 0) {
        await page.locator(`#${drawerButtonId} .drawer-toggle`).click();
        await page.waitForFunction((id) => {
            const icon = document.querySelector(`#${id} .drawer-icon`);
            return icon && icon.classList.contains('openIcon');
        }, drawerButtonId, { timeout: 5000 }).catch(() => {});
    }
    if (userSettingsCategory) {
        await selectUserSettingsCategory(page, userSettingsCategory);
    }
}

async function drawerTitles(page) {
    return page.evaluate(() => {
        const personaBtn = document.querySelector('#persona-management-button .drawer-icon');
        const userBtn = document.querySelector('#user-settings-button .drawer-icon');
        const charBtn = document.querySelector('#rightNavDrawerIcon');
        return {
            persona: personaBtn?.getAttribute('title') ?? '',
            user: userBtn?.getAttribute('title') ?? '',
            character: charBtn?.getAttribute('title') ?? '',
            lang: document.documentElement.lang || '',
            stored: localStorage.getItem('language') || '',
        };
    });
}

async function setLanguageViaDropdownAndReload(page, code) {
    const closed = await page.locator('#user-settings-button .drawer-icon.closedIcon').count();
    if (closed > 0) {
        await page.locator('#user-settings-button .drawer-toggle').click();
        await page.waitForFunction(() => {
            const icon = document.querySelector('#user-settings-button .drawer-icon');
            return icon && icon.classList.contains('openIcon');
        }, { timeout: 5000 }).catch(() => {});
    }

    const sel = page.locator('#ui_language_select');
    await sel.waitFor({ state: 'visible', timeout: 10_000 });
    await sel.scrollIntoViewIfNeeded().catch(() => {});

    if (code === '') {
        await sel.selectOption({ value: '' });
    } else {
        await sel.selectOption({ value: code });
    }

    await page.waitForFunction(() => document.getElementById('preloader') === null, { timeout: 60_000 });
    await page.waitForFunction(() => !!window.Luker?.getContext, { timeout: 30_000 });
}

async function newSession(baseURL) {
    const ctx = await pwRequest.newContext({ baseURL });
    const csrf = await ctx.get('/csrf-token');
    expect(csrf.ok()).toBe(true);
    const { token } = await csrf.json();
    return {
        ctx,
        token,
        post: (url, body, hdr = {}) => ctx.post(url, {
            data: body ?? {},
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token, ...hdr },
        }),
        async dispose() { await ctx.dispose(); },
    };
}

test.describe.serial('#102 — each major settings panel persists across restart (real check/uncheck)', () => {
    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'personas/settings-persist' });
        mock = await startMockLLM({ scriptedReplies: [] });
        server = await startServer({ scope, batchKey: 'personas', scenarioId: 'settings-persist' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    for (const tc of PANEL_TOGGLES) {
        test(`${tc.panel}: #${tc.toggleId} survives restart`, async ({ page }) => {
            await awaitMainUI(page, server.baseURL);

            await ensureDrawerOpen(page, tc.drawerButtonId, tc.userSettingsCategory);

            const cb = page.locator(`#${tc.toggleId}`);
            const exists = await cb.count();
            expect(exists, `toggle #${tc.toggleId} must exist in ${tc.panel} — selector drift is a real regression`).toBeGreaterThan(0);

            await cb.scrollIntoViewIfNeeded().catch(() => {});

            const before = await cb.isChecked().catch(() => null);
            expect(before, `#${tc.toggleId} should be a real checkbox`).not.toBeNull();

            if (before) {
                await cb.uncheck();
            } else {
                await cb.check();
            }
            const desired = !before;

            await page.waitForTimeout(1200);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            await ensureDrawerOpen(page, tc.drawerButtonId, tc.userSettingsCategory);

            const after = await page.locator(`#${tc.toggleId}`).isChecked().catch(() => null);
            expect(after, `#${tc.toggleId} did not persist across restart`).toBe(desired);
        });
    }
});

test.describe('#103 — i18n language switch via real dropdown persists and labels translate', () => {
    test('zh-CN -> zh-TW -> en cycles with persistence + label assertions', async ({ page, resources }) => {
        const mock = await startMockLLM({ scriptedReplies: [] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'personas', scenarioId: 'i18n-switch' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);

            await setLanguageViaDropdownAndReload(page, 'zh-cn');
            let titles = await drawerTitles(page);
            expect(titles.stored).toBe('zh-cn');
            expect(titles.lang).toBe('zh-cn');
            expect(titles.persona, `persona title not localized to zh-CN; got "${titles.persona}"`).toBe('用户设定管理');
            expect(titles.user, `user-settings title not localized to zh-CN; got "${titles.user}"`).toBe('用户设置');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            titles = await drawerTitles(page);
            expect(titles.stored).toBe('zh-cn');
            expect(titles.persona).toBe('用户设定管理');

            await setLanguageViaDropdownAndReload(page, 'en');
            titles = await drawerTitles(page);
            expect(titles.stored).toBe('en');
            expect(titles.persona).toBe('Persona Management');
            expect(titles.user).toBe('User Settings');

            await setLanguageViaDropdownAndReload(page, 'zh-tw');
            titles = await drawerTitles(page);
            expect(titles.stored).toBe('zh-tw');
            expect(titles.persona, `persona title not localized to zh-TW; got "${titles.persona}"`).toBe('使用者角色管理');
            expect(titles.user, `user-settings title not localized to zh-TW; got "${titles.user}"`).toBe('使用者設定');
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#106 — announcements broadcast and dismiss flow', () => {
    test('admin posts; user sees banner once; dismiss keeps it dismissed across reload', async ({ page, context, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'personas',
            scenarioId: 'announcements',
            extraConfig: { enableUserAccounts: true },
        });

        const admin = await newSession(server.baseURL);
        let announcementId = '';
        try {
            const login = await admin.post('/api/users/login', { handle: 'default-user', password: '' });
            expect(login.ok()).toBe(true);

            const create = await admin.post('/api/users/create', { handle: 'alice', name: 'Alice', password: 'pw' });
            expect(create.ok(), `create alice failed (${create.status()})`).toBe(true);
            markOnboarded({ dataRoot: server.dataRoot, handle: 'alice' });

            const annc = await admin.post('/api/users/announcements/create', {
                level: 'warning',
                title: 'Reef wall maintenance window',
                body: 'The Bryn reef survey will be paused at moonrise for the lantern overhaul.',
            });
            expect(annc.ok(), `admin announcements/create failed (${annc.status()})`).toBe(true);
            const { item } = await annc.json();
            announcementId = item?.id;
            expect(announcementId).toBeTruthy();
        } finally {
            await admin.dispose();
        }

        const aliceCsrf = await context.request.get(server.baseURL + '/csrf-token');
        expect(aliceCsrf.ok()).toBe(true);
        const { token: aliceToken } = await aliceCsrf.json();
        const aliceLogin = await context.request.post(server.baseURL + '/api/users/login', {
            data: { handle: 'alice', password: 'pw' },
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': aliceToken },
        });
        expect(aliceLogin.ok(), `alice login (browser context) failed (${aliceLogin.status()})`).toBe(true);

        const meList = await context.request.post(server.baseURL + '/api/users/announcements/me/list', {
            data: {},
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': aliceToken },
        });
        expect(meList.ok(), `me/list as alice failed (${meList.status()})`).toBe(true);
        const meBody = await meList.json();
        expect(Array.isArray(meBody.items)).toBe(true);
        expect(meBody.multiUser).toBe(true);
        expect(meBody.items.some(i => i.id === announcementId)).toBe(true);

        await page.goto(server.baseURL + '/');
        await page.waitForFunction('document.getElementById("preloader") === null', { timeout: 60_000 });
        await page.waitForFunction(() => !!window.Luker?.getContext, { timeout: 30_000 });

        const banner = page.locator('#announcement-banner');
        await banner.waitFor({ state: 'visible', timeout: 15_000 });
        const titleText = await banner.locator('.announcement-banner-title').textContent();
        expect(titleText).toContain('Reef wall maintenance window');

        await banner.locator('.announcement-banner-dismiss').click();
        await banner.waitFor({ state: 'hidden', timeout: 5_000 });

        await page.goto(server.baseURL + '/');
        await page.waitForFunction('document.getElementById("preloader") === null', { timeout: 60_000 });
        await page.waitForFunction(() => !!window.Luker?.getContext, { timeout: 30_000 });

        await page.waitForTimeout(2_000);
        const stillGone = page.locator('#announcement-banner');
        await expect(stillGone, 'dismissed announcement banner should NOT reappear after reload').toHaveCount(0);

        const badgeText = await page.evaluate(() => {
            const el = document.getElementById('announcement-bell-badge');
            return el ? el.textContent : null;
        });
        if (badgeText !== null && badgeText !== '') {
            throw new Error(`bell badge should be empty after dismiss; got "${badgeText}"`);
        }
    });
});
