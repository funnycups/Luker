// Consolidated E2E suite for preset CRUD, save/switch field reflection (#33),
// character-name default preset auto-select (#33b), export/import round-trip
// (#34), character-bound preset auto-switch (#35), embedded skills round-trip
// (#36), preset skill export without orchestrator (#65), and stored bundled
// skills stripping on export (#66).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { appendConnectionProfile, bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, openExtensionsDrawer, reloadAndAwait, selectCharacterByName } from '../_lib/page.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';
import {
    bindCurrentPresetToCharacter,
    normalizeIterStudioSettings,
    openAiResponseConfigDrawer,
    savePresetAsViaButton,
    selectPresetByName,
    setCounterInput,
} from './_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

test.describe('#33 — preset save → switch → field roundtrip (real UI)', () => {
    const PRESET_A = 'preset-A-iter';
    const VALUES_A = {
        temperature: 0.42,
        top_p: 0.77,
        openai_max_tokens: 1337,
        mainPromptContent: '*Ash leans against the rail, brass spyglass in hand.* You and {{char}} are watching the reef. Stay in scene; reply with two or three immersive paragraphs unless asked OOC.',
    };

    async function setMainPromptContent(page, content) {
        await page.evaluate((c) => {
            const ctx = window.Luker.getContext();
            const oai = ctx.chatCompletionSettings;
            const main = (oai.prompts || []).find(p => p?.identifier === 'main');
            if (main) main.content = c;
        }, content);
    }

    test('saved preset reflects every field after switch-away/back + restart', async ({ page, resources }) => {
        const mock = await startMockLLM({
            scriptedReplies: [
                '*Seraphina folds the chart away.* The lantern still holds, so we have time.',
            ],
        });
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'save-switch-reflect',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await setCounterInput(page, '#temp_counter_openai', VALUES_A.temperature);
            await setCounterInput(page, '#top_p_counter_openai', VALUES_A.top_p);
            await setCounterInput(page, '#openai_max_tokens', VALUES_A.openai_max_tokens);
            await setMainPromptContent(page, VALUES_A.mainPromptContent);

            await savePresetAsViaButton(page, PRESET_A);

            await selectPresetByName(page, 'Default');

            const switchPersisted = page.waitForResponse((response) => {
                const pathname = new URL(response.url()).pathname;
                return (pathname === '/api/settings/save' || pathname === '/api/settings/patch')
                    && response.request().method() === 'POST';
            }, { timeout: 15_000 });
            await selectPresetByName(page, PRESET_A);
            expect((await switchPersisted).ok()).toBe(true);

            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 }).toBe(VALUES_A.temperature);
            await expect.poll(async () => Number(await page.locator('#top_p_counter_openai').inputValue()), { timeout: 10_000 }).toBe(VALUES_A.top_p);
            await expect.poll(async () => Number(await page.locator('#openai_max_tokens').inputValue()), { timeout: 10_000 }).toBe(VALUES_A.openai_max_tokens);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectPresetByName(page, PRESET_A);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 15_000 }).toBe(VALUES_A.temperature);
            await expect.poll(async () => Number(await page.locator('#top_p_counter_openai').inputValue()), { timeout: 15_000 }).toBe(VALUES_A.top_p);
            await expect.poll(async () => Number(await page.locator('#openai_max_tokens').inputValue()), { timeout: 15_000 }).toBe(VALUES_A.openai_max_tokens);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#33b — per-character default preset (name-match autoSelect) (real UI)', () => {
    const ASH_NAME = 'Ash the Cartographer';
    const IYANA_NAME = 'Iyana the Watchwoman';
    const VALUES_ASH = { temperature: 0.33, top_p: 0.66 };
    const VALUES_IYANA = { temperature: 0.81, top_p: 0.43 };

    test('character switch picks the preset whose name matches; restart preserves the binding', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'char-default-preset',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot, avatarFile: 'ash-the-cartographer.png', overrides: { name: ASH_NAME } });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'iyana-the-watchwoman.png',
                overrides: {
                    name: IYANA_NAME,
                    description: 'A reserved watchwoman who walks the eastern stretch of the Bryn headland.',
                    personality: 'Reserved and steady; keeps her hands in her sleeves.',
                    scenario: 'You and Iyana share the eastern watch.',
                    first_mes: '*Iyana lifts a hand in greeting and does not speak first.*',
                },
            });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await page.evaluate(async () => {
                const mod = await import('/script.js');
                await mod.getCharacters();
            });
            await page.waitForFunction(({ a, b }) => {
                const ctx = window.Luker?.getContext?.();
                return ctx && [a, b].every(n => ctx.characters?.some(c => c?.name === n));
            }, { a: ASH_NAME, b: IYANA_NAME }, { timeout: 15_000 });

            await selectPresetByName(page, 'Default');
            await setCounterInput(page, '#temp_counter_openai', VALUES_ASH.temperature);
            await setCounterInput(page, '#top_p_counter_openai', VALUES_ASH.top_p);
            await savePresetAsViaButton(page, ASH_NAME);

            await selectPresetByName(page, 'Default');
            await setCounterInput(page, '#temp_counter_openai', VALUES_IYANA.temperature);
            await setCounterInput(page, '#top_p_counter_openai', VALUES_IYANA.top_p);
            await savePresetAsViaButton(page, IYANA_NAME);

            await selectCharacterByName(page, ASH_NAME);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(VALUES_ASH.temperature, 5);
            await expect.poll(async () => Number(await page.locator('#top_p_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(VALUES_ASH.top_p, 5);

            await selectCharacterByName(page, IYANA_NAME);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(VALUES_IYANA.temperature, 5);

            await selectCharacterByName(page, ASH_NAME);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(VALUES_ASH.temperature, 5);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, ASH_NAME);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 15_000 }).toBeCloseTo(VALUES_ASH.temperature, 5);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#34 — preset export → import (real UI)', () => {
    const SOURCE_PRESET = 'preset-A-export';
    const TARGET_PRESET = 'preset-A-imported';
    const SOURCE_VALUES = { temperature: 0.31, top_p: 0.62, presence_penalty: 0.21 };

    async function exportSelectedPreset(page) {
        const dl = page.waitForEvent('download', { timeout: 15_000 });
        await page.evaluate(() => {
            const el = document.querySelector('#export_oai_preset');
            if (!el) throw new Error('#export_oai_preset button not found');
            el.click();
        });
        return dl;
    }

    async function importPresetFile(page, filePath) {
        await page.evaluate(() => {
            const trigger = document.querySelector('#import_oai_preset');
            if (trigger) trigger.click();
        });
        const input = page.locator('#openai_preset_import_file');
        await input.setInputFiles(filePath);
        await page.waitForTimeout(800);
    }

    test('exported preset body reconstructs identically when imported', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'export-import',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name: 'primary-mock' });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await selectPresetByName(page, 'Default');
            await setCounterInput(page, '#temp_counter_openai', SOURCE_VALUES.temperature);
            await setCounterInput(page, '#top_p_counter_openai', SOURCE_VALUES.top_p);
            await setCounterInput(page, '#pres_pen_counter_openai', SOURCE_VALUES.presence_penalty);
            await savePresetAsViaButton(page, SOURCE_PRESET);

            const download = await exportSelectedPreset(page);
            const downloadPath = resolve(server.dataRoot, '_e2e_exported_preset.json');
            await download.saveAs(downloadPath);
            const exportedBody = JSON.parse(readFileSync(downloadPath, 'utf8'));
            expect(exportedBody.temperature).toBe(SOURCE_VALUES.temperature);
            expect(exportedBody.top_p).toBe(SOURCE_VALUES.top_p);
            expect(exportedBody.presence_penalty).toBe(SOURCE_VALUES.presence_penalty);

            await selectPresetByName(page, 'Default');

            const importPath = resolve(server.dataRoot, `${TARGET_PRESET}.json`);
            writeFileSync(importPath, JSON.stringify(exportedBody, null, 4));
            await importPresetFile(page, importPath);

            await page.waitForFunction((n) => Array.from(document.querySelectorAll('#settings_preset_openai option')).some(o => o.textContent === n), TARGET_PRESET, { timeout: 15_000 });
            await selectPresetByName(page, TARGET_PRESET);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(SOURCE_VALUES.temperature, 5);
            await expect.poll(async () => Number(await page.locator('#top_p_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(SOURCE_VALUES.top_p, 5);
            await expect.poll(
                () => JSON.parse(readFileSync(resolve(server.dataRoot, 'default-user', 'settings.json'), 'utf8')).oai_settings?.preset_settings_openai,
                { timeout: 15_000 },
            ).toBe(TARGET_PRESET);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectPresetByName(page, TARGET_PRESET);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 15_000 }).toBeCloseTo(SOURCE_VALUES.temperature, 5);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#35 — preset bound to character auto-switches with character (real UI)', () => {
    const ASH_NAME = 'Ash the Cartographer';
    const IYANA_NAME = 'Iyana the Watchwoman';
    const PRESET_A = 'pa-ash-bound';
    const PRESET_B = 'pa-iyana-bound';
    const VALUES_A = { temperature: 0.39, top_p: 0.71 };
    const VALUES_B = { temperature: 0.83, top_p: 0.56 };

    test('per-character bound presets activate on character switch and survive restart', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'char-bound',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot, avatarFile: 'ash-the-cartographer.png', overrides: { name: ASH_NAME } });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'iyana-the-watchwoman.png',
                overrides: {
                    name: IYANA_NAME,
                    description: 'A reserved watchwoman who walks the eastern stretch of the Bryn headland.',
                    personality: 'Reserved and steady; keeps her hands in her sleeves.',
                    scenario: 'You and Iyana share the eastern watch.',
                    first_mes: '*Iyana lifts a hand in greeting and does not speak first.*',
                },
            });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await selectPresetByName(page, 'Default');
            await setCounterInput(page, '#temp_counter_openai', VALUES_A.temperature);
            await setCounterInput(page, '#top_p_counter_openai', VALUES_A.top_p);
            await savePresetAsViaButton(page, PRESET_A);

            await selectPresetByName(page, 'Default');
            await setCounterInput(page, '#temp_counter_openai', VALUES_B.temperature);
            await setCounterInput(page, '#top_p_counter_openai', VALUES_B.top_p);
            await savePresetAsViaButton(page, PRESET_B);

            await selectCharacterByName(page, ASH_NAME);
            await selectPresetByName(page, PRESET_A);
            await bindCurrentPresetToCharacter(page);

            await selectCharacterByName(page, IYANA_NAME);
            await selectPresetByName(page, PRESET_B);
            await bindCurrentPresetToCharacter(page);

            await selectCharacterByName(page, ASH_NAME);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(VALUES_A.temperature, 5);

            await selectCharacterByName(page, IYANA_NAME);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(VALUES_B.temperature, 5);

            await selectCharacterByName(page, ASH_NAME);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 }).toBeCloseTo(VALUES_A.temperature, 5);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, ASH_NAME);
            await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 15_000 }).toBeCloseTo(VALUES_A.temperature, 5);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#36 — preset with embedded skills round-trips (real UI)', () => {
    const SOURCE_PRESET_NAME = 'p36-source-with-skills';
    const TARGET_PRESET_NAME = 'p36-imported-with-skills';
    const FIXTURE_SKILL_NAME = 'p36-export-roundtrip-skill';
    const FIXTURE_BODY_ANCHOR = '*Ash unfolds a worn chart and marks three points; the e2e fixture skill body anchor reads: roundtrip-v1.*';

    async function exportSelectedPresetWithSkills(page) {
        await openAiResponseConfigDrawer(page);
        const dl = page.waitForEvent('download', { timeout: 30_000 });
        const popupClicker = (async () => {
            try {
                const popup = page.locator('.popup:visible', { has: page.locator('.luker_skill_export_confirm') }).last();
                await popup.locator('.popup-button-ok').first().click({ timeout: 25_000 });
            } catch (_err) { /* popup never showed — caller will surface download timeout */ }
        })();
        await page.locator('#export_oai_preset').click();
        await popupClicker;
        return dl;
    }

    async function importPresetFileWithSkills(page, filePath) {
        await openAiResponseConfigDrawer(page);
        await page.locator('#import_oai_preset').click();
        const input = page.locator('#openai_preset_import_file');
        await input.setInputFiles(filePath);
        const popup = page.locator('.popup:visible', { has: page.locator('.luker_skill_import_dialog') }).last();
        await popup.locator('.popup-button-ok').first().click({ timeout: 15_000 });
        await popup.waitFor({ state: 'detached', timeout: 10_000 });
    }

    async function installSkillInPresetScope(page, presetName, skillName, bodyAnchor) {
        const payload = {
            version: 1,
            items: [{
                bundleFormat: 'inline-files-v1',
                name: skillName,
                description: 'Round-trip fixture skill: verifies preset export packs preset-scope skills.',
                files: [{
                    path: 'SKILL.md',
                    encoding: 'utf8',
                    content: [
                        '---',
                        `name: ${skillName}`,
                        'description: "Round-trip fixture skill: verifies preset export packs preset-scope skills."',
                        '---',
                        '',
                        '# Body',
                        '',
                        bodyAnchor,
                        '',
                    ].join('\n'),
                }],
            }],
        };
        await page.evaluate(async ({ scope, payload }) => {
            const ctx = window.Luker.getContext();
            await ctx.skills.executeExtractEmbed({ payload, targetScope: scope, conflictStrategies: {} });
        }, { scope: { kind: 'preset', name: presetName }, payload });
    }

    async function listSkillsInPresetScope(page, presetName) {
        return page.evaluate(async ({ scope }) => {
            const ctx = window.Luker.getContext();
            const list = await ctx.skills.list({ scope });
            return (list || []).map(s => s.name);
        }, { scope: { kind: 'preset', name: presetName } });
    }

    test('preset-scope skill packs into export payload, extracts into a new preset, survives restart', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: 'preset-embed-skills',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);

            await page.waitForFunction(() => {
                const ctx = window.Luker?.getContext?.();
                return !!ctx?.extensionSettings?.orchestrator;
            }, { timeout: 20_000 });

            await selectPresetByName(page, 'Default');
            await savePresetAsViaButton(page, SOURCE_PRESET_NAME);

            await installSkillInPresetScope(page, SOURCE_PRESET_NAME, FIXTURE_SKILL_NAME, FIXTURE_BODY_ANCHOR);
            const sourceList = await listSkillsInPresetScope(page, SOURCE_PRESET_NAME);
            expect(sourceList).toContain(FIXTURE_SKILL_NAME);

            const download = await exportSelectedPresetWithSkills(page);
            const downloadPath = resolve(server.dataRoot, '_e2e_exported_preset_skills.json');
            await download.saveAs(downloadPath);
            const exportedJson = JSON.parse(readFileSync(downloadPath, 'utf8'));
            expect(exportedJson?.extensions?.luker?.embedded_skills_source, 'exported preset must carry the skills embed').toBeTruthy();
            const exportedItem = (exportedJson.extensions.luker.embedded_skills_source.items || []).find(it => it?.name === FIXTURE_SKILL_NAME);
            expect(exportedItem, 'exported embed contains the fixture skill').toBeTruthy();

            await selectPresetByName(page, 'Default');
            const importPath = resolve(server.dataRoot, `${TARGET_PRESET_NAME}.json`);
            writeFileSync(importPath, JSON.stringify(exportedJson, null, 4));
            await importPresetFileWithSkills(page, importPath);

            await page.waitForFunction((n) => Array.from(document.querySelectorAll('#settings_preset_openai option')).some(o => o.textContent === n), TARGET_PRESET_NAME, { timeout: 15_000 });

            const targetList = await listSkillsInPresetScope(page, TARGET_PRESET_NAME);
            expect(targetList).toContain(FIXTURE_SKILL_NAME);
            await expect.poll(
                () => JSON.parse(readFileSync(resolve(server.dataRoot, 'default-user', 'settings.json'), 'utf8')).oai_settings?.preset_settings_openai,
                { timeout: 15_000 },
            ).toBe(TARGET_PRESET_NAME);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectPresetByName(page, TARGET_PRESET_NAME);
            const persistedList = await listSkillsInPresetScope(page, TARGET_PRESET_NAME);
            expect(persistedList).toContain(FIXTURE_SKILL_NAME);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#65 — preset export bundles skills without the orchestrator', () => {
    const PRESET = 'Default';
    const SKILL = 'tide-pacing';
    const SKILL_MD = [
        '---',
        `name: ${SKILL}`,
        'description: Pace night-watch scenes by the turn of the tide.',
        '---',
        '',
        'Let each scene close on the next turn of the tide rather than on a cliffhanger.',
        '',
    ].join('\n');

    async function disableOrchestratorViaUI(page, baseURL) {
        await openExtensionsDrawer(page);
        await page.locator('#extensions_details').click();
        const popup = page.locator('dialog.popup[open]', { has: page.locator('.extensions_info') });
        await expect(popup).toBeVisible({ timeout: 15_000 });
        const toggle = popup.locator('.extension_block[data-name="orchestrator"] .extension_toggle input[type="checkbox"]');
        await expect(toggle).toBeChecked({ timeout: 15_000 });
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        const reloaded = page.waitForEvent('load', { timeout: 30_000 });
        await popup.locator('.popup-button-ok').click();
        await reloaded;
        await awaitMainUI(page, baseURL);
    }

    test('Include bundles the preset-scope skill while the orchestrator extension is disabled', async ({ page, resources }) => {
        test.setTimeout(120_000);
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'preset',
                scenarioId: '65-preset-export-skills-without-orchestrator',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            const skillDir = resolve(server.dataRoot, 'default-user', 'skills', 'preset', PRESET, SKILL);
            mkdirSync(skillDir, { recursive: true });
            writeFileSync(resolve(skillDir, 'SKILL.md'), SKILL_MD);
            const scratchDir = (await resources.directory('preset skills export files')).path;

            await awaitMainUI(page, server.baseURL);
            await disableOrchestratorViaUI(page, server.baseURL);
            await expect.poll(() => page.evaluate(() => Boolean(window.Luker.getContext().getExtensionApi?.('orchestrator')))).toBe(false);

            await selectPresetByName(page, PRESET);
            await openAiResponseConfigDrawer(page);
            const download = page.waitForEvent('download', { timeout: 30_000 });
            await page.locator('#export_oai_preset').click();
            const confirm = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_export_confirm') });
            await expect(confirm).toBeVisible({ timeout: 15_000 });
            await expect(confirm.locator('.luker_skill_export_confirm_list li')).toHaveText([SKILL]);
            await confirm.locator('.popup-button-ok').click();
            const target = resolve(scratchDir, 'exported-preset.json');
            await (await download).saveAs(target);

            const exported = JSON.parse(readFileSync(target, 'utf8'));
            const payload = exported?.extensions?.luker?.embedded_skills_source;
            expect(payload?.version).toBe(1);
            expect(payload.items.map(item => item.name)).toEqual([SKILL]);
            expect(payload.items[0].files.find(f => f.path === 'SKILL.md').content).toBe(SKILL_MD);
        } finally {
            await mock.stop();
        }
    });
});

