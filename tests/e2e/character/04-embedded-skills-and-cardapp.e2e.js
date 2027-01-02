// Consolidated E2E suite for CardApp dynamic world books (#24), CardApp
// orchestrator overrides (#35), embedded skills import dialog (#38),
// character card export with embedded skills (#39), legacy single-binding
// embedded skills (#48), and CardApp Studio orchestrator preset tool (#96).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    BRYN_ENTRIES,
    listCharacters,
    markOnboarded,
    writeWorldBook,
} from '../_lib/fixtures.js';
import { approveCardAppTrustPopup, awaitMainUI, closeRightNavDrawer, reloadAndAwait, selectCharacterByName } from '../_lib/page.js';
import { deleteSelectedCharacter, importCharacterFile } from '../_lib/ui-character.js';
import {
    editOrchAgentField,
    enableOrchestratorMode,
    getOrchRuntimeLimitInput,
    openOrchestratorSkillManager,
    readOrchAgentField,
} from '../_lib/ui-orchestrator.js';
import { closeWorkbench, openCardAppStudio, setOrchMode } from '../_lib/ui-workbench.js';
import { getRenderedWorldEntries, openWorldInfoDrawer, selectWorldBook } from '../_lib/ui-worldinfo.js';
import { read as readPngCard, write as writePngCard } from '../../../src/character-card-parser.js';
import extractPng from '../../../src/png/extract.js';
import { writeCharacterPng } from '../groups/_helpers.js';
import { normalizeIterStudioSettings } from '../preset/_helpers.js';
import {
    clickCharacterCard,
    disableTagImportPopup,
    dismissAnyPopup,
    openCharacterEditPanel,
    writeEmbeddedCharacter,
} from './_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function readSeedPng() {
    return readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
}

function embedPaths(value, prefix = '') {
    if (!value || typeof value !== 'object') return [];
    const out = [];
    for (const [key, child] of Object.entries(value)) {
        const here = prefix ? `${prefix}.${key}` : key;
        if (key === 'embedded_skills_source') out.push(here);
        out.push(...embedPaths(child, here));
    }
    return out;
}

function quotedSkillMd(name, description, body) {
    return ['---', `name: ${name}`, `description: "${description}"`, '---', '', body, ''].join('\n');
}

function plainSkillMd(name, description, body) {
    return ['---', `name: ${name}`, `description: ${description}`, '---', '', body, ''].join('\n');
}

function embedPayload(items) {
    return {
        version: 1,
        items: items.map(({ name, description, body }) => ({
            bundleFormat: 'inline-files-v1',
            name,
            files: [{ path: 'SKILL.md', encoding: 'utf8', content: quotedSkillMd(name, description, body) }],
        })),
    };
}

