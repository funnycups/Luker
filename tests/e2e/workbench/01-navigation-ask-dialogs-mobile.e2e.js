// tests/e2e/workbench/01-navigation-ask-dialogs-mobile.e2e.js
//
// Workbench shell, navigation, Ask (Q&A) privacy switches + secret redaction,
// nested dialog + #toast-container z-index above .wb-win, and narrow mobile
// (<= 720px) layout verification via real UI gestures.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { expectCodeEditorReadOnly, isCodeEditorReadOnly, readCodeEditorText, replaceCodeEditorText, waitForCodeEditor } from '../_lib/code-editor.js';
import {
    bootstrapCustomBackend,
    appendConnectionProfile,
    bootstrapVectorsBackend,
    markOnboarded,
    writeWorldBook,
} from '../_lib/fixtures.js';
import { awaitMainUI, openUserSettingsDisclosure, selectCharacterByName } from '../_lib/page.js';
import { writeEmbeddedCharacter, disableTagImportPopup } from '../character/_helpers.js';
import {
    closeWorkbench,
    openWorkbench,
    sendAskPrompt,
    switchWorkbenchTab,
    workbenchLayer,
    workbenchWindow,
} from '../_lib/ui-workbench.js';
import { openMemoryWorkspace, setMgSettings } from '../_lib/ui-mg-varops.js';
import { normalizeIterStudioSettings } from '../preset/_helpers.js';

let server, mock;

