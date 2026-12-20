// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #70 — Preset switch serialization, upstream event ordering, and hydration
// failure rollback driven through the visible luker-select preset picker.
//
// Guards:
//   1. Updating the active preset via the visible counter input and
//      `#update_oai_preset` save button persists the active preset without
//      overwriting unhydrated sibling presets on disk.
//   2. Selecting a preset through the visible `#settings_preset_openai`
//      luker-select emits `OAI_PRESET_CHANGED_BEFORE`,
//      `OAI_PRESET_CHANGED_AFTER`, and `PRESET_CHANGED` in order.
//   3. Concurrent preset switches across unhydrated lazy presets serialize
//      strictly in FIFO order without split-brain `#settings_preset_openai`
//      trigger/setting state while hydration is pending and without
//      cross-preset `regex_scripts` overwrite.
//   4. When lazy preset hydration fails (HTTP 500), `#settings_preset_openai`
//      reverts to the previous selection, an error toast surfaces, and
//      `oai_settings` remains untouched.

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    markOnboarded,
    writePreset,
} from '../_lib/fixtures.js';
import {
    awaitMainUI,
    lukerSelectTrigger,
    reloadAndAwait,
    selectLukerOption,
} from '../_lib/page.js';
import { openIterStudio, sendIterPrompt, closeIterStudio } from '../_lib/ui-iter-studio.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

test.describe.configure({ mode: 'serial' });

const PRESET_ALPHA = 'Beacon Alpha';
const ALPHA_TEMP = 0.34;
const ALPHA_EDITED_TEMP = 0.41;
const ALPHA_REGEX_ID = 'rx-beacon-alpha-001';

const PRESET_BETA = 'Beacon Beta';
const BETA_TEMP = 0.77;
const BETA_REGEX_ID = 'rx-beacon-beta-001';

const PRESET_SLOW = 'Beacon Slow';
const SLOW_TEMP = 0.53;
const SLOW_REGEX_ID = 'rx-beacon-slow-001';

const PRESET_BROKEN = 'Beacon Broken';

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

function seedInitialUserFiles(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
}

function readDiskPreset(dataRoot, name) {
    const filePath = resolve(dataRoot, 'default-user', 'OpenAI Settings', `${name}.json`);
    return JSON.parse(readFileSync(filePath, 'utf8'));
}

async function ensureAiConfigDrawerOpen(page) {
    const drawerIcon = page.locator('#leftNavDrawerIcon');
    await drawerIcon.waitFor({ state: 'visible', timeout: 10_000 });
    if (await drawerIcon.evaluate(el => el.classList.contains('closedIcon'))) {
        await drawerIcon.click();
        await expect(page.locator('#left-nav-panel')).toHaveClass(/\bopenDrawer\b/, { timeout: 5000 });
    }
}

async function selectOpenAiPresetViaUI(page, name, { waitApplied = true } = {}) {
    await ensureAiConfigDrawerOpen(page);
    await selectLukerOption(page, page.locator('#settings_preset_openai'), { label: name });
    if (waitApplied) {
        await page.waitForFunction((target) => {
            const ctx = window.Luker?.getContext?.();
            return ctx?.chatCompletionSettings?.preset_settings_openai === target;
        }, name, { timeout: 10_000 });
    }
}

async function editTempCounterAndSavePresetViaUI(page, nextTemp) {
    await ensureAiConfigDrawerOpen(page);
    const counter = page.locator('#temp_counter_openai');
    if (!(await counter.isVisible())) {
        await page.locator('#left-nav-panel .inline-drawer-toggle').filter({
            has: page.locator('[data-i18n="Generation Parameters"]'),
        }).first().click();
    }
    await expect(counter).toBeVisible({ timeout: 5000 });
    await counter.click();
    await counter.press('ControlOrMeta+a');
    await counter.type(String(nextTemp));
    await counter.press('Enter');

    await expect
        .poll(async () => page.evaluate(() => Number(window.Luker.getContext().chatCompletionSettings?.temp_openai)), { timeout: 5000 })
        .toBeCloseTo(nextTemp, 5);

    const saveRespPromise = page.waitForResponse(
        resp => resp.request().method() === 'POST' && new URL(resp.url()).pathname === '/api/presets/save',
        { timeout: 10_000 },
    );
    await page.locator('#update_oai_preset').click();
    const saveResp = await saveRespPromise;
    expect(saveResp.ok()).toBe(true);
}

