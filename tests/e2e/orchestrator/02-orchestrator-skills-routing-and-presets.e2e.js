// tests/e2e/orchestrator/02-orchestrator-skills-routing-and-presets.e2e.js
//
// Consolidated Orchestrator skills visibility, preset runtime selection,
// connection profile routing, and preset export/import embedded skills tests.

import { test, expect } from '../../harness/playwright.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path, { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, selectCharacterByName, sendMessageAndAwaitReply } from '../_lib/page.js';
import { selectGroupedPresetOption } from '../_lib/ui-grouped-preset-select.js';
import {
    enableOrchestratorMode,
    installMinimalDirectorProfile,
    openOrchestratorSkillManager,
    saveOrchDrafts,
    setOrchestratorDefaultApiProfile,
} from '../_lib/ui-orchestrator.js';
import {
    closeWorkbench,
    openOrchWorkspace,
    selectOrchPreset,
    setOrchEnabled,
    setOrchMode,
} from '../_lib/ui-workbench.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';

function readSettingsJson(dataRoot) {
    return JSON.parse(readFileSync(resolve(dataRoot, 'default-user', 'settings.json'), 'utf8'));
}

function requestSystemPrompts(record) {
    const messages = Array.isArray(record?.body?.messages) ? record.body.messages : [];
    return messages.filter(m => m && m.role === 'system').map(m => String(m.content || ''));
}

async function skillsDirExists(dataRoot, mode, name) {
    const dir = path.join(dataRoot, 'default-user', 'skills', 'orch-preset', mode, name);
    try {
        const stat = await fs.stat(dir);
        return stat.isDirectory();
    } catch (e) {
        if (e && e.code === 'ENOENT') return false;
        throw e;
    }
}

async function createPresetViaSetup(lens, name) {
    const newBtn = lens.locator('.ol-setup-bar button[aria-label="New"], .ol-setup-bar button[title="New"]').first();
    await expect(newBtn).toBeVisible({ timeout: 10_000 });
    await newBtn.click();

    const dialog = lens.locator('.ol-dialog-backdrop:not([hidden]) .ol-dialog').last();
    await expect(dialog).toBeVisible({ timeout: 5000 });
    await dialog.locator('input.ol-input').first().fill(name);
    await dialog.locator('.ol-dialog-foot button.is-primary').first().click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    const select = lens.locator('.ol-setup-bar select.ol-select').first();
    await expect.poll(async () => {
        return await select.evaluate(sel => sel.selectedOptions[0]?.textContent?.trim() || '');
    }, { message: `preset "${name}" must become active after create`, timeout: 10_000 }).toBe(name);
}

async function deleteActivePresetViaSetup(lens) {
    const deleteBtn = lens.locator('.ol-setup-bar button[aria-label="Delete"], .ol-setup-bar button[title="Delete"]').first();
    await expect(deleteBtn).toBeVisible({ timeout: 10_000 });
    await deleteBtn.click();

    const dialog = lens.locator('.ol-dialog-backdrop:not([hidden]) .ol-dialog').last();
    await expect(dialog).toBeVisible({ timeout: 5000 });
    await dialog.locator('.ol-dialog-foot button.is-danger').first().click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
}

function setupExportButton(lens) {
    return lens.locator('.ol-setup-bar button').filter({ hasText: /^(Export|导出|導出)$/i }).first();
}

function bundledSkillsByScope() {
    const out = {};
    for (const kind of ['global', 'workbench']) {
        const root = resolve(import.meta.dirname, '../../../default/skills', kind);
        out[kind] = existsSync(root)
            ? readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)
            : [];
    }
    return out;
}

function isDirectorMainRequest(record) {
    const tools = Array.isArray(record.body?.tools) ? record.body.tools : [];
    return tools.some(t => t?.function?.name === 'finalize');
}

