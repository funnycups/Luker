// Consolidated E2E suite for World Info activation strategies, character and
// chat lore bindings, recursive activation boundaries, and vectorized entries.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    bootstrapVectorsBackend,
    markOnboarded,
    writeWorldBook,
} from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeExtensionsDrawer,
    openExtensionsDrawer,
    openInlineDrawer,
    openOptionsAndClick,
    selectCharacterByName,
    selectLukerOption,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import { openWorldInfoDrawer } from '../_lib/ui-worldinfo.js';
import { writeCharacterWithBinding } from './_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function scrubPresetPrompts(dataRoot, handle = 'default-user', { includeCamelCaseExtensionSettings = true } = {}) {
    const path = resolve(dataRoot, handle, 'settings.json');
    if (!existsSync(path)) return;
    const s = JSON.parse(readFileSync(path, 'utf8'));
    s.oai_settings = s.oai_settings || {};
    s.oai_settings.preset_settings_openai = 'Default';
    s.oai_settings.prompts = [];
    s.oai_settings.prompt_order = [];
    s.oai_settings.main_prompt = '';
    s.oai_settings.nsfw_prompt = '';
    s.oai_settings.jailbreak_prompt = '';
    s.oai_settings.impersonation_prompt = '';
    s.oai_settings.new_chat_prompt = '';
    s.oai_settings.new_group_chat_prompt = '';
    s.oai_settings.new_example_chat_prompt = '';
    s.oai_settings.continue_nudge_prompt = '';
    s.extension_settings = s.extension_settings || {};
    s.extension_settings.orchestrator = { ...(s.extension_settings.orchestrator || {}), enabled: false };
    if (includeCamelCaseExtensionSettings) {
        s.extensionSettings = s.extensionSettings || {};
        s.extensionSettings.orchestrator = { ...(s.extensionSettings.orchestrator || {}), enabled: false };
    }
    writeFileSync(path, JSON.stringify(s, null, 4));
}

async function sendAndCaptureBody(page, mock, text) {
    const before = mock.requests.length;
    await sendMessageAndAwaitReply(page, text);
    const newReqs = mock.requests.slice(before);
    const chatReq = newReqs.find(r => r.url.includes('chat/completions'));
    expect(chatReq, 'expected a chat-completion request after sending').toBeTruthy();
    return JSON.stringify(chatReq.body.messages);
}

async function openBookInEditorViaSelect(page, bookName) {
    await openWorldInfoDrawer(page);
    await page.locator('#world_editor_select').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForFunction((wanted) => {
        const select = document.querySelector('#world_editor_select');
        if (!select) return false;
        return Array.from(select.options).some(o => String(o.textContent || '').trim() === wanted);
    }, bookName, { timeout: 15_000 });
    const optionValue = await page.evaluate((wanted) => {
        const select = document.querySelector('#world_editor_select');
        if (!select) return null;
        for (const option of Array.from(select.options)) {
            if (String(option.textContent || '').trim() === wanted) return option.value;
        }
        return null;
    }, bookName);
    if (!optionValue) throw new Error(`no editor-dropdown option matches "${bookName}"`);
    let rendered = false;
    for (let attempt = 0; attempt < 3 && !rendered; attempt++) {
        await page.evaluate((value) => {
            const jq = window.jQuery || window.$;
            if (!jq) throw new Error('jQuery missing');
            jq('#world_editor_select').val(value).trigger('change');
        }, optionValue);
        try {
            await page.locator('#world_popup_entries_list .world_entry').first().waitFor({ state: 'visible', timeout: 6_000 });
            rendered = true;
        } catch { /* retry */ }
    }
    if (!rendered) throw new Error(`book "${bookName}" entries did not render after 3 retries`);
}

