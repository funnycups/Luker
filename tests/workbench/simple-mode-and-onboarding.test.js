/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
} from '../util/browser-module-context.js';
import {
    SETTINGS_ONBOARDING_IDS,
    isOnboardingCompleted,
    persistOnboardingCompleted,
} from '../../public/scripts/lib/settings-onboarding-state.js';
import { detectQuickTier } from '../../public/scripts/lens-shared/settings-schema/core.js';

installDomReadyJQuery();

const EXT = fileURLToPath(new URL('../../public/scripts/extensions/', import.meta.url));
const POPUP_MOD = fileURLToPath(new URL('../../public/scripts/popup.js', import.meta.url));
const WORKBENCH_MOD = fileURLToPath(new URL('../../public/scripts/extensions/workbench/', import.meta.url));

jest.unstable_mockModule(`${EXT}orchestrator/lens/index.js`, () => ({
    createOrchWorkspace: () => ({ id: 'orch', title: 'Orchestration', mount: () => ({ destroy() {} }) }),
}));
jest.unstable_mockModule(`${EXT}connection-manager/profile-resolver.js`, () => ({
    getChatCompletionConnectionProfiles: () => [],
}));
jest.unstable_mockModule(POPUP_MOD, () => ({
    Popup: class {},
    callGenericPopup: async () => null,
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
}));

const extensionRegistry = createExtensionRegistry();
const eventListeners = new Map();

const state = {
    extensionSettings: {},
    chatCompletionSettings: {},
    powerUserSettings: { luker_onboarding_completed: [] },
    characters: [],
    characterId: -1,
    groupId: null,
    chat: [],
    chatMetadata: {},
    secretsState: {},
    firstRunAtBoot: false,
    apiState: {
        selectedProfileId: 'prof-1',
        auxiliaryProfile: 'Aux Model',
        auxiliaryPreset: '',
        profiles: [
            { id: 'prof-1', name: 'Main Model', mode: 'cc', api: 'openai', source: 'openai', model: 'gpt-4o', hasSecret: true, isMain: true, isAuxiliary: false },
            { id: 'prof-2', name: 'Aux Model', mode: 'cc', api: 'openai', source: 'openai', model: 'gpt-4o-mini', hasSecret: true, isMain: false, isAuxiliary: true },
        ],
        embedProfiles: [],
        rerankProfiles: [],
    },
    saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
    saveSettingsDebounced: jest.fn(),
    writeExtensionField: null,
};

let activeWbRegistry = null;

const activeCtx = {
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    get extensionSettings() { return state.extensionSettings; },
    get chatCompletionSettings() { return state.chatCompletionSettings; },
    get powerUserSettings() { return state.powerUserSettings; },
    get characters() { return state.characters; },
    get characterId() { return state.characterId; },
    get groupId() { return state.groupId; },
    get chat() { return state.chat; },
    get chatMetadata() { return state.chatMetadata; },
    currentUser: { handle: 'default-user' },
    settingsReady: true,
    accountsEnabled: false,
    wasFirstRunAtBoot: () => state.firstRunAtBoot,
    getCurrentChatId: () => 'chat-1',
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'alice.png', file_name: 'chat-1' }),
    saveSettings: (...args) => state.saveSettings(...args),
    saveSettingsDebounced: (...args) => state.saveSettingsDebounced(...args),
    completeOnboardingPrompt: (id) => persistOnboardingCompleted({
        getPowerUser: () => state.powerUserSettings,
        id,
        saveSettings: (...args) => state.saveSettings(...args),
    }),
    writeExtensionField: (...args) => (state.writeExtensionField ? state.writeExtensionField(...args) : true),
    download: () => {},
    getFileText: async () => '',
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
    secrets: { get state() { return state.secretsState; } },
    worldInfoEntry: {
        template: () => ({}),
        setGlobalSelection: async () => false,
    },
    regex: {
        SCRIPT_TYPES: {},
        placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
        registerManagedRegexProvider: () => ({ setScripts: () => {}, unregister: () => {} }),
        registerRegexProvider: () => ({ refresh: () => {}, unregister: () => {} }),
        getScripts: () => [],
        getScriptsByType: () => [],
    },
    connectionProfiles: {
        list: () => [],
        embedding: { upsert: () => null },
        rerank: { upsert: () => null },
    },
    presets: {
        builtins: { resolvePluginPreset: (v) => String(v || '') },
        getLive: () => null,
    },
    getPresetManager: () => ({ getAllPresets: () => ['Default'] }),
    skills: { list: async () => [] },
    addLocaleData: () => {},
    translate: (k) => String(k ?? ''),
    getCurrentLocale: () => 'en',
    registerExtensionApi: extensionRegistry.registerExtensionApi,
    getExtensionApi: (name) => {
        if (name === 'workbench') {
            return activeWbRegistry
                ? {
                    apiVersion: 1,
                    registerSettings: (def) => activeWbRegistry.registerSettings(def),
                    registerWorkspace: (def) => activeWbRegistry.registerWorkspace(def),
                    registerIterateTarget: (def) => activeWbRegistry.registerIterateTarget(def),
                    registerAskProvider: (def) => activeWbRegistry.registerAskProvider(def),
                    registerSuggestRuleProvider: (def) => activeWbRegistry.registerSuggestRuleProvider(def),
                    notify: () => activeWbRegistry.notify(),
                    open: (opts) => activeWbRegistry.open(opts),
                }
                : null;
        }
        if (name === 'connection-manager') {
            return {
                getState: () => state.apiState,
                getQuickProviderCatalog: () => [],
            };
        }
        return extensionRegistry.getExtensionApi(name);
    },
    eventSource: {
        on(evt, fn) {
            if (!eventListeners.has(evt)) eventListeners.set(evt, new Set());
            eventListeners.get(evt).add(fn);
        },
        off(evt, fn) { eventListeners.get(evt)?.delete(fn); },
        removeListener(evt, fn) { eventListeners.get(evt)?.delete(fn); },
        emit(evt, ...args) { for (const fn of [...(eventListeners.get(evt) || [])]) fn(...args); },
    },
    eventTypes: {
        APP_READY: 'app_ready',
        SETTINGS_UPDATED: 'settings_updated',
        CHAT_CHANGED: 'chat_changed',
        CHARACTER_PAGE_LOADED: 'character_page_loaded',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    },
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
        yaml: {},
    },
};

installBrowserModuleContext(() => activeCtx);

const { createWorkbenchRegistry } = await import(`${WORKBENCH_MOD}registry.js`);
const { mountWorkbench } = await import(`${WORKBENCH_MOD}app.js`);
const { createLukerSource, historyStorage, readSettings } = await import(`${WORKBENCH_MOD}source-luker.js`);
const { createHistory } = await import(`${WORKBENCH_MOD}model/history.js`);
const { createHistoryPage } = await import(`${WORKBENCH_MOD}pages/history.js`);
const { createSettingsPage } = await import(`${WORKBENCH_MOD}pages/settings.js`);
const { createSimpleHomePage } = await import(`${WORKBENCH_MOD}pages/simple-home.js`);
const {
    SIMPLE_PRESET_BUNDLES,
    DEFAULT_RECOMMENDED_BUNDLE_ID,
    WORKBENCH_MODULES_UNDO_KIND,
    matchSimplePresetBundle,
    applySimplePresetBundle,
    applyQuickModuleChange,
    checkSimpleSetupHealth,
    createWorkbenchModulesUndoHandler,
} = await import(`${WORKBENCH_MOD}simple-presets.js`);
const { createQuickSetupPrompt } = await import(`${WORKBENCH_MOD}model/quick-setup-modal.js`);

