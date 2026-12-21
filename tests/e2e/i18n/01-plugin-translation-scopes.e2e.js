// i18n — zh-cn translations per plugin configuration.
//
// Real user path for every configuration:
//   1. Extensions → Manage extensions: switch the built-in extensions on or off
//      (the toggle handler saves and reloads). The search-tools case also
//      switches CardApp off so search-tools is the only Luker plugin running.
//   2. User Settings → UI language: zh-cn (the change handler reloads).
//   3. Single-plugin cases: User Settings → Debug Menu → "Track dynamic
//      translation" (takes effect without a reload), drive the plugin
//      surface that renders shared platform UI, then turn on User Settings →
//      "Frontend debug logs" and run Debug Menu → "Get missing translations"
//      and read the dynamic-miss map from the console:
//        search-tools → pre-request agent run panel (run-panel/)
//        workbench    → unified AI Assistant diff card
//      Assertion: no key from (shared platform call sites ∪ translatable keys
//      used by the enabled plugin) was looked up without a translation.
//   4. All-plugins case: the core loader toast keeps the core wording of
//      "Stop", and the orchestrator and Memory Graph injection position
//      controls each keep their own plugin's label for the shared
//      "Injection position" key and their own localized help copy.
// Expected values come from scripts/check-i18n-coverage.js, the inventory
// `npm run lint:i18n` checks statically.

import { test, expect } from '../../harness/playwright.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, openExtensionsDrawer, selectCharacterByName, selectUserSettingsCategory } from '../_lib/page.js';
import { normalizeIterStudioSettings } from '../preset/_helpers.js';
import {
    closeWorkbench,
    openExtensionSettingsCard,
    openMemoryWorkspace,
    openOrchWorkspace,
    sendAskPrompt,
    setExtensionSettingField,
    setOrchMode,
    switchWorkbenchTab,
    workbenchWindow,
} from '../_lib/ui-workbench.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const MANAGED_PLUGINS = [
    'orchestrator',
    'memory-graph',
    'search-tools',
];
const AGENT_SEARCH = 'luker_search_agent_search';
const AGENT_UPSERT = 'luker_search_agent_upsert_lorebook_entry';
const MAIN_REPLY = '*Seraphina sets the lantern on the sill and studies the tide chart.* "The water will turn within the hour. We wait for it."';
const SHARED_POSITION_KEY = 'Injection position';
const ORCH_HELP_KEY = 'Controls where the final orchestration guidance is inserted into the chat prompt. Earlier positions carry stronger instruction weight.';
const MG_HELP_KEY = 'Memory Graph writes recalled memories and always-inject snapshots into managed world info entries for the main model. This setting controls where those entries are inserted (Before/After Character Definitions, Author\'s Note, Example Messages, or at a chat depth).';

/** @type {ReturnType<typeof import('../../../scripts/check-i18n-coverage.js').collectInventory>} */
let inventory;

test.beforeAll(async () => {
    const checker = await import(pathToFileURL(resolve(REPO_ROOT, 'scripts/check-i18n-coverage.js')).href);
    inventory = checker.collectInventory(REPO_ROOT);
});

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));
}

function zhCnJson(key) {
    const value = inventory.json['zh-cn'][key];
    expect(typeof value, `public/locales/zh-cn.json must translate ${JSON.stringify(key)}`).toBe('string');
    return value;
}

function tableValue(owner, locale, key) {
    return inventory.tables.find(t => t.owner === owner && t.locale === locale && t.entries.has(key))?.entries.get(key).value;
}

function scopedTableValue(owner, key) {
    const value = tableValue(owner, 'zh-cn', key);
    expect(value, `${owner} zh-cn table must define ${JSON.stringify(key)}`).toBeTruthy();
    return value;
}

function workbenchTableValue(key) {
    const value = tableValue('workbench', 'zh-cn', key);
    expect(value, `workbench zh-cn table must define ${JSON.stringify(key)}`).toBeTruthy();
    return value;
}

/** Keys that must resolve at runtime when only `plugin` is enabled. */
function scopeKeysFor(plugin) {
    const translatable = new Set(Object.keys(inventory.json['zh-cn']));
    for (const t of inventory.tables) for (const k of t.entries.keys()) translatable.add(k);
    const keys = new Set();
    for (const k of inventory.sharedCalls.keys()) if (!k.startsWith('sim.')) keys.add(k);
    const prefix = `public/scripts/extensions/${plugin}/`;
    for (const [k, files] of inventory.literalFiles) {
        if (k.startsWith('sim.') || !translatable.has(k)) continue;
        if ([...files].some(f => f.startsWith(prefix))) keys.add(k);
    }
    return keys;
}

