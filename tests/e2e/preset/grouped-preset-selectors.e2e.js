// SPDX-License-Identifier: AGPL-3.0-or-later
// Real-browser E2E coverage for multi-level collapsible preset groups across:
//   - Primary OpenAI Select2 (group creation, subgroup nesting, search in collapsed groups, deleting last group)
//   - Classic drawers (Impersonate)
//   - Classic modal <dialog> popups (Impersonate quick popup — top-layer & Escape isolation)
//   - Workbench Settings & Preset target reference
//   - Orchestrator Lens Settings & Memory Graph Lens Settings
//   - Mobile viewport (390x844) panel containment

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded, writePreset } from '../_lib/fixtures.js';
import { awaitMainUI, openOptionsAndClick, openUserSettingsDrawer, closeAnyOpenTopSettingsDrawer, selectUserSettingsCategory } from '../_lib/page.js';
import {
    selectWorkbenchTab,
    openMemoryWorkspace,
    openOrchWorkspace,
    closeWorkbench,
    selectIterateTarget,
    workbenchWindow,
} from '../_lib/ui-workbench.js';
import { getGroupedPresetTrigger } from '../_lib/ui-grouped-preset-select.js';
import { normalizeIterStudioSettings, ensureOaiDrawerOpen } from './_helpers.js';

const PRESETS = ['HarborLoose', 'ChronicleMid', 'MoonlitDeep'];
const RESULTS_ID = '#select2-settings_preset_openai-results';

let server;
let mock;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: ['The harbor bell chimes softly.'] });
    server = await startServer({
        scope,
        batchKey: 'grouped-preset-selectors',
        scenarioId: 'preset',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    normalizeIterStudioSettings(server.dataRoot);
    for (const name of PRESETS) {
        writePreset({ dataRoot: server.dataRoot, name });
    }
});

test.afterAll(async () => {
    await mock?.stop();
});

function presetDropdown(page) {
    return page.locator('.select2-dropdown').filter({ has: page.locator(RESULTS_ID) });
}

async function openPrimaryOaiSelect2(page) {
    await ensureOaiDrawerOpen(page);
    await page.waitForFunction((names) => {
        const select = document.querySelector('#settings_preset_openai');
        if (!select) return false;
        const texts = Array.from(select.options).map((o) => o.textContent.trim());
        return names.every((n) => texts.includes(n));
    }, PRESETS, { timeout: 20_000 });
    const container = page.locator('#settings_preset_openai + .select2-container');
    if (!(await container.evaluate((el) => el.classList.contains('select2-container--open')))) {
        await container.locator('.select2-selection').click();
    }
    await presetDropdown(page).locator('.select2-results__option').first().waitFor({ state: 'visible', timeout: 5_000 });
}

async function closePrimaryOaiSelect2(page) {
    const container = page.locator('#settings_preset_openai + .select2-container');
    if (await container.evaluate((el) => el.classList.contains('select2-container--open')).catch(() => false)) {
        await page.keyboard.press('Escape');
    }
}

async function createGroupViaPrompt(page, clickAction, promptValue) {
    const dialogPromise = page.waitForEvent('dialog');
    const clickPromise = clickAction();
    const dlg = await dialogPromise;
    await dlg.accept(promptValue);
    await clickPromise;
}

async function clickSelect2HeaderButtonWithDialog(page, headerLocator, buttonSelector, promptValue) {
    await headerLocator.hover();
    const btn = headerLocator.locator(buttonSelector).first();
    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    const dialogPromise = page.waitForEvent('dialog');
    const clickPromise = page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const dlg = await dialogPromise;
    if (promptValue !== undefined) {
        await dlg.accept(promptValue);
    } else {
        await dlg.accept();
    }
    await clickPromise;
}

async function clickSelect2Header(page, headerLocator) {
    const box = await headerLocator.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box.x + 20, box.y + box.height / 2);
}

