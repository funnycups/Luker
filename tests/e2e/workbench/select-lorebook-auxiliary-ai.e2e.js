// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, markOnboarded, writeWorldBook } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    lukerSelectTrigger,
    reloadAndAwait,
    selectCharacterByName,
    selectLukerOption,
} from '../_lib/page.js';
import { getGroupedPresetTrigger, selectGroupedPresetOption } from '../_lib/ui-grouped-preset-select.js';
import { closeWorkbench, switchWorkbenchTab } from '../_lib/ui-workbench.js';
import { read as readPngCard } from '../../../src/character-card-parser.js';
import { BUILTIN_PRESET_REFS } from '../../../public/scripts/lib/builtin-presets.js';

const BOOK_A = 'Harbor Atlas';
const BOOK_B = 'Lighthouse Log';
const BOOK_CREATED = 'Signal Ledger';
const PROFILE_ALPHA = 'AuxAlpha';
const PROFILE_BETA = 'AuxBeta';
const AUX_PRESET_NAME = 'AuxCustomPreset';
const BUILTIN_AGENT_DIRECTOR = BUILTIN_PRESET_REFS.agentDirector;

function settingsPath(dataRoot) {
    return resolve(dataRoot, 'default-user', 'settings.json');
}

function readSettings(dataRoot) {
    return JSON.parse(readFileSync(settingsPath(dataRoot), 'utf8'));
}

function seedProfilesAndPreset(dataRoot, baseURL, { disableWorkbench = false } = {}) {
    const presetFile = resolve(dataRoot, 'default-user', 'OpenAI Settings', `${AUX_PRESET_NAME}.json`);
    mkdirSync(dirname(presetFile), { recursive: true });
    writeFileSync(presetFile, JSON.stringify({
        temperature: 0.4,
        chat_completion_source: 'custom',
        prompts: [],
        prompt_order: [],
    }, null, 4));

    const path = settingsPath(dataRoot);
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    settings.extension_settings = settings.extension_settings || {};
    const disabled = new Set(Array.isArray(settings.extension_settings.disabledExtensions)
        ? settings.extension_settings.disabledExtensions
        : []);
    if (disableWorkbench) {
        disabled.add('workbench');
    } else {
        disabled.delete('workbench');
    }
    settings.extension_settings.disabledExtensions = [...disabled];

    const baseProfile = {
        api: 'custom',
        mode: 'cc',
        preset: '',
        model: 'mock-gpt-4o',
        proxy: '',
        instruct: '',
        context: '',
        sysprompt: '',
        'sysprompt-state': false,
        'instruct-state': false,
        tokenizer: '',
        'stop-strings': '',
        'api-url': baseURL,
    };
    settings.extension_settings.connectionManager = {
        profiles: [
            { ...baseProfile, id: 'aux-alpha-id', name: PROFILE_ALPHA },
            { ...baseProfile, id: 'aux-beta-id', name: PROFILE_BETA },
        ],
        selectedProfile: null,
        auxiliaryProfile: '',
        auxiliaryPreset: '',
    };
    if (settings.extension_settings.workbench && typeof settings.extension_settings.workbench === 'object') {
        settings.extension_settings.workbench.ai = {};
    }
    writeFileSync(path, JSON.stringify(settings, null, 4));
}

function readCharacterPrimaryFromDisk(dataRoot, avatar) {
    const cardPath = resolve(dataRoot, 'default-user', 'characters', avatar);
    return JSON.parse(readPngCard(readFileSync(cardPath))).data.extensions?.world || '';
}

async function openCharacterLorebookDialog(page) {
    const drawer = page.locator('#rightNavDrawerIcon');
    if (await drawer.evaluate(el => el.classList.contains('closedIcon'))) {
        await drawer.click();
    }
    await expect(page.locator('#world_button')).toBeVisible({ timeout: 10_000 });
    await page.locator('#world_button').click({ modifiers: ['Shift'] });
    const dialog = page.locator('dialog[open]:not([opening])', { has: page.locator('#luker_character_lorebook_dialog') }).last();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    return dialog;
}

async function openAuxiliaryTab(page) {
    const apiPanel = page.locator('#rm_api_block');
    if (!(await apiPanel.evaluate(el => el.classList.contains('openDrawer')))) {
        await page.locator('#API-status-top').click();
        await expect(apiPanel).toHaveClass(/openDrawer/, { timeout: 10_000 });
    }
    const tab = apiPanel.locator('.connection_profile_mode_tab[data-mode="auxiliary"]');
    await expect(tab).toBeVisible({ timeout: 10_000 });
    await tab.click();
    await expect(tab).toHaveClass(/active/);
    await expect(apiPanel.locator('.connection_profile_tab_panel[data-mode="auxiliary"]')).toBeVisible();
    return apiPanel;
}

