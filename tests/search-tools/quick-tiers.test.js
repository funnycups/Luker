/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
    applyQuickTier,
    detectQuickTier,
    describeQuickTiers,
    listQuickTierChoices,
    validateSettingsDef,
} from '../../public/scripts/lens-shared/settings-schema/core.js';
import { validateWorkbenchHooks } from '../../public/scripts/extensions/workbench/model/settings-registry.js';
import {
    captureModules,
    diffCaptures,
    moduleAlerts,
    moduleNeedsFunctionCalling,
    revertChanges,
} from '../../public/scripts/extensions/workbench/model/modules.js';
import { createSearchToolsSettingsUi } from '../../public/scripts/extensions/search-tools/settings-ui.js';
import {
    SEARCH_PROVIDERS,
    getSearchProviderDefinition,
    normalizeFieldValue,
    normalizeProviderConfig,
} from '../../public/scripts/extensions/search-tools/providers.js';
import { createSearchToolsQuickTiers, wasSearchConfiguredAtStartup } from '../../public/scripts/extensions/search-tools/quick-tiers.js';
import { i18n as realSearchI18n, i18nFormat as realSearchI18nFormat } from '../../public/scripts/extensions/search-tools/i18n.js';

const POSITIONS = Object.freeze({
    before: 0,
    after: 1,
    ANTop: 2,
    ANBottom: 3,
    atDepth: 4,
    EMTop: 5,
    EMBottom: 6,
});

const ROLES = Object.freeze({
    SYSTEM: 0,
    USER: 1,
    ASSISTANT: 2,
});

function makeBaseSettings(overrides = {}) {
    return {
        enabled: false,
        preRequestEnabled: false,
        provider: 'ddg',
        providers: {
            ddg: { safeSearch: 'moderate' },
            searxng: { baseUrl: '', safeSearch: 'moderate' },
            brave: { safeSearch: 'moderate' },
            tavily: { searchDepth: 'basic', topic: 'general', includeAnswer: 'off', safeSearch: 'moderate' },
            exa: { searchType: 'auto', category: '', contents: 'highlights', safeSearch: 'moderate' },
            serper: { resultType: 'web', region: '', language: '' },
            serpapi: { resultType: 'web', region: '', language: '', safeSearch: 'moderate' },
            zai: { recency: 'noLimit' },
            deepseek: {},
        },
        defaultMaxResults: 8,
        defaultVisitMaxChars: 4000,
        safeSearch: 'moderate',
        agentApiPresetName: '',
        agentPresetName: '',
        includeWorldInfoWithPreset: true,
        agentSystemPrompt: 'Default search instructions',
        toolCallRetryMax: 2,
        lorebookPosition: POSITIONS.atDepth,
        lorebookDepth: 9999,
        lorebookRole: ROLES.SYSTEM,
        lorebookEntryOrder: 9800,
        ...overrides,
    };
}