test.describe.serial('#25 — Activation strategies all inject correctly', () => {
    const STRATEGY_ENTRIES = [
        {
            key: [],
            keysecondary: [],
            comment: 'constant-always',
            content: 'CONSTANT_LORE: The lighthouse on Bryn cliff has burned every night since the great surge of 1899.',
            constant: true,
            order: 100,
        },
        {
            key: ['quartermaster', 'quartermasters'],
            keysecondary: [],
            comment: 'selective-single-primary',
            content: 'SELECTIVE_LORE: The quartermaster of Bryn keeps tallow candles in a locked cedar chest, rationed to one per night.',
            order: 110,
        },
        {
            key: ['drifter', 'drifters'],
            keysecondary: [],
            comment: 'blue-primary-only',
            content: 'BLUE_LORE: Drifters of the salt mark trail kelp lines behind their skiffs to mark safe water for those who come after.',
            order: 120,
        },
        {
            key: ['signal', 'signals'],
            keysecondary: ['lantern'],
            comment: 'green-and-all',
            content: 'GREEN_LORE: When the keeper raises and lowers the lantern three times, drifters answer by trimming their sails to half.',
            selectiveLogic: 3,
            order: 130,
        },
        {
            key: ['kelp', 'reef-kelp'],
            keysecondary: [],
            comment: 'vectorized-flag',
            content: 'VECTOR_LORE: Kelp dies in fresh water within a tide; the green ribbons on the south reef tell of a hidden spring.',
            vectorized: true,
            order: 140,
        },
    ];

    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'worldinfo/activation-strategies' });
        mock = await startMockLLM({
            scriptedReplies: Array.from({ length: 12 }, (_, i) =>
                `*Ash answers measuredly, eyes still on the chart.* Reply ${i + 1} acknowledged.`,
            ),
        });
        server = await startServer({ scope, batchKey: 'worldinfo', scenarioId: 'activation-strategies' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        scrubPresetPrompts(server.dataRoot);

        const bookName = writeWorldBook({
            dataRoot: server.dataRoot,
            name: 'activation-strategies-book',
            entries: STRATEGY_ENTRIES,
        });

        writeCharacterWithBinding({
            dataRoot: server.dataRoot,
            avatarFile: 'ash-strategies.png',
            name: 'Ash Strategies',
            worldBook: bookName,
        });

        const escapeBookName = writeWorldBook({
            dataRoot: server.dataRoot,
            name: 'macro-escape-book',
            entries: [
                {
                    key: [],
                    comment: 'escape-before',
                    content: 'WI_BEFORE_RULE: emit \\{{setvar::wi_before_hp::11}} and keep {"re":"\\\\{\\\\{"}',
                    constant: true,
                    position: 0,
                    order: 100,
                },
                {
                    key: [],
                    comment: 'escape-depth',
                    content: 'WI_DEPTH_RULE: emit \\{{setvar::wi_depth_hp::22}} and keep {"re":"\\\\{\\\\{"}',
                    constant: true,
                    position: 4,
                    depth: 0,
                    order: 110,
                },
                {
                    key: [],
                    comment: 'escape-an-top',
                    content: 'WI_AN_RULE: emit \\{{setvar::wi_an_hp::33}} and keep {"re":"\\\\{\\\\{"}',
                    constant: true,
                    position: 2,
                    order: 120,
                },
            ],
        });

        writeCharacterWithBinding({
            dataRoot: server.dataRoot,
            avatarFile: 'ash-macro-escape.png',
            name: 'Ash MacroEscape',
            worldBook: escapeBookName,
            extras: {
                first_mes: '*Ash nods to {{user}}.* Note example: \\{{setvar::greeting_hp::44}}',
            },
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('constant + selective + AND_ALL all route content into the prompt', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Strategies');

        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world;
        }, { timeout: 10_000 });

        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        await openBookInEditorViaSelect(page, 'activation-strategies-book');
        const editorEntryCount = page.locator('#world_popup_entries_list .world_entry');
        await expect(editorEntryCount, 'expected the editor to render all 5 strategy entries on open').toHaveCount(5);

        const bodyA = await sendAndCaptureBody(page, mock, 'I came up the cliff path before the wind shifted.');
        expect(bodyA, 'constant entry should always appear').toContain('CONSTANT_LORE');
        expect(bodyA).not.toContain('SELECTIVE_LORE');
        expect(bodyA).not.toContain('BLUE_LORE');
        expect(bodyA).not.toContain('GREEN_LORE');

        const bodyB = await sendAndCaptureBody(page, mock, 'Have you spoken with the quartermaster about the candles tonight?');
        expect(bodyB).toContain('CONSTANT_LORE');
        expect(bodyB).toContain('SELECTIVE_LORE');
        expect(bodyB).not.toContain('BLUE_LORE');
        expect(bodyB).not.toContain('GREEN_LORE');

        const bodyC = await sendAndCaptureBody(page, mock, 'The drifters were seen north of the gull rocks at dusk.');
        expect(bodyC).toContain('CONSTANT_LORE');
        expect(bodyC).toContain('BLUE_LORE');
        expect(bodyC).not.toContain('GREEN_LORE');

        const bodyD1 = await sendAndCaptureBody(page, mock, 'I think I saw a signal flicker against the rocks.');
        expect(bodyD1).toContain('CONSTANT_LORE');
        expect(bodyD1).not.toContain('GREEN_LORE');

        const bodyD2 = await sendAndCaptureBody(page, mock, 'The signal from the lantern was clear: three quick raises and a hold.');
        expect(bodyD2).toContain('CONSTANT_LORE');
        expect(bodyD2).toContain('GREEN_LORE');
    });

    test('vectorized entry exposes the flag in the editor and remains keyword-active', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Strategies');

        await openBookInEditorViaSelect(page, 'activation-strategies-book');
        const states = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('#world_popup_entries_list .world_entry'));
            return rows.map(r => {
                const commentEl = r.querySelector('input[name="comment"], textarea[name="comment"]');
                const stateEl = r.querySelector('select[name="entryStateSelector"]');
                return {
                    comment: commentEl?.value || '',
                    state: stateEl?.value || '',
                };
            });
        });
        const vectorRow = states.find(s => s.comment === 'vectorized-flag');
        expect(vectorRow, 'vectorized entry should be present in the editor').toBeTruthy();
        expect(vectorRow.state, 'vectorized entry should expose the "vectorized" state in the entry selector').toBe('vectorized');

        const body = await sendAndCaptureBody(page, mock, 'The kelp on the south reef looked thinner today than last week.');
        expect(body, 'vectorized entry should still inject via keyword path when its primary key is matched').toContain('VECTOR_LORE');
    });

    test('escaped macro teaching examples across WI positions & tool JSON survive single-pass evaluation losslessly', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash MacroEscape');

        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'macro-escape-book'
                && Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 });

        // First chat send: inspect exact outbound messages received by the mock LLM.
        const beforeCount = mock.requests.length;
        await sendMessageAndAwaitReply(page, 'Check the tide ledger and report status.');
        const chatReq = mock.requests.slice(beforeCount).find(r => r.url.includes('chat/completions'));
        expect(chatReq, 'expected chat-completion request').toBeTruthy();

        const serializedMessages = JSON.stringify(chatReq.body.messages);
        const joinedContents = chatReq.body.messages
            .map(m => (typeof m.content === 'string' ? m.content : ''))
            .join('\n');

        // Teaching examples in before_char, atDepth, ANTop, and opening greeting arrive unescaped (literal {{...}})
        expect(joinedContents).toContain('WI_BEFORE_RULE: emit {{setvar::wi_before_hp::11}} and keep {"re":"\\\\{\\\\{"}');
        expect(joinedContents).toContain('WI_DEPTH_RULE: emit {{setvar::wi_depth_hp::22}} and keep {"re":"\\\\{\\\\{"}');
        expect(joinedContents).toContain('WI_AN_RULE: emit {{setvar::wi_an_hp::33}} and keep {"re":"\\\\{\\\\{"}');
        expect(joinedContents).toContain('Note example: {{setvar::greeting_hp::44}}');
        expect(serializedMessages).not.toContain('\\{{setvar::');

        // None of the escaped teaching examples fired as side-effect macros, and chat[0].mes was not mutated in place
        const postChatState = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return {
                vars: { ...(ctx.chatMetadata?.variables || {}) },
                firstMes: ctx.chat?.[0]?.mes || '',
            };
        });
        expect(postChatState.vars.wi_before_hp).toBeUndefined();
        expect(postChatState.vars.wi_depth_hp).toBeUndefined();
        expect(postChatState.vars.wi_an_hp).toBeUndefined();
        expect(postChatState.vars.greeting_hp).toBeUndefined();
        expect(postChatState.firstMes).toContain('{{user}}');
        expect(postChatState.firstMes).toContain('\\{{setvar::greeting_hp::44}}');

        // Tool messages carrying JSON regex escapes reach the backend as valid, lossless JSON
        const toolPayload = JSON.stringify({ pattern: '(?:\\{\\{setvar::x::1\\}\\})', macro: '{{user}}' });
        const beforeTaskCount = mock.requests.length;
        await page.evaluate(async (payload) => {
            const ctx = window.Luker.getContext();
            await ctx.generateTask({
                taskMessages: [
                    { role: 'user', content: 'Inspect tool output' },
                    {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{ id: 'call_macro_json_1', type: 'function', function: { name: 'inspect', arguments: '{}' } }],
                    },
                    { role: 'tool', tool_call_id: 'call_macro_json_1', content: payload },
                ],
                includeCharacterCard: false,
                worldInfoSource: 'none',
                substituteMacros: true,
            });
        }, toolPayload);
        const taskReq = mock.requests.slice(beforeTaskCount).find(r => r.url.includes('chat/completions'));
        expect(taskReq, 'expected generateTask chat-completion request').toBeTruthy();
        const outboundToolMsg = taskReq.body.messages.find(m => m.role === 'tool');
        expect(outboundToolMsg, 'expected outbound role:tool message').toBeTruthy();
        expect(outboundToolMsg.content).toBe(toolPayload);
        expect(() => JSON.parse(outboundToolMsg.content)).not.toThrow();
    });
});

