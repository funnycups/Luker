// Consolidated E2E suite for card-bound chat-completion presets lifecycle:
// edit sync (#39), multi-slot ghost optgroup (#40), save dispatch (#41),
// bind & manage dialog (#43), clear with salvage (#43b), card vs local
// same-name coexistence (#45), export/import round-trip (#49), remove +
// promote to global (#62), and bound preset regex on historical chats (#72).

import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path, { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { appendConnectionProfile, bootstrapCustomBackend, markOnboarded, writePreset } from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait, selectCharacterByName } from '../_lib/page.js';
import { deleteSelectedCharacter, importCharacterFile } from '../_lib/ui-character.js';
import { getGroupedPresetTrigger, selectGroupedPresetOption } from '../_lib/ui-grouped-preset-select.js';
import { read as readPngCard, write as writePngCard } from '../../../src/character-card-parser.js';
import {
    clickCharacterCard,
    disableTagImportPopup,
    openCharacterEditPanel,
    writeEmbeddedCharacter,
} from '../character/_helpers.js';
import {
    bindCurrentPresetToCharacter,
    ensureOaiDrawerOpen,
    normalizeIterStudioSettings,
    savePresetAsViaButton,
    selectCharacterManagementAction,
    selectPresetByName,
    selectPresetByOrigin,
    selectPresetByValue,
    setCounterInput,
} from './_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DEFAULT_SEED_PATH = resolve(REPO_ROOT, 'default/content/presets/openai/Default.json');

async function readActiveCardBoundState(page) {
    return page.evaluate(() => {
        const ctx = window.Luker?.getContext?.();
        const chid = ctx?.characterId ?? window.this_chid;
        const c = ctx?.characters?.[chid];
        const raw = c?.data?.extensions?.luker?.chat_completion_preset ?? null;
        if (!raw) return { presets: [], defaultPresetName: null, isNull: true };
        if (Array.isArray(raw?.presets)) {
            return {
                presets: raw.presets.map(p => ({ name: p.name, temperature: p?.preset?.temperature ?? null })),
                defaultPresetName: raw.defaultPresetName ?? null,
                isNull: false,
            };
        }
        return { raw, isNull: false };
    });
}

async function fireCharDropdownActionViaDom(page, optionId) {
    const drawer = page.locator('#rightNavDrawerIcon');
    const closed = await drawer.evaluate(el => el.classList.contains('closedIcon')).catch(() => true);
    if (closed) await drawer.click();
    await page.waitForSelector('#char-management-dropdown', { state: 'attached', timeout: 5000 });
    await page.evaluate((id) => {
        const sel = document.querySelector('#char-management-dropdown');
        if (!sel) throw new Error('#char-management-dropdown not found');
        const opt = sel.querySelector('#' + id);
        if (!opt) throw new Error(`option not present: #${id}`);
        opt.selected = true;
        if (window.jQuery) window.jQuery(sel).trigger('change');
        else sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, optionId);
}

test.describe('#39 — character-bound preset edits sync back to the card', () => {
    const CHAR_NAME = 'Ash the Cartographer';
    const PRESET_NAME = 'pa-ash-edit-sync';
    const BIND_TEMP = 0.42;
    const POST_BIND_TEMP = 0.81;
    const GROUP_NAME = 'Inspector Group';

    function readCharacterBoundSnapshot(dataRoot, avatarFile) {
        const filePath = resolve(dataRoot, 'default-user', 'characters', avatarFile);
        const png = readFileSync(filePath);
        const cardJson = readPngCard(png);
        const card = JSON.parse(cardJson);
        const raw = card?.data?.extensions?.luker?.chat_completion_preset;
        if (raw && typeof raw === 'object' && Array.isArray(raw.presets)) {
            const defaultName = String(raw.defaultPresetName || '').trim();
            const hit = defaultName
                ? raw.presets.find(p => p?.name === defaultName)
                : raw.presets[0];
            return hit || null;
        }
        return raw;
    }

    test('temperature edit + prompt-group mutation both land on the card snapshot after restart', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'char-bound-edit-sync',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'ash-the-cartographer.png',
                overrides: { name: CHAR_NAME },
            });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await selectPresetByName(page, 'Default');
            await setCounterInput(page, '#temp_counter_openai', BIND_TEMP);
            await savePresetAsViaButton(page, PRESET_NAME);

            await selectCharacterByName(page, CHAR_NAME);
            await selectPresetByName(page, PRESET_NAME);
            await bindCurrentPresetToCharacter(page);

            await page.waitForFunction(() => {
                const sel = document.querySelector('#settings_preset_openai');
                const opt = sel?.querySelector('option[data-luker-char-bound="1"]');
                return Boolean(opt) && String(sel.value) === String(opt.value);
            }, { timeout: 10_000 });

            await setCounterInput(page, '#temp_counter_openai', POST_BIND_TEMP);

            const groupId = await page.evaluate(async (groupName) => {
                const ctx = window.Luker?.getContext?.();
                const oai = ctx?.chatCompletionSettings;
                if (!oai) throw new Error('chatCompletionSettings unavailable');
                oai.extensions = oai.extensions || {};
                oai.extensions.luker = oai.extensions.luker || {};
                const groups = Array.isArray(oai.extensions.luker.prompt_groups)
                    ? oai.extensions.luker.prompt_groups
                    : [];
                const id = `grp-${Date.now()}`;
                groups.push({ id, name: groupName, collapsed: false, identifiers: ['main'], parentId: null });
                oai.extensions.luker.prompt_groups = groups;
                if (typeof ctx.saveSettings === 'function') {
                    await ctx.saveSettings();
                } else {
                    throw new Error('Luker.getContext().saveSettings unavailable');
                }
                return id;
            }, GROUP_NAME);

            await page.waitForTimeout(500);

            await expect.poll(() => {
                const snap = readCharacterBoundSnapshot(server.dataRoot, 'ash-the-cartographer.png');
                return snap?.preset?.temperature;
            }, { timeout: 10_000 }).toBeCloseTo(POST_BIND_TEMP, 5);

            await expect.poll(() => {
                const snap = readCharacterBoundSnapshot(server.dataRoot, 'ash-the-cartographer.png');
                const groups = snap?.preset?.extensions?.luker?.prompt_groups;
                return Array.isArray(groups) ? groups.find(g => g?.id === groupId)?.name : null;
            }, { timeout: 10_000 }).toBe(GROUP_NAME);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, CHAR_NAME);

            await expect.poll(
                async () => Number(await page.locator('#temp_counter_openai').inputValue()),
                { timeout: 15_000 },
            ).toBeCloseTo(POST_BIND_TEMP, 5);

            await expect.poll(
                async () => page.evaluate((id) => {
                    const ctx = window.Luker?.getContext?.();
                    const groups = ctx?.chatCompletionSettings?.extensions?.luker?.prompt_groups;
                    if (!Array.isArray(groups)) return null;
                    return groups.find(g => g?.id === id)?.name ?? null;
                }, groupId),
                { timeout: 15_000 },
            ).toBe(GROUP_NAME);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#40 — multi-slot card-bound presets: optgroup + default apply + manual swap', () => {
    const MULTI_NAME = 'Marla the Chartmaker';
    const MULTI_AVATAR = 'marla-the-chartmaker.png';
    const SFW_PRESET_NAME = 'SFW Story';
    const COMBAT_PRESET_NAME = 'Combat';
    const SFW_TEMPERATURE = 0.27;
    const COMBAT_TEMPERATURE = 0.91;

    test('card with two bound presets renders ghost optgroup and applies default, manual switch swaps body', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'card-multi-slot',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: MULTI_AVATAR,
                overrides: {
                    name: MULTI_NAME,
                    extensions: {
                        luker: {
                            chat_completion_preset: {
                                presets: [
                                    { name: SFW_PRESET_NAME, preset: { temperature: SFW_TEMPERATURE, chat_completion_source: 'openai' } },
                                    { name: COMBAT_PRESET_NAME, preset: { temperature: COMBAT_TEMPERATURE, chat_completion_source: 'openai' } },
                                ],
                                defaultPresetName: SFW_PRESET_NAME,
                            },
                        },
                    },
                },
            });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await selectCharacterByName(page, MULTI_NAME);

            const optgroupState = await page.waitForFunction(() => {
                const optgroup = document.querySelector('#settings_preset_openai optgroup[data-luker-card-bound="1"]');
                if (!optgroup) return false;
                const options = Array.from(optgroup.querySelectorAll('option[data-luker-char-bound="1"]'));
                return { count: options.length, labels: options.map(o => o.textContent) };
            }, { timeout: 15_000 });
            const groupSnapshot = await optgroupState.jsonValue();
            expect(groupSnapshot.count).toBe(2);
            expect(groupSnapshot.labels).toEqual([SFW_PRESET_NAME, COMBAT_PRESET_NAME]);

            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(SFW_TEMPERATURE, 5);

            await selectPresetByOrigin(page, COMBAT_PRESET_NAME, 'card');

            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(COMBAT_TEMPERATURE, 5);

            const selectedValue = await page.evaluate(() => document.querySelector('#settings_preset_openai').value);
            expect(selectedValue.startsWith('__luker_card__::')).toBe(true);
            expect(selectedValue).toContain(encodeURIComponent(MULTI_AVATAR));
            expect(selectedValue).toContain(encodeURIComponent(COMBAT_PRESET_NAME));
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#41 — saveOpenAIPreset dispatch: card-bound selected + matching name → update card, leave global alone', () => {
    const CHAR_NAME = 'Marla the Chartmaker';
    const CHAR_AVATAR = 'marla-the-chartmaker.png';
    const SHARED_NAME = 'SFW Story';
    const CARD_TEMPERATURE_SEED = 0.27;
    const GLOBAL_TEMPERATURE = 0.55;
    const EDITED_TEMPERATURE = 0.71;

    function readCardBoundPresetBody(dataRoot, avatarFile, name) {
        const filePath = resolve(dataRoot, 'default-user', 'characters', avatarFile);
        const png = readFileSync(filePath);
        const card = JSON.parse(readPngCard(png));
        const state = card?.data?.extensions?.luker?.chat_completion_preset;
        if (!state || !Array.isArray(state.presets)) return null;
        return state.presets.find(p => p?.name === name)?.preset ?? null;
    }

    test('save-as with pre-filled card-bound name writes to card slot, not to same-named global', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'card-bound-save-dispatch',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: CHAR_AVATAR,
                overrides: {
                    name: CHAR_NAME,
                    extensions: {
                        luker: {
                            chat_completion_preset: {
                                presets: [
                                    { name: SHARED_NAME, preset: { temperature: CARD_TEMPERATURE_SEED, chat_completion_source: 'openai' } },
                                ],
                                defaultPresetName: SHARED_NAME,
                            },
                        },
                    },
                },
            });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await selectPresetByName(page, 'Default');
            await setCounterInput(page, '#temp_counter_openai', GLOBAL_TEMPERATURE);
            await savePresetAsViaButton(page, SHARED_NAME);

            await selectCharacterByName(page, CHAR_NAME);
            await page.waitForFunction(() => {
                const sel = document.querySelector('#settings_preset_openai');
                const opt = sel?.querySelector('option[data-luker-char-bound="1"]');
                return Boolean(opt) && String(sel.value) === String(opt.value);
            }, { timeout: 15_000 });
            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(CARD_TEMPERATURE_SEED, 5);

            await setCounterInput(page, '#temp_counter_openai', EDITED_TEMPERATURE);

            await ensureOaiDrawerOpen(page);
            await page.locator('#new_oai_preset').click();
            const popup = page.locator('.popup:visible').last();
            await popup.waitFor({ state: 'visible', timeout: 5000 });
            const input = popup.locator('input[type="text"], textarea').first();
            await input.waitFor({ state: 'visible', timeout: 5000 });
            await expect(input).toHaveValue(SHARED_NAME);
            await popup.locator('.popup-button-ok').first().click();
            await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});

            await expect
                .poll(() => readCardBoundPresetBody(server.dataRoot, CHAR_AVATAR, SHARED_NAME)?.temperature, { timeout: 10_000 })
                .toBeCloseTo(EDITED_TEMPERATURE, 5);

            const globalBodyTemperature = await page.evaluate((n) => {
                const openai = window.Luker?.getContext?.()?.openai;
                const settings = openai?.settings;
                const names = openai?.settingNames;
                if (!Array.isArray(settings) || !names) return null;
                const idx = names[n];
                if (!Number.isInteger(idx)) return null;
                return settings[idx]?.temperature ?? null;
            }, SHARED_NAME);
            expect(globalBodyTemperature).toBeCloseTo(GLOBAL_TEMPERATURE, 5);

            const selectedValueStartsWithSentinel = await page.evaluate(() => {
                const v = document.querySelector('#settings_preset_openai')?.value ?? '';
                return String(v).startsWith('__luker_card__::');
            });
            expect(selectedValueStartsWithSentinel).toBe(true);
        } finally {
            await mock.stop();
        }
    });
});

