// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #72 — Bound preset regex scripts apply immediately to historical messages
// when entering an existing chat from a main-screen preset without regex.
//
// Covers three binding paths plus reverse-switch isolation:
//   1. Card-bound preset with enabled display regex: entering an old chat from
//      a regex-free global preset renders all history messages with the bound
//      preset's regex on first paint (without toggling regex or reloading),
//      and switching away to a plain character restores the global preset
//      before rendering the plain character's history.
//   2. Legacy name-bound global preset (lazy/unhydrated after reload): entering
//      an old chat hydrates and applies the preset before printing history.
//   3. Character-name-matched auto-selected global preset (`autoSelectPreset`):
//      entering an old chat selects and applies the preset before printing
//      history.

import { test, expect } from '../../harness/playwright.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    reloadAndAwait,
    selectCharacterByName,
} from '../_lib/page.js';
import {
    normalizeIterStudioSettings,
    selectPresetByName,
} from './_helpers.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DEFAULT_SEED_PATH = resolve(REPO_ROOT, 'default/content/presets/openai/Default.json');

const MAIN_PLAIN_PRESET = 'Harbor Plain Main';
const MAIN_PLAIN_TEMP = 0.61;

const CARD_REGEX_PRESET = 'Lantern Cipher Bound';
const CARD_REGEX_TEMP = 0.27;
const CARD_REGEX_ID = 'rx-lantern-cipher-001';

const LEGACY_REGEX_PRESET = 'Tide Ledger Global';
const LEGACY_REGEX_TEMP = 0.39;
const LEGACY_REGEX_ID = 'rx-tide-ledger-001';

const AUTOSELECT_CHAR_NAME = 'Sera the Navigator';
const AUTOSELECT_CHAR_AVATAR = 'sera-the-navigator.png';
const AUTOSELECT_PRESET_TEMP = 0.44;
const AUTOSELECT_REGEX_ID = 'rx-compass-nav-001';

const CARD_BOUND_CHAR_NAME = 'Maren the Keeper';
const CARD_BOUND_CHAR_AVATAR = 'maren-the-keeper.png';

const PLAIN_CHAR_NAME = 'Orin the Boatman';
const PLAIN_CHAR_AVATAR = 'orin-the-boatman.png';

const LEGACY_BOUND_CHAR_NAME = 'Tarin the Watchman';
const LEGACY_BOUND_CHAR_AVATAR = 'tarin-the-watchman.png';

let server;
let mock;

function makeDisplayRegexScript(id, scriptName, findRegex, replaceString) {
    return {
        id,
        scriptName,
        findRegex,
        replaceString,
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: true,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
    };
}

