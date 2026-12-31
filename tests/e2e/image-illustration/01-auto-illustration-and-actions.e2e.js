// tests/e2e/image-illustration/01-auto-illustration-and-actions.e2e.js
//
// Consolidated Image Illustration settings, automatic illustration,
// inline actions (regenerate/edit/delete/history/concurrency), and lifecycle tests.

import { chmodSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    connectViaApiDrawer,
    deleteMessageViaUI,
    openExtensionsDrawer,
    openInlineDrawer,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    swipeRightOnLatest,
} from '../_lib/page.js';
import { accountWindow, openAccountTab, windowConfirm } from '../_lib/account-window.js';
import {
    clickExtensionSettingButton,
    closeWorkbench,
    getExtensionSettingField,
    openExtensionSettingsCard,
    selectWorkbenchTab,
    setExtensionSettingField,
    setExtensionSettingMaster,
    switchWorkbenchTab,
    workbenchWindow,
} from '../_lib/ui-workbench.js';
import { startSdWebUiMock } from '../_lib/sdMock.js';
import { LEGACY_DEFAULT_NATURAL_ILLUSTRATION_PROMPT } from '../../../public/scripts/extensions/stable-diffusion/illustration/presets.js';

const MAIN_REPLY = '*Ash sets the brass spyglass on the chart and studies the reef.*';
const IMAGE_PROMPT = '1girl, brass spyglass, dusk';

async function configureSdAutoInPage(page, sdBaseURL) {
    await page.evaluate((baseURL) => {
        const ctx = window.Luker.getContext();
        const sd = ctx.extensionSettings.sd;
        sd.source = 'auto';
        sd.auto_url = baseURL;
        sd.auto_auth = '';
        sd.model = 'mock-model';
        sd.sampler = 'DDIM';
        sd.scheduler = 'normal';
        sd.steps = 20;
        sd.scale = 7;
        sd.vae = '';
        sd.width = 64;
        sd.height = 64;
        sd.prompt_prefix = '';
        sd.negative_prompt = '';
        ctx.saveSettingsDebounced();
    }, sdBaseURL);
}