test.describe.serial('#43 — Bind (add + set-default) and Manage Bound Presets dialog', () => {
    const CHAR_NAME = 'Bindy the Binder';
    const CHAR_AVATAR = 'bindy-the-binder.png';
    const SLOT_A = 'SlotA';
    const SLOT_B = 'SlotB';
    const SLOT_A_TEMP = 0.11;
    const SLOT_B_TEMP = 0.22;
    const OVERWRITE_SEED_TEMP = 0.33;
    const UPDATED_B_TEMP = 0.44;

    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'preset/bind-and-manage-dialog' });
        mock = await startMockLLM({});
        server = await startServer({
            scope,
            batchKey: 'preset',
            scenarioId: 'bind-and-manage-dialog',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: CHAR_AVATAR,
            overrides: { name: CHAR_NAME },
        });
        normalizeIterStudioSettings(server.dataRoot);
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    async function waitForBoundGhostAndDropdownReset(page, presetName) {
        await page.waitForFunction((target) => {
            const presetVal = String(document.querySelector('#settings_preset_openai')?.value ?? '');
            const dropdown = document.querySelector('#char-management-dropdown');
            return presetVal.startsWith('__luker_card__::')
                && presetVal.includes(encodeURIComponent(target))
                && dropdown?.selectedIndex === 0;
        }, presetName, { timeout: 10_000 });
    }

    async function acceptPopup(page, { timeout = 5000 } = {}) {
        const popup = page.locator('dialog.popup[open]').last();
        await popup.waitFor({ state: 'visible', timeout });
        const dataId = await popup.getAttribute('data-id');
        await popup.locator('.popup-button-ok').first().click();
        if (dataId) {
            await page.locator(`dialog.popup[data-id="${dataId}"]`).waitFor({ state: 'hidden', timeout }).catch(() => {});
        }
    }

    async function waitForCardSlotCount(page, expected, { timeoutMs = 10_000 } = {}) {
        await expect.poll(async () => (await readActiveCardBoundState(page)).presets?.length ?? -1, { timeout: timeoutMs }).toBe(expected);
    }

    function resetCharacterCardBindingsOnDisk({ dataRoot, avatarFile }) {
        const filePath = resolve(dataRoot, 'default-user', 'characters', avatarFile);
        const png = readFileSync(filePath);
        const card = JSON.parse(readPngCard(png));
        if (!card.data) card.data = {};
        if (!card.data.extensions) card.data.extensions = {};
        if (!card.data.extensions.luker) card.data.extensions.luker = {};
        delete card.data.extensions.luker.chat_completion_preset;
        if (card.extensions && card.extensions.luker) {
            delete card.extensions.luker.chat_completion_preset;
        }
        writeFileSync(filePath, writePngCard(png, JSON.stringify(card)));
    }

    function seedCharacterCardBindingsOnDisk({ dataRoot, avatarFile, state }) {
        const filePath = resolve(dataRoot, 'default-user', 'characters', avatarFile);
        const png = readFileSync(filePath);
        const card = JSON.parse(readPngCard(png));
        if (!card.data) card.data = {};
        if (!card.data.extensions) card.data.extensions = {};
        if (!card.data.extensions.luker) card.data.extensions.luker = {};
        card.data.extensions.luker.chat_completion_preset = state;
        writeFileSync(filePath, writePngCard(png, JSON.stringify(card)));
    }

    async function closeCurrentPopup(page) {
        const dialog = page.locator('dialog.popup[open]').last();
        if (!(await dialog.isVisible().catch(() => false))) return;
        const closeBtn = dialog.locator('.popup-button-close').first();
        if (await closeBtn.isVisible().catch(() => false)) {
            await closeBtn.click();
        } else {
            await page.keyboard.press('Escape');
        }
        await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    }

    test('Bind Current is additive and always sets-as-default; duplicate prompt confirms overwrite', async ({ page }) => {
        resetCharacterCardBindingsOnDisk({ dataRoot: server.dataRoot, avatarFile: CHAR_AVATAR });
        await awaitMainUI(page, server.baseURL);

        await selectPresetByName(page, 'Default');
        await setCounterInput(page, '#temp_counter_openai', SLOT_A_TEMP);
        await savePresetAsViaButton(page, SLOT_A);
        await setCounterInput(page, '#temp_counter_openai', SLOT_B_TEMP);
        await savePresetAsViaButton(page, SLOT_B);

        await selectCharacterByName(page, CHAR_NAME);

        await selectPresetByOrigin(page, SLOT_A, 'global');
        await selectCharacterManagementAction(page, 'bind_character_chat_completion_preset');
        await acceptPopup(page);
        await waitForCardSlotCount(page, 1);
        await waitForBoundGhostAndDropdownReset(page, SLOT_A);
        {
            const state = await readActiveCardBoundState(page);
            expect(state.presets.map(p => p.name)).toEqual([SLOT_A]);
            expect(state.defaultPresetName).toBe(SLOT_A);
        }

        await selectPresetByOrigin(page, SLOT_B, 'global');
        await selectCharacterManagementAction(page, 'bind_character_chat_completion_preset');
        await acceptPopup(page);
        await waitForCardSlotCount(page, 2);
        await waitForBoundGhostAndDropdownReset(page, SLOT_B);
        {
            const state = await readActiveCardBoundState(page);
            expect(state.presets.map(p => p.name).sort()).toEqual([SLOT_A, SLOT_B]);
            expect(state.defaultPresetName).toBe(SLOT_B);
        }

        await selectPresetByOrigin(page, SLOT_B, 'global');
        await selectCharacterManagementAction(page, 'bind_character_chat_completion_preset');
        const popup = page.locator('dialog.popup[open]').last();
        await popup.waitFor({ state: 'visible', timeout: 5000 });
        const bodyText = await popup.locator('.popup-body, .popup-content').first().textContent();
        expect(bodyText || '').toMatch(/[Oo]verwrite|覆盖|覆蓋/);
        await popup.locator('.popup-button-cancel').first().click();
        await popup.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
        await waitForCardSlotCount(page, 2);
    });

    test('Bind Current is blocked when the currently-selected preset is already a card-bound ghost option', async ({ page }) => {
        seedCharacterCardBindingsOnDisk({
            dataRoot: server.dataRoot,
            avatarFile: CHAR_AVATAR,
            state: {
                presets: [
                    { name: SLOT_A, preset: { temperature: SLOT_A_TEMP, chat_completion_source: 'openai' } },
                    { name: SLOT_B, preset: { temperature: SLOT_B_TEMP, chat_completion_source: 'openai' } },
                ],
                defaultPresetName: SLOT_B,
            },
        });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_NAME);

        await page.waitForFunction(() => {
            const v = String(document.querySelector('#settings_preset_openai')?.value ?? '');
            return v.startsWith('__luker_card__::');
        }, { timeout: 10_000 });

        await selectCharacterManagementAction(page, 'bind_character_chat_completion_preset');
        await page.waitForTimeout(500);
        const popupCount = page.locator('dialog.popup[open]');
        await expect(popupCount).toHaveCount(0);
    });

    test('Manage dialog: lists slots, marks default, set-default, overwrite-from-current, update-from-local, delete, add-from-local', async ({ page }) => {
        seedCharacterCardBindingsOnDisk({
            dataRoot: server.dataRoot,
            avatarFile: CHAR_AVATAR,
            state: {
                presets: [
                    { name: SLOT_A, preset: { temperature: SLOT_A_TEMP, chat_completion_source: 'openai' } },
                    { name: SLOT_B, preset: { temperature: SLOT_B_TEMP, chat_completion_source: 'openai' } },
                ],
                defaultPresetName: SLOT_B,
            },
        });
        await awaitMainUI(page, server.baseURL);
        await selectPresetByName(page, 'Default');
        await setCounterInput(page, '#temp_counter_openai', SLOT_A_TEMP);
        await savePresetAsViaButton(page, SLOT_A);
        await setCounterInput(page, '#temp_counter_openai', SLOT_B_TEMP);
        await savePresetAsViaButton(page, SLOT_B);

        await selectCharacterByName(page, CHAR_NAME);

        await selectCharacterManagementAction(page, 'manage_character_bound_presets');
        const dialog = page.locator('#luker_manage_bound_presets_dialog');
        await dialog.waitFor({ state: 'visible', timeout: 5000 });

        await expect(dialog.locator('.luker-mbp-row')).toHaveCount(2);

        const rowA = dialog.locator('.luker-mbp-row[data-preset-name="SlotA"]');
        const rowB = dialog.locator('.luker-mbp-row[data-preset-name="SlotB"]');
        await expect(rowB.locator('.luker-mbp-default-badge')).toBeVisible();
        await expect(rowA.locator('.luker-mbp-default-badge')).toHaveCount(0);

        await rowA.locator('.luker-mbp-set-default').click();
        await expect
            .poll(async () => (await readActiveCardBoundState(page)).defaultPresetName, { timeout: 5000 })
            .toBe(SLOT_A);
        await expect(dialog.locator('.luker-mbp-row[data-preset-name="SlotA"] .luker-mbp-default-badge')).toBeVisible();

        await closeCurrentPopup(page);

        await selectPresetByName(page, 'Default');
        await setCounterInput(page, '#temp_counter_openai', OVERWRITE_SEED_TEMP);
        await savePresetAsViaButton(page, 'OverwriteSeed');

        await selectCharacterManagementAction(page, 'manage_character_bound_presets');
        const dialog2 = page.locator('#luker_manage_bound_presets_dialog');
        await dialog2.waitFor({ state: 'visible', timeout: 5000 });
        await dialog2.locator('.luker-mbp-row[data-preset-name="SlotA"] .luker-mbp-overwrite-current').click();
        await acceptPopup(page);
        await expect
            .poll(async () => (await readActiveCardBoundState(page)).presets.find(p => p.name === SLOT_A)?.temperature, { timeout: 5000 })
            .toBeCloseTo(OVERWRITE_SEED_TEMP, 5);

        await closeCurrentPopup(page);
        await page.evaluate(async ({ n, expected }) => {
            const mgr = window.Luker?.getContext?.()?.getPresetManager?.('openai');
            const cur = mgr?.getStoredPreset?.(n);
            if (!cur) throw new Error(`no local preset '${n}'`);
            const next = { ...cur, temperature: expected };
            await mgr.savePreset(n, next);
        }, { n: SLOT_B, expected: UPDATED_B_TEMP });
        await page.waitForFunction(({ n, expected }) => {
            const openai = window.Luker?.getContext?.()?.openai;
            const settings = openai?.settings;
            const names = openai?.settingNames;
            if (!Array.isArray(settings) || !names) return false;
            const idx = names[n];
            return Number.isInteger(idx) && Math.abs((settings[idx]?.temperature ?? 0) - expected) < 1e-4;
        }, { n: SLOT_B, expected: UPDATED_B_TEMP }, { timeout: 10_000 });

        await selectCharacterManagementAction(page, 'manage_character_bound_presets');
        const dialog3 = page.locator('#luker_manage_bound_presets_dialog');
        await dialog3.waitFor({ state: 'visible', timeout: 5000 });
        await dialog3.locator('.luker-mbp-row[data-preset-name="SlotB"] .luker-mbp-update-from-local').click();
        await expect
            .poll(async () => (await readActiveCardBoundState(page)).presets.find(p => p.name === SLOT_B)?.temperature, { timeout: 5000 })
            .toBeCloseTo(UPDATED_B_TEMP, 5);

        await dialog3.locator('.luker-mbp-row[data-preset-name="SlotA"] .luker-mbp-remove').click();
        {
            const popup = page.locator('dialog.popup[open]').last();
            await popup.waitFor({ state: 'visible', timeout: 5000 });
            const dataId = await popup.getAttribute('data-id');
            await popup.locator('.popup-button-custom[data-result="1001"]').first().click();
            if (dataId) {
                await page.locator(`dialog.popup[data-id="${dataId}"]`).waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
            }
        }
        await waitForCardSlotCount(page, 1);
        {
            const state = await readActiveCardBoundState(page);
            expect(state.presets.map(p => p.name)).toEqual([SLOT_B]);
            expect(state.defaultPresetName).toBeNull();
        }

        const addSelect = page.locator('#luker_manage_bound_presets_dialog #luker-mbp-add-select');
        await getGroupedPresetTrigger(addSelect).waitFor({ state: 'visible', timeout: 5000 });
        await selectGroupedPresetOption(page, addSelect, SLOT_A);
        await page.locator('#luker_manage_bound_presets_dialog .luker-mbp-add-button').click();
        await waitForCardSlotCount(page, 2);
        {
            const state = await readActiveCardBoundState(page);
            expect(state.presets.map(p => p.name).sort()).toEqual([SLOT_A, SLOT_B]);
        }

        await closeCurrentPopup(page);
    });

    test('Clear Bound Chat Completion Preset (legacy bare-string binding): simple confirm wipes the field', async ({ page }) => {
        seedCharacterCardBindingsOnDisk({
            dataRoot: server.dataRoot,
            avatarFile: CHAR_AVATAR,
            state: SLOT_A,
        });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_NAME);

        await expect.poll(async () => {
            const s = await readActiveCardBoundState(page);
            return { presetsLen: s.presets?.length ?? -1, defaultName: s.defaultPresetName ?? null, isNull: s.isNull ?? null };
        }, { timeout: 10_000 }).toEqual({ presetsLen: 0, defaultName: SLOT_A, isNull: false });

        await selectCharacterManagementAction(page, 'clear_character_chat_completion_preset');
        await acceptPopup(page);

        await expect.poll(async () => {
            const state = await readActiveCardBoundState(page);
            return state.isNull === true;
        }, { timeout: 10_000 }).toBe(true);
    });
});