test.describe.serial('#66 — preset export drops stored bundled skills unless Include', () => {
    const INSTALLED_PRESET = 'harbour-watch';
    const DECLINED_PRESET = 'salt-flats';
    const BUNDLED_SKILL = 'swell-reading';
    const LOCAL_SKILL = 'bell-count';

    function skillMd(name, description, body) {
        return ['---', `name: ${name}`, `description: ${description}`, '---', '', body, ''].join('\n');
    }

    const BUNDLED_MD = skillMd(BUNDLED_SKILL, 'Reading the swell before the harbour bar.', 'Name the bar passable only after three even sets of swell.');
    const LOCAL_MD = skillMd(LOCAL_SKILL, 'Counting the harbour bell.', 'Count the bell strokes aloud before answering the boats.');

    let scope;
    let server;
    let mock;
    let scratchDir;

    function bundledPayload() {
        return {
            version: 1,
            items: [{ bundleFormat: 'inline-files-v1', name: BUNDLED_SKILL, files: [{ path: 'SKILL.md', encoding: 'utf8', content: BUNDLED_MD }] }],
        };
    }

    function writePresetFile(name) {
        const body = JSON.parse(readFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), 'utf8'));
        body.extensions = { ...(body.extensions || {}), luker: { embedded_skills_source: bundledPayload() } };
        const filePath = resolve(scratchDir, `${name}.json`);
        writeFileSync(filePath, JSON.stringify(body, null, 4));
        return filePath;
    }

    function storedPreset(name) {
        return JSON.parse(readFileSync(resolve(server.dataRoot, 'default-user', 'OpenAI Settings', `${name}.json`), 'utf8'));
    }

    async function importPreset(page, name, decision) {
        await openAiResponseConfigDrawer(page);
        const chooser = page.waitForEvent('filechooser');
        await page.locator('#import_oai_preset').click();
        await (await chooser).setFiles(writePresetFile(name));
        const dialog = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_import_dialog') });
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await expect(dialog.locator(`tr[data-skill-import-name="${BUNDLED_SKILL}"]`)).toHaveAttribute('data-skill-import-conflict', 'new');
        const extractDone = decision === 'install'
            ? page.waitForResponse(
                res => new URL(res.url()).pathname === '/api/skills/extract-embed/execute' && res.request().method() === 'POST',
                { timeout: 15_000 },
            )
            : null;
        await dialog.locator(decision === 'install' ? '.popup-button-ok' : '.popup-button-cancel').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });
        if (extractDone) {
            expect((await extractDone).ok()).toBe(true);
        }
        await expect.poll(() => {
            try { return storedPreset(name).extensions?.luker?.embedded_skills_source?.items?.length; } catch { return 0; }
        }, { timeout: 15_000 }).toBe(1);
    }

    async function exportPreset(page, name, decision, listed = []) {
        await selectPresetByName(page, name);
        await openAiResponseConfigDrawer(page);
        const download = page.waitForEvent('download', { timeout: 30_000 });
        await page.locator('#export_oai_preset').click();
        const confirm = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_export_confirm') });
        if (decision !== 'none') {
            await expect(confirm).toBeVisible({ timeout: 15_000 });
            await expect(confirm.locator('.luker_skill_export_confirm_list li')).toHaveText(listed);
            await expect(confirm.locator('.luker_skill_export_confirm_scope')).toContainText(name);
            await confirm.locator(decision === 'include' ? '.popup-button-ok' : '.popup-button-cancel').click();
            await expect(confirm).toBeHidden();
        }
        const file = await download;
        await expect(confirm).toHaveCount(0);
        const target = resolve(scratchDir, `${name}-${decision}-export.json`);
        await file.saveAs(target);
        return JSON.parse(readFileSync(target, 'utf8'));
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'preset/66-preset-export-drops-stored-skills' });
        mock = await startMockLLM({});
        server = await startServer({
            scope,
            batchKey: 'preset',
            scenarioId: '66-preset-export-drops-stored-skills',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        scratchDir = (await scope.directory('stored preset skills export files')).path;
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('Skip and no-confirm exports carry no bundled skills; Include carries the installed ones', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);

        await importPreset(page, INSTALLED_PRESET, 'install');
        const scopeDir = resolve(server.dataRoot, 'default-user', 'skills', 'preset', INSTALLED_PRESET);
        await expect.poll(() => {
            try { return readFileSync(resolve(scopeDir, BUNDLED_SKILL, 'SKILL.md'), 'utf8'); } catch { return ''; }
        }, { timeout: 15_000 }).toBe(BUNDLED_MD);
        mkdirSync(resolve(scopeDir, LOCAL_SKILL), { recursive: true });
        writeFileSync(resolve(scopeDir, LOCAL_SKILL, 'SKILL.md'), LOCAL_MD);
        const installedStored = storedPreset(INSTALLED_PRESET).extensions.luker.embedded_skills_source;

        const skipped = await exportPreset(page, INSTALLED_PRESET, 'skip', [LOCAL_SKILL, BUNDLED_SKILL]);
        expect(skipped.extensions?.luker?.embedded_skills_source).toBeUndefined();

        const included = await exportPreset(page, INSTALLED_PRESET, 'include', [LOCAL_SKILL, BUNDLED_SKILL]);
        const fresh = included.extensions.luker.embedded_skills_source;
        expect(fresh.items.map(item => item.name).sort()).toEqual([LOCAL_SKILL, BUNDLED_SKILL]);
        expect(fresh.items.find(item => item.name === LOCAL_SKILL).files.find(f => f.path === 'SKILL.md').content).toBe(LOCAL_MD);

        await importPreset(page, DECLINED_PRESET, 'cancel');
        const declinedStored = storedPreset(DECLINED_PRESET).extensions.luker.embedded_skills_source;
        const noConfirm = await exportPreset(page, DECLINED_PRESET, 'none');
        expect(noConfirm.extensions?.luker?.embedded_skills_source).toBeUndefined();

        expect(storedPreset(INSTALLED_PRESET).extensions.luker.embedded_skills_source).toEqual(installedStored);
        expect(storedPreset(DECLINED_PRESET).extensions.luker.embedded_skills_source).toEqual(declinedStored);
    });

    test('a transport failure during packing exports without stale bundled skills', async ({ page, context }) => {
        const preset = 'offline-harbour-watch';
        await awaitMainUI(page, server.baseURL);
        await importPreset(page, preset, 'install');
        await expect.poll(() => {
            try {
                return readFileSync(resolve(server.dataRoot, 'default-user', 'skills', 'preset', preset, BUNDLED_SKILL, 'SKILL.md'), 'utf8');
            } catch {
                return '';
            }
        }, { timeout: 15_000 }).toBe(BUNDLED_MD);
        await selectPresetByName(page, preset);
        await openAiResponseConfigDrawer(page);
        const download = page.waitForEvent('download');
        await page.locator('#export_oai_preset').click();
        const confirm = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_export_confirm') });
        await expect(confirm).toBeVisible();
        await expect(confirm.locator('.luker_skill_export_confirm_list li')).toHaveText([BUNDLED_SKILL]);
        await page.evaluate(async () => {
            await window.Luker.getContext().saveSettings();
        });
        const source = storedPreset(preset);
        await context.setOffline(true);
        try {
            await confirm.locator('.popup-button-ok').click();
            await expect(page.locator('#toast-container .toast-error', { hasText: /Failed to bundle skills with preset/i })).toBeVisible();
            const target = resolve(scratchDir, 'failed-pack.json');
            await (await download).saveAs(target);
            expect(JSON.parse(readFileSync(target, 'utf8')).extensions?.luker?.embedded_skills_source).toBeUndefined();
            expect(storedPreset(preset)).toEqual(source);
        } finally {
            await context.setOffline(false);
        }
    });
});