test.describe.serial('Illustration prompt settings and migrations', () => {
    let scope, server;

    const promptFields = [
        { key: 'illustrationPrompt', fieldKey: 'preset.illustrationPrompt', groupId: 'prompts', asksStyle: true },
        { key: 'studioPrompt', fieldKey: 'preset.studioPrompt', groupId: 'prompts', asksStyle: true },
        { key: 'explorationPrompt', fieldKey: 'preset.explorationPrompt', groupId: 'profile-agent', asksStyle: false },
    ];

    function readSettings() {
        return JSON.parse(readFileSync(join(server.dataRoot, 'default-user/settings.json'), 'utf8')).extension_settings.sd.illustration;
    }

    function readCurrentPreset() {
        const settings = readSettings();
        return settings.presets.find(preset => preset.id === settings.currentPresetId);
    }

    async function uiText(page, text) {
        return page.evaluate(value => window.Luker.getContext().translate(value), text);
    }

    async function openIllustrationCard(page) {
        return openExtensionSettingsCard(page, 'stable-diffusion');
    }

    async function openPromptField(page, fieldKey, groupId) {
        const card = await openIllustrationCard(page);
        const row = await getExtensionSettingField(card, fieldKey, { groupId });
        const field = row.locator('textarea').first();
        await expect(field).toBeVisible();
        return { card, row, field };
    }

    function resetButtonForField(row) {
        return row.locator('xpath=following-sibling::*[contains(concat(" ", normalize-space(@class), " "), " lss-type-button ")][1]//button').first();
    }

    function presetActionButton(card, index) {
        return card.locator('.sd_illustration_button_row button').nth(index);
    }

    async function choosePromptStyleDialog(page, style) {
        const popup = page.locator('dialog.popup[open]').last();
        await expect(popup).toBeVisible();
        const label = style === 'natural'
            ? await uiText(page, 'Natural language style')
            : await uiText(page, 'Tag style');
        await popup.locator('.popup-button-custom', { hasText: label }).click();
        await expect(popup).toBeHidden();
    }

    async function cancelPromptStyleDialog(page) {
        const popup = page.locator('dialog.popup[open]').last();
        await expect(popup).toBeVisible();
        await popup.locator('.popup-button-cancel').click();
        await expect(popup).toBeHidden();
    }

    async function getDefaults(page, style) {
        return page.evaluate(async value => {
            const presets = await import('/scripts/extensions/stable-diffusion/illustration/presets.js');
            return presets.getDefaultPromptValues(value);
        }, style);
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-illustration-01-settings' });
        server = await startServer({
            scope,
            batchKey: 'image-illustration',
            scenarioId: 'prompt-settings',
            extraConfig: { enableUserAccounts: false },
        });
    });

    test.afterAll(async () => {
        await scope?.dispose();
    });

    for (const entry of promptFields) {
        test(`${entry.key} preserves edits and clears until its explicit reset`, async ({ page }) => {
            await awaitMainUI(page, server.baseURL);
            let { row, field } = await openPromptField(page, entry.fieldKey, entry.groupId);
            const custom = 'Use the supplied visual details.\n  Keep the requested format.  \n';
            await field.fill(custom);
            await field.press('Tab');
            await expect.poll(() => readCurrentPreset()[entry.key]).toBe(custom);
            await awaitMainUI(page, server.baseURL);
            ({ row, field } = await openPromptField(page, entry.fieldKey, entry.groupId));
            await expect(field).toHaveValue(custom);
            await field.fill('');
            await field.press('Tab');
            await expect.poll(() => readCurrentPreset()[entry.key]).toBe('');
            await awaitMainUI(page, server.baseURL);
            ({ row, field } = await openPromptField(page, entry.fieldKey, entry.groupId));
            await expect(field).toHaveValue('');
            const resetBtn = resetButtonForField(row);
            if (entry.asksStyle) {
                await resetBtn.click();
                await cancelPromptStyleDialog(page);
                await expect(field).toHaveValue('');
                expect(readCurrentPreset()[entry.key]).toBe('');
            }
            const defaults = await getDefaults(page, 'natural');
            await resetBtn.click();
            if (entry.asksStyle) {
                await choosePromptStyleDialog(page, 'natural');
            }
            await expect(field).toHaveValue(defaults[entry.key]);
            await expect.poll(() => readCurrentPreset()[entry.key]).toBe(defaults[entry.key]);
        });
    }

    test('new presets copy the active preset and prompt for a style when the preset list is empty', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        let card = await openIllustrationCard(page);
        const previous = readCurrentPreset();
        const before = readSettings().presets.length;
        await presetActionButton(card, 0).click();
        await expect.poll(() => readSettings().presets.length).toBe(before + 1);
        const created = readCurrentPreset();
        expect(created.id).not.toBe(previous.id);
        expect(created.promptDefaultsInitialized).toBe(true);
        expect(created.llm).toEqual(previous.llm);
        for (const { key } of promptFields) expect(created[key].trim()).not.toBe('');
        await server.restart();
        await awaitMainUI(page, server.baseURL);
        card = await openIllustrationCard(page);
        const presetSelect = (await getExtensionSettingField(card, 'currentPresetId')).locator('select').first();
        await expect(presetSelect).toHaveValue(created.id);
        expect(readCurrentPreset()).toEqual(created);

        while (readSettings().presets.length > 0) {
            const countBefore = readSettings().presets.length;
            await presetActionButton(card, 2).click();
            const confirmPopup = page.locator('dialog.popup[open]').last();
            await expect(confirmPopup).toBeVisible();
            await confirmPopup.locator('.popup-button-ok').click();
            await expect(confirmPopup).toBeHidden();
            await expect.poll(() => readSettings().presets.length).toBe(countBefore - 1);
        }
        await presetActionButton(card, 0).click();
        await cancelPromptStyleDialog(page);
        expect(readSettings().presets).toHaveLength(0);

        await presetActionButton(card, 0).click();
        await choosePromptStyleDialog(page, 'natural');
        await expect.poll(() => readSettings().presets.length).toBe(1);
        const fresh = readCurrentPreset();
        const naturalDefaults = await getDefaults(page, 'natural');
        expect(fresh.illustrationPrompt).toBe(naturalDefaults.illustrationPrompt);
        expect(fresh.studioPrompt).toBe(naturalDefaults.studioPrompt);
        expect(fresh.explorationPrompt).toBe(naturalDefaults.explorationPrompt);
    });

    test('the settings shortcut opens unified Workbench AI Assistant', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const card = await openIllustrationCard(page);
        await clickExtensionSettingButton(card, /Iterate prompts with AI|用 AI 迭代提示词|用 AI 迭代提示詞/i);
        const win = workbenchWindow(page);
        await expect(win.locator('.wb-chat-title')).toHaveText(/^(AI Assistant|AI 助手|AI 问问|AI 問問)$/i);
        await expect(win.locator('.wb-chat .wb-input')).toBeVisible();
    });

    for (const entry of [
        { name: 'studio', key: 'studioPrompt', fieldKey: 'preset.studioPrompt', groupId: 'prompts', view: 'studio', input: 'studio-input', submit: 'studio-send', stop: 'studio-stop', text: 'Draw a traveler beside a quiet river.' },
        { name: 'exploration', key: 'explorationPrompt', fieldKey: 'preset.explorationPrompt', groupId: 'profile-agent', view: 'characters', openDialog: 'open-ai-builder', dialogRole: 'character-builder-dialog', input: 'builder-input', submit: 'builder-send', closeRole: 'builder-cancel', text: 'A wandering cartographer' },
    ]) {
        test(`a cleared ${entry.name} prompt reports an error before requesting generation`, async ({ page }) => {
            await awaitMainUI(page, server.baseURL);
            const { field } = await openPromptField(page, entry.fieldKey, entry.groupId);
            await field.fill('');
            await field.press('Tab');
            await expect.poll(() => readCurrentPreset()[entry.key]).toBe('');
            await selectWorkbenchTab(page, 'sd');
            const studio = page.locator('.sdlens');
            await studio.locator(`[data-sd-nav="${entry.view}"]`).click();
            let uiScope = studio;
            if (entry.openDialog) {
                await studio.locator(`[data-sd-role="${entry.openDialog}"]`).first().click();
                uiScope = page.locator(`[data-sd-role="${entry.dialogRole}"]`).last();
                await expect(uiScope).toBeVisible();
            }
            const requests = [];
            page.on('request', request => {
                if (request.method() === 'POST' && /\/generate(?:-text)?$/.test(new URL(request.url()).pathname)) requests.push(request.url());
            });
            try {
                await uiScope.locator(`[data-sd-role="${entry.input}"]`).fill(entry.text);
                await uiScope.locator(`[data-sd-role="${entry.submit}"]`).click();
                await expect(page.getByText(await uiText(page, 'Fill in the prompt or reset it to the default.')).first()).toBeVisible();
                expect(requests).toEqual([]);
            } finally {
                if (entry.stop) {
                    const stop = uiScope.locator(`[data-sd-role="${entry.stop}"]`);
                    if (await stop.isVisible()) await stop.click();
                }
                if (entry.closeRole) {
                    const cancel = uiScope.locator(`[data-sd-role="${entry.closeRole}"]`);
                    if (await cancel.isVisible()) await cancel.click();
                }
            }
        });
    }

    test('legacy custom prompts allow on-demand style reset while exact defaults migrate', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const backupDir = join(server.dataRoot, 'default-user/backups');
        const previousBackups = new Set(readdirSync(backupDir));
        await openAccountTab(page, 'snapshots');
        await Promise.all([
            page.waitForResponse(response => new URL(response.url()).pathname === '/api/settings/make-snapshot' && response.ok()),
            accountWindow(page).locator('[data-act="snap-make"]').click(),
        ]);
        const restore = accountWindow(page).locator('[data-act="snap-restore"]').first();
        await expect.poll(async () => {
            const name = await restore.getAttribute('data-name');
            return Boolean(name) && !previousBackups.has(name);
        }).toBe(true);
        const snapshotPath = join(backupDir, await restore.getAttribute('data-name'));
        const backup = JSON.parse(readFileSync(snapshotPath, 'utf8'));
        const custom = '  Respect the requested visual identity.\n\n';
        const design = '  Keep this earlier appearance instruction.\n';
        const template = backup.extension_settings.sd.illustration.presets[0];
        const presets = [{
            ...template, id: 'unresolved-style', name: 'Tag style',
            illustrationPrompt: custom, studioPrompt: '', explorationPrompt: '', characterDesignPrompt: design,
        }, {
            ...template, id: 'exact-natural', name: 'Tag style',
            illustrationPrompt: LEGACY_DEFAULT_NATURAL_ILLUSTRATION_PROMPT, studioPrompt: '', explorationPrompt: '',
        }];
        for (const preset of presets) {
            delete preset.promptDefaultsInitialized;
        }
        backup.extension_settings.sd.illustration = {
            ...backup.extension_settings.sd.illustration,
            initialized: true, currentPresetId: 'unresolved-style', presets,
        };
        writeFileSync(snapshotPath, JSON.stringify(backup));
        await restore.click();
        await Promise.all([
            page.waitForEvent('domcontentloaded'),
            windowConfirm(page).locator('[data-r="1"]').click(),
        ]);
        await page.waitForFunction(() => document.getElementById('preloader') === null && !!window.Luker?.getContext
            && performance.getEntriesByName('[init] complete').length > 0, null, { timeout: 60_000 });
        const card = await openIllustrationCard(page);
        const illPromptRow = await getExtensionSettingField(card, 'preset.illustrationPrompt', { groupId: 'prompts' });
        const studioPromptRow = await getExtensionSettingField(card, 'preset.studioPrompt', { groupId: 'prompts' });
        const illPromptField = illPromptRow.locator('textarea').first();
        const studioPromptField = studioPromptRow.locator('textarea').first();
        const studioResetBtn = resetButtonForField(studioPromptRow);
        const reviewLegacyBtn = card.locator('.lss-type-button button').filter({ hasText: /Review legacy prompts|查看旧版提示词|檢視舊版提示詞/i }).first();
        await expect(illPromptField).toHaveValue(custom);
        await expect(studioPromptField).toHaveValue('');
        await expect(studioResetBtn).toBeEnabled();
        await expect(card.locator('[data-field-key="preset.characterDesignPrompt"]')).toHaveCount(0);
        await expect(reviewLegacyBtn).toBeVisible();
        expect(Object.hasOwn(readCurrentPreset(), 'characterDesignPrompt')).toBe(false);
        expect(readSettings().pendingCharacterDesignPrompts).toEqual([{
            presetId: 'unresolved-style',
            presetName: 'Tag style',
            text: design,
        }]);

        await reviewLegacyBtn.click();
        const migrationDialog = page.locator('[data-sd-role="legacy-prompt-migration-dialog"]').last();
        await expect(migrationDialog).toBeVisible();
        await expect(migrationDialog.locator('[data-sd-role="legacy-prompt-text"]')).toHaveValue(design);
        await migrationDialog.locator('[data-sd-role="legacy-prompt-cancel"]').click();
        await expect(migrationDialog).toBeHidden();
        expect(readSettings().pendingCharacterDesignPrompts).toHaveLength(1);

        await reviewLegacyBtn.click();
        const exportDialog = page.locator('[data-sd-role="legacy-prompt-migration-dialog"]').last();
        await expect(exportDialog).toBeVisible();
        const [download] = await Promise.all([
            page.waitForEvent('download'),
            exportDialog.locator('[data-sd-role="legacy-prompt-export"]').click(),
        ]);
        const exportedPath = await download.path();
        expect(readFileSync(exportedPath, 'utf8')).toContain(design);
        const confirmPopup = page.locator('dialog.popup[open]').last();
        await confirmPopup.locator('.popup-button-ok').click();
        await expect(exportDialog).toBeHidden();
        await expect(reviewLegacyBtn).toBeHidden();
        await expect.poll(() => readSettings().pendingCharacterDesignPrompts).toBeUndefined();

        await studioResetBtn.click();
        await choosePromptStyleDialog(page, 'natural');
        const defaults = await getDefaults(page, 'natural');
        await expect(studioPromptField).toHaveValue(defaults.studioPrompt);
        await expect(illPromptField).toHaveValue(custom);
        await expect.poll(() => readCurrentPreset().studioPrompt).toBe(defaults.studioPrompt);
        expect(Object.hasOwn(readCurrentPreset(), 'characterDesignPrompt')).toBe(false);
        const presetSelect = (await getExtensionSettingField(card, 'currentPresetId')).locator('select').first();
        await presetSelect.selectOption('exact-natural');
        await expect(illPromptField).toHaveValue(defaults.illustrationPrompt);
        await expect.poll(() => readCurrentPreset().id).toBe('exact-natural');
        expect(readCurrentPreset().promptDefaultsInitialized).toBe(true);
    });

    test('failed preset creation restores the previous selection and permits retry', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const card = await openIllustrationCard(page);
        const presetSelect = (await getExtensionSettingField(card, 'currentPresetId')).locator('select').first();
        const previous = readCurrentPreset();
        const before = readSettings().presets.length;
        const directory = join(server.dataRoot, 'default-user');
        const mode = statSync(directory).mode & 0o777;
        chmodSync(directory, 0o555);
        try {
            const [response] = await Promise.all([
                page.waitForResponse(value => new URL(value.url()).pathname === '/api/settings/save' && value.request().method() === 'POST'),
                presetActionButton(card, 0).click(),
            ]);
            expect(response.status()).toBe(500);
            await expect(page.locator('.toast-error').first()).toBeVisible();
            await expect(presetSelect.locator('option')).toHaveCount(before);
            await expect(presetSelect).toHaveValue(previous.id);
            const cached = await page.evaluate(() => {
                const settings = window.Luker.getContext().extensionSettings.sd.illustration;
                return { count: settings.presets.length, current: settings.currentPresetId };
            });
            expect(cached).toEqual({ count: before, current: previous.id });
            expect(readSettings().presets).toHaveLength(before);
        } finally {
            chmodSync(directory, mode);
        }
        await presetActionButton(card, 0).click();
        await expect.poll(() => readSettings().presets.length).toBe(before + 1);
        await expect(presetSelect).toHaveValue(readCurrentPreset().id);
    });

    test('a failed prompt reset retains saved text and permits retry', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const { row, field } = await openPromptField(page, 'preset.illustrationPrompt', 'prompts');
        const custom = '  Describe the requested scene.\n\n';
        await field.fill(custom);
        await field.press('Tab');
        await expect.poll(() => readCurrentPreset().illustrationPrompt).toBe(custom);
        const before = readCurrentPreset();
        const defaults = await getDefaults(page, 'tag');
        const reset = resetButtonForField(row);
        const directory = join(server.dataRoot, 'default-user');
        const mode = statSync(directory).mode & 0o777;
        chmodSync(directory, 0o555);
        try {
            await reset.click();
            const [response] = await Promise.all([
                page.waitForResponse(value => value.request().method() === 'POST'
                    && new URL(value.url()).pathname === '/api/settings/save'),
                choosePromptStyleDialog(page, 'tag'),
            ]);
            expect(response.status()).toBe(500);
            await expect(reset).toBeEnabled();
            await expect(field).toHaveValue(custom);
            expect(readCurrentPreset()).toEqual(before);
            const cached = await page.evaluate(() => {
                const settings = window.Luker.getContext().extensionSettings.sd.illustration;
                return settings.presets.find(preset => preset.id === settings.currentPresetId);
            });
            expect(cached).toEqual(before);
        } finally {
            chmodSync(directory, mode);
        }
        await reset.click();
        await choosePromptStyleDialog(page, 'tag');
        await expect.poll(() => readCurrentPreset().illustrationPrompt).toBe(defaults.illustrationPrompt);
        await expect(field).toHaveValue(defaults.illustrationPrompt);
    });
});