async function bootServer(scope, scenarioId) {
    const mock = await startMockLLM({});
    const server = await startServer({ scope, batchKey: 'regression', scenarioId, extraConfig: { storage: { mode: 'fs' } } });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    normalizeIterStudioSettings(server.dataRoot);
    return { mock, server };
}

async function setManagedPlugins(page, baseURL, enabledNames, managedNames = MANAGED_PLUGINS) {
    await openExtensionsDrawer(page);
    await page.locator('#extensions_details').click();
    const managePopup = page.locator('dialog.popup[open]', { hasText: /Installed Extensions|Built-in Extensions/ }).last();
    await managePopup.waitFor({ state: 'visible', timeout: 10_000 });
    let toggled = false;
    for (const name of managedNames) {
        const toggle = managePopup.locator(`.extension_block[data-name="${name}"] .extension_toggle input`);
        await toggle.waitFor({ state: 'attached', timeout: 10_000 });
        const wantEnabled = enabledNames.includes(name);
        if ((await toggle.isChecked()) !== wantEnabled) {
            await toggle.click();
            toggled = true;
        }
    }
    // Read-only barrier: the delegated toggle handler is async; wait until the
    // live settings carry the intended set before closing the popup (closing
    // runs the deferred save and the reload).
    await expect.poll(() => page.evaluate((names) => {
        const disabled = window.Luker.getContext().extensionSettings.disabledExtensions || [];
        return names.filter(n => disabled.includes(n)).sort();
    }, managedNames), { timeout: 10_000 }).toEqual(managedNames.filter(n => !enabledNames.includes(n)).sort());
    const reloaded = toggled ? page.waitForEvent('load', { timeout: 30_000 }) : null;
    await page.keyboard.press('Escape');
    await reloaded;
    await awaitMainUI(page, baseURL);
    const disabledAfterReload = await page.evaluate(() => window.Luker.getContext().extensionSettings.disabledExtensions || []);
    for (const name of managedNames) {
        expect(disabledAfterReload.includes(name), `${name} enabled state after reload`).toBe(!enabledNames.includes(name));
    }
}

async function openUserSettings(page) {
    const closed = await page.locator('#user-settings-button .drawer-icon.closedIcon').count();
    if (closed > 0) {
        await page.locator('#user-settings-button .drawer-toggle').click();
        await page.waitForFunction(() => document.querySelector('#user-settings-button .drawer-icon')?.classList.contains('openIcon'), { timeout: 5000 });
    }
}

async function switchToZhCn(page, baseURL) {
    await openUserSettings(page);
    const select = page.locator('#ui_language_select');
    await select.waitFor({ state: 'visible', timeout: 10_000 });
    await select.scrollIntoViewIfNeeded();
    await select.selectOption({ value: 'zh-cn' });
    await page.waitForFunction(() => document.getElementById('preloader') === null && document.documentElement.lang === 'zh-cn', { timeout: 60_000 });
    await awaitMainUI(page, baseURL);
    expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh-cn');
}

async function runDebugFunction(page, functionId) {
    await openUserSettings(page);
    await selectUserSettingsCategory(page, 'advanced');
    const button = page.locator('#debug_menu');
    await button.scrollIntoViewIfNeeded();
    await button.click();
    const debugPopup = page.locator('dialog.popup[open]').filter({ has: page.locator('#debug_table') }).last();
    await debugPopup.waitFor({ state: 'visible', timeout: 10_000 });
    await debugPopup.locator(`[data-debug-function="${functionId}"]`).click();
    return debugPopup;
}

async function enableDynamicTracking(page, baseURL) {
    const debugPopup = await runDebugFunction(page, 'trackDynamicTranslate');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('trackDynamicTranslate')), { timeout: 5000 }).toBe('true');
    await page.keyboard.press('Escape');
    await debugPopup.waitFor({ state: 'detached', timeout: 5000 });
    await awaitMainUI(page, baseURL);
}

// Luker routes console.log through the frontend log manager, which emits it
// only while the diagnostics menu's "Frontend debug logs" toggle is on; each
// emitted call gains a leading timestamp argument.
async function enableFrontendDebugLogs(page) {
    await openUserSettings(page);
    await page.locator('#debug-export-btn').click();
    const toggle = page.locator('#debug-menu-list [data-debug-action="toggle-frontend-debug-log"]');
    await toggle.waitFor({ state: 'visible', timeout: 5000 });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await page.locator('#debug-export-btn').click();
}