const SECRET_KEY = 'sk-e2etestsecretkey1234567890';
const SECRET_URL = 'https://vault.secret.example.com/v1/token';

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({
        scriptedReplies: ['*Ash glances over the chart.* "The lantern holds."'],
    });
    server = await startServer({
        scope,
        batchKey: 'workbench',
        scenarioId: '01-nav-ask-dialogs-mobile',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    bootstrapVectorsBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    normalizeIterStudioSettings(server.dataRoot);
    disableTagImportPopup({ dataRoot: server.dataRoot });
    const LONG_WORLD_BOOK = 'chronicle-of-the-northern-archipelago-and-sunken-beacon-routes-vol-1';
    writeWorldBook({
        dataRoot: server.dataRoot,
        name: LONG_WORLD_BOOK,
        entries: [{ comment: 'Beacon route', key: ['beacon'], content: 'Northern lantern markers.' }],
    });
    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: 'ash-the-cartographer.png',
        overrides: {
            creator_notes: `Ledger note carries ${SECRET_KEY} and mirror ${SECRET_URL}.`,
            extensions: { world: LONG_WORLD_BOOK },
        },
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('Workbench navigation, Ask privacy/redaction, overlays, and mobile layout', () => {
    test.setTimeout(180_000);

    test('desktop entry points, full tab navigation, Ask privacy + redaction, nested dialog, and host toast z-index', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');

        // 0. Verify live Workbench extension API exposure on getContext().getExtensionApi('workbench') and lukerContext.
        const wbApiShape = await page.evaluate(() => {
            const ctx = window.SillyTavern.getContext();
            const lukerCtx = window.lukerContext;
            const api = ctx.getExtensionApi?.('workbench');
            const lukerApi = lukerCtx.getExtensionApi?.('workbench');
            const expectedMethods = [
                'registerSettings',
                'getSettingsDefs',
                'getSettingsDef',
                'registerWorkspace',
                'registerIterateTarget',
                'registerAskProvider',
                'registerSuggestRuleProvider',
                'open',
                'collapse',
                'getWorkspaces',
                'getIterateTargets',
                'getAskProviders',
                'getSuggestRuleProviders',
                'subscribe',
                'getUiMode',
                'setUiMode',
                'getEntryMode',
                'setEntryMode',
            ];
            return {
                sameObject: Boolean(api) && lukerApi === api,
                apiVersion: api?.apiVersion ?? 0,
                defaultUiMode: api?.getUiMode?.() || '',
                defaultEntryMode: api?.getEntryMode?.() || '',
                missingMethods: expectedMethods.filter(m => typeof api?.[m] !== 'function'),
            };
        });
        expect(wbApiShape).toEqual({
            sameObject: true,
            apiVersion: 1,
            defaultUiMode: 'advanced',
            defaultEntryMode: 'topbar',
            missingMethods: [],
        });

        // 1. Entry points: default topbar icon, wand menu, Alt+W shortcut.
        await openWorkbench(page, { via: 'topbar' });
        await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'advanced');
        await closeWorkbench(page);
        await openWorkbench(page, { via: 'wand' });
        await closeWorkbench(page);
        await openWorkbench(page, { via: 'hotkey' });

        const win = workbenchWindow(page);

        // 2. Desktop navigation across Overview, Q&A, AI iteration, Change history, Memory graph, Orchestration, Settings.
        await switchWorkbenchTab(page, 'home');
        await expect(win.locator('.wb-h2')).toHaveText(/^(Overview|总览|總覽)$/);
        await expect(win.locator('.wb-cards .wb-card')).toHaveCount(4);
        await expect(win.locator('.wb-cards .wb-card .wb-card-name')).toHaveText([
            /^(Image Generation|图像生成|圖像生成|画室|畫室)$/,
            /^(Preset|预设|預設)$/,
            /^(Character card|角色卡)$/,
            /^(World book|世界书|世界書)$/,
        ]);
        const moreDetails = win.locator('.wb-home-more').first();
        await moreDetails.locator('> summary').click();
        const mgMoreToggle = moreDetails.getByRole('checkbox', { name: /^(Memory graph|记忆图|記憶圖)$/i });
        const orchMoreToggle = moreDetails.getByRole('checkbox', { name: /^(Orchestration|编排|編排)$/i });
        await expect(mgMoreToggle).toHaveAttribute('aria-checked', 'false');
        await expect(orchMoreToggle).toHaveAttribute('aria-checked', 'false');
        await mgMoreToggle.click();
        await orchMoreToggle.click();
        await expect(win.locator('.wb-cards .wb-card')).toHaveCount(6);
        await mgMoreToggle.click();
        await orchMoreToggle.click();
        await expect(win.locator('.wb-cards .wb-card')).toHaveCount(4);

        await switchWorkbenchTab(page, 'ai');
        await expect(win.locator('.wb-ws-seg .lw-seg-btn').first()).toBeVisible();

        await switchWorkbenchTab(page, 'hist');
        await expect(win.locator('.wb-h2').filter({ hasText: /^(Change history|改动记录|改動記錄)$/ })).toBeVisible();

        await switchWorkbenchTab(page, 'ws:memory');
        await expect(win.locator('.mlens')).toBeVisible();

        await switchWorkbenchTab(page, 'ws:orch');
        await expect(win.locator('.olens')).toBeVisible();
        await expect(win.locator('.olens .ol-modebtn')).toHaveCount(1);
        await win.locator('.olens .ol-modebtn').click();
        const desktopMenu = win.locator('.olens > .ol-menu');
        await expect(desktopMenu).toBeVisible();
        const desktopMenuGeom = await page.evaluate(() => {
            const olens = document.querySelector('.wbench .olens').getBoundingClientRect();
            const btn = document.querySelector('.wbench .olens .ol-modebtn').getBoundingClientRect();
            const menu = document.querySelector('.wbench .olens > .ol-menu').getBoundingClientRect();
            return {
                inside: menu.top >= olens.top && menu.bottom <= olens.bottom && menu.left >= olens.left && menu.right <= olens.right,
                belowBtn: menu.top >= btn.bottom,
            };
        });
        expect(desktopMenuGeom).toEqual({ inside: true, belowBtn: true });
        await page.keyboard.press('Escape');
        await expect(desktopMenu).toBeHidden();
        await expect(win).toBeVisible();

        // 3. Ask privacy switches & secret redaction.
        await switchWorkbenchTab(page, 'settings');
        const inspectorRow = win.locator('.wb-setrow').filter({
            hasText: /^(Request inspector|请求记录|請求記錄)/,
        }).first();
        await inspectorRow.waitFor({ state: 'visible', timeout: 10_000 });
        const inspectorToggle = inspectorRow.locator('[role="checkbox"]').first();
        await expect(inspectorToggle).toHaveAttribute('aria-checked', 'true');
        await inspectorToggle.click();
        await expect(inspectorToggle).toHaveAttribute('aria-checked', 'false');

        const redactCheck = win.locator('[role="checkbox"]').filter({
            hasText: /Remove API keys and addresses before sending|发给 AI 前自动去掉密钥和地址|發給 AI 前自動去掉金鑰和位址/,
        }).first();
        await expect(redactCheck).toHaveAttribute('aria-checked', 'true');

        await switchWorkbenchTab(page, 'ask');
        const sideInspectorItem = win.locator('.wb-src-item').filter({
            hasText: /^(Request inspector|请求记录|請求記錄)/,
        }).first();
        await expect(sideInspectorItem).toContainText(/^(.*(Not read|不给看|不給看).*)$/);

        const beforeReqCount = mock.requests.length;
        mock.scriptCompletion((req) => {
            if (req.turn === 0) {
                return {
                    toolCalls: [{ name: 'wb_read_character', arguments: { fields: ['creator_notes'] } }],
                };
            }
            return {
                toolCalls: [{
                    name: 'wb_answer',
                    arguments: {
                        text: '已检查角色卡描述，建议整理描述中的记录条目。',
                        suggest: 'card',
                        fix_prompt: '整理角色卡描述内容',
                    },
                }],
            };
        });

        await sendAskPrompt(page, 'Check Ash character description and tell me what needs cleanup.');
        mock.clearScriptedCompletion();

        const askRequests = mock.requests.slice(beforeReqCount).filter((r) => String(r.url || '').includes('chat/completions'));
        expect(askRequests.length).toBeGreaterThanOrEqual(2);

        // Inspector source was turned OFF → wb_list_requests must not be offered and overview must omit requests.
        const firstToolNames = (askRequests[0].body?.tools || []).map((t) => String(t?.function?.name || ''));
        expect(firstToolNames).not.toContain('wb_list_requests');
        const firstUserMsg = JSON.stringify(askRequests[0].body?.messages || []);
        expect(firstUserMsg).not.toContain('最近的请求');

        // Secret key and URL must be redacted before reaching the LLM.
        const secondRequestBlob = JSON.stringify(askRequests[1].body?.messages || []);
        expect(secondRequestBlob).not.toContain(SECRET_KEY);
        expect(secondRequestBlob).not.toContain('vault.secret.example.com');
        expect(secondRequestBlob).toContain('sk-***');

        // Clicking "Go edit Character card" routes to AI iteration on card with draft populated.
        const goEditBtn = win.locator('.wb-ans-acts button').first();
        await expect(goEditBtn).toBeVisible();
        await goEditBtn.click();
        await expect(win.locator('.wb-ws-seg .lw-seg-btn[aria-pressed="true"]')).toHaveText(/^(Character card|角色卡)$/);
        await expect(win.locator('.wb-chat .wb-input')).toHaveValue('整理角色卡描述内容');

        // 4. Nested dialog z-index & Escape isolation inside embedded Memory Lens.
        const lens = await openMemoryWorkspace(page, { subview: 'schema' });
        await lens.locator('.ml-schema-list-actions button').filter({ hasText: /^(Apply template|套用模板|套用範本)$/ }).first().click();
        const nestedDialog = lens.locator('.ml-dialog-backdrop .ml-dialog[role="alertdialog"]').first();
        await expect(nestedDialog).toBeVisible();

        const dialogBox = await nestedDialog.boundingBox();
        expect(dialogBox).toBeTruthy();
        const hitDialog = await page.evaluate(({ x, y }) => {
            const el = document.elementFromPoint(x, y);
            return Boolean(el && el.closest('.ml-dialog'));
        }, { x: dialogBox.x + dialogBox.width / 2, y: dialogBox.y + dialogBox.height / 2 });
        expect(hitDialog).toBe(true);

        // Escape closes ONLY the nested dialog; Workbench window remains open.
        await page.keyboard.press('Escape');
        await expect(nestedDialog).toBeHidden();
        await expect(win).toBeVisible();

        // 5. Host #toast-container must stay visible and stacked above .wb-win.
        await setMgSettings(page, { enabled: true });
        await openMemoryWorkspace(page, { subview: 'settings' });
        await lens.locator('[data-settings-section="operations"] button').filter({ hasText: /^(Fill Missing|补充缺失向量|補充缺失向量)$/ }).first().click();

        const toast = page.locator('#toast-container .toast').first();
        await expect(toast).toBeVisible({ timeout: 10_000 });
        const stacking = await page.evaluate(() => {
            const wb = document.querySelector('.wbench');
            const tc = document.getElementById('toast-container');
            const toastEl = tc?.querySelector('.toast');
            const rect = toastEl?.getBoundingClientRect();
            const hit = rect ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) : null;
            return {
                wbZ: Number(getComputedStyle(wb).zIndex || 0),
                tcZ: Number(getComputedStyle(tc).zIndex || 0),
                hitsToast: Boolean(hit && hit.closest('#toast-container')),
            };
        });
        expect(stacking.tcZ).toBeGreaterThan(stacking.wbZ);
        expect(stacking.hitsToast).toBe(true);

        await Promise.all([
            page.waitForResponse((res) => {
                const { pathname } = new URL(res.url());
                return (pathname === '/api/settings/patch' || pathname === '/api/settings/save')
                    && res.request().method() === 'POST'
                    && res.ok();
            }),
            setMgSettings(page, { enabled: false }),
        ]);
        await closeWorkbench(page);
    });

    test('narrow mobile viewport (<= 640px) switches to compact floating window and navigates all workspaces', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');

        const baselineDocScrollHeight = await page.evaluate(() => document.documentElement.scrollHeight);

        await openWorkbench(page);
        const layer = workbenchLayer(page);
        const win = workbenchWindow(page);

        await expect(layer).toHaveClass(/is-compact/);
        await expect(layer).toHaveClass(/is-sheet/);
        await expect(layer.locator('.wb-scrim')).toBeVisible();

        const box = await win.boundingBox();
        expect(box).toBeTruthy();
        expect(box.width).toBeLessThanOrEqual(390);
        expect(box.y + box.height).toBeLessThanOrEqual(844);

        await switchWorkbenchTab(page, 'home');
        await expect(win.locator('.wb-h2')).toHaveText(/^(Overview|总览|總覽)$/);
        await expect(win.locator('.wb-cards .wb-card')).toHaveCount(4);
        await expect(win.locator('.wb-cards .wb-card .wb-card-name')).toHaveText([
            /^(Image Generation|图像生成|圖像生成|画室|畫室)$/,
            /^(Preset|预设|預設)$/,
            /^(Character card|角色卡)$/,
            /^(World book|世界书|世界書)$/,
        ]);

        const homeLayout = await page.evaluate(() => {
            const main = document.querySelector('.wbench .wb-main');
            const mainStyle = main ? getComputedStyle(main) : null;
            const cards = Array.from(document.querySelectorAll('.wbench .wb-cards .wb-card')).map((el) => {
                const r = el.getBoundingClientRect();
                return { width: Math.round(r.width), right: Math.round(r.right) };
            });
            return {
                scrollY: window.scrollY,
                docScrollHeight: document.documentElement.scrollHeight,
                topBarTop: Math.round(document.getElementById('top-bar')?.getBoundingClientRect().top ?? 0),
                mainClientW: main?.clientWidth ?? 0,
                mainScrollW: main?.scrollWidth ?? 0,
                mainOverflowX: mainStyle?.overflowX ?? '',
                mainBg: mainStyle?.backgroundColor ?? '',
                cards,
            };
        });
        expect(homeLayout.scrollY).toBe(0);
        expect(homeLayout.docScrollHeight).toBeLessThanOrEqual(baselineDocScrollHeight);
        expect(homeLayout.topBarTop).toBe(0);
        expect(homeLayout.mainOverflowX).toBe('hidden');
        expect(homeLayout.mainBg).not.toBe('rgba(0, 0, 0, 0)');
        expect(homeLayout.mainScrollW).toBeLessThanOrEqual(homeLayout.mainClientW);
        for (const c of homeLayout.cards) {
            expect(c.width).toBeLessThanOrEqual(390);
            expect(c.right).toBeLessThanOrEqual(390);
        }

        await switchWorkbenchTab(page, 'settings');
        const settingsLayout = await page.evaluate(() => {
            const main = document.querySelector('.wbench .wb-main');
            const api = document.querySelector('.wbench .wb-api');
            return {
                mainClientW: main?.clientWidth ?? 0,
                mainScrollW: main?.scrollWidth ?? 0,
                apiRight: api ? Math.round(api.getBoundingClientRect().right) : 0,
            };
        });
        expect(settingsLayout.mainScrollW).toBeLessThanOrEqual(settingsLayout.mainClientW);
        expect(settingsLayout.apiRight).toBeLessThanOrEqual(390);

        await switchWorkbenchTab(page, 'ask');
        await expect(win.locator('.wb-chat .wb-input')).toBeVisible();

        await switchWorkbenchTab(page, 'ai');
        await expect(win.locator('.wb-chat .wb-input')).toBeVisible();

        await switchWorkbenchTab(page, 'hist');
        await expect(win.locator('.wb-h2').filter({ hasText: /^(Change history|改动记录|改動記錄)$/ })).toBeVisible();

        await switchWorkbenchTab(page, 'ws:memory');
        await expect(win.locator('.mlens')).toHaveClass(/is-compact/);
        await expect(win.locator('.mlens .ml-bottomnav')).toBeVisible();
        const mlensLayout = await page.evaluate(() => {
            const mlens = document.querySelector('.wbench .mlens');
            const left = mlens?.querySelector('.ml-topbar-left');
            const scrim = mlens?.querySelector('.ml-scrim');
            const right = mlens?.querySelector('.ml-topbar-right');
            return {
                clientW: mlens?.clientWidth ?? 0,
                scrollW: mlens?.scrollWidth ?? 0,
                clientH: mlens?.clientHeight ?? 0,
                scrollH: mlens?.scrollHeight ?? 0,
                leftDisplay: left ? getComputedStyle(left).display : '',
                scrimDisplay: scrim ? getComputedStyle(scrim).display : '',
                rightEdge: right ? Math.round(right.getBoundingClientRect().right) : 0,
            };
        });
        expect(mlensLayout.scrollW).toBeLessThanOrEqual(mlensLayout.clientW);
        expect(mlensLayout.scrollH).toBeLessThanOrEqual(mlensLayout.clientH);
        expect(mlensLayout.leftDisplay).toBe('none');
        expect(mlensLayout.scrimDisplay).toBe('none');
        expect(mlensLayout.rightEdge).toBeLessThanOrEqual(390);

        await switchWorkbenchTab(page, 'ws:orch');
        await expect(win.locator('.olens')).toHaveClass(/is-compact/);
        await expect(win.locator('.olens .ol-flow-head h2')).toBeVisible();
        const olensLayout = await page.evaluate(() => {
            const olens = document.querySelector('.wbench .olens');
            const left = olens?.querySelector('.ol-topbar-left');
            const seg = olens?.querySelector('.ol-viewswitch .lw-seg');
            const aiBtn = olens?.querySelector('.ol-topbar-right .lw-btn');
            const scrim = olens?.querySelector('.ol-scrim');
            const inspector = olens?.querySelector('.ol-inspector');
            const modeBtn = olens?.querySelector('.ol-mobilebar .ol-modebtn');
            const pills = Array.from(olens?.querySelectorAll('.ol-flow-meta .ol-pill') || []).map((el) => {
                const r = el.getBoundingClientRect();
                return { width: Math.round(r.width), right: Math.round(r.right) };
            });
            return {
                clientW: olens?.clientWidth ?? 0,
                scrollW: olens?.scrollWidth ?? 0,
                clientH: olens?.clientHeight ?? 0,
                scrollH: olens?.scrollHeight ?? 0,
                leftDisplay: left ? getComputedStyle(left).display : '',
                scrimDisplay: scrim ? getComputedStyle(scrim).display : '',
                inspectorDisplay: inspector ? getComputedStyle(inspector).display : '',
                segLeft: seg ? Math.round(seg.getBoundingClientRect().left) : 0,
                segRight: seg ? Math.round(seg.getBoundingClientRect().right) : 0,
                aiLeft: aiBtn ? Math.round(aiBtn.getBoundingClientRect().left) : 0,
                aiRight: aiBtn ? Math.round(aiBtn.getBoundingClientRect().right) : 0,
                modeRight: modeBtn ? Math.round(modeBtn.getBoundingClientRect().right) : 0,
                pills,
            };
        });
        expect(olensLayout.scrollW).toBeLessThanOrEqual(olensLayout.clientW);
        expect(olensLayout.scrollH).toBeLessThanOrEqual(olensLayout.clientH);
        expect(olensLayout.leftDisplay).toBe('none');
        expect(olensLayout.scrimDisplay).toBe('none');
        expect(olensLayout.inspectorDisplay).toBe('none');
        expect(olensLayout.segLeft).toBeGreaterThanOrEqual(0);
        expect(olensLayout.segRight).toBeLessThanOrEqual(olensLayout.aiLeft);
        expect(olensLayout.aiRight).toBeLessThanOrEqual(390);
        expect(olensLayout.modeRight).toBeGreaterThan(0);
        expect(olensLayout.modeRight).toBeLessThanOrEqual(390);
        expect(olensLayout.pills.length).toBeGreaterThanOrEqual(2);
        for (const p of olensLayout.pills) {
            expect(p.right).toBeLessThanOrEqual(390);
        }

        // Single mode picker on compact mobile; menu opens inside .olens below .ol-mobilebar without scrolling host page.
        await expect(win.locator('.olens .ol-modebtn')).toHaveCount(1);
        await expect(win.locator('.olens .ol-enable')).toHaveCount(1);
        await expect(win.locator('.olens .ol-menu')).toHaveCount(1);
        await win.locator('.olens .ol-mobilebar .ol-modebtn').click();
        const compactMenu = win.locator('.olens > .ol-menu');
        await expect(compactMenu).toBeVisible();
        const compactMenuGeom = await page.evaluate(() => {
            const olens = document.querySelector('.wbench .olens');
            const olensR = olens.getBoundingClientRect();
            const btnR = olens.querySelector('.ol-mobilebar .ol-modebtn').getBoundingClientRect();
            const menu = olens.querySelector(':scope > .ol-menu');
            const menuR = menu.getBoundingClientRect();
            return {
                scrollY: window.scrollY,
                position: getComputedStyle(menu).position,
                insideOlens: menuR.top >= olensR.top && menuR.bottom <= olensR.bottom && menuR.left >= olensR.left && menuR.right <= olensR.right,
                belowTrigger: menuR.top >= btnR.bottom,
                rightEdge: Math.round(menuR.right),
            };
        });
        expect(compactMenuGeom.scrollY).toBe(0);
        expect(compactMenuGeom.position).toBe('absolute');
        expect(compactMenuGeom.insideOlens).toBe(true);
        expect(compactMenuGeom.belowTrigger).toBe(true);
        expect(compactMenuGeom.rightEdge).toBeLessThanOrEqual(390);

        // Selecting an execution mode updates the active mode and closes the menu without scrolling.
        const initialModeText = (await win.locator('.olens .ol-mobilebar .ol-modebtn-value').textContent()).trim();
        const targetItem = compactMenu.locator('[role="menuitemradio"][aria-checked="false"]').first();
        const targetModeLabel = (await targetItem.locator('.ol-menu-title').textContent()).trim();
        await targetItem.click();
        await expect(compactMenu).toBeHidden();
        await expect(win.locator('.olens .ol-mobilebar .ol-modebtn-value')).toHaveText(targetModeLabel);
        expect(targetModeLabel).not.toBe(initialModeText);
        expect(await page.evaluate(() => window.scrollY)).toBe(0);

        // Switching to Run view keeps .ol-mobilebar mode picker visible and uses uniform canvas background.
        await win.locator('.olens .ol-viewswitch .lw-seg-btn').nth(1).click();
        await expect(win.locator('.olens .ol-run')).toBeVisible();
        const runSurface = await page.evaluate(() => {
            const olens = document.querySelector('.wbench .olens');
            const run = olens.querySelector('.ol-run');
            const modeBtn = olens.querySelector('.ol-mobilebar .ol-modebtn');
            return {
                scrollY: window.scrollY,
                olensBg: getComputedStyle(olens).backgroundColor,
                runBg: getComputedStyle(run).backgroundColor,
                modeRight: Math.round(modeBtn.getBoundingClientRect().right),
            };
        });
        expect(runSurface.scrollY).toBe(0);
        expect(runSurface.olensBg).toBe(runSurface.runBg);
        expect(runSurface.modeRight).toBeGreaterThan(0);
        expect(runSurface.modeRight).toBeLessThanOrEqual(390);

        // Switch back to Flow view and restore original mode before card/inspector sheet test.
        await win.locator('.olens .ol-viewswitch .lw-seg-btn').nth(0).click();
        await expect(win.locator('.olens .ol-flow-head h2')).toBeVisible();
        await win.locator('.olens .ol-mobilebar .ol-modebtn').click();
        await compactMenu.locator('[role="menuitemradio"]').filter({
            has: page.locator('.ol-menu-title', { hasText: initialModeText }),
        }).first().click();
        await expect(compactMenu).toBeHidden();
        await expect(win.locator('.olens .ol-mobilebar .ol-modebtn-value')).toHaveText(initialModeText);

        // Tapping an agent card opens the compact bottom sheet; tapping .ol-scrim closes it.
        await win.locator('.olens .ol-card').first().click();
        await expect(win.locator('.olens')).toHaveClass(/sheet-open/);
        await expect(win.locator('.olens .ol-inspector')).toBeVisible();
        await win.locator('.olens .ol-scrim').click({ position: { x: 8, y: 8 } });
        await expect(win.locator('.olens')).not.toHaveClass(/sheet-open/);
        await expect(win.locator('.olens .ol-inspector')).toBeHidden();

        await closeWorkbench(page);
        const afterClose = await page.evaluate(() => ({
            scrollX: window.scrollX,
            scrollY: window.scrollY,
            docScrollLeft: document.documentElement.scrollLeft,
            docScrollHeight: document.documentElement.scrollHeight,
            topBarTop: Math.round(document.getElementById('top-bar')?.getBoundingClientRect().top ?? 0),
            topBarLeft: Math.round(document.getElementById('top-bar')?.getBoundingClientRect().left ?? 0),
        }));
        expect(afterClose.scrollX).toBe(0);
        expect(afterClose.scrollY).toBe(0);
        expect(afterClose.docScrollLeft).toBe(0);
        expect(afterClose.docScrollHeight).toBeLessThanOrEqual(baselineDocScrollHeight);
        expect(afterClose.topBarTop).toBe(0);
        expect(afterClose.topBarLeft).toBe(0);

        // Regression: even when a theme custom-CSS element overflows horizontally, opening
        // Workbench on the rightmost Settings tab (normal and maximised) must scroll only
        // .wb-rail locally and never drift documentElement or #top-bar horizontally.
        await page.locator('#user-settings-button .drawer-toggle').click();
        await openUserSettingsDisclosure(page, 'us_appearance_custom');
        const customCssEditor = page.locator('#customCSS');
        await waitForCodeEditor(customCssEditor, { timeout: 10_000 });
        if (await isCodeEditorReadOnly(customCssEditor)) {
            await page.locator('#ui_preset_derive_button').click();
            await expectCodeEditorReadOnly(customCssEditor, false, { timeout: 5_000 });
        }
        const originalCustomCss = await readCodeEditorText(customCssEditor);
        await replaceCodeEditorText(page, customCssEditor, `${originalCustomCss}\nbody::after { content: ''; position: absolute; left: 360px; top: 120px; width: 160px; height: 24px; pointer-events: none; }`);
        await page.locator('#user-settings-button .drawer-toggle').click();
        const win2 = await openWorkbench(page, { via: 'wand' });
        await switchWorkbenchTab(page, 'settings');
        await win2.locator('.wb-ctl-max').click();
        await closeWorkbench(page);
        await openWorkbench(page, { via: 'wand' });
        await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.wbench .wb-rail')?.scrollLeft ?? 0)), { timeout: 5_000 }).toBeGreaterThan(0);

        const driftAfterSettingsReopen = await page.evaluate(() => {
            const rail = document.querySelector('.wbench .wb-rail');
            const winEl = document.querySelector('.wbench .wb-win');
            const topBar = document.getElementById('top-bar');
            return {
                scrollX: window.scrollX,
                scrollY: window.scrollY,
                docScrollLeft: document.documentElement.scrollLeft,
                topBarLeft: Math.round(topBar?.getBoundingClientRect().left ?? 0),
                winLeft: Math.round(winEl?.getBoundingClientRect().left ?? 0),
                winRight: Math.round(winEl?.getBoundingClientRect().right ?? 0),
                railScrollLeft: Math.round(rail?.scrollLeft ?? 0),
            };
        });
        expect(driftAfterSettingsReopen.scrollX).toBe(0);
        expect(driftAfterSettingsReopen.scrollY).toBe(0);
        expect(driftAfterSettingsReopen.docScrollLeft).toBe(0);
        expect(driftAfterSettingsReopen.topBarLeft).toBe(0);
        expect(driftAfterSettingsReopen.winLeft).toBeGreaterThanOrEqual(0);
        expect(driftAfterSettingsReopen.winRight).toBeLessThanOrEqual(390);
        expect(driftAfterSettingsReopen.railScrollLeft).toBeGreaterThan(0);
        await closeWorkbench(page);
        await page.locator('#user-settings-button .drawer-toggle').click();
        await replaceCodeEditorText(page, customCssEditor, originalCustomCss);
        await page.locator('#user-settings-button .drawer-toggle').click();
    });
});