test.describe.serial('#43b — Clear Bound Chat Completion Preset salvage dialog', () => {
    const CHAR_NAME = 'Salvage the Salvager';
    const CHAR_AVATAR = 'salvage-the-salvager.png';
    const SLOT_A = 'CardSlotA';
    const SLOT_A_TEMP = 0.13;
    const SLOT_B = 'CardSlotB';
    const SLOT_B_TEMP = 0.31;
    const SLOT_C = 'CardSlotC';
    const SLOT_C_TEMP = 0.47;
    const GLOBAL_COLLIDER_TEMP = 0.99;

    let scope;
    let server;
    let mock;
    let testId = 0;
    const uniq = (base) => `${base}_t${testId}`;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'preset/clear-with-salvage' });
        mock = await startMockLLM({});
        server = await startServer({
            scope,
            batchKey: 'preset',
            scenarioId: 'clear-with-salvage',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: CHAR_AVATAR,
            overrides: { name: CHAR_NAME },
        });
        normalizeIterStudioSettings(server.dataRoot);
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    async function readGlobalPreset(page, name) {
        return page.evaluate((presetName) => {
            const mgr = window.Luker?.getContext?.()?.getPresetManager?.('openai');
            const body = mgr?.getStoredPreset?.(presetName) ?? null;
            if (!body) return null;
            return { temperature: body.temperature ?? null };
        }, name);
    }

    async function readAllGlobalPresetNames(page) {
        return page.evaluate(() => {
            const options = Array.from(document.querySelectorAll('#settings_preset_openai option'));
            return options
                .filter(o => !String(o.value ?? '').startsWith('__luker_card__::'))
                .map(o => String(o.textContent ?? '').trim())
                .filter(Boolean);
        });
    }

    async function waitForSalvageDialog(page) {
        const dialog = page.locator('dialog.popup[open]:has(#luker_clear_bound_presets_dialog)').last();
        await dialog.waitFor({ state: 'visible', timeout: 10_000 });
        return dialog;
    }

    async function waitForCollisionConfirm(page) {
        const dialog = page.locator('dialog.popup[open]').filter({
            hasText: /already exist and will be overwritten/i,
        }).last();
        await dialog.waitFor({ state: 'visible', timeout: 10_000 });
        return dialog;
    }

    async function setSalvageRowAction(dialog, slotName, action) {
        const row = dialog.locator(`.luker-cbp-row[data-slot-name="${slotName}"]`);
        await row.locator(`.luker-cbp-action[value="${action}"]`).check();
    }

    async function setSalvageRowGlobalName(dialog, slotName, name) {
        const row = dialog.locator(`.luker-cbp-row[data-slot-name="${slotName}"]`);
        const input = row.locator('.luker-cbp-global-name');
        await input.fill(name);
        await input.dispatchEvent('input');
    }

    async function clickSalvageOk(dialog) {
        await dialog.locator('.popup-button-ok').first().click();
    }

    async function clickSalvageCancel(dialog) {
        await dialog.locator('.popup-button-cancel').first().click();
    }

    async function clickBulkDiscard(dialog) {
        await dialog.locator('.luker-cbp-bulk-discard').click();
    }

    function seedThreeSlots(dataRoot, avatarFile, nameA = SLOT_A, nameB = SLOT_B, nameC = SLOT_C) {
        const filePath = resolve(dataRoot, 'default-user', 'characters', avatarFile);
        const png = readFileSync(filePath);
        const card = JSON.parse(readPngCard(png));
        if (!card.data) card.data = {};
        if (!card.data.extensions) card.data.extensions = {};
        if (!card.data.extensions.luker) card.data.extensions.luker = {};
        card.data.extensions.luker.chat_completion_preset = {
            presets: [
                { name: nameA, preset: { temperature: SLOT_A_TEMP, chat_completion_source: 'openai' } },
                { name: nameB, preset: { temperature: SLOT_B_TEMP, chat_completion_source: 'openai' } },
                { name: nameC, preset: { temperature: SLOT_C_TEMP, chat_completion_source: 'openai' } },
            ],
            defaultPresetName: nameB,
        };
        writeFileSync(filePath, writePngCard(png, JSON.stringify(card)));
    }

    function resetCardBindings(dataRoot, avatarFile) {
        const filePath = resolve(dataRoot, 'default-user', 'characters', avatarFile);
        const png = readFileSync(filePath);
        const card = JSON.parse(readPngCard(png));
        if (card?.data?.extensions?.luker) delete card.data.extensions.luker.chat_completion_preset;
        if (card?.extensions?.luker) delete card.extensions.luker.chat_completion_preset;
        writeFileSync(filePath, writePngCard(png, JSON.stringify(card)));
    }

    test.beforeEach(async () => {
        testId += 1;
        resetCardBindings(server.dataRoot, CHAR_AVATAR);
        seedThreeSlots(server.dataRoot, CHAR_AVATAR, uniq(SLOT_A), uniq(SLOT_B), uniq(SLOT_C));
    });

    test('(1) Discard all: wipes all card slots, does NOT touch the global preset library', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_NAME);

        const globalsBefore = await readAllGlobalPresetNames(page);

        await fireCharDropdownActionViaDom(page, 'clear_character_chat_completion_preset');
        const dialog = await waitForSalvageDialog(page);

        await clickBulkDiscard(dialog);
        await clickSalvageOk(dialog);

        await expect.poll(async () => (await readActiveCardBoundState(page)).isNull, { timeout: 10_000 }).toBe(true);

        const globalsAfter = await readAllGlobalPresetNames(page);
        expect(globalsAfter.sort()).toEqual(globalsBefore.sort());
    });

    test('(2) Save all (no collision): each slot becomes a fresh global; card wiped', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_NAME);

        const a = uniq(SLOT_A);
        const b = uniq(SLOT_B);
        const c = uniq(SLOT_C);
        const globalsBefore = new Set(await readAllGlobalPresetNames(page));
        for (const name of [a, b, c]) {
            expect(globalsBefore.has(name)).toBe(false);
        }

        await fireCharDropdownActionViaDom(page, 'clear_character_chat_completion_preset');
        const dialog = await waitForSalvageDialog(page);
        await clickSalvageOk(dialog);

        await expect.poll(async () => (await readActiveCardBoundState(page)).isNull, { timeout: 10_000 }).toBe(true);

        expect((await readGlobalPreset(page, a))?.temperature).toBeCloseTo(SLOT_A_TEMP, 5);
        expect((await readGlobalPreset(page, b))?.temperature).toBeCloseTo(SLOT_B_TEMP, 5);
        expect((await readGlobalPreset(page, c))?.temperature).toBeCloseTo(SLOT_C_TEMP, 5);
    });

    test('(3) Mixed Save/Discard: only Save slots become globals; card wiped', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_NAME);

        const a = uniq(SLOT_A);
        const b = uniq(SLOT_B);
        const c = uniq(SLOT_C);

        await fireCharDropdownActionViaDom(page, 'clear_character_chat_completion_preset');
        const dialog = await waitForSalvageDialog(page);

        await setSalvageRowAction(dialog, a, 'save');
        await setSalvageRowAction(dialog, b, 'discard');
        await setSalvageRowAction(dialog, c, 'save');
        await clickSalvageOk(dialog);

        await expect.poll(async () => (await readActiveCardBoundState(page)).isNull, { timeout: 10_000 }).toBe(true);

        expect((await readGlobalPreset(page, a))?.temperature).toBeCloseTo(SLOT_A_TEMP, 5);
        expect(await readGlobalPreset(page, b)).toBeNull();
        expect((await readGlobalPreset(page, c))?.temperature).toBeCloseTo(SLOT_C_TEMP, 5);
    });

    test('(4) Save with collision → Overwrite all: existing global gets card body; card wiped', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        const a = uniq(SLOT_A);
        await selectPresetByName(page, 'Default');
        await setCounterInput(page, '#temp_counter_openai', GLOBAL_COLLIDER_TEMP);
        await savePresetAsViaButton(page, a);

        expect((await readGlobalPreset(page, a))?.temperature).toBeCloseTo(GLOBAL_COLLIDER_TEMP, 5);

        await selectCharacterByName(page, CHAR_NAME);
        await fireCharDropdownActionViaDom(page, 'clear_character_chat_completion_preset');
        const dialog = await waitForSalvageDialog(page);
        await clickSalvageOk(dialog);

        const confirm = await waitForCollisionConfirm(page);
        await confirm.locator('.popup-button-ok').first().click();

        await expect.poll(async () => (await readActiveCardBoundState(page)).isNull, { timeout: 10_000 }).toBe(true);

        expect((await readGlobalPreset(page, a))?.temperature).toBeCloseTo(SLOT_A_TEMP, 5);
        expect((await readGlobalPreset(page, uniq(SLOT_B)))?.temperature).toBeCloseTo(SLOT_B_TEMP, 5);
        expect((await readGlobalPreset(page, uniq(SLOT_C)))?.temperature).toBeCloseTo(SLOT_C_TEMP, 5);
    });

    test('(5) Save with collision → Back → rename inline → succeeds without touching collider', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        const a = uniq(SLOT_A);
        await selectPresetByName(page, 'Default');
        await setCounterInput(page, '#temp_counter_openai', GLOBAL_COLLIDER_TEMP);
        await savePresetAsViaButton(page, a);
        const originalColliderTemp = (await readGlobalPreset(page, a)).temperature;

        await selectCharacterByName(page, CHAR_NAME);
        await fireCharDropdownActionViaDom(page, 'clear_character_chat_completion_preset');
        let dialog = await waitForSalvageDialog(page);
        await setSalvageRowAction(dialog, uniq(SLOT_B), 'discard');
        await setSalvageRowAction(dialog, uniq(SLOT_C), 'discard');
        await clickSalvageOk(dialog);

        const confirm = await waitForCollisionConfirm(page);
        await confirm.getByRole('button', { name: /^Back$/ }).click();

        dialog = await waitForSalvageDialog(page);

        const salvagedName = a + '_renamed';
        await setSalvageRowGlobalName(dialog, a, salvagedName);
        await setSalvageRowAction(dialog, uniq(SLOT_B), 'discard');
        await setSalvageRowAction(dialog, uniq(SLOT_C), 'discard');

        await clickSalvageOk(dialog);

        await expect.poll(async () => (await readActiveCardBoundState(page)).isNull, { timeout: 10_000 }).toBe(true);

        expect((await readGlobalPreset(page, salvagedName))?.temperature).toBeCloseTo(SLOT_A_TEMP, 5);
        expect((await readGlobalPreset(page, a))?.temperature).toBeCloseTo(originalColliderTemp, 5);
    });

    test('(6) Cancel from salvage dialog: no writes; card intact', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_NAME);

        const beforeCard = await readActiveCardBoundState(page);
        expect(beforeCard.presets?.length).toBe(3);

        const globalsBefore = await readAllGlobalPresetNames(page);

        await fireCharDropdownActionViaDom(page, 'clear_character_chat_completion_preset');
        const dialog = await waitForSalvageDialog(page);
        await clickSalvageCancel(dialog);

        await expect.poll(async () => (await readActiveCardBoundState(page)).presets?.length ?? -1, { timeout: 5000 }).toBe(3);

        const globalsAfter = await readAllGlobalPresetNames(page);
        expect(globalsAfter.sort()).toEqual(globalsBefore.sort());
    });
});

