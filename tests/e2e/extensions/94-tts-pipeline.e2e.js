// Case #94 — TTS pipeline fires on real .mes_narrate button click
//
// Spec:
//   1. Register a Stub TTS provider boundary that lets the pipeline complete
//      without an external synthesizer.
//   2. Switch to Stub provider and enable TTS through Workbench → Extensions.
//   3. Map Seraphina to StubVoice through the real Manage voices popup.
//   4. Send a real message + reply.
//   5. Reveal message actions via .extraMesButtonsHint and click .mes_narrate
//      on the assistant reply.
//   6. Assert TTS_JOB_STARTED fires OR generateTts is called.

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, mkdirSync } from 'node:fs';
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

function seedInitialUserFiles(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: [
        '*Ash trims the lantern wick.* "The reef has been restless tonight, but the lantern still holds."',
    ] });

    const dataDir = await scope.directory('94-tts-seed');
    seedInitialUserFiles(dataDir.path);
    markOnboarded({ dataRoot: dataDir.path });
    bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: dataDir.path, baseURL: mock.baseURL });

    server = await startServer({
        scope,
        batchKey: 'extensions',
        scenarioId: '94-tts',
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('#94 — TTS pipeline reaches playback via real .mes_narrate click', () => {
    test.describe.configure({ timeout: 240_000 });

    test('clicking .mes_narrate on assistant reply fires the TTS pipeline (real provider.generateTts call)', async ({ page }) => {
        test.setTimeout(240_000);
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        // Register the external TTS synthesizer stub and passive event counters.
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

        // Open Workbench -> Extensions -> TTS settings.
        const ttsCard = await openExtensionSettingsCard(page, 'tts');

        await setExtensionSettingField(ttsCard, 'currentProvider', 'Stub');
        await page.waitForTimeout(800);

        await setExtensionSettingMaster(ttsCard, true);
        await setExtensionSettingField(ttsCard, 'auto_generation', false);

        // Configure Seraphina -> StubVoice through the visible Manage voices popup.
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

        // Reveal extra message actions on the assistant reply and click .mes_narrate via real UI.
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
    });
});
