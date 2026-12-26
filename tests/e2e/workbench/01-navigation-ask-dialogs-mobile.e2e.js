// tests/e2e/workbench/01-navigation-ask-dialogs-mobile.e2e.js
//
// Workbench shell, navigation, unified AI Assistant VFS read flow,
// nested dialog + #toast-container z-index above .wb-win, and narrow mobile
// (<= 720px) layout verification via real UI gestures.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    bootstrapCustomBackend,
    appendConnectionProfile,
    bootstrapVectorsBackend,
    markOnboarded,
    writeWorldBook,
} from '../_lib/fixtures.js';
import { awaitMainUI, selectCharacterByName } from '../_lib/page.js';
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

const LEDGER_NOTE_MARKER = 'northern-beacon-ledger-check-42';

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
            creator_notes: `Ledger note carries marker ${LEDGER_NOTE_MARKER}.`,
            extensions: { world: LONG_WORLD_BOOK },
        },
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('Workbench navigation, unified AI Assistant, overlays, and mobile layout', () => {
    test.setTimeout(180_000);

    test('desktop entry points, full tab navigation, unified AI Assistant VFS read, nested dialog, and host toast z-index', async ({ page }) => {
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
                'registerAskProvider',
                'registerSuggestRuleProvider',
                'registerAgentTool',
                'unregisterAgentTool',
                'listAgentTools',
                'open',
                'collapse',
                'getWorkspaces',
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

        // 2. Desktop navigation across Overview, AI Assistant, Change history, Memory graph, Orchestration, Settings.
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
        await page.keyboard.press('Escape');
        await expect(desktopMenu).toBeHidden();
        await expect(win).toBeVisible();

        // 3. Unified AI Assistant: Workspace context sidebar and VFS read round-trip.
        await switchWorkbenchTab(page, 'ask');
        await expect(win.locator('.wb-src-item').filter({
            hasText: /^(Character card|角色卡)/,
        }).first()).toContainText('Ash the Cartographer');

        const beforeReqCount = mock.requests.length;
        mock.scriptCompletion((req) => {
            if (req.turn === 0) {
                return {
                    toolCalls: [{ name: 'wb_read', arguments: { path: '/character/current/card.json', offset: 1, limit: 200 } }],
                };
            }
            return {
                text: 'Verified the character creator notes and ledger marker in `/character/current/card.json`.',
            };
        });

        await sendAskPrompt(page, 'Check Ash character creator notes via VFS.');
        mock.clearScriptedCompletion();

        const askRequests = mock.requests.slice(beforeReqCount).filter((r) => String(r.url || '').includes('chat/completions'));
        expect(askRequests.length).toBeGreaterThanOrEqual(2);

        const firstToolNames = (askRequests[0].body?.tools || []).map((t) => String(t?.function?.name || ''));
        expect(firstToolNames).toEqual(expect.arrayContaining(['wb_bash', 'wb_read', 'wb_edit', 'wb_write']));

        const secondRequestBlob = JSON.stringify(askRequests[1].body?.messages || []);
        expect(secondRequestBlob).toContain(LEDGER_NOTE_MARKER);
        await expect(win.locator('.wb-msg-ai').last()).toContainText('Verified the character creator notes');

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

        await setMgSettings(page, { enabled: false });
        await expect.poll(() => {
            const raw = readFileSync(resolve(server.dataRoot, 'default-user', 'settings.json'), 'utf8');
            return JSON.parse(raw)?.extension_settings?.memory_graph?.enabled === false;
        }, { timeout: 15_000 }).toBe(true);
        await closeWorkbench(page);
    });

    test('narrow mobile viewport (<= 640px) switches to compact floating window and navigates all workspaces', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');

        await openWorkbench(page);
        const layer = workbenchLayer(page);
        const win = workbenchWindow(page);

        await expect(layer).toHaveClass(/is-compact/);
        await expect(layer).toHaveClass(/is-sheet/);
        await expect(layer.locator('.wb-scrim')).toBeVisible();

        await switchWorkbenchTab(page, 'home');
        await expect(win.locator('.wb-h2')).toHaveText(/^(Overview|总览|總覽)$/);
        await expect(win.locator('.wb-cards .wb-card')).toHaveCount(4);

        await switchWorkbenchTab(page, 'settings');
        await expect(win.locator('.wb-h2').filter({ hasText: /^(Settings|设置|設置)$/ })).toBeVisible();

        await switchWorkbenchTab(page, 'ask');
        await expect(win.locator('.wb-chat .wb-input')).toBeVisible();

        await switchWorkbenchTab(page, 'hist');
        await expect(win.locator('.wb-h2').filter({ hasText: /^(Change history|改动记录|改動記錄)$/ })).toBeVisible();

        await switchWorkbenchTab(page, 'ws:memory');
        await expect(win.locator('.mlens')).toHaveClass(/is-compact/);
        await expect(win.locator('.mlens .ml-bottomnav')).toBeVisible();

        await switchWorkbenchTab(page, 'ws:orch');
        await expect(win.locator('.olens')).toHaveClass(/is-compact/);
        await expect(win.locator('.olens .ol-flow-head h2')).toBeVisible();

        // Compact mode picker selects an execution mode and closes cleanly.
        await win.locator('.olens .ol-mobilebar .ol-modebtn').click();
        const compactMenu = win.locator('.olens > .ol-menu');
        await expect(compactMenu).toBeVisible();
        const initialModeText = (await win.locator('.olens .ol-mobilebar .ol-modebtn-value').textContent()).trim();
        const targetItem = compactMenu.locator('[role="menuitemradio"][aria-checked="false"]').first();
        const targetModeLabel = (await targetItem.locator('.ol-menu-title').textContent()).trim();
        await targetItem.click();
        await expect(compactMenu).toBeHidden();
        await expect(win.locator('.olens .ol-mobilebar .ol-modebtn-value')).toHaveText(targetModeLabel);
        expect(targetModeLabel).not.toBe(initialModeText);

        // Restore original mode and verify agent card opens/closes inspector sheet.
        await win.locator('.olens .ol-mobilebar .ol-modebtn').click();
        await compactMenu.locator('[role="menuitemradio"]').filter({
            has: page.locator('.ol-menu-title', { hasText: initialModeText }),
        }).first().click();
        await expect(compactMenu).toBeHidden();

        await win.locator('.olens .ol-card').first().click();
        await expect(win.locator('.olens')).toHaveClass(/sheet-open/);
        await expect(win.locator('.olens .ol-inspector')).toBeVisible();
        await win.locator('.olens .ol-scrim').click({ position: { x: 8, y: 8 } });
        await expect(win.locator('.olens')).not.toHaveClass(/sheet-open/);
        await expect(win.locator('.olens .ol-inspector')).toBeHidden();

        await closeWorkbench(page);
    });
});
