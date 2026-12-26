// tests/e2e/orchestrator/03-orchestra-lens-drafts-and-persistence.e2e.js
//
// Consolidated Orchestra Lens editor drafts, topbar layout, and host-event
// resilience E2E tests:
//   - Flow agent selection toggle, topbar non-overlap, enable-state refresh
//     preserving active field edits, and compact bottom-sheet fold/reopen
//   - Structural edits (spec preset/node/stage, agenda add agent, director
//     tools override reset) keeping unsaved drafts
//   - Connection profile switch & character card edits keeping unsaved drafts,
//     plus Save To Global reloading a character draft's base

import { test, expect } from '../../harness/playwright.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    selectCharacterByName,
    selectLukerOption,
} from '../_lib/page.js';
import {
    clickOrchSetupBarButton,
    editOrchAgentField,
    enableOrchestratorMode,
    readOrchAgentField,
    saveOrchDrafts,
} from '../_lib/ui-orchestrator.js';
import { closeWorkbench, openOrchWorkspace, setOrchEnabled } from '../_lib/ui-workbench.js';
import { openCharacterEditPanel } from '../character/_helpers.js';
import { read as readPngCard } from '../../../src/character-card-parser.js';

const SPEC_PROMPT = 'You keep the harbour lookout log, one line per bell.';
const SPEC_NEW_PRESET = 'harbour_clerk';
const AGENDA_ENABLE_PROMPT = 'Check the lighthouse shutter latches before the squall hits.';
const AGENDA_PROMPT = 'Plan the night watch rota before the tide turns.';
const AGENDA_NEW_AGENT = 'tide_reader';
const DIRECTOR_PROMPT = 'Direct the lighthouse crew through the storm, one order at a time.';

const CHARACTER_NAME = 'Seraphina';
const PROFILE_A = 'glade-watch-a';
const PROFILE_B = 'glade-watch-b';
const HOST_SPEC_PROMPT = 'Keep the glade ward ledger, one line for every lantern lit at dusk.';
const DESCRIPTION_ADDITION = ' She lights the glade ward lanterns at every dusk.';
const CARD_PROMPT = 'Trim each glade ward lantern wick before the moon clears the canopy.';
const CARD_DESCRIPTION_ADDITION = ' She trims the lantern wicks by moonlight.';

function readSettings(dataRoot) {
    return JSON.parse(readFileSync(resolve(dataRoot, 'default-user', 'settings.json'), 'utf8'));
}

function readActiveEntry(dataRoot, mode) {
    const orch = readSettings(dataRoot)?.extension_settings?.orchestrator;
    const activeId = orch?.activePresetIds?.[mode] || '';
    return activeId ? (orch?.presetLibraries?.[mode]?.[activeId] || null) : null;
}

function readCardSpecEntry(dataRoot, avatar) {
    const png = readFileSync(resolve(dataRoot, 'default-user', 'characters', avatar));
    const orch = JSON.parse(readPngCard(png))?.data?.extensions?.orchestrator;
    const activeId = orch?.activePresetIds?.spec || '';
    return activeId ? (orch?.presetLibraries?.spec?.[activeId] || null) : null;
}

async function promptDialogOk(lens, text) {
    const dialog = lens.locator('.ol-dialog-backdrop:not([hidden]) .ol-dialog').last();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.locator('input.ol-input').first().fill(text);
    await dialog.locator('.ol-dialog-foot button.is-primary').first().click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
}

async function installHostEventRecorder(page) {
    await page.evaluate(() => {
        const ctx = window.Luker.getContext();
        window.__e2eHostEvents = [];
        for (const type of [ctx.eventTypes.CONNECTION_PROFILE_LOADED, ctx.eventTypes.CHARACTER_EDITED]) {
            ctx.eventSource.makeLast(type, () => { window.__e2eHostEvents.push(type); });
        }
    });
}

async function hostEventCount(page, key) {
    return page.evaluate((k) => {
        const type = window.Luker.getContext().eventTypes[k];
        return (window.__e2eHostEvents || []).filter(t => t === type).length;
    }, key);
}

async function openApiPanel(page) {
    const drawer = page.locator('#rm_api_block');
    if (await drawer.evaluate(el => el.classList.contains('openDrawer'))) return;
    await closeAnyOpenTopSettingsDrawer(page);
    await page.locator('#API-status-top').click();
    await expect(drawer).toHaveClass(/openDrawer/, { timeout: 10_000 });
}