test.describe.serial('#27 — Bind WI to character → switch character', () => {
    const BOOK_A_ENTRIES = [
        {
            key: ['oakwood', 'oak-grove'],
            comment: 'ash-private-lore',
            content: 'OAKWOOD_LORE: Ash learned to read tide-charts at her aunt\'s oakwood cottage, where the gulls always nested over the eastern window.',
            order: 100,
        },
    ];

    const BOOK_B_ENTRIES = [
        {
            key: ['stonepath', 'stone-path'],
            comment: 'rhonin-private-lore',
            content: 'STONEPATH_LORE: Rhonin walks the stonepath each dawn to count the herring traps along the inner cove, never trusting the count to apprentices.',
            order: 100,
        },
    ];

    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'worldinfo/char-bind-switch' });
        mock = await startMockLLM({
            scriptedReplies: Array.from({ length: 10 }, (_, i) =>
                `*A measured reply, eyes on the horizon.* Acknowledged (${i + 1}).`,
            ),
        });
        server = await startServer({ scope, batchKey: 'worldinfo', scenarioId: 'char-bind-switch' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        scrubPresetPrompts(server.dataRoot);

        const bookA = writeWorldBook({ dataRoot: server.dataRoot, name: 'ash-private-book', entries: BOOK_A_ENTRIES });
        const bookB = writeWorldBook({ dataRoot: server.dataRoot, name: 'rhonin-private-book', entries: BOOK_B_ENTRIES });

        writeCharacterWithBinding({
            dataRoot: server.dataRoot,
            avatarFile: 'ash-cartographer.png',
            name: 'Ash Cartographer',
            worldBook: bookA,
        });
        writeCharacterWithBinding({
            dataRoot: server.dataRoot,
            avatarFile: 'rhonin-warden.png',
            name: 'Rhonin Warden',
            worldBook: bookB,
            extras: {
                description: 'A coastal warden in his late forties. Greying beard, deliberate movements, never raises his voice. Charges the morning herring count himself.',
                personality: 'Quiet, exacting, generous with rules and stingy with praise.',
                scenario: 'You meet Rhonin at the cove gate where he is examining the night\'s trap-lines.',
                first_mes: '*Rhonin straightens from the trap-rope, salt on his sleeves.* "Early. Walk with me along the stonepath — the inner cove was unsettled at the third bell."',
            },
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    async function expectWorldButtonBound(page, expectedBookName) {
        await page.waitForFunction(() => {
            const btn = document.querySelector('#world_button');
            return btn && btn.classList.contains('world_set');
        }, { timeout: 10_000 }).catch(() => { throw new Error(`#world_button did not gain .world_set after binding to ${expectedBookName}`); });
    }

    async function openListAndSelect(page, name) {
        await page.evaluate(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            if (i && i.classList.contains('closedIcon')) {
                (i.closest('.drawer-toggle') || i).click();
            }
        });
        await page.locator('#right-nav-panel').waitFor({ state: 'visible', timeout: 10_000 });
        const isEditorShown = await page.evaluate(() => {
            const block = document.querySelector('#rm_ch_create_block');
            return block && window.getComputedStyle(block).display !== 'none';
        });
        if (isEditorShown) {
            await page.locator('#rm_button_characters').click();
            await page.locator('#rm_print_characters_block').waitFor({ state: 'visible', timeout: 10_000 });
        }
        await selectCharacterByName(page, name);
    }

    test('each character pulls only its own bound book', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        await openListAndSelect(page, 'Ash Cartographer');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'ash-private-book';
        }, { timeout: 10_000 });
        await expectWorldButtonBound(page, 'ash-private-book');
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        const ashBody = await sendAndCaptureBody(page, mock, 'The oakwood is restless tonight; the gulls are silent.');
        expect(ashBody).toContain('OAKWOOD_LORE');
        expect(ashBody).not.toContain('STONEPATH_LORE');

        await openListAndSelect(page, 'Rhonin Warden');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'rhonin-private-book';
        }, { timeout: 10_000 });
        await expectWorldButtonBound(page, 'rhonin-private-book');
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        const rhoninBody = await sendAndCaptureBody(page, mock, 'The stonepath narrows past the mill at the third bend.');
        expect(rhoninBody).toContain('STONEPATH_LORE');
        expect(rhoninBody).not.toContain('OAKWOOD_LORE');
    });

    test('bindings persist across server restart', async ({ page }) => {
        await server.restart();
        await awaitMainUI(page, server.baseURL);

        await openListAndSelect(page, 'Ash Cartographer');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'ash-private-book';
        }, { timeout: 10_000 });
        await expectWorldButtonBound(page, 'ash-private-book');
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        const ashBody = await sendAndCaptureBody(page, mock, 'The oakwood cottage still stands on the eastern bluff.');
        expect(ashBody).toContain('OAKWOOD_LORE');
        expect(ashBody).not.toContain('STONEPATH_LORE');

        await openListAndSelect(page, 'Rhonin Warden');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'rhonin-private-book';
        }, { timeout: 10_000 });
        await expectWorldButtonBound(page, 'rhonin-private-book');
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        const rhoninBody = await sendAndCaptureBody(page, mock, 'Two of the stonepath traps showed broken lines this dawn.');
        expect(rhoninBody).toContain('STONEPATH_LORE');
        expect(rhoninBody).not.toContain('OAKWOOD_LORE');
    });
});

