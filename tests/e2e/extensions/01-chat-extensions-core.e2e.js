// tests/e2e/extensions/01-chat-extensions-core.e2e.js
//
// Consolidated core chat extensions E2E tests:
//   - Regex pre-process (user input) & post-process (AI output)
//   - Author's Note depth-2 in-chat injection
//   - Quick Reply slash pipeline button click
//   - Translate auto-mode "both" + per-message toggle
//   - Image upload auto-captioning
//   - Native function-call runtime round-trip
//   - Chat file attachment referenced in prompt body

import { test, expect } from '../../harness/playwright.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    openExtensionsDrawer,
    openInlineDrawer,
    openOptionsAndClick,
} from '../_lib/page.js';

async function setupExtensionEnv(scope, { batchKey = 'extensions', scenarioId, scriptedReplies = [], scriptedToolCalls } = {}) {
    const mockOpts = { scriptedReplies };
    if (scriptedToolCalls !== undefined) mockOpts.scriptedToolCalls = scriptedToolCalls;
    const mock = await startMockLLM(mockOpts);
    const server = await startServer({ scope, batchKey, scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return { server, mock };
}

async function createGlobalRegexScript(page, { name, findRegex, replaceString, placements, ephemerality = {} }) {
    await page.locator('#open_regex_editor').click();
    const popup = page.locator('.popup:visible').last();
    await popup.waitFor({ state: 'visible', timeout: 5000 });

    await popup.locator('input.regex_script_name').fill(name);
    await popup.locator('input.find_regex').fill(findRegex);
    await popup.locator('textarea.regex_replace_string').fill(replaceString);
    const allPlacements = popup.locator('input[name="replace_position"]');
    const count = await allPlacements.count();
    for (let i = 0; i < count; i++) {
        const cb = allPlacements.nth(i);
        if (await cb.isChecked()) await cb.uncheck();
    }
    for (const value of placements) {
        await popup.locator(`input[name="replace_position"][value="${value}"]`).check();
    }
    const setBox = async (selector, want) => {
        const cb = popup.locator(selector);
        const checked = await cb.isChecked();
        if (want && !checked) await cb.check();
        else if (!want && checked) await cb.uncheck();
    };
    await setBox('input[name="only_format_display"]', !!ephemerality.markdownOnly);
    await setBox('input[name="only_format_prompt"]', !!ephemerality.promptOnly);
    await setBox('input[name="plugin_request"]', !!ephemerality.pluginOnly);
    await setBox('input[name="plugin_reply"]', !!ephemerality.pluginOnly);
    await setBox('input[name="run_on_edit"]', !!ephemerality.runOnEdit);
    await popup.locator('.popup-button-ok').first().click();
    await popup.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
}

test.describe('Chat extensions core — regex, Authors Note, Quick Reply, Translate, Caption, Tools, and Attachments', () => {
    test('regex: user-input replaces [BR] before send and AI-output transforms reply', async ({ page, resources }) => {
        test.setTimeout(120_000);
        const { server, mock } = await setupExtensionEnv(resources, {
            scenarioId: '89-regex',
            scriptedReplies: [
                '*Ash trims the lantern wick and the lantern flame settles to a steady blue.* "The lantern will hold another hour."',
            ],
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await openExtensionsDrawer(page);
            const regexDrawer = page.locator('#regex_container .inline-drawer').first();
            const regexContent = regexDrawer.locator('> .inline-drawer-content');
            const regexHidden = await regexContent.evaluate(el => {
                if (!el) return true;
                const cs = window.getComputedStyle(el);
                return cs.display === 'none';
            }).catch(() => true);
            if (regexHidden) {
                await regexDrawer.locator('> .inline-drawer-toggle').first().click();
                await regexContent.waitFor({ state: 'visible', timeout: 5000 });
            }

            await createGlobalRegexScript(page, {
                name: 'e2e-pre-br',
                findRegex: '/\\[BR\\]/g',
                replaceString: '<br>',
                placements: [1],
            });

            await createGlobalRegexScript(page, {
                name: 'e2e-post-lantern',
                findRegex: '/lantern/g',
                replaceString: 'LANTERN',
                placements: [2],
            });

            const regexCount = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const r = ctx.extensionSettings?.regex;
                return Array.isArray(r) ? r.length : 0;
            });
            expect(regexCount).toBeGreaterThanOrEqual(2);

            const before = mock.requests.length;

            const userInput = 'I walked the cliff path.[BR]The wind was steady and the lantern still burned.';
            const { text: replyText } = await sendMessageAndAwaitReply(page, userInput);

            const newReqs = mock.requests.slice(before);
            const chatReq = newReqs.find(r => r.url.includes('chat/completions'));
            expect(chatReq, 'mock should have received the user turn').toBeTruthy();
            const payload = JSON.stringify(chatReq.body.messages);
            expect(payload).toMatch(/<br>/);
            expect(payload).not.toMatch(/\[BR\]/);

            expect(replyText).toMatch(/LANTERN/);
            expect(replyText).not.toMatch(/\blantern\b/);
        } finally {
            await mock?.stop();
        }
    });

    test('Authors Note via real inputs injects at configured depth on every turn', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const AN_TEXT = 'AUTHORSNOTE-SENTINEL: keep the lantern trimmed and the chart folded.';
        const { server, mock } = await setupExtensionEnv(resources, {
            scenarioId: '91-authors-note',
            scriptedReplies: [
                '*Ash glances toward the lantern and nods.* "Understood."',
                '*Ash folds the chart corner and waits.* "Go on."',
                '*Ash watches the gull rocks.* "Keep talking."',
                '*Ash squints at the swell.* "I hear you."',
                '*Ash leans on the rail.* "Continue."',
            ],
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await openOptionsAndClick(page, 'option_toggle_AN');
            await page.locator('#floatingPrompt').waitFor({ state: 'visible', timeout: 5000 });

            const noteTextarea = page.locator('#extension_floating_prompt');
            await noteTextarea.waitFor({ state: 'visible', timeout: 10_000 });
            await noteTextarea.scrollIntoViewIfNeeded().catch(() => {});
            await noteTextarea.fill(AN_TEXT);
            await noteTextarea.blur();

            const depthInput = page.locator('#extension_floating_depth');
            await depthInput.scrollIntoViewIfNeeded().catch(() => {});
            await depthInput.fill('2');
            await depthInput.blur();

            const intervalInput = page.locator('#extension_floating_interval');
            await intervalInput.scrollIntoViewIfNeeded().catch(() => {});
            await intervalInput.fill('1');
            await intervalInput.blur();

            const posRadio = page.locator('#extension_floating_position_depth');
            await posRadio.scrollIntoViewIfNeeded().catch(() => {});
            await posRadio.check();

            await page.waitForTimeout(500);

            const md = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    note_prompt: ctx.chatMetadata?.note_prompt,
                    note_depth: ctx.chatMetadata?.note_depth,
                    note_interval: ctx.chatMetadata?.note_interval,
                    note_position: ctx.chatMetadata?.note_position,
                };
            });
            expect(md.note_prompt).toBe(AN_TEXT);
            expect(Number(md.note_depth)).toBe(2);
            expect(Number(md.note_interval)).toBe(1);
            expect(Number(md.note_position)).toBe(1);

            const before = mock.requests.length;

            await sendMessageAndAwaitReply(page, 'I walked the cliff path past the gull rocks.');
            await sendMessageAndAwaitReply(page, 'The tide was settling. I counted three breakers north.');
            await sendMessageAndAwaitReply(page, 'The drifters did not light fires inland.');
            await sendMessageAndAwaitReply(page, 'The chart edge had taken salt-crystal again.');
            const { text: finalReply } = await sendMessageAndAwaitReply(page, 'The lantern wick needs another trimming.');

            expect(finalReply).toBeTruthy();

            const after = mock.requests.slice(before);
            const chatReqs = after.filter(r => r.url.includes('chat/completions'));
            expect(chatReqs.length).toBeGreaterThanOrEqual(5);
            const everyHasSentinel = chatReqs.every(req => {
                const blob = JSON.stringify(req.body.messages || []);
                return blob.includes('AUTHORSNOTE-SENTINEL');
            });
            expect(everyHasSentinel, 'AN with interval=1 should be present on every turn').toBe(true);

            const lastReq = chatReqs[chatReqs.length - 1];
            const msgs = lastReq.body.messages || [];
            const anIdx = msgs.findIndex(m => {
                const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
                return c.includes('AUTHORSNOTE-SENTINEL');
            });
            expect(anIdx).toBeGreaterThan(-1);
            expect(anIdx).toBeGreaterThan(0);
            expect(anIdx).toBeLessThan(msgs.length - 1);

            const lastUserIdx = msgs.findLastIndex?.(m => m.role === 'user') ??
                (() => { for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') return i; return -1; })();
            const lastUserContent = typeof msgs[lastUserIdx].content === 'string'
                ? msgs[lastUserIdx].content
                : JSON.stringify(msgs[lastUserIdx].content);
            expect(lastUserContent).toMatch(/lantern wick/);
        } finally {
            await mock?.stop();
        }
    });

    test('Quick Reply button in #qr--bar runs slash pipeline and triggers reply', async ({ page, resources }) => {
        const { server, mock } = await setupExtensionEnv(resources, {
            scenarioId: '92-quick-reply',
            scriptedReplies: [
                '*Ash sets the brass spyglass on the rail.* "Hello yourself. The reef has been restless tonight."',
            ],
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await page.waitForFunction(() => !!globalThis.quickReplyApi, { timeout: 10_000 });

            await page.evaluate(async () => {
                const api = globalThis.quickReplyApi;
                api.settings.isEnabled = true;
                await api.createSet('e2e-set', { disableSend: false, placeBeforeInput: false, injectInput: false });
                api.createQuickReply('e2e-set', 'Greet', {
                    icon: '',
                    showLabel: true,
                    message: '/send hello world | /trigger',
                    title: 'Send hello world',
                });
                api.addGlobalSet('e2e-set', true);
                await api.settings.save();
            });

            const qrBtn = page.locator('#qr--bar .qr--button', { has: page.locator('.qr--button-label', { hasText: 'Greet' }) }).first();
            await qrBtn.waitFor({ state: 'visible', timeout: 10_000 });

            const replyHandle = page.evaluateHandle(() => new Promise((resolvePromise, reject) => {
                const ctx = window.Luker.getContext();
                const t = setTimeout(() => reject(new Error('reply timeout')), 60_000);
                const off = ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, (id) => {
                    clearTimeout(t);
                    try { ctx.eventSource.removeListener(ctx.eventTypes.MESSAGE_RECEIVED, off); } catch { /* ignore */ }
                    resolvePromise(id);
                });
            }));

            const before = mock.requests.length;

            await qrBtn.click();

            const replyId = await replyHandle.then(h => h.jsonValue());
            expect(typeof replyId === 'number' || typeof replyId === 'string').toBe(true);

            const lastUser = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const u = [...ctx.chat].reverse().find(m => m.is_user);
                return u?.mes || '';
            });
            expect(lastUser).toMatch(/hello world/);

            const newReqs = mock.requests.slice(before);
            const chatReq = newReqs.find(r => r.url.includes('chat/completions'));
            expect(chatReq).toBeTruthy();
            const payload = JSON.stringify(chatReq.body.messages || []);
            expect(payload).toMatch(/hello world/);
        } finally {
            await mock?.stop();
        }
    });

    test('Translate auto-mode "both": zh -> en sent to mock, en -> zh shown via display_text, per-message button toggles', async ({ page, resources }) => {
        test.setTimeout(120_000);
        const ZH_USER_INPUT = '我沿着悬崖小径走过,海风很冷,但灯笼仍然燃烧。';
        const EN_USER_TRANSLATED = 'I walked the cliff path; the wind was cold but the lantern still burned.';
        const EN_REPLY = '*Ash trims the lantern wick and the flame settles.* "The reef has been restless tonight, but the lantern still holds."';
        const ZH_REPLY_TRANSLATED = '*阿什修剪灯芯,火焰稳定下来。*「礁岩今晚不安,但灯笼仍然稳固。」';

        const { server, mock } = await setupExtensionEnv(resources, {
            scenarioId: '93-translate',
            scriptedReplies: [EN_REPLY],
        });
        try {
            await page.route(/\/api\/translate\/google$/, async (route) => {
                const req = route.request();
                const payload = JSON.parse(req.postData() || '{}');
                const text = String(payload.text || '');
                let body;
                if (text === ZH_USER_INPUT) {
                    body = EN_USER_TRANSLATED;
                } else if (text === EN_REPLY) {
                    body = ZH_REPLY_TRANSLATED;
                } else {
                    body = `[t]${text}`;
                }
                await route.fulfill({
                    status: 200,
                    contentType: 'text/plain',
                    body,
                });
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await openExtensionsDrawer(page);
            await openInlineDrawer(page, 'translation_container');

            const provider = page.locator('#translation_provider');
            await provider.waitFor({ state: 'visible', timeout: 10_000 });
            await provider.scrollIntoViewIfNeeded().catch(() => {});
            await provider.selectOption('google');

            const autoMode = page.locator('#translation_auto_mode');
            await autoMode.scrollIntoViewIfNeeded().catch(() => {});
            await autoMode.selectOption('both');

            const target = page.locator('#translation_target_language');
            await target.scrollIntoViewIfNeeded().catch(() => {});
            await target.selectOption('en');

            await page.waitForTimeout(500);

            const persisted = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const t = ctx.extensionSettings?.translate || {};
                return { provider: t.provider, auto_mode: t.auto_mode, target_language: t.target_language };
            });
            expect(persisted.provider).toBe('google');
            expect(persisted.auto_mode).toBe('both');
            expect(persisted.target_language).toBe('en');

            const before = mock.requests.length;

            const { replyId } = await sendMessageAndAwaitReply(page, ZH_USER_INPUT);

            const newReqs = mock.requests.slice(before);
            const chatReq = newReqs.find(r => r.url.includes('chat/completions'));
            expect(chatReq, 'expected mock to receive the user turn').toBeTruthy();
            const payload = JSON.stringify(chatReq.body.messages || []);
            expect(payload).toContain(EN_USER_TRANSLATED);
            expect(payload).not.toContain(ZH_USER_INPUT);

            await page.waitForFunction((id) => {
                const ctx = window.Luker.getContext();
                const m = ctx.chat[id];
                return !!m?.extra?.display_text;
            }, replyId, { timeout: 15_000 });

            const msg = await page.evaluate((id) => {
                const ctx = window.Luker.getContext();
                const m = ctx.chat[id];
                return { mes: m?.mes, displayText: m?.extra?.display_text };
            }, replyId);
            expect(msg.mes).toContain('lantern');
            expect(msg.displayText).toBe(ZH_REPLY_TRANSLATED);

            const mes = page.locator(`.mes[mesid="${replyId}"]`);
            const readDisplayText = () => page.evaluate((id) => window.Luker.getContext().chat[id]?.extra?.display_text || '', replyId);
            await mes.hover();
            await mes.locator('.extraMesButtonsHint').first().click();
            const mesTranslate = mes.locator('.mes_translate').first();
            await mesTranslate.click();
            await expect.poll(readDisplayText).toBe('');
            await expect(mes.locator('.mes_text')).toContainText('lantern');

            await mesTranslate.click();
            await expect.poll(readDisplayText, { timeout: 15_000 }).toBe(ZH_REPLY_TRANSLATED);
        } finally {
            await mock?.stop();
        }
    });

    test('Caption upload into #img_file fires /api/extra/caption and appends captioned user message with PNG media', async ({ page, resources }) => {
        const ONE_PX_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
        const STUB_CAPTION = 'A wind-bitten cartographer\'s spyglass laid across a reef chart, lantern light reflected on the brass.';

        const { server, mock } = await setupExtensionEnv(resources, {
            scenarioId: '96-caption',
            scriptedReplies: [
                '*Ash glances at the picture, then folds the chart.* "Good likeness of the spyglass."',
            ],
        });
        try {
            let captionCalls = 0;
            let lastCaptionPayload = null;
            await page.route(/\/api\/extra\/caption$/, async (route) => {
                captionCalls += 1;
                try { lastCaptionPayload = JSON.parse(route.request().postData() || '{}'); } catch { /* ignore */ }
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ caption: STUB_CAPTION }),
                });
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                ctx.extensionSettings.caption = ctx.extensionSettings.caption || {};
                const cap = ctx.extensionSettings.caption;
                cap.source = 'local';
                cap.refine_mode = false;
                cap.prompt_ask = false;
                cap.show_in_chat = true;
                cap.template = '[{{user}} sends {{char}} a picture that contains: {{caption}}]';
                ctx.saveSettingsDebounced();
            });

            const fileInput = page.locator('#img_file');
            await fileInput.waitFor({ state: 'attached', timeout: 15_000 });

            const chatLenBefore = await page.evaluate(() => window.Luker.getContext().chat.length);

            const pngBytes = Buffer.from(ONE_PX_PNG_BASE64, 'base64');
            await fileInput.setInputFiles({
                name: 'spyglass.png',
                mimeType: 'image/png',
                buffer: pngBytes,
            });

            await page.waitForFunction((targetLen) => {
                const ctx = window.Luker.getContext();
                return ctx.chat.length > targetLen;
            }, chatLenBefore, { timeout: 30_000 });

            expect(captionCalls, 'caption extension must POST to /api/extra/caption').toBeGreaterThan(0);
            expect(lastCaptionPayload?.image, 'payload must include a base64 image field').toBeTruthy();
            expect(typeof lastCaptionPayload.image).toBe('string');

            const tail = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const m = ctx.chat[ctx.chat.length - 1];
                return {
                    isUser: !!m?.is_user,
                    mes: m?.mes,
                    media: Array.isArray(m?.extra?.media)
                        ? m.extra.media.map(x => ({ url: x.url, type: x.type, source: x.source, captioned: !!x.captioned, title: x.title }))
                        : null,
                };
            });
            expect(tail.isUser).toBe(true);
            expect(tail.mes).toContain(STUB_CAPTION);
            expect(tail.media, 'captioned message must carry the uploaded image as media').toBeTruthy();
            expect(tail.media.length).toBeGreaterThan(0);
            expect(tail.media[0].captioned).toBe(true);
            expect(tail.media[0].source).toBe('captioned');

            const fetched = await page.evaluate(async (url) => {
                const r = await fetch(url);
                const buf = await r.arrayBuffer();
                const bytes = new Uint8Array(buf);
                return {
                    ok: r.ok,
                    length: bytes.length,
                    isPng: bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47,
                };
            }, tail.media[0].url);
            expect(fetched.ok).toBe(true);
            expect(fetched.isPng).toBe(true);
            expect(fetched.length).toBeGreaterThan(50);
        } finally {
            await mock?.stop();
        }
    });

    test('function-call runtime: mock returns tool_call -> registered tool runs -> final bubble has "sunny" + "21°C"', async ({ page, resources }) => {
        const TOOL_RESULT = 'sunny, 21°C';
        const { server, mock } = await setupExtensionEnv(resources, {
            scenarioId: '98-tool-call',
            scriptedReplies: [],
            scriptedToolCalls: [],
        });
        try {
            const sp = resolve(server.dataRoot, 'default-user', 'settings.json');
            const s = JSON.parse(readFileSync(sp, 'utf8'));
            s.extension_settings = s.extension_settings || {};
            s.extension_settings.memory_graph = { ...(s.extension_settings.memory_graph || {}), enabled: false };
            writeFileSync(sp, JSON.stringify(s, null, 4));

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await page.evaluate(() => {
                return import('/scripts/openai.js').then(mod => {
                    mod.oai_settings.function_calling = true;
                    mod.oai_settings.custom_prompt_post_processing = '';
                    mod.oai_settings.stream_openai = false;
                    mod.oai_settings.tool_call_recurse_limit = 5;
                    const ctx = window.Luker.getContext();
                    ctx.ToolManager.RECURSE_LIMIT = 5;
                });
            });

            await page.evaluate((toolResult) => {
                const ctx = window.Luker.getContext();
                try { ctx.unregisterFunctionTool('get_weather'); } catch { /* ignore */ }
                ctx.registerFunctionTool({
                    name: 'get_weather',
                    displayName: 'Get Weather',
                    description: 'Returns the current weather for the named city. Use when the user asks about weather.',
                    parameters: {
                        type: 'object',
                        properties: {
                            city: { type: 'string', description: 'City name, e.g. "Bryn-on-Sea".' },
                        },
                        required: ['city'],
                        additionalProperties: false,
                    },
                    action: async ({ city }) => toolResult,
                    formatMessage: ({ city }) => `Checking weather for ${city}...`,
                    shouldRegister: () => true,
                    stealth: false,
                });
            }, TOOL_RESULT);

            const registeredNames = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.ToolManager.tools.map(t => t.toFunctionOpenAI?.().function?.name);
            });
            expect(registeredNames).toContain('get_weather');

            const finalText = '*Ash glances at the lantern and answers without looking up.* "It will be sunny tomorrow — 21°C at midday by the chart\'s reckoning."';
            mock.scriptToolCall({ name: 'get_weather', arguments: { city: 'Bryn-on-Sea' } });
            mock.scriptReply(finalText);

            const chatLenBefore = await page.evaluate(() => window.Luker.getContext().chat.length);
            await sendMessageAndAwaitReply(page, 'What will the weather be tomorrow in Bryn-on-Sea?');

            await page.waitForFunction((targetLen) => {
                const ctx = window.Luker.getContext();
                return ctx.chat.some((m, i) => i > targetLen && !m.is_user && !m.is_system && typeof m.mes === 'string' && m.mes.includes('sunny'));
            }, chatLenBefore, { timeout: 60_000 });

            const chatReqs = mock.requests.filter(r => r.url.includes('chat/completions'));
            expect(chatReqs.length).toBeGreaterThanOrEqual(2);
            const firstReq = chatReqs[chatReqs.length - 2];
            const secondReq = chatReqs[chatReqs.length - 1];
            expect(Array.isArray(firstReq.body.tools)).toBe(true);
            const toolNames = firstReq.body.tools.map(t => t?.function?.name);
            expect(toolNames).toContain('get_weather');
            const secondMsgs = secondReq.body.messages || [];
            const toolMsg = secondMsgs.find(m => m.role === 'tool');
            expect(toolMsg, 'tool result must be appended to the next turn as a role=tool message').toBeTruthy();
            const toolContent = typeof toolMsg.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg.content);
            expect(toolContent).toContain('sunny');
            expect(toolContent).toContain('21°C');

            const renderedTexts = await page.locator('#chat .mes .mes_text').allInnerTexts();
            const finalBubble = [...renderedTexts].reverse().find(t => /sunny/.test(t) && /21/.test(t));
            expect(finalBubble, `expected DOM .mes_text containing sunny + 21°C; saw ${JSON.stringify(renderedTexts.slice(-3))}`).toBeTruthy();
            expect(finalBubble).toContain('sunny');
            expect(finalBubble).toContain('21°C');

            const invocationRecord = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                for (let i = ctx.chat.length - 1; i >= 0; i--) {
                    const m = ctx.chat[i];
                    const inv = Array.isArray(m?.extra?.tool_invocations) ? m.extra.tool_invocations : null;
                    if (inv && inv.length > 0) return inv[0];
                }
                return null;
            });
            expect(invocationRecord, 'a tool_invocations sysmsg should be in chat').toBeTruthy();
            expect(invocationRecord.name).toBe('get_weather');
            expect(String(invocationRecord.result)).toContain('sunny');
            expect(String(invocationRecord.result)).toContain('21°C');
        } finally {
            await mock?.stop();
        }
    });

    test('chat file attachment via paperclip surfaces in the next LLM prompt body', async ({ page, resources }) => {
        const ATTACHMENT_TEXT = [
            'Bryn-headland reef log — 14th of the seventh moon.',
            'Salt-mark drifter skiff: two lanterns spotted three breakers north of the gull rocks.',
            'Tide level: minus seven from the marker stone. Wind: WSW, steady.',
        ].join('\n');

        const { server, mock } = await setupExtensionEnv(resources, {
            batchKey: 'server',
            scenarioId: 'attach',
            scriptedReplies: [
                '*Ash glances over the page you handed her.* "The drifters never light two lanterns by accident. Stay low."',
            ],
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await page.locator('#extensionsMenuButton').click();
            const attachItem = page.locator('#attachFile');
            await attachItem.waitFor({ state: 'visible', timeout: 5000 });
            await attachItem.click();

            const fileInput = page.locator('#file_form_input');
            await fileInput.setInputFiles({
                name: 'reef-log.txt',
                mimeType: 'text/plain',
                buffer: Buffer.from(ATTACHMENT_TEXT, 'utf8'),
            });

            await page.locator('#file_form:not(.displayNone)').waitFor({ state: 'visible', timeout: 10_000 });

            const userText = 'Take a look at this reef log I picked up at the headland.';
            const before = mock.requests.length;
            await sendMessageAndAwaitReply(page, userText);

            const newReq = mock.requests.slice(before).find(r => r.url.includes('chat/completions'));
            expect(newReq, `no chat/completions request observed after send; saw ${mock.requests.slice(before).map(r => r.url).join(',')}`).toBeTruthy();
            const payload = JSON.stringify(newReq.body);
            const referenced = payload.includes('reef-log.txt')
                || payload.includes('Bryn-headland reef log')
                || payload.includes('Salt-mark drifter')
                || /files\/.*reef-log/.test(payload);
            expect(referenced, `prompt body should reference attachment (filename/text/URL). Body snippet: ${payload.slice(0, 800)}`).toBe(true);

            const lastUserFiles = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const last = [...ctx.chat].reverse().find(m => m.is_user);
                return last?.extra?.files || null;
            });
            expect(lastUserFiles, 'sent user message should carry extra.files').toBeTruthy();
            expect(Array.isArray(lastUserFiles)).toBe(true);
            expect(lastUserFiles.length).toBeGreaterThan(0);
            expect(String(lastUserFiles[0]?.name || '')).toBe('reef-log.txt');
        } finally {
            await mock?.stop();
        }
    });
});
