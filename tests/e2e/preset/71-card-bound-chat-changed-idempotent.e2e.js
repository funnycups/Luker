// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #71 — Card-bound preset application is idempotent across same-chat
// CHAT_CHANGED / reloadCurrentChat cycles and preserves manual selection.
//
// Reproduces the feedback loop where rebuilding the card-bound <optgroup>
// destroyed the active <option> selection, causing every CHAT_CHANGED event
// to re-select the default slot, re-emit PRESET_CHANGED / OAI_PRESET_CHANGED_AFTER,
// and spam the preset embedded-regex reload toast (which in turn loops forever
// if any PRESET_CHANGED listener triggers a chat refresh emitting CHAT_CHANGED).

import { test, expect } from '../../harness/playwright.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    bootstrapCustomBackend,
    appendConnectionProfile,
    markOnboarded,
    writePreset,
} from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
} from '../_lib/page.js';
import {
    normalizeIterStudioSettings,
    selectPresetByName,
} from './_helpers.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DEFAULT_SEED_PATH = resolve(REPO_ROOT, 'default/content/presets/openai/Default.json');

const GLOBAL_PRESET_NAME = 'Steady Harbor Global';
const GLOBAL_PRESET_TEMP = 0.64;

const CARD_ALPHA_NAME = 'Bound Lantern Alpha';
const CARD_ALPHA_TEMP = 0.29;
const CARD_ALPHA_REGEX_ID = 'rx-lantern-alpha-001';

const CARD_BETA_NAME = 'Bound Lantern Beta';
const CARD_BETA_TEMP = 0.83;

const BOUND_CHAR_NAME = 'Maren the Keeper';
const BOUND_CHAR_AVATAR = 'maren-the-keeper.png';

const PLAIN_CHAR_NAME = 'Orin the Boatman';
const PLAIN_CHAR_AVATAR = 'orin-the-boatman.png';

let server;
let mock;

