// #52 — Saving Additional Parameters to the active connection profile
// via #update_connection_profile persists custom-include-body across
// profile switches (A -> B -> A).

import { test, expect } from '../../harness/playwright.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, closeAnyOpenTopSettingsDrawer } from '../_lib/page.js';

let server, mockA, mockB;

const CUSTOM_INCLUDE_BODY_A = '{"reasoning": {"effort": "high"}}';

function seedTwoProfiles({ dataRoot, urlA, urlB }) {
    const settingsPath = resolve(dataRoot, 'default-user', 'settings.json');
    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    s.extension_settings = s.extension_settings || {};
    const baseProfile = {
        id: 'pid-A',
        name: 'mock-A',
        api: 'custom',
        mode: 'cc',
        preset: '',
        model: 'mock-gpt-4o',
        proxy: 'None',
        instruct: '',
        context: '',
        sysprompt: '',
        'sysprompt-state': false,
        'instruct-state': false,
        tokenizer: '',
        'stop-strings': '',
        'start-reply-with': '',
        'custom-models': '',
        // Both profiles seeded with empty additional-params fields so the
        // repro exactly matches the user's starting condition (no leftover
        // values on either profile).
        'custom-include-body': '',
        'custom-exclude-body': '',
        'custom-include-headers': '',
        'api-url': urlA,
    };
    const profileA = { ...baseProfile };
    const profileB = { ...baseProfile, id: 'pid-B', name: 'mock-B', 'api-url': urlB };
    s.extension_settings.connectionManager = {
        profiles: [profileA, profileB],
        selectedProfile: 'pid-A',
    };
    writeFileSync(settingsPath, JSON.stringify(s, null, 4));
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mockA = await startMockLLM({});
    mockB = await startMockLLM({});
    server = await startServer({ scope, batchKey: 'server', scenarioId: 'additional-params-save-bug' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mockA.baseURL });
    seedTwoProfiles({ dataRoot: server.dataRoot, urlA: mockA.baseURL, urlB: mockB.baseURL });
});

test.afterAll(async () => {

    await mockA?.stop();
    await mockB?.stop();
});

/**
 * Open the top-nav "API Connections" panel (#rm_api_block, opened via
 * the #API-status-top plug icon). The Additional Parameters button and
 * the pencil-icon edit button both live here — they are not in the
 * Extensions drawer.
 */
async function openApiPanel(page) {
    const drawer = page.locator('#rm_api_block');
    // If it's already open (has openDrawer class), no-op.
    if (await drawer.evaluate(el => el.classList.contains('openDrawer')).catch(() => false)) {
        return;
    }
    await closeAnyOpenTopSettingsDrawer(page).catch(() => {});
    const icon = page.locator('#API-status-top');
    await icon.waitFor({ state: 'visible', timeout: 10_000 });
    await icon.click();
    await page.waitForFunction(() => {
        const el = document.querySelector('#rm_api_block');
        return !!el && el.classList.contains('openDrawer');
    }, null, { timeout: 10_000 });
}

/**
 * Select a connection profile via the real #connection_profiles dropdown.
 * See tests/e2e/server/43-profile-isolation.e2e.js for why we drive
 * the change via jQuery instead of Playwright's selectOption (select2
 * wraps the underlying <select> and hides it).
 */
async function selectProfileFromDropdown(page, profileName) {
    // The #connection_profiles dropdown is inside the connection-manager
    // block that lives at the top of #rm_api_block. Open that panel.
    await openApiPanel(page);
    const sel = page.locator('#connection_profiles');
    await sel.waitFor({ state: 'attached', timeout: 10_000 });
    await page.waitForFunction((name) => {
        const s = document.querySelector('#connection_profiles');
        if (!s) return false;
        return Array.from(s.options).some(o => o.textContent === name);
    }, profileName, { timeout: 10_000 });
    await page.evaluate(async (name) => {
        const s = document.querySelector('#connection_profiles');
        const opt = Array.from(s.options).find(o => o.textContent === name);
        if (!opt) throw new Error(`profile option "${name}" not found`);
        const $ = window.jQuery;
        $(s).val(opt.value);
        $(s).trigger('change');
    }, profileName);
    // Wait for the manager to register the selection.
    await page.waitForFunction((name) => {
        const ctx = window.Luker?.getContext?.();
        const cm = ctx?.extensionSettings?.connectionManager;
        if (!cm) return false;
        const sel = cm.profiles?.find(p => p.id === cm.selectedProfile);
        return sel?.name === name;
    }, profileName, { timeout: 10_000 });
    // Let applyConnectionProfile's slash-command chain complete and the
    // debounced settings save flush.
    await page.waitForTimeout(2500);
}

