// #52 — Saving Additional Parameters to the active connection profile
// via #update_connection_profile persists custom-include-body across
// profile switches (A -> B -> A).

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    selectLukerOption,
} from '../_lib/page.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

let server, mockA, mockB;

const CUSTOM_INCLUDE_BODY_A = '{"reasoning": {"effort": "high"}}';

function seedInitialUserFiles(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
}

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

    const dataDir = await scope.directory('additional-params-save-seed');
    seedInitialUserFiles(dataDir.path);
    markOnboarded({ dataRoot: dataDir.path });
    bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mockA.baseURL });
    seedTwoProfiles({ dataRoot: dataDir.path, urlA: mockA.baseURL, urlB: mockB.baseURL });

    server = await startServer({
        scope,
        batchKey: 'server',
        scenarioId: 'additional-params-save-bug',
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mockA?.stop();
    await mockB?.stop();
});

async function openApiPanel(page) {
    const drawer = page.locator('#rm_api_block');
    if (await drawer.evaluate(el => el.classList.contains('openDrawer'))) {
        return;
    }
    await closeAnyOpenTopSettingsDrawer(page);
    const icon = page.locator('#API-status-top');
    await icon.waitFor({ state: 'visible', timeout: 10_000 });
    await icon.click();
    await expect(drawer).toHaveClass(/\bopenDrawer\b/, { timeout: 10_000 });
}

async function selectProfileFromDropdown(page, profileName) {
    await openApiPanel(page);
    const sel = page.locator('#connection_profiles');
    await sel.waitFor({ state: 'attached', timeout: 10_000 });
    await page.waitForFunction((name) => {
        const s = document.querySelector('#connection_profiles');
        return Boolean(s && Array.from(s.options).some(o => o.textContent === name));
    }, profileName, { timeout: 10_000 });

    await selectLukerOption(page, sel, { label: profileName });

    await page.waitForFunction((name) => {
        const ctx = window.Luker?.getContext?.();
        const cm = ctx?.extensionSettings?.connectionManager;
        if (!cm) return false;
        const active = cm.profiles?.find(p => p.id === cm.selectedProfile);
        return active?.name === name;
    }, profileName, { timeout: 10_000 });
    await page.waitForTimeout(1500);
}

async function setIncludeBodyViaDialog(page, value) {
    await openApiPanel(page);
    const openBtn = page.locator('#customize_additional_parameters');
    await openBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await openBtn.click();

    const includeBody = page.locator('#custom_include_body').last();
    await includeBody.waitFor({ state: 'visible', timeout: 10_000 });
    if (value.length > 0) {
        await includeBody.fill(value);
    } else {
        // Use real keyboard input + Backspace so native input listeners fire even if previously empty.
        await includeBody.click();
        await includeBody.press('ControlOrMeta+a');
        await includeBody.type('x');
        await includeBody.press('Backspace');
    }

    const okBtn = page.locator('dialog.popup[open] .popup-button-ok').last();
    await okBtn.click();
    await expect(page.locator('dialog.popup[open]')).toHaveCount(0, { timeout: 5000 });
    await page.waitForTimeout(1000);
}

async function clickUpdateConnectionProfile(page) {
    await openApiPanel(page);
    const updateBtn = page.locator('#update_connection_profile');
    await updateBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await updateBtn.click();
    await page.waitForTimeout(1000);
}

function readLiveIncludeBody(page) {
    return page.evaluate(() => {
        const ctx = window.Luker?.getContext?.();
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

        await selectProfileFromDropdown(page, 'mock-A');

        // Step 1 — set X into Additional Params dialog on A.
        await setIncludeBodyViaDialog(page, CUSTOM_INCLUDE_BODY_A);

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