async function selectConnectionProfileThroughDropdown(page, profileName) {
    await openApiPanel(page);
    await selectLukerOption(page, page.locator('#connection_profiles'), { label: profileName });
}

async function editCardDescription(page, addition) {
    await closeAnyOpenTopSettingsDrawer(page);
    await openCharacterEditPanel(page);
    const description = page.locator('#description_textarea');
    await description.waitFor({ state: 'visible', timeout: 10_000 });
    await description.fill(`${await description.inputValue()}${addition}`);
    await description.blur();
}

async function openSpecPresetArea(page, presetId = '') {
    const lens = await openOrchWorkspace(page, 'setup');
    const details = presetId
        ? lens.locator(`details.ol-setup-node[data-detail-key="spec-preset:${presetId}"]`).first()
        : lens.locator('details.ol-setup-node[data-detail-key^="spec-preset:"]').first();
    await expect(details).toBeVisible({ timeout: 15_000 });
    const resolvedId = presetId || String(await details.getAttribute('data-detail-key')).replace(/^spec-preset:/, '');
    if (!(await details.evaluate(el => el.open))) {
        await details.locator('summary').first().click();
    }
    return {
        presetId: resolvedId,
        area: details.locator('textarea.ol-textarea').first(),
    };
}

async function assertTopbarNonOverlapping(lens) {
    const geom = await lens.evaluate((el) => {
        const left = el.querySelector('.ol-topbar-left').getBoundingClientRect();
        const mid = el.querySelector('.ol-viewswitch').getBoundingClientRect();
        const right = el.querySelector('.ol-topbar-right').getBoundingClientRect();
        const seg = el.querySelector('.ol-viewswitch .lw-seg').getBoundingClientRect();
        const enableBtn = el.querySelector('.ol-enable button[role="switch"]').getBoundingClientRect();
        return {
            leftClear: left.right <= mid.left + 1,
            rightClear: mid.right <= right.left + 1,
            segContained: seg.left >= mid.left - 1 && seg.right <= mid.right + 1,
            enableClear: seg.right <= enableBtn.left + 1,
        };
    });
    expect(geom).toEqual({
        leftClear: true,
        rightClear: true,
        segContained: true,
        enableClear: true,
    });
}

