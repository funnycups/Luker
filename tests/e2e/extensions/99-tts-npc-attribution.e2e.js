// Case #99 — TTS NPC attribution: inline quote play → parse → cache → NPC voice
//
// Spec:
//   1. Register a Stub TTS provider boundary that records every
//      generateTts(text, voiceId, voiceMapKey) call.
//   2. Enable TTS + NPC attribution via Workbench → Extensions, select Stub
//      provider, turn off auto_generation, configure [Default Voice] and
//      Seraphina to StubVoice plus pre-add the NPC name through the visible
//      Manage voices popup, and set retry count to 0.
//   3. Real send; the mock replies with straight-quoted dialogue from
//      Seraphina AND Bryn the Harbourmaster.
//   4. Push the attribution tool call to the mock after the background parse
//      settles, then click the NPC quote's visible inline .tts_q_play button.
//   5. Assert stub saw voiceMapKey === 'Bryn the Harbourmaster', voiceMap
//      resolves the NPC through [Default Voice], and the floor-state log on
//      disk carries a commit patching /<reply mesid>.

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
import {
    closeWorkbench,
    openExtensionSettingsCard,
    setExtensionSettingField,
    setExtensionSettingMaster,
} from '../_lib/ui-workbench.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

let server, mock;

const NPC_NAME = 'Bryn the Harbourmaster';
const NPC_QUOTE_TEXT = 'Tie up the lantern lines before the tide turns';

const REPLY_TEXT = `*Seraphina leans on the rail.*
"We will reach the port by dawn," Seraphina says.
${NPC_NAME} calls from the pier, "Tie up the lantern lines before the tide turns."`;

function seedInitialUserFiles(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({
        scriptedReplies: [REPLY_TEXT],
        scriptedToolCalls: [],
    });

    const dataDir = await scope.directory('99-tts-npc-seed');
    seedInitialUserFiles(dataDir.path);
    markOnboarded({ dataRoot: dataDir.path });
    bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: dataDir.path, baseURL: mock.baseURL });

    server = await startServer({
        scope,
        batchKey: 'extensions',
        scenarioId: '99-tts-npc',
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('#99 — TTS NPC attribution end-to-end', () => {
    test.describe.configure({ timeout: 240_000 });

    test('inline play click on NPC quote → parse → cache → NPC voiceMapKey playback', async ({ page }) => {
        test.setTimeout(240_000);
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

        // Open Manage voices popup and configure [Default Voice] + Seraphina -> StubVoice, then add NPC_NAME.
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
    });
});
