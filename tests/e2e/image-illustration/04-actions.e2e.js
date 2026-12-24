import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI, openExtensionsDrawer, openInlineDrawer, closeAnyOpenTopSettingsDrawer,
    selectCharacterByName, sendMessageAndAwaitReply, swipeRightOnLatest, connectViaApiDrawer,
} from '../_lib/page.js';
import {
    closeWorkbench, openExtensionSettingsCard, setExtensionSettingField, setExtensionSettingMaster,
} from '../_lib/ui-workbench.js';
import { startSdWebUiMock } from '../_lib/sdMock.js';

const MAIN_REPLY = '*Ash sets the brass spyglass on the chart and studies the reef.*';
const IMAGE_PROMPT = '1girl, brass spyglass, dusk';

let server, mock, sdMock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    sdMock = await startSdWebUiMock();
    mock = await startMockLLM();
    mock.scriptCompletion(({ toolNames, userMessages }) => {
        if (toolNames.includes('add_image_prompt')) {
            if (userMessages.some(text => text.includes('Two prompts'))) {
                return {
                    toolCalls: [
                        {
                            name: 'add_image_prompt',
                            arguments: { prompt: '1girl, two prompts, dusk', insert_after: 'Two prompts', insert_before: 'please.' },
                        },
                        {
                            name: 'add_image_prompt',
                            arguments: { prompt: '1girl, two prompts, dawn', insert_after: 'Two prompts', insert_before: 'please.' },
                        },
                    ],
                };
            }
            return {
                tool: 'add_image_prompt',
                arguments: {
                    prompt: IMAGE_PROMPT,
                    insert_after: 'brass spyglass',
                    insert_before: 'on the chart',
                },
            };
        }
        if (userMessages.some(text => text.includes('Two prompts'))) {
            return { text: 'Two prompts please. *Ash lifts the lantern.*' };
        }
        return { text: MAIN_REPLY };
    });
    server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '04-actions' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, api: 'custom' });

    const sp = resolve(server.dataRoot, 'default-user', 'settings.json');
    const s = JSON.parse(readFileSync(sp, 'utf8'));
    s.extension_settings = s.extension_settings || {};
    s.extension_settings.sd = {
        ...(s.extension_settings.sd || {}),
        source: 'auto',
        auto_url: sdMock.baseURL,
        auto_auth: '',
        model: 'mock-model',
        sampler: 'DDIM',
        scheduler: 'normal',
        steps: 20,
        scale: 7,
        vae: '',
        width: 64,
        height: 64,
        prompt_prefix: '',
        negative_prompt: '',
    };
    writeFileSync(sp, JSON.stringify(s, null, 4));
    await server.restart();
});

test.afterAll(async () => {
    await mock?.stop();
    await sdMock?.stop();
});

async function configureSdSourceViaUi(page, { source, comfyType = null, img2imgEnabled = null } = {}) {
    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'sd_container');
    await page.locator('#sd_source').selectOption(source);
    if (comfyType !== null) {
        await page.locator('#sd_comfy_type').selectOption(comfyType);
    }
    if (typeof img2imgEnabled === 'boolean') {
        const cb = page.locator('#sd_img2img_enabled');
        if (img2imgEnabled) await cb.check();
        else await cb.uncheck();
    }
    if (source === 'auto') {
        await expect.poll(
            () => page.locator('#sd_model option').count(),
            { timeout: 10_000 },
        ).toBeGreaterThan(0);
    }
    await closeAnyOpenTopSettingsDrawer(page);
}

async function latestMessageState(page) {
    return page.evaluate(() => {
        const message = window.Luker.getContext().chat.at(-1);
        return {
            mes: String(message?.mes || ''),
            records: Array.isArray(message?.extra?.illustrations) ? message.extra.illustrations : [],
            swipeId: message?.swipe_id ?? 0,
            swipes: message?.swipes || [],
            swipeInfo: message?.swipe_info || [],
        };
    });
}

