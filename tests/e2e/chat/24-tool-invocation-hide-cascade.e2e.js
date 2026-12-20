// Tool-invocation records cascade out of the prompt when their owner
// message is hidden. Storage keeps each round's tool calls as a compact
// `is_system` message with `extra.tool_invocations`; at prompt-build time
// they are merged back into the owning assistant turn so the wire shape
// is `assistant(tool_calls) → role:tool`. This suite locks the cascade for
// `/hide` (is_system), the ignore symbol, and a prompt-lane regex script
// blanking the message text, plus the reasoning-round guard that must NOT drop.

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { appendConnectionProfile, bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    closeExtensionsDrawer,
    openExtensionsDrawer,
    openInlineDrawer,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    sendMessageViaUI,
} from '../_lib/page.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

// Distinctive text so request-body greps can tell turns apart.
const T1_USER = 'Turn one: read the barometer before we talk about the crossing.';
const T1_FINAL = '*Ash taps the gauge glass.* "Pressure falling — the storm will reach us by the second watch."';
const T2_USER = 'Turn two: secure the lantern oil against the tide.';
const T2_FINAL = '*Ash lashes the oil drum to the mast step.* "Double hitch holds through a full gale."';
const T3_USER = 'Turn three: what does the sounding lead show?';
const T3_FINAL = '*Ash pays out the line.* "Six fathoms over sand — we keep the reef on our left."';
const T4_USER = 'Turn four: mark the tide rack before dark.';
const T4_FINAL = '*Ash notches the rack with a chisel.* "Two above the last spring mark."';

function lastChatRequest(mock, { afterIdx = 0 } = {}) {
    const reqs = mock.requests
        .filter((r, i) => i >= afterIdx && /\/chat\/completions$/.test(r.url))
        .filter(r => {
            const msgs = Array.isArray(r.body?.messages) ? r.body.messages : [];
            return msgs.some(m => m?.role === 'user' && typeof m.content === 'string');
        });
    return reqs[reqs.length - 1] || null;
}

async function wireToolCalls(body) {
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    return msgs.filter(m => Array.isArray(m.tool_calls));
}

async function runChatSlashCommandViaUI(page, commandText) {
    await sendMessageViaUI(page, commandText);
    await expect(page.locator('#send_textarea')).toHaveValue('', { timeout: 5_000 });
    await page.waitForTimeout(300);
}