function makeRegexScript(id, scriptName, findRegex, replaceString) {
    return {
        id,
        scriptName,
        findRegex,
        replaceString,
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
    };
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({});
    server = await startServer({
        scope,
        batchKey: 'preset',
        scenarioId: 'card-bound-chat-changed-idempotent',
        extraConfig: { storage: { mode: 'fs' } },
    });

    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, stream: false });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

    const seed = JSON.parse(readFileSync(DEFAULT_SEED_PATH, 'utf8'));

    writePreset({
        dataRoot: server.dataRoot,
        name: GLOBAL_PRESET_NAME,
        overrides: {
            temperature: GLOBAL_PRESET_TEMP,
        },
    });

    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: BOUND_CHAR_AVATAR,
        overrides: {
            name: BOUND_CHAR_NAME,
            extensions: {
                luker: {
                    chat_completion_preset: {
                        presets: [
                            {
                                name: CARD_ALPHA_NAME,
                                preset: {
                                    temperature: CARD_ALPHA_TEMP,
                                    prompts: seed.prompts,
                                    prompt_order: seed.prompt_order,
                                    extensions: {
                                        regex_scripts: [
                                            makeRegexScript(CARD_ALPHA_REGEX_ID, 'Lantern Alpha Rule', 'lantern', 'beacon'),
                                        ],
                                    },
                                },
                            },
                            {
                                name: CARD_BETA_NAME,
                                preset: {
                                    temperature: CARD_BETA_TEMP,
                                    prompts: seed.prompts,
                                    prompt_order: seed.prompt_order,
                                    extensions: {
                                        regex_scripts: [],
                                    },
                                },
                            },
                        ],
                        defaultPresetName: CARD_ALPHA_NAME,
                    },
                },
            },
        },
    });

    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: PLAIN_CHAR_AVATAR,
        overrides: {
            name: PLAIN_CHAR_NAME,
        },
    });

    normalizeIterStudioSettings(server.dataRoot);

    const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.extension_settings = settings.extension_settings || {};
    settings.extension_settings.preset_allowed_regex = {
        openai: [`character::${encodeURIComponent(BOUND_CHAR_AVATAR)}::${encodeURIComponent(CARD_ALPHA_NAME)}`],
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe.configure({ mode: 'serial' });

test.describe('#71 — card-bound preset idempotency across CHAT_CHANGED and same-chat reload', () => {
    test('does not re-emit PRESET_CHANGED or loop when CHAT_CHANGED fires on the same chat', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        // Start from a known global preset.
        await selectPresetByName(page, GLOBAL_PRESET_NAME);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(GLOBAL_PRESET_TEMP, 5);

        // Attach observers for PRESET_CHANGED / OAI_PRESET_CHANGED_AFTER and a
        // bounded listener that simulates an extension emitting CHAT_CHANGED on
        // PRESET_CHANGED (the exact trigger mechanism for the feedback loop).
        await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            window.__presetEvents = {
                presetChanged: [],
                oaiAfter: 0,
                chatChangedFromListener: 0,
                chatChangedSettled: 0,
            };
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_AFTER, () => {
                window.__presetEvents.oaiAfter += 1;
            });
            ctx.eventSource.on(ctx.eventTypes.PRESET_CHANGED, (payload) => {
                window.__presetEvents.presetChanged.push(payload?.name || '');
                if (window.__presetEvents.chatChangedFromListener < 6) {
                    window.__presetEvents.chatChangedFromListener += 1;
                    setTimeout(async () => {
                        await ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, ctx.getCurrentChatId());
                        window.__presetEvents.chatChangedSettled += 1;
                    }, 50);
                }
            });
        });

        // Entering the character applies the default card-bound preset once.
        await selectCharacterByName(page, BOUND_CHAR_NAME);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(CARD_ALPHA_TEMP, 5);

        // Wait for the simulated listener's CHAT_CHANGED round-trip to settle,
        // then give any erroneous feedback loop time to spin.
        await page.waitForFunction(() => window.__presetEvents.chatChangedSettled >= 1, { timeout: 10_000 });
        await page.evaluate(() => new Promise(resolveDelay => setTimeout(resolveDelay, 300)));

        const afterOpen = await page.evaluate(() => ({
            presetChanged: window.__presetEvents.presetChanged.slice(),
            oaiAfter: window.__presetEvents.oaiAfter,
            chatChangedFromListener: window.__presetEvents.chatChangedFromListener,
            active: window.__characterBoundPresetState.active,
            ghostSelected: Boolean(document.querySelector('#settings_preset_openai option[data-luker-char-bound="1"]:checked')),
            badgeVisible: !document.querySelector('#luker_char_bound_preset_badge')?.classList.contains('displayNone'),
        }));

        expect(afterOpen.presetChanged).toEqual([CARD_ALPHA_NAME]);
        expect(afterOpen.oaiAfter).toBe(1);
        expect(afterOpen.chatChangedFromListener).toBe(1);
        expect(afterOpen.active).toBe(true);
        expect(afterOpen.ghostSelected).toBe(true);
        expect(afterOpen.badgeVisible).toBe(true);

        // Clicking reloadCurrentChat on the same chat must not re-emit PRESET_CHANGED
        // or pop another regex reload toast.
        await page.evaluate(async () => {
            window.toastr?.clear?.();
            await window.Luker.getContext().reloadCurrentChat();
            await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
        });

        const afterReload = await page.evaluate(() => ({
            presetChanged: window.__presetEvents.presetChanged.slice(),
            oaiAfter: window.__presetEvents.oaiAfter,
            infoToastCount: document.querySelectorAll('#toast-container .toast-info').length,
        }));
        expect(afterReload.presetChanged).toEqual([CARD_ALPHA_NAME]);
        expect(afterReload.oaiAfter).toBe(1);
        expect(afterReload.infoToastCount).toBe(0);
    });

    test('preserves manual preset override across same-chat reload and still auto-applies on re-entry', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        await selectPresetByName(page, GLOBAL_PRESET_NAME);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(GLOBAL_PRESET_TEMP, 5);

        // Open bound character -> default Alpha auto-applies.
        await selectCharacterByName(page, BOUND_CHAR_NAME);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(CARD_ALPHA_TEMP, 5);

        // Manually switch to second card-bound slot Beta.
        await selectPresetByName(page, CARD_BETA_NAME);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(CARD_BETA_TEMP, 5);

        // Reloading the same chat must keep Beta selected instead of reverting to Alpha.
        await page.evaluate(async () => {
            await window.Luker.getContext().reloadCurrentChat();
            await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
        });

        const afterBetaReload = await page.evaluate(() => ({
            activeName: window.Luker.getContext().chatCompletionSettings.preset_settings_openai,
            temp: Number(document.querySelector('#temp_counter_openai')?.value ?? NaN),
            active: window.__characterBoundPresetState.active,
            ghostSelected: Boolean(document.querySelector('#settings_preset_openai option[data-luker-char-bound="1"]:checked')),
        }));
        expect(afterBetaReload.activeName).toBe(CARD_BETA_NAME);
        expect(afterBetaReload.temp).toBeCloseTo(CARD_BETA_TEMP, 5);
        expect(afterBetaReload.active).toBe(true);
        expect(afterBetaReload.ghostSelected).toBe(true);

        // Manually switch to the global preset while staying on the bound character.
        await selectPresetByName(page, GLOBAL_PRESET_NAME);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(GLOBAL_PRESET_TEMP, 5);

        // Same-chat CHAT_CHANGED must preserve the global preset and keep active=false.
        await page.evaluate(async () => {
            const ctx = window.Luker.getContext();
            await ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, ctx.getCurrentChatId());
            await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
        });

        const afterGlobalChatChanged = await page.evaluate(() => ({
            activeName: window.Luker.getContext().chatCompletionSettings.preset_settings_openai,
            temp: Number(document.querySelector('#temp_counter_openai')?.value ?? NaN),
            active: window.__characterBoundPresetState.active,
            ghostSelected: Boolean(document.querySelector('#settings_preset_openai option[data-luker-char-bound="1"]:checked')),
        }));
        expect(afterGlobalChatChanged.activeName).toBe(GLOBAL_PRESET_NAME);
        expect(afterGlobalChatChanged.temp).toBeCloseTo(GLOBAL_PRESET_TEMP, 5);
        expect(afterGlobalChatChanged.active).toBe(false);
        expect(afterGlobalChatChanged.ghostSelected).toBe(false);

        // Switching to a plain character and back to the bound character must
        // auto-apply default Alpha again.
        await selectCharacterByName(page, PLAIN_CHAR_NAME);
        await selectCharacterByName(page, BOUND_CHAR_NAME);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(CARD_ALPHA_TEMP, 5);
    });
});
