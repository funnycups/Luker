// tests/e2e/image-illustration/02-studio-and-character-builder.e2e.js
//
// Consolidated Image Studio, Character Exploration / Archive Workbench,
// transient media sessions, and Conversational Character Builder E2E tests.

import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { startSdWebUiMock } from '../_lib/sdMock.js';
import { startComfyMock } from '../_lib/comfyMock.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    fillTopmostPopupAndAccept,
    openExtensionsDrawer,
    openInlineDrawer,
    selectLukerOption,
} from '../_lib/page.js';
import {
    closeWorkbench,
    openChangeHistory,
    openExtensionSettingsCard,
    selectWorkbenchTab,
    setExtensionSettingField,
    setExtensionSettingMaster,
    undoLatestHistoryEntry,
} from '../_lib/ui-workbench.js';
import { importWorldDocument } from '../_lib/ui-worldinfo.js';
import { openCharacterList } from '../_lib/ui-character.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SAMPLE_PNG_PATH = resolve(REPO_ROOT, 'default/content/default_Seraphina.png');

async function readProfilesFrom(page, baseURL) {
    const response = await page.request.get(`${baseURL}/api/state/get?account=default-user&namespace=sd_character_profiles`);
    if (!response.ok()) {
        throw new Error(`Read character profiles: HTTP ${response.status()} ${await response.text()}`);
    }
    const body = await response.json();
    expect(body.ok).toBe(true);
    return body.data?.profiles ?? {};
}

function listSandboxSessionDirsIn(dataRoot) {
    const dir = join(dataRoot, 'default-user/user/images/_sandbox_tmp');
    if (!existsSync(dir)) return [];
    return readdirSync(dir);
}

function listReferenceFilesIn(dataRoot) {
    const dir = join(dataRoot, 'default-user/user/images/_references');
    if (!existsSync(dir)) return [];
    return readdirSync(dir);
}

function readIllustrationSettingsFrom(dataRoot) {
    return JSON.parse(readFileSync(join(dataRoot, 'default-user/settings.json'), 'utf8')).extension_settings.sd.illustration;
}

async function importSourceCardWith(page, { name, description, firstMes, primaryBook }) {
    await openCharacterList(page);
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#character_import_button').click();
    const imported = page.waitForResponse(response => new URL(response.url()).pathname === '/api/characters/import');
    await (await chooser).setFiles({
        name: `${name}.json`,
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name,
                description,
                first_mes: firstMes,
                extensions: { world: primaryBook },
            },
        })),
    });
    expect((await imported).ok()).toBeTruthy();
    await page.locator('#rm_print_characters_block .character_select').filter({ hasText: name }).click();
    await expect(page.locator('#character_name_pole')).toHaveValue(name);
    return page.evaluate(value => window.Luker.getContext().characters.find(card => card.name === value).avatar, name);
}

async function configureConnectionAndComfyFor(page, { llm, comfy, dataRoot, labelPrefix, visualInspection = false }) {
    await page.locator('#API-status-top').click();
    await page.locator('#main_api').selectOption('openai');
    await page.locator('#chat_completion_source').selectOption('custom');
    await page.locator('#custom_api_url_text').fill(llm.baseURL);
    await page.locator('#custom_api_url_text').press('Tab');
    await page.locator('#api_button_openai').click();
    await expect(page.locator('#model_custom_select option[value="mock-gpt-4o"]')).toHaveCount(1);
    await page.locator('#model_custom_select').selectOption('mock-gpt-4o');
    const completionPreset = (await page.locator('#settings_preset_openai option:checked').textContent()).trim();
    const profileName = `${labelPrefix} ${randomUUID()}`;
    await page.locator('#create_connection_profile').click();
    await fillTopmostPopupAndAccept(page, profileName);
    await expect(page.locator('#connection_profiles option', { hasText: profileName })).toHaveCount(1);
    await page.locator('#API-status-top').click();

    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'sd_container');
    await page.locator('#sd_source').selectOption('comfy');
    await page.locator('#sd_comfy_url').fill(comfy.baseURL);
    await page.locator('#sd_comfy_url').dispatchEvent('input');
    await page.locator('#sd_comfy_validate').click();
    await expect.poll(async () => page.locator('#sd_model option').count(), { timeout: 20_000 }).toBeGreaterThan(0);
    await page.locator('#sd_comfy_workflow').selectOption('Default_Comfy_Workflow.json');
    await page.locator('#sd_steps_value').fill('2');
    await page.locator('#sd_steps_value').dispatchEvent('input');
    await page.locator('#sd_width_value').fill('256');
    await page.locator('#sd_width_value').dispatchEvent('input');
    await page.locator('#sd_height_value').fill('256');
    await page.locator('#sd_height_value').dispatchEvent('input');

    await closeAnyOpenTopSettingsDrawer(page);

    const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
    await setExtensionSettingMaster(sdCard, false);
    await setExtensionSettingField(sdCard, 'preset.explorationLlm.apiPresetName', { label: profileName }, { groupId: 'profile-agent' });
    await setExtensionSettingField(sdCard, 'preset.explorationLlm.llmPresetName', { label: completionPreset }, { groupId: 'profile-agent' });
    await setExtensionSettingField(sdCard, 'preset.visualInspection', visualInspection, { groupId: 'profile-agent' });
    await expect.poll(() => {
        const settings = readIllustrationSettingsFrom(dataRoot);
        return settings.presets.find(preset => preset.id === settings.currentPresetId).explorationLlm;
    }).toEqual({ apiPresetName: profileName, llmPresetName: completionPreset });
    await closeWorkbench(page);
}