test.describe.serial('#28 — Chat lore binding follows the chat, not the character', () => {
    const CHAT_LORE_ENTRIES = [
        {
            key: ['harbor', 'harbour'],
            comment: 'chat-bound-harbor',
            content: 'CHAT_HARBOR_LORE: This is a chat-only secret: the harbor watch passes a coded knock against the lantern post when the tide reverses unexpectedly.',
            order: 100,
        },
    ];

    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'worldinfo/chat-lore' });
        mock = await startMockLLM({
            scriptedReplies: Array.from({ length: 16 }, (_, i) =>
                `*A patient reply, watching the water.* Acknowledged turn ${i + 1}.`,
            ),
        });
        server = await startServer({ scope, batchKey: 'worldinfo', scenarioId: 'chat-lore' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        scrubPresetPrompts(server.dataRoot);

        writeWorldBook({ dataRoot: server.dataRoot, name: 'harbor-chat-lore', entries: CHAT_LORE_ENTRIES });
        writeCharacterWithBinding({
            dataRoot: server.dataRoot,
            avatarFile: 'ash-unbound.png',
            name: 'Ash Unbound',
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    async function reopenRightNav(page) {
        await page.evaluate(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            if (i && i.classList.contains('closedIcon')) {
                (i.closest('.drawer-toggle') || i).click();
            }
        });
        await page.waitForFunction(() => {
            const block = document.querySelector('#rm_ch_create_block');
            return block && window.getComputedStyle(block).display !== 'none';
        }, { timeout: 10_000 });
    }

    async function closeRightNavIfOpen(page) {
        await page.evaluate(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            if (i && i.classList.contains('openIcon')) {
                (i.closest('.drawer-toggle') || i).click();
            }
        });
        await page.waitForFunction(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            return i && i.classList.contains('closedIcon');
        }, { timeout: 5000 }).catch(() => {});
    }

    async function bindChatLorebook(page, bookName) {
        const btn = page.locator('.form_create_bottom_buttons_block .chat_lorebook_button').first();
        await btn.waitFor({ state: 'visible', timeout: 5000 });
        await btn.click();
        const popup = page.locator('dialog[open]:not([opening])', { has: page.locator('.chat_world_info_selector') }).last();
        await expect(popup).toBeVisible({ timeout: 5000 });
        await selectLukerOption(page, popup.locator('.chat_world_info_selector'), { label: bookName });
        await expect(popup.locator(`.luker-chat-lorebook-row[data-world-name="${bookName}"]`)).toBeVisible({ timeout: 5000 });
        await popup.locator('.popup-button-close').first().click();
        await expect(popup).toHaveCount(0, { timeout: 10_000 });
        await page.waitForFunction((wanted) => {
            const ctx = window.Luker?.getContext?.();
            const wi = ctx?.chatMetadata?.world_info;
            if (!wi) return false;
            if (Array.isArray(wi)) return wi.includes(wanted);
            return wi === wanted;
        }, bookName, { timeout: 10_000 });
    }

    async function startNewChatViaUI(page) {
        await openOptionsAndClick(page, 'option_start_new_chat');
        const popup = page.locator('.popup:visible').last();
        await popup.waitFor({ state: 'visible', timeout: 5000 });
        await popup.locator('.popup-button-ok').first().click();
        await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 0;
        }, { timeout: 10_000 });
    }

    async function openChatByName(page, chatFileName) {
        await openOptionsAndClick(page, 'option_select_chat');
        await page.locator(`#select_chat_div .select_chat_block[file_name="${chatFileName}.jsonl"], #select_chat_div .select_chat_block[file_name="${chatFileName}"]`).first().waitFor({ state: 'visible', timeout: 10_000 });
        await page.locator(`#select_chat_div .select_chat_block[file_name="${chatFileName}.jsonl"], #select_chat_div .select_chat_block[file_name="${chatFileName}"]`).first().click();
        await page.waitForFunction((wanted) => {
            const ctx = window.Luker.getContext();
            return ctx.getCurrentChatId?.() === wanted;
        }, chatFileName, { timeout: 10_000 });
    }

    test('chat lore detaches on new chat and reattaches on chat reopen', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Unbound');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            return (typeof id === 'number' || typeof id === 'string') && Array.isArray(ctx.chat);
        }, { timeout: 10_000 });
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        await reopenRightNav(page);
        await bindChatLorebook(page, 'harbor-chat-lore');
        const firstChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
        expect(firstChatId, 'should have a current chat id after binding').toBeTruthy();

        await closeRightNavIfOpen(page);

        const bodyWithLore = await sendAndCaptureBody(page, mock, 'I just checked the harbor — the lantern post is unlit at the second bell.');
        expect(bodyWithLore).toContain('CHAT_HARBOR_LORE');

        await startNewChatViaUI(page);
        await page.waitForFunction(() => {
            const wi = window.Luker?.getContext?.().chatMetadata?.world_info;
            return !wi || (Array.isArray(wi) && wi.length === 0);
        }, { timeout: 10_000 });

        const newChatBody = await sendAndCaptureBody(page, mock, 'The harbor was calm tonight — gulls quiet, no signs of trouble.');
        expect(newChatBody, 'new chat should not inherit the previous chat\'s lore').not.toContain('CHAT_HARBOR_LORE');

        await openChatByName(page, firstChatId);
        await page.waitForFunction((wanted) => {
            const ctx = window.Luker?.getContext?.();
            const wi = ctx?.chatMetadata?.world_info;
            if (ctx?.getCurrentChatId?.() !== wanted) return false;
            if (Array.isArray(wi)) return wi.includes('harbor-chat-lore');
            return wi === 'harbor-chat-lore';
        }, firstChatId, { timeout: 10_000 });

        const reopenBody = await sendAndCaptureBody(page, mock, 'Looking back at the harbor again — what about the knock signal?');
        expect(reopenBody, 'chat lore should reattach when the original chat is reopened').toContain('CHAT_HARBOR_LORE');
    });

    test('chat lore binding survives server restart', async ({ page }) => {
        await server.restart();
        await awaitMainUI(page, server.baseURL);

        await selectCharacterByName(page, 'Ash Unbound');

        await page.waitForFunction(() => {
            const wi = window.Luker?.getContext?.().chatMetadata?.world_info;
            if (!wi) return false;
            if (Array.isArray(wi)) return wi.includes('harbor-chat-lore');
            return wi === 'harbor-chat-lore';
        }, { timeout: 15_000 });

        const body = await sendAndCaptureBody(page, mock, 'Returning to the harbor after the rebuild — the knock should still hold.');
        expect(body).toContain('CHAT_HARBOR_LORE');
    });
});

