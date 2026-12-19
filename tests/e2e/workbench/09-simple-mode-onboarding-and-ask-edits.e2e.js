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
//   3. Ask emits `wb_propose_chat_setting` + `wb_propose_feature_setting` +
//      `wb_answer` backed by `mockLLM`: verifies zero mutations before user
//      approval, clicks "Apply selected", reloads, and undoes from inline Undo.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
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
        expect(diskAfterDismiss.extension_settings?.workbench).toEqual({ uiMode: 'simple' });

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

            // 4. Ask modification proposals + approval + cross-reload inline Undo.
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
                                name: 'wb_propose_chat_setting',
                                arguments: {
                                    key: 'openai_max_context',
                                    value: proposedContextSize,
                                    reason: 'Provide extra context capacity for long roleplay.',
                                },
                            },
                            {
                                name: 'wb_propose_feature_setting',
                                arguments: {
                                    feature: 'search-tools',
                                    tier: 'free-auto',
                                    reason: 'Enable free zero-key web search.',
                                },
                            },
                        ],
                    };
                }
                return {
                    toolCalls: [{
                        name: 'wb_answer',
                        arguments: {
                            text: 'Prepared two staged updates: enlarge context size and enable free web search.',
                        },
                    }],
                };
            });

            await sendSimpleAskQuestion(page, winReloaded, 'Increase my context size and turn on free web search.');
            mock.clearScriptedCompletion();

            const propCard = winReloaded.locator('.wb-ask-prop-card').last();
            await expect(propCard).toBeVisible({ timeout: 10_000 });
            await expect(propCard.locator('.wb-ask-prop-row')).toHaveCount(2);

            // Before clicking Apply selected, zero changes have occurred.
            const beforeApply = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    maxContext: Number(ctx.chatCompletionSettings?.openai_max_context || 0),
                    searchEnabled: Boolean(ctx.extensionSettings?.search_tools?.enabled),
                };
            });
            expect(beforeApply).toEqual({
                maxContext: initialContextSize,
                searchEnabled: false,
            });

            await propCard.locator('.wb-ask-prop-apply-btn').click();
            const appliedCard = winReloaded.locator('.wb-ask-prop-applied').last();
            await expect(appliedCard).toBeVisible({ timeout: 10_000 });
            await expect(appliedCard.locator('.wb-ask-prop-undo-btn')).toBeVisible();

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

            const earlierMenu = winAfterReload.locator('select.wb-chat-hist').first();
            await expect(earlierMenu).toBeVisible({ timeout: 10_000 });
            await expect.poll(() => earlierMenu.locator('option').count(), { timeout: 10_000 }).toBeGreaterThan(1);
            const sessionValue = await earlierMenu.locator('option').nth(1).getAttribute('value');
            await earlierMenu.selectOption(String(sessionValue));

            const persistedAppliedCard = winAfterReload.locator('.wb-ask-prop-applied').last();
            await expect(persistedAppliedCard).toBeVisible({ timeout: 10_000 });
            const inlineUndoBtn = persistedAppliedCard.locator('.wb-ask-prop-undo-btn');
            await expect(inlineUndoBtn).toBeVisible();
            await inlineUndoBtn.click();

            await expect(persistedAppliedCard).toHaveClass(/is-undone/, { timeout: 10_000 });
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
});