/** Runs "Get missing translations" and returns the dynamic-miss keys it logs. */
async function collectDynamicMisses(page) {
    await enableFrontendDebugLogs(page);
    /** @type {import('@playwright/test').ConsoleMessage[]} */
    const messages = [];
    const onConsole = msg => messages.push(msg);
    page.on('console', onConsole);
    try {
        const debugPopup = await runDebugFunction(page, 'getMissingTranslations');
        const headerAt = () => messages.findIndex(m => m.text().includes('Dynamic translations missing ('));
        await expect.poll(() => headerAt() !== -1 && messages.length > headerAt() + 1, { timeout: 30_000 }).toBe(true);
        const map = await messages[headerAt() + 1].args().at(-1).jsonValue();
        await page.keyboard.press('Escape');
        await debugPopup.waitFor({ state: 'detached', timeout: 5000 });
        return Object.keys(map || {});
    } finally {
        page.off('console', onConsole);
    }
}

function expectNoScopedMisses(missed, plugin) {
    const scope = scopeKeysFor(plugin);
    const offending = missed.filter(k => scope.has(k)).sort();
    expect(offending, `keys looked up without a zh-cn translation while only ${plugin} is enabled`).toEqual([]);
}

async function prepareSinglePlugin(page, server, plugin, { alsoDisable = [] } = {}) {
    await awaitMainUI(page, server.baseURL);
    await setManagedPlugins(page, server.baseURL, [plugin], [...MANAGED_PLUGINS, ...alsoDisable]);
    await switchToZhCn(page, server.baseURL);
    await enableDynamicTracking(page, server.baseURL);
}

async function enablePreRequestAgent(page) {
    const searchCard = await openExtensionSettingsCard(page, 'search-tools');
    const preReqSw = await setExtensionSettingField(searchCard, 'preRequestEnabled', true);
    await expect(preReqSw).toHaveAttribute('aria-checked', 'true');
    await setExtensionSettingField(searchCard, 'agentApiPresetName', '', { groupId: 'agent' });
    await setExtensionSettingField(searchCard, 'agentPresetName', '', { groupId: 'agent' });
    await closeWorkbench(page);
}