test.describe('#45 — card-bound preset and same-named local global preset coexist without shadowing', () => {
    const CHAR_NAME = 'Riven the Locksmith';
    const CHAR_AVATAR = 'riven-the-locksmith.png';
    const CONFLICT_NAME = 'ConflictFoo';
    const CARD_TEMPERATURE = 0.13;
    const LOCAL_TEMPERATURE = 0.87;

    test('both options appear grouped by origin and manual switch loads the correct body per origin', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'card-vs-local-same-name',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: CHAR_AVATAR,
                overrides: {
                    name: CHAR_NAME,
                    extensions: {
                        luker: {
                            chat_completion_preset: {
                                presets: [
                                    { name: CONFLICT_NAME, preset: { temperature: CARD_TEMPERATURE, chat_completion_source: 'openai' } },
                                ],
                                defaultPresetName: CONFLICT_NAME,
                            },
                        },
                    },
                },
            });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await selectCharacterByName(page, CHAR_NAME);

            const optState = await page.waitForFunction((name) => {
                const optgroup = document.querySelector('#settings_preset_openai optgroup[data-luker-card-bound="1"]');
                if (!optgroup) return false;
                const opts = Array.from(optgroup.querySelectorAll('option[data-luker-char-bound="1"]'));
                return opts.some(o => o.textContent === name);
            }, CONFLICT_NAME, { timeout: 15_000 });
            expect(await optState.jsonValue()).toBeTruthy();

            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(CARD_TEMPERATURE, 5);

            await selectPresetByName(page, 'Default');

            await setCounterInput(page, '#temp_counter_openai', LOCAL_TEMPERATURE);
            await savePresetAsViaButton(page, CONFLICT_NAME);

            const bothPresent = await page.evaluate((name) => {
                const cardOpt = document.querySelector(
                    '#settings_preset_openai optgroup[data-luker-card-bound="1"] option[data-luker-char-bound="1"]',
                );
                const cardMatches = cardOpt && cardOpt.textContent === name;
                const localOpts = Array.from(document.querySelectorAll('#settings_preset_openai > option'))
                    .filter(o => o.textContent === name && !o.hasAttribute('data-luker-char-bound'));
                return {
                    card: cardMatches ? cardOpt.value : null,
                    localCount: localOpts.length,
                    localValue: localOpts[0]?.value ?? null,
                };
            }, CONFLICT_NAME);
            expect(bothPresent.card).toBeTruthy();
            expect(bothPresent.card.startsWith('__luker_card__::')).toBe(true);
            expect(bothPresent.localCount).toBe(1);
            expect(bothPresent.localValue).toBeTruthy();
            expect(bothPresent.localValue.startsWith('__luker_card__::')).toBe(false);

            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(LOCAL_TEMPERATURE, 5);

            await selectPresetByValue(page, bothPresent.card);

            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(CARD_TEMPERATURE, 5);

            await selectPresetByValue(page, bothPresent.localValue);

            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(LOCAL_TEMPERATURE, 5);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#49 — card-bound preset export/import round-trip preserves shape', () => {
    const SRC_CHAR_NAME = 'Elyra the Emissary';
    const SRC_CHAR_AVATAR = 'elyra-the-emissary.png';
    const SLOT1_NAME = 'Slot1';
    const SLOT2_NAME = 'Slot2';
    const SLOT1_TEMP = 0.23;
    const SLOT2_TEMP = 0.77;

    async function exportSelectedCharacterAsPng(page) {
        await page.locator('#export_button').click();
        const dialog = page.locator('dialog.popup.character_export_popup[open]');
        await dialog.waitFor({ state: 'visible', timeout: 5000 });
        const dl = page.waitForEvent('download', { timeout: 30_000 });
        await dialog.locator('.popup-button-ok').click();
        return dl;
    }

    async function readCardBoundStateForActive(page) {
        return page.evaluate(() => {
            const ctx = window.Luker?.getContext?.();
            const chid = ctx?.characterId ?? window.this_chid;
            const c = ctx?.characters?.[chid];
            const listApi = ctx?.character?.presets?.list;
            return {
                name: c?.name || null,
                avatar: c?.avatar || null,
                presetsFromCtxApi: typeof listApi === 'function'
                    ? listApi(c).map(e => ({ name: e.name, isDefault: !!e.isDefault, hasBody: !!e.preset }))
                    : null,
                raw: c?.data?.extensions?.luker?.chat_completion_preset ?? null,
            };
        });
    }

    test('export PNG → delete source → import PNG → ghost optgroup + default auto-apply + on-disk shape survive', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'card-bound-preset-export-import',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: SRC_CHAR_AVATAR,
                overrides: {
                    name: SRC_CHAR_NAME,
                    extensions: {
                        luker: {
                            chat_completion_preset: {
                                presets: [
                                    { name: SLOT1_NAME, preset: { temperature: SLOT1_TEMP, chat_completion_source: 'openai' } },
                                    { name: SLOT2_NAME, preset: { temperature: SLOT2_TEMP, chat_completion_source: 'openai' } },
                                ],
                                defaultPresetName: SLOT1_NAME,
                            },
                        },
                    },
                },
            });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await selectCharacterByName(page, SRC_CHAR_NAME);
            await page.waitForFunction(() => {
                const sel = document.querySelector('#settings_preset_openai');
                const opt = sel?.querySelector('option[data-luker-char-bound="1"]');
                return Boolean(opt) && String(sel.value) === String(opt.value);
            }, { timeout: 15_000 });
            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(SLOT1_TEMP, 5);

            await openCharacterEditPanel(page);
            const download = await exportSelectedCharacterAsPng(page);
            const exportedPath = resolve(server.dataRoot, '_e2e_exported_character.png');
            await download.saveAs(exportedPath);

            const exportedPng = readFileSync(exportedPath);
            const exportedCard = JSON.parse(readPngCard(exportedPng));
            const exportedBoundState = exportedCard?.data?.extensions?.luker?.chat_completion_preset;
            expect(exportedBoundState).toBeTruthy();
            expect(exportedBoundState.defaultPresetName).toBe(SLOT1_NAME);
            expect(Array.isArray(exportedBoundState.presets)).toBe(true);
            expect(exportedBoundState.presets.map(p => p.name)).toEqual([SLOT1_NAME, SLOT2_NAME]);

            await openCharacterEditPanel(page);
            await deleteSelectedCharacter(page);
            await page.waitForFunction((n) => {
                const ctx = window.Luker?.getContext?.();
                return Array.isArray(ctx?.characters) && !ctx.characters.some(c => c?.name === n);
            }, SRC_CHAR_NAME, { timeout: 15_000 });

            await importCharacterFile(page, {
                filePath: exportedPath,
                expectedName: SRC_CHAR_NAME,
            });

            await clickCharacterCard(page, SRC_CHAR_NAME);
            await page.waitForFunction(() => {
                const sel = document.querySelector('#settings_preset_openai');
                const opt = sel?.querySelector('option[data-luker-char-bound="1"]');
                return Boolean(opt) && String(sel.value) === String(opt.value);
            }, { timeout: 20_000 });

            const optgroupSlotNames = await page.evaluate(() => {
                const sel = document.querySelector('#settings_preset_openai');
                const group = sel?.querySelector('optgroup[data-luker-card-bound="1"]');
                if (!group) return null;
                return Array.from(group.querySelectorAll('option')).map(o => o.textContent.trim());
            });
            expect(optgroupSlotNames).toContain(SLOT1_NAME);
            expect(optgroupSlotNames).toContain(SLOT2_NAME);

            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(SLOT1_TEMP, 5);

            const state = await readCardBoundStateForActive(page);
            expect(state.name).toBe(SRC_CHAR_NAME);
            expect(state.presetsFromCtxApi).not.toBeNull();
            const byName = Object.fromEntries(state.presetsFromCtxApi.map(e => [e.name, e]));
            expect(byName[SLOT1_NAME]).toEqual({ name: SLOT1_NAME, isDefault: true, hasBody: true });
            expect(byName[SLOT2_NAME]).toEqual({ name: SLOT2_NAME, isDefault: false, hasBody: true });

            const importedAvatar = state.avatar;
            expect(importedAvatar).toBeTruthy();
            const importedPath = resolve(server.dataRoot, 'default-user', 'characters', importedAvatar);
            const importedPng = readFileSync(importedPath);
            const importedCard = JSON.parse(readPngCard(importedPng));
            const importedBound = importedCard?.data?.extensions?.luker?.chat_completion_preset;
            expect(importedBound).toBeTruthy();
            expect(importedBound.defaultPresetName).toBe(SLOT1_NAME);
            expect(Array.isArray(importedBound.presets)).toBe(true);
            expect(importedBound.presets.map(p => p.name)).toEqual([SLOT1_NAME, SLOT2_NAME]);
            expect(importedBound.presets.find(p => p.name === SLOT1_NAME)?.preset?.temperature)
                .toBeCloseTo(SLOT1_TEMP, 5);
            expect(importedBound.presets.find(p => p.name === SLOT2_NAME)?.preset?.temperature)
                .toBeCloseTo(SLOT2_TEMP, 5);
        } finally {
            await mock.stop();
        }
    });
});

