// tests/e2e/workbench/09-simple-mode-onboarding-and-ask-edits.e2e.js
//
// End-to-end real-browser coverage for Project 2:
//   1. First-run onboarding (`onboarding: true`) on two isolated fresh accounts:
//      - Dismissing core welcome prompt triggers Quick Setup sequentially;
//        "Configure later" writes zero extension mutations, does not re-open
//        on reload, and leaves new user in Simple mode.
//      - Confirming "Long story memory" applies Memory Graph Balanced tier and
//        persists Simple mode + settings across reload.
//   2. Existing user (`markOnboarded`) defaults to Advanced mode, customizes
//      Memory Graph settings, switches Simple <-> Advanced with zero overwrite
//      ("Custom configuration" pill shown), applies a bundle, reloads, and
//      undoes cleanly from Change history.
//   3. Unified AI Assistant edits `/settings/chat_completion.json` and
//      `/settings/extensions/search_tools.json` via `wb_edit` backed by `mockLLM`,
//      renders an inline Unified Diff card with Undo, persists across reload, and
//      undoes cleanly via `diff3` revert.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { createLukerClient } from '../../../src/cli/client.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    markOnboarded,
} from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait } from '../_lib/page.js';
import {
    closeWorkbench,
    openWorkbench,
    selectEarlierAskSession,
    switchWorkbenchTab,
    workbenchLayer,
    workbenchWindow,
} from '../_lib/ui-workbench.js';
import { setMgSettings } from '../_lib/ui-mg-varops.js';

function readSettingsJson(server) {
    return JSON.parse(readFileSync(resolve(server.dataRoot, 'default-user', 'settings.json'), 'utf8'));
}

async function dismissCoreOnboardingDialogsIfShown(page) {
    // Wait for either a core settings-onboarding dialog (notification / keep-alive)
    // or Workbench Quick Setup modal to mount from the sequential queue.
    const anyModal = page.locator('dialog.popup.so-dialog, dialog.popup.lw-onb-dialog').first();
    await expect(anyModal).toBeVisible({ timeout: 20_000 });

    for (let i = 0; i < 3; i += 1) {
        const coreDialog = page.locator('dialog.popup.so-dialog').first();
        if (!(await coreDialog.isVisible().catch(() => false))) break;
        const laterBtn = coreDialog.locator('button.popup-btn.is-ghost').first();
        await expect(laterBtn).toBeVisible({ timeout: 5_000 });
        await laterBtn.click();
        await coreDialog.waitFor({ state: 'detached', timeout: 10_000 });
    }
}

async function reloadAndAwaitOnboardingQueue(page, baseURL) {
    const whatsNewRes = page.waitForResponse(
        res => new URL(res.url()).pathname === '/api/users/whats-new',
        { timeout: 20_000 },
    );
    await reloadAndAwait(page, baseURL);
    await whatsNewRes;
    await page.evaluate(() => new Promise(resolveRaf => requestAnimationFrame(() => requestAnimationFrame(resolveRaf))));
}

async function sendSimpleAskQuestion(page, win, question, timeoutMs = 60_000) {
    await win.locator('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="ask"]').click();
    const input = win.locator('.wb-chat .wb-input').first();
    await expect(input).toBeVisible({ timeout: 10_000 });
    await input.fill(question);
    await win.locator('.wb-chat .wb-send').first().click();
    await page.waitForFunction(
        () => {
            const btn = document.querySelector('.wbench .wb-chat .wb-send');
            const live = document.querySelector('.wbench .wb-reads.is-live');
            return Boolean(btn) && !btn.disabled && !live;
        },
        null,
        { timeout: timeoutMs },
    );
}