test.describe('#24 — CardApp.replaceWorldBookEntries (Luker-only dynamic world book)', () => {
    const ASH_NAME = 'Ash the Cartographer';
    const REPLACEMENT_ENTRIES = [
        {
            key: ['eastern light'],
            comment: 'replaced/eastern-light',
            content: 'Dynamic entry: eastern light is offline; trim wick before dawn.',
            order: 100,
        },
        {
            key: ['skiff alpha'],
            comment: 'replaced/skiff-alpha',
            content: 'Dynamic entry: skiff Alpha rounded the headland at 03:14.',
            order: 110,
        },
        {
            key: ['skiff beta'],
            comment: 'replaced/skiff-beta',
            content: 'Dynamic entry: skiff Beta delayed by drift; ETA + 40 min.',
            order: 120,
        },
    ];

    test('replace wipes baseline + writes new entries; new entries surface in the WI editor; survives restart', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'replace-wi' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            const bookName = writeWorldBook({ dataRoot: server.dataRoot, name: 'bryn-headland-replace', entries: BRYN_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                overrides: { extensions: { world: bookName } },
            });

            await awaitMainUI(page, server.baseURL);

            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);

            const bookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${bookName}.json`);
            const baseline = JSON.parse(readFileSync(bookPath, 'utf8'));
            expect(Object.keys(baseline.entries)).toHaveLength(2);
            const baselineComments = Object.values(baseline.entries).map(e => e.comment).sort();
            expect(baselineComments).toEqual(expect.arrayContaining(['reef-conditions', 'drifters']));

            const replaceResult = await page.evaluate(async ({ targetBookName, entries }) => {
                const mod = await import('/scripts/extensions/card-app/context.js');
                const ctx0 = window.Luker.getContext();
                const charObj = ctx0.characters?.[ctx0.characterId];
                const charId = String(charObj?.avatar || '').replace(/\.png$/i, '');
                const container = document.createElement('div');
                const cardAppCtx = mod.buildContext(container, charId, {});
                if (typeof cardAppCtx.replaceWorldBookEntries !== 'function') {
                    return { ok: false, reason: 'replaceWorldBookEntries not on CardApp ctx' };
                }
                const partial = entries.map((e, i) => ({ ...e, uid: 9999 + i }));
                const created = await cardAppCtx.replaceWorldBookEntries(targetBookName, partial);
                return {
                    ok: true,
                    createdCount: Array.isArray(created) ? created.length : 0,
                    createdUids: Array.isArray(created) ? created.map(e => e.uid) : [],
                };
            }, { targetBookName: bookName, entries: REPLACEMENT_ENTRIES });

            expect(replaceResult.ok, `replace failed: ${replaceResult.reason}`).toBe(true);
            expect(replaceResult.createdCount).toBe(REPLACEMENT_ENTRIES.length);
            for (const uid of replaceResult.createdUids) {
                expect(uid, 'caller-supplied uids are NOT honored').toBeLessThan(9999);
            }

            const afterReplace = JSON.parse(readFileSync(bookPath, 'utf8'));
            const afterComments = Object.values(afterReplace.entries).map(e => e.comment).sort();
            expect(afterComments).toHaveLength(3);
            expect(afterComments).toEqual(expect.arrayContaining([
                'replaced/eastern-light',
                'replaced/skiff-alpha',
                'replaced/skiff-beta',
            ]));
            expect(afterComments).not.toContain('reef-conditions');
            expect(afterComments).not.toContain('drifters');

            await closeRightNavDrawer(page);
            await dismissAnyPopup(page);
            await openWorldInfoDrawer(page);
            await selectWorldBook(page, bookName);
            const rendered = await getRenderedWorldEntries(page);
            const renderedComments = rendered.map(r => r.comment).sort();
            expect(renderedComments).toEqual(expect.arrayContaining([
                'replaced/eastern-light',
                'replaced/skiff-alpha',
                'replaced/skiff-beta',
            ]));
            expect(renderedComments).not.toContain('reef-conditions');
            expect(renderedComments).not.toContain('drifters');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            const afterRestart = JSON.parse(readFileSync(bookPath, 'utf8'));
            const afterRestartComments = Object.values(afterRestart.entries).map(e => e.comment).sort();
            expect(afterRestartComments).toEqual(expect.arrayContaining([
                'replaced/eastern-light', 'replaced/skiff-alpha', 'replaced/skiff-beta',
            ]));
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#35 — CardApp setOrchestratorOverride saves the card preset switch', () => {
    const NAME = 'Maren of the Tide House';

    const CARD_APP_ENTRY = [
        'export function init(ctx) {',
        '    const btn = document.createElement("button");',
        '    btn.id = "tide-house-switch";',
        '    btn.textContent = "Open the tide log";',
        '    const out = document.createElement("pre");',
        '    out.id = "tide-house-result";',
        '    btn.addEventListener("click", async () => {',
        '        const before = ctx.getOrchestratorOverride();',
        '        let ok = null;',
        '        let error = "";',
        '        try {',
        '            ok = await ctx.setOrchestratorOverride({ presetId: "tide_log" });',
        '        } catch (err) {',
        '            error = String(err && err.message || err);',
        '        }',
        '        const after = ctx.getOrchestratorOverride();',
        '        out.textContent = JSON.stringify({ before, ok, after, error });',
        '    });',
        '    ctx.container.appendChild(btn);',
        '    ctx.container.appendChild(out);',
        '    const clear = document.createElement("button");',
        '    clear.id = "tide-house-clear";',
        '    clear.textContent = "Return to the common watch";',
        '    clear.addEventListener("click", async () => {',
        '        out.textContent = JSON.stringify({ cleared: await ctx.clearOrchestratorOverride() });',
        '    });',
        '    ctx.container.appendChild(clear);',
        '}',
        '',
    ].join('\n');

    const LOOP_PRESETS = {
        reef_watch: { name: 'Reef watch', system_prompt: 'Narrate the night reef from the tide-house window.', tools: {}, max_rounds: 6, wall_clock_budget_ms: 60000 },
        tide_log: { name: 'Tide log', system_prompt: 'Keep the tide log in Maren\'s clipped hand, one line per bell.', tools: {}, max_rounds: 6, wall_clock_budget_ms: 60000 },
    };

    async function readCardOrchestrator(page, avatar) {
        return await page.evaluate(async (avatarUrl) => {
            const ctx = window.Luker.getContext();
            const resp = await fetch('/api/characters/get', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({ avatar_url: avatarUrl }),
            });
            const data = await resp.json();
            return data?.data?.extensions?.orchestrator || null;
        }, avatar);
    }

    test('button click switches loop preset to tide_log and the card file keeps it after restart', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: '35-cardapp-orchestrator-override' });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            const tmpDir = (await resources.directory('luker-e2e-35')).path;
            const v2 = {
                name: NAME,
                description: 'Keeper of the tide house on the western channel. Reads the water by glass and by bell.',
                personality: 'Exacting, patient, wry about anyone who trusts a chart over the water.',
                scenario: 'You share the tide house with Maren through the long night watch.',
                first_mes: '*Maren turns the tide-glass and marks the bell in the log.* "Slack water in a quarter hour. Sit where you can see the channel."',
                mes_example: '',
                creator_notes: 'e2e fixture — CardApp orchestrator preset switch',
                system_prompt: 'You are Maren. Stay in scene.',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: ['rp', 'fixture'],
                creator: 'luker-e2e',
                character_version: '1.0',
                extensions: {
                    card_app: { enabled: true, entry: 'index.js', files: { 'index.js': CARD_APP_ENTRY } },
                    orchestrator: {
                        override: { mode: 'loop' },
                        presetLibraries: { spec: {}, agenda: {}, director: {}, loop: LOOP_PRESETS },
                        activePresetIds: { spec: '', agenda: '', loop: 'reef_watch', director: '' },
                    },
                },
            };
            const pngPath = resolve(tmpDir, 'maren.png');
            writeFileSync(pngPath, writePngCard(readSeedPng(), JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', ...v2, data: v2 })));

            await awaitMainUI(page, server.baseURL);
            await importCharacterFile(page, { filePath: pngPath, expectedName: NAME });
            await dismissAnyPopup(page);
            await closeRightNavDrawer(page);
            await selectCharacterByName(page, NAME);
            await approveCardAppTrustPopup(page);

            const avatar = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters?.[ctx.characterId]?.avatar || '';
            });
            expect(avatar).toBeTruthy();
            expect((await readCardOrchestrator(page, avatar))?.activePresetIds?.loop).toBe('reef_watch');

            await page.locator('#card-app-container').waitFor({ state: 'visible', timeout: 30_000 });
            const button = page.locator('#tide-house-switch');
            await button.waitFor({ state: 'visible', timeout: 20_000 });
            await enableOrchestratorMode(page, 'loop', { closeAfter: false });
            await expect.poll(() => readOrchAgentField(page, 'loop_agent')).toBe(LOOP_PRESETS.reef_watch.system_prompt);
            await editOrchAgentField(page, 'loop_agent', 'Keep the unsent harbor observations in the margin.');
            const maxRounds = await getOrchRuntimeLimitInput(page, /Loop max rounds|Loop 最大轮次|Loop 最大輪次|Loop 最大轮数|Loop 最大輪數/i);
            await maxRounds.fill('11');
            await maxRounds.press('Tab');
            await expect.poll(async () => (await readCardOrchestrator(page, avatar))?.presetLibraries?.loop?.reef_watch?.max_rounds).toBe(11);
            await setOrchMode(page, 'spec');
            await setOrchMode(page, 'loop');
            await expect.poll(() => readOrchAgentField(page, 'loop_agent')).toBe('Keep the unsent harbor observations in the margin.');
            await closeWorkbench(page);
            await button.click();

            const resultEl = page.locator('#tide-house-result');
            await expect(resultEl).not.toBeEmpty({ timeout: 15_000 });
            const result = JSON.parse(await resultEl.textContent());
            expect(result.error).toBe('');
            expect(result.before).toEqual({ mode: 'loop', enabled: true });
            expect(result.ok).toBe(true);
            expect(result.after).toEqual({ mode: 'loop', enabled: true });

            await expect.poll(async () => (await readCardOrchestrator(page, avatar))?.activePresetIds?.loop, { timeout: 15_000 })
                .toBe('tide_log');
            await expect.poll(() => readOrchAgentField(page, 'loop_agent')).toBe(LOOP_PRESETS.tide_log.system_prompt);
            await expect.poll(async () => (await readCardOrchestrator(page, avatar))?.presetLibraries?.loop?.tide_log?.system_prompt)
                .toBe(LOOP_PRESETS.tide_log.system_prompt);
            await closeWorkbench(page);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            const afterRestart = await readCardOrchestrator(page, avatar);
            expect(afterRestart.activePresetIds.loop).toBe('tide_log');
            expect(Object.keys(afterRestart.presetLibraries.loop).sort()).toEqual(['reef_watch', 'tide_log']);
            await selectCharacterByName(page, NAME);
            await enableOrchestratorMode(page, 'loop', { closeAfter: false });
            await expect.poll(() => readOrchAgentField(page, 'loop_agent')).toBe(LOOP_PRESETS.tide_log.system_prompt);
            await closeWorkbench(page);
            await page.locator('#tide-house-clear').click();
            await expect(page.locator('#tide-house-result')).toContainText('"cleared":true');
            await expect.poll(() => readOrchAgentField(page, 'loop_agent')).not.toBe(LOOP_PRESETS.tide_log.system_prompt);
            await expect.poll(async () => (await readCardOrchestrator(page, avatar))?.activePresetIds?.loop || '').toBe('');
        } finally {
            await mock.stop();
        }
    });
});

test.describe.serial('#38 — embedded skills import dialog on a newly imported card', () => {
    const LEDGER_SKILL = 'tide-ledger';
    const VOICE_SKILL = 'keeper-voice';
    const BOUND_PRESET_SKILL = 'lantern-pacing';

    const LEDGER_BODY = 'Record each turn of the tide against the lantern bell before the next watch begins.';
    const BOUND_PRESET_BODY = 'Let each scene breathe through one full sweep of the lantern before the reef answers.';
    const VOICE_ORIGINAL_BODY = 'Speak in the clipped cadence of a keeper who has not slept since the last storm.';
    const VOICE_CARD_BODY = 'Speak softly and in long sentences, the way the keeper talks to the lamp at slack water.';

    let scope;
    let server;
    let mock;
    let scratchDir;

    function buildCardPng(name, fileName) {
        const data = {
            name,
            description: `${name} keeps the eastern light above the Bryn reef and logs every ship that rounds the gull rocks.`,
            personality: 'Patient, watchful, slow to speak and quick to notice a lantern that should not be there.',
            scenario: 'You climb the spiral stair while the keeper trims the wick and the reef grows restless below.',
            first_mes: '*The keeper does not turn from the lantern.* "Close the hatch behind you. The wick is fickle tonight."',
            mes_example: '',
            creator_notes: 'e2e fixture — embedded skills import dialog',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['rp', 'fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {
                luker: {
                    embedded_skills_source: embedPayload([
                        { name: LEDGER_SKILL, description: 'Tide ledger kept by the lighthouse keeper.', body: LEDGER_BODY },
                        { name: VOICE_SKILL, description: 'How the keeper speaks on the night watch.', body: VOICE_CARD_BODY },
                    ]),
                    chat_completion_preset: {
                        presets: [{
                            name: 'Night Watch',
                            preset: {
                                temperature: 0.8,
                                extensions: {
                                    luker: {
                                        embedded_skills_source: embedPayload([
                                            { name: BOUND_PRESET_SKILL, description: 'Scene pacing for the lighthouse watch.', body: BOUND_PRESET_BODY },
                                        ]),
                                    },
                                },
                            },
                        }],
                        defaultPresetName: 'Night Watch',
                    },
                },
            },
        };
        const png = writePngCard(readSeedPng(), JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', ...data, data }));
        const filePath = resolve(scratchDir, fileName);
        writeFileSync(filePath, png);
        return filePath;
    }

    function skillsRoot() {
        return resolve(server.dataRoot, 'default-user', 'skills');
    }

    function characterSkillPath(avatar, name) {
        return resolve(skillsRoot(), 'character', avatar, name, 'SKILL.md');
    }

    function seedOriginalVoiceSkill(avatar) {
        const path = characterSkillPath(avatar, VOICE_SKILL);
        mkdirSync(resolve(path, '..'), { recursive: true });
        writeFileSync(path, quotedSkillMd(VOICE_SKILL, 'How the keeper speaks on the night watch.', VOICE_ORIGINAL_BODY));
    }

    async function importCard(page, name, fileName) {
        const before = new Set(listCharacters({ dataRoot: server.dataRoot }));
        await importCharacterFile(page, { filePath: buildCardPng(name, fileName), expectedName: name });
        const added = listCharacters({ dataRoot: server.dataRoot }).filter(f => !before.has(f));
        expect(added, `exactly one new card on disk for ${name}`).toHaveLength(1);
        return added[0];
    }

    async function openCardAndInstall(page, name, decision) {
        await clickCharacterCard(page, name);
        const dialog = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_import_dialog') });
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await expect(dialog.locator(`tr[data-skill-import-name="${LEDGER_SKILL}"]`)).toHaveAttribute('data-skill-import-conflict', 'new');
        await expect(dialog.locator(`tr[data-skill-import-name="${BOUND_PRESET_SKILL}"]`)).toHaveAttribute('data-skill-import-conflict', 'new');
        const voiceRow = dialog.locator(`tr[data-skill-import-name="${VOICE_SKILL}"]`);
        await expect(voiceRow).toHaveAttribute('data-skill-import-conflict', 'different');
        await voiceRow.locator(`input[type="radio"][value="${decision}"]`).check();
        await dialog.locator('.popup-button-ok').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });
        await expect(page.locator('#toast-container .toast', { hasText: 'Skills imported' })).toBeVisible({ timeout: 15_000 });
    }

    function assertNothingOutsideCharacterScope() {
        for (const name of [LEDGER_SKILL, VOICE_SKILL, BOUND_PRESET_SKILL]) {
            expect(existsSync(resolve(skillsRoot(), 'global', name)), `${name} not in global scope`).toBe(false);
        }
        expect(existsSync(resolve(skillsRoot(), 'preset')), 'no preset scope created').toBe(false);
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'character/38-import-embedded-skills-dialog' });
        mock = await startMockLLM({});
        server = await startServer({
            scope,
            batchKey: 'character',
            scenarioId: '38-import-embedded-skills-dialog',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        disableTagImportPopup({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        scratchDir = (await scope.directory('embedded skills import files')).path;
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('Skip keeps the local same-name skill; new and card-bound preset skills install into character scope', async ({ page }) => {
        const name = 'Briallen the Lighthouse Keeper';
        await awaitMainUI(page, server.baseURL);
        const avatar = await importCard(page, name, 'briallen.png');
        seedOriginalVoiceSkill(avatar);

        await openCardAndInstall(page, name, 'skip');

        await expect.poll(() => existsSync(characterSkillPath(avatar, LEDGER_SKILL)), { timeout: 15_000 }).toBe(true);
        expect(readFileSync(characterSkillPath(avatar, LEDGER_SKILL), 'utf8')).toContain(LEDGER_BODY);
        expect(readFileSync(characterSkillPath(avatar, BOUND_PRESET_SKILL), 'utf8')).toContain(BOUND_PRESET_BODY);
        const voice = readFileSync(characterSkillPath(avatar, VOICE_SKILL), 'utf8');
        expect(voice).toContain(VOICE_ORIGINAL_BODY);
        expect(voice).not.toContain(VOICE_CARD_BODY);
        assertNothingOutsideCharacterScope();
    });

    test('Replace overwrites the local same-name skill with the card body', async ({ page }) => {
        const name = 'Teodor the Ferry Keeper';
        await awaitMainUI(page, server.baseURL);
        const avatar = await importCard(page, name, 'teodor.png');
        seedOriginalVoiceSkill(avatar);

        await openCardAndInstall(page, name, 'replace');

        await expect.poll(() => readFileSync(characterSkillPath(avatar, VOICE_SKILL), 'utf8'), { timeout: 15_000 }).toContain(VOICE_CARD_BODY);
        expect(readFileSync(characterSkillPath(avatar, VOICE_SKILL), 'utf8')).not.toContain(VOICE_ORIGINAL_BODY);
        expect(readFileSync(characterSkillPath(avatar, LEDGER_SKILL), 'utf8')).toContain(LEDGER_BODY);
        expect(readFileSync(characterSkillPath(avatar, BOUND_PRESET_SKILL), 'utf8')).toContain(BOUND_PRESET_BODY);
        assertNothingOutsideCharacterScope();
    });
});

test.describe.serial('#39 — character card export bundles character-scope skills', () => {
    const CHARACTER_NAME = 'Ash the Cartographer';
    const SKILL = 'reef-soundings';
    const SKILL_BODY = 'Read the reef by the colour of the swell before naming a channel safe for the drifters.';
    const SKILL_MD = plainSkillMd(SKILL, 'How Ash reads the night reef from the headland watchpost.', SKILL_BODY);

    const STALE_SKILL = 'drifter-signals';
    const SECOND_SKILL = 'lantern-codes';
    const IMPORTED_NAME = 'Maren the Harbour Pilot';
    const BOUND_CARD_NAME = 'Oswin the Ferryman';
    const BOUND_PRESET_SKILL = 'crossing-pace';
    const THIRD_SKILL = 'fog-bell';

    const THIRD_SKILL_MD = plainSkillMd(THIRD_SKILL, 'When Oswin rings the fog bell on the crossing.', 'Ring twice at the midpoint and once more when the far jetty light shows.');
    const SECOND_SKILL_MD = plainSkillMd(SECOND_SKILL, 'The lantern codes Maren flashes to boats at the harbour mouth.', 'Two long flashes mean the bar is passable; three short mean hold off until the flood.');

    let scope;
    let server;
    let mock;
    let avatar;
    let scratchDir;

    function userRoot() {
        return resolve(server.dataRoot, 'default-user');
    }

    function characterSkillPath(characterFile, name = SKILL) {
        return resolve(userRoot(), 'skills', 'character', characterFile, name, 'SKILL.md');
    }

    function seedGlobalSkill(name, md) {
        const dir = resolve(userRoot(), 'skills', 'global', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, 'SKILL.md'), md);
    }

    function buildCardBoundPresetPng() {
        const data = {
            name: BOUND_CARD_NAME,
            description: `${BOUND_CARD_NAME} rows the night ferry between the Bryn headland and the salt flats.`,
            personality: 'Quiet, steady, counts strokes under his breath.',
            scenario: 'You sit in the bow while Oswin pulls into the fog.',
            first_mes: '*Oswin leans into the oars.* "Sit low. The fog will lift by the midpoint, or it will not."',
            mes_example: '',
            creator_notes: 'e2e fixture — card-bound preset that ships with bundled skills',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['rp', 'fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {
                luker: {
                    chat_completion_preset: {
                        presets: [{
                            name: 'Night Crossing',
                            preset: {
                                temperature: 0.7,
                                extensions: {
                                    luker: {
                                        embedded_skills_source: {
                                            version: 1,
                                            items: [{
                                                bundleFormat: 'inline-files-v1',
                                                name: BOUND_PRESET_SKILL,
                                                files: [{ path: 'SKILL.md', encoding: 'utf8', content: plainSkillMd(BOUND_PRESET_SKILL, 'Pacing for the night crossing.', 'Let each scene last one hundred strokes of the oars.') }],
                                            }],
                                        },
                                    },
                                },
                            },
                        }],
                        defaultPresetName: 'Night Crossing',
                    },
                },
            },
        };
        const filePath = resolve(scratchDir, 'oswin.png');
        writeFileSync(filePath, writePngCard(readSeedPng(), JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', ...data, data })));
        return filePath;
    }

    function buildCardWithStoredSkillsPng() {
        const data = {
            name: IMPORTED_NAME,
            description: `${IMPORTED_NAME} guides fishing boats across the shifting bar at the mouth of Bryn harbour.`,
            personality: 'Blunt, weathered, and patient with anyone who listens to the tide.',
            scenario: 'You wait on the pilot boat while Maren studies the swell over the bar.',
            first_mes: '*Maren squints at the bar.* "Not yet. Watch the third wave, then we go."',
            mes_example: '',
            creator_notes: 'e2e fixture — card that ships with bundled skills',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['rp', 'fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {
                luker: {
                    embedded_skills_source: {
                        version: 1,
                        items: [{
                            bundleFormat: 'inline-files-v1',
                            name: STALE_SKILL,
                            files: [{ path: 'SKILL.md', encoding: 'utf8', content: plainSkillMd(STALE_SKILL, 'Signals the drifters use at night.', 'A red lamp swung low means the drifters are close inshore.') }],
                        }],
                    },
                },
            },
        };
        const filePath = resolve(scratchDir, 'maren.png');
        writeFileSync(filePath, writePngCard(readSeedPng(), JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', ...data, data })));
        return filePath;
    }

    function embeddedSkills(card) {
        return card?.data?.extensions?.luker?.embedded_skills_source;
    }

    function storedCard() {
        return JSON.parse(readPngCard(readFileSync(resolve(userRoot(), 'characters', avatar))));
    }

    async function moveSkillIntoCharacterScope(page, skillName = SKILL, characterFile = avatar) {
        const manager = await openOrchestratorSkillManager(page);
        const row = manager.locator(`.luker_skill_row[data-skill-name="${skillName}"]`);
        await expect(row).toBeVisible({ timeout: 15_000 });
        await row.locator('[data-skill-action="move"]').click();
        const picker = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_scope_picker') });
        await expect(picker).toBeVisible();
        await picker.locator('input[name="luker_skill_scope_kind"][value="character"]').check();
        await picker.locator('[data-skill-scope-character]').selectOption(characterFile);
        await picker.locator('.popup-button-ok').click();
        await expect(picker).toBeHidden();
        await expect(row).toHaveAttribute('data-skill-scope', JSON.stringify({ kind: 'character', characterFile }), { timeout: 15_000 });
        await manager.locator('.popup-button-ok').click();
        await expect(manager).toBeHidden();
        await closeWorkbench(page);
    }

    async function exportCard(page, format, decision, listed = [SKILL], cardSpec = 'v3') {
        await openCharacterEditPanel(page);
        await page.locator('#export_button').click();
        const dialog = page.locator('dialog.popup.character_export_popup[open]');
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await dialog.locator('#character_export_format').selectOption(format);
        if (cardSpec) {
            await dialog.locator('#character_export_spec').selectOption(cardSpec);
        }

        const skillsSection = dialog.locator('.character_export_skills');
        if (decision === 'none') {
            await expect(skillsSection).toHaveCount(0);
        } else {
            await expect(skillsSection).toBeVisible({ timeout: 15_000 });
            await expect(skillsSection.locator('.luker_skill_export_confirm_list li')).toHaveText(listed);
            const displayName = await page.evaluate(() => {
                const context = window.Luker.getContext();
                return context.characters[context.characterId].name;
            });
            await expect(skillsSection.locator('.luker_skill_export_confirm_scope')).toContainText(displayName);
            const checkbox = skillsSection.locator('#character_export_include_skills');
            if (decision === 'include') {
                await checkbox.check();
            } else {
                await checkbox.uncheck();
            }
        }

        const download = page.waitForEvent('download', { timeout: 30_000 });
        await dialog.locator('.popup-button-ok').click();
        await expect(dialog).toBeHidden();
        const file = await download;
        const target = resolve(scratchDir, `${listed.join('_')}-${decision}-${cardSpec}-${format}.${format}`);
        await file.saveAs(target);
        return target;
    }

    function readPngCardKeywords(filePath) {
        return extractPng(readFileSync(filePath))
            .filter(chunk => chunk.name === 'tEXt')
            .map(chunk => {
                const sep = chunk.data.indexOf(0);
                return Buffer.from(chunk.data.buffer, chunk.data.byteOffset, sep).toString('latin1').toLowerCase();
            })
            .filter(k => k === 'chara' || k === 'ccv3');
    }

    function readExportedCard(path, format) {
        const bytes = readFileSync(path);
        return format === 'png' ? JSON.parse(readPngCard(bytes)) : JSON.parse(bytes.toString('utf8'));
    }

    function expectSkillPayload(card) {
        const payload = embeddedSkills(card);
        expect(payload?.version).toBe(1);
        expect(payload.items.map(item => item.name)).toEqual([SKILL]);
        expect(payload.items[0].files.find(f => f.path === 'SKILL.md').content).toBe(SKILL_MD);
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'character/39-export-embedded-skills' });
        mock = await startMockLLM({});
        server = await startServer({
            scope,
            batchKey: 'character',
            scenarioId: '39-export-embedded-skills',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        disableTagImportPopup({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        avatar = writeEmbeddedCharacter({ dataRoot: server.dataRoot });
        seedGlobalSkill(SKILL, SKILL_MD);
        seedGlobalSkill(SECOND_SKILL, SECOND_SKILL_MD);
        seedGlobalSkill(THIRD_SKILL, THIRD_SKILL_MD);
        scratchDir = (await scope.directory('embedded skills export files')).path;
        writeCharacterPng({
            dataRoot: server.dataRoot,
            avatarFile: 'missing-world.png',
            card: {
                name: 'Keeper of the Lost Atlas',
                description: 'Keeps the lost coastal atlas.',
                first_mes: 'The atlas is missing from its shelf.',
                extensions: { world: '失落海图🌊' },
            },
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('a missing CJK world book name remains intact in the real export warning', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await clickCharacterCard(page, 'Keeper of the Lost Atlas');
        await exportCard(page, 'json', 'none', []);
        await expect(page.locator('#toast-container .toast-warning').last()).toContainText('失落海图🌊');
    });

    test('export dialog supports V3 default, V3 (V2 compatible), and allowlisted V2 across PNG and JSON', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await clickCharacterCard(page, 'Keeper of the Lost Atlas');

        const v3Png = await exportCard(page, 'png', 'none', ['spec'], 'v3');
        expect(readPngCardKeywords(v3Png)).toEqual(['ccv3']);
        expect(readExportedCard(v3Png, 'png').spec).toBe('chara_card_v3');

        const compatPng = await exportCard(page, 'png', 'none', ['spec'], 'v3-compat');
        expect(readPngCardKeywords(compatPng).sort()).toEqual(['ccv3', 'chara']);
        expect(readFileSync(v3Png).length).toBeLessThan(readFileSync(compatPng).length);

        const v2Png = await exportCard(page, 'png', 'none', ['spec'], 'v2');
        expect(readPngCardKeywords(v2Png)).toEqual(['chara']);
        expect(readExportedCard(v2Png, 'png').spec).toBe('chara_card_v2');

        await openCharacterEditPanel(page);
        await page.locator('#export_button').click();
        const dialog = page.locator('dialog.popup.character_export_popup[open]');
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await dialog.locator('#character_export_spec').selectOption('v3-compat');
        await dialog.locator('#character_export_format').selectOption('json');
        await expect(dialog.locator('#character_export_spec option[value="v3-compat"]')).toHaveCount(0);
        await expect(dialog.locator('#character_export_spec')).toHaveValue('v3');
        await dialog.locator('#character_export_spec').selectOption('v2');
        const download = page.waitForEvent('download', { timeout: 30_000 });
        await dialog.locator('.popup-button-ok').click();
        await expect(dialog).toBeHidden();
        const v2JsonPath = resolve(scratchDir, 'spec-v2.json');
        await (await download).saveAs(v2JsonPath);
        const v2Json = readExportedCard(v2JsonPath, 'json');
        expect(Object.keys(v2Json)).toEqual(['spec', 'spec_version', 'data']);
        expect(v2Json.spec).toBe('chara_card_v2');
    });

    test('Include bundles the skill into PNG and JSON exports, Skip leaves it out, and the exported card installs it on import', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);
        await moveSkillIntoCharacterScope(page);
        expect(readFileSync(characterSkillPath(avatar), 'utf8')).toBe(SKILL_MD);

        await clickCharacterCard(page, CHARACTER_NAME);

        const includePng = await exportCard(page, 'png', 'include');
        expectSkillPayload(readExportedCard(includePng, 'png'));
        expect(embeddedSkills(storedCard()), 'stored card is not changed by the export').toBeUndefined();

        const includeJson = await exportCard(page, 'json', 'include');
        expectSkillPayload(readExportedCard(includeJson, 'json'));

        const skipPng = await exportCard(page, 'png', 'skip');
        expect(embeddedSkills(readExportedCard(skipPng, 'png'))).toBeUndefined();
        expect(embeddedSkills(storedCard())).toBeUndefined();

        await openCharacterEditPanel(page);
        await deleteSelectedCharacter(page);
        await expect.poll(() => existsSync(characterSkillPath(avatar)), { timeout: 15_000 }).toBe(false);

        const before = new Set(listCharacters({ dataRoot: server.dataRoot }));
        await importCharacterFile(page, { filePath: includePng, expectedName: CHARACTER_NAME });
        const added = listCharacters({ dataRoot: server.dataRoot }).filter(f => !before.has(f));
        expect(added, 'exactly one imported card on disk').toHaveLength(1);
        const importedAvatar = added[0];

        await clickCharacterCard(page, { avatar: importedAvatar });
        const dialog = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_import_dialog') });
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await expect(dialog.locator(`tr[data-skill-import-name="${SKILL}"]`)).toHaveAttribute('data-skill-import-conflict', 'new');
        await dialog.locator('.popup-button-ok').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });

        await expect.poll(() => existsSync(characterSkillPath(importedAvatar)), { timeout: 15_000 }).toBe(true);
        expect(readFileSync(characterSkillPath(importedAvatar), 'utf8')).toBe(SKILL_MD);
    });

    test('a card imported with bundled skills exports them only on Include, freshly packed from the installed skills', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);

        const before = new Set(listCharacters({ dataRoot: server.dataRoot }));
        await importCharacterFile(page, { filePath: buildCardWithStoredSkillsPng(), expectedName: IMPORTED_NAME });
        const added = listCharacters({ dataRoot: server.dataRoot }).filter(f => !before.has(f));
        expect(added).toHaveLength(1);
        const marenAvatar = added[0];
        const marenStored = () => JSON.parse(readPngCard(readFileSync(resolve(userRoot(), 'characters', marenAvatar))));
        const storedPayload = embeddedSkills(marenStored());
        expect(storedPayload.items.map(item => item.name)).toEqual([STALE_SKILL]);

        await clickCharacterCard(page, { avatar: marenAvatar });
        const dialog = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_import_dialog') });
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await dialog.locator('.popup-button-cancel').click();
        await expect(dialog).toBeHidden();
        expect(existsSync(characterSkillPath(marenAvatar, STALE_SKILL))).toBe(false);

        const noConfirmPng = await exportCard(page, 'png', 'none', []);
        expect(embeddedSkills(readExportedCard(noConfirmPng, 'png'))).toBeUndefined();
        const noConfirmJson = await exportCard(page, 'json', 'none', []);
        expect(embeddedSkills(readExportedCard(noConfirmJson, 'json'))).toBeUndefined();

        await moveSkillIntoCharacterScope(page, SECOND_SKILL, marenAvatar);
        expect(readFileSync(characterSkillPath(marenAvatar, SECOND_SKILL), 'utf8')).toBe(SECOND_SKILL_MD);

        const skipJson = await exportCard(page, 'json', 'skip', [SECOND_SKILL]);
        expect(embeddedSkills(readExportedCard(skipJson, 'json'))).toBeUndefined();

        const includePng = await exportCard(page, 'png', 'include', [SECOND_SKILL]);
        const fresh = embeddedSkills(readExportedCard(includePng, 'png'));
        expect(fresh.items.map(item => item.name)).toEqual([SECOND_SKILL]);
        expect(fresh.items[0].files.find(f => f.path === 'SKILL.md').content).toBe(SECOND_SKILL_MD);

        expect(embeddedSkills(marenStored())).toEqual(storedPayload);
    });

    test('skills bundled in a card-bound preset never reach the exported card', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);

        const before = new Set(listCharacters({ dataRoot: server.dataRoot }));
        await importCharacterFile(page, { filePath: buildCardBoundPresetPng(), expectedName: BOUND_CARD_NAME });
        const added = listCharacters({ dataRoot: server.dataRoot }).filter(f => !before.has(f));
        expect(added).toHaveLength(1);
        const oswinAvatar = added[0];
        const oswinStored = () => JSON.parse(readPngCard(readFileSync(resolve(userRoot(), 'characters', oswinAvatar))));
        const storedEmbedPath = 'data.extensions.luker.chat_completion_preset.presets.0.preset.extensions.luker.embedded_skills_source';
        const storedBoundPayload = oswinStored().data.extensions.luker.chat_completion_preset.presets[0].preset.extensions.luker.embedded_skills_source;
        expect(embedPaths(oswinStored())).toEqual([storedEmbedPath]);

        await clickCharacterCard(page, { avatar: oswinAvatar });
        const dialog = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_import_dialog') });
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await expect(dialog.locator(`tr[data-skill-import-name="${BOUND_PRESET_SKILL}"]`)).toBeVisible();
        await dialog.locator('.popup-button-cancel').click();
        await expect(dialog).toBeHidden();

        const noConfirmPng = await exportCard(page, 'png', 'none', [BOUND_CARD_NAME]);
        const noConfirmCard = readExportedCard(noConfirmPng, 'png');
        expect(embedPaths(noConfirmCard)).toEqual([]);
        expect(noConfirmCard.data.extensions.luker.chat_completion_preset.presets.map(p => p.name)).toEqual(['Night Crossing']);

        await moveSkillIntoCharacterScope(page, THIRD_SKILL, oswinAvatar);

        const skipJson = await exportCard(page, 'json', 'skip', [THIRD_SKILL]);
        expect(embedPaths(readExportedCard(skipJson, 'json'))).toEqual([]);

        const includePng = await exportCard(page, 'png', 'include', [THIRD_SKILL]);
        const included = readExportedCard(includePng, 'png');
        expect(embedPaths(included)).toEqual(['data.extensions.luker.embedded_skills_source']);
        expect(embeddedSkills(included).items.map(item => item.name)).toEqual([THIRD_SKILL]);

        expect(embedPaths(oswinStored())).toEqual([storedEmbedPath]);
        expect(oswinStored().data.extensions.luker.chat_completion_preset.presets[0].preset.extensions.luker.embedded_skills_source).toEqual(storedBoundPayload);
    });
});

test.describe.serial('#48 — legacy single-binding embedded skills import and export', () => {
    const NAMELESS_LEGACY_SKILL = 'harbour-soundings';
    const NAMELESS_LEGACY_BODY = 'Call the soundings from the bow before entering the inner shoal.';
    const MOVED_SKILL = 'storm-lantern';
    const MOVED_SKILL_BODY = 'Hang the storm lantern on the windward rail whenever the barometer drops.';
    const NAMED_LEGACY_SKILL = 'beacon-cadence';
    const NAMED_LEGACY_BODY = 'Flash two long intervals and one short whenever fog hides the breakwater.';
    const CURRENT_OWN_SKILL = 'chart-margins';
    const CURRENT_OWN_BODY = 'Mark current drift in pencil along the outer chart margin after every watch.';
    const CURRENT_PRESET_SKILL = 'night-bell';
    const CURRENT_PRESET_BODY = 'Strike the brass bell twice at the turning of the ebb tide.';

    let scope;
    let server;
    let scratchDir;

    function userRoot() {
        return resolve(server.dataRoot, 'default-user');
    }

    function skillsRoot() {
        return resolve(userRoot(), 'skills');
    }

    function characterSkillPath(avatar, name) {
        return resolve(skillsRoot(), 'character', avatar, name, 'SKILL.md');
    }

    function seedGlobalSkill(name, description, body) {
        const dir = resolve(skillsRoot(), 'global', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, 'SKILL.md'), quotedSkillMd(name, description, body));
    }

    function buildCardPng({ name, fileName, lukerExtensions }) {
        const data = {
            name,
            description: `${name} watches the reef channel and records tide signals at the headland post.`,
            personality: 'Steady, observant, methodical with charts and lanterns.',
            scenario: 'Night watch begins at the headland signal tower.',
            first_mes: '*Sets the brass logbook beside the lamp.* "Keep an eye on the outer buoy."',
            mes_example: '',
            creator_notes: 'e2e fixture — legacy single-binding embedded skills',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['rp', 'fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {
                luker: lukerExtensions,
            },
        };
        const filePath = resolve(scratchDir, fileName);
        writeFileSync(filePath, writePngCard(readSeedPng(), JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', ...data, data })));
        return filePath;
    }

    async function importCard(page, { name, fileName, lukerExtensions }) {
        const before = new Set(listCharacters({ dataRoot: server.dataRoot }));
        await importCharacterFile(page, { filePath: buildCardPng({ name, fileName, lukerExtensions }), expectedName: name });
        const added = listCharacters({ dataRoot: server.dataRoot }).filter(file => !before.has(file));
        expect(added, `exactly one imported card on disk for ${name}`).toHaveLength(1);
        return added[0];
    }

    function readStoredCardBytes(avatar) {
        return readFileSync(resolve(userRoot(), 'characters', avatar));
    }

    function readStoredCardJson(avatar) {
        return JSON.parse(readPngCard(readStoredCardBytes(avatar)));
    }

    async function openCardAndRespondToSkillDialog(page, avatar, expectedSkills, decision) {
        await clickCharacterCard(page, { avatar });
        const dialog = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_import_dialog') });
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        for (const skillName of expectedSkills) {
            await expect(dialog.locator(`tr[data-skill-import-name="${skillName}"]`)).toHaveAttribute('data-skill-import-conflict', 'new');
        }
        await dialog.locator(decision === 'install' ? '.popup-button-ok' : '.popup-button-cancel').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });
    }

    async function moveGlobalSkillToCharacter(page, skillName, characterFile) {
        const manager = await openOrchestratorSkillManager(page);
        const row = manager.locator(`.luker_skill_row[data-skill-name="${skillName}"]`);
        await expect(row).toBeVisible({ timeout: 15_000 });
        await row.locator('[data-skill-action="move"]').click();
        const picker = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_scope_picker') });
        await expect(picker).toBeVisible();
        await picker.locator('input[name="luker_skill_scope_kind"][value="character"]').check();
        await picker.locator('[data-skill-scope-character]').selectOption(characterFile);
        await picker.locator('.popup-button-ok').click();
        await expect(picker).toBeHidden();
        await expect(row).toHaveAttribute('data-skill-scope', JSON.stringify({ kind: 'character', characterFile }), { timeout: 15_000 });
        await manager.locator('.popup-button-ok').click();
        await expect(manager).toBeHidden();
        await closeWorkbench(page);
    }

    async function exportCard(page, { tag, format, decision, listed = [] }) {
        await openCharacterEditPanel(page);
        await page.locator('#export_button').click();
        const dialog = page.locator('dialog.popup.character_export_popup[open]');
        await expect(dialog).toBeVisible({ timeout: 15_000 });
        await dialog.locator('#character_export_format').selectOption(format);

        const skillsSection = dialog.locator('.character_export_skills');
        if (decision === 'none') {
            await expect(skillsSection).toHaveCount(0);
        } else {
            await expect(skillsSection).toBeVisible({ timeout: 15_000 });
            await expect(skillsSection.locator('.luker_skill_export_confirm_list li')).toHaveText(listed);
            const checkbox = skillsSection.locator('#character_export_include_skills');
            if (decision === 'include') {
                await checkbox.check();
            } else {
                await checkbox.uncheck();
            }
        }

        const download = page.waitForEvent('download', { timeout: 30_000 });
        await dialog.locator('.popup-button-ok').click();
        await expect(dialog).toBeHidden({ timeout: 15_000 });
        const file = await download;
        const target = resolve(scratchDir, `${tag}-${decision}-${format}.${format}`);
        await file.saveAs(target);
        const bytes = readFileSync(target);
        return format === 'png' ? JSON.parse(readPngCard(bytes)) : JSON.parse(bytes.toString('utf8'));
    }

    const namelessLegacyLuker = () => ({
        chat_completion_preset: {
            preset: {
                temperature: 0.62,
                extensions: {
                    luker: {
                        embedded_skills_source: embedPayload([
                            { name: NAMELESS_LEGACY_SKILL, description: 'Soundings before entering the shoal.', body: NAMELESS_LEGACY_BODY },
                        ]),
                        retained_preset_marker: 'shoal-v1',
                    },
                },
            },
        },
    });

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'character/48-legacy-single-binding-embedded-skills' });
        server = await startServer({
            scope,
            batchKey: 'character',
            scenarioId: '48-legacy-single-binding-embedded-skills',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        disableTagImportPopup({ dataRoot: server.dataRoot });
        seedGlobalSkill(MOVED_SKILL, 'Storm lantern signalling protocol.', MOVED_SKILL_BODY);
        scratchDir = (await scope.directory('legacy-single-binding-skills')).path;
    });

    test.afterAll(async () => {
        await scope?.dispose();
    });

    test('nameless legacy chat_completion_preset.preset declined install exports without confirm or stored skills and keeps PNG byte-identical', async ({ page }) => {
        test.setTimeout(120_000);
        await awaitMainUI(page, server.baseURL);

        const declinedAvatar = await importCard(page, {
            name: 'Caleb of the Outer Shoal',
            fileName: 'caleb-legacy-declined.png',
            lukerExtensions: namelessLegacyLuker(),
        });
        expect(embedPaths(readStoredCardJson(declinedAvatar))).toEqual([
            'data.extensions.luker.chat_completion_preset.preset.extensions.luker.embedded_skills_source',
        ]);

        await openCardAndRespondToSkillDialog(page, declinedAvatar, [NAMELESS_LEGACY_SKILL], 'cancel');
        expect(existsSync(characterSkillPath(declinedAvatar, NAMELESS_LEGACY_SKILL))).toBe(false);

        const declinedBaselineBytes = readStoredCardBytes(declinedAvatar);
        expect(embedPaths(readStoredCardJson(declinedAvatar))).toEqual([
            'data.extensions.luker.chat_completion_preset.preset.extensions.luker.embedded_skills_source',
        ]);

        const noConfirmPng = await exportCard(page, { tag: 'nameless-declined', format: 'png', decision: 'none' });
        const noConfirmJson = await exportCard(page, { tag: 'nameless-declined', format: 'json', decision: 'none' });
        for (const exported of [noConfirmPng, noConfirmJson]) {
            expect(embedPaths(exported)).toEqual([]);
            expect(exported.data.extensions.luker.chat_completion_preset.preset.temperature).toBe(0.62);
            expect(exported.data.extensions.luker.chat_completion_preset.preset.extensions.luker.retained_preset_marker).toBe('shoal-v1');
        }
        expect(readStoredCardBytes(declinedAvatar).equals(declinedBaselineBytes)).toBe(true);
    });

    test('nameless legacy chat_completion_preset.preset installs via real UI, strips on Skip, and packs fresh installed skills on Include without mutating stored assets', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);

        const installedAvatar = await importCard(page, {
            name: 'Nora of the Inner Bar',
            fileName: 'nora-legacy-installed.png',
            lukerExtensions: namelessLegacyLuker(),
        });
        await openCardAndRespondToSkillDialog(page, installedAvatar, [NAMELESS_LEGACY_SKILL], 'install');
        await expect.poll(() => existsSync(characterSkillPath(installedAvatar, NAMELESS_LEGACY_SKILL)), { timeout: 15_000 }).toBe(true);
        const expectedLegacyMd = quotedSkillMd(NAMELESS_LEGACY_SKILL, 'Soundings before entering the shoal.', NAMELESS_LEGACY_BODY);
        expect(readFileSync(characterSkillPath(installedAvatar, NAMELESS_LEGACY_SKILL), 'utf8')).toBe(expectedLegacyMd);
        expect(existsSync(resolve(skillsRoot(), 'global', NAMELESS_LEGACY_SKILL))).toBe(false);
        expect(existsSync(resolve(skillsRoot(), 'preset'))).toBe(false);

        await moveGlobalSkillToCharacter(page, MOVED_SKILL, installedAvatar);
        const expectedMovedMd = quotedSkillMd(MOVED_SKILL, 'Storm lantern signalling protocol.', MOVED_SKILL_BODY);
        expect(readFileSync(characterSkillPath(installedAvatar, MOVED_SKILL), 'utf8')).toBe(expectedMovedMd);

        const installedBaselineBytes = readStoredCardBytes(installedAvatar);
        const legacySkillBaseline = readFileSync(characterSkillPath(installedAvatar, NAMELESS_LEGACY_SKILL));
        const movedSkillBaseline = readFileSync(characterSkillPath(installedAvatar, MOVED_SKILL));
        expect(embedPaths(readStoredCardJson(installedAvatar))).toEqual([
            'data.extensions.luker.chat_completion_preset.preset.extensions.luker.embedded_skills_source',
        ]);

        const listed = [NAMELESS_LEGACY_SKILL, MOVED_SKILL];
        const skipPng = await exportCard(page, { tag: 'nameless-installed', format: 'png', decision: 'skip', listed });
        const skipJson = await exportCard(page, { tag: 'nameless-installed', format: 'json', decision: 'skip', listed });
        for (const exported of [skipPng, skipJson]) {
            expect(embedPaths(exported)).toEqual([]);
            expect(exported.data.extensions.luker.chat_completion_preset.preset.temperature).toBe(0.62);
        }

        const includePng = await exportCard(page, { tag: 'nameless-installed', format: 'png', decision: 'include', listed });
        const includeJson = await exportCard(page, { tag: 'nameless-installed', format: 'json', decision: 'include', listed });
        for (const exported of [includePng, includeJson]) {
            expect(embedPaths(exported)).toEqual(['data.extensions.luker.embedded_skills_source']);
            const items = exported.data.extensions.luker.embedded_skills_source.items;
            expect(items.map(item => item.name)).toEqual([NAMELESS_LEGACY_SKILL, MOVED_SKILL]);
            expect(items.find(item => item.name === NAMELESS_LEGACY_SKILL).files.find(f => f.path === 'SKILL.md').content).toBe(expectedLegacyMd);
            expect(items.find(item => item.name === MOVED_SKILL).files.find(f => f.path === 'SKILL.md').content).toBe(expectedMovedMd);
            expect(exported.data.extensions.luker.chat_completion_preset.preset.extensions.luker.retained_preset_marker).toBe('shoal-v1');
        }

        expect(readStoredCardBytes(installedAvatar).equals(installedBaselineBytes)).toBe(true);
        expect(readFileSync(characterSkillPath(installedAvatar, NAMELESS_LEGACY_SKILL)).equals(legacySkillBaseline)).toBe(true);
        expect(readFileSync(characterSkillPath(installedAvatar, MOVED_SKILL)).equals(movedSkillBaseline)).toBe(true);
    });

    test('named legacy chat_completion_preset { name, preset } installs skills, settles selection migration before baseline, and exports without mutating post-selection assets', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);

        const avatar = await importCard(page, {
            name: 'Rowan of the Breakwater',
            fileName: 'rowan-named-legacy.png',
            lukerExtensions: {
                chat_completion_preset: {
                    name: 'Breakwater Watch',
                    preset: {
                        temperature: 0.65,
                        extensions: {
                            luker: {
                                embedded_skills_source: embedPayload([
                                    { name: NAMED_LEGACY_SKILL, description: 'Fog beacon cadence.', body: NAMED_LEGACY_BODY },
                                ]),
                            },
                        },
                    },
                },
            },
        });
        expect(embedPaths(readStoredCardJson(avatar))).toEqual([
            'data.extensions.luker.chat_completion_preset.preset.extensions.luker.embedded_skills_source',
        ]);

        await openCardAndRespondToSkillDialog(page, avatar, [NAMED_LEGACY_SKILL], 'install');
        await expect.poll(() => existsSync(characterSkillPath(avatar, NAMED_LEGACY_SKILL)), { timeout: 15_000 }).toBe(true);
        const expectedMd = quotedSkillMd(NAMED_LEGACY_SKILL, 'Fog beacon cadence.', NAMED_LEGACY_BODY);
        expect(readFileSync(characterSkillPath(avatar, NAMED_LEGACY_SKILL), 'utf8')).toBe(expectedMd);

        await expect.poll(() => {
            const binding = readStoredCardJson(avatar)?.data?.extensions?.luker?.chat_completion_preset;
            return Array.isArray(binding?.presets) && binding.presets[0]?.name === 'Breakwater Watch';
        }, { timeout: 15_000 }).toBe(true);

        const postSelectionBytes = readStoredCardBytes(avatar);
        const skillBaseline = readFileSync(characterSkillPath(avatar, NAMED_LEGACY_SKILL));

        const skipPng = await exportCard(page, { tag: 'named-legacy', format: 'png', decision: 'skip', listed: [NAMED_LEGACY_SKILL] });
        const skipJson = await exportCard(page, { tag: 'named-legacy', format: 'json', decision: 'skip', listed: [NAMED_LEGACY_SKILL] });
        for (const exported of [skipPng, skipJson]) {
            expect(embedPaths(exported)).toEqual([]);
            expect(exported.data.extensions.luker.chat_completion_preset.presets.map(p => p.name)).toEqual(['Breakwater Watch']);
        }

        const includePng = await exportCard(page, { tag: 'named-legacy', format: 'png', decision: 'include', listed: [NAMED_LEGACY_SKILL] });
        const includeJson = await exportCard(page, { tag: 'named-legacy', format: 'json', decision: 'include', listed: [NAMED_LEGACY_SKILL] });
        for (const exported of [includePng, includeJson]) {
            expect(embedPaths(exported)).toEqual(['data.extensions.luker.embedded_skills_source']);
            const items = exported.data.extensions.luker.embedded_skills_source.items;
            expect(items.map(item => item.name)).toEqual([NAMED_LEGACY_SKILL]);
            expect(items[0].files.find(f => f.path === 'SKILL.md').content).toBe(expectedMd);
        }

        expect(readStoredCardBytes(avatar).equals(postSelectionBytes)).toBe(true);
        expect(readFileSync(characterSkillPath(avatar, NAMED_LEGACY_SKILL)).equals(skillBaseline)).toBe(true);
    });

    test('current multi-preset binding installs both card and bound-preset skills and strips bound-preset embeds on export', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);

        const avatar = await importCard(page, {
            name: 'Tamsin of the Headland',
            fileName: 'tamsin-current-multi.png',
            lukerExtensions: {
                embedded_skills_source: embedPayload([
                    { name: CURRENT_OWN_SKILL, description: 'Chart margin drift annotations.', body: CURRENT_OWN_BODY },
                ]),
                chat_completion_preset: {
                    presets: [{
                        name: 'Headland Watch',
                        preset: {
                            temperature: 0.71,
                            extensions: {
                                luker: {
                                    embedded_skills_source: embedPayload([
                                        { name: CURRENT_PRESET_SKILL, description: 'Brass bell strikes.', body: CURRENT_PRESET_BODY },
                                    ]),
                                },
                            },
                        },
                    }],
                    defaultPresetName: 'Headland Watch',
                },
            },
        });

        await openCardAndRespondToSkillDialog(page, avatar, [CURRENT_OWN_SKILL, CURRENT_PRESET_SKILL], 'install');
        await expect.poll(() => existsSync(characterSkillPath(avatar, CURRENT_OWN_SKILL))
            && existsSync(characterSkillPath(avatar, CURRENT_PRESET_SKILL)), { timeout: 15_000 }).toBe(true);
        const ownMd = quotedSkillMd(CURRENT_OWN_SKILL, 'Chart margin drift annotations.', CURRENT_OWN_BODY);
        const presetMd = quotedSkillMd(CURRENT_PRESET_SKILL, 'Brass bell strikes.', CURRENT_PRESET_BODY);
        expect(readFileSync(characterSkillPath(avatar, CURRENT_OWN_SKILL), 'utf8')).toBe(ownMd);
        expect(readFileSync(characterSkillPath(avatar, CURRENT_PRESET_SKILL), 'utf8')).toBe(presetMd);

        const postSelectionBytes = readStoredCardBytes(avatar);
        const listed = [CURRENT_OWN_SKILL, CURRENT_PRESET_SKILL];

        const skipJson = await exportCard(page, { tag: 'current-multi', format: 'json', decision: 'skip', listed });
        expect(embedPaths(skipJson)).toEqual([]);

        const includePng = await exportCard(page, { tag: 'current-multi', format: 'png', decision: 'include', listed });
        expect(embedPaths(includePng)).toEqual(['data.extensions.luker.embedded_skills_source']);
        const items = includePng.data.extensions.luker.embedded_skills_source.items;
        expect(items.map(item => item.name)).toEqual([CURRENT_OWN_SKILL, CURRENT_PRESET_SKILL]);
        expect(items.find(item => item.name === CURRENT_OWN_SKILL).files.find(f => f.path === 'SKILL.md').content).toBe(ownMd);
        expect(items.find(item => item.name === CURRENT_PRESET_SKILL).files.find(f => f.path === 'SKILL.md').content).toBe(presetMd);

        expect(readStoredCardBytes(avatar).equals(postSelectionBytes)).toBe(true);
    });
});

test.describe.serial('#96 — CardApp Studio character_update_orchestrator saves the card preset switch', () => {
    const NAME = 'Maren of the Tide House';
    const AVATAR = 'maren-tide-house.png';
    const CONFIRM = 'The tide log is now the active loop preset for Maren; the reef watch preset stays in the card library.';

    let scope;
    let server;
    let mock;

    async function readCardOrchestrator(page) {
        return await page.evaluate(async (avatarUrl) => {
            const ctx = window.Luker.getContext();
            const resp = await fetch('/api/characters/get', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({ avatar_url: avatarUrl }),
            });
            const data = await resp.json();
            return data?.data?.extensions?.orchestrator || null;
        }, AVATAR);
    }

    function chatRequests(since = 0) {
        return mock.requests.slice(since).filter(r => String(r.url || '').includes('/chat/completions'));
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'character/96-cardapp-studio-orchestrator-preset' });
        mock = await startMockLLM({});
        server = await startServer({
            scope,
            batchKey: 'character',
            scenarioId: '96-cardapp-studio-orchestrator-preset',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        normalizeIterStudioSettings(server.dataRoot);
        writeCharacterPng({
            dataRoot: server.dataRoot,
            avatarFile: AVATAR,
            card: {
                name: NAME,
                description: 'Keeper of the tide house on the western channel. Reads the water by glass and by bell.',
                personality: 'Exacting, patient, wry about anyone who trusts a chart over the water.',
                scenario: 'You share the tide house with Maren through the long night watch.',
                first_mes: '*Maren turns the tide-glass and marks the bell in the log.* "Slack water in a quarter hour. Sit where you can see the channel."',
                creator_notes: '',
                system_prompt: 'You are Maren. Stay in scene.',
                tags: ['rp', 'fixture'],
                extensions: {
                    orchestrator: {
                        override: { mode: 'loop' },
                        presetLibraries: {
                            spec: {},
                            agenda: {},
                            director: {},
                            loop: {
                                reef_watch: { name: 'Reef watch', system_prompt: 'Narrate the night reef from the tide-house window.', tools: {}, max_rounds: 6, wall_clock_budget_ms: 60000 },
                                tide_log: { name: 'Tide log', system_prompt: 'Keep the tide log in Maren\'s clipped hand, one line per bell.', tools: {}, max_rounds: 6, wall_clock_budget_ms: 60000 },
                            },
                        },
                        activePresetIds: { spec: '', agenda: '', loop: 'reef_watch', director: '' },
                    },
                },
            },
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('file paths containing quotes remain selectable attributes', async ({ page }) => {
        const path = 'notes/harbor"watch.md';
        const content = 'The tide house keeps its lantern records here.';
        mock.scriptCompletion(({ turn }) => turn === 0
            ? { tool: 'cardapp_write_file', arguments: { path, content } }
            : { text: 'The lantern records are in the harbor watch file.' });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, NAME);
        await openCardAppStudio(page);
        await page.locator('.card-app-studio-auto-apply').click();
        await expect(page.locator('[data-studio-toggle="auto-apply"]')).toBeChecked();
        await page.locator('[data-studio-input]').fill('Add a file for the tide house lantern records.');
        await page.locator('[data-studio-action="send"]').click();
        await expect(page.locator('[data-studio-chat]')).toContainText('The lantern records are in the harbor watch file.', { timeout: 30_000 });
        const row = page.locator('[data-studio-file]').filter({ hasText: 'harbor"watch.md' }).first();
        await expect(row).toHaveAttribute('data-studio-file', path, { timeout: 30_000 });
        await row.click();
        await expect(page.locator('[data-studio-tabs]')).toContainText('harbor"watch.md');
        await page.locator('[data-studio-action="close"]').first().click();
        mock.clearScriptedCompletion();
    });

    test('Studio AI tool call switches loop preset to tide_log on disk', async ({ page }) => {
        const reqStart = mock.requests.length;
        mock.scriptCompletion(({ turn }) => (turn === 0
            ? { tool: 'character_update_orchestrator', arguments: { presetId: 'tide_log' } }
            : { text: CONFIRM }));

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, NAME);
        expect((await readCardOrchestrator(page))?.activePresetIds?.loop).toBe('reef_watch');

        await openCardAppStudio(page);
        const input = page.locator('[data-studio-input]');
        await input.waitFor({ state: 'visible', timeout: 20_000 });

        await input.fill('Switch Maren to the tide log preset for her loop orchestration.');
        await page.locator('[data-studio-action="send"]').click();

        await expect(page.locator('[data-studio-chat]')).toContainText(CONFIRM, { timeout: 30_000 });

        const second = chatRequests(reqStart)[1];
        expect(second, 'round 2 request reached the mock').toBeTruthy();
        const toolMessage = [...(second.body.messages || [])].reverse().find(m => m.role === 'tool');
        expect(toolMessage, 'round 2 carries the tool result').toBeTruthy();
        const toolResult = JSON.parse(String(toolMessage.content));
        expect(toolResult).toMatchObject({ ok: true, mode: 'loop', presetId: 'tide_log' });

        await expect.poll(async () => (await readCardOrchestrator(page))?.activePresetIds?.loop, { timeout: 15_000 })
            .toBe('tide_log');

        await page.locator('[data-studio-action="close"]').first().click();
        await server.restart();
        await reloadAndAwait(page, server.baseURL);
        const afterRestart = await readCardOrchestrator(page);
        expect(afterRestart.activePresetIds.loop).toBe('tide_log');
        expect(Object.keys(afterRestart.presetLibraries.loop).sort()).toEqual(['reef_watch', 'tide_log']);
    });
});