function setupSearchToolsHarness({
    settings = makeBaseSettings(),
    secretsState = {},
    saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' })),
    saveSettingsDebounced = jest.fn(),
    syncSharedLorebookForCurrentChat = jest.fn(async () => {}),
    workbenchOpen = jest.fn(async () => ({ opened: true })),
    hasWorkbench = true,
} = {}) {
    document.body.innerHTML = '<div id="extensions_settings2"></div>';
    let capturedDef = null;

    const liveContext = {
        extensionSettings: { search_tools: settings },
        secrets: { state: secretsState },
        eventTypes: {},
        eventSource: { on() {}, removeListener() {}, emit() {} },
        constants: { promptRoles: ROLES, wiPosition: POSITIONS },
        get saveSettings() { return saveSettings; },
        saveSettingsDebounced,
        getExtensionApi: (name) => {
            if (name !== 'workbench') return null;
            return {
                apiVersion: 1,
                registerSettings(def) {
                    capturedDef = def;
                    return { id: def.id, unregister() {}, refresh() {}, open: async () => null };
                },
                ...(hasWorkbench ? { open: workbenchOpen } : {}),
            };
        },
        getPresetManager: () => ({ getAllPresets: () => [] }),
        runPanel: {
            getRunDockPrefs: () => ({ autoOpen: true, defaultSize: 'small' }),
            subscribeRunDockPrefs: () => () => {},
        },
    };

    const prevLuker = globalThis.Luker;
    globalThis.Luker = { getContext: () => liveContext };

    const ui = createSearchToolsSettingsUi({
        DEFAULT_SETTINGS: makeBaseSettings(),
        MODULE_NAME: 'search_tools',
        STATUS_ID: 'search_tools_status',
        STYLE_ID: 'search_tools_style',
        UI_BLOCK_ID: 'search_tools_settings',
        clampInteger: (v, min, max, fb) => {
            const n = Number.parseInt(String(v ?? ''), 10);
            return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
        },
        ensureSharedLorebook: async () => null,
        escapeHtml: (x) => String(x ?? ''),
        extension_prompt_roles: ROLES,
        getAvailableSearchProviders: () => SEARCH_PROVIDERS,
        getConnectionProfileOptions: () => '',
        getContext: () => liveContext,
        getOpenAIPresetOptions: () => '',
        getProviderDefinition: getSearchProviderDefinition,
        getProviderSettings: (st, id) => normalizeProviderConfig(id || st.provider, st.providers?.[id || st.provider]),
        getSettings: () => liveContext.extensionSettings.search_tools,
        hasConfiguredSecret: (key) => {
            const val = liveContext.secrets?.state?.[key];
            return Array.isArray(val) ? val.length > 0 : Boolean(val);
        },
        i18n: (x) => String(x ?? ''),
        listManagedEntries: () => [],
        manuallyDeleteManagedEntries: async () => {},
        manuallyResetManagedEntries: async () => {},
        getManagedEntriesSnapshot: () => [],
        POPUP_TYPE: { DISPLAY: 1 },
        Popup: { show: { confirm: async () => true } },
        normalizeFieldValue,
        normalizeLorebookPosition: (v) => Number(v),
        normalizeLorebookRole: (v) => Number(v),
        normalizeProvider: (v) => getSearchProviderDefinition(v).id,
        normalizeWhitespace: (x) => String(x ?? '').trim(),
        saveSettingsDebounced,
        showRunPanel: jest.fn(),
        syncSharedLorebookForCurrentChat: (...args) => syncSharedLorebookForCurrentChat(...args),
        syncSharedLorebookForLoadedChat: async () => {},
        world_info_position: POSITIONS,
    });
    ui.ensureUi();

    const makeRegistry = () => ({
        getSettingsDefs: ({ withQuickTiers = false } = {}) => (!withQuickTiers || capturedDef?.quickTiers ? [capturedDef] : []),
        getSettingsDef: (id) => (id === capturedDef?.id ? capturedDef : null),
    });

    return {
        ui,
        def: capturedDef,
        settings,
        liveContext,
        saveSettings,
        saveSettingsDebounced,
        workbenchOpen,
        makeRegistry,
        setSaveSettings(fn) { saveSettings = fn; },
        setSyncSharedLorebook(fn) { syncSharedLorebookForCurrentChat = fn; },
        cleanup() {
            ui.destroy?.();
            globalThis.Luker = prevLuker;
            document.body.innerHTML = '';
        },
    };
}