test.describe.serial('#31 — Recursive activation boundaries', () => {
    const RECURSION_ENTRIES = [
        {
            key: ['ocean'],
            comment: 'A-ocean-entry',
            content: 'RECURSION_A: The ocean off Bryn turns black on tide nights when the harbor bell rings hollow.',
            order: 100,
        },
        {
            key: ['tide'],
            comment: 'B-tide-entry',
            content: 'RECURSION_B: Tides in the eastern bay run a 19-day cycle; mariners track them by the carving on the harbor post.',
            order: 110,
        },
        {
            key: ['lantern'],
            comment: 'C-lantern-entry',
            content: 'RECURSION_C: Lantern oil for the Bryn light is rationed to one cask per fortnight.',
            order: 120,
        },
    ];

    const CYCLE_ENTRIES = [
        {
            key: ['alpha'],
            comment: 'cycle-alpha',
            content: 'CYCLE_ALPHA: Alpha leads to beta, the chart says.',
            order: 100,
        },
        {
            key: ['beta'],
            comment: 'cycle-beta',
            content: 'CYCLE_BETA: Beta leads to alpha, the chart says.',
            order: 110,
        },
    ];

    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'worldinfo/recursion-bounds' });
        mock = await startMockLLM({
            scriptedReplies: Array.from({ length: 12 }, (_, i) =>
                `*A reply, mapping winds against the dark.* Acknowledged (${i + 1}).`,
            ),
        });
        server = await startServer({ scope, batchKey: 'worldinfo', scenarioId: 'recursion-bounds' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        scrubPresetPrompts(server.dataRoot);

        writeWorldBook({ dataRoot: server.dataRoot, name: 'recursion-chain-book', entries: RECURSION_ENTRIES });
        writeWorldBook({ dataRoot: server.dataRoot, name: 'recursion-cycle-book', entries: CYCLE_ENTRIES });

        writeCharacterWithBinding({
            dataRoot: server.dataRoot,
            avatarFile: 'ash-recursion.png',
            name: 'Ash Recursion',
            worldBook: 'recursion-chain-book',
        });
        writeCharacterWithBinding({
            dataRoot: server.dataRoot,
            avatarFile: 'ash-cycle.png',
            name: 'Ash Cycle',
            worldBook: 'recursion-cycle-book',
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    async function settleFirstMes(page) {
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});
    }

    async function openWIActivationSettings(page) {
        await openWorldInfoDrawer(page);
        await page.waitForFunction(() => !!document.querySelector('#world_info_recursive'), { timeout: 5000 });
        await page.evaluate(() => {
            const recursive = document.querySelector('#world_info_recursive');
            if (!recursive) return;
            const drawerContent = recursive.closest('.inline-drawer-content');
            if (drawerContent && window.getComputedStyle(drawerContent).display === 'none') {
                const drawer = drawerContent.closest('.inline-drawer');
                const header = drawer?.querySelector('.inline-drawer-toggle');
                header?.click();
            }
        });
        await page.waitForFunction(() => {
            const recursive = document.querySelector('#world_info_recursive');
            if (!recursive) return false;
            const drawerContent = recursive.closest('.inline-drawer-content');
            return drawerContent && window.getComputedStyle(drawerContent).display !== 'none';
        }, { timeout: 5000 });
    }

    async function setRecursive(page, value) {
        const cb = page.locator('#world_info_recursive');
        if (value) await cb.check();
        else await cb.uncheck();
        await page.evaluate(() => {
            const el = document.querySelector('#world_info_recursive');
            el?.dispatchEvent(new Event('input', { bubbles: true }));
        });
    }

    async function setMaxRecursionSteps(page, value) {
        const input = page.locator('#world_info_max_recursion_steps_counter');
        await input.waitFor({ state: 'visible', timeout: 5000 });
        await input.fill(String(value));
        await page.evaluate((val) => {
            const slider = document.querySelector('#world_info_max_recursion_steps');
            const counter = document.querySelector('#world_info_max_recursion_steps_counter');
            if (slider) { slider.value = String(val); slider.dispatchEvent(new Event('input', { bubbles: true })); }
            if (counter) { counter.value = String(val); counter.dispatchEvent(new Event('input', { bubbles: true })); }
        }, value);
    }

    async function closeWIDrawerIfOpen(page) {
        await page.evaluate(() => {
            const i = document.querySelector('#WIDrawerIcon');
            if (i && i.classList.contains('openIcon')) {
                (i.closest('.drawer-toggle') || i).click();
            }
        });
        await page.locator('#world_popup').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    }

    test('recursion on: A → B chain fires both entries', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Recursion');
        await settleFirstMes(page);

        await openWIActivationSettings(page);
        await setRecursive(page, true);
        await setMaxRecursionSteps(page, 0);
        await closeWIDrawerIfOpen(page);

        const body = await sendAndCaptureBody(page, mock, 'I watched the ocean from the cliff path until first light.');
        expect(body, 'A fires off "ocean" key').toContain('RECURSION_A');
        expect(body, 'B should recurse off A\'s content mentioning "tide"').toContain('RECURSION_B');
        expect(body, 'C should NOT fire — no lantern mention in user msg or A/B content').not.toContain('RECURSION_C');
    });

    test('recursion off: A fires but B does not', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Recursion');
        await settleFirstMes(page);

        await openWIActivationSettings(page);
        await setRecursive(page, false);
        await closeWIDrawerIfOpen(page);

        const body = await sendAndCaptureBody(page, mock, 'I watched the ocean again, eyes still on the horizon line.');
        expect(body).toContain('RECURSION_A');
        expect(body, 'B should NOT fire — recursion is off, user msg does not contain "tide"').not.toContain('RECURSION_B');
    });

    test('max_recursion_steps=1 stops the chain after the initial pass', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Recursion');
        await settleFirstMes(page);

        await openWIActivationSettings(page);
        await setRecursive(page, true);
        await setMaxRecursionSteps(page, 1);
        await closeWIDrawerIfOpen(page);

        const body = await sendAndCaptureBody(page, mock, 'I watched the ocean one more time, hoping to spot the southern sails.');
        expect(body).toContain('RECURSION_A');
        expect(body, 'B should NOT recurse when max_recursion_steps=1 gates further recursion').not.toContain('RECURSION_B');
    });

    test('mutual cycle: terminates deterministically with both entries', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Cycle');
        await settleFirstMes(page);

        await openWIActivationSettings(page);
        await setRecursive(page, true);
        await setMaxRecursionSteps(page, 0);
        await closeWIDrawerIfOpen(page);

        const body = await sendAndCaptureBody(page, mock, 'The chart begins at alpha, which is what the keeper said to study first.');
        expect(body).toContain('CYCLE_ALPHA');
        expect(body, 'beta should activate via recursion from alpha\'s content').toContain('CYCLE_BETA');
    });
});