test.describe('Workbench Simple mode, Quick Setup onboarding, and Ask proposals', () => {
    test.setTimeout(180_000);

    test('fresh account Configure later leaves zero extension mutations, does not re-open on reload, and keeps user in Simple mode', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'workbench',
            scenarioId: '09-fresh-configure-later',
            onboarding: true,
            extraConfig: { storage: { mode: 'fs' } },
        });

        await awaitMainUI(page, server.baseURL);
        await dismissCoreOnboardingDialogsIfShown(page);

        const quickSetup = page.locator('dialog.popup.lw-onb-dialog');
        await expect(quickSetup).toBeVisible({ timeout: 15_000 });
        await expect(quickSetup.locator('.lw-onb-card[data-value="long-story-memory"]')).toHaveAttribute('aria-checked', 'true');

        // Click Configure later: marks prompt completed with zero extension setting writes.
        const saveReq = page.waitForResponse(
            res => {
                const p = new URL(res.url()).pathname;
                return (p === '/api/settings/patch' || p === '/api/settings/save') && res.request().method() === 'POST' && res.ok();
            },
            { timeout: 10_000 },
        );
        await quickSetup.locator('.lw-onb-foot button.popup-btn.is-ghost').click();
        await quickSetup.waitFor({ state: 'detached', timeout: 10_000 });
        await saveReq;

        await expect.poll(() => readSettingsJson(server).power_user?.luker_onboarding_completed || [])
            .toContain('workbench_quick_setup');

        const diskAfterDismiss = readSettingsJson(server);
        expect(diskAfterDismiss.extension_settings?.memory_graph?.enabled).not.toBe(true);
        expect(diskAfterDismiss.extension_settings?.orchestrator?.enabled).not.toBe(true);
        expect(diskAfterDismiss.extension_settings?.search_tools?.enabled).not.toBe(true);
        expect(diskAfterDismiss.extension_settings?.sd?.illustration?.enabled).not.toBe(true);
        expect(diskAfterDismiss.extension_settings?.workbench?.uiMode).toBe('simple');
        expect(diskAfterDismiss.extension_settings?.workbench?.dismissed).toBeUndefined();

        // First-run user defaults to Simple mode on initial boot.
        const win = await openWorkbench(page, { via: 'topbar' });
        await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'simple');
        await expect(win.locator('.wb-sh-home')).toBeVisible();
        await closeWorkbench(page);

        // Reload browser even after clearing localStorage: Quick Setup must NOT re-open, and persisted Simple mode remains intact.
        await page.evaluate(() => window.localStorage.clear());
        await reloadAndAwaitOnboardingQueue(page, server.baseURL);
        await expect(page.locator('dialog.popup.lw-onb-dialog')).toHaveCount(0);
        await expect(page.locator('dialog.popup.so-dialog')).toHaveCount(0);

        await openWorkbench(page, { via: 'topbar' });
        await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'simple');
        await expect(workbenchWindow(page).locator('.wb-sh-home')).toBeVisible();
        await closeWorkbench(page);
    });

    test('second fresh account confirming Long story memory applies Memory Graph Balanced tier and persists across reload', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'workbench',
            scenarioId: '09-fresh-confirm-bundle',
            onboarding: true,
            extraConfig: { storage: { mode: 'fs' } },
        });

        await awaitMainUI(page, server.baseURL);
        await dismissCoreOnboardingDialogsIfShown(page);

        const quickSetup = page.locator('dialog.popup.lw-onb-dialog');
        await expect(quickSetup).toBeVisible({ timeout: 15_000 });

        const longStoryCard = quickSetup.locator('.lw-onb-card[data-value="long-story-memory"]');
        await expect(longStoryCard).toBeVisible();
        await longStoryCard.click();
        await expect(longStoryCard).toHaveAttribute('aria-checked', 'true');

        await quickSetup.locator('.lw-onb-foot button.popup-btn.is-primary').click();
        await quickSetup.waitFor({ state: 'detached', timeout: 10_000 });

        await expect.poll(() => {
            const s = readSettingsJson(server);
            return {
                completed: s.power_user?.luker_onboarding_completed || [],
                mgEnabled: s.extension_settings?.memory_graph?.enabled,
                updateEvery: s.extension_settings?.memory_graph?.updateEvery,
                recentMsgs: s.extension_settings?.memory_graph?.llmVisibleRecentMessages,
                searchEnabled: s.extension_settings?.search_tools?.enabled,
                orchEnabled: s.extension_settings?.orchestrator?.enabled,
            };
        }, { timeout: 10_000 }).toMatchObject({
            completed: expect.arrayContaining(['workbench_quick_setup']),
            mgEnabled: true,
            updateEvery: 2,
            recentMsgs: 5,
            searchEnabled: false,
            orchEnabled: false,
        });

        // Reload browser: Quick Setup stays dismissed and Balanced Memory Graph + Simple mode persist.
        await reloadAndAwaitOnboardingQueue(page, server.baseURL);
        await expect(page.locator('dialog.popup.lw-onb-dialog')).toHaveCount(0);

        const liveAfterReload = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return {
                uiMode: ctx.getExtensionApi('workbench')?.getUiMode?.(),
                mgEnabled: ctx.extensionSettings?.memory_graph?.enabled,
                updateEvery: ctx.extensionSettings?.memory_graph?.updateEvery,
                recentMsgs: ctx.extensionSettings?.memory_graph?.llmVisibleRecentMessages,
            };
        });
        expect(liveAfterReload).toEqual({
            uiMode: 'simple',
            mgEnabled: true,
            updateEvery: 2,
            recentMsgs: 5,
        });

        const win = await openWorkbench(page, { via: 'topbar' });
        await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'simple');
        await expect(win.locator('[data-matched-bundle="long-story-memory"]')).toBeVisible();
        const mgCard = win.locator('[data-module-id="memory-graph"]');
        await expect(mgCard.locator('.wb-sh-tier-seg .lw-seg-btn[aria-pressed="true"]')).toHaveText(/^(Balanced|均衡)$/);
        await closeWorkbench(page);
    });

    test('existing user keeps custom settings across Simple <-> Advanced, reloads and undoes bundle, then approves and undoes Ask proposals across reload', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        const server = await startServer({
            scope: resources,
            batchKey: 'workbench',
            scenarioId: '09-existing-switch-and-ask',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

        try {
            await awaitMainUI(page, server.baseURL);

            // 1. Existing user defaults to Advanced mode.
            const win = await openWorkbench(page, { via: 'topbar' });
            await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'advanced');
            await expect(win.locator('.wb-rail')).toBeVisible();

            // Customize Memory Graph into a non-bundle cadence configuration via real UI.
            await setMgSettings(page, {
                enabled: true,
                updateEvery: 7,
                llmVisibleRecentMessages: 2,
            });
            await expect.poll(() => readSettingsJson(server).extension_settings?.memory_graph).toMatchObject({
                enabled: true,
                updateEvery: 7,
                llmVisibleRecentMessages: 2,
            });

            // 2. Switch to Simple mode -> displays Custom configuration without overwriting custom MG settings.
            await switchWorkbenchTab(page, 'home');
            await win.locator('.wb-home-title-row button').first().click();
            await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'simple');
            await expect(win.locator('.wb-sh-home')).toBeVisible();
            await expect(win.locator('[data-custom-configuration="true"]')).toBeVisible();

            const liveInSimple = await page.evaluate(() => {
                const mg = window.Luker.getContext().extensionSettings?.memory_graph;
                return { enabled: mg?.enabled, updateEvery: mg?.updateEvery, recent: mg?.llmVisibleRecentMessages };
            });
            expect(liveInSimple).toEqual({ enabled: true, updateEvery: 7, recent: 2 });

            // Switch back to Advanced mode -> custom settings remain untouched.
            await win.locator('.wb-sh-adv-btn').click();
            await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'advanced');
            await expect(win.locator('.wb-rail')).toBeVisible();
            const liveBackInAdv = await page.evaluate(() => {
                const mg = window.Luker.getContext().extensionSettings?.memory_graph;
                return { enabled: mg?.enabled, updateEvery: mg?.updateEvery, recent: mg?.llmVisibleRecentMessages };
            });
            expect(liveBackInAdv).toEqual({ enabled: true, updateEvery: 7, recent: 2 });

            // 3. Switch to Simple mode, apply "Web Research" bundle, reload, and undo in Change history.
            await switchWorkbenchTab(page, 'home');
            await win.locator('.wb-home-title-row button').first().click();
            await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'simple');

            await win.locator('[data-apply-bundle="web-research"]').click();
            await expect(win.locator('[data-matched-bundle="web-research"]')).toBeVisible({ timeout: 10_000 });
            await expect.poll(() => {
                const s = readSettingsJson(server);
                return {
                    mgEnabled: s.extension_settings?.memory_graph?.enabled,
                    searchEnabled: s.extension_settings?.search_tools?.enabled,
                    fc: s.oai_settings?.function_calling,
                };
            }, { timeout: 10_000 }).toEqual({
                mgEnabled: false,
                searchEnabled: true,
                fc: true,
            });

            // Reload browser and undo from History.
            await reloadAndAwait(page, server.baseURL);
            const winReloaded = await openWorkbench(page, { via: 'topbar' });
            await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'simple');
            await winReloaded.locator('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="hist"]').click();

            const histUndoBtn = winReloaded.locator('.wb-hist-item button').filter({
                hasText: /^(Undo|撤销|復原)$/i,
            }).first();
            await expect(histUndoBtn).toBeVisible({ timeout: 10_000 });
            await histUndoBtn.click();

            await expect.poll(() => {
                const s = readSettingsJson(server);
                return {
                    mgEnabled: s.extension_settings?.memory_graph?.enabled,
                    updateEvery: s.extension_settings?.memory_graph?.updateEvery,
                    recent: s.extension_settings?.memory_graph?.llmVisibleRecentMessages,
                    searchEnabled: s.extension_settings?.search_tools?.enabled,
                };
            }, { timeout: 10_000 }).toEqual({
                mgEnabled: true,
                updateEvery: 7,
                recent: 2,
                searchEnabled: false,
            });

            // 4. Unified AI Assistant direct VFS edits + inline Diff card + cross-reload Undo.
            const initialContextSize = await page.evaluate(() => Number(window.Luker.getContext().chatCompletionSettings?.openai_max_context || 0));
            const initialFc = await page.evaluate(() => Boolean(window.Luker.getContext().chatCompletionSettings?.function_calling));
            expect(initialContextSize).toBeGreaterThan(0);
            const proposedContextSize = 16384;
            expect(proposedContextSize).not.toBe(initialContextSize);

            mock.scriptCompletion((req) => {
                if (req.turn === 0) {
                    return {
                        toolCalls: [
                            {
                                name: 'wb_edit',
                                arguments: {
                                    path: '/settings/chat_completion.json',
                                    old_string: `"openai_max_context": ${initialContextSize}`,
                                    new_string: `"openai_max_context": ${proposedContextSize}`,
                                },
                            },
                            {
                                name: 'wb_edit',
                                arguments: {
                                    path: '/settings/extensions/search_tools.json',
                                    old_string: '"enabled": false',
                                    new_string: '"enabled": true',
                                },
                            },
                        ],
                    };
                }
                return {
                    text: 'Updated context size to 16384 and enabled Search Tools.',
                };
            });

            await sendSimpleAskQuestion(page, winReloaded, 'Increase my context size and turn on Search Tools.');
            mock.clearScriptedCompletion();

            const diffCard = winReloaded.locator('.wb-diff-card').last();
            await expect(diffCard).toBeVisible({ timeout: 10_000 });
            await expect(diffCard.locator('.wb-diff-item')).toHaveCount(2);
            await expect(diffCard.locator('.wb-diff-undo-btn')).toBeVisible();

            await expect.poll(() => {
                const s = readSettingsJson(server);
                return {
                    maxContext: Number(s.oai_settings?.openai_max_context || 0),
                    searchEnabled: Boolean(s.extension_settings?.search_tools?.enabled),
                };
            }, { timeout: 10_000 }).toEqual({
                maxContext: proposedContextSize,
                searchEnabled: true,
            });

            // Reload browser, reopen that Ask session, confirm persistence, and click inline Undo.
            await reloadAndAwait(page, server.baseURL);
            const winAfterReload = await openWorkbench(page, { via: 'topbar' });
            await expect(workbenchLayer(page)).toHaveAttribute('data-ui-mode', 'simple');
            await winAfterReload.locator('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="ask"]').click();
            await selectEarlierAskSession(page);

            const persistedDiffCard = winAfterReload.locator('.wb-diff-card').last();
            await expect(persistedDiffCard).toBeVisible({ timeout: 10_000 });
            const inlineUndoBtn = persistedDiffCard.locator('.wb-diff-undo-btn');
            await expect(inlineUndoBtn).toBeVisible();
            await inlineUndoBtn.click();

            await expect(persistedDiffCard).toHaveClass(/is-undone/, { timeout: 10_000 });
            await expect.poll(() => {
                const s = readSettingsJson(server);
                return {
                    maxContext: Number(s.oai_settings?.openai_max_context || 0),
                    searchEnabled: Boolean(s.extension_settings?.search_tools?.enabled),
                    fc: Boolean(s.oai_settings?.function_calling),
                };
            }, { timeout: 10_000 }).toEqual({
                maxContext: initialContextSize,
                searchEnabled: false,
                fc: initialFc,
            });

            await closeWorkbench(page);
        } finally {
            await mock.stop();
        }
    });

    test('CLI and MCP edits stream live into Workbench Change history with zero localStorage and undo persistently across reload', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'workbench',
            scenarioId: '09-cli-mcp-live-change-history',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded(server);

        // Seed a global variable for CLI & MCP edits
        const cliClient = createLukerClient({ url: server.baseURL, source: 'cli', sessionId: 'luker-cli' });
        const mcpClient = createLukerClient({ url: server.baseURL, source: 'mcp', sessionId: 'luker-mcp' });
        await cliClient.write('/settings/global_variables.json', JSON.stringify({
            chapter: '1',
            companion: 'Lyra',
        }, null, 2));

        await awaitMainUI(page, server.baseURL);

        // Wait for ai-bridge WebSocket to finish connecting so live turn broadcasts reach this tab
        await expect.poll(async () => {
            const env = await cliClient.getEnv();
            return Boolean(env?.pageConnected);
        }, { timeout: 15_000 }).toBe(true);

        const win = await openWorkbench(page, { via: 'topbar' });
        await switchWorkbenchTab(page, 'history');

        // 1. CLI edit auto-records & streams live into Change history without page reload
        const cliEdit = await cliClient.edit('/settings/global_variables.json', {
            old_string: '"chapter": "1"',
            new_string: '"chapter": "2"',
        });
        expect(cliEdit.ok).toBe(true);
        expect(cliEdit.turnId).toMatch(/^auto_/);

        const cliRow = win.locator(`.wb-hist-item[data-turn-id="${cliEdit.turnId}"]`);
        await expect(cliRow).toBeVisible({ timeout: 15_000 });
        await expect(cliRow).toContainText('CLI');

        // 2. MCP edit also auto-records & streams live with MCP origin
        const mcpEdit = await mcpClient.edit('/settings/global_variables.json', {
            old_string: '"companion": "Lyra"',
            new_string: '"companion": "Seraphina"',
        });
        expect(mcpEdit.ok).toBe(true);
        expect(mcpEdit.turnId).toMatch(/^auto_/);

        const mcpRow = win.locator(`.wb-hist-item[data-turn-id="${mcpEdit.turnId}"]`);
        await expect(mcpRow).toBeVisible({ timeout: 15_000 });
        await expect(mcpRow).toContainText('MCP');

        // 3. Filter chips isolate CLI vs MCP entries accurately
        await win.locator('.wb-filters .wb-chip', { hasText: /^CLI$/ }).click();
        await expect(cliRow).toBeVisible();
        await expect(mcpRow).toHaveCount(0);

        await win.locator('.wb-filters .wb-chip', { hasText: /^MCP$/ }).click();
        await expect(mcpRow).toBeVisible();
        await expect(cliRow).toHaveCount(0);

        // Return to All filter
        await win.locator('.wb-filters .wb-chip').first().click();
        await expect(cliRow).toBeVisible();
        await expect(mcpRow).toBeVisible();

        // 4. Confirm zero legacy business data keys were written to browser localStorage
        const legacyLocalKeys = await page.evaluate(() => {
            const keys = [];
            for (let i = 0; i < window.localStorage.length; i += 1) {
                const k = window.localStorage.key(i) || '';
                if (k.startsWith('workbench.history.v1') || k.startsWith('orchestraLens.history.v1') || k.startsWith('wb.firstRunSimple')) {
                    keys.push(k);
                }
            }
            return keys;
        });
        expect(legacyLocalKeys).toEqual([]);

        // 5. Undo CLI turn via real UI click -> chapter reverts to "1" while newer independent MCP edit ("Seraphina") is preserved!
        await cliRow.locator('button').first().click();
        await expect(cliRow).toHaveClass(/is-undone/, { timeout: 15_000 });

        await expect.poll(() => {
            const s = readSettingsJson(server);
            return s.extension_settings?.variables?.global || {};
        }, { timeout: 10_000 }).toEqual({
            chapter: '1',
            companion: 'Seraphina',
        });

        // 6. Clear browser localStorage + reload page -> server-authoritative reverted status persists
        await page.evaluate(() => window.localStorage.clear());
        await reloadAndAwait(page, server.baseURL);
        const winReloaded = await openWorkbench(page, { via: 'topbar' });
        await switchWorkbenchTab(page, 'history');

        const reloadedCliRow = winReloaded.locator(`.wb-hist-item[data-turn-id="${cliEdit.turnId}"]`);
        const reloadedMcpRow = winReloaded.locator(`.wb-hist-item[data-turn-id="${mcpEdit.turnId}"]`);
        await expect(reloadedCliRow).toBeVisible({ timeout: 15_000 });
        await expect(reloadedCliRow).toHaveClass(/is-undone/);
        await expect(reloadedMcpRow).toBeVisible();
        await expect(reloadedMcpRow).not.toHaveClass(/is-undone/);

        // Server turn index confirms authoritative status='reverted'
        const serverTurns = await cliClient.listTurns();
        expect(serverTurns.turns.find(t => t.turnId === cliEdit.turnId)?.status).toBe('reverted');
        expect(serverTurns.turns.find(t => t.turnId === mcpEdit.turnId)?.status).toBe('finalized');

        await closeWorkbench(page);
    });
});