describe('search-tools quickTiers adapter', () => {
    let cleanupFn = null;

    afterEach(() => {
        cleanupFn?.();
        cleanupFn = null;
        jest.restoreAllMocks();
    });

    test('passes validateSettingsDef & validateWorkbenchHooks with 3 real-provider tiers and zero DOM queries during tier operations', async () => {
        expect(typeof createSearchToolsQuickTiers).toBe('function');
        expect(typeof wasSearchConfiguredAtStartup).toBe('function');

        const harness = setupSearchToolsHarness();
        cleanupFn = harness.cleanup;
        const { def } = harness;

        expect(validateSettingsDef(def)).toEqual({ ok: true, errors: [] });
        expect(validateWorkbenchHooks(def.hooks)).toEqual([]);

        const choices = listQuickTierChoices(def).map(c => c.value);
        expect(choices).toEqual(['off', 'free-auto', 'pro-key']);
        expect(choices).not.toContain('auto-current');
        expect(choices).not.toContain('wikipedia');

        document.body.innerHTML = '';
        const qsSpy = jest.spyOn(document, 'querySelector');
        const qsaSpy = jest.spyOn(document, 'querySelectorAll');
        const byIdSpy = jest.spyOn(document, 'getElementById');
        expect(detectQuickTier(def)).toBe('off');
        expect(describeQuickTiers(def).tierId).toBe('off');
        await applyQuickTier(def, 'free-auto');
        expect(detectQuickTier(def)).toBe('free-auto');
        expect(qsSpy).not.toHaveBeenCalled();
        expect(qsaSpy).not.toHaveBeenCalled();
        expect(byIdSpy).not.toHaveBeenCalled();
    });

    test('all 3 tiers round-trip cleanly across every transition pair, off disables preRequestEnabled, and hooks.wasConfiguredAtStartup checks enabled || preRequestEnabled', async () => {
        const harness = setupSearchToolsHarness({
            settings: makeBaseSettings({ enabled: false, preRequestEnabled: false, provider: 'ddg' }),
        });
        cleanupFn = harness.cleanup;
        const { def, settings } = harness;

        expect(def.hooks.wasConfiguredAtStartup()).toBe(false);
        expect(moduleNeedsFunctionCalling(def)).toBe(false);

        settings.enabled = true;
        expect(def.hooks.wasConfiguredAtStartup()).toBe(true);
        settings.enabled = false;
        settings.preRequestEnabled = true;
        expect(def.hooks.wasConfiguredAtStartup()).toBe(true);
        expect(moduleNeedsFunctionCalling(def)).toBe(false);
        expect(detectQuickTier(def)).toBe('');

        await applyQuickTier(def, 'off');
        expect(settings.enabled).toBe(false);
        expect(settings.preRequestEnabled).toBe(false);
        expect(detectQuickTier(def)).toBe('off');
        expect(def.hooks.wasConfiguredAtStartup()).toBe(false);

        const ids = def.quickTiers.tiers.map(t => t.id);
        for (const from of ids) {
            for (const to of ids) {
                await applyQuickTier(def, from);
                expect(detectQuickTier(def)).toBe(from);
                await applyQuickTier(def, to);
                expect(detectQuickTier(def)).toBe(to);
                const validIds = new Set(SEARCH_PROVIDERS.map(p => p.id));
                expect(validIds.has(settings.provider)).toBe(true);
            }
        }
    });

    test('free-auto keeps ddg or configured searxng (baseUrl set) and falls back to ddg otherwise', async () => {
        const harness = setupSearchToolsHarness({
            settings: makeBaseSettings({ enabled: false, provider: 'tavily' }),
        });
        cleanupFn = harness.cleanup;
        const { def, settings } = harness;

        await applyQuickTier(def, 'free-auto');
        expect(settings.enabled).toBe(true);
        expect(settings.provider).toBe('ddg');
        expect(detectQuickTier(def)).toBe('free-auto');
        expect(moduleNeedsFunctionCalling(def)).toBe(true);

        // Configured searxng is preserved
        settings.provider = 'searxng';
        settings.providers.searxng.baseUrl = 'https://search.example.org';
        await applyQuickTier(def, 'off');
        await applyQuickTier(def, 'free-auto');
        expect(settings.enabled).toBe(true);
        expect(settings.provider).toBe('searxng');
        expect(detectQuickTier(def)).toBe('free-auto');

        // Unconfigured searxng (empty/whitespace baseUrl) switches to ddg and detects as '' when manually active
        settings.providers.searxng.baseUrl = '   ';
        expect(detectQuickTier(def)).toBe('');
        expect(moduleAlerts('search-tools', harness.makeRegistry()).map(a => a.id)).toContain('missing-searxng-url');

        await applyQuickTier(def, 'free-auto');
        expect(settings.provider).toBe('ddg');
        expect(detectQuickTier(def)).toBe('free-auto');
    });

    test('pro-key prefers an already-keyed provider from ctx.secrets.state and otherwise switches to tavily with a missing-key alert', async () => {
        const harness = setupSearchToolsHarness({
            settings: makeBaseSettings({ enabled: false, provider: 'ddg' }),
            secretsState: { api_key_brave_search: [{ id: 'k1', active: true }] },
        });
        cleanupFn = harness.cleanup;
        const { def, settings, liveContext, workbenchOpen, makeRegistry } = harness;

        // Picks brave when it has a configured secret
        await applyQuickTier(def, 'pro-key');
        expect(settings.enabled).toBe(true);
        expect(settings.provider).toBe('brave');
        expect(detectQuickTier(def)).toBe('pro-key');
        expect(moduleAlerts('search-tools', makeRegistry())).toEqual([]);

        // Preserves current keyed provider when it already has a secret
        liveContext.secrets.state.api_key_exa = 'sk-exa-live';
        settings.provider = 'exa';
        await applyQuickTier(def, 'off');
        await applyQuickTier(def, 'pro-key');
        expect(settings.provider).toBe('exa');
        expect(detectQuickTier(def)).toBe('pro-key');

        // Zero keyed secrets (including empty array []) -> switches to tavily + missing-key alert
        delete liveContext.secrets.state.api_key_brave_search;
        delete liveContext.secrets.state.api_key_exa;
        liveContext.secrets.state.api_key_serper = [];
        settings.provider = 'ddg';
        await applyQuickTier(def, 'pro-key');
        expect(settings.enabled).toBe(true);
        expect(settings.provider).toBe('tavily');
        expect(detectQuickTier(def)).toBe('pro-key');

        const alerts = moduleAlerts('search-tools', makeRegistry());
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toMatchObject({
            id: 'missing-api-key',
            tone: 'warn',
        });
        expect(alerts[0].text).toContain('Tavily');
        expect(typeof alerts[0].action?.run).toBe('function');
        await alerts[0].action.run();
        expect(workbenchOpen).toHaveBeenCalledWith({
            page: 'plugins',
            settings: 'search-tools',
            chrome: 'focused',
        });
    });

    test('capture() / restore() round-trips { enabled, preRequestEnabled, provider } directly and via Workbench modules.js', async () => {
        const harness = setupSearchToolsHarness({
            settings: makeBaseSettings({
                enabled: false,
                preRequestEnabled: true,
                provider: 'searxng',
            }),
        });
        cleanupFn = harness.cleanup;
        const { def, settings, liveContext, makeRegistry } = harness;
        settings.providers.searxng.baseUrl = 'https://searx.local';
        const registry = makeRegistry();

        const directSnap = def.quickTiers.capture(def.store, { owner: 'global' });
        expect(directSnap).toEqual({
            enabled: false,
            preRequestEnabled: true,
            provider: 'searxng',
        });

        await applyQuickTier(def, 'off');
        expect(settings.enabled).toBe(false);
        expect(settings.preRequestEnabled).toBe(false);

        await def.quickTiers.restore(def.store, directSnap);
        expect(settings.enabled).toBe(false);
        expect(settings.preRequestEnabled).toBe(true);
        expect(settings.provider).toBe('searxng');

        // Workbench captureModules / diffCaptures / revertChanges
        const wbBefore = captureModules(liveContext, { modules: ['search-tools'], owner: 'global', registry, core: false });
        await applyQuickTier(def, 'pro-key');
        expect(settings.enabled).toBe(true);
        expect(settings.provider).toBe('tavily');

        const wbAfter = captureModules(liveContext, { modules: ['search-tools'], owner: 'global', registry, core: false });
        const changes = diffCaptures(wbBefore, wbAfter);
        expect(changes.length).toBeGreaterThan(0);

        await revertChanges(liveContext, changes, { registry });
        expect(settings.enabled).toBe(false);
        expect(settings.preRequestEnabled).toBe(true);
        expect(settings.provider).toBe('searxng');
    });

    test('atomic persistence rollback on saveSettings() errors and accurate check()', async () => {
        const harness = setupSearchToolsHarness({
            settings: makeBaseSettings({ enabled: false, preRequestEnabled: true, provider: 'ddg' }),
        });
        cleanupFn = harness.cleanup;
        const { def, settings, setSaveSettings, liveContext } = harness;

        expect(def.quickTiers.check(def.store)).toEqual({ ok: true, missing: [] });

        // Rejecting saveSettings rolls back all mutations on apply()
        setSaveSettings(jest.fn(async () => { throw new Error('disk full'); }));
        await expect(applyQuickTier(def, 'pro-key')).rejects.toThrow('disk full');
        expect(settings.enabled).toBe(false);
        expect(settings.preRequestEnabled).toBe(true);
        expect(settings.provider).toBe('ddg');

        // { ok: false, status: 'error' } rolls back on restore()
        setSaveSettings(jest.fn(async () => ({ ok: false, status: 'error', error: 'quota exceeded' })));
        await expect(def.quickTiers.restore(def.store, {
            enabled: true,
            preRequestEnabled: false,
            provider: 'tavily',
        })).rejects.toThrow('quota exceeded');
        expect(settings.enabled).toBe(false);
        expect(settings.preRequestEnabled).toBe(true);
        expect(settings.provider).toBe('ddg');

        // { ok: false, status: 'deferred' } is treated as non-fatal
        setSaveSettings(jest.fn(async () => ({ ok: false, status: 'deferred' })));
        await expect(applyQuickTier(def, 'off')).resolves.toBe(true);
        expect(settings.enabled).toBe(false);
        expect(settings.preRequestEnabled).toBe(false);

        // check() reports missing when settings object is absent
        liveContext.extensionSettings.search_tools = null;
        expect(def.quickTiers.check(def.store)).toEqual({ ok: false, missing: ['search_tools'] });
        expect(describeQuickTiers(def).enabled).toBe(false);
    });

    test('describeQuickTiers reports accurate tier status and localized labels through real search-tools i18n', async () => {
        const harness = setupSearchToolsHarness({
            settings: makeBaseSettings({ enabled: false, preRequestEnabled: false, provider: 'ddg' }),
        });
        cleanupFn = harness.cleanup;
        const { def, liveContext } = harness;

        expect(describeQuickTiers(def)).toMatchObject({ tierId: 'off', enabled: false, statusText: 'Off' });
        await applyQuickTier(def, 'free-auto');
        expect(describeQuickTiers(def)).toMatchObject({ tierId: 'free-auto', enabled: true });
        expect(describeQuickTiers(def).statusText).toContain('DuckDuckGo');

        await applyQuickTier(def, 'pro-key');
        expect(describeQuickTiers(def)).toMatchObject({ tierId: 'pro-key', enabled: true });
        expect(describeQuickTiers(def).statusText).toContain('Tavily');
        expect(describeQuickTiers(def).statusText).toContain('API key not configured');

        for (const locale of ['zh-CN', 'zh-TW']) {
            liveContext.getCurrentLocale = () => locale;
            const localizedAdapter = createSearchToolsQuickTiers({
                getContext: () => liveContext,
                getSettings: () => harness.settings,
                hasConfiguredSecret: () => false,
                i18n: realSearchI18n,
                i18nFormat: realSearchI18nFormat,
                syncSharedLorebookForCurrentChat: async () => {},
            });
            expect(localizedAdapter.label().length).toBeGreaterThan(0);
            expect(localizedAdapter.help().length).toBeGreaterThan(0);
            expect(localizedAdapter.openLabel().length).toBeGreaterThan(0);
            for (const tier of localizedAdapter.tiers) {
                expect(tier.label().length).toBeGreaterThan(0);
                expect(tier.status().length).toBeGreaterThan(0);
            }
            const alerts = localizedAdapter.alerts(def.store);
            expect(alerts.length).toBeGreaterThan(0);
            expect(alerts[0].text().length).toBeGreaterThan(0);
        }
    });

    test('off invokes syncSharedLorebookForCurrentChat at most once after saveSettings, and persistence/sync failures roll back both settings and lorebook selection consistently', async () => {
        const events = [];
        let lorebookSelected = true;
        const syncSpy = jest.fn(async (ctx) => {
            const st = ctx.extensionSettings.search_tools;
            events.push(`sync:${Boolean(st.enabled)}:${Boolean(st.preRequestEnabled)}`);
            lorebookSelected = Boolean(st.enabled || st.preRequestEnabled);
        });
        const saveSpy = jest.fn(async () => {
            events.push(`save:${Boolean(settings.enabled)}:${Boolean(settings.preRequestEnabled)}`);
            return { ok: true, status: 'saved' };
        });

        const harness = setupSearchToolsHarness({
            settings: makeBaseSettings({ enabled: true, preRequestEnabled: true, provider: 'tavily' }),
            saveSettings: saveSpy,
            syncSharedLorebookForCurrentChat: syncSpy,
        });
        cleanupFn = harness.cleanup;
        const { def, settings, saveSettingsDebounced, setSaveSettings, setSyncSharedLorebook } = harness;

        // 1. Applying 'off' when both switches were true runs saveSettings once, then syncSharedLorebookForCurrentChat ONCE
        await applyQuickTier(def, 'off');
        expect(syncSpy).toHaveBeenCalledTimes(1);
        expect(saveSpy).toHaveBeenCalledTimes(1);
        expect(saveSettingsDebounced).not.toHaveBeenCalled();
        expect(events).toEqual(['save:false:false', 'sync:false:false']);
        expect(lorebookSelected).toBe(false);

        // 2. When saveSettings fails during 'off', syncSharedLorebookForCurrentChat is not called and lorebook remains untouched
        settings.enabled = true;
        settings.preRequestEnabled = true;
        lorebookSelected = true;
        syncSpy.mockClear();
        setSaveSettings(jest.fn(async () => { throw new Error('disk full'); }));

        await expect(applyQuickTier(def, 'off')).rejects.toThrow('disk full');
        expect(syncSpy).not.toHaveBeenCalled();
        expect(settings.enabled).toBe(true);
        expect(settings.preRequestEnabled).toBe(true);
        expect(lorebookSelected).toBe(true);

        // 3. When saveSettings succeeds but syncSharedLorebookForCurrentChat throws after flipping selection, rollback re-persists and re-syncs lorebook back
        const rePersistSpy = jest.fn(async () => ({ ok: true, status: 'saved' }));
        setSaveSettings(rePersistSpy);
        let failOnce = true;
        const flakySyncSpy = jest.fn(async (ctx) => {
            const st = ctx.extensionSettings.search_tools;
            lorebookSelected = Boolean(st.enabled || st.preRequestEnabled);
            if (failOnce) {
                failOnce = false;
                throw new Error('lorebook selection save failed');
            }
        });
        setSyncSharedLorebook(flakySyncSpy);

        await expect(applyQuickTier(def, 'off')).rejects.toThrow('lorebook selection save failed');
        expect(settings.enabled).toBe(true);
        expect(settings.preRequestEnabled).toBe(true);
        expect(rePersistSpy).toHaveBeenCalledTimes(2);
        expect(flakySyncSpy).toHaveBeenCalledTimes(2);
        expect(lorebookSelected).toBe(true);
    });

    test('restore() guards non-object patches and maps undefined fields to defaults through the normal write/sync path', async () => {
        const syncSpy = jest.fn(async () => {});
        const saveSpy = jest.fn(async () => ({ ok: true, status: 'saved' }));
        const harness = setupSearchToolsHarness({
            settings: makeBaseSettings({ enabled: true, preRequestEnabled: true, provider: 'tavily' }),
            saveSettings: saveSpy,
            syncSharedLorebookForCurrentChat: syncSpy,
        });
        cleanupFn = harness.cleanup;
        const { def, settings } = harness;

        await expect(def.quickTiers.restore(def.store, null)).resolves.toBeUndefined();
        await expect(def.quickTiers.restore(def.store, undefined)).resolves.toBeUndefined();
        await expect(def.quickTiers.restore(def.store, 'invalid')).resolves.toBeUndefined();
        expect(saveSpy).not.toHaveBeenCalled();
        expect(syncSpy).not.toHaveBeenCalled();
        expect(settings.enabled).toBe(true);
        expect(settings.preRequestEnabled).toBe(true);
        expect(settings.provider).toBe('tavily');

        const setCalls = [];
        const spyStore = {
            get: (path) => def.store.get(path),
            set: (path, value) => {
                setCalls.push([path, value]);
                return def.store.set(path, value);
            },
            subscribe: (fn) => def.store.subscribe(fn),
        };
        await def.quickTiers.restore(spyStore, {
            enabled: undefined,
            preRequestEnabled: undefined,
            provider: undefined,
        });
        expect(settings.enabled).toBe(false);
        expect(settings.preRequestEnabled).toBe(false);
        expect(settings.provider).toBe('ddg');
        expect(setCalls).toEqual([
            ['provider', 'ddg'],
            ['enabled', false],
            ['preRequestEnabled', false],
        ]);
        expect(saveSpy).toHaveBeenCalledTimes(1);
        expect(syncSpy).toHaveBeenCalledTimes(1);
    });
});
