// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #92 — Director per-generation read-only preset override & same-chat CHAT_CHANGED resilience.
//
// Verifies two coupled fixes end-to-end:
//   1. Director mode composes its clean story context via Generate()'s read-only
//      `llmPresetOverride` without touching global `oai_settings`, without adding
//      a synthetic option to `#settings_preset_openai`, without showing an
//      unsaved-changes popup, and without emitting PRESET_CHANGED /
//      OAI_PRESET_CHANGED_*.
//   2. Same-chat CHAT_CHANGED broadcasts (e.g. reloadCurrentChat or third-party
//      regex rerender scripts) during an active director run do NOT abort the
//      run with "chat changed", while a genuine switch to another chat/character
//      still aborts cleanly.

import { test, expect } from '../../harness/playwright.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    bootstrapCustomBackend,
    appendConnectionProfile,
    markOnboarded,
    writePreset,
} from '../_lib/fixtures.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    sendMessageViaUI,
} from '../_lib/page.js';
import { installMinimalDirectorProfile } from '../_lib/ui-orchestrator.js';
import { selectPresetByName } from '../preset/_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DEFAULT_SEED_PATH = resolve(REPO_ROOT, 'default/content/presets/openai/Default.json');

const CHAR_A = 'Iris the Archivist';
const CHAR_A_AVATAR = 'iris-archivist.png';
const CHAR_B = 'Bram the Watchman';
const CHAR_B_AVATAR = 'bram-watchman.png';
const USER_PRESET_NAME = 'UserActiveGlobalPreset';
const USER_LEAK_MARKER = 'USER_GLOBAL_MAIN_PROMPT_MUST_NOT_LEAK_TO_DIRECTOR';
const QUIET_OVERRIDE_MARKER = 'PER_CALL_QUIET_OVERRIDE_SYSTEM_MARKER';

let server;
let mock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({});
    server = await startServer({
        scope,
        batchKey: 'orchestrator',
        scenarioId: '92-director-preset-override-and-same-chat-reload',
        extraConfig: { storage: { mode: 'fs' } },
    });

    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

    const seed = JSON.parse(readFileSync(DEFAULT_SEED_PATH, 'utf8'));
    const customPrompts = structuredClone(seed.prompts).map((entry) => (
        entry?.identifier === 'main'
            ? { ...entry, content: USER_LEAK_MARKER }
            : entry
    ));

    writePreset({
        dataRoot: server.dataRoot,
        name: USER_PRESET_NAME,
        overrides: {
            temperature: 0.42,
            prompts: customPrompts,
            prompt_order: seed.prompt_order,
        },
    });

    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: CHAR_A_AVATAR,
        overrides: {
            name: CHAR_A,
            description: 'Archivist of the southern tower.',
            first_mes: 'The lamps in the archive are already lit.',
        },
    });
    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: CHAR_B_AVATAR,
        overrides: {
            name: CHAR_B,
            description: 'Watchman at the northern gate.',
            first_mes: 'Snow is falling across the courtyard.',
        },
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe.configure({ mode: 'serial' });