/**
 * Open the Additional Parameters dialog via the real #customize_additional_parameters
 * button, fill #custom_include_body via a real input event (so the
 * onCustomizeParametersClick input handler at openai.js:8735 fires and
 * writes into oai_settings + saveSettingsDebounced), then dismiss the
 * dialog via its OK button. Waits for the dialog to close so subsequent
 * clicks don't race with popup animations.
 */
async function setIncludeBodyViaDialog(page, value) {
    await openApiPanel(page);
    const openBtn = page.locator('#customize_additional_parameters');
    await openBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await openBtn.click();

    const includeBody = page.locator('#custom_include_body').last();
    await includeBody.waitFor({ state: 'visible', timeout: 10_000 });
    // Clear then type — either way must fire the 'input' event that
    // openai.js:8735 listens on.
    await includeBody.fill('');
    if (value.length > 0) {
        await includeBody.fill(value);
    } else {
        // Trigger a fresh input event even for the clear case so
        // saveSettingsDebounced runs.
        await includeBody.dispatchEvent('input');
    }
    // Close the dialog by clicking the OK button of the topmost popup.
    const okBtn = page.locator('dialog.popup[open] .popup-button-ok').last();
    await okBtn.click();
    await page.waitForFunction(() => {
        return !document.querySelector('dialog.popup[open]');
    }, null, { timeout: 5000 });
    // Let the debounce flush.
    await page.waitForTimeout(1500);
}

/**
 * Click the save/update button (#update_connection_profile) to snapshot
 * live oai_settings into the currently selected profile.
 */
async function clickUpdateConnectionProfile(page) {
    await openApiPanel(page);
    const updateBtn = page.locator('#update_connection_profile');
    await updateBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await updateBtn.click();
    await page.waitForTimeout(1500);
}

function readLiveIncludeBody(page) {
    return page.evaluate(() => {
        const ctx = window.Luker?.getContext?.();
        // Both names exist on ctx depending on init timing; prefer the
        // documented chatCompletionSettings, fall back to the raw
        // oaiSettings / oai_settings surfaces.
        const s = ctx?.chatCompletionSettings || ctx?.oaiSettings || ctx?.oai_settings;
        return String(s?.custom_include_body ?? '');
    });
}

function readProfileIncludeBody(page, profileName) {
    return page.evaluate((name) => {
        const ctx = window.Luker?.getContext?.();
        const p = ctx?.extensionSettings?.connectionManager?.profiles?.find(x => x.name === name);
        return p ? String(p['custom-include-body'] ?? '') : null;
    }, profileName);
}

test.describe('#52 — Updating connection profile persists Additional Parameters across switches', () => {
    test('setting custom-include-body on A and saving via #update_connection_profile survives A→B→A switch', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);

        // Confirm A is active (seed already set selectedProfile = pid-A).
        await selectProfileFromDropdown(page, 'mock-A');

        // Step 1 — set X into Additional Params dialog on A.
        await setIncludeBodyViaDialog(page, CUSTOM_INCLUDE_BODY_A);

        // Sanity: live oai_settings now holds X.
        expect(await readLiveIncludeBody(page)).toBe(CUSTOM_INCLUDE_BODY_A);
        expect(await readProfileIncludeBody(page, 'mock-A')).toBe('');

        // Step 2 — save current settings into profile A.
        await clickUpdateConnectionProfile(page);

        const profileAAfterSave = await readProfileIncludeBody(page, 'mock-A');
        expect(profileAAfterSave).toBe(CUSTOM_INCLUDE_BODY_A);

        // Step 3 — switch to B via dropdown.
        await selectProfileFromDropdown(page, 'mock-B');

        // Step 4 — clear Additional Parameters on B and save.
        await setIncludeBodyViaDialog(page, '');
        await clickUpdateConnectionProfile(page);

        // Step 5 — switch back to A.
        await selectProfileFromDropdown(page, 'mock-A');

        const liveAfterReturn = await readLiveIncludeBody(page);
        const profileAAfterReturn = await readProfileIncludeBody(page, 'mock-A');

        expect(profileAAfterReturn, 'profile A should have kept the saved custom-include-body across the A→B→A switch').toBe(CUSTOM_INCLUDE_BODY_A);
        expect(liveAfterReturn, 'oai_settings.custom_include_body should be restored on switching back to A').toBe(CUSTOM_INCLUDE_BODY_A);
    });
});