test.describe.serial('#62 — remove card-bound preset offers promote to global with collision handling', () => {
    const CARD_NAME = 'Promoter Aria';
    const CARD_AVATAR = 'promoter-aria.png';
    const SLOT_NAME = 'BoundEditedSlot';
    const MARKER_TEMP = 0.37;
    const MARKER_IDENTIFIER = 'luker-e2e-62-marker-prompt';
    const MARKER_CONTENT = 'This entry exists ONLY in the card snapshot.';

    let scope;
    let server;
    let mock;

    function makeSnapshotBody() {
        return {
            chat_completion_source: 'openai',
            temperature: MARKER_TEMP,
            prompts: [{
                identifier: MARKER_IDENTIFIER,
                name: 'e2e marker',
                role: 'system',
                content: MARKER_CONTENT,
                enabled: true,
            }],
        };
    }

    function seedCardSlot(dataRoot, avatarFile, slotName, body) {
        const p = path.resolve(dataRoot, 'default-user', 'characters', avatarFile);
        const png = fs.readFileSync(p);
        const card = JSON.parse(readPngCard(png));
        card.data = card.data || {};
        card.data.extensions = card.data.extensions || {};
        card.data.extensions.luker = card.data.extensions.luker || {};
        card.data.extensions.luker.chat_completion_preset = {
            presets: [{ name: slotName, preset: body }],
            defaultPresetName: slotName,
        };
        if (card.extensions?.luker) {
            card.extensions.luker.chat_completion_preset = card.data.extensions.luker.chat_completion_preset;
        }
        fs.writeFileSync(p, writePngCard(png, JSON.stringify(card)));
    }

    function readGlobalPresetFile(dataRoot, presetName) {
        const p = path.resolve(dataRoot, 'default-user', 'OpenAI Settings', `${presetName}.json`);
        if (!fs.existsSync(p)) return null;
        return JSON.parse(fs.readFileSync(p, 'utf8'));
    }

    function listGlobalPresetFiles(dataRoot) {
        const dir = path.resolve(dataRoot, 'default-user', 'OpenAI Settings');
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir);
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'preset/cardbound-remove-promote-to-global' });
        mock = await startMockLLM({});
        server = await startServer({
            scope,
            batchKey: 'preset',
            scenarioId: 'cardbound-remove-promote-to-global',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: CARD_AVATAR,
            overrides: { name: CARD_NAME },
        });
        normalizeIterStudioSettings(server.dataRoot);
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    async function waitTopPopup(page, { timeout = 5000 } = {}) {
        const popup = page.locator('dialog.popup[open]').last();
        await popup.waitFor({ state: 'visible', timeout });
        return { popup, dataId: await popup.getAttribute('data-id') };
    }

    async function waitPopupClosed(page, dataId, { timeout = 5000 } = {}) {
        if (!dataId) return;
        await page.locator(`dialog.popup[data-id="${dataId}"]`).waitFor({ state: 'hidden', timeout }).catch(() => {});
    }

    async function reseed(page, body = makeSnapshotBody()) {
        seedCardSlot(server.dataRoot, CARD_AVATAR, SLOT_NAME, body);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CARD_NAME);
        await page.waitForFunction(() => {
            const opt = document.querySelector('#settings_preset_openai option[data-luker-char-bound="1"]');
            return Boolean(opt);
        }, { timeout: 15_000 });
    }

    async function openManageAndClickRemove(page) {
        await fireCharDropdownActionViaDom(page, 'manage_character_bound_presets');
        const dialog = page.locator('#luker_manage_bound_presets_dialog');
        await dialog.waitFor({ state: 'visible', timeout: 5000 });
        const row = dialog.locator(`.luker-mbp-row[data-preset-name="${SLOT_NAME}"]`);
        await row.waitFor({ state: 'visible', timeout: 5000 });
        await row.locator('.luker-mbp-remove').click();
        return waitTopPopup(page);
    }

    test('Branch A: promote to a fresh (uncollided) global preset name', async ({ page }) => {
        await reseed(page);
        const beforeGlobalPresets = new Set(listGlobalPresetFiles(server.dataRoot));

        const { popup, dataId } = await openManageAndClickRemove(page);
        const okBtn = popup.locator('.popup-button-ok').first();
        const custom1Btn = popup.locator('.popup-button-custom[data-result="1001"]').first();
        const cancelBtn = popup.locator('.popup-button-cancel').first();
        await expect(okBtn).toBeVisible();
        await expect(custom1Btn).toBeVisible();
        await expect(cancelBtn).toBeVisible();
        await expect(popup).toContainText(SLOT_NAME);

        await okBtn.click();
        await waitPopupClosed(page, dataId);

        const { popup: inputPopup, dataId: inputId } = await waitTopPopup(page);
        const input = inputPopup.locator('input[type="text"], textarea').first();
        await input.waitFor({ state: 'visible', timeout: 5000 });
        await expect(input).toHaveValue(SLOT_NAME);
        const freshName = 'PromotedFreshA';
        await input.fill(freshName);
        await inputPopup.locator('.popup-button-ok').first().click();
        await waitPopupClosed(page, inputId);

        await expect.poll(
            () => readGlobalPresetFile(server.dataRoot, freshName)?.temperature ?? null,
            { timeout: 10_000 },
        ).toBeCloseTo(MARKER_TEMP, 5);
        const persisted = readGlobalPresetFile(server.dataRoot, freshName);
        expect(Array.isArray(persisted?.prompts)).toBe(true);
        expect(persisted.prompts.find(p => p?.identifier === MARKER_IDENTIFIER)?.content).toBe(MARKER_CONTENT);

        const afterGlobalPresets = new Set(listGlobalPresetFiles(server.dataRoot));
        const added = [...afterGlobalPresets].filter(f => !beforeGlobalPresets.has(f));
        expect(added).toContain(`${freshName}.json`);

        await expect.poll(async () => {
            const state = await page.evaluate((n) => {
                const ctx = window.SillyTavern?.getContext();
                const c = ctx?.characters?.find(ch => ch?.name === n);
                const raw = c?.data?.extensions?.luker?.chat_completion_preset;
                if (!raw) return { presets: [], isNull: true };
                if (Array.isArray(raw.presets)) return { presets: raw.presets.map(p => p.name), isNull: false };
                return { presets: [], isNull: false };
            }, CARD_NAME);
            return state.presets;
        }, { timeout: 5000 }).toEqual([]);
    });

    test('Branch B: promote collides with existing global preset → Overwrite', async ({ page }) => {
        await reseed(page);
        await selectPresetByName(page, 'Default');
        await setCounterInput(page, '#temp_counter_openai', 0.99);
        await savePresetAsViaButton(page, SLOT_NAME);
        await selectCharacterByName(page, CARD_NAME);
        await page.waitForFunction(() => {
            const opt = document.querySelector('#settings_preset_openai option[data-luker-char-bound="1"]');
            return Boolean(opt);
        }, { timeout: 10_000 });

        await expect.poll(
            () => readGlobalPresetFile(server.dataRoot, SLOT_NAME)?.temperature ?? null,
            { timeout: 5000 },
        ).toBeCloseTo(0.99, 5);

        const { popup, dataId } = await openManageAndClickRemove(page);
        await popup.locator('.popup-button-ok').first().click();
        await waitPopupClosed(page, dataId);

        const { popup: inputPopup, dataId: inputId } = await waitTopPopup(page);
        const input = inputPopup.locator('input[type="text"], textarea').first();
        await expect(input).toHaveValue(SLOT_NAME);
        await inputPopup.locator('.popup-button-ok').first().click();
        await waitPopupClosed(page, inputId);

        const { popup: collisionPopup, dataId: collisionId } = await waitTopPopup(page);
        await expect(collisionPopup).toContainText(SLOT_NAME);
        const overwriteBtn = collisionPopup.locator('.popup-button-ok').first();
        const renameBtn = collisionPopup.locator('.popup-button-custom[data-result="1001"]').first();
        await expect(overwriteBtn).toBeVisible();
        await expect(renameBtn).toBeVisible();
        await overwriteBtn.click();
        await waitPopupClosed(page, collisionId);

        await expect.poll(
            () => readGlobalPresetFile(server.dataRoot, SLOT_NAME)?.temperature ?? null,
            { timeout: 10_000 },
        ).toBeCloseTo(MARKER_TEMP, 5);
        const persisted = readGlobalPresetFile(server.dataRoot, SLOT_NAME);
        expect(persisted.prompts?.find(p => p?.identifier === MARKER_IDENTIFIER)?.content).toBe(MARKER_CONTENT);

        await expect.poll(async () => page.evaluate((n) => {
            const c = window.SillyTavern?.getContext()?.characters?.find(ch => ch?.name === n);
            const raw = c?.data?.extensions?.luker?.chat_completion_preset;
            return Array.isArray(raw?.presets) ? raw.presets.length : 0;
        }, CARD_NAME), { timeout: 5000 }).toBe(0);
    });

    test('Branch C: collision → Rename loops back to input, second name succeeds', async ({ page }) => {
        await reseed(page);
        await selectPresetByName(page, 'Default');
        await setCounterInput(page, '#temp_counter_openai', 0.11);
        await savePresetAsViaButton(page, SLOT_NAME);
        await selectCharacterByName(page, CARD_NAME);
        await page.waitForFunction(() => {
            const opt = document.querySelector('#settings_preset_openai option[data-luker-char-bound="1"]');
            return Boolean(opt);
        }, { timeout: 10_000 });

        const { popup, dataId } = await openManageAndClickRemove(page);
        await popup.locator('.popup-button-ok').first().click();
        await waitPopupClosed(page, dataId);

        const { popup: input1, dataId: input1Id } = await waitTopPopup(page);
        await input1.locator('.popup-button-ok').first().click();
        await waitPopupClosed(page, input1Id);

        const { popup: collision, dataId: collId } = await waitTopPopup(page);
        await collision.locator('.popup-button-custom[data-result="1001"]').first().click();
        await waitPopupClosed(page, collId);

        const { popup: input2, dataId: input2Id } = await waitTopPopup(page);
        const inp = input2.locator('input[type="text"], textarea').first();
        await expect(inp).toHaveValue(SLOT_NAME);
        const freshName = 'PromotedRenamedC';
        await inp.fill(freshName);
        await input2.locator('.popup-button-ok').first().click();
        await waitPopupClosed(page, input2Id);

        await expect.poll(
            () => readGlobalPresetFile(server.dataRoot, freshName)?.temperature ?? null,
            { timeout: 10_000 },
        ).toBeCloseTo(MARKER_TEMP, 5);
        const original = readGlobalPresetFile(server.dataRoot, SLOT_NAME);
        expect(original?.temperature).toBeCloseTo(0.11, 5);
        expect((original?.prompts ?? []).find(p => p?.identifier === MARKER_IDENTIFIER)).toBeUndefined();

        await expect.poll(async () => page.evaluate((n) => {
            const c = window.SillyTavern?.getContext()?.characters?.find(ch => ch?.name === n);
            return Array.isArray(c?.data?.extensions?.luker?.chat_completion_preset?.presets)
                ? c.data.extensions.luker.chat_completion_preset.presets.length
                : 0;
        }, CARD_NAME), { timeout: 5000 }).toBe(0);
    });

    test('Branch D: Discard drops the slot WITHOUT writing to global preset library', async ({ page }) => {
        await reseed(page);
        const beforeGlobalPresets = new Set(listGlobalPresetFiles(server.dataRoot));

        const { popup, dataId } = await openManageAndClickRemove(page);
        await popup.locator('.popup-button-custom[data-result="1001"]').first().click();
        await waitPopupClosed(page, dataId);

        await expect.poll(async () => page.evaluate((n) => {
            const c = window.SillyTavern?.getContext()?.characters?.find(ch => ch?.name === n);
            const raw = c?.data?.extensions?.luker?.chat_completion_preset;
            return Array.isArray(raw?.presets) ? raw.presets.length : (raw ? -1 : 0);
        }, CARD_NAME), { timeout: 5000 }).toBe(0);

        const afterGlobalPresets = new Set(listGlobalPresetFiles(server.dataRoot));
        const added = [...afterGlobalPresets].filter(f => !beforeGlobalPresets.has(f));
        expect(added).toEqual([]);
    });

    test('Branch E: Cancel on initial popup preserves the slot as-is', async ({ page }) => {
        await reseed(page);
        const beforeGlobalPresets = new Set(listGlobalPresetFiles(server.dataRoot));

        const { popup, dataId } = await openManageAndClickRemove(page);
        await popup.locator('.popup-button-cancel').first().click();
        await waitPopupClosed(page, dataId);

        const slot = await page.evaluate((n) => {
            const c = window.SillyTavern?.getContext()?.characters?.find(ch => ch?.name === n);
            const raw = c?.data?.extensions?.luker?.chat_completion_preset;
            const hit = raw?.presets?.[0];
            return hit ? { name: hit.name, temperature: hit.preset?.temperature, markerContent: hit.preset?.prompts?.find(p => p?.identifier === 'luker-e2e-62-marker-prompt')?.content } : null;
        }, CARD_NAME);
        expect(slot?.name).toBe(SLOT_NAME);
        expect(slot?.temperature).toBeCloseTo(MARKER_TEMP, 5);
        expect(slot?.markerContent).toBe(MARKER_CONTENT);

        const afterGlobalPresets = new Set(listGlobalPresetFiles(server.dataRoot));
        const added = [...afterGlobalPresets].filter(f => !beforeGlobalPresets.has(f));
        expect(added).toEqual([]);
    });

    test('Branch F: Save to global → Cancel on name input aborts and preserves the slot', async ({ page }) => {
        await reseed(page);
        const beforeGlobalPresets = new Set(listGlobalPresetFiles(server.dataRoot));

        const { popup, dataId } = await openManageAndClickRemove(page);
        await popup.locator('.popup-button-ok').first().click();
        await waitPopupClosed(page, dataId);

        const { popup: inputPopup, dataId: inputId } = await waitTopPopup(page);
        await inputPopup.locator('.popup-button-cancel').first().click();
        await waitPopupClosed(page, inputId);

        const state = await page.evaluate((n) => {
            const c = window.SillyTavern?.getContext()?.characters?.find(ch => ch?.name === n);
            const raw = c?.data?.extensions?.luker?.chat_completion_preset;
            return Array.isArray(raw?.presets) ? raw.presets.map(p => p.name) : [];
        }, CARD_NAME);
        expect(state).toEqual([SLOT_NAME]);

        const afterGlobalPresets = new Set(listGlobalPresetFiles(server.dataRoot));
        const added = [...afterGlobalPresets].filter(f => !beforeGlobalPresets.has(f));
        expect(added).toEqual([]);
    });
});

