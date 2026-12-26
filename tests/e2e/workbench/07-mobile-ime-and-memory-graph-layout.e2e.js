// tests/e2e/workbench/07-mobile-ime-and-memory-graph-layout.e2e.js
//
// Real-browser regression coverage for:
//   1. Mobile Memory Graph full-height flex layout (Timeline, Search -> Details
//      inspector, Create modal containment, and Settings Enabled switch visible
//      and interactive without sticky-bar occlusion).
//   2. Mobile AI Iteration under IME viewport shrinkage (412x915 -> 412x360 -> 412x915)
//      and mid-width split window (680x380): zero pane/text overlap, composer
//      input + send stay visible and usable, and preferred mobile window height
//      restores when the keyboard closes.

import { test, expect } from '../../harness/playwright.js';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, selectCharacterByName, sendMessageAndAwaitReply } from '../_lib/page.js';
import { writeEmbeddedCharacter, disableTagImportPopup } from '../character/_helpers.js';
import { openWorkbench, switchWorkbenchTab } from '../_lib/ui-workbench.js';
import { importMgGraph, setMgSettings } from '../_lib/ui-mg-varops.js';

let server, mock, importPath;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({
        scriptedReplies: ['*Ash sketches the lighthouse bearing onto the vellum.* "Safe harbor lies north."'],
    });
    server = await startServer({
        scope,
        batchKey: 'workbench',
        scenarioId: '07-mobile-ime-mg-layout',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    disableTagImportPopup({ dataRoot: server.dataRoot });
    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: 'ash-mobile-layout.png',
    });

    const tmpDir = (await scope.directory('wb-mobile-mg')).path;
    importPath = resolve(tmpDir, 'seed-graph.json');
    writeFileSync(importPath, JSON.stringify({
        version: 2,
        nodeSeq: 3,
        seqCounter: 3,
        appliedSeqTo: 3,
        loggedSeqTo: 3,
        nodes: {
            n_1: {
                id: 'n_1', type: 'event', level: 'semantic',
                title: 'Harbor lantern signal spotted', parentId: '', childrenIds: [],
                fields: { summary: 'Time: Dusk\nPlace: North Pier\n\nAsh recorded the harbor beacon bearing.' },
                seqTo: 1,
            },
            n_2: {
                id: 'n_2', type: 'character_sheet', level: 'semantic',
                title: 'Ash the Cartographer', parentId: '', childrenIds: [],
                fields: { title: 'Ash the Cartographer', identity: 'Surveyor of northern coastal routes.' },
                seqTo: 2,
            },
            n_3: {
                id: 'n_3', type: 'location_state', level: 'semantic',
                title: 'North Pier', parentId: '', childrenIds: [],
                fields: { title: 'North Pier', state: 'Beacon lit and fog clearing.' },
                seqTo: 3,
            },
        },
        edges: [
            { from: 'n_1', to: 'n_2', type: 'involved_in' },
            { from: 'n_1', to: 'n_3', type: 'occurred_at' },
        ],
    }, null, 2));
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('Mobile Workbench IME & Memory Graph layout', () => {
    test.setTimeout(180_000);

    test('Memory Graph maintains full flex height on mobile across Timeline, Search/Details, Create modal, and Settings', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');
        await setMgSettings(page, { enabled: true, autoExtractionEnabled: false }, { closeAfter: true });
        await sendMessageAndAwaitReply(page, 'Mark the northern harbor light on the chart.');
        await importMgGraph(page, importPath, { mode: 'bind-latest', closeAfter: true });

        await page.setViewportSize({ width: 412, height: 915 });
        const win = await openWorkbench(page, { via: 'wand' });
        await switchWorkbenchTab(page, 'ws:memory');

        const lens = win.locator('.mlens');
        await expect(lens).toBeVisible();
        await expect(lens).toHaveClass(/\bis-compact\b/);

        // Switch to Timeline tab and verify the flex height chain is definite without relying on display:block height:100%
        const timelineTab = lens.locator('.ml-viewswitch .lw-seg-btn').nth(1);
        await timelineTab.click();
        await expect(lens.locator('.ml-tl-card[data-id="n_1"]')).toBeVisible();

        const heightChain = await page.evaluate(() => {
            const main = document.querySelector('.wbench .wb-main.is-flush');
            const host = document.querySelector('.wbench .wb-ws-host');
            const mlens = document.querySelector('.wbench .mlens');
            const body = document.querySelector('.wbench .ml-body');
            const stage = document.querySelector('.wbench .ml-stage');
            const view = document.querySelector('.wbench .ml-view[data-view="timeline"]');
            // Verify flex fills even if percentage height on host/mlens were ignored (older WebView behavior)
            const prevHostH = host.style.height;
            const prevMlensH = mlens.style.height;
            host.style.height = 'auto';
            mlens.style.height = 'auto';
            const withoutPct = {
                hostH: Math.round(host.getBoundingClientRect().height),
                mlensH: Math.round(mlens.getBoundingClientRect().height),
                bodyH: Math.round(body.getBoundingClientRect().height),
                viewH: Math.round(view.getBoundingClientRect().height),
            };
            host.style.height = prevHostH;
            mlens.style.height = prevMlensH;
            return {
                mainDisplay: getComputedStyle(main).display,
                stageDisplay: getComputedStyle(stage).display,
                viewPosition: getComputedStyle(view).position,
                bodyH: Math.round(body.getBoundingClientRect().height),
                viewH: Math.round(view.getBoundingClientRect().height),
                withoutPct,
            };
        });
        expect(heightChain.mainDisplay).toBe('flex');
        expect(heightChain.stageDisplay).toBe('flex');
        expect(heightChain.viewPosition).toBe('static');
        expect(heightChain.bodyH).toBeGreaterThan(220);
        expect(heightChain.viewH).toBeGreaterThan(220);
        expect(heightChain.withoutPct.bodyH).toBeGreaterThan(220);
        expect(heightChain.withoutPct.viewH).toBeGreaterThan(220);

        // Search -> pick node -> open Details inspector: must render with real height, not blank
        await lens.locator('.ml-bottomnav .ml-bn-btn').nth(1).click();
        const paletteInput = lens.locator('.ml-palette-input');
        await expect(paletteInput).toBeVisible();
        await paletteInput.fill('Harbor');
        await lens.locator('.ml-palette-item[role="option"]').filter({ hasText: 'Harbor lantern signal spotted' }).first().click();

        await lens.locator('.ml-bottomnav .ml-bn-btn').nth(2).click();
        const inspector = lens.locator('.ml-inspector');
        await expect(inspector).toBeVisible();
        await expect(inspector.locator('.ml-insp-title')).toHaveText('Harbor lantern signal spotted');
        const inspH = await inspector.evaluate(el => Math.round(el.getBoundingClientRect().height));
        expect(inspH).toBeGreaterThan(150);
        // Close inspector drawer via scrim
        await lens.locator('.ml-scrim').click({ position: { x: 10, y: 10 } });
        await expect(inspector).toBeHidden();

        // Tap "+" (New memory): modal must stay fully inside .mlens (not clipped at the top)
        await lens.locator('.ml-topbar-right button[aria-label="New memory"], .ml-topbar-right button[aria-label="新建记忆"], .ml-topbar-right button[aria-label="新增記憶"]').click();
        const modal = lens.locator('.ml-schema-modal');
        await expect(modal).toBeVisible();
        const modalBounds = await lens.evaluate((el) => {
            const lr = el.getBoundingClientRect();
            const dialog = el.querySelector('.ml-schema-modal');
            const dr = dialog.getBoundingClientRect();
            const head = dialog.querySelector('.ml-dialog-head').getBoundingClientRect();
            return {
                topInside: dr.top >= lr.top - 1,
                bottomInside: dr.bottom <= lr.bottom + 1,
                headVisible: head.height > 20 && head.top >= lr.top - 1,
            };
        });
        expect(modalBounds).toEqual({ topInside: true, bottomInside: true, headVisible: true });
        await modal.locator('.ml-schema-modal-foot button').first().click();
        await expect(modal).toBeHidden();

        // Switch to Settings tab: Enabled switch must be visible, unobstructed by sticky bar, and toggleable
        const settingsTab = lens.locator('.ml-viewswitch .lw-seg-btn').nth(4);
        await settingsTab.click();
        const settingsView = lens.locator('.ml-settings');
        await expect(settingsView).toBeVisible();
        const enabledSwitch = settingsView.locator('[data-field-key="enabled"]').first();
        await enabledSwitch.scrollIntoViewIfNeeded();
        await expect(enabledSwitch).toBeVisible();

        const settingsGeom = await settingsView.evaluate((el) => {
            const sr = el.getBoundingClientRect();
            const sw = el.querySelector('[data-field-key="enabled"]').getBoundingClientRect();
            const sticky = el.querySelector('.ml-settings-sticky');
            const stickyPos = sticky ? getComputedStyle(sticky).position : '';
            const stickyRect = sticky ? sticky.getBoundingClientRect() : null;
            return {
                settingsH: Math.round(sr.height),
                switchInside: sw.top >= sr.top - 1 && sw.bottom <= sr.bottom + 1,
                stickyPos,
                stickyCoversSwitch: Boolean(stickyRect && stickyRect.top < sw.bottom && stickyRect.bottom > sw.top),
            };
        });
        expect(settingsGeom.settingsH).toBeGreaterThan(220);
        expect(settingsGeom.switchInside).toBe(true);
        expect(settingsGeom.stickyPos).toBe('static');
        expect(settingsGeom.stickyCoversSwitch).toBe(false);

        // Toggle Memory Graph off and back on cleanly
        await expect(enabledSwitch).toHaveAttribute('aria-checked', 'true');
        await enabledSwitch.click();
        await expect(enabledSwitch).toHaveAttribute('aria-checked', 'false');
        await enabledSwitch.click();
        await expect(enabledSwitch).toHaveAttribute('aria-checked', 'true');
    });

    test('AI Assistant stays non-overlapping and keeps composer usable on mobile IME shrink and mid-width screens', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');

        await page.setViewportSize({ width: 412, height: 915 });
        const win = await openWorkbench(page, { via: 'wand' });
        await switchWorkbenchTab(page, 'ask');
        const input = win.locator('.wb-chat .wb-input');
        await expect(input).toBeVisible();

        // 1. Normal mobile height (412x915): header stays compact, side context drawer is collapsed, no overlap
        const beforeIme = await page.evaluate(() => {
            const winR = document.querySelector('.wbench .wb-win').getBoundingClientRect();
            const headR = document.querySelector('.wbench .wb-chat-head').getBoundingClientRect();
            const side = document.querySelector('.wbench .wb-side');
            return {
                winH: Math.round(winR.height),
                headH: Math.round(headR.height),
                sideOpen: Boolean(side?.classList.contains('is-open')),
            };
        });
        expect(beforeIme.winH).toBeGreaterThanOrEqual(500);
        expect(beforeIme.headH).toBeLessThanOrEqual(96);
        expect(beforeIme.sideOpen).toBe(false);

        // 2. Simulate Android IME opening: focus input and shrink viewport height to 360px
        await input.click();
        await page.setViewportSize({ width: 412, height: 360 });
        await expect(page.locator('.wbench')).toHaveClass(/\bis-compact\b/);
        await expect(page.locator('.wbench')).toHaveClass(/\bis-short\b/);

        const imeGeom = await page.evaluate(() => {
            const winR = document.querySelector('.wbench .wb-win').getBoundingClientRect();
            const mainR = document.querySelector('.wbench .wb-main').getBoundingClientRect();
            const headR = document.querySelector('.wbench .wb-chat-head').getBoundingClientRect();
            const bodyR = document.querySelector('.wbench .wb-chat-body').getBoundingClientRect();
            const compR = document.querySelector('.wbench .wb-composer').getBoundingClientRect();
            const inpR = document.querySelector('.wbench .wb-input').getBoundingClientRect();
            const sendR = document.querySelector('.wbench .wb-send').getBoundingClientRect();
            return {
                winH: Math.round(winR.height),
                headBottom: Math.round(headR.bottom),
                bodyTop: Math.round(bodyR.top),
                bodyBottom: Math.round(bodyR.bottom),
                bodyH: Math.round(bodyR.height),
                compTop: Math.round(compR.top),
                compBottom: Math.round(compR.bottom),
                mainBottom: Math.round(mainR.bottom),
                inputVisible: inpR.height >= 30 && inpR.top >= mainR.top - 1 && inpR.bottom <= Math.min(mainR.bottom, window.innerHeight) + 1,
                sendVisible: sendR.height >= 30 && sendR.right <= mainR.right + 1 && sendR.bottom <= Math.min(mainR.bottom, window.innerHeight) + 1,
            };
        });
        expect(imeGeom.headBottom).toBeLessThanOrEqual(imeGeom.bodyTop + 1);
        expect(imeGeom.bodyBottom).toBeLessThanOrEqual(imeGeom.compTop + 1);
        expect(imeGeom.bodyH).toBeGreaterThanOrEqual(24);
        expect(imeGeom.inputVisible).toBe(true);
        expect(imeGeom.sendVisible).toBe(true);

        // Typing while IME viewport is shrunk still works
        await input.fill('Keep events concise');
        await expect(input).toHaveValue('Keep events concise');

        // 3. Simulate IME closing (412x915): window restores its preferred height instead of staying stuck at 360px
        await page.setViewportSize({ width: 412, height: 915 });
        await expect(page.locator('.wbench')).not.toHaveClass(/\bis-short\b/);
        const afterImeWinH = await win.evaluate(el => Math.round(el.getBoundingClientRect().height));
        expect(afterImeWinH).toBeGreaterThanOrEqual(beforeIme.winH - 2);

        // 4. Mid-width non-compact screen (680x380): chat must NOT be crushed to 0px or overlap side drawer
        await page.setViewportSize({ width: 680, height: 380 });
        await expect(page.locator('.wbench')).toHaveClass(/\bis-narrow-main\b/);
        await expect(page.locator('.wbench')).toHaveClass(/\bis-drawer-side\b/);
        const midGeom = await page.evaluate(() => {
            const mainR = document.querySelector('.wbench .wb-main').getBoundingClientRect();
            const chatR = document.querySelector('.wbench .wb-chat').getBoundingClientRect();
            const inpR = document.querySelector('.wbench .wb-input').getBoundingClientRect();
            const side = document.querySelector('.wbench .wb-side');
            return {
                chatW: Math.round(chatR.width),
                mainW: Math.round(mainR.width),
                inputVisible: inpR.width > 120 && inpR.bottom <= mainR.bottom + 1,
                sideOpen: Boolean(side?.classList.contains('is-open')),
            };
        });
        expect(midGeom.sideOpen).toBe(false);
        expect(midGeom.chatW).toBeGreaterThan(350);
        expect(midGeom.inputVisible).toBe(true);
    });

    test('AI Assistant mobile chat stays scrolled up across background refreshes and satisfies mobile compositing invariants', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');
        await page.setViewportSize({ width: 390, height: 844 });

        const win = await openWorkbench(page, { via: 'wand' });
        await win.locator('.wb-ctl-max').click();
        await switchWorkbenchTab(page, 'ask');

        const longReply = Array.from({ length: 24 }, (_, idx) => (
            `### Section ${idx + 1}\n`
            + '1. **Harbor chart note**: Keep coastal bearings legible when reading earlier paragraphs in a long reply.\n'
            + '2. **Scroll check**: Scrolling upward must remain where the reader stopped without snapping back to the bottom.'
        )).join('\n\n');

        mock.scriptCompletion(() => ({ text: longReply, toolCalls: [] }));
        try {
            await win.locator('.wb-chat .wb-input').fill('Explain why long replies jump back to the bottom.');
            await win.locator('.wb-chat .wb-send').click({ timeout: 10_000 });
            await expect(win.locator('.wb-chat-body .wb-msg-ai')).toBeVisible({ timeout: 20_000 });
            await expect(win.locator('.wb-reads.is-live')).toHaveCount(0, { timeout: 20_000 });
        } finally {
            mock.clearScriptedCompletion();
        }

        const compositing = await page.evaluate(() => {
            const winEl = document.querySelector('.wbench .wb-win');
            const railEl = document.querySelector('.wbench .wb-rail');
            const chatEl = document.querySelector('.wbench .wb-chat');
            const headEl = document.querySelector('.wbench .wb-chat-head');
            const bodyEl = document.querySelector('.wbench .wb-chat-body');
            const compEl = document.querySelector('.wbench .wb-composer');
            return {
                winTransform: getComputedStyle(winEl).transform,
                winOverflow: getComputedStyle(winEl).overflow,
                railBg: getComputedStyle(railEl).backgroundColor,
                chatOverflowY: getComputedStyle(chatEl).overflowY,
                chatBg: getComputedStyle(chatEl).backgroundColor,
                headBg: getComputedStyle(headEl).backgroundColor,
                bodyOverflowX: getComputedStyle(bodyEl).overflowX,
                bodyOverflowY: getComputedStyle(bodyEl).overflowY,
                bodyOverscrollY: getComputedStyle(bodyEl).overscrollBehaviorY,
                bodyBg: getComputedStyle(bodyEl).backgroundColor,
                compBg: getComputedStyle(compEl).backgroundColor,
                bodyMaxScroll: Math.round(bodyEl.scrollHeight - bodyEl.clientHeight),
            };
        });
        expect(compositing.winTransform).toBe('none');
        expect(compositing.winOverflow).toBe('clip');
        expect(compositing.railBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(compositing.chatOverflowY).toBe('hidden');
        expect(compositing.chatBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(compositing.headBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(compositing.bodyOverflowX).toBe('hidden');
        expect(compositing.bodyOverflowY).toBe('auto');
        expect(compositing.bodyOverscrollY).toBe('contain');
        expect(compositing.bodyBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(compositing.compBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(compositing.bodyMaxScroll).toBeGreaterThan(400);

        // Scroll upward using real wheel input over .wb-chat-body and verify earlier context is reachable and stable.
        const bodyBox = await win.locator('.wb-chat-body').boundingBox();
        expect(bodyBox).toBeTruthy();
        await page.mouse.move(bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height / 2);
        await page.mouse.wheel(0, -600);
        await expect.poll(
            () => page.evaluate(() => Math.round(document.querySelector('.wbench .wb-chat-body').scrollTop)),
            { timeout: 5_000 },
        ).toBeLessThan(compositing.bodyMaxScroll - 200);

        const scrolledBeforeEvents = await page.evaluate(() => {
            const bodyEl = document.querySelector('.wbench .wb-chat-body');
            const headEl = document.querySelector('.wbench .wb-chat-head');
            bodyEl.firstElementChild.dataset.testKeepMsg = '1';
            headEl.firstElementChild.dataset.testKeepHead = '1';
            return {
                top: Math.round(bodyEl.scrollTop),
                max: Math.round(bodyEl.scrollHeight - bodyEl.clientHeight),
            };
        });
        expect(scrolledBeforeEvents.top).toBeLessThan(scrolledBeforeEvents.max - 200);

        // Emit SETTINGS_UPDATED / ITEMIZED_PROMPTS_SAVED and wait past Workbench's 400ms refresh debounce + paint frames.
        await page.evaluate(() => new Promise((resolve) => {
            const ctx = window.SillyTavern.getContext();
            ctx.eventSource.emit(ctx.eventTypes.ITEMIZED_PROMPTS_SAVED, { chatId: ctx.getCurrentChatId?.() || '' });
            ctx.eventSource.emit(ctx.eventTypes.SETTINGS_UPDATED);
            setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), 700);
        }));

        const afterBackgroundEvents = await page.evaluate(() => {
            const bodyEl = document.querySelector('.wbench .wb-chat-body');
            const headEl = document.querySelector('.wbench .wb-chat-head');
            return {
                top: Math.round(bodyEl.scrollTop),
                keptMsg: bodyEl.firstElementChild?.dataset?.testKeepMsg || '',
                keptHead: headEl.firstElementChild?.dataset?.testKeepHead || '',
            };
        });
        expect(afterBackgroundEvents.keptMsg).toBe('1');
        expect(afterBackgroundEvents.keptHead).toBe('1');
        expect(Math.abs(afterBackgroundEvents.top - scrolledBeforeEvents.top)).toBeLessThanOrEqual(2);

        // Continuing to scroll upward reaches the very top of the conversation (user prompt visible).
        await page.mouse.move(bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height / 2);
        await page.mouse.wheel(0, -4000);
        await expect.poll(
            () => page.evaluate(() => Math.round(document.querySelector('.wbench .wb-chat-body').scrollTop)),
            { timeout: 5_000 },
        ).toBe(0);
        await expect(win.locator('.wb-chat-body .wb-msg-me').first()).toBeInViewport();
    });

    test('AI Assistant stays at bottom across mid-flight tool calls and preserves slight scroll-up across tools and final reply without jumping to the first reply', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');
        await expect.poll(() => page.evaluate(() => Boolean(window.Luker?.getContext?.()?.aiBridge?.getTabId?.())), { timeout: 15_000 }).toBe(true);
        await page.setViewportSize({ width: 1100, height: 760 });

        const win = await openWorkbench(page, { via: 'wand' });
        await switchWorkbenchTab(page, 'ask');

        const firstLongReply = Array.from({ length: 28 }, (_, idx) => (
            `### First Reply Section ${idx + 1}\n`
            + 'Harbor sounding ledger entry detailing northern shoal depths and lantern visibility across tide windows.'
        )).join('\n\n');

        // Turn 1: produce a long first reply that overflows .wb-chat-body.
        mock.scriptCompletion(() => ({ text: firstLongReply, toolCalls: [] }));
        try {
            await win.locator('.wb-chat .wb-input').fill('Summarize the harbor sounding ledger.');
            await win.locator('.wb-chat .wb-send').click({ timeout: 10_000 });
            await expect(win.locator('.wb-chat-body .wb-msg-ai')).toHaveCount(1, { timeout: 20_000 });
            await expect(win.locator('.wb-reads.is-live')).toHaveCount(0, { timeout: 20_000 });
        } finally {
            mock.clearScriptedCompletion();
        }

        // Verify Turn 1 settled at the bottom (not stuck near top).
        await expect.poll(async () => page.evaluate(() => {
            const bodyEl = document.querySelector('.wbench .wb-chat-body');
            return Math.round(bodyEl.scrollHeight - bodyEl.clientHeight - bodyEl.scrollTop);
        }), { timeout: 5_000 }).toBeLessThanOrEqual(2);

        const afterTurn1 = await page.evaluate(() => {
            const bodyEl = document.querySelector('.wbench .wb-chat-body');
            const firstAi = bodyEl.querySelector('.wb-msg-ai');
            firstAi.dataset.testFirstReplyNode = 'keep';
            return {
                scrollTop: Math.round(bodyEl.scrollTop),
                maxScroll: Math.round(bodyEl.scrollHeight - bodyEl.clientHeight),
                dist: Math.round(bodyEl.scrollHeight - bodyEl.clientHeight - bodyEl.scrollTop),
            };
        });
        expect(afterTurn1.maxScroll).toBeGreaterThan(500);
        expect(afterTurn1.dist).toBeLessThanOrEqual(2);

        // Turn 2: script round 0 via scriptCompletion (returns wb_read), then let rounds 1 & 2
        // fall through to mock.holdNextQueuedRequest() so we can inspect DOM/scroll right after
        // each tool step updates the live status indicator.
        const holdAfterTool1 = mock.holdNextQueuedRequest();
        const holdAfterTool2 = mock.holdNextQueuedRequest();

        mock.scriptCompletion(({ turn }) => {
            if (turn === 0) {
                return {
                    toolCalls: [{
                        name: 'wb_read',
                        arguments: { path: '/env.json', offset: 1, limit: 40 },
                    }],
                };
            }
            return null;
        });

        try {
            await win.locator('.wb-chat .wb-input').fill('Inspect the active environment and workspace.');
            await win.locator('.wb-chat .wb-send').click({ timeout: 10_000 });

            // Wait until tool 1 finished and round 1 is parked at the mock LLM.
            await holdAfterTool1.requested;
            await expect(win.locator('.wb-reads.is-live')).toContainText(/Read file|读取文件/i, { timeout: 15_000 });
            await page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 200)));

            const afterTool1 = await page.evaluate(() => {
                const bodyEl = document.querySelector('.wbench .wb-chat-body');
                const firstAi = bodyEl.querySelector('.wb-msg-ai');
                return {
                    scrollTop: Math.round(bodyEl.scrollTop),
                    dist: Math.round(bodyEl.scrollHeight - bodyEl.clientHeight - bodyEl.scrollTop),
                    keptFirstReplyNode: firstAi?.dataset?.testFirstReplyNode || '',
                };
            });
            expect(afterTool1.keptFirstReplyNode).toBe('keep');
            expect(afterTool1.scrollTop).toBeGreaterThan(400);
            expect(afterTool1.dist).toBeLessThanOrEqual(2);
            await expect(win.locator('.wb-reads.is-live')).toBeInViewport();

            // Nudge slightly upward with real mouse wheel while watching "Running …",
            // then run tool 2 and complete the final reply: scroll must stay put (never jump to 0).
            const bodyBox = await win.locator('.wb-chat-body').boundingBox();
            expect(bodyBox).toBeTruthy();
            await page.mouse.move(bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height / 2);
            await page.mouse.wheel(0, -140);
            await expect.poll(
                () => page.evaluate(() => Math.round(document.querySelector('.wbench .wb-chat-body').scrollTop)),
                { timeout: 5_000 },
            ).toBeLessThan(afterTool1.scrollTop - 40);

            const nudgedTop = await page.evaluate(() => Math.round(document.querySelector('.wbench .wb-chat-body').scrollTop));

            mock.scriptToolCall({ name: 'wb_bash', arguments: { command: 'ls /' } });
            holdAfterTool1.release();

            await holdAfterTool2.requested;
            await expect(win.locator('.wb-reads.is-live')).toContainText(/Run command|执行命令/i, { timeout: 15_000 });
            await page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 200)));

            const afterTool2 = await page.evaluate(() => {
                const bodyEl = document.querySelector('.wbench .wb-chat-body');
                const firstAi = bodyEl.querySelector('.wb-msg-ai');
                return {
                    scrollTop: Math.round(bodyEl.scrollTop),
                    keptFirstReplyNode: firstAi?.dataset?.testFirstReplyNode || '',
                };
            });
            expect(afterTool2.keptFirstReplyNode).toBe('keep');
            expect(Math.abs(afterTool2.scrollTop - nudgedTop)).toBeLessThanOrEqual(2);

            // Release final response and verify scrolled-up position AND Turn 1 DOM stay completely intact.
            mock.scriptReply('Checked environment and workspace root cleanly.');
            holdAfterTool2.release();

            await expect(win.locator('.wb-reads.is-live')).toHaveCount(0, { timeout: 20_000 });
            await expect(win.locator('.wb-chat-body .wb-msg-ai')).toHaveCount(2, { timeout: 20_000 });
            await expect(win.locator('.wb-chat-body .wb-msg-ai').nth(1)).toContainText(/Read file|读取文件/i);
            await expect(win.locator('.wb-chat-body .wb-msg-ai').nth(1)).toContainText(/Run command|执行命令/i);
            await page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 200)));

            const afterFinal = await page.evaluate(() => {
                const bodyEl = document.querySelector('.wbench .wb-chat-body');
                const firstAi = bodyEl.querySelector('.wb-msg-ai');
                return {
                    scrollTop: Math.round(bodyEl.scrollTop),
                    keptFirstReplyNode: firstAi?.dataset?.testFirstReplyNode || '',
                };
            });
            expect(afterFinal.keptFirstReplyNode).toBe('keep');
            expect(Math.abs(afterFinal.scrollTop - nudgedTop)).toBeLessThanOrEqual(2);
        } finally {
            holdAfterTool1.release();
            holdAfterTool2.release();
            mock.clearScriptedCompletion();
        }
    });
});