test.describe('illustration actions', () => {
    test('regenerates, edits, deletes and lists prompt history', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectViaApiDrawer(page);
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await page.waitForTimeout(1500);
        await closeWorkbench(page);

        await sendMessageAndAwaitReply(page, 'Show me the chart.');
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return Array.isArray(message?.extra?.illustrations) && message.extra.illustrations.length > 0;
        }, null, { timeout: 60_000 });

        const first = await latestMessageState(page);
        expect(first.records).toHaveLength(1);
        const originalRecord = first.records[0];
        const messageId = await page.evaluate(() => window.Luker.getContext().chat.length - 1);
        await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            window.__sdMessageEvents = [];
            ctx.eventSource.on(ctx.eventTypes.MESSAGE_EDITED, id => window.__sdMessageEvents.push(['edited', id]));
            ctx.eventSource.on(ctx.eventTypes.MESSAGE_UPDATED, id => window.__sdMessageEvents.push(['updated', id]));
        });

        // 1. Clicking the inline image opens the action dialog.
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await expect(page.locator('#sd_illustration_actions .sd_illustration_actions_buttons')).toHaveCSS('justify-content', 'center');

        // Viewer content stays symmetric inside the popup and zoom badge clears the close button.
        const viewerLayout = await page.evaluate(() => {
            const content = document.querySelector('dialog.popup[open] .popup-content');
            const viewer = document.querySelector('#sd_illustration_actions');
            const contentStyle = getComputedStyle(content);
            const contentRect = content.getBoundingClientRect();
            const viewerRect = viewer.getBoundingClientRect();
            return {
                paddingLeft: parseFloat(contentStyle.paddingLeft),
                paddingRight: parseFloat(contentStyle.paddingRight),
                viewerInsetLeft: viewerRect.left - contentRect.left,
                viewerInsetRight: contentRect.right - viewerRect.right,
            };
        });
        expect(viewerLayout.paddingRight).toBe(viewerLayout.paddingLeft);
        expect(Math.abs(viewerLayout.viewerInsetRight - viewerLayout.viewerInsetLeft)).toBeLessThanOrEqual(1);

        await page.locator('#sd_illustration_viewer_img').click();
        const zoomBadge = page.locator('#sd_illustration_viewer_media .luker-img-zoom-badge');
        await expect(zoomBadge).toBeVisible();
        const controlsOverlap = await page.evaluate(() => {
            const badge = document.querySelector('#sd_illustration_viewer_media .luker-img-zoom-badge');
            const close = document.querySelector('dialog.popup[open] > .popup-button-close');
            const badgeRect = badge.getBoundingClientRect();
            const closeRect = close.getBoundingClientRect();
            const overlapX = Math.min(badgeRect.right, closeRect.right) - Math.max(badgeRect.left, closeRect.left);
            const overlapY = Math.min(badgeRect.bottom, closeRect.bottom) - Math.max(badgeRect.top, closeRect.top);
            return overlapX > 0 && overlapY > 0;
        });
        expect(controlsOverlap).toBe(false);
        await zoomBadge.click();

        // 2. Regenerate creates a new child record and swaps the marker.
        await page.locator('#sd_illustration_action_regenerate').click();
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length === 2;
        }, null, { timeout: 60_000 });

        const regenerateEvents = await page.evaluate(() => window.__sdMessageEvents);
        const editedIndex = regenerateEvents.findIndex(event => event[0] === 'edited' && event[1] === messageId);
        const updatedIndex = regenerateEvents.findIndex(event => event[0] === 'updated' && event[1] === messageId);
        expect(editedIndex).toBeGreaterThanOrEqual(0);
        expect(updatedIndex).toBeGreaterThan(editedIndex);

        const regenerated = await latestMessageState(page);
        const childRecord = regenerated.records[1];
        expect(childRecord.parentId).toBe(originalRecord.id);
        expect(childRecord.imageUrl).not.toBe(originalRecord.imageUrl);
        expect(regenerated.mes).toContain(`data-illustration-id="${childRecord.id}"`);
        expect(regenerated.mes).not.toContain(`data-illustration-id="${originalRecord.id}"`);
        expect(regenerated.swipes[regenerated.swipeId]).toBe(regenerated.mes);
        expect(regenerated.swipeInfo[regenerated.swipeId].extra.illustrations).toHaveLength(2);

        // 3. Editing the prompt keeps the previous record and stores the new prompt.
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_edit_prompt').click();
        const inputPopup = page.locator('dialog.popup[open]').last();
        const promptInput = inputPopup.locator('.popup-input').last();
        await promptInput.waitFor({ state: 'visible', timeout: 5000 });
        const confirmOrder = await inputPopup.evaluate((dialog) => {
            const ok = dialog.querySelector('.popup-button-ok').getBoundingClientRect();
            const cancel = dialog.querySelector('.popup-button-cancel').getBoundingClientRect();
            return { okLeft: ok.left, cancelLeft: cancel.left, okTop: ok.top, cancelTop: cancel.top };
        });
        expect(confirmOrder.okLeft).toBeLessThan(confirmOrder.cancelLeft);
        expect(Math.abs(confirmOrder.okTop - confirmOrder.cancelTop)).toBeLessThanOrEqual(1);
        expect(await promptInput.evaluate(element => element.rows)).toBeGreaterThanOrEqual(6);
        await promptInput.fill('1girl, edited prompt, dawn');
        await inputPopup.locator('.popup-button-ok').click();
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length === 3;
        }, null, { timeout: 60_000 });

        const edited = await latestMessageState(page);
        const editedRecord = edited.records[2];
        expect(editedRecord.prompt).toBe('1girl, edited prompt, dawn');
        expect(editedRecord.parentId).toBe(childRecord.id);
        expect(edited.records[1]).toEqual(childRecord);
        expect(edited.mes).toContain(`data-illustration-id="${editedRecord.id}"`);

        // 3b. Cancelling the edit prompt discards the typed prompt and generates nothing.
        const txt2imgBeforeCancel = sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length;
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_edit_prompt').click();
        const cancelPopup = page.locator('dialog.popup[open]').last();
        await cancelPopup.locator('.popup-input').last().fill('1girl, must not be used, midnight');
        await cancelPopup.locator('.popup-button-cancel').click();
        await page.waitForTimeout(1000);
        const afterCancel = await latestMessageState(page);
        expect(afterCancel.records).toHaveLength(3);
        expect(afterCancel.mes).toBe(edited.mes);
        expect(sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img')).toHaveLength(txt2imgBeforeCancel);

        // 4. History lists earlier prompts for the current chain.
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_history').click();
        const historyList = page.locator('#sd_illustration_history_list');
        await expect(historyList).toBeVisible();
        await expect(historyList).toContainText(IMAGE_PROMPT);
        await expect(historyList).toContainText('1girl, edited prompt, dawn');
        await page.locator('#sd_illustration_history_close').click();

        // 5. Delete removes the newest record and its marker, keeping ancestors.
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_delete').click();
        const deletePopup = page.locator('dialog.popup[open]').last();
        await expect(deletePopup.locator('#sd_illustration_delete_files')).toBeVisible();
        await expect(deletePopup.locator('#sd_illustration_delete_files')).not.toBeChecked();
        await deletePopup.locator('#sd_illustration_delete_confirm').click();
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length === 2;
        }, null, { timeout: 30_000 });

        const deleted = await latestMessageState(page);
        expect(deleted.records.map(record => record.id)).toEqual([originalRecord.id, childRecord.id]);
        expect(deleted.mes).not.toContain(`data-illustration-id="${editedRecord.id}"`);
        expect(deleted.mes).toContain(`data-illustration-id="${childRecord.id}"`);
        expect(deleted.swipes[deleted.swipeId]).toBe(deleted.mes);
        expect(deleted.swipeInfo[deleted.swipeId].extra.illustrations).toHaveLength(2);

        // 6. Picking a history entry asks for the prompt before regenerating.
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await page.locator('#sd_illustration_action_history').click();
        await page.locator('#sd_illustration_history_list [data-illustration-history-id]').first().click();
        const historyPopup = page.locator('dialog.popup[open]').last();
        const historyInput = historyPopup.locator('.popup-input').last();
        await historyInput.waitFor({ state: 'visible', timeout: 5000 });
        await expect(historyInput).toHaveValue(IMAGE_PROMPT);
        const txt2imgBeforeHistory = sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length;
        await historyPopup.locator('.popup-button-cancel').click();
        await page.waitForTimeout(1000);
        expect(sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img')).toHaveLength(txt2imgBeforeHistory);

        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await page.locator('#sd_illustration_action_history').click();
        await page.locator('#sd_illustration_history_list [data-illustration-history-id]').first().click();
        const confirmPopup = page.locator('dialog.popup[open]').last();
        await confirmPopup.locator('.popup-button-ok').click();
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length === 3;
        }, null, { timeout: 60_000 });
        const fromHistory = await latestMessageState(page);
        const historyRecord = fromHistory.records[2];
        expect(historyRecord.prompt).toBe(IMAGE_PROMPT);
        expect(historyRecord.parentId).toBe(originalRecord.id);
        expect(fromHistory.mes).toContain(`data-illustration-id="${historyRecord.id}"`);
    });

    test('a swipe during regeneration discards the stale image', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectViaApiDrawer(page);
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await page.waitForTimeout(1000);
        await closeWorkbench(page);

        await sendMessageAndAwaitReply(page, 'Show me the chart again.');
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length > 0;
        }, null, { timeout: 60_000 });

        const txt2imgBefore = sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length;
        sdMock.setTxt2imgDelayMs(4500);
        try {
            await page.locator('.mes_text img[data-illustration-id]').last().click();
            await page.locator('#sd_illustration_action_regenerate').click();
            await expect.poll(
                () => sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length,
                { timeout: 10_000 },
            ).toBeGreaterThan(txt2imgBefore);

            // Disable auto-generate through the real UI so the new swipe does not trigger a new illustration.
            const sdCardForSwipe = await openExtensionSettingsCard(page, 'stable-diffusion');
            await setExtensionSettingField(sdCardForSwipe, 'autoGenerate', false);
            await closeWorkbench(page);
            await swipeRightOnLatest(page);
        } finally {
            sdMock.setTxt2imgDelayMs(0);
        }
        await page.waitForTimeout(5000);

        const state = await latestMessageState(page);
        expect(state.swipeId).toBe(1);
        expect(state.records).toHaveLength(0);
        expect(state.mes).not.toContain('data-illustration-id');
        expect(state.swipes).toHaveLength(2);
        expect(state.swipeInfo).toHaveLength(2);

        // The pending swipe slot must remain usable for further swipes.
        await swipeRightOnLatest(page);
        await page.waitForTimeout(1500);
        const secondSwipe = await latestMessageState(page);
        expect(secondSwipe.swipeId).toBe(2);
        expect(secondSwipe.swipes).toHaveLength(3);
        expect(secondSwipe.swipeInfo).toHaveLength(3);
        expect(secondSwipe.mes).not.toBe('');
    });

    test('manual generation asks before replacing existing illustrations', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectViaApiDrawer(page);
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        await setExtensionSettingField(sdCard, 'autoGenerate', false);
        await page.waitForTimeout(800);
        await closeWorkbench(page);
        await sendMessageAndAwaitReply(page, 'Show me the chart.');

        const clickGenerate = async () => {
            const lastAssistant = page.locator('.mes:not([is_user="true"]):not([is_system="true"])').last();
            const genBtn = lastAssistant.locator('.sd_illustration_gen');
            if (!(await genBtn.isVisible())) {
                await lastAssistant.locator('.extraMesButtonsHint').click();
            }
            await genBtn.click();
        };

        // First manual run replaces nothing, so no dialog appears.
        await clickGenerate();
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length === 1;
        }, null, { timeout: 60_000 });
        const first = await latestMessageState(page);
        const firstRecord = first.records[0];
        expect(first.mes).toContain(`data-illustration-id="${firstRecord.id}"`);

        // Second manual run must confirm, then drop the old marker and record.
        await clickGenerate();
        const confirmPopup = page.locator('dialog.popup[open]').last();
        await expect(confirmPopup).toContainText('This message already has illustrations. Replace them?');
        await confirmPopup.locator('.popup-button-ok').click();
        await page.waitForFunction((oldId) => {
            const message = window.Luker.getContext().chat.at(-1);
            const records = message?.extra?.illustrations || [];
            return records.length === 1 && records[0].id !== oldId;
        }, firstRecord.id, { timeout: 60_000 });

        const replaced = await latestMessageState(page);
        expect(replaced.records).toHaveLength(1);
        expect(replaced.records[0].parentId).toBeNull();
        expect(replaced.mes).toContain(`data-illustration-id="${replaced.records[0].id}"`);
        expect(replaced.mes).not.toContain(`data-illustration-id="${firstRecord.id}"`);
        expect(replaced.swipes[replaced.swipeId]).toBe(replaced.mes);
        expect(replaced.swipeInfo[replaced.swipeId].extra.illustrations).toHaveLength(1);
    });

    test('concurrent regenerations in one message show activity pill progress, never interrupt each other, and open popup without fetching ComfyUI workflow', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectViaApiDrawer(page);
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await setExtensionSettingField(sdCard, 'maxConcurrentGenerations', '2', { groupId: 'queue' });
        await expect.poll(
            () => page.evaluate(() => window.Luker.getContext().extensionSettings.sd.illustration.maxConcurrentGenerations),
            { timeout: 5000 },
        ).toBe(2);
        await closeWorkbench(page);

        await sendMessageAndAwaitReply(page, 'Two prompts');
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length === 2;
        }, null, { timeout: 60_000 });

        const initial = await latestMessageState(page);
        const [recA, recB] = initial.records;

        // Switch image source to ComfyUI with img2img enabled through the real UI controls.
        await configureSdSourceViaUi(page, { source: 'comfy', comfyType: 'standard', img2imgEnabled: true });

        // Verify clicking an illustration opens the popup from local settings without calling /api/sd/comfy/workflow.
        const workflowRequests = [];
        const workflowRouteHandler = async route => {
            workflowRequests.push(route.request().url());
            await route.continue();
        };
        await page.route('**/api/sd/comfy/workflow', workflowRouteHandler);
        await page.locator(`.mes_text img[data-illustration-id="${recA.id}"]`).click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await expect(page.locator('#sd_illustration_action_edit_from_image')).toBeVisible();
        expect(workflowRequests).toEqual([]);
        await page.locator('dialog.popup[open] .popup-button-close').last().click();
        await expect(page.locator('#sd_illustration_actions')).toHaveCount(0, { timeout: 10_000 });
        await page.unroute('**/api/sd/comfy/workflow', workflowRouteHandler);

        // Restore mock WebUI backend through the real UI controls for regeneration.
        await configureSdSourceViaUi(page, { source: 'auto' });

        sdMock.setTxt2imgDelayMs(1500);
        try {
            // Start regenerating the first image
            await page.locator(`.mes_text img[data-illustration-id="${recA.id}"]`).click();
            await expect(page.locator('#sd_illustration_actions')).toBeVisible();
            await page.locator('#sd_illustration_action_regenerate').click();

            const pill = page.locator('#luker-sd-run-panel-pill');
            await expect(pill).toBeVisible({ timeout: 5000 });
            await expect(pill).toHaveAttribute('data-tone', 'running');
            await expect(pill.locator('.activity-pill-label')).not.toBeEmpty();

            // Immediately start regenerating the second image in the same message
            await page.locator(`.mes_text img[data-illustration-id="${recB.id}"]`).click();
            await expect(page.locator('#sd_illustration_actions')).toBeVisible();
            await page.locator('#sd_illustration_action_regenerate').click();

            await expect(pill.locator('.activity-pill-label')).toContainText('· 2', { timeout: 5000 });

            // Wait for both regenerations to finish
            await page.waitForFunction(() => {
                const message = window.Luker.getContext().chat.at(-1);
                return (message?.extra?.illustrations || []).length === 4;
            }, null, { timeout: 60_000 });
        } finally {
            sdMock.setTxt2imgDelayMs(0);
        }

        await expect(page.locator('#luker-sd-run-panel-pill')).toBeHidden({ timeout: 10_000 });

        const finalState = await latestMessageState(page);
        expect(finalState.records).toHaveLength(4);
        const childA = finalState.records.find(r => r.parentId === recA.id);
        const childB = finalState.records.find(r => r.parentId === recB.id);
        expect(childA).toBeTruthy();
        expect(childB).toBeTruthy();
        expect(finalState.mes).toContain(`data-illustration-id="${childA.id}"`);
        expect(finalState.mes).toContain(`data-illustration-id="${childB.id}"`);
        expect(finalState.mes).not.toContain(`data-illustration-id="${recA.id}"`);
        expect(finalState.mes).not.toContain(`data-illustration-id="${recB.id}"`);
    });
});