test.describe.serial('Automatic illustration', () => {
    let scope, server, mock, sdMock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-illustration-03-auto' });
        sdMock = await startSdWebUiMock();
        mock = await startMockLLM();
        mock.scriptCompletion(({ toolNames, userMessages }) => {
            if (toolNames.includes('add_image_prompt')) {
                if (userMessages.some(text => text.includes('both scenes'))) {
                    return {
                        toolCalls: [
                            {
                                name: 'add_image_prompt',
                                arguments: {
                                    prompt: '1girl, brass spyglass, dusk',
                                    insert_after: 'brass spyglass',
                                    insert_before: 'on the chart',
                                },
                            },
                            {
                                name: 'add_image_prompt',
                                arguments: {
                                    prompt: 'folded reef chart, candle',
                                    insert_after: 'on the chart',
                                    insert_before: 'and studies',
                                },
                            },
                        ],
                    };
                }
                if (userMessages.some(text => text.includes('void'))) {
                    return {
                        tool: 'add_image_prompt',
                        arguments: {
                            prompt: '1girl, void',
                            insert_after: 'text that is not in the message',
                            insert_before: 'another missing anchor',
                        },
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
            return { text: MAIN_REPLY };
        });
        server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '03-auto' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, api: 'custom' });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await sdMock?.stop();
        await scope?.dispose();
    });

    test('inserts one inline image at the tool anchors and persists it', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.evaluate(() => document.querySelector('#api_button_openai').click());
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await configureSdAutoInPage(page, sdMock.baseURL);

        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        const autoSw = await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await expect(autoSw).toHaveAttribute('aria-checked', 'true');
        await setExtensionSettingField(sdCard, 'imageDisplayWidth', '50', { groupId: 'queue' });
        await closeWorkbench(page);

        const before = sdMock.requests.length;
        sdMock.setTxt2imgDelayMs(1500);
        await sendMessageAndAwaitReply(page, 'Show me the chart.');

        const pill = page.locator('#luker-sd-run-panel-pill');
        await expect(pill).toBeVisible({ timeout: 10_000 });
        await expect(pill.locator('.activity-pill-label')).toContainText(/Generating (prompt|image)/);
        const placement = await page.evaluate(() => {
            const host = document.querySelector('.activity-pill-host');
            const topBar = document.querySelector('#top-settings-holder');
            return {
                hostTop: host?.getBoundingClientRect().top,
                topBarBottom: topBar?.getBoundingClientRect().bottom,
            };
        });
        expect(placement.hostTop).toBeGreaterThanOrEqual(placement.topBarBottom);
        expect(placement.hostTop - placement.topBarBottom).toBeLessThanOrEqual(8);
        await pill.click();

        const panel = page.locator('#luker-sd-run-panel');
        await expect(panel).toHaveAttribute('data-state', 'open');
        await expect(panel.locator('[data-round-id="image-job-1"] .round-label')).toHaveText(/Message #\d+/);
        await expect(panel.locator('[data-section-id="image-job-1-prompt-0"] pre')).toContainText('brass spyglass');
        const resultImage = panel.locator('[data-section-id="image-job-1-image-0"] img.section-image');
        await expect(resultImage).toBeVisible({ timeout: 30_000 });
        await expect(resultImage).toHaveAttribute('src', /\/user\/images\//);
        await panel.locator('[data-action="close"]').click();

        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            const message = ctx.chat.at(-1);
            return Array.isArray(message?.extra?.illustrations) && message.extra.illustrations.length > 0;
        }, null, { timeout: 60_000 });

        const snapshot = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const message = ctx.chat.at(-1);
            return {
                mes: message.mes,
                illustrations: message.extra.illustrations,
                swipes: message.swipes,
                swipeInfo: message.swipe_info,
                swipeId: message.swipe_id,
            };
        });

        expect(snapshot.illustrations).toHaveLength(1);
        expect(snapshot.mes).toContain('data-illustration-id');
        expect(snapshot.mes).toContain('/user/images/');
        expect(snapshot.mes).toMatch(/brass spyglass\s*<img[^>]+data-illustration-id[^>]*>\s*on the chart/);
        expect(snapshot.swipes[snapshot.swipeId]).toBe(snapshot.mes);
        expect(snapshot.swipeInfo[snapshot.swipeId].extra.illustrations).toHaveLength(1);

        await page.waitForFunction(() => {
            const image = document.querySelector('.mes_text img[data-illustration-id]');
            return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
        }, null, { timeout: 30_000 });
        const layout = await page.evaluate(() => {
            const image = document.querySelector('.mes_text img[data-illustration-id]');
            const text = image.closest('.mes_text');
            const imageBox = image.getBoundingClientRect();
            const textBox = text.getBoundingClientRect();
            const textStyle = getComputedStyle(text);
            const contentLeft = textBox.left + parseFloat(textStyle.paddingLeft);
            const contentRight = textBox.right - parseFloat(textStyle.paddingRight);
            return {
                display: getComputedStyle(image).display,
                imageCenter: imageBox.left + imageBox.width / 2,
                contentCenter: (contentLeft + contentRight) / 2,
                widthRatio: imageBox.width / (contentRight - contentLeft),
            };
        });
        expect(layout.display).toBe('block');
        expect(layout.widthRatio).toBeLessThan(0.9);
        expect(Math.abs(layout.imageCenter - layout.contentCenter)).toBeLessThanOrEqual(1);

        const txt2img = sdMock.requests.slice(before).find(request => request.url === '/sdapi/v1/txt2img');
        expect(txt2img, 'mock should receive one image generation request').toBeTruthy();
        expect(String(txt2img.body.prompt)).toContain('brass spyglass');

        await server.restart();
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.some(message => String(message?.mes || '').includes('data-illustration-id'));
        }, null, { timeout: 30_000 });
        const persisted = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return ctx.chat.find(message => String(message?.mes || '').includes('data-illustration-id'))?.mes || '';
        });
        expect(persisted).toContain('/user/images/');
    });

    test('reports rejected prompts instead of finishing quietly', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.evaluate(() => document.querySelector('#api_button_openai').click());
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await configureSdAutoInPage(page, sdMock.baseURL);

        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        const autoSw = await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await expect(autoSw).toHaveAttribute('aria-checked', 'true');
        await closeWorkbench(page);

        const before = sdMock.requests.length;
        await sendMessageAndAwaitReply(page, 'Show me the void.');

        const toast = page.locator('#toast-container .toast-error', { hasText: 'Illustration failed' }).last();
        await expect(toast).toBeVisible({ timeout: 30_000 });
        await expect(toast).toContainText('quoted text not found');
        const illustrations = await page.evaluate(() => window.Luker.getContext().chat.at(-1)?.extra?.illustrations || []);
        expect(illustrations).toHaveLength(0);
        expect(sdMock.requests.slice(before).filter(request => request.url === '/sdapi/v1/txt2img')).toHaveLength(0);
    });

    test('displays completed partial images in run panel and workbench run traces while remaining images are still generating', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.evaluate(() => document.querySelector('#api_button_openai').click());
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await configureSdAutoInPage(page, sdMock.baseURL);

        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        const autoSw = await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await expect(autoSw).toHaveAttribute('aria-checked', 'true');
        await closeWorkbench(page);

        let notifySecondStarted;
        const secondStarted = new Promise(r => { notifySecondStarted = r; });
        let releaseSecond;
        const holdSecond = new Promise(r => { releaseSecond = r; });

        sdMock.setTxt2imgDelayMs(0);
        sdMock.setTxt2imgGate(async ({ body }) => {
            if (String(body?.prompt || '').includes('folded reef chart')) {
                notifySecondStarted();
                await holdSecond;
            }
        });

        try {
            await sendMessageAndAwaitReply(page, 'Show me both scenes.');
            await secondStarted;

            const pill = page.locator('#luker-sd-run-panel-pill');
            await expect(pill).toBeVisible({ timeout: 10_000 });
            await pill.click();

            const panel = page.locator('#luker-sd-run-panel');
            await expect(panel).toHaveAttribute('data-state', 'open');
            await expect(panel.locator('[data-section-id="image-job-1-prompt-0"]')).toHaveAttribute('data-status', 'done');
            await expect(panel.locator('[data-section-id="image-job-1-prompt-1"]')).toHaveAttribute('data-status', 'done');
            await expect(panel.locator('[data-section-id="image-job-1-image-0"]')).toHaveAttribute('data-status', 'done', { timeout: 10_000 });
            await expect(panel.locator('[data-section-id="image-job-1-image-0"] img.section-image')).toBeVisible();
            await expect(panel.locator('[data-section-id="image-job-1-image-0"] img.section-image')).toHaveAttribute('src', /\/user\/images\//);
            await expect(panel.locator('[data-section-id="image-job-1-image-1"]')).toHaveAttribute('data-status', 'running');
            await expect(panel.locator('[data-section-id="image-job-1-image-1"] img.section-image')).toHaveCount(0);
            await panel.locator('[data-action="close"]').click();

            const visibleToasts = page.locator('#toast-container .toast:visible');
            while (await visibleToasts.count() > 0) {
                await visibleToasts.first().click();
            }
            await switchWorkbenchTab(page, 'ws:sd');
            while (await visibleToasts.count() > 0) {
                await visibleToasts.first().click();
            }
            await page.locator('[data-sd-nav="run"]').click();

            const runTraces = page.locator('[data-sd-view="run"]');
            await expect(runTraces).toBeVisible();
            await expect(runTraces.locator('img')).toHaveCount(1);
            await expect(runTraces.locator('img').first()).toHaveAttribute('src', /\/user\/images\//);
            await expect(runTraces).toContainText('Image 1 · Complete');
            await expect(runTraces).toContainText('Image 2 · Running');

            releaseSecond();
            await expect(runTraces.locator('img')).toHaveCount(2, { timeout: 15_000 });
            await expect(runTraces).toContainText('Image 2 · Complete');
        } finally {
            releaseSecond?.();
            sdMock.setTxt2imgGate(null);
        }
    });
});

