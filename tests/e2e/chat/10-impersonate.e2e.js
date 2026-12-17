// #10 — Tool-based Impersonate & Multi-Draft Picker:
// verifies isolated Chat Completion tool invocation (`submit_impersonate_replies`),
// single-draft direct fill, multi-draft picker (cancel, fill, fill & send, and
// hiding Fill & send under `/impersonate await=true`), fail-fast plain-text error
// handling, and gear modal / User Settings bidirectional sync.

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
    selectUserSettingsCategory,
    openOptionsAndClick,
    impersonateViaUI,
} from '../_lib/page.js';

const IMPERSONATE_TOOL_NAME = 'submit_impersonate_replies';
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
            '*Seraphina tilts the storm lantern toward the harbor mist.* "Keep close to the stone rail."',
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

test.describe('#10 — Tool-Based Impersonate & Multi-Draft Picker', () => {
    test('handles single-draft fill, multi-draft picker actions, plain-text error, settings sync, and slash commands', async ({ page }) => {
        const impersonateQueue = [];
        const enqueueImpersonate = (response) => impersonateQueue.push(response);

        mock.scriptCompletion((req) => {
            if (req.toolNames.includes(IMPERSONATE_TOOL_NAME)) {
                return impersonateQueue.shift() ?? { text: 'Unexpected empty queue' };
            }
            return { text: '*Seraphina nods slowly under the lantern glow.* "Then walk with me along the jetty."' };
        });

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

        const initialCount = await page.locator('#chat .mes').count();
        const beforeFirstRequests = mock.requests.length;

        // 1. Single-candidate tool call with prose preamble -> direct fill, no modal, isolated from RP preset.
        enqueueImpersonate({
            text: 'Sure, here is a draft for you:',
            tool: IMPERSONATE_TOOL_NAME,
            arguments: {
                replies: [
                    {
                        label: 'Cautious',
                        text: 'I am stepping out toward the rail; I want to see the lantern myself before I trust it.',
                    },
                ],
            },
        });

        const firstTextareaValue = await impersonateViaUI(page);
        await expect(page.locator('.impersonate_candidate_picker')).toHaveCount(0);
        await expect(page.locator('#chat .mes')).toHaveCount(initialCount);
        expect(firstTextareaValue).toBe('I am stepping out toward the rail; I want to see the lantern myself before I trust it.');
        expect(firstTextareaValue).not.toContain('Sure, here is a draft');

        const firstChatReq = mock.requests.slice(beforeFirstRequests).find(r => /chat\/completions/.test(r.url));
        expect(firstChatReq, 'Impersonate should fire a chat completion request').toBeTruthy();
        expect(firstChatReq.body.tool_choice).toBe('auto');
        expect(firstChatReq.body.tools?.some(t => t?.function?.name === IMPERSONATE_TOOL_NAME)).toBe(true);
        const firstPayloadText = JSON.stringify(firstChatReq.body);
        expect(firstPayloadText).not.toContain(RP_MAIN_LEAK_MARKER);
        expect(firstPayloadText).not.toContain(SEND_IF_EMPTY_LEAK_MARKER);
        expect(firstPayloadText).toContain('<chat_transcript>');
        expect(firstPayloadText).toContain('Write 2–3 distinct candidate replies strictly from');

        // 2. Multi-candidate picker: Cancel preserves existing textarea.
        const multiReplies = [
            { label: 'Gentle', text: 'Let us take a quiet look at the harbor rail together.' },
            { label: 'Direct', text: 'Tell me straight who lit the signal beacon tonight.' },
        ];
        await page.locator('#send_textarea').fill('user draft to keep');
        enqueueImpersonate({
            tool: IMPERSONATE_TOOL_NAME,
            arguments: { replies: multiReplies },
        });
        await openOptionsAndClick(page, 'option_impersonate');

        const picker = page.locator('.impersonate_candidate_picker');
        await expect(picker).toBeVisible({ timeout: 15_000 });
        const guardStateDuringPicker = await page.evaluate(() => {
            const guard = globalThis.Luker?.getContext?.()?.activityGuard;
            return {
                hasChatSwitchGuard: Boolean(guard?.hasChatSwitchGuard?.()),
                hasUnloadGuard: Boolean(guard?.hasUnloadGuard?.()),
            };
        });
        expect(guardStateDuringPicker).toEqual({ hasChatSwitchGuard: false, hasUnloadGuard: false });
        await expect(picker.locator('.impersonate_candidate_card')).toHaveCount(2);
        await expect(picker.locator('.impersonate_candidate_label').nth(0)).toHaveText('Gentle');
        await expect(picker.locator('.impersonate_candidate_label').nth(1)).toHaveText('Direct');
        await expect(picker.locator('.impersonate_candidate_text').nth(0)).toHaveText(multiReplies[0].text);
        await expect(picker.locator('.impersonate_candidate_text').nth(1)).toHaveText(multiReplies[1].text);

        await page.locator('dialog.popup[open] .popup-button-cancel').click();
        await expect(picker).toBeHidden({ timeout: 5000 });
        await expect(page.locator('#send_textarea')).toHaveValue('user draft to keep');
        await expect(page.locator('#chat .mes')).toHaveCount(initialCount);

        // 3. Multi-candidate picker: Fill input writes chosen card without sending.
        enqueueImpersonate({
            tool: IMPERSONATE_TOOL_NAME,
            arguments: { replies: multiReplies },
        });
        await openOptionsAndClick(page, 'option_impersonate');
        await expect(picker).toBeVisible({ timeout: 15_000 });
        await picker.locator('.impersonate_candidate_card').nth(1).locator('[data-impersonate-action="fill"]').click();
        await expect(picker).toBeHidden({ timeout: 5000 });
        await expect(page.locator('#send_textarea')).toHaveValue(multiReplies[1].text);
        await expect(page.locator('#chat .mes')).toHaveCount(initialCount);

        // 4. Multi-candidate picker: Fill & send dispatches the chosen user message and triggers character reply.
        enqueueImpersonate({
            tool: IMPERSONATE_TOOL_NAME,
            arguments: { replies: multiReplies },
        });
        await openOptionsAndClick(page, 'option_impersonate');
        await expect(picker).toBeVisible({ timeout: 15_000 });
        await picker.locator('.impersonate_candidate_card').nth(0).locator('[data-impersonate-action="send"]').click();
        await expect(picker).toBeHidden({ timeout: 5000 });
        await expect(page.locator('#chat .mes')).toHaveCount(initialCount + 2, { timeout: 30_000 });
        await expect(page.locator('#chat .mes').nth(initialCount)).toContainText(multiReplies[0].text);
        const countAfterSend = initialCount + 2;

        // 5. Plain-text-only response (no tool call) and empty replies fail loudly with toast and preserve textarea.
        await page.locator('#send_textarea').fill('untouched draft');
        enqueueImpersonate({ text: 'Plain text without tool call.' });
        await openOptionsAndClick(page, 'option_impersonate');
        await expect(page.locator('#toast-container .toast-error').last()).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('#send_textarea')).toHaveValue('untouched draft');
        await expect(page.locator('#chat .mes')).toHaveCount(countAfterSend);

        await page.locator('#toast-container .toast-error').evaluateAll(nodes => nodes.forEach(n => n.remove()));
        enqueueImpersonate({
            tool: IMPERSONATE_TOOL_NAME,
            arguments: { replies: [] },
        });
        await openOptionsAndClick(page, 'option_impersonate');
        await expect(page.locator('#toast-container .toast-error').last()).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('#send_textarea')).toHaveValue('untouched draft');
        await expect(page.locator('#chat .mes')).toHaveCount(countAfterSend);

        // 6. Settings gear modal opens without LLM calls and syncs bidirectionally with User Settings.
        const requestsBeforeGear = mock.requests.length;
        await openOptionsAndClick(page, 'option_impersonate_settings');
        const popupPresetSelect = page.locator('#impersonate_popup_llm_preset');
        const popupPresetTrigger = getGroupedPresetTrigger(popupPresetSelect);
        await expect(popupPresetTrigger).toBeVisible({ timeout: 5000 });
        await expect(popupPresetSelect).toHaveValue('');
        expect(mock.requests).toHaveLength(requestsBeforeGear);

        const customPrompt = `${CUSTOM_IMPERSONATE_MARKER}: Write a single terse reply as {{user}}.`;
        await page.locator('#impersonate_popup_prompt').fill(customPrompt);
        await page.locator('dialog.popup[open] .popup-button-ok').click();
        await expect(popupPresetTrigger).toBeHidden({ timeout: 5000 });

        await page.locator('#user-settings-button .drawer-toggle').click();
        await selectUserSettingsCategory(page, 'chat');
        const impersonateDrawer = page.locator('#impersonate_settings_block');
        await expect(impersonateDrawer).toBeVisible({ timeout: 5000 });
        await impersonateDrawer.locator('.inline-drawer-toggle').click();
        await expect(page.locator('#impersonate_prompt')).toHaveValue(customPrompt);
        await expect(page.locator('#impersonate_llm_preset')).toHaveValue('');
        await page.locator('#user-settings-button .drawer-toggle').click();

        // 7. Custom prompt takes effect while keeping tool protocol decoupled and isolated.
        await page.locator('#send_textarea').fill('');
        const requestsBeforeCustom = mock.requests.length;
        enqueueImpersonate({
            tool: IMPERSONATE_TOOL_NAME,
            arguments: {
                replies: [{ text: 'Trim the wick and keep your voice down; someone is walking the pier.' }],
            },
        });
        const customTextareaValue = await impersonateViaUI(page);
        expect(customTextareaValue).toContain('Trim the wick');
        const customChatReq = mock.requests.slice(requestsBeforeCustom).find(r => /chat\/completions/.test(r.url));
        expect(customChatReq).toBeTruthy();
        const customPayloadText = JSON.stringify(customChatReq.body);
        expect(customPayloadText).toContain(CUSTOM_IMPERSONATE_MARKER);
        expect(customPayloadText).toContain(IMPERSONATE_TOOL_NAME);
        expect(customPayloadText).not.toContain(RP_MAIN_LEAK_MARKER);
        expect(customPayloadText).not.toContain(SEND_IF_EMPTY_LEAK_MARKER);

        // 8. `/impersonate <direction>` passes `<direction>` and fills textarea.
        const requestsBeforeSlash = mock.requests.length;
        enqueueImpersonate({
            tool: IMPERSONATE_TOOL_NAME,
            arguments: {
                replies: [{ text: 'How much oil is left in the storm lantern before midnight?' }],
            },
        });
        await page.locator('#send_textarea').fill('/impersonate Ask about the storm lantern oil.');
        await page.locator('#send_but').click();
        await page.waitForFunction(() => {
            const ta = document.querySelector('#send_textarea');
            return ta && ta.value.includes('storm lantern');
        }, { timeout: 60_000 });
        await expect(page.locator('#chat .mes')).toHaveCount(countAfterSend);

        const slashChatReq = mock.requests.slice(requestsBeforeSlash).find(r => /chat\/completions/.test(r.url));
        expect(slashChatReq).toBeTruthy();
        const slashPayloadText = JSON.stringify(slashChatReq.body);
        expect(slashPayloadText).toContain('<direction>');
        expect(slashPayloadText).toContain('Ask about the storm lantern oil.');
        expect(slashPayloadText).not.toContain(RP_MAIN_LEAK_MARKER);

        // 9. `/impersonate await=true` with 2+ candidates hides Fill & send and resolves cleanly on Fill input.
        enqueueImpersonate({
            tool: IMPERSONATE_TOOL_NAME,
            arguments: {
                replies: [
                    { label: 'Quiet', text: 'Keep the shutter half-closed while we pass.' },
                    { label: 'Bold', text: 'Raise the lantern high so they know we see them.' },
                ],
            },
        });
        await page.locator('#send_textarea').fill('/impersonate await=true Ask two ways.');
        await page.locator('#send_but').click();
        await expect(picker).toBeVisible({ timeout: 15_000 });
        await expect(picker.locator('[data-impersonate-action="fill"]')).toHaveCount(2);
        await expect(picker.locator('[data-impersonate-action="send"]')).toHaveCount(0);
        await picker.locator('.impersonate_candidate_card').nth(0).locator('[data-impersonate-action="fill"]').click();
        await expect(picker).toBeHidden({ timeout: 5000 });
        await expect(page.locator('#send_textarea')).toHaveValue('Keep the shutter half-closed while we pass.');
        await expect(page.locator('#chat .mes')).toHaveCount(countAfterSend);
    });
});