test.describe.serial('#72 — bound preset regex applies to historical messages on initial chat render', () => {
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

    let scope;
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

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'preset/bound-preset-regex-on-old-chat' });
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
        await scope?.dispose();
    });

    test('card-bound regex preset formats old chat messages on first render and restores cleanly when leaving', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        await selectPresetByName(page, MAIN_PLAIN_PRESET);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(MAIN_PLAIN_TEMP, 5);
        await page.evaluate(() => window.toastr?.clear?.());

        await selectCharacterByName(page, CARD_BOUND_CHAR_NAME);
        await expect(page.locator('#chat .mes')).toHaveCount(3, { timeout: 10_000 });

        const firstAiText = await page.locator('#chat .mes[mesid="0"] .mes_text').innerText();
        const lastAiText = await page.locator('#chat .mes[mesid="2"] .mes_text').innerText();
        expect(firstAiText).toContain('LIT_SIGNAL_LAMP');
        expect(firstAiText).not.toContain('RAW_LANTERN_CODE');
        expect(lastAiText).toContain('LIT_SIGNAL_LAMP');
        expect(lastAiText).not.toContain('RAW_LANTERN_CODE');

        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(CARD_REGEX_TEMP, 5);
        await expect(page.locator('#toast-container .toast-info')).toHaveCount(0);

        await selectCharacterByName(page, PLAIN_CHAR_NAME);
        await expect(page.locator('#chat .mes')).toHaveCount(1, { timeout: 10_000 });
        const plainText = await page.locator('#chat .mes[mesid="0"] .mes_text').innerText();
        expect(plainText).toContain('RAW_LANTERN_CODE');
        expect(plainText).not.toContain('LIT_SIGNAL_LAMP');
    });

    test('legacy name-bound unhydrated global regex preset formats old chat messages on first render', async ({ page }) => {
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