let server, mock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: [] });

    const dataDir = await scope.directory('tool-invocation-hide-cascade-seed');
    const userDir = resolve(dataDir.path, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });

    const settingsPath = resolve(userDir, 'settings.json');
    const defaultPresetPath = resolve(openAiPresetsDir, 'Default.json');
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), settingsPath);
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), defaultPresetPath);

    markOnboarded({ dataRoot: dataDir.path });
    bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL, stream: false });
    appendConnectionProfile({ dataRoot: dataDir.path, baseURL: mock.baseURL });

    const preset = JSON.parse(readFileSync(defaultPresetPath, 'utf8'));
    preset.stream_openai = false;
    preset.function_calling = true;
    preset.show_thoughts = true;
    preset.custom_prompt_post_processing = '';
    writeFileSync(defaultPresetPath, JSON.stringify(preset, null, 4));

    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    s.extension_settings = s.extension_settings || {};
    s.extension_settings.memory_graph = { ...(s.extension_settings.memory_graph || {}), enabled: false };
    s.oai_settings = s.oai_settings || {};
    s.oai_settings.stream_openai = false;
    s.oai_settings.function_calling = true;
    s.oai_settings.show_thoughts = true;
    s.oai_settings.custom_prompt_post_processing = '';
    s.oai_settings.tool_call_recurse_limit = 5;
    writeFileSync(settingsPath, JSON.stringify(s, null, 4));

    server = await startServer({
        scope,
        batchKey: 'chat',
        scenarioId: 'tool-invocation-hide-cascade',
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe.configure({ mode: 'serial' });

test.describe('tool-invocation hide cascade', () => {
    let page;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        // Ensure native function calling checkbox is checked through the visible AI Configuration panel.
        const drawerIcon = page.locator('#leftNavDrawerIcon');
        if (await drawerIcon.evaluate(el => el.classList.contains('closedIcon'))) {
            await drawerIcon.click();
            await expect(page.locator('#left-nav-panel')).toHaveClass(/\bopenDrawer\b/, { timeout: 5_000 });
        }
        const fnCheckbox = page.locator('#openai_function_calling');
        if (!(await fnCheckbox.isVisible())) {
            await fnCheckbox.locator('xpath=ancestor::div[contains(@class, "inline-drawer")][1]').locator('> .inline-drawer-toggle').click();
        }
        if (!(await fnCheckbox.isChecked())) {
            await fnCheckbox.check();
        }
        await closeAnyOpenTopSettingsDrawer(page);

        // Register the test function tool and a slash command exposing the extension ignore-symbol contract.
        await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            try { ctx.unregisterFunctionTool('sound_lead'); } catch { /* ignore */ }
            ctx.registerFunctionTool({
                name: 'sound_lead',
                displayName: 'Sound the lead',
                description: 'Drops the sounding lead and returns the depth reading.',
                parameters: {
                    type: 'object',
                    properties: { spot: { type: 'string', description: 'Where to sound.' } },
                    required: ['spot'],
                    additionalProperties: false,
                },
                action: async ({ spot }) => `depth reading at ${spot}: four fathoms over shell`,
                formatMessage: ({ spot }) => `Sounding the lead at ${spot}...`,
                shouldRegister: () => true,
                stealth: false,
            });
            ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
                name: 'test-ignore-mes',
                callback: (_namedArgs, rawId) => {
                    const id = Number(String(rawId ?? '').trim());
                    const msg = ctx.chat[id];
                    if (msg) {
                        msg.extra = msg.extra || {};
                        msg.extra[ctx.symbols.ignore] = true;
                    }
                    return '';
                },
                returns: 'void',
            }));
        });

        // Turn 1: plain round-trip, no tools — baseline content.
        mock.scriptReply(T1_FINAL);
        await sendMessageAndAwaitReply(page, T1_USER);

        // Turn 2: tool round → final.
        mock.scriptToolCall({ name: 'sound_lead', arguments: { spot: 'the narrows' } });
        mock.scriptReply(T2_FINAL);
        await sendMessageAndAwaitReply(page, T2_USER);

        // Turn 3: tool round → final.
        mock.scriptToolCall({ name: 'sound_lead', arguments: { spot: 'the shallows' } });
        mock.scriptReply(T3_FINAL);
        await sendMessageAndAwaitReply(page, T3_USER);

        // Turn 4: plain reply so a later turn exists to carry the prompt.
        mock.scriptReply(T4_FINAL);
        await sendMessageAndAwaitReply(page, T4_USER);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('baseline — tool records persist as compact system messages', async () => {
        const shape = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return ctx.chat.map(m => ({
                mes: String(m.mes || '').slice(0, 60),
                isUser: !!m.is_user,
                isSystem: !!m.is_system,
                isSmallSys: !!m?.extra?.isSmallSys,
                hasInvocations: Array.isArray(m?.extra?.tool_invocations) && m.extra.tool_invocations.length > 0,
            }));
        });
        expect(shape.some(m => m.isUser && m.mes.includes('Turn two'))).toBe(true);
        expect(shape.some(m => m.isSmallSys && m.hasInvocations)).toBe(true);
    });

    test('/hide on the tool-owning assistant reply drops its tool records from the wire', async () => {
        const ownerIdx = await page.locator('#chat .mes .mes_text', { hasText: 'Six fathoms' }).allInnerTexts();
        expect(ownerIdx.length).toBeGreaterThanOrEqual(1);

        const mesId = await page.evaluate((needle) => {
            const ctx = window.Luker.getContext();
            const reply = ctx.chat.find(m => !m.is_user && !m.is_system && String(m.mes).includes(needle));
            return reply ? ctx.chat.indexOf(reply) : -1;
        }, 'Six fathoms');
        expect(mesId).toBeGreaterThanOrEqual(0);

        await runChatSlashCommandViaUI(page, `/hide ${mesId}`);

        const hiddenFlags = await page.evaluate((needle) => {
            const ctx = window.Luker.getContext();
            const reply = ctx.chat.find(m => String(m.mes).includes(needle));
            return reply ? { isSystem: !!reply.is_system } : null;
        }, 'Six fathoms');
        expect(hiddenFlags, 'the hidden reply must still be stored').toBeTruthy();
        expect(hiddenFlags.isSystem).toBe(true);

        const reqStart = mock.requests.length;
        mock.scriptReply('*Ash rolls the sounding line away.* "Enough for tonight."');
        await sendMessageAndAwaitReply(page, 'Turn five: stow the lead line for the night.');

        const req = lastChatRequest(mock, { afterIdx: reqStart });
        expect(req, 'a generation request fired after /hide').toBeTruthy();
        const toolCallMsgs = await wireToolCalls(req.body);
        const flat = JSON.stringify(toolCallMsgs);
        expect(flat, 'turn-two tool calls survive the hide of turn three').toContain('sound_lead');

        const allMsgs = JSON.stringify(req.body.messages);
        expect(allMsgs.includes('the shallows'), 'hidden turn tool invocation argument leaked to the wire').toBe(false);
        expect(allMsgs.includes('Six fathoms'), 'hidden reply text leaked to the wire').toBe(false);

        await runChatSlashCommandViaUI(page, `/unhide ${mesId}`);
    });

    test('ignore symbol on the owner behaves like /hide', async () => {
        const mesId = await page.evaluate((needle) => {
            const ctx = window.Luker.getContext();
            const reply = ctx.chat.find(m => !m.is_user && !m.is_system && String(m.mes).includes(needle));
            return reply ? ctx.chat.indexOf(reply) : -1;
        }, 'Double hitch');
        expect(mesId).toBeGreaterThanOrEqual(0);

        await runChatSlashCommandViaUI(page, `/test-ignore-mes ${mesId}`);

        const reqStart = mock.requests.length;
        mock.scriptReply('*Ash checks the lashings.* "Still tight."');
        await sendMessageAndAwaitReply(page, 'Turn six: check the lashings once more.');

        const req = lastChatRequest(mock, { afterIdx: reqStart });
        expect(req).toBeTruthy();
        const allMsgs = JSON.stringify(req.body.messages);
        expect(allMsgs.includes('the narrows'), 'ignore-symbol owner still sent its tool calls').toBe(false);
        expect(allMsgs.includes('Double hitch'), 'ignore-symbol owner text leaked').toBe(false);
    });

    test('blanking the owner via a prompt-lane regex script drops its tool records too', async () => {
        // Create the prompt-only AI-output blanking regex script through the visible Regex Editor UI.
        await openExtensionsDrawer(page);
        await openInlineDrawer(page, 'regex_container');
        await page.locator('#open_regex_editor').click();

        const popup = page.locator('.popup:visible').last();
        await popup.waitFor({ state: 'visible', timeout: 5_000 });
        await popup.locator('input.regex_script_name').fill('Blank T3 owner prompt lane');
        await popup.locator('input.find_regex').fill('/^[\\s\\S]*Six fathoms over sand[\\s\\S]*/g');
        await popup.locator('textarea.regex_replace_string').fill('');

        const allPlacements = popup.locator('input[name="replace_position"]');
        const placementCount = await allPlacements.count();
        for (let i = 0; i < placementCount; i++) {
            const cb = allPlacements.nth(i);
            if (await cb.isChecked()) await cb.uncheck();
        }
        await popup.locator('input[name="replace_position"][value="2"]').check();

        const displayCheckbox = popup.locator('input[name="only_format_display"]');
        if (await displayCheckbox.isChecked()) {
            await displayCheckbox.uncheck();
        }
        await popup.locator('input[name="only_format_prompt"]').check();

        await popup.locator('.popup-button-ok').first().click();
        await expect(popup).toBeHidden({ timeout: 5_000 });
        await closeExtensionsDrawer(page);

        const reqStart = mock.requests.length;
        mock.scriptReply('*Ash caps the oil.* "Done for the evening."');
        await sendMessageAndAwaitReply(page, 'Turn seven: cap the oil cask for the evening.');

        const req = lastChatRequest(mock, { afterIdx: reqStart });
        expect(req).toBeTruthy();
        const allMsgs = JSON.stringify(req.body.messages);
        expect(allMsgs.includes('Six fathoms'), 'regex-blanked owner text still on the wire').toBe(false);
        expect(allMsgs.includes('the shallows'), 'regex-blanked owner kept its tool records on the wire').toBe(false);
    });

    test('reasoning round guard — an empty-text tool round with reasoning keeps its tool records', async () => {
        mock.scriptCompletion(() => ({ reasoning: 'need to check the glass', tool: 'sound_lead', arguments: { spot: 'the glass' } }));
        mock.scriptReply('*Ash reads the barometer.* "Falling fast — we anchor at the river mouth."');
        await sendMessageAndAwaitReply(page, 'Turn eight: what does the barometer say?');

        const reqStart = mock.requests.length;
        mock.scriptReply('*Ash nods.* "Then we ride it out."');
        await sendMessageAndAwaitReply(page, 'Turn nine: we ride it out then.');

        const req = lastChatRequest(mock, { afterIdx: reqStart });
        expect(req).toBeTruthy();
        const allMsgs = JSON.stringify(req.body.messages);
        expect(allMsgs.includes('sound_lead'), 'reasoning-round tool records were dropped by the blank-owner rule').toBe(true);
        expect(allMsgs.includes('the glass'), 'reasoning-round tool result missing').toBe(true);
    });
});
