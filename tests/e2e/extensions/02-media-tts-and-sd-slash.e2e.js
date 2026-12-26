// tests/e2e/extensions/02-media-tts-and-sd-slash.e2e.js
//
// Consolidated media extension E2E tests:
//   - TTS pipeline playback via real .mes_narrate click
//   - Stable Diffusion /imagine slash command + activity pill & run panel + PNG attachment
//   - TTS NPC attribution inline quote play -> parse -> cache -> NPC voiceMapKey playback

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { appendConnectionProfile, bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import { startSdWebUiMock } from '../_lib/sdMock.js';
import {
    closeWorkbench,
    openExtensionSettingsCard,
    setExtensionSettingField,
    setExtensionSettingMaster,
} from '../_lib/ui-workbench.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function seedInitialUserFiles(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
}

test.describe('Media extensions — TTS pipeline, Stable Diffusion /imagine, and TTS NPC attribution', () => {
    test('clicking .mes_narrate on assistant reply fires the TTS pipeline', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const mock = await startMockLLM({ scriptedReplies: [
            '*Ash trims the lantern wick.* "The reef has been restless tonight, but the lantern still holds."',
        ] });
        try {
            const dataDir = await resources.directory('94-tts-seed');
            seedInitialUserFiles(dataDir.path);
            markOnboarded({ dataRoot: dataDir.path });
            bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: dataDir.path, baseURL: mock.baseURL });

            const server = await startServer({
                scope: resources,
                batchKey: 'extensions',
                scenarioId: '94-tts',
                data: dataDir,
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await page.evaluate(async () => {
                const mod = await import('/scripts/extensions/tts/index.js');
                window.__ttsStub = { generateTtsCalls: 0, getVoiceCalls: 0 };
                window.__ttsEvents = { jobStarted: 0, audioReady: 0 };
                const fakeAudio = new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' });
                class StubTts {
                    settings = {};
                    async loadSettings() {}
                    async onApplyClick() {}
                    async checkReady() { return true; }
                    async onRefreshClick() {}
                    async fetchTtsVoiceObjects() { return [{ name: 'StubVoice', voice_id: 'stub-1' }]; }
                    async getVoice(name) {
                        window.__ttsStub.getVoiceCalls += 1;
                        return { name: name || 'StubVoice', voice_id: 'stub-1' };
                    }
                    async generateTts() {
                        window.__ttsStub.generateTtsCalls += 1;
                        return new Response(fakeAudio, { headers: { 'content-type': 'audio/wav' } });
                    }
                }
                if (typeof mod.registerTtsProvider === 'function') {
                    mod.registerTtsProvider('Stub', StubTts);
                }
                const ctx = window.Luker.getContext();
                ctx.eventSource.on(ctx.eventTypes.TTS_JOB_STARTED, () => { window.__ttsEvents.jobStarted++; });
                ctx.eventSource.on(ctx.eventTypes.TTS_AUDIO_READY, () => { window.__ttsEvents.audioReady++; });
            });

            const ttsCard = await openExtensionSettingsCard(page, 'tts');

            await setExtensionSettingField(ttsCard, 'currentProvider', 'Stub');
            await page.waitForTimeout(800);

            await setExtensionSettingMaster(ttsCard, true);
            await setExtensionSettingField(ttsCard, 'auto_generation', false);

            const manageBtn = ttsCard.locator('.tts_provider_panel .tts_buttons button').filter({
                hasText: /Manage voices|管理语音|管理語音/i,
            }).first();
            await manageBtn.scrollIntoViewIfNeeded();
            await manageBtn.click();

            const seraphinaRow = page.locator('#tts_voicemap_popup .tts_voicemap_block_char').filter({
                has: page.locator('.tts_voicemap_char_name', { hasText: /^Seraphina$/ }),
            }).first();
            await expect(seraphinaRow).toBeVisible({ timeout: 10_000 });
            await seraphinaRow.locator('select').selectOption({ label: 'StubVoice' });

            await page.locator('dialog[open].popup .popup-button-ok').last().click();
            await expect(page.locator('dialog[open] #tts_voicemap_popup')).toHaveCount(0);

            await closeWorkbench(page);

            await sendMessageAndAwaitReply(page, 'Tell me what you read in the reef tonight.');

            const lastMes = page.locator('#chat .mes').last();
            await lastMes.hover();
            await lastMes.locator('.extraMesButtonsHint').first().click();
            const narrateBtn = lastMes.locator('.mes_narrate').first();
            await expect(narrateBtn).toBeVisible({ timeout: 5_000 });
            await narrateBtn.click();

            await page.waitForFunction(() => {
                return (window.__ttsEvents?.jobStarted || 0) > 0
                    || (window.__ttsStub?.generateTtsCalls || 0) > 0;
            }, { timeout: 30_000 }).catch(() => {});

            const evidence = await page.evaluate(() => ({
                jobStarted: window.__ttsEvents?.jobStarted || 0,
                audioReady: window.__ttsEvents?.audioReady || 0,
                generateTtsCalls: window.__ttsStub?.generateTtsCalls || 0,
                getVoiceCalls: window.__ttsStub?.getVoiceCalls || 0,
            }));

            expect(
                evidence.jobStarted > 0 || evidence.generateTtsCalls > 0,
                `TTS pipeline did not reach the playback step. Evidence: ${JSON.stringify(evidence)}`,
            ).toBe(true);
        } finally {
            await mock?.stop();
        }
    });

    test('typing /imagine via send textarea attaches a generated PNG and updates run panel', async ({ page, resources }) => {
        const sdMock = await startSdWebUiMock();
        const mock = await startMockLLM({
            scriptedReplies: [
                '*Ash sets the brass spyglass down to admire the sketch.* "Sharp eye for the gull rocks."',
            ],
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'extensions', scenarioId: '95-stable-diffusion' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.evaluate(() => document.querySelector('#api_button_openai').click());
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await page.evaluate((sdBaseURL) => {
                const ctx = window.Luker.getContext();
                ctx.extensionSettings.sd = ctx.extensionSettings.sd || {};
                const sd = ctx.extensionSettings.sd;
                sd.source = 'auto';
                sd.auto_url = sdBaseURL;
                sd.auto_auth = '';
                sd.steps = 20;
                sd.scale = 7;
                sd.width = 64;
                sd.height = 64;
                sd.sampler = 'DDIM';
                sd.scheduler = 'normal';
                sd.seed = -1;
                sd.model = 'mock-model';
                sd.vae = '';
                sd.command_visible = true;
                sd.free_extend = false;
                sd.restore_faces = false;
                sd.enable_hr = false;
                sd.adetailer_face = false;
                sd.prompt_prefix = '';
                sd.negative_prompt = '';
                ctx.saveSettingsDebounced();
            }, sdMock.baseURL);

            const before = sdMock.requests.length;
            const chatLenBefore = await page.evaluate(() => window.Luker.getContext().chat.length);

            sdMock.setTxt2imgDelayMs(1200);
            mock.setLatencyMs(1200);

            const textarea = page.locator('#send_textarea');
            await textarea.fill('/imagine quiet=false you');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 10_000 });
            await page.locator('#send_but').click();

            const pill = page.locator('#luker-sd-run-panel-pill');
            await expect(pill).toBeVisible({ timeout: 5000 });
            await expect(pill.locator('.activity-pill-label')).toHaveText('Generating prompt');

            await expect(pill.locator('.activity-pill-label')).toHaveText('Generating image', { timeout: 15_000 });
            await pill.click();

            const panel = page.locator('#luker-sd-run-panel');
            await expect(panel).toHaveAttribute('data-state', 'open');
            await expect(panel.locator('[data-round-id="image-job-1"] .round-label')).toContainText('Generation #1');
            await expect(panel.locator('[data-section-id="image-job-1-prompt"] pre')).toContainText('spyglass');
            const resultImage = panel.locator('[data-section-id="image-job-1-image"] img.section-image');
            await expect(resultImage).toBeVisible({ timeout: 15_000 });
            await expect(resultImage).toHaveAttribute('src', /\/user\/images\//);

            await page.waitForFunction((targetLen) => {
                const ctx = window.Luker.getContext();
                return ctx.chat.length > targetLen;
            }, chatLenBefore, { timeout: 60_000 });

            await panel.locator('[data-action="close"]').click();
            await expect(pill).toBeHidden();

            await page.locator('#extensionsMenuButton').click();
            await page.locator('#sd_activity_panel').click();
            await expect(panel).toHaveAttribute('data-state', 'open');
            await panel.locator('[data-action="close"]').click();

            const newSdReqs = sdMock.requests.slice(before);
            const txt2imgCall = newSdReqs.find(r => r.url === '/sdapi/v1/txt2img');
            expect(txt2imgCall, 'mock should have received POST /sdapi/v1/txt2img').toBeTruthy();
            expect(typeof txt2imgCall.body.prompt).toBe('string');
            expect(txt2imgCall.body.prompt).toMatch(/spyglass/);

            const optionsCall = newSdReqs.find(r => r.url === '/sdapi/v1/options');
            expect(optionsCall, 'Luker proxy should probe /sdapi/v1/options before /txt2img').toBeTruthy();

            const tail = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const m = ctx.chat[ctx.chat.length - 1];
                return {
                    name: m?.name,
                    isUser: !!m?.is_user,
                    isSystem: !!m?.is_system,
                    mes: m?.mes,
                    media: Array.isArray(m?.extra?.media) ? m.extra.media.map(x => ({ url: x.url, type: x.type, source: x.source })) : null,
                };
            });

            expect(tail.media, 'new tail message must carry a media attachment').toBeTruthy();
            expect(tail.media.length).toBeGreaterThan(0);
            const att = tail.media[0];
            expect(att.url, 'attachment url must be present').toBeTruthy();
            const fetched = await page.evaluate(async (url) => {
                const r = await fetch(url);
                const buf = await r.arrayBuffer();
                const bytes = new Uint8Array(buf);
                return {
                    ok: r.ok,
                    length: bytes.length,
                    isPng: bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47,
                };
            }, att.url);
            expect(fetched.ok).toBe(true);
            expect(fetched.isPng, 'saved attachment must be a real PNG').toBe(true);
            expect(fetched.length).toBeGreaterThan(50);
        } finally {
            await mock?.stop();
            await sdMock?.stop();
        }
    });

    test('TTS NPC attribution: inline quote play -> parse -> cache -> NPC voiceMapKey playback', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const NPC_NAME = 'Bryn the Harbourmaster';
        const NPC_QUOTE_TEXT = 'Tie up the lantern lines before the tide turns';
        const REPLY_TEXT = `*Seraphina leans on the rail.*
"We will reach the port by dawn," Seraphina says.
${NPC_NAME} calls from the pier, "Tie up the lantern lines before the tide turns."`;

        const mock = await startMockLLM({
            scriptedReplies: [REPLY_TEXT],
            scriptedToolCalls: [],
        });
        try {
            const dataDir = await resources.directory('99-tts-npc-seed');
            seedInitialUserFiles(dataDir.path);
            markOnboarded({ dataRoot: dataDir.path });
            bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: dataDir.path, baseURL: mock.baseURL });

            const server = await startServer({
                scope: resources,
                batchKey: 'extensions',
                scenarioId: '99-tts-npc',
                data: dataDir,
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            await page.evaluate(async () => {
                const mod = await import('/scripts/extensions/tts/index.js');
                window.__ttsStub = { generateTtsCalls: [], getVoiceCalls: [] };
                const fakeAudio = new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' });
                class StubTts {
                    settings = {};
                    async loadSettings() {}
                    async onApplyClick() {}
                    async checkReady() { return true; }
                    async onRefreshClick() {}
                    async fetchTtsVoiceObjects() { return [{ name: 'StubVoice', voice_id: 'stub-1' }]; }
                    async getVoice(name) {
                        window.__ttsStub.getVoiceCalls.push(name);
                        return { name: name || 'StubVoice', voice_id: 'stub-1' };
                    }
                    async generateTts(text, voiceId, voiceMapKey) {
                        window.__ttsStub.generateTtsCalls.push({ text, voiceId, voiceMapKey });
                        return new Response(fakeAudio, { headers: { 'content-type': 'audio/wav' } });
                    }
                }
                mod.registerTtsProvider('Stub', StubTts);
            });

            const ttsCard = await openExtensionSettingsCard(page, 'tts');

            await setExtensionSettingField(ttsCard, 'currentProvider', 'Stub');
            await page.waitForTimeout(800);

            await setExtensionSettingMaster(ttsCard, true);
            await setExtensionSettingField(ttsCard, 'auto_generation', false);
            await setExtensionSettingField(ttsCard, 'npcAttributionEnabled', true, { groupId: 'npc' });

            const manageBtn = ttsCard.locator('.tts_provider_panel .tts_buttons button').filter({
                hasText: /Manage voices|管理语音|管理語音/i,
            }).first();
            await manageBtn.scrollIntoViewIfNeeded();
            await manageBtn.click();

            const defaultVoiceRow = page.locator('#tts_voicemap_popup .tts_voicemap_block_char').filter({
                has: page.locator('.tts_voicemap_char_name', { hasText: /^\[Default Voice\]$/ }),
            }).first();
            await expect(defaultVoiceRow).toBeVisible({ timeout: 10_000 });
            await defaultVoiceRow.locator('select').selectOption({ label: 'StubVoice' });

            const seraphinaRow = page.locator('#tts_voicemap_popup .tts_voicemap_block_char').filter({
                has: page.locator('.tts_voicemap_char_name', { hasText: /^Seraphina$/ }),
            }).first();
            await expect(seraphinaRow).toBeVisible({ timeout: 10_000 });
            await seraphinaRow.locator('select').selectOption({ label: 'StubVoice' });

            const popupInput = page.locator('#tts_voicemap_popup #tts_voicemap_add_name');
            await popupInput.waitFor({ state: 'visible', timeout: 10_000 });
            await popupInput.fill(NPC_NAME);
            await page.locator('#tts_voicemap_popup #tts_voicemap_add').click();

            await page.waitForFunction((npc) => {
                const map = window.Luker.getContext().extensionSettings.tts?.Stub?.voiceMap;
                return !!map && Object.prototype.hasOwnProperty.call(map, npc);
            }, NPC_NAME, { timeout: 10_000 });

            const npcRow = page.locator('#tts_voicemap_popup .tts_voicemap_block_char', { hasText: NPC_NAME }).last();
            await expect(npcRow.locator('.tts_voicemap_npc_tag')).toBeVisible();

            await page.locator('dialog[open].popup .popup-button-ok').last().click();
            await expect(page.locator('dialog[open] #tts_voicemap_popup')).toHaveCount(0);

            await setExtensionSettingField(ttsCard, 'npcAttributionRetryMax', '0', { groupId: 'npc' });
            await closeWorkbench(page);

            const multiVoice = await page.evaluate(() =>
                window.Luker.getContext().extensionSettings.tts.multi_voice_enabled === true);
            expect(multiVoice).toBe(false);

            const { replyId, text: replyText } = await sendMessageAndAwaitReply(page, 'When do we reach the port?');
            expect(replyText).toContain(NPC_QUOTE_TEXT);

            const lastMesId = Number(await page.locator('#chat .mes:last-child').getAttribute('mesid'));
            expect(lastMesId).toBe(replyId);

            const buttons = page.locator(`.mes[mesid="${lastMesId}"] .mes_text q .tts_q_play`);
            await buttons.first().waitFor({ state: 'visible', timeout: 15_000 });
            await expect(buttons).toHaveCount(2);

            const attributionReqCount = () => mock.requests.filter(r =>
                Array.isArray(r.body?.tools)
                && r.body.tools.some(t => t?.function?.name === 'report_dialogue_attribution')).length;
            await expect.poll(attributionReqCount, {
                message: 'render-triggered attribution parse should hit the LLM after the reply lands',
                timeout: 20_000,
            }).toBeGreaterThanOrEqual(1);
            let prevCount = -1;
            for (let i = 0; i < 20; i++) {
                const n = attributionReqCount();
                if (n > 0 && n === prevCount) break;
                prevCount = n;
                await page.waitForTimeout(1_500);
            }
            expect(attributionReqCount()).toBeGreaterThanOrEqual(1);

            const attributionRequest = mock.requests.find(r =>
                Array.isArray(r.body?.tools)
                && r.body.tools.some(t => t?.function?.name === 'report_dialogue_attribution'));
            expect(JSON.stringify(attributionRequest.body)).toContain(NPC_NAME);

            mock.scriptToolCall({
                name: 'report_dialogue_attribution',
                arguments: {
                    segments: [
                        { quote_text: 'We will reach the port by dawn', speaker: 'Seraphina' },
                        { quote_text: NPC_QUOTE_TEXT, speaker: NPC_NAME },
                    ],
                },
            });

            const npcPlayButton = page.locator(`.mes[mesid="${lastMesId}"] .mes_text q .tts_q_play`).nth(1);
            await npcPlayButton.scrollIntoViewIfNeeded();
            await npcPlayButton.click();

            await page.waitForFunction(() => (window.__ttsStub?.generateTtsCalls?.length || 0) > 0, { timeout: 30_000 });
            const firstCall = await page.evaluate(() => window.__ttsStub.generateTtsCalls[0]);
            expect(firstCall.voiceMapKey).toBe(NPC_NAME);
            expect(firstCall.text).toContain('Tie up the lantern lines');

            await page.waitForFunction((npc) => {
                const map = window.Luker.getContext().extensionSettings.tts?.Stub?.voiceMap;
                return !!map && Object.prototype.hasOwnProperty.call(map, npc);
            }, NPC_NAME, { timeout: 10_000 });
            const npcVoiceValue = await page.evaluate((npc) =>
                window.Luker.getContext().extensionSettings.tts.Stub.voiceMap[npc], NPC_NAME);
            expect(npcVoiceValue).toBe('[Default Voice]');

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters[ctx.characterId].avatar.replace(/\.png$/, '');
            });
            const chatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            const sidecarPath = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder, `${chatId}.luker-state.tts__floor_log.json`);
            expect(existsSync(sidecarPath), `expected TTS floor-state log at ${sidecarPath}`).toBe(true);
            const log = JSON.parse(readFileSync(sidecarPath, 'utf8'));
            expect(Array.isArray(log.commits) && log.commits.length > 0).toBe(true);
            expect(
                log.commits.some(c => Array.isArray(c.patches)
                    && c.patches.some(p => p.op === 'add' && p.path === `/${lastMesId}`)),
                `expected a commit patching /${lastMesId}; log was ${JSON.stringify(log).slice(0, 400)}`,
            ).toBe(true);
        } finally {
            await mock?.stop();
        }
    });
});