test.describe('Orchestra Lens — structural edits, drafts, and host-event persistence', () => {
    test.setTimeout(150_000);

    test('flow agent selection follows the current state across repeated clicks', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'orchestrator',
            scenarioId: '03-flow-selection',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        await page.setViewportSize({ width: 1600, height: 1000 });
        await awaitMainUI(page, server.baseURL);
        await enableOrchestratorMode(page, 'agenda', { closeAfter: false });
        const lens = await openOrchWorkspace(page, 'flow');
        await page.locator('.wbench .wb-ctl-max').click();
        await expect(lens).not.toHaveClass(/\bis-compact\b/);
        const card = lens.locator('button.ol-card[data-agent="agenda_planner"]');
        await expect(card).toHaveAttribute('aria-pressed', 'false');
        for (const selected of [true, false, true, false]) {
            await card.click();
            await expect(card).toHaveAttribute('aria-pressed', String(selected));
        }
    });

    test('an active field edit survives an orchestration enable-state refresh and topbar controls do not overlap', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'orchestrator',
            scenarioId: '03-enable-state-refresh',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        await page.setViewportSize({ width: 1600, height: 1000 });
        await awaitMainUI(page, server.baseURL);
        await enableOrchestratorMode(page, 'agenda', { closeAfter: false });
        // Reload after enabling so Workbench enters ws:orch via the normal enabled rail tab
        // (matching the steady-state path when orchestration is already enabled).
        await page.reload({ waitUntil: 'domcontentloaded' });
        await awaitMainUI(page, server.baseURL);

        const lens = await openOrchWorkspace(page, 'flow');
        await page.locator('.wbench .wb-ctl-max').click();
        await expect(lens).not.toHaveClass(/\bis-compact\b/);
        await assertTopbarNonOverlapping(lens);

        await lens.locator('button.ol-card[data-agent="agenda_planner"]').click();
        const field = lens.locator('aside.ol-inspector section.ol-field').filter({
            has: page.locator('.ol-section-title', { hasText: /Role prompt|角色提示/i }),
        });
        await field.getByRole('button', { name: /^(Edit field|编辑字段|編輯欄位)$/ }).click();
        const textarea = field.locator('textarea.ol-field-input');
        await textarea.fill(AGENDA_ENABLE_PROMPT);
        await setOrchEnabled(page, false);
        await expect(textarea).toHaveValue(AGENDA_ENABLE_PROMPT);
        await setOrchEnabled(page, true);
        await expect(textarea).toHaveValue(AGENDA_ENABLE_PROMPT);
        await field.getByRole('button', { name: /^(Done|完成)$/ }).click();
        await expect.poll(() => readOrchAgentField(page, 'agenda_planner')).toBe(AGENDA_ENABLE_PROMPT);
        await saveOrchDrafts(page);
        await expect.poll(() => readActiveEntry(server.dataRoot, 'agenda')?.planner?.systemPrompt || '', { timeout: 15_000 }).toBe(AGENDA_ENABLE_PROMPT);

        // Verify topbar stays non-overlapping across narrower desktop widths too.
        await page.setViewportSize({ width: 1280, height: 800 });
        await expect(lens).toHaveAttribute('data-width-tier', 'narrow');
        await assertTopbarNonOverlapping(lens);
    });

    test('a selected agent reopens after folding the compact workbench', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'orchestrator',
            scenarioId: '03-compact-reopen',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        await awaitMainUI(page, server.baseURL);
        await enableOrchestratorMode(page, 'agenda', { closeAfter: false });
        const lens = await openOrchWorkspace(page, 'flow');
        await expect(lens).toHaveClass(/\bis-compact\b/);
        const card = lens.locator('button.ol-card[data-agent="agenda_planner"]');
        const inspector = lens.locator('aside.ol-inspector');
        await card.click();
        await expect(inspector).toBeVisible();
        await closeWorkbench(page);
        await openOrchWorkspace(page, 'flow');
        await expect(card).toHaveAttribute('aria-pressed', 'true');
        await expect(inspector).toBeHidden();
        await card.click();
        await expect(inspector).toBeVisible();
        await expect(card).toHaveAttribute('aria-pressed', 'true');
    });

    test('spec: add preset, node and stage keep an unsaved preset prompt edit', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'orchestrator',
            scenarioId: '03-spec-structural-drafts',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        await awaitMainUI(page, server.baseURL);
        await enableOrchestratorMode(page, 'spec', { closeAfter: false });
        await expect.poll(() => readSettings(server.dataRoot)?.extension_settings?.orchestrator?.executionMode || '', { timeout: 10_000 }).toBe('spec');

        const lens = await openOrchWorkspace(page, 'setup');
        const firstPresetDetails = lens.locator('details.ol-setup-node[data-detail-key^="spec-preset:"]').first();
        await expect(firstPresetDetails).toBeVisible({ timeout: 10_000 });
        const detailKey = String(await firstPresetDetails.getAttribute('data-detail-key'));
        const editedPresetId = detailKey.replace(/^spec-preset:/, '');
        if (!(await firstPresetDetails.evaluate(el => el.open))) {
            await firstPresetDetails.locator('summary').first().click();
        }

        const promptArea = () => lens.locator(`details.ol-setup-node[data-detail-key="spec-preset:${editedPresetId}"] textarea.ol-textarea`).first();
        const stages = () => lens.locator('.ol-setup-stage');
        const firstStageNodes = () => lens.locator('.ol-setup-stage').first().locator('details.ol-setup-node[data-detail-key^="spec-node:0:"]');

        const initialStageCount = await stages().count();
        const initialNodeCount = await firstStageNodes().count();
        await promptArea().fill(SPEC_PROMPT);
        await promptArea().press('Tab');

        await lens.locator('button', { hasText: /Add agent preset|添加 Agent 预设|新增 Agent 預設/i }).first().click();
        await promptDialogOk(lens, SPEC_NEW_PRESET);
        await expect(lens.locator(`details.ol-setup-node[data-detail-key="spec-preset:${SPEC_NEW_PRESET}"]`)).toHaveCount(1);
        await expect(promptArea()).toHaveValue(SPEC_PROMPT);

        await lens.locator('.ol-setup-stage').first().locator('button', { hasText: /Add node|添加节点|新增節點/i }).first().click();
        await expect(firstStageNodes()).toHaveCount(initialNodeCount + 1);
        await expect(lens.locator(`details.ol-setup-node[data-detail-key="spec-preset:${SPEC_NEW_PRESET}"]`)).toHaveCount(1);
        await expect(promptArea()).toHaveValue(SPEC_PROMPT);

        await lens.locator('button', { hasText: /Add stage|添加阶段|新增階段/i }).first().click();
        await expect(stages()).toHaveCount(initialStageCount + 1);
        await expect(firstStageNodes()).toHaveCount(initialNodeCount + 1);
        await expect(promptArea()).toHaveValue(SPEC_PROMPT);

        await saveOrchDrafts(page);
        await expect.poll(() => readActiveEntry(server.dataRoot, 'spec')?.presets?.[editedPresetId]?.systemPrompt || '', { timeout: 15_000 }).toBe(SPEC_PROMPT);
        const saved = readActiveEntry(server.dataRoot, 'spec');
        expect(Object.keys(saved.presets)).toContain(SPEC_NEW_PRESET);
        expect(saved.spec.stages).toHaveLength(initialStageCount + 1);
        expect(saved.spec.stages[0].nodes).toHaveLength(initialNodeCount + 1);
    });

    test('agenda: adding an agent keeps an unsaved planner prompt edit', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'orchestrator',
            scenarioId: '03-agenda-add-agent-drafts',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        await awaitMainUI(page, server.baseURL);
        await enableOrchestratorMode(page, 'agenda', { closeAfter: false });
        await expect.poll(() => readSettings(server.dataRoot)?.extension_settings?.orchestrator?.executionMode || '', { timeout: 10_000 }).toBe('agenda');

        await editOrchAgentField(page, 'agenda_planner', AGENDA_PROMPT);
        const lens = await openOrchWorkspace(page, 'setup');
        await lens.locator('button', { hasText: /Add agent|添加 Agent|新增 Agent/i }).first().click();
        await promptDialogOk(lens, AGENDA_NEW_AGENT);

        await expect(lens.locator(`details.ol-setup-node[data-detail-key="agent:${AGENDA_NEW_AGENT}"]`)).toHaveCount(1);
        await expect.poll(() => readOrchAgentField(page, 'agenda_planner')).toBe(AGENDA_PROMPT);

        await saveOrchDrafts(page);
        await expect.poll(() => readActiveEntry(server.dataRoot, 'agenda')?.planner?.systemPrompt || '', { timeout: 15_000 }).toBe(AGENDA_PROMPT);
        await expect.poll(() => Object.keys(readActiveEntry(server.dataRoot, 'agenda')?.agents || []), { timeout: 15_000 }).toContain(AGENDA_NEW_AGENT);
    });

    test('director: resetting the main agent tools override keeps an unsaved main prompt edit', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'orchestrator',
            scenarioId: '03-director-tools-reset-drafts',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        await awaitMainUI(page, server.baseURL);
        await enableOrchestratorMode(page, 'director', { closeAfter: false });
        await expect.poll(() => readSettings(server.dataRoot)?.extension_settings?.orchestrator?.executionMode || '', { timeout: 10_000 }).toBe('director');

        await editOrchAgentField(page, 'main', DIRECTOR_PROMPT);
        const lens = await openOrchWorkspace(page, 'setup');
        const mainDetails = lens.locator('details.ol-setup-node[data-detail-key="agent:main"]').first();
        await expect(mainDetails).toBeVisible({ timeout: 10_000 });
        if (!(await mainDetails.evaluate(el => el.open))) {
            await mainDetails.locator('summary').first().click();
        }
        const overrideSwitch = mainDetails.locator('.ol-setup-override [role="switch"]').first();
        await expect(overrideSwitch).toBeVisible({ timeout: 10_000 });
        if ((await overrideSwitch.getAttribute('aria-checked')) !== 'true') {
            await overrideSwitch.click();
        }
        await expect(overrideSwitch).toHaveAttribute('aria-checked', 'true');
        await overrideSwitch.click();
        await expect(overrideSwitch).toHaveAttribute('aria-checked', 'false');

        await expect.poll(() => readOrchAgentField(page, 'main')).toBe(DIRECTOR_PROMPT);

        await saveOrchDrafts(page);
        await expect.poll(() => readActiveEntry(server.dataRoot, 'director')?.mainAgent?.systemPrompt || '', { timeout: 15_000 }).toBe(DIRECTOR_PROMPT);
        expect(readActiveEntry(server.dataRoot, 'director').mainAgent.tools ?? null).toBeNull();
    });

    test('switching connection profile and editing the card keep an unsaved spec prompt edit', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'orchestrator',
                scenarioId: '03-host-refresh-global',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name: PROFILE_B });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name: PROFILE_A });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, CHARACTER_NAME);
            await enableOrchestratorMode(page, 'spec', { closeAfter: false });
            await expect.poll(() => readSettings(server.dataRoot)?.extension_settings?.orchestrator?.executionMode || '', { timeout: 10_000 }).toBe('spec');
            await installHostEventRecorder(page);

            const { presetId, area } = await openSpecPresetArea(page);
            const savedPrompt = String(readActiveEntry(server.dataRoot, 'spec')?.presets?.[presetId]?.systemPrompt ?? '');
            expect(savedPrompt).not.toBe(HOST_SPEC_PROMPT);
            await area.fill(HOST_SPEC_PROMPT);
            await area.press('Tab');
            await closeWorkbench(page);

            await selectConnectionProfileThroughDropdown(page, PROFILE_B);
            await expect.poll(() => hostEventCount(page, 'CONNECTION_PROFILE_LOADED'), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
            await expect((await openSpecPresetArea(page, presetId)).area, 'the unsaved edit survives a connection profile switch').toHaveValue(HOST_SPEC_PROMPT);
            await closeWorkbench(page);

            await editCardDescription(page, DESCRIPTION_ADDITION);
            await expect.poll(() => hostEventCount(page, 'CHARACTER_EDITED'), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
            await expect((await openSpecPresetArea(page, presetId)).area, 'the unsaved edit survives a character card edit').toHaveValue(HOST_SPEC_PROMPT);

            await saveOrchDrafts(page);
            await expect.poll(() => readActiveEntry(server.dataRoot, 'spec')?.presets?.[presetId]?.systemPrompt || '', { timeout: 15_000 }).toBe(HOST_SPEC_PROMPT);
        } finally {
            await mock?.stop();
        }
    });

    test('a character draft keeps an unsaved edit through a card edit and reloads when Save To Global changes its global base', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'orchestrator',
                scenarioId: '03-host-refresh-character',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name: PROFILE_B });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name: PROFILE_A });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, CHARACTER_NAME);
            await enableOrchestratorMode(page, 'spec', { closeAfter: false });
            await installHostEventRecorder(page);

            await clickOrchSetupBarButton(page, /Save To Character Override|保存为角色覆盖|儲存為角色覆寫/i);
            const avatar = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return String(ctx.characters?.[ctx.characterId]?.avatar || '');
            });
            const { presetId, area: cardArea } = await openSpecPresetArea(page);
            await expect.poll(() => readCardSpecEntry(server.dataRoot, avatar)?.presets?.[presetId]?.systemPrompt ?? null, { timeout: 15_000 }).not.toBeNull();
            const cardSavedPrompt = String(readCardSpecEntry(server.dataRoot, avatar).presets[presetId].systemPrompt);
            expect(cardSavedPrompt).not.toBe(CARD_PROMPT);
            await expect(cardArea).toHaveValue(cardSavedPrompt);
            await cardArea.fill(CARD_PROMPT);
            await cardArea.press('Tab');
            await closeWorkbench(page);

            await editCardDescription(page, CARD_DESCRIPTION_ADDITION);
            await expect.poll(() => hostEventCount(page, 'CHARACTER_EDITED'), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
            await expect((await openSpecPresetArea(page, presetId)).area, 'the unsaved card edit survives a character card edit').toHaveValue(CARD_PROMPT);

            await clickOrchSetupBarButton(page, /Save To Global|保存到全局|儲存到全域/i);
            await expect.poll(() => readActiveEntry(server.dataRoot, 'spec')?.presets?.[presetId]?.systemPrompt || '', { timeout: 15_000 }).toBe(CARD_PROMPT);
            await expect((await openSpecPresetArea(page, presetId)).area,
                'the character draft reloads after its global base changed').toHaveValue(cardSavedPrompt);
        } finally {
            await mock?.stop();
        }
    });
});