test.describe.serial('#32 — Vectorized WI entries', () => {
    const VECTOR_ENTRIES = [
        {
            key: [],
            comment: 'coastal-navigation',
            content: 'VECTOR_NAV: Coastal navigation in fog relies on rhythmic bell pings from harbor markers; mariners listen for the 4-second cadence to triangulate position.',
            vectorized: true,
            order: 100,
        },
        {
            key: [],
            comment: 'inland-husbandry',
            content: 'VECTOR_FARM: Inland sheep husbandry in the Bryn highlands follows a 9-month grazing rotation tied to the rainfall pattern.',
            vectorized: true,
            order: 110,
        },
        {
            key: ['kelp', 'south reef'],
            comment: 'vectorized-with-keyword',
            content: 'VECTOR_KEYWORD: This vectorized entry also has a primary key — keyword matching should still activate it even though the vectorized flag is set.',
            vectorized: true,
            order: 120,
        },
        {
            key: ['always'],
            comment: 'baseline-keyword',
            content: 'BASELINE_LORE: This baseline lore activates via the keyword "always" and proves the WI pipeline is reaching the prompt.',
            order: 130,
        },
    ];

    let scope;
    let server;
    let mock;
    let embedProfile;

    function seedInitialUserFiles(dataRoot) {
        const userDir = resolve(dataRoot, 'default-user');
        const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
        mkdirSync(openAiPresetsDir, { recursive: true });
        copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
        copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'worldinfo/vectorized' });
        mock = await startMockLLM({
            scriptedReplies: Array.from({ length: 10 }, (_, i) =>
                `*A reply tuned to the wind.* Acknowledged (${i + 1}).`,
            ),
        });

        const dataDir = await scope.directory('vectorized-wi-seed');
        seedInitialUserFiles(dataDir.path);
        markOnboarded({ dataRoot: dataDir.path });
        bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: dataDir.path, baseURL: mock.baseURL });
        embedProfile = bootstrapVectorsBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL });
        scrubPresetPrompts(dataDir.path, 'default-user', { includeCamelCaseExtensionSettings: false });

        writeWorldBook({ dataRoot: dataDir.path, name: 'vector-book', entries: VECTOR_ENTRIES });
        writeCharacterWithBinding({
            dataRoot: dataDir.path,
            avatarFile: 'ash-navigator.png',
            name: 'Ash Navigator',
            worldBook: 'vector-book',
        });

        server = await startServer({
            scope,
            batchKey: 'worldinfo',
            scenarioId: 'vectorized',
            data: dataDir,
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    async function openBookInEditorViaLukerSelect(page, bookName) {
        await openWorldInfoDrawer(page);
        const sel = page.locator('#world_editor_select');
        await sel.waitFor({ state: 'attached', timeout: 5000 });
        await page.waitForFunction((wanted) => {
            const select = document.querySelector('#world_editor_select');
            if (!select) return false;
            return Array.from(select.options).some(o => String(o.textContent || '').trim() === wanted);
        }, bookName, { timeout: 15_000 });

        await selectLukerOption(page, sel, { label: bookName });
        await page.locator('#world_popup_entries_list .world_entry').first().waitFor({ state: 'visible', timeout: 10_000 });
    }

    async function closeWIDrawerIfOpen(page) {
        const openIcon = page.locator('#WIDrawerIcon.openIcon');
        if (await openIcon.count() > 0) {
            await openIcon.click();
        }
        await expect(page.locator('#world_popup')).toBeHidden({ timeout: 5000 });
    }

    async function openVectorsSettings(page) {
        await openExtensionsDrawer(page);
        await openInlineDrawer(page, 'vectors_container');
        await expect(page.locator('#vectors_enabled_world_info')).toBeVisible({ timeout: 10_000 });
    }

    async function enableVectorsWI(page) {
        const embedSelect = page.locator('#vectors_embedding_profile');
        await expect(embedSelect).toBeVisible({ timeout: 10_000 });
        await embedSelect.selectOption(embedProfile.profileId);

        const thresholdInput = page.locator('#vectors_score_threshold');
        await expect(thresholdInput).toBeVisible({ timeout: 10_000 });
        await thresholdInput.fill('0.2');

        const wiToggle = page.locator('#vectors_enabled_world_info');
        await wiToggle.check();
        await expect(wiToggle).toBeChecked();
    }

    test('vectorized entries expose the flag in the editor and remain keyword-active', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Navigator');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'vector-book';
        }, { timeout: 10_000 });
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        await openBookInEditorViaLukerSelect(page, 'vector-book');
        const states = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('#world_popup_entries_list .world_entry'));
            return rows.map(r => {
                const commentEl = r.querySelector('input[name="comment"], textarea[name="comment"]');
                const stateEl = r.querySelector('select[name="entryStateSelector"]');
                return {
                    comment: commentEl?.value || '',
                    state: stateEl?.value || '',
                };
            });
        });
        const byComment = Object.fromEntries(states.map(s => [s.comment, s.state]));
        expect(byComment['coastal-navigation']).toBe('vectorized');
        expect(byComment['inland-husbandry']).toBe('vectorized');
        expect(byComment['vectorized-with-keyword']).toBe('vectorized');
        expect(byComment['baseline-keyword'], 'baseline should be normal, not vectorized').not.toBe('vectorized');

        await closeWIDrawerIfOpen(page);

        const body = await sendAndCaptureBody(page, mock, 'I always think about kelp on the south reef when the bells start ringing.');
        expect(body, 'baseline keyword entry should fire on "always" key').toContain('BASELINE_LORE');
        expect(body, 'vectorized entry with a primary key should activate via keyword path').toContain('VECTOR_KEYWORD');
        expect(body, 'empty-key vectorized entry should NOT inject without vectors extension').not.toContain('VECTOR_NAV');
        expect(body, 'empty-key vectorized entry should NOT inject without vectors extension').not.toContain('VECTOR_FARM');
    });

    test('semantic injection: empty-key vectorized entry near the query injects, distant one does not', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Navigator');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'vector-book';
        }, { timeout: 10_000 });
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        await openVectorsSettings(page);
        await enableVectorsWI(page);
        await closeExtensionsDrawer(page);

        const navBody = await sendAndCaptureBody(
            page,
            mock,
            'Mariners cannot see the harbor markers tonight; tell me how to use the rhythmic pings to navigate through this fog.',
        );
        expect(navBody, 'NAV entry should be force-activated by semantic similarity').toContain('VECTOR_NAV');
        expect(navBody, 'FARM entry should NOT inject when query is about coastal navigation').not.toContain('VECTOR_FARM');
        expect(navBody, 'baseline keyword should NOT inject (no "always" in the query)').not.toContain('BASELINE_LORE');
        expect(navBody, 'VECTOR_KEYWORD should NOT inject (no "kelp"/"south reef" in the query)').not.toContain('VECTOR_KEYWORD');

        const embedCalls = mock.requests.filter(r => r.url.includes('/embeddings'));
        expect(embedCalls.length, 'expected the mock to receive embeddings requests').toBeGreaterThan(0);

        const farmBody = await sendAndCaptureBody(
            page,
            mock,
            'Tell me about inland sheep husbandry — how does the highland grazing rotation align with the rainfall pattern?',
        );
        expect(farmBody, 'FARM entry should inject when query is about inland husbandry').toContain('VECTOR_FARM');
        expect(farmBody, 'NAV entry should NOT inject when query has no coastal-navigation tokens').not.toContain('VECTOR_NAV');
    });

    test('vectorized flag persists on disk through a server restart', async ({ page }) => {
        await server.restart();
        await awaitMainUI(page, server.baseURL);

        await openBookInEditorViaLukerSelect(page, 'vector-book');
        const states = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('#world_popup_entries_list .world_entry'));
            return rows.map(r => {
                const commentEl = r.querySelector('input[name="comment"], textarea[name="comment"]');
                const stateEl = r.querySelector('select[name="entryStateSelector"]');
                return { comment: commentEl?.value || '', state: stateEl?.value || '' };
            });
        });
        const byComment = Object.fromEntries(states.map(s => [s.comment, s.state]));
        expect(byComment['coastal-navigation']).toBe('vectorized');
        expect(byComment['inland-husbandry']).toBe('vectorized');
        expect(byComment['vectorized-with-keyword']).toBe('vectorized');
        expect(byComment['baseline-keyword']).not.toBe('vectorized');
    });
});
