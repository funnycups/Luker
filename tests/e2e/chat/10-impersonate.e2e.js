// #10 — Impersonate: the mock returns a user-style line; that line lands
// in #send_textarea, NOT as a normal chat message, and runs on Luker's
// isolated task pipeline (built-in plugin-only preset by default) so noisy
// active RP presets never leak into impersonation requests.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { getGroupedPresetTrigger } from '../_lib/ui-grouped-preset-select.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    openOptionsAndClick,
    impersonateViaUI,
} from '../_lib/page.js';

const RP_MAIN_LEAK_MARKER = 'RP_MAIN_LEAK_MARKER_DO_NOT_LEAK_INTO_IMPERSONATE';
const SEND_IF_EMPTY_LEAK_MARKER = 'SEND_IF_EMPTY_LEAK_MARKER_DO_NOT_LEAK';
const CUSTOM_IMPERSONATE_MARKER = 'CUSTOM_IMPERSONATE_E2E_MARKER';

function poisonActiveMainPreset({ dataRoot, handle = 'default-user' }) {
    const userDir = resolve(dataRoot, handle);
    const settingsPath = resolve(userDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.oai_settings = settings.oai_settings || {};
    settings.oai_settings.send_if_empty = SEND_IF_EMPTY_LEAK_MARKER;
    const presetName = settings.oai_settings.preset_settings_openai;
    if (Array.isArray(settings.oai_settings.prompts)) {
        const mainPrompt = settings.oai_settings.prompts.find(p => p?.identifier === 'main');
        if (mainPrompt) {
            mainPrompt.content = `${RP_MAIN_LEAK_MARKER}\n${mainPrompt.content || ''}`;
        }
    }
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));

    if (presetName) {
        const presetPath = resolve(userDir, 'OpenAI Settings', `${presetName}.json`);
        const preset = JSON.parse(readFileSync(presetPath, 'utf8'));
        preset.send_if_empty = SEND_IF_EMPTY_LEAK_MARKER;
        if (Array.isArray(preset.prompts)) {
            const mainPrompt = preset.prompts.find(p => p?.identifier === 'main');
            if (mainPrompt) {
                mainPrompt.content = `${RP_MAIN_LEAK_MARKER}\n${mainPrompt.content || ''}`;
            }
        }
        writeFileSync(presetPath, JSON.stringify(preset, null, 4));
    }
}