test.describe('#92 — director read-only preset override & same-chat CHAT_CHANGED guard', () => {
    test('director composes with clean override without preset events, unsaved popup, or abort on same-chat CHAT_CHANGED', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_A);
        await selectPresetByName(page, USER_PRESET_NAME);

        await expect
            .poll(async () => page.evaluate(() => window.Luker.getContext().chatCompletionSettings?.preset_settings_openai), { timeout: 10_000 })
            .toBe(USER_PRESET_NAME);

        // Introduce an intentional UNSAVED edit on the user's active global preset.
        await page.evaluate(() => {
            const el = document.getElementById('temp_openai');
            if (el) {
                el.value = '0.63';
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            }
        });

        await installMinimalDirectorProfile(page, {
            mainSystemPrompt: 'You are the clean director. Write the reply and finalize.',
        });

        // Observe preset events, popup calls, and simulate a third-party listener
        // that re-emits same-chat CHAT_CHANGED whenever PRESET_CHANGED fires.
        await page.evaluate(async () => {
            const ctx = window.Luker.getContext();
            window.__e2e92 = {
                oaiBefore: 0,
                oaiAfter: 0,
                presetChanged: [],
                popups: [],
            };
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_BEFORE, () => {
                window.__e2e92.oaiBefore += 1;
            });
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_AFTER, () => {
                window.__e2e92.oaiAfter += 1;
            });
            ctx.eventSource.on(ctx.eventTypes.PRESET_CHANGED, (payload) => {
                window.__e2e92.presetChanged.push(payload?.name || '');
                setTimeout(() => {
                    void ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, ctx.getCurrentChatId());
                }, 50);
            });

            const popupModule = await import('/scripts/popup.js');
            const origShow = popupModule.Popup.prototype.show;
            popupModule.Popup.prototype.show = function patchedShow() {
                const raw = (typeof this.content === 'string')
                    ? this.content
                    : (this?.content?.textContent ?? this?.dlg?.textContent ?? '');
                window.__e2e92.popups.push(String(raw).slice(0, 200));
                return Promise.resolve(0);
            };
            window.__e2e92RestorePopup = () => {
                popupModule.Popup.prototype.show = origShow;
            };
        });

        const beforeSnapshot = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const s = ctx.chatCompletionSettings;
            const optionLabels = Array.from(document.querySelectorAll('#settings_preset_openai option')).map(o => o.textContent);
            return {
                selectValue: String(document.getElementById('settings_preset_openai')?.value ?? ''),
                presetName: String(s.preset_settings_openai ?? ''),
                temp: s.temp_openai,
                mainContent: s.prompts?.find(p => p?.identifier === 'main')?.content ?? '',
                hasSyntheticOption: optionLabels.includes('orchestrator:director-pure'),
            };
        });
        expect(beforeSnapshot.hasSyntheticOption, 'dropdown must not inject orchestrator:director-pure').toBe(false);
        expect(beforeSnapshot.temp).toBeCloseTo(0.63, 2);
        expect(beforeSnapshot.mainContent).toBe(USER_LEAK_MARKER);

        let releaseTurn0;
        let markTurn0Entered;
        const turn0Entered = new Promise(resolveEntered => { markTurn0Entered = resolveEntered; });
        const turn0Gate = new Promise(resolveGate => { releaseTurn0 = resolveGate; });
        const observedMainBodies = [];

        mock.scriptDirectorRun({
            route: async (req) => {
                if (req.role === 'director-main') {
                    observedMainBodies.push(JSON.stringify(req.body?.messages ?? []));
                    if (req.turn === 0) {
                        markTurn0Entered();
                        await turn0Gate;
                        return {
                            tool: 'write_message',
                            arguments: { text: 'Clean reply despite same-chat refresh.', mode: 'replace' },
                        };
                    }
                    return { tool: 'finalize', arguments: {} };
                }
                return null;
            },
        });

        try {
            const replyPromise = sendMessageAndAwaitReply(page, 'Open the archive ledger.', { timeoutMs: 60_000 });

            // Wait until director-main is actively executing, then fire an explicit
            // same-chat CHAT_CHANGED event (as reloadCurrentChat or a regex script does).
            await turn0Entered;
            await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                await ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, ctx.getCurrentChatId());
            });
            releaseTurn0();

            const reply = await replyPromise;
            expect(reply.text).toContain('Clean reply despite same-chat refresh.');
        } finally {
            releaseTurn0?.();
        }

        const afterState = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const s = ctx.chatCompletionSettings;
            return {
                events: window.__e2e92,
                selectValue: String(document.getElementById('settings_preset_openai')?.value ?? ''),
                presetName: String(s.preset_settings_openai ?? ''),
                temp: s.temp_openai,
                mainContent: s.prompts?.find(p => p?.identifier === 'main')?.content ?? '',
            };
        });

        expect(afterState.events.popups, 'no unsaved-preset popup may appear').toHaveLength(0);
        expect(afterState.events.oaiBefore, 'OAI_PRESET_CHANGED_BEFORE must not fire').toBe(0);
        expect(afterState.events.oaiAfter, 'OAI_PRESET_CHANGED_AFTER must not fire').toBe(0);
        expect(afterState.events.presetChanged, 'PRESET_CHANGED must not fire').toEqual([]);
        expect(afterState.selectValue).toBe(beforeSnapshot.selectValue);
        expect(afterState.presetName).toBe(USER_PRESET_NAME);
        expect(afterState.temp).toBeCloseTo(0.63, 2);
        expect(afterState.mainContent).toBe(USER_LEAK_MARKER);

        // Director main agent must have received clean story context without user's main prompt leak
        expect(observedMainBodies.length).toBeGreaterThan(0);
        expect(observedMainBodies[0]).not.toContain(USER_LEAK_MARKER);
    });

    test('Generate dryRun with per-call llmPresetOverride composes isolated prompt without mutating global preset', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_A);
        await selectPresetByName(page, USER_PRESET_NAME);

        await expect
            .poll(async () => page.evaluate(() => window.Luker.getContext().chatCompletionSettings?.preset_settings_openai), { timeout: 10_000 })
            .toBe(USER_PRESET_NAME);

        const result = await page.evaluate(async ({ marker }) => {
            const ctx = window.Luker.getContext();
            let presetEvents = 0;
            const onPreset = () => { presetEvents += 1; };
            ctx.eventSource.on(ctx.eventTypes.PRESET_CHANGED, onPreset);
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_AFTER, onPreset);

            let capturedChat = null;
            const onPromptReady = (payload) => {
                capturedChat = Array.isArray(payload?.chat) ? structuredClone(payload.chat) : null;
            };
            ctx.eventSource.on(ctx.eventTypes.CHAT_COMPLETION_PROMPT_READY, onPromptReady);

            try {
                await ctx.generate('quiet', {
                    quiet_prompt: 'Inspect isolated prompt.',
                    llmPresetOverride: {
                        prompts: [
                            { identifier: 'main', name: 'Main', role: 'system', system_prompt: true, forbid_overrides: true, content: marker },
                            { identifier: 'charPersonality', name: 'Char Personality', system_prompt: true, marker: true },
                            { identifier: 'chatHistory', name: 'Chat History', system_prompt: true, marker: true },
                        ],
                        prompt_order: [
                            {
                                character_id: 100001,
                                order: [
                                    { identifier: 'main', enabled: true },
                                    { identifier: 'charPersonality', enabled: false },
                                    { identifier: 'chatHistory', enabled: true },
                                ],
                            },
                        ],
                    },
                }, true);
            } finally {
                ctx.eventSource.removeListener(ctx.eventTypes.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
                ctx.eventSource.removeListener(ctx.eventTypes.PRESET_CHANGED, onPreset);
                ctx.eventSource.removeListener(ctx.eventTypes.OAI_PRESET_CHANGED_AFTER, onPreset);
            }

            return {
                presetEvents,
                capturedSerialized: JSON.stringify(capturedChat || []),
                globalMainPrompt: ctx.chatCompletionSettings?.prompts?.find(p => p?.identifier === 'main')?.content ?? '',
            };
        }, { marker: QUIET_OVERRIDE_MARKER });

        expect(result.presetEvents).toBe(0);
        expect(result.capturedSerialized).toContain(QUIET_OVERRIDE_MARKER);
        expect(result.capturedSerialized).not.toContain(USER_LEAK_MARKER);
        expect(result.capturedSerialized).not.toContain('Observant, dry-witted');
        expect(result.globalMainPrompt).toBe(USER_LEAK_MARKER);
    });

    test('genuine character switch mid-director-run aborts and clears the active run cleanly', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_A);
        await installMinimalDirectorProfile(page, {
            mainSystemPrompt: 'You are a slow director.',
        });

        let markEntered;
        let releaseSlowTurn;
        const entered = new Promise(r => { markEntered = r; });
        const gate = new Promise(r => { releaseSlowTurn = r; });

        mock.scriptDirectorRun({
            route: async (req) => {
                if (req.role === 'director-main' && req.turn === 0) {
                    markEntered();
                    await gate;
                    return { tool: 'write_message', arguments: { text: 'Should never commit.', mode: 'replace' } };
                }
                return { tool: 'finalize', arguments: {} };
            },
        });

        await sendMessageViaUI(page, 'Start slow director turn.');
        await entered;

        // Subscribe to the run store before switching character so we observe
        // both abort and clear transitions on a genuine character switch.
        await page.evaluate(async () => {
            const storeMod = await import('/scripts/extensions/orchestrator/run-state/store.js');
            window.__e2e92RunEvents = [];
            window.__e2e92Store = storeMod;
            storeMod.subscribe((ev) => {
                const snap = storeMod.getCurrentRun();
                window.__e2e92RunEvents.push({
                    type: ev.type,
                    status: snap?.status ?? ev.status ?? null,
                    error: snap?.error ?? null,
                });
            });
        });

        try {
            // Genuine switch to Character B (accept chat-switch confirm popup if shown)
            const switchPromise = selectCharacterByName(page, CHAR_B);
            const confirmBtn = page.locator('.popup-button-ok').first();
            try {
                await confirmBtn.waitFor({ state: 'visible', timeout: 5_000 });
                await confirmBtn.click();
            } catch {
                // No confirm popup shown; switch proceeded directly.
            }
            await switchPromise;
        } finally {
            releaseSlowTurn?.();
        }

        await expect
            .poll(async () => page.evaluate(() => ({
                activeChar: window.Luker.getContext().characters?.[window.Luker.getContext().characterId]?.name ?? '',
                currentRun: window.__e2e92Store?.getCurrentRun?.() ?? null,
            })), { timeout: 10_000 })
            .toEqual({ activeChar: CHAR_B, currentRun: null });

        const observed = await page.evaluate(() => ({
            events: window.__e2e92RunEvents || [],
            chatTexts: window.Luker.getContext().chat.map(m => m?.mes || ''),
        }));

        expect(
            observed.events.some(e => e.status === 'aborted' || e.type === 'run:cleared'),
            `expected abort or clear event on character switch, got ${JSON.stringify(observed.events)}`,
        ).toBe(true);
        expect(observed.chatTexts.join('\n')).not.toContain('Should never commit.');
    });
});