function writeChatJsonl({ dataRoot, avatarFile, characterName, chatBase, messages }) {
    const dir = resolve(dataRoot, 'default-user', 'chats', avatarFile.replace(/\.png$/, ''));
    mkdirSync(dir, { recursive: true });
    const header = {
        user_name: 'User',
        character_name: characterName,
        create_date: '2026-09-10@18h30m00s',
        chat_metadata: { integrity: `integrity-${chatBase}` },
    };
    const lines = [JSON.stringify(header), ...messages.map(m => JSON.stringify(m))];
    writeFileSync(resolve(dir, `${chatBase}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({});
    server = await startServer({
        scope,
        batchKey: 'preset',
        scenarioId: 'bound-preset-regex-on-old-chat',
        extraConfig: { storage: { mode: 'fs' } },
    });

    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, stream: false });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

    const seed = JSON.parse(readFileSync(DEFAULT_SEED_PATH, 'utf8'));

    // Main-screen global preset with NO regex scripts.
    writePreset({
        dataRoot: server.dataRoot,
        name: MAIN_PLAIN_PRESET,
        overrides: {
            temperature: MAIN_PLAIN_TEMP,
            extensions: {
                regex_scripts: [],
            },
        },
    });

    // Global preset used by legacy name-based card binding (unhydrated on cold start).
    writePreset({
        dataRoot: server.dataRoot,
        name: LEGACY_REGEX_PRESET,
        overrides: {
            temperature: LEGACY_REGEX_TEMP,
            extensions: {
                regex_scripts: [
                    makeDisplayRegexScript(LEGACY_REGEX_ID, 'Tide Cipher Display', 'RAW_TIDE_MARK', 'DECODED_TIDE_BEACON'),
                ],
            },
        },
    });

    // Global preset matching AUTOSELECT_CHAR_NAME for ST name-based autoSelectPreset.
    writePreset({
        dataRoot: server.dataRoot,
        name: AUTOSELECT_CHAR_NAME,
        overrides: {
            temperature: AUTOSELECT_PRESET_TEMP,
            extensions: {
                regex_scripts: [
                    makeDisplayRegexScript(AUTOSELECT_REGEX_ID, 'Compass Display', 'RAW_COMPASS_CODE', 'CALIBRATED_BEARING'),
                ],
            },
        },
    });

    const cardBoundChatBase = 'maren-old-watch';
    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: CARD_BOUND_CHAR_AVATAR,
        overrides: {
            name: CARD_BOUND_CHAR_NAME,
            chat: cardBoundChatBase,
            extensions: {
                luker: {
                    chat_completion_preset: {
                        presets: [
                            {
                                name: CARD_REGEX_PRESET,
                                preset: {
                                    temperature: CARD_REGEX_TEMP,
                                    prompts: seed.prompts,
                                    prompt_order: seed.prompt_order,
                                    extensions: {
                                        regex_scripts: [
                                            makeDisplayRegexScript(CARD_REGEX_ID, 'Lantern Cipher Display', 'RAW_LANTERN_CODE', 'LIT_SIGNAL_LAMP'),
                                        ],
                                    },
                                },
                            },
                        ],
                        defaultPresetName: CARD_REGEX_PRESET,
                    },
                },
            },
        },
    });
    writeChatJsonl({
        dataRoot: server.dataRoot,
        avatarFile: CARD_BOUND_CHAR_AVATAR,
        characterName: CARD_BOUND_CHAR_NAME,
        chatBase: cardBoundChatBase,
        messages: [
            { name: CARD_BOUND_CHAR_NAME, is_user: false, is_system: false, mes: 'First watch log: RAW_LANTERN_CODE across the breakwater.' },
            { name: 'User', is_user: true, is_system: false, mes: 'Did the east pier answer?' },
            { name: CARD_BOUND_CHAR_NAME, is_user: false, is_system: false, mes: 'Second watch log: RAW_LANTERN_CODE steady through the fog.' },
        ],
    });

    const plainChatBase = 'orin-old-crossing';
    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: PLAIN_CHAR_AVATAR,
        overrides: {
            name: PLAIN_CHAR_NAME,
            chat: plainChatBase,
        },
    });
    writeChatJsonl({
        dataRoot: server.dataRoot,
        avatarFile: PLAIN_CHAR_AVATAR,
        characterName: PLAIN_CHAR_NAME,
        chatBase: plainChatBase,
        messages: [
            { name: PLAIN_CHAR_NAME, is_user: false, is_system: false, mes: 'Ferry log keeps RAW_LANTERN_CODE untouched without a bound regex.' },
        ],
    });

    const legacyChatBase = 'tarin-old-ledger';
    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: LEGACY_BOUND_CHAR_AVATAR,
        overrides: {
            name: LEGACY_BOUND_CHAR_NAME,
            chat: legacyChatBase,
            extensions: {
                luker: {
                    chat_completion_preset: {
                        presets: [],
                        defaultPresetName: LEGACY_REGEX_PRESET,
                    },
                },
            },
        },
    });
    writeChatJsonl({
        dataRoot: server.dataRoot,
        avatarFile: LEGACY_BOUND_CHAR_AVATAR,
        characterName: LEGACY_BOUND_CHAR_NAME,
        chatBase: legacyChatBase,
        messages: [
            { name: LEGACY_BOUND_CHAR_NAME, is_user: false, is_system: false, mes: 'Ledger entry one: RAW_TIDE_MARK recorded at low water.' },
            { name: 'User', is_user: true, is_system: false, mes: 'Log the second bell too.' },
            { name: LEGACY_BOUND_CHAR_NAME, is_user: false, is_system: false, mes: 'Ledger entry two: RAW_TIDE_MARK confirmed at midnight.' },
        ],
    });

    const autoSelectChatBase = 'sera-old-chart';
    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: AUTOSELECT_CHAR_AVATAR,
        overrides: {
            name: AUTOSELECT_CHAR_NAME,
            chat: autoSelectChatBase,
        },
    });
    writeChatJsonl({
        dataRoot: server.dataRoot,
        avatarFile: AUTOSELECT_CHAR_AVATAR,
        characterName: AUTOSELECT_CHAR_NAME,
        chatBase: autoSelectChatBase,
        messages: [
            { name: AUTOSELECT_CHAR_NAME, is_user: false, is_system: false, mes: 'Chart note one: RAW_COMPASS_CODE off the reef.' },
            { name: 'User', is_user: true, is_system: false, mes: 'Confirm the drift.' },
            { name: AUTOSELECT_CHAR_NAME, is_user: false, is_system: false, mes: 'Chart note two: RAW_COMPASS_CODE holding north-east.' },
        ],
    });

    normalizeIterStudioSettings(server.dataRoot);

    const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.power_user = settings.power_user || {};
    settings.power_user.auto_load_chat = false;
    settings.oai_settings = settings.oai_settings || {};
    settings.oai_settings.preset_settings_openai = MAIN_PLAIN_PRESET;
    settings.oai_settings.global_preset_settings_openai = MAIN_PLAIN_PRESET;
    settings.oai_settings.temp_openai = MAIN_PLAIN_TEMP;
    settings.oai_settings.extensions = { regex_scripts: [] };
    settings.extension_settings = settings.extension_settings || {};
    settings.extension_settings.preset_allowed_regex = {
        openai: [
            `character::${encodeURIComponent(CARD_BOUND_CHAR_AVATAR)}::${encodeURIComponent(CARD_REGEX_PRESET)}`,
            LEGACY_REGEX_PRESET,
            AUTOSELECT_CHAR_NAME,
        ],
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe.configure({ mode: 'serial' });

test.describe('#72 — bound preset regex applies to historical messages on initial chat render', () => {
    test('card-bound regex preset formats old chat messages on first render and restores cleanly when leaving', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        // Ensure main screen is on the regex-free global preset.
        await selectPresetByName(page, MAIN_PLAIN_PRESET);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(MAIN_PLAIN_TEMP, 5);
        await page.evaluate(() => window.toastr?.clear?.());

        // Enter the character with a card-bound regex preset and existing history.
        await selectCharacterByName(page, CARD_BOUND_CHAR_NAME);
        await expect(page.locator('#chat .mes')).toHaveCount(3, { timeout: 10_000 });

        // Historical assistant messages must ALREADY have the bound preset's regex
        // applied without toggling regex or reloading the chat.
        const firstAiText = await page.locator('#chat .mes[mesid="0"] .mes_text').innerText();
        const lastAiText = await page.locator('#chat .mes[mesid="2"] .mes_text').innerText();
        expect(firstAiText).toContain('LIT_SIGNAL_LAMP');
        expect(firstAiText).not.toContain('RAW_LANTERN_CODE');
        expect(lastAiText).toContain('LIT_SIGNAL_LAMP');
        expect(lastAiText).not.toContain('RAW_LANTERN_CODE');

        // Bound preset is active and no spurious reload toast is shown.
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(CARD_REGEX_TEMP, 5);
        await expect(page.locator('#toast-container .toast-info')).toHaveCount(0);

        // Switching to a plain character must restore the global regex-free preset
        // before rendering its historical messages (no stale regex bleed).
        await selectCharacterByName(page, PLAIN_CHAR_NAME);
        await expect(page.locator('#chat .mes')).toHaveCount(1, { timeout: 10_000 });
        const plainText = await page.locator('#chat .mes[mesid="0"] .mes_text').innerText();
        expect(plainText).toContain('RAW_LANTERN_CODE');
        expect(plainText).not.toContain('LIT_SIGNAL_LAMP');
    });

    test('legacy name-bound unhydrated global regex preset formats old chat messages on first render', async ({ page }) => {
        // Fresh reload ensures LEGACY_REGEX_PRESET starts unhydrated on the client
        // while the main screen holds MAIN_PLAIN_PRESET (no regex).
        await reloadAndAwait(page, server.baseURL);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(MAIN_PLAIN_TEMP, 5);
        const legacyHydratedBefore = await page.evaluate(async (presetName) => {
            const [{ openai_setting_names, openai_settings }, { peekPresetSlot }] = await Promise.all([
                import('/scripts/openai.js'),
                import('/scripts/util/lazy-preset-slots.js'),
            ]);
            const idx = openai_setting_names?.[presetName];
            const slot = Number.isInteger(idx) ? peekPresetSlot(openai_settings, idx) : null;
            return Boolean(slot && slot._summary !== true);
        }, LEGACY_REGEX_PRESET);
        expect(legacyHydratedBefore).toBe(false);

        await selectCharacterByName(page, LEGACY_BOUND_CHAR_NAME);
        await expect(page.locator('#chat .mes')).toHaveCount(3, { timeout: 10_000 });

        const firstAiText = await page.locator('#chat .mes[mesid="0"] .mes_text').innerText();
        const lastAiText = await page.locator('#chat .mes[mesid="2"] .mes_text').innerText();
        expect(firstAiText).toContain('DECODED_TIDE_BEACON');
        expect(firstAiText).not.toContain('RAW_TIDE_MARK');
        expect(lastAiText).toContain('DECODED_TIDE_BEACON');
        expect(lastAiText).not.toContain('RAW_TIDE_MARK');
        await expect(page.locator('#toast-container .toast-info')).toHaveCount(0);
    });

    test('name-matched auto-selected global regex preset formats old chat messages on first render', async ({ page }) => {
        await reloadAndAwait(page, server.baseURL);
        await selectPresetByName(page, MAIN_PLAIN_PRESET);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(MAIN_PLAIN_TEMP, 5);

        await selectCharacterByName(page, AUTOSELECT_CHAR_NAME);
        await expect(page.locator('#chat .mes')).toHaveCount(3, { timeout: 10_000 });

        const firstAiText = await page.locator('#chat .mes[mesid="0"] .mes_text').innerText();
        const lastAiText = await page.locator('#chat .mes[mesid="2"] .mes_text').innerText();
        expect(firstAiText).toContain('CALIBRATED_BEARING');
        expect(firstAiText).not.toContain('RAW_COMPASS_CODE');
        expect(lastAiText).toContain('CALIBRATED_BEARING');
        expect(lastAiText).not.toContain('RAW_COMPASS_CODE');
        await expect(page.locator('#toast-container .toast-info')).toHaveCount(0);
    });
});