test('nested preset groups work across primary Select2, classic drawers/dialogs, Workbench, Lens, mobile viewport, and cleanup', async ({ page }) => {
    test.setTimeout(90_000);
    await awaitMainUI(page, server.baseURL);

    // 1. Create nested groups (Chronicles -> Moonlit) and move presets through primary Select2 UI.
    await openPrimaryOaiSelect2(page);
    const dd = presetDropdown(page);

    await createGroupViaPrompt(page, () => dd.locator('.luker-preset-group-toolbar__new').click(), 'Chronicles');
    await expect(dd.locator('.luker-preset-group-header', { hasText: 'Chronicles' })).toBeVisible({ timeout: 5_000 });

    const chroniclesHeader = dd.locator('.luker-preset-group-header', { hasText: 'Chronicles' }).first();
    await clickSelect2HeaderButtonWithDialog(page, chroniclesHeader, '.luker-preset-group-subgroup', 'Moonlit');
    await expect(dd.locator('.luker-preset-group-header', { hasText: 'Chronicles' })).toBeVisible({ timeout: 5_000 });

    // Move ChronicleMid into Chronicles.
    await dd.locator('.select2-results__option', { hasText: 'ChronicleMid' }).first()
        .locator('.luker-action-select2-option__group').click();
    const ctxMenu1 = page.locator('.luker-preset-ctx-menu').last();
    await expect(ctxMenu1).toBeVisible({ timeout: 5_000 });
    await ctxMenu1.locator('.luker-preset-ctx-menu__item', { hasText: /Chronicles$/ }).click();

    // Move MoonlitDeep into Moonlit.
    await dd.locator('.select2-results__option', { hasText: 'MoonlitDeep' }).first()
        .locator('.luker-action-select2-option__group').click();
    const ctxMenu2 = page.locator('.luker-preset-ctx-menu').last();
    await expect(ctxMenu2).toBeVisible({ timeout: 5_000 });
    await ctxMenu2.locator('.luker-preset-ctx-menu__item', { hasText: /Moonlit$/ }).click();

    // Primary Select2 search finds collapsed MoonlitDeep, omits group headers, and restores collapse on clear.
    const primarySearch = dd.locator('.select2-search__field');
    await primarySearch.fill('MoonlitDeep');
    await expect(dd.locator('.luker-preset-group-header')).toHaveCount(0);
    await expect(dd.locator('.select2-results__option:visible', { hasText: 'MoonlitDeep' })).toHaveCount(1);
    await primarySearch.fill('');
    await expect(dd.locator('.luker-preset-group-header', { hasText: 'Chronicles' })).toBeVisible();

    await closePrimaryOaiSelect2(page);
    await closeAnyOpenTopSettingsDrawer(page);

    // 2. Classic drawer: User Settings -> Impersonate (#impersonate_llm_preset).
    await openUserSettingsDrawer(page);
    await selectUserSettingsCategory(page, 'chat');
    const impBlock = page.locator('#impersonate_settings_block');
    await expect(impBlock).toBeVisible({ timeout: 5_000 });
    await impBlock.locator('.inline-drawer-toggle').click();

    const impTrigger = getGroupedPresetTrigger(page.locator('#impersonate_llm_preset'));
    await expect(impTrigger).toBeVisible({ timeout: 5_000 });
    await impTrigger.click();

    const impPanel = page.locator('.luker-gpselect-panel').last();
    await expect(impPanel).toBeVisible({ timeout: 5_000 });

    // Group headers must NOT leak as selectable options.
    await expect(impPanel.locator('.luker-gpselect-option[data-value="Chronicles"]')).toHaveCount(0);
    await expect(impPanel.locator('.luker-gpselect-option[data-value="Moonlit"]')).toHaveCount(0);

    // Starts collapsed: Chronicles visible (aria-expanded=false), Moonlit & MoonlitDeep hidden.
    const impChronicles = impPanel.locator('.luker-gpselect-group', { hasText: 'Chronicles' }).first();
    await expect(impChronicles).toHaveAttribute('aria-expanded', 'false');
    await expect(impPanel.locator('.luker-gpselect-option[data-value="MoonlitDeep"]')).toHaveCount(0);

    // Search reveals collapsed nested MoonlitDeep; clear restores collapse.
    const impSearch = impPanel.locator('.luker-gpselect-search__input');
    await impSearch.fill('MoonlitDeep');
    await expect(impPanel.locator('.luker-gpselect-option[data-value="MoonlitDeep"]')).toBeVisible();
    await impPanel.locator('.luker-gpselect-search__clear').click();
    await expect(impChronicles).toHaveAttribute('aria-expanded', 'false');

    // Expand Chronicles -> Moonlit -> select MoonlitDeep.
    await impChronicles.click();
    const impMoonlit = impPanel.locator('.luker-gpselect-group', { hasText: 'Moonlit' }).first();
    await expect(impMoonlit).toBeVisible();
    await impMoonlit.click();
    await impPanel.locator('.luker-gpselect-option[data-value="MoonlitDeep"]').click();
    await expect(page.locator('.luker-gpselect-panel')).toHaveCount(0);
    await expect(page.locator('#impersonate_llm_preset')).toHaveValue('MoonlitDeep');
    await expect(impTrigger).toContainText('MoonlitDeep');

    // Reopen -> ancestor chain auto-expands so active MoonlitDeep is immediately visible & selected.
    await impTrigger.click();
    const impReopenPanel = page.locator('.luker-gpselect-panel').last();
    await expect(impReopenPanel.locator('.luker-gpselect-option[data-value="MoonlitDeep"]')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Escape');
    await expect(page.locator('.luker-gpselect-panel')).toHaveCount(0);
    await closeAnyOpenTopSettingsDrawer(page);

    // 3. Classic modal <dialog>: Impersonate quick settings popup (#impersonate_popup_llm_preset).
    await openOptionsAndClick(page, 'option_impersonate_settings');
    const modal = page.locator('dialog.popup[open]').last();
    await expect(modal).toBeVisible({ timeout: 5_000 });
    const modalTrigger = getGroupedPresetTrigger(modal.locator('#impersonate_popup_llm_preset'));
    await expect(modalTrigger).toContainText('MoonlitDeep');
    await modalTrigger.click();

    // Panel mounts inside <dialog[open]> and search input is interactive (not inert-blocked).
    const modalPanel = modal.locator('.luker-gpselect-panel').last();
    await expect(modalPanel).toBeVisible({ timeout: 5_000 });
    const modalSearch = modalPanel.locator('.luker-gpselect-search__input');
    await modalSearch.fill('HarborLoose');
    await expect(modalPanel.locator('.luker-gpselect-option[data-value="HarborLoose"]')).toBeVisible();

    // Escape closes ONLY the dropdown panel, NOT the enclosing <dialog>.
    await page.keyboard.press('Escape');
    await expect(modal.locator('.luker-gpselect-panel')).toHaveCount(0);
    await expect(modal).toBeVisible();
    await modal.locator('.popup-button-ok').click();
    await expect(modal).toBeHidden({ timeout: 5_000 });

    // 4. Workbench Settings (shared preset) + Iterate Preset Reference + Escape isolation.
    const wbSettings = await selectWorkbenchTab(page, 'settings');
    const sharedPresetTrigger = getGroupedPresetTrigger(wbSettings.locator('[data-field-key="sharedPreset"] select'));
    await expect(sharedPresetTrigger).toBeVisible({ timeout: 10_000 });
    await sharedPresetTrigger.click();
    const wbPanel = page.locator('.luker-gpselect-panel').last();
    await expect(wbPanel).toBeVisible({ timeout: 5_000 });
    await wbPanel.locator('.luker-gpselect-group', { hasText: 'Chronicles' }).first().click();
    await wbPanel.locator('.luker-gpselect-group', { hasText: 'Moonlit' }).first().click();
    await wbPanel.locator('.luker-gpselect-option[data-value="MoonlitDeep"]').click();
    await expect(wbSettings.locator('[data-field-key="sharedPreset"] select')).toHaveValue('MoonlitDeep');

    // Workbench AI Iterate -> Preset target reference picker.
    await selectWorkbenchTab(page, 'ai');
    await selectIterateTarget(page, 'preset');
    const win = workbenchWindow(page);
    const refTrigger = getGroupedPresetTrigger(win.locator('select[data-wb-preset-control="reference"]').first());
    await expect(refTrigger).toBeVisible({ timeout: 10_000 });
    await refTrigger.click();
    await expect(page.locator('.luker-gpselect-panel .luker-gpselect-group', { hasText: 'Chronicles' }).first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.luker-gpselect-panel')).toHaveCount(0);
    await expect(win).toBeVisible();

    // 5. Orchestrator Lens Settings -> Default generation preset.
    const olSettings = await openOrchWorkspace(page, 'settings');
    const olTrigger = getGroupedPresetTrigger(olSettings.locator('[data-field-key="llmNodePresetName"] select'));
    await expect(olTrigger).toBeVisible({ timeout: 10_000 });
    await olTrigger.click();
    const olPanel = page.locator('.luker-gpselect-panel').last();
    await expect(olPanel).toBeVisible({ timeout: 5_000 });
    await olPanel.locator('.luker-gpselect-search__input').fill('MoonlitDeep');
    await olPanel.locator('.luker-gpselect-option[data-value="MoonlitDeep"]').click();
    await expect(olSettings.locator('[data-field-key="llmNodePresetName"] select')).toHaveValue('MoonlitDeep');

    // 6. Memory Graph Lens Settings -> Extract preset.
    const mgSettings = await openMemoryWorkspace(page, 'settings');
    const mgSelect = mgSettings.locator('[data-field-key="extractPresetName"] select').first();
    const mgTrigger = getGroupedPresetTrigger(mgSelect);
    await expect(mgTrigger).toBeVisible({ timeout: 10_000 });
    await mgTrigger.click();
    await expect(page.locator('.luker-gpselect-panel .luker-gpselect-group', { hasText: 'Chronicles' }).first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.luker-gpselect-panel')).toHaveCount(0);

    // 7. Mobile viewport (390x844): panel remains fully contained within viewport.
    await page.setViewportSize({ width: 390, height: 844 });
    await selectWorkbenchTab(page, 'settings');
    const mobileTrigger = getGroupedPresetTrigger(win.locator('[data-field-key="sharedPreset"] select'));
    await expect(mobileTrigger).toBeVisible({ timeout: 10_000 });
    await mobileTrigger.click();
    const mobilePanel = page.locator('.luker-gpselect-panel').last();
    await expect(mobilePanel).toBeVisible({ timeout: 5_000 });
    const box = await mobilePanel.boundingBox();
    expect(box).not.toBeNull();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390.5);
    expect(box.y + box.height).toBeLessThanOrEqual(844.5);
    await page.keyboard.press('Escape');
    await closeWorkbench(page);
    await page.setViewportSize({ width: 1280, height: 800 });

    // 8. Delete the remaining groups in primary Select2 -> cleans stale DOM and updates secondary selectors live.
    await openPrimaryOaiSelect2(page);
    const ddClean = presetDropdown(page);
    // Expand Chronicles first so Moonlit subgroup header is visible to delete, then delete Chronicles.
    await clickSelect2Header(page, ddClean.locator('.luker-preset-group-header', { hasText: 'Chronicles' }).first());
    const moonlitHeaderClean = ddClean.locator('.luker-preset-group-header', { hasText: 'Moonlit' }).first();
    await expect(moonlitHeaderClean).toBeVisible({ timeout: 5_000 });
    await clickSelect2HeaderButtonWithDialog(page, moonlitHeaderClean, '.luker-preset-group-action[data-action="delete"]');
    await openPrimaryOaiSelect2(page);
    const chroniclesClean = presetDropdown(page).locator('.luker-preset-group-header', { hasText: 'Chronicles' }).first();
    await clickSelect2HeaderButtonWithDialog(page, chroniclesClean, '.luker-preset-group-action[data-action="delete"]');
    await closePrimaryOaiSelect2(page);

    await expect(page.locator('#settings_preset_openai option[data-preset-group-header="true"]')).toHaveCount(0);
    await expect(page.locator('#settings_preset_openai option[data-preset-group-member="true"]')).toHaveCount(0);
    await closeAnyOpenTopSettingsDrawer(page);

    // Secondary Impersonate picker immediately shows 0 groups and lists all 3 presets ungrouped.
    await openUserSettingsDrawer(page);
    await selectUserSettingsCategory(page, 'chat');
    await impTrigger.click();
    const finalPanel = page.locator('.luker-gpselect-panel').last();
    await expect(finalPanel).toBeVisible({ timeout: 5_000 });
    await expect(finalPanel.locator('.luker-gpselect-group')).toHaveCount(0);
    for (const preset of PRESETS) {
        await expect(finalPanel.locator(`.luker-gpselect-option[data-value="${preset}"]`)).toBeVisible();
    }
    await page.keyboard.press('Escape');
});