test.describe('Workbench embedded image studio', () => {
    test('supports free drawing, source image editing, attribution:none, and GlobalState persistence without character-design controls', async ({ page, resources }) => {
        const sdMock = await startSdWebUiMock();
        const mock = await startMockLLM();
        try {
            const server = await startServer({ scope: resources, batchKey: 'image-illustration', scenarioId: '05-studio' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, api: 'custom' });

            const openStudio = async () => {
                await page.locator('#extensionsMenuButton').click();
                const menuItem = page.locator('#sd_illustration_open_studio');
                const expectedLabel = await page.evaluate(() => window.Luker.getContext().translate('Image Studio'));
                await expect(menuItem).toContainText(expectedLabel);
                await menuItem.click();
                await expect(page.locator('.wbench .wb-win:not([hidden]) [data-sd-view="studio"]')).toBeVisible({ timeout: 10_000 });
            };

            let round = 0;
            mock.scriptCompletion(() => {
                round += 1;
                if (round === 1) {
                    return { tool: 'generate_image', arguments: { prompt: '1girl, lighthouse, dusk' } };
                }
                if (round === 2) {
                    return { tool: 'generate_image', arguments: { prompt: '1girl, lighthouse, starry night' } };
                }
                return { text: '已按你的反馈调整。' };
            });

            await awaitMainUI(page, server.baseURL);
            await openExtensionsDrawer(page);
            await openInlineDrawer(page, 'sd_container');
            await page.locator('#sd_source').selectOption('auto');
            await page.locator('#sd_auto_url').fill(sdMock.baseURL);
            await page.locator('#sd_auto_validate').click();
            await expect(page.locator('#sd_model option').first()).toBeAttached({ timeout: 15_000 });
            await closeAnyOpenTopSettingsDrawer(page);

            const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
            await setExtensionSettingMaster(sdCard, true);
            await closeWorkbench(page);

            await openStudio();
            const studioRoot = page.locator('.wbench .wb-win:not([hidden]) [data-sd-view="studio"]');

            await expect(studioRoot.locator('[data-sd-studio-mode]')).toHaveCount(0);
            await expect(studioRoot.locator('[data-sd-role="studio-target-profile"]')).toHaveCount(0);
            await expect(studioRoot.locator('[data-sd-role="studio-source-select"]')).toHaveCount(0);

            await expect(studioRoot.locator('.sdlens-studio-sessions-head [data-sd-role="studio-new-session"]')).toBeVisible();
            await expect(studioRoot.locator('.sdlens-studio-sessions [data-sd-role="studio-preset"]')).toHaveCount(0);
            await expect(studioRoot.locator('.sdlens-studio-toolbar [data-sd-role="studio-preset"]')).toBeVisible();
            await expect(studioRoot.locator('[data-sd-role="studio-sessions-empty"]')).toBeVisible();
            await expect(studioRoot.locator('.sdlens-studio-messages > .lw-empty')).toBeVisible();
            await expect(studioRoot.locator('.sdlens-studio-gallery .lw-empty')).toBeVisible();

            await studioRoot.locator('[data-sd-role="studio-input"]').fill('画一座海边的灯塔');
            await studioRoot.locator('[data-sd-role="studio-send"]').click();

            const imageCard = studioRoot.locator('[data-studio-image-id]').first();
            await expect(imageCard).toBeVisible({ timeout: 60_000 });
            const imgSrc = await imageCard.locator('img').getAttribute('src');
            expect(imgSrc).toContain('/user/images/_studio/');
            await expect(studioRoot.locator('[data-studio-action="promote-reference"]')).toHaveCount(0);

            const txt2img = sdMock.requests.find(request => request.url === '/sdapi/v1/txt2img');
            expect(txt2img, 'SD mock should receive one txt2img request').toBeTruthy();
            expect(String(txt2img.body.prompt)).toContain('lighthouse');

            await expect(studioRoot.locator('[data-studio-action="edit-source"]')).toHaveCount(0);
            await page.locator('.wbench .wb-titlebar .lw-ibtn.is-close').click();
            await expect(page.locator('.wbench .wb-win')).toBeHidden({ timeout: 10_000 });

            await openExtensionsDrawer(page);
            await openInlineDrawer(page, 'sd_container');
            await page.locator('#sd_img2img_enabled').check();
            await closeAnyOpenTopSettingsDrawer(page);

            await openStudio();
            const studioForImg2Img = page.locator('.wbench .wb-win:not([hidden]) [data-sd-view="studio"]');
            await expect(studioForImg2Img.locator('[data-studio-action="edit-source"]')).toBeVisible({ timeout: 10_000 });

            await studioForImg2Img.locator('[data-studio-action="edit-source"]').click();
            await expect(studioForImg2Img.locator('.sdlens-studio-source-banner')).toBeVisible();
            await studioForImg2Img.locator('[data-sd-role="studio-input"]').fill('把天空改成星空夜晚');
            await studioForImg2Img.locator('[data-sd-role="studio-send"]').click();
            await expect(studioForImg2Img.locator('[data-studio-image-id]')).toHaveCount(2, { timeout: 60_000 });

            const img2img = sdMock.requests.find(request => request.url === '/sdapi/v1/img2img');
            expect(img2img, 'SD mock should receive an img2img request when editing source image').toBeTruthy();
            expect(String(img2img.body.prompt)).toContain('starry night');

            await studioForImg2Img.locator('[data-sd-role="studio-input"]').fill('构图很不错');
            await studioForImg2Img.locator('[data-sd-role="studio-send"]').click();
            await expect(studioForImg2Img.locator('.sdlens-studio-messages')).toContainText('已按你的反馈调整。', { timeout: 60_000 });

            const chatRequests = mock.requests.filter(request => String(request.url).includes('/chat/completions'));
            expect(chatRequests.length).toBeGreaterThanOrEqual(3);
            expect(chatRequests[0].body.tools.map(t => t.function.name)).toEqual(['generate_image']);
            const thirdHistory = chatRequests.at(-1).body.messages;
            const toolMessage = thirdHistory.find(message => message.role === 'tool');
            expect(toolMessage, 'later round must replay the tool result').toBeTruthy();
            expect(toolMessage.content).toContain('/user/images/_studio/');
            expect(thirdHistory.some(message => message.role === 'assistant'
                && Array.isArray(message.tool_calls) && message.tool_calls.length > 0)).toBe(true);

            const stateFile = resolve(server.dataRoot, 'default-user', 'states', 'sd_studio_sessions.json');
            const settingsFile = resolve(server.dataRoot, 'default-user', 'settings.json');
            await expect.poll(() => {
                try {
                    const stored = JSON.parse(readFileSync(stateFile, 'utf8'));
                    return Object.keys(stored.sessions || {}).length;
                } catch {
                    return 0;
                }
            }, { timeout: 15_000 }).toBe(1);

            const storedSession = Object.values(JSON.parse(readFileSync(stateFile, 'utf8')).sessions)[0];
            for (const retiredKey of ['mode', 'targetProfileId', 'sourceKind', 'sourceCardAvatar', 'stagedProfileDraft']) {
                expect(Object.hasOwn(storedSession, retiredKey)).toBe(false);
            }

            const settingsJson = JSON.parse(readFileSync(settingsFile, 'utf8'));
            expect(settingsJson.extension_settings?.sd?.illustration?.studioSessions).toBeUndefined();

            await page.locator('.wbench .wb-titlebar .lw-ibtn.is-close').click();
            await expect(page.locator('.wbench .wb-win')).toBeHidden({ timeout: 10_000 });

            await server.restart();
            await awaitMainUI(page, server.baseURL);
            await openStudio();

            const reopenedStudio = page.locator('.wbench .wb-win:not([hidden]) [data-sd-view="studio"]');
            await expect(reopenedStudio.locator('[data-studio-session-id]')).toHaveCount(1);
            await reopenedStudio.locator('[data-studio-session-id]').first().click();
            await expect(reopenedStudio.locator('[data-studio-image-id]')).toHaveCount(2);
            await expect(reopenedStudio.locator('.sdlens-studio-messages')).toContainText('画一座海边的灯塔');
            await expect(reopenedStudio.locator('.sdlens-studio-messages')).toContainText('把天空改成星空夜晚');
            await expect(reopenedStudio.locator('.sdlens-studio-messages')).toContainText('构图很不错');
        } finally {
            await mock?.stop();
            await sdMock?.stop();
        }
    });
});