async function expectNoHorizontalOverflow(locator, label) {
    const metrics = await locator.evaluate(el => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
    }));
    expect(
        metrics.scrollWidth,
        `${label} overflowed horizontally (${metrics.scrollWidth} > ${metrics.clientWidth})`,
    ).toBeLessThanOrEqual(metrics.clientWidth + 2);
}

test.describe('unified lorebook dialogs and auxiliary AI routing', () => {
    let server;
    let mock;

    test.beforeEach(async ({ resources }) => {
        mock = await startMockLLM();
        server = await startServer({
            scope: resources,
            batchKey: 'workbench-aux',
            scenarioId: 'select-lorebook-aux-ai',
            extraConfig: { storage: { mode: 'fs' }, enableUserAccounts: false, disableUpdateCheck: true },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        writeWorldBook({ dataRoot: server.dataRoot, name: BOOK_A, entries: [{ key: ['harbor'], content: 'Harbor atlas entry.' }] });
        writeWorldBook({ dataRoot: server.dataRoot, name: BOOK_B, entries: [{ key: ['beacon'], content: 'Lighthouse log entry.' }] });
        seedProfilesAndPreset(server.dataRoot, mock.baseURL, { disableWorkbench: false });
    });

    test.afterEach(async () => {
        await mock?.stop();
    });

    test('character, chat, and persona lorebook dialogs bind, create, promote, navigate, and unbind cleanly', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        const avatar = await page.evaluate(() => window.Luker.getContext().characters[window.Luker.getContext().characterId].avatar);
        const charFileKey = avatar.replace(/\.png$/i, '');

        // --- Character lorebook dialog ---
        let dialog = await openCharacterLorebookDialog(page);

        // Bind primary via searchable luker-select.
        const bindPrimarySaved = page.waitForResponse(r => r.url().endsWith('/api/characters/merge-attributes') && r.request().postDataJSON()?.data?.extensions?.world === BOOK_A);
        await selectLukerOption(page, dialog.locator('.character_world_info_selector'), { label: BOOK_A });
        expect((await bindPrimarySaved).ok()).toBe(true);
        await expect.poll(() => readCharacterPrimaryFromDisk(server.dataRoot, avatar)).toBe(BOOK_A);

        // Create new lorebook inline and confirm it binds as primary.
        await dialog.locator('[data-action="toggle-new-primary"]').click();
        const newInput = dialog.locator('.luker-lorebook-new-input');
        await expect(newInput).toBeVisible();
        await newInput.fill(BOOK_CREATED);
        const createBookSaved = page.waitForResponse(r => r.url().endsWith('/api/worldinfo/edit') && r.request().postDataJSON()?.name === BOOK_CREATED);
        const bindCreatedSaved = page.waitForResponse(r => r.url().endsWith('/api/characters/merge-attributes') && r.request().postDataJSON()?.data?.extensions?.world === BOOK_CREATED);
        await dialog.locator('[data-action="confirm-new-primary"]').click();
        expect((await createBookSaved).ok()).toBe(true);
        expect((await bindCreatedSaved).ok()).toBe(true);
        expect(existsSync(resolve(server.dataRoot, 'default-user', 'worlds', `${BOOK_CREATED}.json`))).toBe(true);
        await expect.poll(() => readCharacterPrimaryFromDisk(server.dataRoot, avatar)).toBe(BOOK_CREATED);

        // Bind additional lorebook via searchable luker-select.
        const addExtraSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && JSON.stringify(r.request().postDataJSON()).includes(BOOK_B));
        await selectLukerOption(page, dialog.locator('.character_extra_world_info_selector'), { label: BOOK_B });
        expect((await addExtraSaved).ok()).toBe(true);
        const rowB = dialog.locator(`.luker-lorebook-extra-row[data-world-name="${BOOK_B}"]`);
        await expect(rowB).toBeVisible();

        // Promote additional lorebook to primary: previous primary demotes atomically into additional list.
        const promotePrimarySaved = page.waitForResponse(r => r.url().endsWith('/api/characters/merge-attributes') && r.request().postDataJSON()?.data?.extensions?.world === BOOK_B);
        const promoteExtrasSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && JSON.stringify(r.request().postDataJSON()).includes(BOOK_CREATED));
        await rowB.locator('[data-action="promote-extra"]').click();
        expect((await promotePrimarySaved).ok()).toBe(true);
        expect((await promoteExtrasSaved).ok()).toBe(true);
        await expect(dialog.locator(`.luker-lorebook-extra-row[data-world-name="${BOOK_CREATED}"]`)).toBeVisible();
        await expect(dialog.locator(`.luker-lorebook-extra-row[data-world-name="${BOOK_B}"]`)).toHaveCount(0);
        await expect.poll(() => readCharacterPrimaryFromDisk(server.dataRoot, avatar)).toBe(BOOK_B);
        await expect.poll(() => {
            const charLore = readSettings(server.dataRoot).world_info_settings?.world_info?.charLore || [];
            return charLore.find(entry => entry.name === charFileKey)?.extraBooks || [];
        }).toEqual([BOOK_CREATED]);

        // Open editor closes dialog and navigates World Info editor to that book.
        await dialog.locator('[data-action="open-primary-editor"]').click();
        await expect(dialog).toHaveCount(0, { timeout: 10_000 });
        await expect(page.locator('#world_editor_select')).toBeAttached({ timeout: 10_000 });
        await expect.poll(() => page.locator('#world_editor_select option:checked').textContent()).toBe(BOOK_B);

        // Reopen character lorebook dialog and remove additional + unbind primary.
        await closeAnyOpenTopSettingsDrawer(page);
        dialog = await openCharacterLorebookDialog(page);
        const removeExtraSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && r.ok());
        await dialog.locator(`.luker-lorebook-extra-row[data-world-name="${BOOK_CREATED}"] [data-action="remove-extra"]`).click();
        expect((await removeExtraSaved).ok()).toBe(true);
        await expect(dialog.locator('.luker-lorebook-extra-row')).toHaveCount(0);

        const unbindPrimarySaved = page.waitForResponse(r => r.url().endsWith('/api/characters/merge-attributes') && r.request().postDataJSON()?.data?.extensions?.world === '');
        await dialog.locator('[data-action="unbind-primary"]').click();
        expect((await unbindPrimarySaved).ok()).toBe(true);
        await expect.poll(() => readCharacterPrimaryFromDisk(server.dataRoot, avatar)).toBe('');
        await dialog.locator('.popup-button-close').click();
        await expect(dialog).toHaveCount(0);

        // --- Chat lorebook dialog ---
        await page.locator('.form_create_bottom_buttons_block .chat_lorebook_button').first().click();
        const chatDialog = page.locator('dialog[open]:not([opening])', { has: page.locator('#luker_chat_lorebook_dialog') }).last();
        await expect(chatDialog).toBeVisible({ timeout: 10_000 });
        await selectLukerOption(page, chatDialog.locator('.chat_world_info_selector'), { label: BOOK_A });
        const chatRow = chatDialog.locator(`.luker-chat-lorebook-row[data-world-name="${BOOK_A}"]`);
        await expect(chatRow).toBeVisible();
        await expect.poll(() => page.evaluate(() => window.Luker.getContext().chatMetadata?.world_info)).toContain(BOOK_A);
        await chatRow.locator('[data-action="remove-chat-lorebook"]').click();
        await expect(chatDialog.locator('.luker-chat-lorebook-row')).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => {
            const wi = window.Luker.getContext().chatMetadata?.world_info;
            return Array.isArray(wi) ? wi : (wi ? [wi] : []);
        })).toEqual([]);
        await chatDialog.locator('.popup-button-close').click();
        await expect(chatDialog).toHaveCount(0);

        // --- Persona lorebook dialog ---
        await closeAnyOpenTopSettingsDrawer(page);
        await page.locator('#persona-management-button .drawer-toggle').click();
        await expect(page.locator('#persona_lore_button')).toBeVisible({ timeout: 10_000 });
        await page.locator('#persona_lore_button').click({ modifiers: ['Shift'] });
        const personaDialog = page.locator('dialog[open]:not([opening])', { has: page.locator('#luker_persona_lorebook_dialog') }).last();
        await expect(personaDialog).toBeVisible({ timeout: 10_000 });
        const bindPersonaSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && r.ok());
        await selectLukerOption(page, personaDialog.locator('.persona_world_info_selector'), { label: BOOK_A });
        expect((await bindPersonaSaved).ok()).toBe(true);
        await expect.poll(() => readSettings(server.dataRoot).power_user?.persona_description_lorebook).toBe(BOOK_A);
        const unbindPersonaSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && r.ok());
        await personaDialog.locator('[data-action="unbind-persona-lorebook"]').click();
        expect((await unbindPersonaSaved).ok()).toBe(true);
        await expect.poll(() => readSettings(server.dataRoot).power_user?.persona_description_lorebook || '').toBe('');
        await personaDialog.locator('.popup-button-close').click();
        await expect(personaDialog).toHaveCount(0);
    });

    test('connection manager auxiliary tab syncs bidirectionally with workbench API and feeds three-tier settings', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        // Native Auxiliary tab -> Workbench API sync.
        const apiPanel = await openAuxiliaryTab(page);
        const auxProfileSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && r.ok());
        await selectLukerOption(page, apiPanel.locator('#connection_auxiliary_profile'), { value: PROFILE_ALPHA });
        expect((await auxProfileSaved).ok()).toBe(true);

        const auxPresetSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && r.ok());
        await selectGroupedPresetOption(page, apiPanel.locator('#connection_auxiliary_preset'), { value: AUX_PRESET_NAME });
        expect((await auxPresetSaved).ok()).toBe(true);

        await expect.poll(() => {
            const cm = readSettings(server.dataRoot).extension_settings?.connectionManager;
            return { profile: cm?.auxiliaryProfile, preset: cm?.auxiliaryPreset };
        }).toEqual({ profile: PROFILE_ALPHA, preset: AUX_PRESET_NAME });

        // Open Workbench API page and confirm values match immediately.
        const apiWin = await switchWorkbenchTab(page, 'api');
        const wbAuxProfile = apiWin.locator('[data-assign-field="auxiliary"] select');
        const wbAuxPreset = apiWin.locator('[data-assign-field="aux-preset"] select');
        await expect(wbAuxProfile).toHaveValue(PROFILE_ALPHA, { timeout: 10_000 });
        await expect(wbAuxPreset).toHaveValue(AUX_PRESET_NAME, { timeout: 10_000 });

        // Edit in Workbench API page -> confirm native Auxiliary tab updates live.
        await selectLukerOption(page, wbAuxProfile, { value: PROFILE_BETA });
        await selectGroupedPresetOption(page, wbAuxPreset, { value: BUILTIN_AGENT_DIRECTOR });
        await expect.poll(() => {
            const cm = readSettings(server.dataRoot).extension_settings?.connectionManager;
            return { profile: cm?.auxiliaryProfile, preset: cm?.auxiliaryPreset };
        }).toEqual({ profile: PROFILE_BETA, preset: BUILTIN_AGENT_DIRECTOR });

        await closeWorkbench(page);
        await expect(apiPanel.locator('#connection_auxiliary_profile')).toHaveValue(PROFILE_BETA);
        await expect(apiPanel.locator('#connection_auxiliary_preset')).toHaveValue(BUILTIN_AGENT_DIRECTOR);

        // Verify Workbench Settings 3-tier chain shows Follow shared settings and global auxiliary source.
        const settingsWin = await switchWorkbenchTab(page, 'settings');
        await expect(settingsWin.locator('.wb-aux-card')).toContainText(PROFILE_BETA, { timeout: 10_000 });
        await settingsWin.locator('.wb-ai-targets-summary').click();
        const targetRows = settingsWin.locator('.wb-ai-targets tbody tr');
        await expect(targetRows).not.toHaveCount(0);
        const firstRowSelect = targetRows.first().locator('.luker-select-trigger').first();
        await expect(firstRowSelect).toContainText(/Follow shared settings|跟随共用设置|跟隨共用設定/);
    });

    test('renders auxiliary tabs, user settings selects, and character lorebook dialog without clipping on mobile viewport', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await awaitMainUI(page, server.baseURL);

        // 1. 4-tab Connection Manager bar and Auxiliary tab selects.
        const apiPanel = await openAuxiliaryTab(page);
        const tabsBar = apiPanel.locator('.connection_profile_mode_tabs');
        await expect(tabsBar.locator('.connection_profile_mode_tab')).toHaveCount(4);
        await expectNoHorizontalOverflow(tabsBar, 'connection_profile_mode_tabs');
        await expectNoHorizontalOverflow(apiPanel.locator('.connection_profile_tab_panel[data-mode="auxiliary"]'), 'auxiliary tab panel');
        await expect(lukerSelectTrigger(apiPanel.locator('#connection_auxiliary_profile'))).toBeVisible();
        await expect(getGroupedPresetTrigger(apiPanel.locator('#connection_auxiliary_preset'))).toBeVisible();
        await selectLukerOption(page, apiPanel.locator('#connection_auxiliary_profile'), { value: PROFILE_ALPHA });
        await expect(apiPanel.locator('#connection_auxiliary_profile')).toHaveValue(PROFILE_ALPHA);

        // 2. #user-settings-block selects.
        await closeAnyOpenTopSettingsDrawer(page);
        await page.locator('#user-settings-button .drawer-toggle').click();
        const userSettingsBlock = page.locator('#user-settings-block');
        await expect(userSettingsBlock).toBeVisible({ timeout: 10_000 });
        await expectNoHorizontalOverflow(userSettingsBlock, '#user-settings-block');
        const userTriggers = userSettingsBlock.locator('.luker-select-trigger:visible');
        const triggerCount = await userTriggers.count();
        expect(triggerCount).toBeGreaterThan(0);
        for (let i = 0; i < triggerCount; i += 1) {
            const box = await userTriggers.nth(i).boundingBox();
            expect(box, `user-settings trigger #${i} should have layout box`).toBeTruthy();
            expect(box.x + box.width, `user-settings trigger #${i} right edge clipped`).toBeLessThanOrEqual(392);
        }

        // 3. Character lorebook dialog.
        await closeAnyOpenTopSettingsDrawer(page);
        await selectCharacterByName(page, 'Seraphina');
        const dialog = await openCharacterLorebookDialog(page);
        // Outer <dialog class="popup"> uses overflow: visible with .popup-button-close offset at right: -6px,
        // so check horizontal overflow on the dialog content containers instead of the floating close button.
        await expectNoHorizontalOverflow(dialog.locator('.popup-body'), 'character lorebook popup body');
        await expectNoHorizontalOverflow(dialog.locator('.popup-content'), 'character lorebook popup content');
        await expectNoHorizontalOverflow(dialog.locator('#luker_character_lorebook_dialog'), 'character lorebook dialog');
        const closeBox = await dialog.locator('.popup-button-close').boundingBox();
        expect(closeBox, 'character lorebook close button should have layout box').toBeTruthy();
        expect(closeBox.x + closeBox.width, 'character lorebook close button right edge clipped').toBeLessThanOrEqual(390);
        await expect(lukerSelectTrigger(dialog.locator('.character_world_info_selector'))).toBeVisible();
        await selectLukerOption(page, dialog.locator('.character_world_info_selector'), { label: BOOK_A });
        await expect(dialog.locator('.character_world_info_selector')).toHaveValue(BOOK_A);
        await dialog.locator('.popup-button-close').click();
        await expect(dialog).toHaveCount(0);
    });
});