let server, mock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({
        scriptedReplies: [
            'I am stepping out toward the rail; I want to see the lantern myself before I trust it.',
            'Trim the wick and keep your voice down; someone is walking the pier.',
            'How much oil is left in the storm lantern before midnight?',
        ],
    });
    server = await startServer({ scope, batchKey: 'chat', scenarioId: 'impersonate' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    poisonActiveMainPreset({ dataRoot: server.dataRoot });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('#10 — Isolated Impersonate & Settings UI', () => {
    test('isolates impersonation from noisy active RP preset and syncs gear popup with User Settings', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

        const beforeCount = await page.locator('#chat .mes').count();
        const beforeRequests = mock.requests.length;

        // 1. Real user gesture: open options dropdown, click Impersonate.
        const textareaValue = await impersonateViaUI(page);

        // DOM-side: chat bubble count unchanged.
        await expect(page.locator('#chat .mes'), 'Impersonate should NOT add a new chat message').toHaveCount(beforeCount);

        // Mock must have been hit with isolated plugin-only task prompt (no RP preset leakage).
        const firstReqs = mock.requests.slice(beforeRequests);
        const firstChatReq = firstReqs.find(r => /chat\/completions/.test(r.url));
        expect(firstChatReq, 'Impersonate should fire a chat completion request').toBeTruthy();
        const firstPayloadText = JSON.stringify(firstChatReq.body);
        expect(firstPayloadText, 'Main RP preset prompt must not leak into impersonate').not.toContain(RP_MAIN_LEAK_MARKER);
        expect(firstPayloadText, 'Main RP preset send_if_empty must not leak into impersonate').not.toContain(SEND_IF_EMPTY_LEAK_MARKER);
        expect(firstPayloadText, 'Isolated impersonate request should contain <chat_transcript>').toContain('<chat_transcript>');
        expect(firstPayloadText, 'Isolated impersonate request should contain default impersonation prompt').toContain('Write the next reply strictly from');

        // Textarea contains the impersonated text.
        expect(textareaValue, 'Impersonate result should populate #send_textarea').toContain('lantern myself');
        expect(await page.locator('#send_textarea').inputValue()).toContain('lantern myself');

        // 2. Click the sibling gear button (#option_impersonate_settings) — must open popup WITHOUT triggering generation.
        const requestsBeforeGear = mock.requests.length;
        await openOptionsAndClick(page, 'option_impersonate_settings');

        const popupPresetSelect = page.locator('#impersonate_popup_llm_preset');
        const popupPresetTrigger = getGroupedPresetTrigger(popupPresetSelect);
        await expect(popupPresetTrigger).toBeVisible({ timeout: 5000 });
        await expect(popupPresetSelect).toHaveValue('');
        expect(mock.requests, 'Opening Impersonate settings gear modal must NOT fire an LLM request').toHaveLength(requestsBeforeGear);

        // Edit prompt inside gear modal and close.
        const customPrompt = `${CUSTOM_IMPERSONATE_MARKER}: Write a single terse reply as {{user}}.`;
        const popupPrompt = page.locator('#impersonate_popup_prompt');
        await popupPrompt.fill(customPrompt);
        await page.locator('dialog.popup[open] .popup-button-ok').click();
        await expect(popupPresetTrigger).toBeHidden({ timeout: 5000 });

        // 3. Verify bidirectional sync inside User Settings -> Impersonate drawer.
        await page.locator('#user-settings-button .drawer-toggle').click();
        const impersonateDrawer = page.locator('#impersonate_settings_block');
        await expect(impersonateDrawer).toBeVisible({ timeout: 5000 });
        await impersonateDrawer.locator('.inline-drawer-toggle').click();
        await expect(page.locator('#impersonate_prompt')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('#impersonate_prompt')).toHaveValue(customPrompt);
        await expect(page.locator('#impersonate_llm_preset')).toHaveValue('');
        await page.locator('#user-settings-button .drawer-toggle').click();

        // 4. Trigger Impersonate again and verify the custom prompt takes effect while remaining isolated.
        await page.locator('#send_textarea').fill('');
        const requestsBeforeSecond = mock.requests.length;
        const secondTextareaValue = await impersonateViaUI(page);
        expect(secondTextareaValue).toContain('Trim the wick');
        await expect(page.locator('#chat .mes')).toHaveCount(beforeCount);

        const secondChatReq = mock.requests.slice(requestsBeforeSecond).find(r => /chat\/completions/.test(r.url));
        expect(secondChatReq).toBeTruthy();
        const secondPayloadText = JSON.stringify(secondChatReq.body);
        expect(secondPayloadText).toContain(CUSTOM_IMPERSONATE_MARKER);
        expect(secondPayloadText).not.toContain(RP_MAIN_LEAK_MARKER);
        expect(secondPayloadText).not.toContain(SEND_IF_EMPTY_LEAK_MARKER);

        // 5. Run /impersonate <direction> via #send_textarea + #send_but and verify <direction> reaches the model.
        const requestsBeforeSlash = mock.requests.length;
        await page.locator('#send_textarea').fill('/impersonate Ask about the storm lantern oil.');
        await page.locator('#send_but').click();
        await page.waitForFunction(() => {
            const ta = document.querySelector('#send_textarea');
            return ta && ta.value.includes('storm lantern');
        }, { timeout: 60_000 });
        await expect(page.locator('#chat .mes')).toHaveCount(beforeCount);

        const thirdChatReq = mock.requests.slice(requestsBeforeSlash).find(r => /chat\/completions/.test(r.url));
        expect(thirdChatReq).toBeTruthy();
        const thirdPayloadText = JSON.stringify(thirdChatReq.body);
        expect(thirdPayloadText).toContain('<direction>');
        expect(thirdPayloadText).toContain('Ask about the storm lantern oil.');
        expect(thirdPayloadText).not.toContain(RP_MAIN_LEAK_MARKER);
    });
});