const mgMainMod = await import(`${EXT}memory-graph/main.js`);
const mgAdvMod = await import(`${EXT}memory-graph/config-iteration/advanced-settings.js`);
const mgOverridesMod = await import(`${EXT}memory-graph/character-overrides.js`);
const mgSettingsDefMod = await import(`${EXT}memory-graph/settings-def.js`);
const orchDefaultsMod = await import(`${EXT}orchestrator/defaults.js`);
const orchPresetLibMod = await import(`${EXT}orchestrator/preset-library.js`);
const orchSkillMod = await import(`${EXT}orchestrator/skill-resolution.js`);
const { ORCHESTRATOR_SETTINGS_DEF } = await import(`${EXT}orchestrator/settings-def.js`);
const searchProvidersMod = await import(`${EXT}search-tools/providers.js`);
const { createSearchToolsSettingsUi } = await import(`${EXT}search-tools/settings-ui.js`);
const { initSettingsUi: initSdSettingsUi } = await import(`${EXT}stable-diffusion/illustration/settings-ui.js`);

const { defaultSettings: mgDefaults, getDefaultNodeTypeSchema, getSettings: getMgSettings, normalizeNodeTypeSchema } = mgMainMod;
const { normalizeAdvancedSettings } = mgAdvMod;
const { configure: configureMgOverrides } = mgOverridesMod;
const { MEMORY_SETTINGS_DEF } = mgSettingsDefMod;
const { defaultSettings: orchDefaults } = orchDefaultsMod;
const { migrateGlobalLegacyToLibraries } = orchPresetLibMod;
const { invalidateSkillInventory } = orchSkillMod;
const { SEARCH_PROVIDERS, getSearchProviderDefinition, normalizeFieldValue, normalizeProviderConfig } = searchProvidersMod;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function registerAllQuickExtensions(registry, { includeSd = true } = {}) {
    activeWbRegistry = registry;
    const unregs = [];
    const hMg = registry.registerSettings(MEMORY_SETTINGS_DEF);
    const hOrch = registry.registerSettings(ORCHESTRATOR_SETTINGS_DEF);

    const searchUi = createSearchToolsSettingsUi({
        DEFAULT_SETTINGS: state.extensionSettings.search_tools,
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
        extension_prompt_roles: activeCtx.constants.promptRoles,
        getAvailableSearchProviders: () => SEARCH_PROVIDERS,
        getConnectionProfileOptions: () => '',
        getContext: () => activeCtx,
        getOpenAIPresetOptions: () => '',
        getProviderDefinition: getSearchProviderDefinition,
        getProviderSettings: (st, id) => normalizeProviderConfig(id || st.provider, st.providers?.[id || st.provider]),
        getSettings: () => state.extensionSettings.search_tools,
        hasConfiguredSecret: (key) => Boolean(state.secretsState?.[key]?.length || state.secretsState?.[key]),
        i18n: (x) => String(x ?? ''),
        i18nFormat: (k, ...vals) => String(k ?? '').replace(/\$\{(\d+)\}/g, (_, i) => String(vals[Number(i)] ?? '')),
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
        runSettingsBatch: (fn) => fn(),
        saveSettingsDebounced: (...args) => activeCtx.saveSettingsDebounced?.(...args),
        showRunPanel: () => {},
        syncSharedLorebookForCurrentChat: async () => {},
        syncSharedLorebookForLoadedChat: async () => {},
        world_info_position: activeCtx.constants.wiPosition,
    });
    searchUi.ensureUi();

    const sdUi = includeSd
        ? initSdSettingsUi({
            context: () => activeCtx,
            settings: state.extensionSettings.sd.illustration,
            sdSettings: () => state.extensionSettings.sd,
            saveSettings: () => activeCtx.saveSettingsDebounced?.(),
            currentPreset: () => state.extensionSettings.sd.illustration.presets[0] || null,
            onEnabledChange: () => {},
            onFunctionToolChanged: () => {},
        })
        : null;

    unregs.push(
        () => hMg?.unregister?.(),
        () => hOrch?.unregister?.(),
        () => searchUi.destroy?.(),
        () => sdUi?.destroy?.(),
    );
    return () => {
        for (const fn of unregs) fn();
    };
}

function replaceInPlace(target, next) {
    for (const k of Object.keys(target)) {
        delete target[k];
    }
    Object.assign(target, next);
}

function seedFreshSettings({
    workbench = undefined,
    firstRun = false,
    onboardingCompleted = [],
    functionCalling = false,
} = {}) {
    state.firstRunAtBoot = firstRun;
    replaceInPlace(state.powerUserSettings, { luker_onboarding_completed: [...onboardingCompleted] });
    replaceInPlace(state.chatCompletionSettings, {
        chat_completion_source: 'custom',
        function_calling: functionCalling,
    });
    replaceInPlace(state.secretsState, {});

    const orch = structuredClone(orchDefaults);
    migrateGlobalLegacyToLibraries(orch);

    replaceInPlace(state.extensionSettings, {
        disabledExtensions: [],
        memory_graph: {
            ...structuredClone(mgDefaults),
            nodeTypeSchema: getDefaultNodeTypeSchema(),
            enabled: false,
        },
        orchestrator: {
            ...orch,
            enabled: false,
        },
        search_tools: {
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
        },
        sd: {
            interactive_mode: false,
            function_tool: false,
            illustration: {
                enabled: false,
                autoGenerate: false,
                currentPresetId: 'p1',
                presets: [{ id: 'p1', name: 'Default Illustration', illustrationPrompt: 'prompt', studioPrompt: 'studio', llm: {}, explorationLlm: {} }],
                pendingCharacterDesignPrompts: [],
            },
        },
    });
    if (workbench !== undefined) {
        state.extensionSettings.workbench = workbench;
    }
    state.saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' }));
    state.saveSettingsDebounced = jest.fn();

    configureMgOverrides({
        MODULE_NAME: 'memory_graph',
        defaultSettings: mgDefaults,
        normalizeNodeTypeSchema,
        normalizeAdvancedSettings,
        getSettings: getMgSettings,
    });
    invalidateSkillInventory();
}

let cleanupExt = null;
let wbHandle = null;

beforeAll(() => {
    globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));
    if (!globalThis.CSS) globalThis.CSS = {};
    if (typeof globalThis.CSS.escape !== 'function') {
        globalThis.CSS.escape = (s) => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, c => `\\${c}`);
    }
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    }
});

beforeEach(() => {
    document.body.innerHTML = '<div id="extensions_settings2"></div><div id="sd_container"></div>';
    document.head.innerHTML = '';
    localStorage.clear();
    eventListeners.clear();
    globalThis.toastr = { success: jest.fn(), warning: jest.fn(), error: jest.fn() };
});

afterEach(() => {
    wbHandle?.close?.();
    wbHandle = null;
    cleanupExt?.();
    cleanupExt = null;
    activeWbRegistry = null;
    delete globalThis.toastr;
    jest.restoreAllMocks();
});