test.describe('auxiliary tab with workbench disabled', () => {
    let server;
    let mock;

    test.beforeEach(async ({ resources }) => {
        mock = await startMockLLM();
        server = await startServer({
            scope: resources,
            batchKey: 'workbench-aux-disabled',
            scenarioId: 'select-lorebook-aux-disabled',
            extraConfig: { storage: { mode: 'fs' }, enableUserAccounts: false, disableUpdateCheck: true },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        seedProfilesAndPreset(server.dataRoot, mock.baseURL, { disableWorkbench: true });
    });

    test.afterEach(async () => {
        await mock?.stop();
    });

    test('persists auxiliary profile and preset with workbench disabled', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        expect(await page.evaluate(() => Boolean(window.Luker.getContext().getExtensionApi?.('workbench')))).toBe(false);

        const apiPanel = await openAuxiliaryTab(page);
        const profileSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && r.ok());
        await selectLukerOption(page, apiPanel.locator('#connection_auxiliary_profile'), { value: PROFILE_ALPHA });
        expect((await profileSaved).ok()).toBe(true);

        const presetSaved = page.waitForResponse(r => /\/api\/settings\/(save|patch)$/.test(new URL(r.url()).pathname) && r.ok());
        await selectGroupedPresetOption(page, apiPanel.locator('#connection_auxiliary_preset'), { value: AUX_PRESET_NAME });
        expect((await presetSaved).ok()).toBe(true);

        await expect.poll(() => {
            const cm = readSettings(server.dataRoot).extension_settings?.connectionManager;
            return { profile: cm?.auxiliaryProfile, preset: cm?.auxiliaryPreset };
        }).toEqual({ profile: PROFILE_ALPHA, preset: AUX_PRESET_NAME });

        await reloadAndAwait(page, server.baseURL);
        const reopened = await openAuxiliaryTab(page);
        await expect(reopened.locator('#connection_auxiliary_profile')).toHaveValue(PROFILE_ALPHA);
        await expect(reopened.locator('#connection_auxiliary_preset')).toHaveValue(AUX_PRESET_NAME);
    });
});