test.describe('i18n — zh-cn translations per plugin configuration', () => {
    test.setTimeout(300_000);

    test('search-tools only: the run panel renders every lookup translated', async ({ resources, page }) => {
        const { mock, server } = await bootServer(resources, 'i18n-search-tools-only');
        try {
            await prepareSinglePlugin(page, server, 'search-tools', { alsoDisable: ['card-app'] });
            await selectCharacterByName(page, 'Seraphina');
            await enablePreRequestAgent(page);

            let agentTurn = 0;
            mock.clearScriptedCompletion();
            mock.scriptCompletion(({ toolNames }) => {
                const isAgent = Array.isArray(toolNames) && toolNames.includes(AGENT_SEARCH);
                if (!isAgent) return { text: MAIN_REPLY };
                agentTurn += 1;
                if (agentTurn === 1) {
                    return {
                        tool: AGENT_UPSERT,
                        arguments: {
                            title: 'Bryn Tide Ledger',
                            content: 'The Bryn watchpost ledger records each turning of the reef tide and the lantern trimming that follows it.',
                            always_inject: true,
                        },
                    };
                }
                return { text: 'The managed entries already cover this turn; no further search is needed.' };
            });

            await page.locator('#send_textarea').fill('*She taps the ledger.* "When does the reef tide turn tonight?"');
            await page.locator('#send_but').click();

            const panel = page.locator('.rpdock.rp-dock');
            await expect(panel).toHaveAttribute('data-state', 'open', { timeout: 30_000 });
            await expect(panel.locator('.rp-status')).toHaveAttribute('data-status', 'committed', { timeout: 90_000 });
            await panel.locator('.rp-dock-more').click();
            await expect(panel.getByRole('menuitem', { name: scopedTableValue('core:run-panel/locale-data', 'Export trace'), exact: true })).toBeVisible();

            const missed = await collectDynamicMisses(page);
            expectNoScopedMisses(missed, 'search-tools');
        } finally {

            await mock.stop();
        }
    });

    test('Workbench only: the unified AI Assistant renders every lookup translated', async ({ resources, page }) => {
        const { mock, server } = await bootServer(resources, 'i18n-workbench-only');
        try {
            await awaitMainUI(page, server.baseURL);
            await setManagedPlugins(page, server.baseURL, [], MANAGED_PLUGINS);
            await switchToZhCn(page, server.baseURL);
            await enableDynamicTracking(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await switchWorkbenchTab(page, 'ask');
            mock.scriptCompletion(({ turn }) => (turn === 0
                ? {
                    tool: 'wb_read',
                    arguments: { path: '/env.json', offset: 1, limit: 80 },
                }
                : {
                    text: '已读取当前环境信息。',
                }));
            await sendAskPrompt(page, '请查看当前环境信息。');
            mock.clearScriptedCompletion();
            const studio = workbenchWindow(page);
            await expect(studio.locator('.wb-msg-ai').last()).toContainText('已读取当前环境信息。');
            await expect(studio.locator('.wb-chat-title')).toHaveText(workbenchTableValue('wb_ai_assistant'));
            await closeWorkbench(page);

            const missed = await collectDynamicMisses(page);
            expectNoScopedMisses(missed, 'workbench');
        } finally {
            await mock.stop();
        }
    });

    test('every plugin enabled: core keeps core wording and each plugin keeps its own', async ({ resources, page }) => {
        const orchPositionLabel = scopedTableValue('orchestrator', SHARED_POSITION_KEY);
        const mgPositionLabel = scopedTableValue('memory-graph', SHARED_POSITION_KEY);
        expect(orchPositionLabel, 'the orchestrator and Memory Graph labels for "Injection position" must differ for this case to discriminate').not.toBe(mgPositionLabel);
        const orchHelpBody = scopedTableValue('orchestrator', ORCH_HELP_KEY);
        const mgHelpBody = scopedTableValue('memory-graph', MG_HELP_KEY);
        expect(orchHelpBody, 'the orchestrator and Memory Graph help texts must differ for this case to discriminate').not.toBe(mgHelpBody);

        const { mock, server } = await bootServer(resources, 'i18n-all-plugins');
        try {
            await awaitMainUI(page, server.baseURL);
            const hasScopedI18nApi = await page.evaluate(() => typeof window.Luker?.getContext?.()?.createScopedI18n === 'function');
            expect(hasScopedI18nApi).toBe(true);
            await setManagedPlugins(page, server.baseURL, MANAGED_PLUGINS);
            await switchToZhCn(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.locator('#send_textarea').fill('/loader-wrap blocking=false {: /delay 8000 :}');
            await page.locator('#send_but').click();
            const stop = page.locator('.action-loader-toast .action-loader-stop').first();
            await stop.waitFor({ state: 'visible', timeout: 15_000 });
            await expect(stop).toHaveAttribute('title', zhCnJson('Stop'));
            await stop.click();
            await stop.waitFor({ state: 'detached', timeout: 15_000 });

            await setOrchMode(page, 'spec');
            const orchestration = await openOrchWorkspace(page, 'settings');
            const orchField = orchestration.locator('[data-field-key="capsuleInjectPosition"]');
            await expect(orchField.locator('span').first()).toHaveText(orchPositionLabel);
            const orchHelp = orchField.locator('.luker-field-help').first();
            await orchHelp.waitFor({ state: 'attached', timeout: 15_000 });
            await expect(orchHelp).toHaveAttribute('data-luker-field-help-body', escapeHtml(orchHelpBody));
            await orchHelp.click();
            const orchPopup = page.locator('dialog.popup[open]').last();
            await expect(orchPopup).toContainText(orchHelpBody);
            await orchPopup.locator('.popup-button-ok').click();
            await expect(orchPopup).toHaveCount(0);

            await closeWorkbench(page);
            const memory = await openMemoryWorkspace(page, { view: 'settings' });
            const mgField = memory.locator('[data-field-key="recallInjectPosition"]');
            await expect(mgField.locator('.lw-field-label')).toHaveText(mgPositionLabel);
            const mgHelp = mgField.locator('.luker-field-help');
            await mgHelp.waitFor({ state: 'attached', timeout: 15_000 });
            await expect(mgHelp).toHaveAttribute('data-luker-field-help-body', escapeHtml(mgHelpBody));
            await mgHelp.click();
            const memoryPopup = page.locator('dialog.popup[open]').last();
            await expect(memoryPopup).toContainText(mgHelpBody);
            await memoryPopup.locator('.popup-button-ok').click();
            await expect(memoryPopup).toHaveCount(0);
        } finally {

            await mock.stop();
        }
    });
});