describe('Workbench Simple mode, scenario bundles, history undo & Quick Setup onboarding', () => {
    test('1. Mode resolution: explicit saved mode wins, firstRunAtBoot defaults to simple, returning unset defaults to advanced', () => {
        const reg = createWorkbenchRegistry();

        // Explicit simple/advanced always takes precedence over boot flag
        seedFreshSettings({ workbench: { uiMode: 'simple' }, firstRun: false });
        expect(reg.getUiMode(activeCtx)).toBe('simple');
        expect(readSettings(activeCtx).uiMode).toBe('simple');

        seedFreshSettings({ workbench: { uiMode: 'advanced' }, firstRun: true });
        expect(reg.getUiMode(activeCtx)).toBe('advanced');
        expect(readSettings(activeCtx).uiMode).toBe('advanced');

        // Unset workbench.uiMode checks wasFirstRunAtBoot()
        seedFreshSettings({ workbench: undefined, firstRun: true });
        expect(reg.getUiMode(activeCtx)).toBe('simple');
        expect(readSettings(activeCtx).uiMode).toBe('simple');

        seedFreshSettings({ workbench: undefined, firstRun: false });
        expect(reg.getUiMode(activeCtx)).toBe('advanced');
        expect(readSettings(activeCtx).uiMode).toBe('advanced');
    });

    test('2. Review Focus #1: switching simple <-> advanced writes ONLY workbench.uiMode, preserves custom settings, and shows Custom configuration', async () => {
        seedFreshSettings({ workbench: { uiMode: 'advanced', rules: { keepMe: false } }, firstRun: false });
        const reg = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(reg);

        // Customize all 4 extensions into non-bundle states
        state.extensionSettings.memory_graph.enabled = true;
        state.extensionSettings.memory_graph.updateEvery = 7;
        state.extensionSettings.memory_graph.llmVisibleRecentMessages = 2;
        state.extensionSettings.orchestrator.enabled = true;
        state.extensionSettings.orchestrator.executionMode = 'single';
        state.extensionSettings.search_tools.enabled = true;
        state.extensionSettings.search_tools.provider = 'searxng';
        state.extensionSettings.search_tools.providers.searxng.baseUrl = 'https://search.example.org';
        state.extensionSettings.sd.interactive_mode = true;
        state.extensionSettings.sd.illustration.enabled = true;
        state.extensionSettings.sd.illustration.autoGenerate = true;

        expect(matchSimplePresetBundle(reg)).toBe('');

        wbHandle = mountWorkbench({
            registry: reg,
            source: createLukerSource(reg),
            container: document.body,
        });
        await flush();

        // Snapshot after mount so one-time legacy AI key migration during
        // initial settings read is not confused with a mode-switch write.
        const customSnapshot = structuredClone({
            memory_graph: state.extensionSettings.memory_graph,
            orchestrator: state.extensionSettings.orchestrator,
            search_tools: state.extensionSettings.search_tools,
            sd: state.extensionSettings.sd,
            chatCompletionSettings: state.chatCompletionSettings,
            rules: state.extensionSettings.workbench.rules,
        });

        // Switch to Simple mode via setUiMode
        await reg.setUiMode('simple', activeCtx);
        await flush();

        expect(state.extensionSettings.workbench.uiMode).toBe('simple');
        expect(state.saveSettings).toHaveBeenCalled();

        const layer = document.querySelector('.wbench');
        expect(layer.getAttribute('data-ui-mode')).toBe('simple');
        expect(layer.textContent).toContain('Custom configuration');

        // Nothing except workbench.uiMode changed
        expect(state.extensionSettings.memory_graph).toEqual(customSnapshot.memory_graph);
        expect(state.extensionSettings.orchestrator).toEqual(customSnapshot.orchestrator);
        expect(state.extensionSettings.search_tools).toEqual(customSnapshot.search_tools);
        expect(state.extensionSettings.sd).toEqual(customSnapshot.sd);
        expect(state.chatCompletionSettings).toEqual(customSnapshot.chatCompletionSettings);
        expect(state.extensionSettings.workbench.rules).toEqual(customSnapshot.rules);

        // Switch back to Advanced mode
        await reg.setUiMode('advanced', activeCtx);
        await flush();

        expect(layer.getAttribute('data-ui-mode')).toBe('advanced');
        expect(state.extensionSettings.workbench.uiMode).toBe('advanced');
        expect(state.extensionSettings.memory_graph).toEqual(customSnapshot.memory_graph);
        expect(state.extensionSettings.orchestrator).toEqual(customSnapshot.orchestrator);
        expect(state.extensionSettings.search_tools).toEqual(customSnapshot.search_tools);
        expect(state.extensionSettings.sd).toEqual(customSnapshot.sd);
        expect(state.chatCompletionSettings).toEqual(customSnapshot.chatCompletionSettings);
        expect(state.extensionSettings.workbench.rules).toEqual(customSnapshot.rules);
    });

    test('3. Review Focus #2: First-Launch Quick Setup modal guards, Configure later makes zero mutations, Confirm applies & records durable undo', async () => {
        // A. Fresh user -> shouldPrompt() is true
        seedFreshSettings({ firstRun: true });
        const reg = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(reg);

        const prompt = createQuickSetupPrompt({
            getContext: () => activeCtx,
            getRegistry: () => reg,
            historyStorage: () => historyStorage(activeCtx),
        });
        expect(prompt.id).toBe(SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP);
        expect(prompt.shouldPrompt()).toBe(true);

        // B. Already completed -> false
        state.powerUserSettings.luker_onboarding_completed = [SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP];
        expect(prompt.shouldPrompt()).toBe(false);

        // C. Configured startup extension (e.g., search_tools enabled) -> false
        state.powerUserSettings.luker_onboarding_completed = [];
        state.extensionSettings.search_tools.enabled = true;
        expect(prompt.shouldPrompt()).toBe(false);

        // Reset search_tools, verify active non-off tier on SD -> false
        state.extensionSettings.search_tools.enabled = false;
        state.extensionSettings.sd.illustration.enabled = true;
        expect(prompt.shouldPrompt()).toBe(false);

        // Reset SD back to off -> true again; test Configure later persists workbench.uiMode='simple' on firstRun without touching other extensions
        state.extensionSettings.sd.illustration.enabled = false;
        expect(prompt.shouldPrompt()).toBe(true);

        const preDismissSettings = structuredClone(state.extensionSettings);
        const dismissRun = prompt.run();
        await flush();

        const modal = document.querySelector('.lw-onb-dialog');
        expect(modal).not.toBeNull();
        const laterBtn = [...modal.querySelectorAll('.lw-onb-foot button')].find(b => b.textContent.includes('Configure later'));
        expect(laterBtn).toBeDefined();
        laterBtn.click();

        await expect(dismissRun).resolves.toBe('dismissed');
        expect(isOnboardingCompleted(state.powerUserSettings, SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP)).toBe(true);
        expect(state.saveSettings).toHaveBeenCalledTimes(1);
        expect(state.extensionSettings.workbench).toEqual({ uiMode: 'simple' });
        const otherExtAfterDismiss = { ...state.extensionSettings };
        delete otherExtAfterDismiss.workbench;
        expect(otherExtAfterDismiss).toEqual(preDismissSettings);
        expect(prompt.shouldPrompt()).toBe(false);

        // D. Reset onboarding completion and test Confirm with selected bundle -> applies + marks completed + writes durable history even before Workbench opens
        state.powerUserSettings.luker_onboarding_completed = [];
        state.saveSettings.mockClear();

        const confirmRun = prompt.run();
        await flush();

        const modal2 = document.querySelector('.lw-onb-dialog');
        const illustratedCard = modal2.querySelector('.lw-onb-card[data-value="illustrated-story"]');
        expect(illustratedCard).not.toBeNull();
        illustratedCard.click();

        const confirmBtn = [...modal2.querySelectorAll('.lw-onb-foot button')].find(b => b.textContent.includes('Confirm'));
        expect(confirmBtn).toBeDefined();
        confirmBtn.click();

        await expect(confirmRun).resolves.toBe('confirmed');
        expect(matchSimplePresetBundle(reg)).toBe('illustrated-story');
        expect(isOnboardingCompleted(state.powerUserSettings, SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP)).toBe(true);
        expect(state.saveSettings).toHaveBeenCalled();

        // Mount Workbench afterwards (simulating user opening Workbench after startup onboarding) and verify durable Undo restores to pure off!
        wbHandle = mountWorkbench({
            registry: reg,
            source: createLukerSource(reg),
            container: document.body,
        });
        await flush();
        await wbHandle.open({ page: 'hist' });
        await flush();

        const undoBtn = [...document.querySelectorAll('.wb-hist-item button')].find(b => b.textContent.includes('Undo'));
        expect(undoBtn).toBeDefined();
        undoBtn.click();
        await flush();

        expect(matchSimplePresetBundle(reg)).toBe('pure-chat');
    });

    test('3b. First-run Simple mode persists across boot reloads for both Configure later and Confirm (and rolls back on failure)', async () => {
        // Path A: First-run user clicks Configure later -> persists workbench.uiMode='simple' -> survives localStorage clear & boot reload
        seedFreshSettings({ workbench: undefined, firstRun: true });
        const regA = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(regA);
        const promptA = createQuickSetupPrompt({
            getContext: () => activeCtx,
            getRegistry: () => regA,
            historyStorage: () => historyStorage(activeCtx),
        });
        const preDismiss = structuredClone(state.extensionSettings);

        // If dismiss persistence fails, workbench.uiMode rolls back cleanly
        state.saveSettings = jest.fn(async () => ({ ok: false, status: 'failed', error: 'Dismiss save boom' }));
        const failedDismissRun = promptA.run().catch(err => err);
        await flush();
        const modalFail = document.querySelector('.lw-onb-dialog');
        [...modalFail.querySelectorAll('.lw-onb-foot button')].find(b => b.textContent.includes('Configure later')).click();
        const caughtDismissErr = await failedDismissRun;
        expect(caughtDismissErr).toBeInstanceOf(Error);
        expect(state.extensionSettings.workbench).toBeUndefined();

        // Successful Configure later writes workbench.uiMode = 'simple' and preserves all other settings
        state.saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' }));
        state.powerUserSettings.luker_onboarding_completed = [];
        const runA = promptA.run();
        await flush();
        const modalA = document.querySelector('.lw-onb-dialog');
        const laterBtn = [...modalA.querySelectorAll('.lw-onb-foot button')].find(b => b.textContent.includes('Configure later'));
        laterBtn.click();
        await expect(runA).resolves.toBe('dismissed');
        expect(state.extensionSettings.workbench).toEqual({ uiMode: 'simple' });
        const restA = { ...state.extensionSettings };
        delete restA.workbench;
        expect(restA).toEqual(preDismiss);

        // Simulated reload with empty localStorage and firstRun=false -> still Simple mode from settings.json
        localStorage.clear();
        state.firstRunAtBoot = false;
        expect(regA.getUiMode(activeCtx)).toBe('simple');
        expect(readSettings(activeCtx).uiMode).toBe('simple');

        // Returning user (firstRun=false, unset uiMode) clicking Configure later does NOT pin uiMode='simple'
        seedFreshSettings({ workbench: undefined, firstRun: false });
        const promptReturning = createQuickSetupPrompt({
            getContext: () => activeCtx,
            getRegistry: () => regA,
            historyStorage: () => historyStorage(activeCtx),
        });
        const returningRun = promptReturning.run();
        await flush();
        const modalRet = document.querySelector('.lw-onb-dialog');
        [...modalRet.querySelectorAll('.lw-onb-foot button')].find(b => b.textContent.includes('Configure later')).click();
        await expect(returningRun).resolves.toBe('dismissed');
        expect(state.extensionSettings.workbench).toBeUndefined();

        // Explicit switch to Advanced persists uiMode and clears first-run local marker
        await regA.setUiMode('advanced', activeCtx);
        expect(state.extensionSettings.workbench.uiMode).toBe('advanced');
        expect(regA.getUiMode(activeCtx)).toBe('advanced');

        // Path B: First-run user confirms a bundle -> persists workbench.uiMode='simple' -> survives reload even with empty localStorage
        cleanupExt();
        cleanupExt = null;
        localStorage.clear();
        seedFreshSettings({ workbench: undefined, firstRun: true });
        const regB = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(regB);
        const promptB = createQuickSetupPrompt({
            getContext: () => activeCtx,
            getRegistry: () => regB,
            historyStorage: () => historyStorage(activeCtx),
        });

        // If completion fails, workbench.uiMode and bundle changes both roll back cleanly
        const failSpy = jest.fn(async () => ({ ok: false, status: 'failed', error: 'Onboarding save boom' }));
        const origSave = state.saveSettings;
        const runB = promptB.run();
        await flush();
        const modalB = document.querySelector('.lw-onb-dialog');
        const confirmBtn = [...modalB.querySelectorAll('.lw-onb-foot button')].find(b => b.textContent.includes('Confirm'));
        state.saveSettings = jest.fn(async () => {
            // Allow applySimplePresetBundle's persistSettings call, then fail completeOnboardingPrompt
            if (state.extensionSettings.memory_graph.enabled && state.extensionSettings.workbench?.uiMode === 'simple') {
                return failSpy();
            }
            return { ok: true, status: 'saved' };
        });
        confirmBtn.click();
        await flush();
        expect(failSpy).toHaveBeenCalled();
        expect(state.extensionSettings.workbench).toBeUndefined();
        expect(state.extensionSettings.memory_graph.enabled).toBe(false);

        // Now allow saveSettings and confirm again cleanly
        state.saveSettings = origSave;
        const confirmBtn2 = [...document.querySelectorAll('.lw-onb-dialog .lw-onb-foot button')].find(b => b.textContent.includes('Confirm'));
        confirmBtn2.click();
        await expect(runB).resolves.toBe('confirmed');
        expect(state.extensionSettings.workbench.uiMode).toBe('simple');

        // Clear localStorage and simulate fresh boot reload: still 'simple' from persisted settings
        localStorage.clear();
        state.firstRunAtBoot = false;
        expect(regB.getUiMode(activeCtx)).toBe('simple');
        expect(readSettings(activeCtx).uiMode).toBe('simple');
    });

    test('4. All 6 scenario bundles apply cleanly, enable function_calling, support atomic rollback & cross-reload workbench-modules-v1 undo', async () => {
        seedFreshSettings({ firstRun: true, functionCalling: false });
        const reg = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(reg);

        expect(DEFAULT_RECOMMENDED_BUNDLE_ID).toBe('long-story-memory');
        expect(SIMPLE_PRESET_BUNDLES.map(b => b.id)).toEqual([
            'long-story-memory',
            'statusbar-clean-memory',
            'pure-chat',
            'web-research',
            'illustrated-story',
            'all-in-director',
        ]);

        // Round-trip all 6 bundles cleanly
        await applySimplePresetBundle('statusbar-clean-memory', activeCtx, reg);
        expect(matchSimplePresetBundle(reg)).toBe('statusbar-clean-memory');

        await applySimplePresetBundle('long-story-memory', activeCtx, reg);
        expect(matchSimplePresetBundle(reg)).toBe('long-story-memory');

        await applySimplePresetBundle('web-research', activeCtx, reg);
        expect(matchSimplePresetBundle(reg)).toBe('web-research');
        expect(state.chatCompletionSettings.function_calling).toBe(true);

        await applySimplePresetBundle('illustrated-story', activeCtx, reg);
        expect(matchSimplePresetBundle(reg)).toBe('illustrated-story');

        await applySimplePresetBundle('pure-chat', activeCtx, reg);
        expect(matchSimplePresetBundle(reg)).toBe('pure-chat');

        // Apply all-in-director, record durable history, then test cross-reload Undo back to pure-chat
        state.chatCompletionSettings.function_calling = false;
        const applyRes = await applySimplePresetBundle('all-in-director', activeCtx, reg);
        expect(matchSimplePresetBundle(reg)).toBe('all-in-director');
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(true);
        expect(state.extensionSettings.orchestrator.enabled).toBe(true);
        expect(state.chatCompletionSettings.function_calling).toBe(true);

        const storage = historyStorage(activeCtx);
        const h1 = createHistory(storage, {
            undoHandlers: {
                [WORKBENCH_MODULES_UNDO_KIND]: createWorkbenchModulesUndoHandler({
                    getContext: () => activeCtx,
                    getRegistry: () => reg,
                }),
            },
        });
        const entryId = h1.record({
            ws: 'simple',
            title: 'Director orchestration + tools',
            undoKind: WORKBENCH_MODULES_UNDO_KIND,
            undoData: { bundleId: 'all-in-director', changes: applyRes.changes },
        });
        h1.destroy();

        // Simulate reload with a fresh history instance
        const hReloaded = createHistory(storage, {
            undoHandlers: {
                [WORKBENCH_MODULES_UNDO_KIND]: createWorkbenchModulesUndoHandler({
                    getContext: () => activeCtx,
                    getRegistry: () => reg,
                }),
            },
        });
        expect(hReloaded.canUndo(entryId)).toBe(true);
        await hReloaded.undo(entryId);
        hReloaded.destroy();

        expect(matchSimplePresetBundle(reg)).toBe('pure-chat');
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(false);
        expect(state.extensionSettings.orchestrator.enabled).toBe(false);
        expect(state.chatCompletionSettings.function_calling).toBe(false);

        // Single-module orchestrator change captures memory-graph bidirectionally & undoes losslessly
        await applySimplePresetBundle('long-story-memory', activeCtx, reg);
        const singleRes = await applyQuickModuleChange('orchestrator', { tier: 'director-memory' }, activeCtx, reg);
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(true);
        const h2 = createHistory(storage, {
            undoHandlers: {
                [WORKBENCH_MODULES_UNDO_KIND]: createWorkbenchModulesUndoHandler({
                    getContext: () => activeCtx,
                    getRegistry: () => reg,
                }),
            },
        });
        const singleId = h2.record({
            ws: 'simple',
            title: 'Orchestration -> Director + Memory',
            undoKind: WORKBENCH_MODULES_UNDO_KIND,
            undoData: { moduleId: 'orchestrator', changes: singleRes.changes },
        });
        await h2.undo(singleId);
        h2.destroy();
        expect(matchSimplePresetBundle(reg)).toBe('long-story-memory');
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(false);
        expect(state.extensionSettings.memory_graph.autoExtractionEnabled).toBe(true);
        expect(state.extensionSettings.memory_graph.recallEnabled).toBe(true);

        // Atomic rollback when persistence fails mid-apply
        const beforeSnapshot = structuredClone({
            memory_graph: state.extensionSettings.memory_graph,
            orchestrator: state.extensionSettings.orchestrator,
            search_tools: state.extensionSettings.search_tools,
            sd: state.extensionSettings.sd,
            function_calling: state.chatCompletionSettings.function_calling,
        });
        let allowSave = true;
        state.saveSettings = jest.fn(async () => {
            if (!allowSave) return { ok: false, status: 'failed', error: 'Disk full' };
            return { ok: true, status: 'saved' };
        });
        allowSave = false;
        await expect(applySimplePresetBundle('all-in-director', activeCtx, reg)).rejects.toThrow(/Disk full/);
        allowSave = true;

        expect(matchSimplePresetBundle(reg)).toBe('long-story-memory');
        expect(state.extensionSettings.memory_graph).toEqual(beforeSnapshot.memory_graph);
        expect(state.extensionSettings.orchestrator).toEqual(beforeSnapshot.orchestrator);
        expect(state.extensionSettings.search_tools).toEqual(beforeSnapshot.search_tools);
        expect(state.extensionSettings.sd).toEqual(beforeSnapshot.sd);
        expect(state.chatCompletionSettings.function_calling).toBe(beforeSnapshot.function_calling);

        // Health check detects missing Function Calling cleanly without swallowing failures
        state.extensionSettings.search_tools.enabled = true;
        state.chatCompletionSettings.function_calling = false;
        const health = checkSimpleSetupHealth(activeCtx, reg);
        expect(health.issues.some(i => i.id === 'function-calling-off')).toBe(true);
    });

    test('4b. Rollback isolates failing restores, restores step 1 + function_calling on mid-bundle throw, and rethrows primary persistence error', async () => {
        seedFreshSettings({ firstRun: true, functionCalling: false });
        const reg = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(reg);
        await applySimplePresetBundle('pure-chat', activeCtx, reg);
        state.chatCompletionSettings.function_calling = false;

        // (a1) Step 1 (orchestrator) + step 2 (search-tools) succeed -> mid-bundle throw in SD ->
        //      all earlier steps + memory-graph + function_calling roll back completely and primary error is rethrown
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const sdQuick = reg.getSettingsDef('stable-diffusion').quickTiers;
        const sdAutoTier = sdQuick.tiers.find(t => t.id === 'auto-illustrate');
        let sdApplySpy = jest.spyOn(sdAutoTier, 'apply').mockRejectedValueOnce(new Error('SD exploded mid-bundle'));
        try {
            await expect(applySimplePresetBundle('all-in-director', activeCtx, reg)).rejects.toThrow('SD exploded mid-bundle');
            sdApplySpy.mockRestore();

            expect(matchSimplePresetBundle(reg)).toBe('pure-chat');
            expect(state.extensionSettings.orchestrator.enabled).toBe(false);
            expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(false);
            expect(state.extensionSettings.search_tools.enabled).toBe(false);
            expect(state.chatCompletionSettings.function_calling).toBe(false);

            // (a2) If one module's restore() throws during rollback, subsequent modules + CORE_MODULE_ID still roll back and primary error wins
            const isolatedReg = createWorkbenchRegistry();
            for (const id of ['memory-graph', 'orchestrator', 'search-tools', 'stable-diffusion']) {
                const origDef = reg.getSettingsDef(id);
                const qt = { ...origDef.quickTiers, tiers: origDef.quickTiers.tiers.map(t => ({ ...t })) };
                if (id === 'search-tools') {
                    qt.restore = async () => { throw new Error('Search restore boom'); };
                }
                if (id === 'stable-diffusion') {
                    qt.tiers = qt.tiers.map(t => (t.id === 'auto-illustrate'
                        ? { ...t, apply: async () => { throw new Error('SD failed after orchestrator & search'); } }
                        : t));
                }
                isolatedReg.registerSettings({
                    ...origDef,
                    quickTiers: qt,
                });
            }
            await expect(applySimplePresetBundle('all-in-director', activeCtx, isolatedReg)).rejects.toThrow('SD failed after orchestrator & search');

            expect(state.extensionSettings.orchestrator.enabled).toBe(false);
            expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(false);
            expect(state.chatCompletionSettings.function_calling).toBe(false);

            // Reset back to clean pure-chat before part (b)
            await applySimplePresetBundle('pure-chat', activeCtx, reg);
            state.chatCompletionSettings.function_calling = false;

            // (b) Final persistSettings fails after setFunctionCalling(true) AND saveSettings continues failing during rollback ->
            //     per-module restores do not abort CORE_MODULE_ID rollback, function_calling is reverted to false, and primary error is rethrown
            const origSdApply = sdAutoTier.apply;
            let failAllSaves = false;
            let persistAttempt = 0;
            sdApplySpy = jest.spyOn(sdAutoTier, 'apply').mockImplementationOnce(async (store) => {
                const ok = await origSdApply.call(sdAutoTier, store);
                failAllSaves = true;
                return ok;
            });
            state.saveSettings = jest.fn(async () => {
                if (!failAllSaves) return { ok: true, status: 'saved' };
                persistAttempt += 1;
                return persistAttempt === 1
                    ? { ok: false, status: 'failed', error: 'Primary persist error' }
                    : { ok: false, status: 'failed', error: 'Rollback save error' };
            });

            await expect(applySimplePresetBundle('all-in-director', activeCtx, reg)).rejects.toThrow('Primary persist error');
            expect(state.chatCompletionSettings.function_calling).toBe(false);
        } finally {
            sdApplySpy?.mockRestore?.();
            errSpy.mockRestore();
        }
    });

    test('4c. Disabled optional extensions do not block bundles that keep them off (pre-reload and post-reload)', async () => {
        seedFreshSettings({ firstRun: true, functionCalling: false });
        const reg = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(reg);

        // Dormant SD settings + disabledExtensions containing 'stable-diffusion' (pre-reload: still registered in reg)
        state.extensionSettings.sd.illustration.enabled = true;
        state.extensionSettings.sd.illustration.autoGenerate = true;
        state.extensionSettings.disabledExtensions = ['stable-diffusion'];

        await expect(applySimplePresetBundle('long-story-memory', activeCtx, reg)).resolves.toMatchObject({
            bundleId: 'long-story-memory',
        });
        expect(matchSimplePresetBundle(reg)).toBe('long-story-memory');
        expect(state.extensionSettings.sd.illustration.enabled).toBe(true);
        await expect(applySimplePresetBundle('illustrated-story', activeCtx, reg)).rejects.toThrow(/disabled/i);

        // Post-reload: stable-diffusion is no longer registered at all, disabledExtensions still contains it
        cleanupExt();
        cleanupExt = null;
        const regPostReload = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(regPostReload, { includeSd: false });

        await expect(applySimplePresetBundle('pure-chat', activeCtx, regPostReload)).resolves.toMatchObject({
            bundleId: 'pure-chat',
        });
        await expect(applySimplePresetBundle('long-story-memory', activeCtx, regPostReload)).resolves.toMatchObject({
            bundleId: 'long-story-memory',
        });
        expect(matchSimplePresetBundle(regPostReload)).toBe('long-story-memory');
        await expect(applySimplePresetBundle('illustrated-story', activeCtx, regPostReload)).rejects.toThrow(/disabled/i);
    });

    test('5. Simple shell renders top 4-tab bar without left rail, focused returnTo stays in Simple Home, and History restores recommended setup honestly', async () => {
        seedFreshSettings({ workbench: { uiMode: 'simple' }, firstRun: false });
        const reg = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(reg);
        await applySimplePresetBundle('pure-chat', activeCtx, reg);

        wbHandle = mountWorkbench({
            registry: reg,
            source: createLukerSource(reg),
            container: document.body,
        });
        await flush();

        const layer = document.querySelector('.wbench');
        expect(layer.classList.contains('is-simple-shell')).toBe(true);
        const topNavBtns = [...layer.querySelectorAll('.wb-sh-nav-seg .lw-seg-btn')];
        expect(topNavBtns.map(b => b.dataset.simpleTab)).toEqual(['simple', 'ask', 'hist', 'api']);
        expect(layer.querySelector('.wb-sh-adv-btn')?.textContent).toContain('Advanced mode');

        // Open detailed settings for memory-graph from Simple Home -> enters focused chrome with Back to Simple Home
        const detailsBtn = layer.querySelector('[data-open-module-settings="memory-graph"]');
        expect(detailsBtn).not.toBeNull();
        detailsBtn.click();
        await flush();

        expect(layer.classList.contains('is-focused')).toBe(true);
        const backBtn = layer.querySelector('.wb-back-btn');
        expect(backBtn.hidden).toBe(false);
        backBtn.click();
        await flush();

        expect(wbHandle.isCollapsed()).toBe(false);
        expect(layer.classList.contains('is-focused')).toBe(false);
        expect(layer.querySelector('.wb-sh-home')).not.toBeNull();

        // Navigate to Change history tab in Simple mode
        const histTabBtn = layer.querySelector('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="hist"]');
        histTabBtn.click();
        await flush();

        expect(layer.textContent).not.toContain('Setup backups');
        expect(layer.textContent).not.toContain('Backup current setup');
        expect(layer.innerHTML).not.toContain('奶人');

        const restoreRecBtn = [...layer.querySelectorAll('button')].find(b => b.textContent.includes('Restore recommended setup'));
        expect(restoreRecBtn).toBeDefined();
        restoreRecBtn.click();
        await flush();

        const dialog = document.querySelector('.lw-dialog[role="alertdialog"]');
        expect(dialog).not.toBeNull();
        dialog.querySelector('.lw-dialog-foot button.is-primary').click();
        await flush();

        expect(matchSimplePresetBundle(reg)).toBe(DEFAULT_RECOMMENDED_BUNDLE_ID);
        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('balanced');

        // Return to Quick Setup tab and exercise interactive bundle Apply + inline Undo toast, facet toggle, and FC health fix
        layer.querySelector('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="simple"]').click();
        await flush();

        const applyWebBtn = layer.querySelector('[data-apply-bundle="web-research"]');
        expect(applyWebBtn).not.toBeNull();
        applyWebBtn.click();
        await flush();
        expect(matchSimplePresetBundle(reg)).toBe('web-research');

        const toastUndoBtn = layer.querySelector('.wb-toast .wb-toast-btn');
        expect(toastUndoBtn).not.toBeNull();
        toastUndoBtn.click();
        await flush();
        expect(matchSimplePresetBundle(reg)).toBe(DEFAULT_RECOMMENDED_BUNDLE_ID);
        expect(layer.querySelector('.wb-toast')?.textContent).toContain('Undone');

        // Toggle Memory Graph filter facet in Simple Home UI -> matches statusbar-clean-memory
        const filterFacetBtns = [...layer.querySelectorAll('[data-module-id="memory-graph"] [data-facet-id="filter"] .lw-seg-btn')];
        const thinkUiBtn = filterFacetBtns.find(b => b.textContent.includes('Strip thinking & status bars'));
        expect(thinkUiBtn).toBeDefined();
        thinkUiBtn.click();
        await flush();
        expect(matchSimplePresetBundle(reg)).toBe('statusbar-clean-memory');

        // Health fix button enables Function Calling when off
        await applySimplePresetBundle('web-research', activeCtx, reg);
        state.chatCompletionSettings.function_calling = false;
        layer.querySelector('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="hist"]').click();
        layer.querySelector('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="simple"]').click();
        await flush();
        const fixFcBtn = layer.querySelector('[data-health-issue="function-calling-off"] button');
        expect(fixFcBtn).not.toBeNull();
        fixFcBtn.click();
        await flush();
        expect(state.chatCompletionSettings.function_calling).toBe(true);

        // Switch back to recommended setup, then switch via top nav "Advanced mode" button -> opens Overview without modifying features
        await applySimplePresetBundle(DEFAULT_RECOMMENDED_BUNDLE_ID, activeCtx, reg);
        const advSwitch = layer.querySelector('.wb-sh-adv-btn');
        advSwitch.click();
        await flush();
        expect(layer.getAttribute('data-ui-mode')).toBe('advanced');
        expect(layer.classList.contains('is-simple-shell')).toBe(false);
        expect(matchSimplePresetBundle(reg)).toBe(DEFAULT_RECOMMENDED_BUNDLE_ID);

        // Home page retains Overview heading + link to switch back to Simple mode; clicking it switches back cleanly
        expect(layer.querySelector('.wb-h2')?.textContent).toBe('Overview');
        const toSimpleLink = [...layer.querySelectorAll('.wb-home-title-row button')].find(b => b.textContent.includes('Switch to Simple'));
        expect(toSimpleLink).toBeDefined();
        toSimpleLink.click();
        await flush();
        expect(layer.getAttribute('data-ui-mode')).toBe('simple');
        expect(layer.classList.contains('is-simple-shell')).toBe(true);
        expect(matchSimplePresetBundle(reg)).toBe(DEFAULT_RECOMMENDED_BUNDLE_ID);

        const settingsPage = createSettingsPage({
            settings: () => readSettings(activeCtx),
            uiMode: () => reg.getUiMode(activeCtx),
            setUiMode: (m) => reg.setUiMode(m, activeCtx),
            entryMode: () => reg.getEntryMode(activeCtx),
            setEntryMode: (m) => reg.setEntryMode(m, activeCtx),
            saveSettings: jest.fn(),
            toast: jest.fn(),
            go: jest.fn(),
            hasPage: () => true,
            iterateTargets: () => [],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: async () => ({ connections: [], presets: [], errors: {} }),
                promptInfo: async () => ({ from: 'Built-in', custom: false, text: 'prompt' }),
            },
        });
        document.body.appendChild(settingsPage.el);
        settingsPage.show();
        await flush();
        expect(settingsPage.el.textContent).toContain('Interface mode');
        settingsPage.destroy();
    });

    test('CSS & i18n integrity: no transparent color-mix, mobile media queries, no 奶人 labels', () => {
        const simpleCss = readFileSync(fileURLToPath(new URL('../../public/scripts/extensions/workbench/css/simple-home.css', import.meta.url)), 'utf8');
        expect(simpleCss).not.toMatch(/color-mix\([^)]*transparent/i);
        expect(simpleCss).toMatch(/content-visibility:\s*auto/);
        expect(simpleCss).toMatch(/@media\s*\(max-width:\s*720px\)/);

        for (const rel of [
            'registry.js',
            'app.js',
            'pages/history.js',
            'pages/simple-home.js',
            'simple-presets.js',
            'model/quick-setup-modal.js',
            'i18n.js',
        ]) {
            const content = readFileSync(fileURLToPath(new URL(`../../public/scripts/extensions/workbench/${rel}`, import.meta.url)), 'utf8');
            expect(content).not.toContain('奶人');
        }
    });

    test('6. Final fix wave: toast Undo respects runExclusiveWrite & shows Undone, disabled tooltips resolve module titles, custom cadence keeps auxiliary notice, Expert Back avoids Simple Home, and FC rollback cleans absent key', async () => {
        // (a) Simple Home & History toast Undo respect runExclusiveWrite and display 'Undone'
        seedFreshSettings({ workbench: { uiMode: 'simple' }, firstRun: false });
        const reg = createWorkbenchRegistry();
        cleanupExt = registerAllQuickExtensions(reg);
        await applySimplePresetBundle('pure-chat', activeCtx, reg);

        wbHandle = mountWorkbench({
            registry: reg,
            source: createLukerSource(reg),
            container: document.body,
        });
        await flush();

        const layer = document.querySelector('.wbench');
        layer.querySelector('[data-apply-bundle="web-research"]').click();
        await flush();
        expect(matchSimplePresetBundle(reg)).toBe('web-research');

        // Hold exclusiveWriteBusy via a pending saveSettings while clicking the visible Simple Home toast Undo
        let releaseSave;
        const origSave = state.saveSettings;
        state.saveSettings = jest.fn(() => new Promise((resolve) => {
            releaseSave = () => resolve({ ok: true, status: 'saved' });
        }));
        layer.querySelector('[data-apply-bundle="long-story-memory"]').click();
        await Promise.resolve();
        expect(typeof releaseSave).toBe('function');

        const heldUndoBtn = layer.querySelector('.wb-toast .wb-toast-btn');
        expect(heldUndoBtn).not.toBeNull();
        heldUndoBtn.click();
        await flush();
        expect(layer.querySelector('.wb-toast')?.textContent).toContain('Another change is in progress');

        state.saveSettings = origSave;
        releaseSave();
        await flush();
        expect(matchSimplePresetBundle(reg)).toBe('long-story-memory');

        // History page "Restore recommended setup" toast Undo: busy guard + normal undo with Undone toast
        await applySimplePresetBundle('pure-chat', activeCtx, reg);
        layer.querySelector('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="hist"]').click();
        await flush();
        layer.querySelector('[data-action="restore-recommended"]').click();
        await flush();
        document.querySelector('.lw-dialog[role="alertdialog"] .lw-dialog-foot button.is-primary').click();
        await flush();
        expect(matchSimplePresetBundle(reg)).toBe(DEFAULT_RECOMMENDED_BUNDLE_ID);

        const histToastUndo = layer.querySelector('.wb-toast .wb-toast-btn');
        expect(histToastUndo).not.toBeNull();
        histToastUndo.click();
        await flush();
        expect(matchSimplePresetBundle(reg)).toBe('pure-chat');
        expect(layer.querySelector('.wb-toast')?.textContent).toContain('Undone');

        // Direct history page busy lock guard on Restore recommended setup toast Undo
        const mockHistUndo = jest.fn(async () => ({ restored: 1, skipped: 0 }));
        const histToasts = [];
        const histPage = createHistoryPage({
            uiMode: () => 'simple',
            history: {
                list: () => [],
                canUndo: () => false,
                subscribe: () => () => {},
                undo: mockHistUndo,
            },
            iterateTargets: () => [],
            restoreRecommended: async () => ({ historyId: 'hist-rec-1' }),
            runExclusiveWrite: jest.fn(async () => ({ busy: true, value: null })),
            reload: jest.fn(),
            toast: (msg, opts) => histToasts.push({ msg, opts }),
        });
        document.body.appendChild(histPage.el);
        histPage.show();
        histPage.el.querySelector('[data-action="restore-recommended"]').click();
        await flush();
        document.querySelector('.lw-dialog[role="alertdialog"] .lw-dialog-foot button.is-primary').click();
        await flush();
        const recToast = histToasts.find(t => t.opts?.onAction);
        expect(recToast).toBeDefined();
        recToast.opts.onAction();
        await flush();
        expect(mockHistUndo).not.toHaveBeenCalled();
        expect(histToasts.at(-1)?.msg).toContain('Another change is in progress');
        expect(histToasts.at(-1)?.opts?.warn).toBe(true);
        histPage.destroy();
        histPage.el.remove();

        // (b) Disabled quick-tier tooltips show resolved feature titles (e.g. Memory Graph / 记忆图), never raw module IDs
        layer.querySelector('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="simple"]').click();
        await flush();
        state.extensionSettings.disabledExtensions = ['memory-graph'];
        reg.notify();
        await flush();

        const mgDisabledBtn = layer.querySelector('[data-module-id="memory-graph"] .wb-sh-tier-seg button[disabled]');
        expect(mgDisabledBtn).not.toBeNull();
        expect(mgDisabledBtn.title).toContain('Memory Graph');
        expect(mgDisabledBtn.title).not.toContain('memory-graph');

        const orchDirMemBtn = layer.querySelector('[data-module-id="orchestrator"] .wb-sh-tier-seg button[disabled]');
        expect(orchDirMemBtn).not.toBeNull();
        expect(orchDirMemBtn.title).toContain('Memory Graph');
        expect(orchDirMemBtn.title).not.toContain('memory-graph');

        // Localized zh-cn check on disabled tooltip (resolves localized module names + Chinese '、' separator)
        const origLocaleFn = activeCtx.getCurrentLocale;
        const origTranslateFn = activeCtx.translate;
        activeCtx.getCurrentLocale = () => 'zh-cn';
        activeCtx.translate = (k) => ({
            'Memory Graph': '记忆图',
            'Web Search': '联网搜索',
            'Required feature missing or disabled: ${0}': '依赖的功能未启用或不可用：${0}',
        }[k] ?? String(k ?? ''));
        const zhReg = createWorkbenchRegistry();
        zhReg.registerSettings({
            apiVersion: 1,
            id: 'zh-dep-mg',
            title: 'Memory Graph',
            store: { get: () => true, set: () => {} },
            groups: [],
            quickTiers: {
                label: 'Memory Graph',
                tiers: [
                    { id: 'off', label: 'Off', apply: () => {} },
                    { id: 'on', label: 'On', requires: ['zh-dep-search'], apply: () => {} },
                ],
                detect: () => 'off',
                check: () => ({ ok: false, missing: ['zh-dep-mg'] }),
            },
        });
        zhReg.registerSettings({
            apiVersion: 1,
            id: 'zh-dep-search',
            title: 'Web Search',
            store: { get: () => false, set: () => {} },
            groups: [],
            quickTiers: {
                label: 'Web Search',
                tiers: [
                    { id: 'off', label: 'Off', apply: () => {} },
                    { id: 'on', label: 'On', apply: () => {} },
                ],
                detect: () => 'off',
                check: () => ({ ok: false, missing: ['zh-dep-search'] }),
            },
        });
        const zhSimple = createSimpleHomePage({
            registry: zhReg,
            source: { getContext: () => activeCtx },
            history: wbHandle.history,
            toast: jest.fn(),
        });
        try {
            document.body.appendChild(zhSimple.el);
            zhSimple.show();
            const zhDisabledBtn = zhSimple.el.querySelector('[data-module-id="zh-dep-mg"] .wb-sh-tier-seg button[disabled]');
            expect(zhDisabledBtn.title).toContain('记忆图、联网搜索');
            expect(zhDisabledBtn.title).not.toContain('zh-dep-mg');
            expect(zhDisabledBtn.title).not.toContain('zh-dep-search');
        } finally {
            zhSimple.el.remove();
            activeCtx.getCurrentLocale = origLocaleFn;
            activeCtx.translate = origTranslateFn;
            state.extensionSettings.disabledExtensions = [];
            reg.notify();
            await flush();
        }

        // (c) Health check retains missing-auxiliary-model for custom Memory Graph cadence
        const prevAux = state.apiState.auxiliaryProfile;
        try {
            state.apiState.auxiliaryProfile = '';
            state.extensionSettings.memory_graph.enabled = true;
            state.extensionSettings.memory_graph.updateEvery = 7;
            state.extensionSettings.memory_graph.llmVisibleRecentMessages = 2;
            expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('');
            const customHealth = checkSimpleSetupHealth(activeCtx, reg);
            expect(customHealth.issues.some(i => i.id === 'missing-auxiliary-model')).toBe(true);

            state.extensionSettings.memory_graph.enabled = false;
            const offHealth = checkSimpleSetupHealth(activeCtx, reg);
            expect(offHealth.issues.some(i => i.id === 'missing-auxiliary-model')).toBe(false);
        } finally {
            state.apiState.auxiliaryProfile = prevAux;
        }

        // (d) Opening focused view from Simple Home -> switching to Expert mode -> clicking Back lands on Advanced Home (Overview)
        await applySimplePresetBundle(DEFAULT_RECOMMENDED_BUNDLE_ID, activeCtx, reg);
        layer.querySelector('[data-open-module-settings="memory-graph"]').click();
        await flush();
        expect(layer.classList.contains('is-focused')).toBe(true);

        const expertBtn = [...layer.querySelectorAll('.wb-mode-seg .wb-mode-btn')].find(b => b.textContent.trim() === 'Expert');
        expect(expertBtn).toBeDefined();
        expertBtn.click();
        await flush();
        expect(layer.getAttribute('data-ui-mode')).toBe('advanced');

        const backAfterSwitch = layer.querySelector('.wb-back-btn');
        expect(backAfterSwitch.hidden).toBe(false);
        backAfterSwitch.click();
        await flush();

        expect(wbHandle.isCollapsed()).toBe(false);
        expect(layer.classList.contains('is-focused')).toBe(false);
        expect(layer.classList.contains('is-simple-shell')).toBe(false);
        expect(layer.querySelector('.wb-sh-home')).toBeNull();
        expect(layer.querySelector('.wb-rail')).not.toBeNull();
        expect(layer.querySelector('.wb-h2')?.textContent).toBe('Overview');

        // (e) Health Function Calling rollback deletes key when absent, and health/alert actions respect runExclusiveWrite
        await reg.setUiMode('simple', activeCtx);
        await applySimplePresetBundle('web-research', activeCtx, reg);
        delete state.chatCompletionSettings.function_calling;
        reg.notify();
        await flush();

        state.saveSettings.mockRejectedValueOnce(new Error('Save FC failed'));
        layer.querySelector('[data-health-issue="function-calling-off"] button').click();
        await flush();
        expect(Object.hasOwn(state.chatCompletionSettings, 'function_calling')).toBe(false);
        expect(layer.querySelector('.wb-toast')?.textContent).toContain('Save FC failed');

        const simpleToasts = [];
        const busySetFc = jest.fn(() => true);
        const busyAlertRun = jest.fn(async () => {});
        const busySimple = createSimpleHomePage({
            registry: reg,
            source: { getContext: () => activeCtx },
            history: wbHandle.history,
            quickModules: () => [],
            moduleAlerts: () => [{ id: 'a1', text: 'Alert', action: { label: 'Fix', run: busyAlertRun } }],
            setFunctionCalling: busySetFc,
            runExclusiveWrite: jest.fn(async () => ({ busy: true, value: null })),
            toast: (msg, opts) => simpleToasts.push({ msg, opts }),
            reload: jest.fn(),
        });
        // Re-check with health FC + alert action under busy lock
        const fakeReg = createWorkbenchRegistry();
        fakeReg.registerSettings({
            apiVersion: 1,
            id: 'fake-alert-mod',
            title: 'Fake Mod',
            store: { get: () => true, set: () => {} },
            groups: [],
            quickTiers: {
                tiers: [{ id: 'off', label: 'Off', apply: () => {} }, { id: 'on', label: 'On', apply: () => {} }],
                detect: () => 'on',
                needsFunctionCalling: () => true,
                alerts: () => [{ id: 'a1', text: 'Conflict', action: { label: 'Resolve', run: busyAlertRun } }],
            },
        });
        const busySimpleWithMod = createSimpleHomePage({
            registry: fakeReg,
            source: { getContext: () => activeCtx },
            history: wbHandle.history,
            moduleAlerts: () => [{ id: 'a1', text: 'Conflict', action: { label: 'Resolve', run: busyAlertRun } }],
            setFunctionCalling: busySetFc,
            runExclusiveWrite: jest.fn(async () => ({ busy: true, value: null })),
            toast: (msg, opts) => simpleToasts.push({ msg, opts }),
            reload: jest.fn(),
        });
        document.body.appendChild(busySimpleWithMod.el);
        busySimpleWithMod.show();
        busySimpleWithMod.el.querySelector('[data-health-issue="function-calling-off"] button').click();
        await flush();
        expect(busySetFc).not.toHaveBeenCalled();
        expect(simpleToasts.at(-1)?.msg).toContain('Another change is in progress');

        busySimpleWithMod.el.querySelector('[data-module-alert="a1"] button').click();
        await flush();
        expect(busyAlertRun).not.toHaveBeenCalled();
        expect(simpleToasts.at(-1)?.msg).toContain('Another change is in progress');
        busySimpleWithMod.el.remove();
        busySimple.el.remove();
    });
});