async function holdWorkbenchSnapshotHttp(page) {
    let signalRequested;
    let signalRelease;
    const requestedPromise = new Promise(resolve => { signalRequested = resolve; });
    const releasePromise = new Promise(resolve => { signalRelease = resolve; });
    const inFlight = new Set();
    let captured = false;
    let released = false;
    const handler = async (route) => {
        const url = new URL(route.request().url());
        if (!released && url.searchParams.get('namespace') === 'sd_character_profiles') {
            let done;
            const pending = new Promise(resolve => { done = resolve; });
            inFlight.add(pending);
            try {
                if (!captured) {
                    captured = true;
                    signalRequested();
                }
                await releasePromise;
                await route.continue();
            } finally {
                inFlight.delete(pending);
                done();
            }
            return;
        }
        await route.continue();
    };
    await page.route('**/api/state/get*', handler);
    return {
        requested: () => requestedPromise,
        async release() {
            if (released) return;
            released = true;
            signalRelease();
            await Promise.all([...inFlight]);
            await page.unroute('**/api/state/get*', handler);
        },
    };
}

function createPresetEnvelopeGate(page, { slowPresetName, brokenPresetName }) {
    let signalSlowRequested;
    let signalSlowRelease;
    const slowRequestedPromise = new Promise(resolve => { signalSlowRequested = resolve; });
    const slowReleasePromise = new Promise(resolve => { signalSlowRelease = resolve; });
    let slowCaptured = false;
    let slowReleased = false;
    const inFlight = new Set();

    const handler = async (route) => {
        const url = new URL(route.request().url());
        const requestedName = url.searchParams.get('name');
        if (requestedName === slowPresetName && !slowReleased) {
            let done;
            const pending = new Promise(resolve => { done = resolve; });
            inFlight.add(pending);
            try {
                if (!slowCaptured) {
                    slowCaptured = true;
                    signalSlowRequested();
                }
                await slowReleasePromise;
                await route.continue();
            } finally {
                inFlight.delete(pending);
                done();
            }
            return;
        }
        if (requestedName === brokenPresetName) {
            await route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'corrupted preset file' }),
            });
            return;
        }
        await route.continue();
    };

    return {
        async install() {
            await page.route('**/api/presets/envelope*', handler);
        },
        slowRequested: () => slowRequestedPromise,
        releaseSlow() {
            if (slowReleased) return;
            slowReleased = true;
            signalSlowRelease();
        },
        async uninstall() {
            if (!slowReleased) {
                slowReleased = true;
                signalSlowRelease();
            }
            await Promise.all([...inFlight]);
            await page.unroute('**/api/presets/envelope*', handler);
        },
    };
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({});

    const dataDir = await scope.directory('preset-switch-hydration-seed');
    seedInitialUserFiles(dataDir.path);
    markOnboarded({ dataRoot: dataDir.path });
    bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL, stream: false });
    appendConnectionProfile({ dataRoot: dataDir.path, baseURL: mock.baseURL });

    writePreset({
        dataRoot: dataDir.path,
        name: PRESET_ALPHA,
        overrides: {
            temperature: ALPHA_TEMP,
            extensions: {
                regex_scripts: [makeRegexScript(ALPHA_REGEX_ID, 'Beacon Alpha Rule', 'alpha', 'ALPHA')],
            },
        },
    });

    writePreset({
        dataRoot: dataDir.path,
        name: PRESET_BETA,
        overrides: {
            temperature: BETA_TEMP,
            extensions: {
                regex_scripts: [makeRegexScript(BETA_REGEX_ID, 'Beacon Beta Rule', 'beta', 'BETA')],
            },
        },
    });

    writePreset({
        dataRoot: dataDir.path,
        name: PRESET_SLOW,
        overrides: {
            temperature: SLOW_TEMP,
            extensions: {
                regex_scripts: [makeRegexScript(SLOW_REGEX_ID, 'Beacon Slow Rule', 'slow', 'SLOW')],
            },
        },
    });

    writePreset({
        dataRoot: dataDir.path,
        name: PRESET_BROKEN,
        overrides: {
            temperature: 0.91,
        },
    });

    const settingsPath = resolve(dataDir.path, 'default-user', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.oai_settings = settings.oai_settings || {};
    settings.oai_settings.preset_settings_openai = 'Default';
    settings.oai_settings.stream_openai = false;
    settings.extension_settings = settings.extension_settings || {};
    if (settings.extension_settings.workbench && typeof settings.extension_settings.workbench === 'object') {
        settings.extension_settings.workbench.ai = {};
    }
    if (settings.extension_settings.connectionManager && typeof settings.extension_settings.connectionManager === 'object') {
        settings.extension_settings.connectionManager.auxiliaryProfile = '';
        settings.extension_settings.connectionManager.auxiliaryPreset = '';
    }
    settings.extension_settings.preset_allowed_regex = {
        openai: [PRESET_ALPHA, PRESET_BETA, PRESET_SLOW],
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));

    server = await startServer({
        scope,
        batchKey: 'preset',
        scenarioId: 'preset-switch-serialization-and-hydration-guard',
        extraConfig: { storage: { mode: 'fs' } },
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('#70 — preset switch serialization & hydration guards', () => {
    test('a delayed presentation snapshot cannot assign a new preset conversation to the previous preset', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectOpenAiPresetViaUI(page, PRESET_ALPHA);
        const win = await openIterStudio(page, 'preset', { scope: 'preset' });
        await expect(win.locator('.wb-scope-seg')).toContainText(PRESET_ALPHA);
        await closeIterStudio(page);
        const held = await holdWorkbenchSnapshotHttp(page);
        const prompt = 'Inspect the currently selected beacon preset.';
        const readOwnership = () => page.evaluate(async ({ before, after, prompt }) => {
            const ctx = window.Luker.getContext();
            const { sessionBodyNamespace } = await import('/scripts/extensions/workbench/model/sessions.js');
            const read = async name => {
                const target = { collection: 'openai', name };
                const result = await ctx.presets.state.get('workbench_sessions', { target });
                if (!result.ok) throw new Error(JSON.stringify(result));
                const matched = [];
                for (const session of (result.state?.sessions || [])) {
                    const bodyRes = await ctx.presets.state.get(sessionBodyNamespace(session.id), { target });
                    if (!bodyRes.ok) throw new Error(JSON.stringify(bodyRes));
                    const turns = bodyRes.state?.turns || [];
                    if (turns.some(turn => turn.role === 'user' && turn.text === prompt)) {
                        matched.push(session);
                    }
                }
                return matched;
            };
            return { before: await read(before), after: await read(after) };
        }, { before: PRESET_ALPHA, after: PRESET_BETA, prompt });
        let sessionId;
        try {
            await selectOpenAiPresetViaUI(page, PRESET_BETA);
            await openIterStudio(page, 'preset', { scope: 'preset', newSession: true });
            await held.requested();
            mock.scriptReply('The selected beacon preset has been inspected.');
            await sendIterPrompt(page, 'preset', prompt);
            const ownership = await readOwnership();
            expect(ownership.before).toEqual([]);
            expect(ownership.after).toHaveLength(1);
            expect(ownership.after[0].scopeName).toBe(PRESET_BETA);
            sessionId = ownership.after[0].id;
        } finally {
            await held.release();
        }
        await closeIterStudio(page);
        await server.restart();
        await reloadAndAwait(page, server.baseURL);
        const persisted = await readOwnership();
        expect(persisted.before).toEqual([]);
        expect(persisted.after.map(session => session.id)).toEqual([sessionId]);
    });

    test('orders switch events, saves active preset edits via UI, serializes overlapping lazy switches, and rolls back failed hydrations', async ({ page }) => {
        // Fresh navigation starts on `Default`, keeping Beacon Slow and Beacon Broken unhydrated on the client.
        await awaitMainUI(page, server.baseURL);

        // Attach read-only event observer for preset switch ordering assertions.
        await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            window.__presetEvents = [];
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_BEFORE, (payload) => {
                window.__presetEvents.push(`before:${payload?.presetName}`);
            });
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_AFTER, () => {
                window.__presetEvents.push(`after:${ctx.chatCompletionSettings.preset_settings_openai}`);
            });
            ctx.eventSource.on(ctx.eventTypes.PRESET_CHANGED, (payload) => {
                window.__presetEvents.push(`changed:${payload?.name}`);
            });
        });

        await selectOpenAiPresetViaUI(page, PRESET_ALPHA);
        await expect
            .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(ALPHA_TEMP, 5);

        const initialEvents = await page.evaluate(() => window.__presetEvents.slice());
        expect(initialEvents).toEqual([
            `before:${PRESET_ALPHA}`,
            `after:${PRESET_ALPHA}`,
            `changed:${PRESET_ALPHA}`,
        ]);

        // Edit active preset temperature via visible counter input and click #update_oai_preset.
        await editTempCounterAndSavePresetViaUI(page, ALPHA_EDITED_TEMP);
        const alphaDiskAfterUpdate = readDiskPreset(server.dataRoot, PRESET_ALPHA);
        expect(alphaDiskAfterUpdate.temperature).toBeCloseTo(ALPHA_EDITED_TEMP, 5);
        expect((alphaDiskAfterUpdate.extensions?.regex_scripts || []).map(r => r.id)).toEqual([ALPHA_REGEX_ID]);

        const betaDiskUntouched = readDiskPreset(server.dataRoot, PRESET_BETA);
        expect(betaDiskUntouched.temperature).toBeCloseTo(BETA_TEMP, 5);
        expect((betaDiskUntouched.extensions?.regex_scripts || []).map(r => r.id)).toEqual([BETA_REGEX_ID]);

        const gate = createPresetEnvelopeGate(page, {
            slowPresetName: PRESET_SLOW,
            brokenPresetName: PRESET_BROKEN,
        });
        await gate.install();

        try {
            const eventsBeforeOverlap = await page.evaluate(() => window.__presetEvents.length);

            // Trigger switch 1 -> Beacon Slow (unhydrated, held mid-fetch by route gate) via visible luker-select.
            await selectOpenAiPresetViaUI(page, PRESET_SLOW, { waitApplied: false });
            await gate.slowRequested();

            // While Beacon Slow is still fetching, verify zero split-brain between dropdown and active setting.
            const midHydrationSnapshot = await page.evaluate(async () => {
                const { getPresetManager } = await import('/scripts/preset-manager.js');
                const ctx = window.Luker.getContext();
                const pm = getPresetManager('openai');
                return {
                    domSelectedName: pm.getSelectedPresetName(),
                    activeSettingName: ctx.chatCompletionSettings.preset_settings_openai,
                };
            });
            expect(midHydrationSnapshot).toEqual({
                domSelectedName: PRESET_ALPHA,
                activeSettingName: PRESET_ALPHA,
            });
            await expect(lukerSelectTrigger(page.locator('#settings_preset_openai'))).toContainText(PRESET_ALPHA);

            // Queue switch 2 -> Beacon Beta via visible luker-select while Beacon Slow is still in flight.
            await selectOpenAiPresetViaUI(page, PRESET_BETA, { waitApplied: false });

            // Release Beacon Slow's envelope response and wait for FIFO switch queue to settle on Beacon Beta.
            gate.releaseSlow();

            await page.waitForFunction((target) => {
                const ctx = window.Luker?.getContext?.();
                return ctx?.chatCompletionSettings?.preset_settings_openai === target;
            }, PRESET_BETA, { timeout: 15_000 });
            await expect
                .poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
                .toBeCloseTo(BETA_TEMP, 5);

            const overlapEvents = await page.evaluate((startIdx) => window.__presetEvents.slice(startIdx), eventsBeforeOverlap);
            expect(overlapEvents).toEqual([
                `before:${PRESET_SLOW}`,
                `after:${PRESET_SLOW}`,
                `changed:${PRESET_SLOW}`,
                `before:${PRESET_BETA}`,
                `after:${PRESET_BETA}`,
                `changed:${PRESET_BETA}`,
            ]);

            // Trigger switch 3 -> Beacon Broken (HTTP 500) via visible luker-select and verify clean rollback.
            await selectOpenAiPresetViaUI(page, PRESET_BROKEN, { waitApplied: false });
            await expect(page.locator('.toast.toastr-error, .toast-error').first()).toBeVisible({ timeout: 10_000 });

            await expect(lukerSelectTrigger(page.locator('#settings_preset_openai'))).toContainText(PRESET_BETA);
            const brokenSwitchState = await page.evaluate(async () => {
                const { getPresetManager } = await import('/scripts/preset-manager.js');
                const ctx = window.Luker.getContext();
                const pm = getPresetManager('openai');
                return {
                    domSelectedName: pm.getSelectedPresetName(),
                    activeSettingName: ctx.chatCompletionSettings.preset_settings_openai,
                    temp: ctx.chatCompletionSettings.temp_openai,
                    regexIds: (ctx.chatCompletionSettings.extensions?.regex_scripts || []).map(r => r.id),
                };
            });

            expect(brokenSwitchState).toEqual({
                domSelectedName: PRESET_BETA,
                activeSettingName: PRESET_BETA,
                temp: BETA_TEMP,
                regexIds: [BETA_REGEX_ID],
            });
        } finally {
            await gate.uninstall();
        }

        // Verify none of the three on-disk presets lost or cross-contaminated their regex_scripts.
        expect((readDiskPreset(server.dataRoot, PRESET_ALPHA).extensions?.regex_scripts || []).map(r => r.id)).toEqual([ALPHA_REGEX_ID]);
        expect((readDiskPreset(server.dataRoot, PRESET_SLOW).extensions?.regex_scripts || []).map(r => r.id)).toEqual([SLOW_REGEX_ID]);
        expect((readDiskPreset(server.dataRoot, PRESET_BETA).extensions?.regex_scripts || []).map(r => r.id)).toEqual([BETA_REGEX_ID]);
    });
});