test.describe.serial('Character exploration and archive workbench', () => {
    let scope, server, llm;

    async function uiText(page, text) {
        return page.evaluate(value => window.Luker.getContext().translate(value), text);
    }

    async function readProfiles(page) {
        return readProfilesFrom(page, server.baseURL);
    }

    async function openArchive(page) {
        const workbench = await selectWorkbenchTab(page, 'sd');
        await workbench.locator('[data-sd-nav="characters"]').click();
        await expect(workbench.locator('[data-sd-role="new-profile"]').first()).toBeVisible();
        await expect(workbench.locator('.sdlens-launcher')).toHaveCount(0);
        await expect(workbench.locator('[data-sd-role="refine-in-studio"]')).toHaveCount(0);
        return workbench.locator('[data-sd-view="characters"]');
    }

    async function openBuilderDialog(page) {
        const archive = await openArchive(page);
        await archive.locator('[data-sd-role="open-ai-builder"]').first().click();
        const dialog = page.locator('[data-sd-role="character-builder-dialog"]').last();
        await expect(dialog).toBeVisible();
        return dialog;
    }

    function readSdSettings() {
        return JSON.parse(readFileSync(join(server.dataRoot, 'default-user/settings.json'), 'utf8')).extension_settings.sd;
    }

    async function configureSourceConnection(page, { visualInspection = true, illustrationEnabled = false, characterReferenceEnabled = false } = {}) {
        await page.locator('#API-status-top').click();
        await page.locator('#main_api').selectOption('openai');
        await page.locator('#chat_completion_source').selectOption('custom');
        await page.locator('#custom_api_url_text').fill(llm.baseURL);
        await page.locator('#custom_api_url_text').press('Tab');
        await page.locator('#api_button_openai').click();
        await expect(page.locator('#model_custom_select option[value="mock-gpt-4o"]')).toHaveCount(1);
        await page.locator('#model_custom_select').selectOption('mock-gpt-4o');
        const completionPreset = (await page.locator('#settings_preset_openai option:checked').textContent()).trim();
        const profileName = `Source permission connection ${randomUUID()}`;
        await page.locator('#create_connection_profile').click();
        await fillTopmostPopupAndAccept(page, profileName);
        await expect(page.locator('#connection_profiles option', { hasText: profileName })).toHaveCount(1);
        await page.locator('#API-status-top').click();

        if (characterReferenceEnabled) {
            await openExtensionsDrawer(page);
            await openInlineDrawer(page, 'sd_container');
            await page.locator('#sd_character_reference_enabled').setChecked(true);
            await expect(page.locator('#sd_character_reference_mode')).toBeVisible();
            await page.locator('#sd_character_reference_mode').selectOption('text_only');
            await closeAnyOpenTopSettingsDrawer(page);
        }
        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, illustrationEnabled);
        await setExtensionSettingField(sdCard, 'preset.llm.apiPresetName', { label: profileName }, { groupId: 'model' });
        await setExtensionSettingField(sdCard, 'preset.llm.llmPresetName', { label: completionPreset }, { groupId: 'model' });
        await setExtensionSettingField(sdCard, 'preset.explorationLlm.apiPresetName', { label: profileName }, { groupId: 'profile-agent' });
        await setExtensionSettingField(sdCard, 'preset.explorationLlm.llmPresetName', { label: completionPreset }, { groupId: 'profile-agent' });
        await setExtensionSettingField(sdCard, 'preset.visualInspection', visualInspection, { groupId: 'profile-agent' });
        await expect.poll(() => {
            const sd = readSdSettings();
            const settings = sd.illustration;
            return {
                explorationLlm: settings.presets.find(preset => preset.id === settings.currentPresetId).explorationLlm,
                ...(characterReferenceEnabled ? { characterRef: Boolean(sd.character_reference_enabled) } : {}),
            };
        }).toEqual({
            explorationLlm: { apiPresetName: profileName, llmPresetName: completionPreset },
            ...(characterReferenceEnabled ? { characterRef: true } : {}),
        });
        await closeWorkbench(page);
    }

    function builderRequests() {
        return llm.requests.filter(request => request.url.includes('/chat/completions')
            && request.body.tools?.some(tool => tool.function?.name === 'stage_character_profile'));
    }

    function backgroundExplorationRequests() {
        return llm.requests.filter(request => request.url.includes('/chat/completions')
            && request.body.tools?.some(tool => tool.function?.name === 'save_character_profile'));
    }

    async function setCurrentAuxBook(page, name) {
        await page.locator('#world_button').click({ modifiers: ['Shift'] });
        const popup = page.locator('dialog.popup[open]').filter({ has: page.locator('.luker-character-lorebook-dialog') }).last();
        await expect(popup).toBeVisible({ timeout: 5_000 });
        await selectLukerOption(page, popup.locator('.character_extra_world_info_selector'), { label: name });
        await expect(popup.locator('.luker-lorebook-extra-row', { hasText: name })).toBeVisible({ timeout: 5_000 });
        await popup.locator('.popup-button-close').click();
        await expect(popup).toBeHidden({ timeout: 5_000 });
    }

    function toolResults(body, name) {
        const names = new Map();
        const results = [];
        for (const message of body.messages) {
            for (const call of message.tool_calls ?? []) names.set(call.id, call.function.name);
            if (message.role === 'tool' && names.get(message.tool_call_id) === name) {
                results.push(JSON.parse(message.content));
            }
        }
        return results;
    }

    async function createProfile(page) {
        const archive = await openArchive(page);
        await archive.locator('[data-sd-role="new-profile"]').first().click();
        const name = `Visual profile ${randomUUID()}`;
        await archive.locator('[data-sd-field="profile-name"]').fill(name);
        await archive.locator('[data-sd-role="save-profile"]').click();
        await expect.poll(async () => Object.values(await readProfiles(page))
            .find(profile => profile.name === name)?.id ?? '').not.toBe('');
        const profile = Object.values(await readProfiles(page)).find(entry => entry.name === name);
        return { archive, profile };
    }

    async function editInAnotherPage(context, profile) {
        const other = await context.newPage();
        await awaitMainUI(other, server.baseURL);
        const archive = await openArchive(other);
        await archive.locator(`[data-profile-id="${profile.id}"]`).click();
        await archive.locator('[data-sd-field="profile-description"]').fill('Silver hair, amber eyes.');
        await archive.locator('[data-sd-role="save-profile"]').click();
        await expect.poll(async () => (await readProfiles(other))[profile.id]?.description)
            .toBe('Silver hair, amber eyes.');
        return other;
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-illustration-08-exploration' });
        llm = await startMockLLM();
        server = await startServer({
            scope,
            batchKey: 'image-illustration',
            scenarioId: 'character-source-scope',
            extraConfig: { enableUserAccounts: false },
        });
    });

    test.afterAll(async () => {
        await llm?.stop();
        await scope?.dispose();
    });

    test('no selected source exposes no card, persona, or world-book tools to the builder dialog agent', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await configureSourceConnection(page);
        llm.scriptCompletion(() => ({ text: 'The supplied source selection has been checked.' }));
        const before = builderRequests().length;
        const dialog = await openBuilderDialog(page);
        await expect(dialog.locator('[data-sd-role="builder-source-select"]')).toHaveValue('none');
        await dialog.locator('[data-sd-role="builder-input"]').fill('Requested character');
        await dialog.locator('[data-sd-role="builder-send"]').click();
        await expect.poll(() => builderRequests().length).toBe(before + 1);
        const names = builderRequests()[before].body.tools.map(tool => tool.function.name);
        expect(names).not.toEqual(expect.arrayContaining(['read_character_card']));
        expect(names).not.toEqual(expect.arrayContaining(['read_user_persona']));
        expect(names).not.toEqual(expect.arrayContaining(['world_book_list']));
        expect(names).not.toEqual(expect.arrayContaining(['lorebook_get']));
        await dialog.locator('[data-sd-role="builder-cancel"]').click();
        await expect(dialog).toBeHidden();
    });

    test('partial draft updates retain fields the builder agent did not edit', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await configureSourceConnection(page);
        const initialName = `Initial Visual ${randomUUID()}`;
        const revisedName = `Revised Visual ${randomUUID()}`;
        const before = builderRequests().length;
        let round = 0;
        llm.scriptCompletion(() => {
            if (round++ === 0) {
                return {
                    tool: 'stage_character_profile',
                    arguments: {
                        name: initialName,
                        aliases: ['Wanderer'],
                        source_work: 'Independent setting',
                        description: 'Silver hair. A traveler wearing a blue travel coat.',
                    },
                };
            }
            if (round === 2) {
                return {
                    tool: 'stage_character_profile',
                    arguments: { name: revisedName },
                };
            }
            return { text: 'The draft profile name has been updated.' };
        });

        const dialog = await openBuilderDialog(page);
        await dialog.locator('[data-sd-role="builder-input"]').fill('Stage the visual profile and revise its display name.');
        await dialog.locator('[data-sd-role="builder-send"]').click();
        await expect.poll(() => builderRequests().length).toBe(before + 3);
        await expect(dialog.locator('[data-sd-builder-field="name"]')).toHaveValue(revisedName);
        await dialog.locator('[data-sd-role="builder-confirm"]').click();
        await expect(dialog).toBeHidden();

        const saved = Object.values(await readProfiles(page)).find(p => p.name === revisedName);
        expect(saved).toMatchObject({
            name: revisedName,
            aliases: ['Wanderer'],
            sourceWork: 'Independent setting',
            description: 'Silver hair. A traveler wearing a blue travel coat.',
            referenceImages: [],
        });
    });

    for (const directory of ['_sandbox_tmp', '_SANDBOX_TMP']) {
        test(`formal background profiles reject ${directory} references until images are promoted`, async ({ page }) => {
            await awaitMainUI(page, server.baseURL);
            await configureSourceConnection(page, { illustrationEnabled: true, characterReferenceEnabled: true });
            await importSourceCardWith(page, {
                name: `Background Card ${randomUUID()}`,
                description: 'A traveler with silver hair and amber eyes.',
                firstMes: 'The traveler unfolds a map on the table.',
                primaryBook: '',
            });

            const profileId = `temporary_reference_${randomUUID()}`;
            const temporaryPath = `/user/images/${directory}/${randomUUID()}/draft.png`;
            const beforeExp = backgroundExplorationRequests().length;
            const beforeProfiles = await readProfiles(page);

            let expCalled = false;
            llm.scriptCompletion(({ body }) => {
                const toolNames = (body.tools || []).map(t => t.function?.name);
                if (toolNames.includes('explore_characters')) {
                    if (!expCalled) {
                        expCalled = true;
                        return {
                            tool: 'explore_characters',
                            arguments: { targets: [{ name: 'Uncommitted visual draft' }] },
                        };
                    }
                    return { text: 'No illustration needed.' };
                }
                if (toolNames.includes('save_character_profile')) {
                    const alreadyTried = body.messages.some(m => m.role === 'tool');
                    if (!alreadyTried) {
                        return {
                            tool: 'save_character_profile',
                            arguments: {
                                id: profileId,
                                name: 'Uncommitted visual draft',
                                reference_images: [{ path: temporaryPath, label: 'Draft' }],
                            },
                        };
                    }
                    return { text: 'The temporary reference requires promotion before saving.' };
                }
                return { text: 'Done.' };
            });

            await page.locator('#extensionsMenuButton').click();
            await page.locator('#sd_illustration_generate_last').click();
            await expect.poll(() => backgroundExplorationRequests().length, { timeout: 30_000 }).toBe(beforeExp + 2);
            const result = toolResults(backgroundExplorationRequests()[beforeExp + 1].body, 'save_character_profile')[0];
            expect(result).toMatchObject({ ok: false, error: expect.any(String) });
            expect(await readProfiles(page)).toEqual(beforeProfiles);
        });
    }

    test('a selected source reads only its saved books while another card draft is open', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await configureSourceConnection(page);
        const suffix = randomUUID();
        const primary = `Primary setting ${suffix}`;
        const auxiliary = `Auxiliary setting ${suffix}`;
        const unrelated = `Unselected setting ${suffix}`;
        for (const name of [primary, auxiliary, unrelated]) {
            await importWorldDocument(page, name, {
                entries: {
                    0: {
                        uid: 0,
                        key: ['appearance'],
                        comment: 'Visual details',
                        content: `Visual details from ${name}.`,
                        constant: false,
                        disable: false,
                        order: 100,
                    },
                },
            });
        }
        const managerSearch = page.locator('#world_info_manager_search');
        if (!(await managerSearch.isVisible())) await page.locator('.world_info_manager_drawer_header').click();
        await managerSearch.fill(unrelated);
        const globalBook = page.locator('.world_info_manager_item').filter({ has: page.getByRole('button', { name: unrelated, exact: true }) });
        await globalBook.locator('.world_info_manager_toggle').click();
        await expect(globalBook).toHaveClass(/is-active/);
        await page.locator('#WIDrawerIcon').click();

        const cardName = `Source character ${suffix}`;
        const avatar = await importSourceCardWith(page, {
            name: cardName,
            description: 'A traveler with silver hair and amber eyes.',
            firstMes: 'The traveler unfolds a map on the table.',
            primaryBook: primary,
        });
        await setCurrentAuxBook(page, auxiliary);
        await expect.poll(() => {
            const settings = JSON.parse(readFileSync(join(server.dataRoot, 'default-user/settings.json'), 'utf8'));
            return settings.world_info_settings.world_info.charLore?.find(entry => entry.name === avatar.replace(/\.[^.]+$/, ''))?.extraBooks;
        }).toEqual([auxiliary]);

        await openCharacterList(page);
        await page.locator('#rm_button_create').click();
        await page.locator('#character_name_pole').fill(`Uncommitted character ${suffix}`);
        await setCurrentAuxBook(page, unrelated);

        const requestsBefore = builderRequests().length;
        const profileName = `Visual identity ${suffix}`;
        let round = 0;
        llm.scriptCompletion(({ body }) => {
            if (round++ === 0) {
                return {
                    toolCalls: [
                        { name: 'read_character_card', arguments: {} },
                        { name: 'world_book_list', arguments: {} },
                        { name: 'lorebook_get', arguments: { book_name: unrelated, uids: [0] } },
                    ],
                };
            }
            if (round === 2) {
                return {
                    toolCalls: [
                        { name: 'lorebook_get', arguments: { book_name: primary, uids: [0] } },
                        { name: 'lorebook_get', arguments: { book_name: auxiliary, uids: [0] } },
                        { name: 'fetch_reference_image', arguments: { image_url: `/characters/${avatar}` } },
                    ],
                };
            }
            if (round === 3) {
                const image = toolResults(body, 'fetch_reference_image').at(-1);
                return {
                    tool: 'stage_character_profile',
                    arguments: {
                        name: profileName,
                        description: 'Silver hair, amber eyes.',
                        reference_images: [{ path: image.imagePath, label: 'Travel outfit' }],
                    },
                };
            }
            return { text: 'The requested visual profile is ready.' };
        });

        const dialog = await openBuilderDialog(page);
        await dialog.locator('[data-sd-role="builder-source-select"]').selectOption(`card:${avatar}`);
        await dialog.locator('[data-sd-role="builder-input"]').fill(`Build ${profileName} from the selected card.`);
        await dialog.locator('[data-sd-role="builder-send"]').click();
        await expect.poll(() => builderRequests().length).toBe(requestsBefore + 4);

        const requests = builderRequests().slice(requestsBefore);
        const results = requests[2].body;
        expect(toolResults(results, 'world_book_list')[0].result.books).toEqual([primary, auxiliary]);
        expect(toolResults(results, 'read_character_card')[0].avatar).toBe(avatar);
        const foreign = toolResults(requests[1].body, 'lorebook_get')[0];
        expect(foreign.ok).toBe(false);
        expect(foreign.error).toContain('not_allowed');
        expect(toolResults(results, 'lorebook_get').filter(result => result.ok).map(({ result }) => ({
            book: result.book_name,
            entries: result.entries.map(entry => ({ uid: entry.uid, content: entry.content })),
        }))).toEqual([primary, auxiliary].map(book => ({
            book,
            entries: [{ uid: 0, content: `Visual details from ${book}.` }],
        })));
        expect(results.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : [])
            .some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/'))).toBe(true);

        await dialog.locator('[data-sd-role="builder-confirm"]').click();
        await expect(dialog).toBeHidden();

        const saved = Object.values(await readProfiles(page)).find(p => p.name === profileName);
        expect(saved).toBeTruthy();
        expect(saved).not.toHaveProperty('sourceCardAvatars');
        expect(saved.referenceImages[0].label).toBe('Travel outfit');
        const imagePath = saved.referenceImages[0].path;
        expect(imagePath).toMatch(/^\/user\/images\/_references\//);
        expect(existsSync(join(server.dataRoot, 'default-user', imagePath.replace(/^\//, '')))).toBe(true);
    });

    test('source images are staged without a vision message when inspection is disabled', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await configureSourceConnection(page, { visualInspection: false });
        const suffix = randomUUID();
        const avatar = await importSourceCardWith(page, {
            name: `Source character ${suffix}`,
            description: 'A traveler with silver hair and amber eyes.',
            firstMes: 'The traveler unfolds a map on the table.',
            primaryBook: '',
        });
        const before = builderRequests().length;
        let round = 0;
        llm.scriptCompletion(() => round++ === 0 ? {
            tool: 'fetch_reference_image',
            arguments: { image_url: `/characters/${avatar}` },
        } : { text: 'The selected reference has been staged.' });

        const dialog = await openBuilderDialog(page);
        await dialog.locator('[data-sd-role="builder-source-select"]').selectOption(`card:${avatar}`);
        await dialog.locator('[data-sd-role="builder-input"]').fill('Fetch the card portrait without visual inspection.');
        await dialog.locator('[data-sd-role="builder-send"]').click();
        await expect.poll(() => builderRequests().length).toBe(before + 2);

        const messages = builderRequests()[before + 1].body;
        const staged = toolResults(messages, 'fetch_reference_image')[0];
        expect(staged.ok).toBe(true);
        expect(staged.imagePath).toMatch(/^\/user\/images\/_sandbox_tmp\//);
        expect(messages.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
            .filter(part => part.type === 'image_url')).toEqual([]);

        await dialog.locator('[data-sd-role="builder-cancel"]').click();
        await expect(dialog).toBeHidden();
    });

    test('profiles are global text records without card bindings', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const { archive, profile } = await createProfile(page);
        await expect(archive.locator('.sdlens-chars-detail').getByRole('combobox', {
            name: await uiText(page, 'Source character card'),
            exact: true,
        })).toHaveCount(0);
        expect((await readProfiles(page))[profile.id]).not.toHaveProperty('sourceCardAvatars');
        await expect(archive.getByRole('button', {
            name: await uiText(page, 'Upload local reference image'),
            exact: true,
        })).toBeVisible();
    });

    test('rejectsConcurrentProfileUpdates without discarding the edited draft', async ({ page, context }) => {
        await awaitMainUI(page, server.baseURL);
        const { archive, profile } = await createProfile(page);
        const other = await editInAnotherPage(context, profile);
        try {
            const savedElsewhere = (await readProfiles(other))[profile.id];
            const editedName = `Revised profile ${randomUUID()}`;
            await archive.locator('[data-sd-field="profile-name"]').fill(editedName);
            await archive.locator('[data-sd-role="save-profile"]').click();
            await expect(page.getByText(await uiText(page, 'The character profile changed. Reload it before continuing.'), {
                exact: false,
            })).toBeVisible();
            await expect(archive.locator('[data-sd-field="profile-name"]')).toHaveValue(editedName);
            expect((await readProfiles(page))[profile.id]).toEqual(savedElsewhere);
        } finally {
            await other.close();
        }
    });

    test('a stale profile cannot delete a newer saved revision', async ({ page, context }) => {
        await awaitMainUI(page, server.baseURL);
        const { archive, profile } = await createProfile(page);
        const other = await editInAnotherPage(context, profile);
        try {
            const savedElsewhere = (await readProfiles(other))[profile.id];
            await archive.locator('[data-sd-role="delete-profile"]').click();
            await page.getByRole('alertdialog').getByRole('button', {
                name: await uiText(page, 'Confirm'),
                exact: true,
            }).click();
            await expect(page.getByText(await uiText(page, 'The character profile changed. Reload it before continuing.'), {
                exact: false,
            })).toBeVisible();
            expect((await readProfiles(page))[profile.id]).toEqual(savedElsewhere);
            await expect(archive.locator('[data-sd-field="profile-name"]')).toHaveValue(profile.name);
        } finally {
            await other.close();
        }
    });
});

test.describe.serial('Transient media sessions via character builder dialog', () => {
    let scope, server, llm, comfy;

    async function openBuilderDialog(page) {
        const workbench = await selectWorkbenchTab(page, 'sd');
        await workbench.locator('[data-sd-nav="characters"]').click();
        const openBtn = workbench.locator('[data-sd-role="open-ai-builder"]').first();
        await expect(openBtn).toBeVisible();
        await openBtn.click();
        const dialog = page.locator('[data-sd-role="character-builder-dialog"]').last();
        await expect(dialog).toBeVisible();
        return dialog;
    }

    async function uploadTempReference(page, dialog) {
        const chooserPromise = page.waitForEvent('filechooser');
        await dialog.locator('[data-sd-role="builder-upload-ref"]').first().click();
        const chooser = await chooserPromise;
        await chooser.setFiles(SAMPLE_PNG_PATH);
        const refItem = dialog.locator('[data-sd-role="builder-ref-item"]').last();
        await expect(refItem).toBeVisible({ timeout: 15_000 });
        const imagePath = await refItem.getAttribute('data-image-path');
        expect(imagePath).toMatch(/^\/user\/images\/_sandbox_tmp\//);
        await expect(refItem.locator('img')).toHaveAttribute('src', /^data:image\//, { timeout: 15_000 });
        return imagePath;
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-illustration-09-media-sessions' });
        llm = await startMockLLM();
        comfy = await startComfyMock();
        server = await startServer({
            scope,
            batchKey: 'image-illustration',
            scenarioId: '09-media-sessions',
            extraConfig: { enableUserAccounts: false, disableUpdateCheck: true },
        });
    });

    test.afterAll(async () => {
        await llm?.stop();
        await comfy?.stop();
        await scope?.dispose();
    });

    test('parallel builder dialogs isolate temporary directories and cancelling one preserves the other', async ({ page, context }) => {
        await awaitMainUI(page, server.baseURL);
        const dialogA = await openBuilderDialog(page);
        const pathA = await uploadTempReference(page, dialogA);
        const sessionA = pathA.split('/')[4];

        const pageB = await context.newPage();
        try {
            await awaitMainUI(pageB, server.baseURL);
            const dialogB = await openBuilderDialog(pageB);
            const pathB = await uploadTempReference(pageB, dialogB);
            const sessionB = pathB.split('/')[4];
            expect(sessionB).not.toBe(sessionA);
            expect(listSandboxSessionDirsIn(server.dataRoot)).toEqual(expect.arrayContaining([sessionA, sessionB]));

            await dialogA.locator('[data-sd-role="builder-cancel"]').click();
            await expect(dialogA).toBeHidden({ timeout: 15_000 });
            expect(listSandboxSessionDirsIn(server.dataRoot)).not.toContain(sessionA);
            expect(listSandboxSessionDirsIn(server.dataRoot)).toContain(sessionB);

            const profileName = `Parallel Builder ${randomUUID()}`;
            await dialogB.locator('[data-sd-builder-field="name"]').fill(profileName);
            await dialogB.locator('[data-sd-role="builder-confirm"]').click();
            await expect(dialogB).toBeHidden({ timeout: 15_000 });
            expect(listSandboxSessionDirsIn(server.dataRoot)).not.toContain(sessionB);

            const profiles = await readProfilesFrom(pageB, server.baseURL);
            const saved = Object.values(profiles).find(p => p.name === profileName);
            expect(saved).toBeTruthy();
            const promotedPath = saved.referenceImages[0].path;
            expect(promotedPath).toMatch(/^\/user\/images\/_references\//);
            expect(existsSync(join(server.dataRoot, 'default-user', promotedPath.replace(/^\//, '')))).toBe(true);
        } finally {
            await pageB.close();
        }
    });

    test('real ComfyUI generated candidate images stay in _sandbox_tmp and are removed on cancel without touching GlobalState', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await configureConnectionAndComfyFor(page, {
            llm,
            comfy,
            dataRoot: server.dataRoot,
            labelPrefix: 'Media session conn',
            visualInspection: false,
        });

        const profilesBefore = await readProfilesFrom(page, server.baseURL);
        const refsBefore = listReferenceFilesIn(server.dataRoot);

        let round = 0;
        llm.scriptCompletion(({ body }) => {
            round += 1;
            if (round === 1) {
                return {
                    tool: 'generate_image',
                    arguments: {
                        prompt: '1girl, silver hair, simple studio portrait, white background',
                    },
                };
            }
            if (round === 2) {
                const toolMsg = body.messages.findLast(m => m.role === 'tool');
                const parsed = JSON.parse(toolMsg.content);
                return {
                    tool: 'stage_character_profile',
                    arguments: {
                        name: 'Cancelled Comfy Candidate',
                        description: 'Silver hair, studio portrait.',
                        reference_images: [
                            { path: parsed.imagePath, label: 'Studio portrait' },
                        ],
                    },
                };
            }
            return { text: 'Staged generated candidate.' };
        });

        const dialog = await openBuilderDialog(page);
        await dialog.locator('[data-sd-role="builder-input"]').fill('Generate a studio portrait candidate.');
        await dialog.locator('[data-sd-role="builder-send"]').click();

        const refItem = dialog.locator('[data-sd-role="builder-ref-item"]').first();
        await expect(refItem).toBeVisible({ timeout: 90_000 });
        const stagedPath = await refItem.getAttribute('data-image-path');
        expect(stagedPath).toMatch(/^\/user\/images\/_sandbox_tmp\//);
        const sessionId = stagedPath.split('/')[4];
        expect(listSandboxSessionDirsIn(server.dataRoot)).toContain(sessionId);
        await expect(refItem.locator('img')).toHaveAttribute('src', /^data:image\//, { timeout: 15_000 });

        await dialog.locator('[data-sd-role="builder-cancel"]').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });

        expect(listSandboxSessionDirsIn(server.dataRoot)).not.toContain(sessionId);
        expect(await readProfilesFrom(page, server.baseURL)).toEqual(profilesBefore);
        expect(listReferenceFilesIn(server.dataRoot)).toEqual(refsBefore);
    });

    test('failed save rolls back promoted files, preserves draft and temp image, and succeeds on retry', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const dialog = await openBuilderDialog(page);
        const stagedPath = await uploadTempReference(page, dialog);
        const sessionId = stagedPath.split('/')[4];
        const profileName = `Retry Save Profile ${randomUUID()}`;
        await dialog.locator('[data-sd-builder-field="name"]').fill(profileName);

        const stateDir = join(server.dataRoot, 'default-user/states');
        const stateFile = join(stateDir, 'sd_character_profiles.json');
        const refsBefore = listReferenceFilesIn(server.dataRoot);

        chmodSync(stateDir, 0o500);
        if (existsSync(stateFile)) chmodSync(stateFile, 0o400);
        try {
            await dialog.locator('[data-sd-role="builder-confirm"]').click();
            await expect(dialog.locator('[data-sd-role="builder-error"]')).toBeVisible({ timeout: 15_000 });
            await expect(dialog.locator('[data-sd-builder-field="name"]')).toHaveValue(profileName);
            expect(listSandboxSessionDirsIn(server.dataRoot)).toContain(sessionId);
            expect(existsSync(join(server.dataRoot, 'default-user', stagedPath.replace(/^\//, '')))).toBe(true);
            expect(listReferenceFilesIn(server.dataRoot)).toEqual(refsBefore);
        } finally {
            chmodSync(stateDir, 0o700);
            if (existsSync(stateFile)) chmodSync(stateFile, 0o600);
        }

        await dialog.locator('[data-sd-role="builder-confirm"]').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });
        expect(listSandboxSessionDirsIn(server.dataRoot)).not.toContain(sessionId);

        const saved = Object.values(await readProfilesFrom(page, server.baseURL)).find(p => p.name === profileName);
        expect(saved).toBeTruthy();
        expect(saved.referenceImages[0].path).toMatch(/^\/user\/images\/_references\//);
    });

    test('cleanup failure displays retryable error and closes cleanly once retried', async ({ page }) => {
        const forbiddenTempReads = [];
        page.on('response', response => {
            if (response.status() === 403) {
                forbiddenTempReads.push({
                    method: response.request().method(),
                    url: response.url(),
                    resourceType: response.request().resourceType(),
                    hasSessionHeader: Boolean(response.request().headers()['x-luker-transient-session']),
                });
            }
        });
        await awaitMainUI(page, server.baseURL);
        const dialog = await openBuilderDialog(page);
        const stagedPath = await uploadTempReference(page, dialog);
        const sessionId = stagedPath.split('/')[4];
        const sandboxRoot = join(server.dataRoot, 'default-user/user/images/_sandbox_tmp');
        const sessionDir = join(sandboxRoot, sessionId);

        chmodSync(sessionDir, 0o500);
        chmodSync(sandboxRoot, 0o500);
        try {
            await dialog.locator('[data-sd-role="builder-cancel"]').click();
            await expect(dialog.locator('[data-sd-role="builder-error"]')).toBeVisible({ timeout: 15_000 });
            await expect(dialog.locator('[data-sd-role="builder-retry-cleanup"]')).toBeVisible();
            await expect(dialog).toBeVisible();
        } finally {
            chmodSync(sandboxRoot, 0o700);
            chmodSync(sessionDir, 0o700);
        }

        await dialog.locator('[data-sd-role="builder-retry-cleanup"]').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });
        expect(listSandboxSessionDirsIn(server.dataRoot)).not.toContain(sessionId);
        expect(forbiddenTempReads).toEqual([]);
    });
});

test.describe.serial('Conversational character builder dialog', () => {
    let scope, server, llm, comfy;

    function builderRequests() {
        return llm.requests.filter(request => request.url.includes('/chat/completions')
            && request.body.tools?.some(tool => tool.function?.name === 'stage_character_profile'));
    }

    async function openArchive(page) {
        const workbench = await selectWorkbenchTab(page, 'sd');
        await workbench.locator('[data-sd-nav="characters"]').click();
        await expect(workbench.locator('[data-sd-role="open-ai-builder"]').first()).toBeVisible();
        return workbench.locator('[data-sd-view="characters"]');
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-illustration-10-character-builder' });
        llm = await startMockLLM();
        comfy = await startComfyMock();
        server = await startServer({
            scope,
            batchKey: 'image-illustration',
            scenarioId: '10-character-builder',
            extraConfig: { enableUserAccounts: false, disableUpdateCheck: true },
        });
    });

    test.afterAll(async () => {
        await llm?.stop();
        await comfy?.stop();
        await scope?.dispose();
    });

    test('multi-turn build with real ComfyUI, manual conflict resolution, confirm transaction, and history undo', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await configureConnectionAndComfyFor(page, {
            llm,
            comfy,
            dataRoot: server.dataRoot,
            labelPrefix: 'Builder conn',
            visualInspection: true,
        });

        const reqBefore = builderRequests().length;
        let turnStep = 'turn1_gen';
        let generatedPath = '';
        llm.scriptCompletion(({ body }) => {
            if (turnStep === 'turn1_gen') {
                turnStep = 'turn1_stage';
                return {
                    tool: 'generate_image',
                    arguments: {
                        prompt: '1girl, braided copper hair, emerald eyes, coastal coat, simple background',
                    },
                };
            }
            if (turnStep === 'turn1_stage') {
                turnStep = 'turn1_done';
                const toolMsg = body.messages.findLast(m => m.role === 'tool');
                generatedPath = JSON.parse(toolMsg.content).imagePath;
                return {
                    tool: 'stage_character_profile',
                    arguments: {
                        name: 'AI Draft Name',
                        aliases: ['Navigator'],
                        description: 'Braided copper hair and emerald eyes. Wears a heavy coastal coat.',
                        reference_images: [
                            { path: generatedPath, label: 'Coastal Coat' },
                        ],
                    },
                };
            }
            if (turnStep === 'turn1_done') {
                return { text: 'Initial portrait generated and staged.' };
            }
            if (turnStep === 'turn2_stage') {
                turnStep = 'turn2_done';
                return {
                    tool: 'stage_character_profile',
                    arguments: {
                        name: 'Conflicting AI Name',
                        source_work: 'Harbor Chronicles',
                    },
                };
            }
            return { text: 'Proposed additional work details.' };
        });

        const archive = await openArchive(page);
        await archive.locator('[data-sd-role="open-ai-builder"]').first().click();
        const dialog = page.locator('[data-sd-role="character-builder-dialog"]').last();
        await expect(dialog).toBeVisible();

        const sourceSelect = dialog.locator('[data-sd-role="builder-source-select"]');
        await expect(sourceSelect).toHaveValue('none');

        await dialog.locator('[data-sd-role="builder-input"]').fill('Design a harbor cartographer portrait.');
        await dialog.locator('[data-sd-role="builder-send"]').click();
        await expect.poll(() => builderRequests().length, { timeout: 90_000 }).toBe(reqBefore + 3);
        await expect(dialog.locator('[data-sd-builder-field="name"]')).toHaveValue('AI Draft Name', { timeout: 15_000 });

        const reqs = builderRequests().slice(reqBefore);
        const toolNames = reqs[0].body.tools.map(t => t.function.name);
        expect(toolNames).toContain('generate_image');
        expect(toolNames).toContain('stage_character_profile');
        expect(toolNames).not.toContain('save_character_profile');
        expect(toolNames).not.toContain('read_character_card');
        expect(toolNames).not.toContain('read_user_persona');
        expect(toolNames).not.toContain('world_book_list');

        const round2ImageParts = reqs[1].body.messages
            .filter(m => m.role === 'user' && Array.isArray(m.content))
            .flatMap(m => m.content)
            .filter(p => p.type === 'image_url' && p.image_url?.url?.startsWith('data:image/'));
        expect(round2ImageParts.length).toBeGreaterThan(0);

        const manualName = `Manual Keeper ${randomUUID()}`;
        turnStep = 'turn2_stage';
        llm.setLatencyMs(1200);
        try {
            await dialog.locator('[data-sd-role="builder-input"]').fill('Add source work metadata.');
            await dialog.locator('[data-sd-role="builder-send"]').click();
            await dialog.locator('[data-sd-builder-field="name"]').fill(manualName);
            await expect(dialog.locator('[data-sd-role="builder-conflict"][data-conflict-path="name"]')).toBeVisible({ timeout: 20_000 });
        } finally {
            llm.setLatencyMs(0);
        }

        await expect(dialog.locator('[data-sd-builder-field="name"]')).toHaveValue(manualName);
        await expect(dialog.locator('[data-sd-builder-field="sourceWork"]')).toHaveValue('Harbor Chronicles');

        await dialog.locator('[data-sd-role="builder-confirm"]').click();
        await expect(dialog.locator('[data-sd-role="builder-error"]')).toBeVisible();
        await expect(dialog).toBeVisible();

        await dialog.locator('[data-sd-role="builder-conflict"][data-conflict-path="name"] [data-sd-choice="keep_manual"]').click();
        await expect(dialog.locator('[data-sd-role="builder-conflicts"]')).toHaveCount(0);

        const sessionId = generatedPath.split('/')[4];
        await dialog.locator('[data-sd-role="builder-confirm"]').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });

        expect(listSandboxSessionDirsIn(server.dataRoot)).not.toContain(sessionId);
        const savedProfiles = await readProfilesFrom(page, server.baseURL);
        const saved = Object.values(savedProfiles).find(p => p.name === manualName);
        expect(saved).toBeTruthy();
        expect(saved.sourceWork).toBe('Harbor Chronicles');
        expect(saved.referenceImages[0].label).toBe('Coastal Coat');
        const formalImg = saved.referenceImages[0].path;
        expect(formalImg).toMatch(/^\/user\/images\/_references\//);
        expect(existsSync(join(server.dataRoot, 'default-user', formalImg.replace(/^\//, '')))).toBe(true);

        await openChangeHistory(page);
        await undoLatestHistoryEntry(page);
        await expect.poll(async () => Boolean((await readProfilesFrom(page, server.baseURL))[saved.id]), { timeout: 15_000 }).toBe(false);
    });

    test('explicit card source exposes card and worldbook readers, refines an existing profile, and stacks on narrow viewports', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await configureConnectionAndComfyFor(page, {
            llm,
            comfy,
            dataRoot: server.dataRoot,
            labelPrefix: 'Builder conn',
            visualInspection: false,
        });

        const suffix = randomUUID();
        const bookName = `Builder World ${suffix}`;
        await importWorldDocument(page, bookName, {
            entries: {
                0: {
                    uid: 0,
                    key: ['uniform'],
                    comment: 'Uniform note',
                    content: 'Wears a deep teal navigator cloak.',
                    constant: false,
                    disable: false,
                    order: 100,
                },
            },
        });
        const cardAvatar = await importSourceCardWith(page, {
            name: `Builder Card ${suffix}`,
            description: 'A harbor cartographer with braided copper hair and green eyes.',
            firstMes: 'She spreads a nautical chart across the desk.',
            primaryBook: bookName,
        });

        const archive = await openArchive(page);
        await archive.locator('[data-sd-role="new-profile"]').first().click();
        const baseName = `Manual Base ${suffix}`;
        await archive.locator('[data-sd-field="profile-name"]').fill(baseName);
        const uploadChooser = page.waitForEvent('filechooser');
        await archive.getByRole('button', { name: /Upload local reference image|上传本地参考图|上傳本機參考圖/ }).click();
        await (await uploadChooser).setFiles(SAMPLE_PNG_PATH);
        await expect(archive.locator('.sdlens-chars-detail .sdlens-ref-item')).toHaveCount(1, { timeout: 15_000 });
        await archive.locator('[data-sd-role="save-profile"]').click();
        await expect.poll(async () => Object.values(await readProfilesFrom(page, server.baseURL)).some(p => p.name === baseName)).toBe(true);
        const existingProfile = Object.values(await readProfilesFrom(page, server.baseURL)).find(p => p.name === baseName);

        await page.setViewportSize({ width: 390, height: 844 });
        const reqBefore = builderRequests().length;
        let step = 0;
        llm.scriptCompletion(({ body }) => {
            step += 1;
            if (step === 1) {
                return {
                    toolCalls: [
                        { name: 'read_character_card', arguments: {} },
                        { name: 'world_book_list', arguments: {} },
                        { name: 'fetch_reference_image', arguments: { image_url: `/characters/${cardAvatar}`, profile_id: existingProfile.id } },
                    ],
                };
            }
            if (step === 2) {
                const fetchRes = JSON.parse(body.messages.findLast(m => m.role === 'tool').content);
                return {
                    tool: 'stage_character_profile',
                    arguments: {
                        description: 'Braided copper hair and green eyes, wearing a deep teal navigator cloak.',
                        reference_images: [
                            { path: fetchRes.imagePath, label: 'Navigator Cloak' },
                        ],
                    },
                };
            }
            return { text: 'Refined existing profile from card source.' };
        });

        await archive.locator('[data-sd-role="refine-with-ai"]').click();
        const dialog = page.locator('[data-sd-role="character-builder-dialog"]').last();
        await expect(dialog).toBeVisible();

        const layout = await dialog.evaluate(el => {
            const chat = el.querySelector('.sdlens-builder-chat-pane')?.getBoundingClientRect();
            const draft = el.querySelector('.sdlens-builder-draft-pane')?.getBoundingClientRect();
            return {
                chatBottom: chat?.bottom ?? 0,
                draftTop: draft?.top ?? 0,
                overflowX: el.scrollWidth - el.clientWidth,
            };
        });
        expect(layout.draftTop).toBeGreaterThanOrEqual(layout.chatBottom - 2);
        expect(layout.overflowX).toBeLessThanOrEqual(2);

        await dialog.locator('[data-sd-role="builder-source-select"]').selectOption(`card:${cardAvatar}`);
        await dialog.locator('[data-sd-role="builder-input"]').fill('Read the card and update cloak details.');
        await dialog.locator('[data-sd-role="builder-send"]').click();
        await expect.poll(() => builderRequests().length, { timeout: 30_000 }).toBe(reqBefore + 3);

        const reqs = builderRequests().slice(reqBefore);
        const tools = reqs[0].body.tools.map(t => t.function.name);
        expect(tools).toContain('read_character_card');
        expect(tools).toContain('world_book_list');
        expect(tools).not.toContain('read_user_persona');

        await dialog.locator('[data-sd-role="builder-confirm"]').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });

        const updated = (await readProfilesFrom(page, server.baseURL))[existingProfile.id];
        expect(updated.description).toContain('deep teal navigator cloak');
        expect(updated.referenceImages[0].label).toBe('Navigator Cloak');
        expect(updated.referenceImages[0].path).toMatch(/^\/user\/images\/_references\//);

        await page.setViewportSize({ width: 1280, height: 800 });
        await archive.locator('[data-sd-role="delete-profile"]').click();
        await page.getByRole('alertdialog').getByRole('button', { name: /^(Confirm|确认|確認)$/ }).click();
        await expect.poll(async () => Boolean((await readProfilesFrom(page, server.baseURL))[existingProfile.id])).toBe(false);
    });
});