test.describe.serial('Illustration actions', () => {
    let scope, server, mock, sdMock;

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

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-illustration-04-actions' });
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
        await scope?.dispose();
    });

    test('regenerates, edits, deletes and lists prompt history', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectViaApiDrawer(page);
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await expect.poll(() => page.evaluate(() => Boolean(window.Luker.getContext().extensionSettings?.sd?.illustration?.autoGenerate))).toBe(true);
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

        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await expect(page.locator('#sd_illustration_actions .sd_illustration_actions_buttons')).toHaveCSS('justify-content', 'center');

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

        const txt2imgBeforeCancel = sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length;
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_edit_prompt').click();
        const cancelPopup = page.locator('dialog.popup[open]').last();
        await cancelPopup.locator('.popup-input').last().fill('1girl, must not be used, midnight');
        await cancelPopup.locator('.popup-button-cancel').click();
        await expect(cancelPopup).toHaveCount(0);
        const afterCancel = await latestMessageState(page);
        expect(afterCancel.records).toHaveLength(3);
        expect(afterCancel.mes).toBe(edited.mes);
        expect(sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img')).toHaveLength(txt2imgBeforeCancel);

        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_history').click();
        const historyList = page.locator('#sd_illustration_history_list');
        await expect(historyList).toBeVisible();
        await expect(historyList).toContainText(IMAGE_PROMPT);
        await expect(historyList).toContainText('1girl, edited prompt, dawn');
        await page.locator('#sd_illustration_history_close').click();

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

        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await page.locator('#sd_illustration_action_history').click();
        await page.locator('#sd_illustration_history_list [data-illustration-history-id]').first().click();
        const historyPopup = page.locator('dialog.popup[open]').last();
        const historyInput = historyPopup.locator('.popup-input').last();
        await historyInput.waitFor({ state: 'visible', timeout: 5000 });
        await expect(historyInput).toHaveValue(IMAGE_PROMPT);
        const txt2imgBeforeHistory = sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length;
        await historyPopup.locator('.popup-button-cancel').click();
        await expect(historyPopup).toHaveCount(0);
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
        await expect.poll(() => page.evaluate(() => Boolean(window.Luker.getContext().extensionSettings?.sd?.illustration?.autoGenerate))).toBe(true);
        await closeWorkbench(page);

        await sendMessageAndAwaitReply(page, 'Show me the chart again.');
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length > 0;
        }, null, { timeout: 60_000 });

        const waitForSwipeSettled = async (wantSwipeCount) => {
            await page.waitForFunction((want) => {
                const stop = document.querySelector('#mes_stop');
                const stopHidden = !stop || getComputedStyle(stop).display === 'none';
                const generating = document.body.dataset.generating === 'true';
                const swiping = document.body.dataset.swiping === 'true';
                const msg = window.Luker.getContext().chat.at(-1);
                return stopHidden && !generating && !swiping
                    && Array.isArray(msg?.swipes) && msg.swipes.length === want
                    && Boolean(msg.swipes[msg.swipe_id]);
            }, wantSwipeCount, { timeout: 30_000 });
        };

        const txt2imgBefore = sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length;
        let releaseTxt2img;
        const txt2imgHeld = new Promise(resolve => { releaseTxt2img = resolve; });
        sdMock.setTxt2imgGate(() => txt2imgHeld);
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        const sdBackendDone = page.waitForResponse(
            r => r.request().method() === 'POST' && /\/sd\b|txt2img/i.test(r.url()),
            { timeout: 15_000 },
        );
        try {
            await page.locator('#sd_illustration_action_regenerate').click();
            await expect.poll(
                () => sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length,
                { timeout: 10_000 },
            ).toBeGreaterThan(txt2imgBefore);

            const sdCardForSwipe = await openExtensionSettingsCard(page, 'stable-diffusion');
            await setExtensionSettingField(sdCardForSwipe, 'autoGenerate', false);
            await expect.poll(() => page.evaluate(() => window.Luker.getContext().extensionSettings?.sd?.illustration?.autoGenerate)).toBe(false);
            await closeWorkbench(page);
            await swipeRightOnLatest(page);
            await waitForSwipeSettled(2);
        } finally {
            sdMock.setTxt2imgGate(null);
            releaseTxt2img();
        }
        await sdBackendDone;

        const state = await latestMessageState(page);
        expect(state.swipeId).toBe(1);
        expect(state.records).toHaveLength(0);
        expect(state.mes).not.toContain('data-illustration-id');
        expect(state.swipes).toHaveLength(2);
        expect(state.swipeInfo).toHaveLength(2);

        await swipeRightOnLatest(page);
        await waitForSwipeSettled(3);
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
        await expect.poll(() => page.evaluate(() => window.Luker.getContext().extensionSettings?.sd?.illustration?.autoGenerate)).toBe(false);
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

        await clickGenerate();
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length === 1;
        }, null, { timeout: 60_000 });
        const first = await latestMessageState(page);
        const firstRecord = first.records[0];
        expect(first.mes).toContain(`data-illustration-id="${firstRecord.id}"`);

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

        await configureSdSourceViaUi(page, { source: 'comfy', comfyType: 'standard', img2imgEnabled: true });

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

        await configureSdSourceViaUi(page, { source: 'auto' });

        sdMock.setTxt2imgDelayMs(1500);
        try {
            await page.locator(`.mes_text img[data-illustration-id="${recA.id}"]`).click();
            await expect(page.locator('#sd_illustration_actions')).toBeVisible();
            await page.locator('#sd_illustration_action_regenerate').click();

            const pill = page.locator('#luker-sd-run-panel-pill');
            await expect(pill).toBeVisible({ timeout: 5000 });
            await expect(pill).toHaveAttribute('data-tone', 'running');
            await expect(pill.locator('.activity-pill-label')).not.toBeEmpty();

            await page.locator(`.mes_text img[data-illustration-id="${recB.id}"]`).click();
            await expect(page.locator('#sd_illustration_actions')).toBeVisible();
            await page.locator('#sd_illustration_action_regenerate').click();

            await expect(pill.locator('.activity-pill-label')).toContainText('· 2', { timeout: 5000 });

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

test.describe.serial('Illustration lifecycle', () => {
    let scope, server, mock, sdMock;

    async function boot(page) {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.evaluate(() => document.querySelector('#api_button_openai').click());
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await configureSdAutoInPage(page, sdMock.baseURL);
    }

    async function setToggles(page, { enabled, auto }) {
        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        if (enabled !== undefined) {
            await setExtensionSettingMaster(sdCard, enabled);
        }
        if (auto !== undefined) {
            await setExtensionSettingField(sdCard, 'autoGenerate', auto);
            await expect.poll(() => page.evaluate(() => Boolean(window.Luker.getContext().extensionSettings?.sd?.illustration?.autoGenerate))).toBe(Boolean(auto));
        }
        await closeWorkbench(page);
    }

    async function waitForIllustration(page, messageIndex = -1) {
        await page.waitForFunction((index) => {
            const chat = window.Luker.getContext().chat;
            const message = index < 0 ? chat.at(index) : chat[index];
            return Array.isArray(message?.extra?.illustrations) && message.extra.illustrations.length > 0;
        }, messageIndex, { timeout: 60_000 });
    }

    function isIllustrationTaskRequest(request) {
        const tools = Array.isArray(request?.body?.tools) ? request.body.tools : [];
        return tools.some(tool => String(tool?.function?.name || '') === 'add_image_prompt');
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-illustration-06-lifecycle' });
        sdMock = await startSdWebUiMock();
        mock = await startMockLLM();
        mock.scriptCompletion(({ toolNames }) => {
            if (toolNames.includes('add_image_prompt')) {
                return {
                    tool: 'add_image_prompt',
                    arguments: {
                        prompt: IMAGE_PROMPT,
                        insert_after: 'brass spyglass',
                        insert_before: 'on the chart',
                    },
                };
            }
            return { text: MAIN_REPLY };
        });
        server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '06-lifecycle' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, api: 'custom' });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await sdMock?.stop();
        await scope?.dispose();
    });

    test('feature switch hides entries while existing illustrations stay interactive', async ({ page }) => {
        await boot(page);
        await setToggles(page, { enabled: true, auto: true });

        await sendMessageAndAwaitReply(page, 'Show me the chart.');
        await waitForIllustration(page);

        await setToggles(page, { enabled: false });

        await page.locator('#extensionsMenuButton').click();
        await expect(page.locator('#sd_illustration_generate_last')).toBeHidden();
        const messageButton = page.locator('.mes:not([is_user="true"]):not([is_system="true"]) .sd_illustration_gen').first();
        expect(await messageButton.evaluate(el => getComputedStyle(el).display)).toBe('none');

        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('dialog.popup[open] .popup-button-close').last().click();
        await expect(page.locator('#sd_illustration_actions')).toHaveCount(0, { timeout: 10_000 });
    });

    test('automatic generation follows its switch', async ({ page }) => {
        await boot(page);
        await setToggles(page, { enabled: true, auto: false });

        const txt2imgBefore = sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length;
        await sendMessageAndAwaitReply(page, 'First without automatic illustration.');
        await page.waitForTimeout(1500);
        expect(sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length).toBe(txt2imgBefore);
        const state = await page.evaluate(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return { records: message?.extra?.illustrations || [], mes: String(message?.mes || '') };
        });
        expect(state.records).toHaveLength(0);
        expect(state.mes).not.toContain('data-illustration-id');

        await setToggles(page, { auto: true });
        await sendMessageAndAwaitReply(page, 'Now illustrate this one.');
        await waitForIllustration(page);
    });

    test('swiping away cancels the in-flight task', async ({ page }) => {
        await boot(page);
        await setToggles(page, { enabled: true, auto: true });
        mock.setLatencyMs(2500);
        try {
            await sendMessageAndAwaitReply(page, 'Swipe this away.');
            await page.evaluate(() => {
                window.Luker.getContext().extensionSettings.sd.illustration.autoGenerate = false;
            });
            await swipeRightOnLatest(page);
        } finally {
            mock.setLatencyMs(0);
        }
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await page.waitForTimeout(1500);

        const state = await page.evaluate(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return {
                swipeId: message?.swipe_id,
                records: message?.extra?.illustrations || [],
                mes: String(message?.mes || ''),
            };
        });
        expect(state.swipeId).toBe(1);
        expect(state.records).toHaveLength(0);
        expect(state.mes).not.toContain('data-illustration-id');
    });

    test('deleting the message cancels the in-flight task without unhandled errors', async ({ page }) => {
        const pageErrors = [];
        page.on('pageerror', error => pageErrors.push(error.message));
        await boot(page);
        await setToggles(page, { enabled: true, auto: true });
        mock.setLatencyMs(2500);
        try {
            await sendMessageAndAwaitReply(page, 'Delete this one.');
            const replyId = await page.evaluate(() => window.Luker.getContext().chat.length - 1);
            await deleteMessageViaUI(page, replyId);
        } finally {
            mock.setLatencyMs(0);
        }
        await page.waitForTimeout(2000);
        expect(pageErrors).toEqual([]);
        const lastMessage = await page.evaluate(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return { mes: String(message?.mes || ''), records: message?.extra?.illustrations || [] };
        });
        expect(lastMessage.mes).toContain('Delete this one');
        expect(lastMessage.records).toHaveLength(0);
    });

    test('illustration markup never reaches chat prompts', async ({ page }) => {
        await boot(page);
        await setToggles(page, { enabled: true, auto: true });

        await sendMessageAndAwaitReply(page, 'Create context for prompt cleanup.');
        await waitForIllustration(page);
        await sendMessageAndAwaitReply(page, 'Another turn with an illustrated history.');
        await waitForIllustration(page);

        const chatRequests = mock.requests.filter(request => String(request.url).includes('/chat/completions'));
        const mainRequests = chatRequests.filter(request => !isIllustrationTaskRequest(request));
        expect(mainRequests.length).toBeGreaterThan(0);
        for (const request of mainRequests) {
            expect(JSON.stringify(request.body.messages)).not.toContain('data-illustration-id');
        }

        const taskRequests = chatRequests.filter(isIllustrationTaskRequest);
        expect(taskRequests.length).toBeGreaterThan(0);
        const latestTaskUserContent = String(
            taskRequests.at(-1)?.body?.messages?.find(m => m.role === 'user' && String(m.content || '').includes('=== CURRENT MESSAGE ===\n'))?.content || '',
        );
        const marker = '=== CURRENT MESSAGE ===\n';
        const markerIndex = latestTaskUserContent.lastIndexOf(marker);
        expect(markerIndex).toBeGreaterThan(-1);
        const contextPart = latestTaskUserContent.slice(0, markerIndex);
        const currentPart = latestTaskUserContent.slice(markerIndex + marker.length);
        expect(contextPart).toContain(`alt="${IMAGE_PROMPT}"`);
        expect(currentPart).not.toContain('data-illustration-id');

        const cleanedPrompt = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return ctx.regex.applyRegex(
                'before <img src="/user/images/a.png" data-illustration-id="ill_1"> after',
                ctx.regex.placement.AI_OUTPUT,
                { isPrompt: true, depth: 0 },
            );
        });
        expect(cleanedPrompt).toBe('before after');
    });

    test('an old chat with illustrations renders and stays clickable after a restart', async ({ page }) => {
        await server.restart();
        await boot(page);
        await page.waitForFunction(() => {
            const chat = window.Luker.getContext().chat;
            return chat.some(message => String(message?.mes || '').includes('data-illustration-id'));
        }, null, { timeout: 30_000 });

        const image = page.locator('.mes_text img[data-illustration-id]').last();
        await expect(image).toBeVisible();
        await image.click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
    });
});