test.describe('Orchestrator skills, preset runtime selection, profile routing, and export/import', () => {
    test('multi-skill visible: main agent prompt and dispatched sub-agent payload both carry `<available_skills>`', async ({ page, resources }) => {
        const SKILL_NAMES = ['reef-rotation', 'lantern-protocol', 'salt-mark-history'];
        const mock = await startMockLLM({});
        try {
            const server = await startServer({ scope: resources, batchKey: 'orchestrator', scenarioId: '78-multi-skill' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await installMinimalDirectorProfile(page, {
                mainSystemPrompt: 'Test director.',
                subAgents: [
                    { id: 'scout', description: 'noop scout', systemPrompt: 'You are scout.' },
                ],
                modeSkills: { visible: [...SKILL_NAMES], deny: [] },
                agentSkills: { visible: ['+'], deny: [] },
            });

            await page.evaluate(async (names) => {
                const ctx = window.Luker.getContext();
                const mod = await import('/scripts/extensions/orchestrator/skill-resolution.js');
                mod.invalidateSkillInventory();
                window.__test78OrigSkillsList = ctx.skills.list;
                ctx.skills.list = async () => names.map(n => ({
                    name: n,
                    description: `Description for ${n}.`,
                    scope: { kind: 'global' },
                }));
            }, SKILL_NAMES);

            const requestStartIdx = mock.requests.length;
            mock.scriptDirectorRun({
                route: ({ role, turn }) => {
                    if (role === 'director-main' && turn === 0) {
                        return { tool: 'dispatch_subagent', arguments: { subagentId: 'scout', task: 'noop' } };
                    }
                    if (role === 'subagent') {
                        return { text: 'noop' };
                    }
                    if (role === 'director-main' && turn === 1) {
                        return { tool: 'await_subagents', arguments: { handles: ['subagent-0'] } };
                    }
                    if (role === 'director-main' && turn === 2) {
                        return { tool: 'write_message', arguments: { text: 'Done.', mode: 'replace' } };
                    }
                    if (role === 'director-main' && turn === 3) {
                        return { tool: 'finalize', arguments: {} };
                    }
                    return null;
                },
            });

            await sendMessageAndAwaitReply(page, '*She nods.* "Begin."', { timeoutMs: 60_000 });

            await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                if (window.__test78OrigSkillsList) {
                    ctx.skills.list = window.__test78OrigSkillsList;
                    window.__test78OrigSkillsList = null;
                }
            });

            const turnRequests = mock.requests.slice(requestStartIdx).filter(r => /chat\/completions/.test(r.url));
            const mainRequests = [];
            const subAgentRequests = [];
            for (const r of turnRequests) {
                const body = r.body || {};
                const msgs = Array.isArray(body.messages) ? body.messages : [];
                const toolDefs = Array.isArray(body.tools) ? body.tools : [];
                const toolNames = toolDefs.map(t => t?.function?.name || '');
                const sysContents = msgs
                    .filter(m => m && m.role === 'system')
                    .map(m => typeof m.content === 'string' ? m.content : '');
                const isSubagent = sysContents.some(c => c.includes('<orchestration_role>'));
                const isMain = !isSubagent && toolNames.some(n => ['write_message', 'finalize', 'dispatch_subagent'].includes(n));
                if (isMain) mainRequests.push(r);
                else if (isSubagent) subAgentRequests.push(r);
            }

            expect(mainRequests.length, 'main-agent requests fired').toBeGreaterThan(0);
            expect(subAgentRequests.length, 'sub-agent requests fired').toBeGreaterThan(0);

            const reqHasCatalog = (req) => {
                const body = JSON.stringify(req.body || {});
                if (!body.includes('<available_skills>')) return false;
                for (const name of SKILL_NAMES) {
                    if (!body.includes(name)) return false;
                }
                return true;
            };
            expect(mainRequests.every(reqHasCatalog), 'every main-agent request carries the 3-skill <available_skills> catalog').toBe(true);
            expect(subAgentRequests.every(reqHasCatalog), 'every sub-agent request carries the 3-skill <available_skills> catalog').toBe(true);
        } finally {
            await mock?.stop();
        }
    });

    test('orchestrator preset dropdown selection drives runtime: card slot -> global -> card -> second global', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const CHARACTER_NAME = 'Pina the Preset Swapper';
        const CHARACTER_AVATAR = 'pina-the-preset-swapper.png';
        const GLOBAL_A_ID = 'global-a';
        const GLOBAL_A_MARKER = '__E2E_GLOBAL_A_LOOP_PROMPT__reef-census-guidance__';
        const GLOBAL_B_ID = 'global-b';
        const GLOBAL_B_MARKER = '__E2E_GLOBAL_B_LOOP_PROMPT__drift-table-guidance__';
        const CARD_A_ID = 'card-a';
        const CARD_A_MARKER = '__E2E_CARD_A_LOOP_PROMPT__private-ledger-guidance__';

        const loopProfileShape = (name, systemPrompt) => ({
            name,
            mode: 'loop',
            apiPresetName: '',
            promptPresetName: '',
            system_prompt: systemPrompt,
            tools: {},
            max_rounds: 3,
            wall_clock_budget_ms: 0,
            capsule_inject: true,
            customTools: [],
            skills: { visible: [], deny: [] },
        });

        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'orchestrator',
                scenarioId: '82-preset-select-is-runtime',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            const sp = resolve(server.dataRoot, 'default-user', 'settings.json');
            const s = JSON.parse(readFileSync(sp, 'utf8'));
            s.extension_settings = s.extension_settings || {};
            s.extension_settings.orchestrator = s.extension_settings.orchestrator || {};
            const ext = s.extension_settings.orchestrator;
            ext.enabled = true;
            ext.executionMode = 'loop';
            ext.presetLibrariesMigrationDone = 1;
            ext.presetLibraries = ext.presetLibraries || { spec: {}, agenda: {}, loop: {}, director: {} };
            ext.presetLibraries.loop = ext.presetLibraries.loop || {};
            ext.presetLibraries.loop[GLOBAL_A_ID] = loopProfileShape('Global A', GLOBAL_A_MARKER);
            ext.presetLibraries.loop[GLOBAL_B_ID] = loopProfileShape('Global B', GLOBAL_B_MARKER);
            ext.activePresetIds = ext.activePresetIds || { spec: '', agenda: '', loop: '', director: '' };
            ext.activePresetIds.loop = GLOBAL_A_ID;
            writeFileSync(sp, JSON.stringify(s, null, 4));

            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: CHARACTER_AVATAR,
                overrides: {
                    name: CHARACTER_NAME,
                    extensions: {
                        orchestrator: {
                            override: { mode: 'loop' },
                            presetLibraries: {
                                loop: { [CARD_A_ID]: loopProfileShape('Card A', CARD_A_MARKER) },
                            },
                            activePresetIds: { loop: CARD_A_ID },
                        },
                    },
                },
            });

            const openOrchDrawerInLoopMode = async () => {
                await setOrchMode(page, 'loop');
                await openOrchWorkspace(page, 'setup');
            };
            const pickPreset = async (scopeKind, id) => {
                await openOrchDrawerInLoopMode();
                await selectOrchPreset(page, id, { scope: scopeKind });
                await closeWorkbench(page);
            };
            const lastMarkerSystemPrompt = () => {
                const markerHits = mock.requests.filter(r =>
                    requestSystemPrompts(r).some(p =>
                        p.includes(GLOBAL_A_MARKER) || p.includes(GLOBAL_B_MARKER) || p.includes(CARD_A_MARKER)));
                if (markerHits.length === 0) return '';
                const prompts = requestSystemPrompts(markerHits[markerHits.length - 1]);
                return prompts.find(p =>
                    p.includes(GLOBAL_A_MARKER) || p.includes(GLOBAL_B_MARKER) || p.includes(CARD_A_MARKER)) || '';
            };
            const waitForMarker = async (marker, timeoutMs = 60_000) => {
                await expect.poll(async () => lastMarkerSystemPrompt().includes(marker), { timeout: timeoutMs }).toBe(true);
            };
            const readCardLoopSlot = async () => page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const card = ctx.characters?.[ctx.characterId];
                return card?.data?.extensions?.orchestrator?.activePresetIds?.loop ?? null;
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, CHARACTER_NAME);
            await openOrchDrawerInLoopMode();

            const select = page.locator('.wbench .olens.ol-lens .ol-setup-bar select.ol-select').first();
            await expect(select).toBeVisible({ timeout: 10_000 });
            const initialSelected = await select.evaluate(el => {
                const opt = el.selectedOptions[0];
                if (!opt) return null;
                const val = String(opt.value || '');
                const sep = val.indexOf(':');
                return {
                    presetId: opt.dataset.presetId || (sep >= 0 ? val.slice(sep + 1) : val),
                    scope: opt.dataset.scope || (sep >= 0 ? val.slice(0, sep) : ''),
                };
            });
            expect(initialSelected).toEqual({ presetId: CARD_A_ID, scope: 'character' });
            await closeWorkbench(page);

            await sendMessageAndAwaitReply(page, 'Start the first sweep.');
            await waitForMarker(CARD_A_MARKER);

            await pickPreset('global', GLOBAL_A_ID);
            await expect.poll(async () => readCardLoopSlot(), { timeout: 10_000 }).toBe('');
            await sendMessageAndAwaitReply(page, 'Second sweep, global A.');
            await waitForMarker(GLOBAL_A_MARKER);

            await pickPreset('character', CARD_A_ID);
            await expect.poll(async () => readCardLoopSlot(), { timeout: 10_000 }).toBe(CARD_A_ID);
            await sendMessageAndAwaitReply(page, 'Third sweep, back to card.');
            await waitForMarker(CARD_A_MARKER);

            await pickPreset('global', GLOBAL_B_ID);
            await sendMessageAndAwaitReply(page, 'Fourth sweep, global B.');
            await waitForMarker(GLOBAL_B_MARKER);
        } finally {
            await mock?.stop();
        }
    });

    test('loop agent bound to a connection profile routes requests through that profile model', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const ROUTE_PROFILE = 'Lighthouse Relay';
        const ROUTE_MODEL = 'lighthouse-relay-model';

        const mock = await startMockLLM({ scriptedReplies: ['*Seraphina shields the lantern with one hand.* "The relay fire on the north cliff is lit."'] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'orchestrator', scenarioId: '109-orch-agent-profile-routing' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name: ROUTE_PROFILE, model: ROUTE_MODEL });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await enableOrchestratorMode(page, 'loop', { closeAfter: false });
            await setOrchestratorDefaultApiProfile(page, ROUTE_PROFILE);
            await expect.poll(() => readSettingsJson(server.dataRoot).extension_settings?.orchestrator?.llmNodeApiPresetName, { timeout: 15_000 })
                .toBe(ROUTE_PROFILE);

            mock.scriptDirectorRun({
                route: ({ role }) => (role === 'director-main'
                    ? { tool: 'finalize', arguments: { capsule_text: 'The north relay fire is lit.' } }
                    : null),
            });

            const { text } = await sendMessageAndAwaitReply(page, '*I point at the far cliff.* "Is that a fire, or the moon on wet rock?"');
            expect(text).toContain('The relay fire on the north cliff is lit.');

            const routed = mock.requests.filter((r) => r.url.includes('/chat/completions')
                && (r.body?.tools || []).some((t) => t?.function?.name === 'finalize'));
            expect(routed.length, 'the loop agent request must reach the mock').toBeGreaterThan(0);
            expect(
                routed.every((r) => r.body?.model === ROUTE_MODEL),
                `every loop agent request must carry the bound profile's model; saw ${JSON.stringify(routed.map((r) => r.body?.model))}`,
            ).toBe(true);
        } finally {
            await mock?.stop();
        }
    });

    test('director agent bound to a connection profile routes requests through that profile model', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const ROUTE_PROFILE = 'Lighthouse Relay';
        const ROUTE_MODEL = 'lighthouse-relay-model';
        const REPLY = '*Seraphina shields the lantern with one hand.* "The relay fire on the north cliff is lit."';

        const mock = await startMockLLM({});
        try {
            const server = await startServer({ scope: resources, batchKey: 'orchestrator', scenarioId: '110-orch-director-profile-routing' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name: ROUTE_PROFILE, model: ROUTE_MODEL });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await enableOrchestratorMode(page, 'director', { closeAfter: false });
            await setOrchestratorDefaultApiProfile(page, ROUTE_PROFILE);
            await expect.poll(() => readSettingsJson(server.dataRoot).extension_settings?.orchestrator?.llmNodeApiPresetName, { timeout: 15_000 })
                .toBe(ROUTE_PROFILE);

            mock.scriptDirectorRun({
                route: ({ role, turn }) => {
                    if (role !== 'director-main') return null;
                    if (turn === 0) return { tool: 'write_message', arguments: { text: REPLY, mode: 'replace' } };
                    if (turn === 1) return { tool: 'finalize', arguments: {} };
                    return null;
                },
            });

            const { text } = await sendMessageAndAwaitReply(page, '*I point at the far cliff.* "Is that a fire, or the moon on wet rock?"');
            expect(text).toContain('The relay fire on the north cliff is lit.');

            const routed = mock.requests.filter((r) => r.url.includes('/chat/completions')
                && (r.body?.tools || []).some((t) => t?.function?.name === 'write_message'));
            expect(routed.length, 'the director main agent requests must reach the mock').toBeGreaterThan(1);
            expect(
                routed.every((r) => r.body?.model === ROUTE_MODEL),
                `every director main agent request must carry the bound profile's model; saw ${JSON.stringify(routed.map((r) => r.body?.model))}`,
            ).toBe(true);
        } finally {
            await mock?.stop();
        }
    });

    test('orchestrator preset export attaches embedded skills and import re-installs them', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const server = await startServer({
            scope: resources,
            batchKey: 'regression',
            scenarioId: '123-orch-preset-export-import',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        const tmpExportDir = (await resources.directory('orchestrator preset exports')).path;
        const skillDir = path.join(server.dataRoot, 'external-harbor-watch');
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: harbor-watch\ndescription: Keep the harbor watch.\n---\n\nRecord the tide at the harbor bell.\n');
        const globalRoot = path.join(server.dataRoot, 'default-user', 'skills', 'global');
        await fs.mkdir(globalRoot, { recursive: true });
        await fs.writeFile(path.join(globalRoot, '.external-fixture'), 'External skill will arrive after the empty export.');

        await awaitMainUI(page, server.baseURL);
        await setOrchMode(page, 'loop');
        await setOrchEnabled(page, true);
        const lens = await openOrchWorkspace(page, 'setup');

        await createPresetViaSetup(lens, 'RP123-A');

        const exportBtn = setupExportButton(lens);
        await expect(exportBtn).toBeVisible({ timeout: 10_000 });
        const emptyDownload = page.waitForEvent('download');
        await exportBtn.click();
        const emptyPath = path.join(tmpExportDir, 'empty.json');
        await (await emptyDownload).saveAs(emptyPath);
        await expect(page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_export_confirm') })).toHaveCount(0);
        expect(JSON.parse(await fs.readFile(emptyPath, 'utf8')).extensions?.luker?.embedded_skills_source).toBeUndefined();

        await fs.mkdir(globalRoot, { recursive: true });
        await fs.rename(path.join(server.dataRoot, 'external-harbor-watch'), path.join(globalRoot, 'harbor-watch'));

        const manageSkillsBtn = lens.locator('.ol-setup-bar button').filter({ hasText: /Manage skills|管理技能/i }).first();
        await expect(manageSkillsBtn).toBeVisible({ timeout: 10_000 });
        await manageSkillsBtn.click();
        const manager = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_manager') });
        await expect(manager).toBeVisible({ timeout: 10_000 });
        await manager.locator('[data-skill-name="harbor-watch"] [data-skill-action="move"]').click();
        const picker = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_scope_picker') });
        await picker.locator('input[name="luker_skill_scope_kind"][value="orch-preset"]').check();
        await picker.locator('[data-skill-scope-orch-preset]').selectOption('orch-preset/loop/RP123-A');
        await picker.locator('.popup-button-ok').click();
        await expect(picker).toBeHidden();
        await manager.locator('.popup-button-ok').click();
        await expect(manager).toBeHidden();
        expect(await skillsDirExists(server.dataRoot, 'loop', 'RP123-A')).toBe(true);

        const skippedDownload = page.waitForEvent('download');
        await exportBtn.click();
        const skippedConfirm = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_export_confirm') });
        await expect(skippedConfirm.locator('.luker_skill_export_confirm_list li')).toHaveText(['harbor-watch']);
        await skippedConfirm.locator('.popup-button-cancel').click();
        const skippedPath = path.join(tmpExportDir, 'skipped.json');
        await (await skippedDownload).saveAs(skippedPath);
        expect(JSON.parse(await fs.readFile(skippedPath, 'utf8')).extensions?.luker?.embedded_skills_source).toBeUndefined();

        const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
        await exportBtn.click();
        const popup = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_export_confirm') }).last();
        await expect(popup.locator('.luker_skill_export_confirm_scope')).toContainText('RP123-A');
        await popup.locator('.popup-button-ok').click();

        const download = await downloadPromise;
        const exportPath = path.join(tmpExportDir, 'RP123-A.json');
        await download.saveAs(exportPath);

        const raw = await fs.readFile(exportPath, 'utf-8');
        const parsed = JSON.parse(raw);
        expect(
            parsed.extensions?.luker?.embedded_skills_source,
            'export must attach embedded_skills_source when the source scope has skills',
        ).toBeDefined();
        expect(parsed.extensions.luker.embedded_skills_source.items.map(item => item.name)).toEqual(['harbor-watch']);
        expect(parsed.extensions.luker.embedded_skills_source.items[0].files.find(file => file.path === 'SKILL.md').content)
            .toBe(await fs.readFile(path.join(server.dataRoot, 'default-user', 'skills', 'orch-preset', 'loop', 'RP123-A', 'harbor-watch', 'SKILL.md'), 'utf8'));

        await deleteActivePresetViaSetup(lens);
        await expect.poll(
            async () => skillsDirExists(server.dataRoot, 'loop', 'RP123-A'),
            { message: 'cascade delete must remove scope dir before import', timeout: 15_000 },
        ).toBe(false);

        const fileChooserPromise = page.waitForEvent('filechooser', { timeout: 15_000 });
        const importBtn = lens.locator('.ol-setup-bar button').filter({ hasText: /^(Import|导入|導入)$/i }).first();
        await expect(importBtn).toBeVisible({ timeout: 10_000 });
        await importBtn.click();
        const fileChooser = await fileChooserPromise;
        await fileChooser.setFiles(exportPath);

        const nameDialog = lens.locator('.ol-dialog-backdrop:not([hidden]) .ol-dialog').last();
        await expect(nameDialog).toBeVisible({ timeout: 10_000 });
        await nameDialog.locator('input.ol-input').first().fill('RP123-A');
        await nameDialog.locator('.ol-dialog-foot button.is-primary').first().click();
        await nameDialog.waitFor({ state: 'hidden', timeout: 5000 });

        const embedPopup = page.locator('dialog.popup[open]', {
            has: page.locator('.luker_skill_import_dialog'),
        }).last();
        await expect(embedPopup).toBeVisible({ timeout: 20_000 });
        await embedPopup.locator('.popup-button-ok').first().click();

        await expect.poll(
            async () => skillsDirExists(server.dataRoot, 'loop', 'RP123-A'),
            {
                message: 'skill scope directory must be recreated when an exported preset with embedded skills is imported',
                timeout: 20_000,
            },
        ).toBe(true);

        const importedSource = JSON.parse(await fs.readFile(exportPath, 'utf8'));
        const settingsPath = path.join(server.dataRoot, 'default-user', 'settings.json');
        const readStored = async () => {
            const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8')).extension_settings.orchestrator;
            return settings.presetLibraries.loop[settings.activePresetIds.loop];
        };
        const storedBefore = await readStored();
        expect(storedBefore.extensions).toBeUndefined();
        const freshBody = '---\nname: harbor-watch\ndescription: Keep the current harbor watch.\n---\n\nRecord the new tide at the harbor bell.\n';
        await fs.writeFile(path.join(server.dataRoot, 'default-user', 'skills', 'orch-preset', 'loop', 'RP123-A', 'harbor-watch', 'SKILL.md'), freshBody);
        for (const decision of ['skip', 'include']) {
            const nextDownload = page.waitForEvent('download');
            await setupExportButton(lens).click();
            const confirm = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_export_confirm') });
            await expect(confirm.locator('.luker_skill_export_confirm_list li')).toHaveText(['harbor-watch']);
            await confirm.locator(decision === 'include' ? '.popup-button-ok' : '.popup-button-cancel').click();
            const target = path.join(tmpExportDir, `imported-${decision}.json`);
            await (await nextDownload).saveAs(target);
            const out = JSON.parse(await fs.readFile(target, 'utf8'));
            const embed = out.extensions?.luker?.embedded_skills_source;
            expect(embed).toEqual(decision === 'skip' ? undefined : {
                version: 1, items: [{ bundleFormat: 'inline-files-v1', name: 'harbor-watch', files: [{ path: 'SKILL.md', encoding: 'utf8', content: freshBody }] }],
            });
            expect(await readStored()).toEqual(storedBefore);
            expect(JSON.parse(await fs.readFile(exportPath, 'utf8'))).toEqual(importedSource);
        }
    });

    test('skill manager: Installed lists seeded skill, Browse bundled installs a shipped skill, Move to... moves scopes on disk', async ({ page, resources }) => {
        const SKILL = 'lantern-log';
        const SKILL_MD = [
            '---',
            `name: ${SKILL}`,
            'description: Keep the lantern log for the headland watch.',
            '---',
            '',
            'Note the hour each time the lantern is trimmed, and mark fog with a cross.',
            '',
        ].join('\n');

        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'orchestrator',
                scenarioId: '91-skill-manager-move-scope',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            const avatar = writeEmbeddedCharacter({ dataRoot: server.dataRoot });
            const skillsRoot = resolve(server.dataRoot, 'default-user', 'skills');
            mkdirSync(resolve(skillsRoot, 'global', SKILL), { recursive: true });
            writeFileSync(resolve(skillsRoot, 'global', SKILL, 'SKILL.md'), SKILL_MD);

            const moveSkillTo = async (popup, pick) => {
                await popup.locator(`.luker_skill_row[data-skill-name="${SKILL}"] [data-skill-action="move"]`).click();
                const picker = page.locator('dialog.popup[open]', { has: page.locator('.luker_skill_scope_picker') });
                await expect(picker).toBeVisible();
                await pick(picker);
                await picker.locator('.popup-button-ok').click();
                await expect(picker).toBeHidden();
            };

            await awaitMainUI(page, server.baseURL);
            const popup = await openOrchestratorSkillManager(page);
            const row = popup.locator(`.luker_skill_row[data-skill-name="${SKILL}"]`);
            await expect(row).toBeVisible({ timeout: 15_000 });
            await expect(row).toHaveAttribute('data-skill-scope', JSON.stringify({ kind: 'global' }));

            await popup.locator('[data-skill-tab="bundled"]').click();
            const bundledRows = popup.locator('[data-bundled-row]');
            await expect(bundledRows.first()).toBeVisible({ timeout: 15_000 });
            const shipped = bundledSkillsByScope();
            expect(shipped.global.length).toBeGreaterThan(0);
            expect(shipped.workbench.length).toBeGreaterThan(0);
            await expect(bundledRows).toHaveCount(shipped.global.length + shipped.workbench.length);
            for (const name of shipped.global) {
                await expect(popup.locator(`[data-bundled-row][data-bundled-scope="global"][data-bundled-name="${name}"]`))
                    .toHaveAttribute('data-bundled-state', 'not_installed');
            }
            for (const name of shipped.workbench) {
                await expect(popup.locator(`[data-bundled-row][data-bundled-scope="workbench"][data-bundled-name="${name}"]`))
                    .toHaveAttribute('data-bundled-state', 'installed_match');
            }
            const [bundledPick] = shipped.global;
            await popup.locator(`[data-bundled-action="install"][data-bundled-scope="global"][data-bundled-name="${bundledPick}"]`).click();
            await expect(popup.locator(`[data-bundled-row][data-bundled-scope="global"][data-bundled-name="${bundledPick}"]`))
                .toHaveAttribute('data-bundled-state', 'installed_match', { timeout: 15_000 });
            expect(readFileSync(resolve(skillsRoot, 'global', bundledPick, 'SKILL.md'), 'utf8'))
                .toBe(readFileSync(resolve(import.meta.dirname, '../../../default/skills/global', bundledPick, 'SKILL.md'), 'utf8'));

            await popup.locator('[data-skill-tab="installed"]').click();
            await expect(row).toBeVisible();
            await expect(popup.locator(`.luker_skill_row[data-skill-name="${bundledPick}"]`)).toBeVisible();

            await moveSkillTo(popup, async (picker) => {
                await picker.locator('input[name="luker_skill_scope_kind"][value="preset"]').check();
                await selectGroupedPresetOption(page, picker.locator('[data-skill-scope-preset]'), 'Default');
            });
            await expect(row).toHaveAttribute('data-skill-scope', JSON.stringify({ kind: 'preset', name: 'Default' }), { timeout: 15_000 });
            expect(existsSync(resolve(skillsRoot, 'global', SKILL))).toBe(false);
            expect(readFileSync(resolve(skillsRoot, 'preset', 'Default', SKILL, 'SKILL.md'), 'utf8')).toBe(SKILL_MD);

            await moveSkillTo(popup, async (picker) => {
                await picker.locator('input[name="luker_skill_scope_kind"][value="character"]').check();
                await picker.locator('[data-skill-scope-character]').selectOption(avatar);
            });
            await expect(row).toHaveAttribute('data-skill-scope', JSON.stringify({ kind: 'character', characterFile: avatar }), { timeout: 15_000 });
            expect(existsSync(resolve(skillsRoot, 'preset', 'Default', SKILL))).toBe(false);
            expect(readFileSync(resolve(skillsRoot, 'character', avatar, SKILL, 'SKILL.md'), 'utf8')).toBe(SKILL_MD);
        } finally {
            await mock?.stop();
        }
    });

    test('chip-attached skill is listed to the director main agent and skill_read returns its body', async ({ page, resources }) => {
        const SKILL = 'lantern-log';
        const SKILL_BODY = 'Trim the wick at slack water and enter the hour in the log before the bell rings twice.';
        const SKILL_MD = [
            '---',
            `name: ${SKILL}`,
            'description: Keep the lantern log for the headland watch.',
            '---',
            '',
            SKILL_BODY,
            '',
        ].join('\n');
        const FINAL_TEXT = '*Seraphina trims the wick, then writes the hour into the lantern log in a small, careful hand.* "Two bells. The light holds."';

        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'orchestrator',
                scenarioId: '92-director-skill-chip-skill-read',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            const skillDir = resolve(server.dataRoot, 'default-user', 'skills', 'global', SKILL);
            mkdirSync(skillDir, { recursive: true });
            writeFileSync(resolve(skillDir, 'SKILL.md'), SKILL_MD);

            const readActiveDirectorEntry = () => {
                const orch = readSettingsJson(server.dataRoot)?.extension_settings?.orchestrator;
                const activeId = orch?.activePresetIds?.director || '';
                return activeId ? (orch?.presetLibraries?.director?.[activeId] || null) : null;
            };

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await installMinimalDirectorProfile(page, {
                modeSkills: { visible: [], deny: [] },
                agentSkills: { visible: ['+'], deny: [] },
            });

            const lens = await openOrchWorkspace(page, 'setup');
            const skillsSection = lens.locator('section.ol-setup-section').filter({
                has: page.locator('.lw-sec-title', { hasText: /^(Skills|技能)$/i }),
            }).first();
            const modeChips = skillsSection.locator('.ol-setup-chips').first();
            const addSelect = modeChips.locator('[data-skill-chip-add-select]');
            await expect(addSelect).toBeVisible({ timeout: 15_000 });
            await addSelect.selectOption(SKILL);
            await expect(modeChips.locator(`.luker_skill_chip[data-skill-chip-name="${SKILL}"]`)).toBeVisible();

            await saveOrchDrafts(page, { closeAfter: true });
            await expect.poll(() => readActiveDirectorEntry()?.skills?.visible || [], { timeout: 15_000 }).toEqual([SKILL]);

            const requestStart = mock.requests.length;
            mock.scriptDirectorRun({
                route: ({ role, turn }) => {
                    if (role !== 'director-main') return null;
                    if (turn === 0) return { tool: 'skill_read', arguments: { name: SKILL } };
                    if (turn === 1) return { tool: 'write_message', arguments: { text: FINAL_TEXT, mode: 'replace' } };
                    if (turn === 2) return { tool: 'finalize', arguments: {} };
                    return null;
                },
            });

            await sendMessageAndAwaitReply(page, '*She glances at the guttering lantern.* "Is it time to log the hour?"', { timeoutMs: 60_000 });
            await expect(page.locator('#chat .mes').last().locator('.mes_text')).toContainText('The light holds.', { timeout: 30_000 });

            const mainRequests = mock.requests.slice(requestStart)
                .filter(r => /chat\/completions/.test(String(r.url || '')) && isDirectorMainRequest(r));
            expect(mainRequests.length).toBeGreaterThanOrEqual(2);

            const first = mainRequests[0].body;
            const firstMessages = first.messages.map(m => String(typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
            const catalogStart = firstMessages.indexOf('<available_skills>');
            expect(catalogStart, `main agent request carries <available_skills>; roles: ${first.messages.map(m => m.role).join(',')}`).toBeGreaterThanOrEqual(0);
            const catalog = firstMessages.slice(catalogStart, firstMessages.indexOf('</available_skills>', catalogStart));
            expect(catalog).toContain(SKILL);
            expect(first.tools.map(t => t.function.name)).toContain('skill_read');

            const toolResults = mainRequests[1].body.messages.filter(m => m.role === 'tool').map(m => String(m.content));
            expect(
                toolResults.some(c => c.includes(SKILL_BODY)),
                `expected skill_read tool result to include SKILL_BODY; got toolResults=${JSON.stringify(toolResults)}`,
            ).toBe(true);
        } finally {
            await mock?.stop();
        }
    });
});
