/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
} from '../util/browser-module-context.js';
import {
    applyFacet,
    applyQuickTier,
    describeQuickTiers,
    detectFacet,
    detectQuickTier,
    listQuickTierChoices,
    validateSettingsDef,
} from '../../public/scripts/lens-shared/settings-schema/core.js';
import { validateWorkbenchHooks } from '../../public/scripts/extensions/workbench/model/settings-registry.js';
import {
    captureModules,
    diffCaptures,
    revertChanges,
} from '../../public/scripts/extensions/workbench/model/modules.js';

installDomReadyJQuery();

const extensionRegistry = createExtensionRegistry();

const state = {
    extensionSettings: { memory_graph: {} },
    characters: [],
    characterId: -1,
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'alice.png', file_name: 'chat' }),
    saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
    saveSettingsDebounced: jest.fn(),
    setGlobalSelection: jest.fn(async () => false),
    writeExtensionField: null,
};

function defaultWriteExtensionField(charIndex, key, updater) {
    const character = state.characters[charIndex];
    if (!character) return false;
    character.data ||= {};
    character.data.extensions ||= {};
    const prev = structuredClone(character.data.extensions[key] || {});
    const next = typeof updater === 'function' ? updater(prev) : updater;
    character.data.extensions[key] = structuredClone(next);
    return true;
}

const activeCtx = {
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    get extensionSettings() { return state.extensionSettings; },
    get characters() { return state.characters; },
    get characterId() { return state.characterId; },
    resolveChatStateTarget: () => state.resolveChatStateTarget(),
    saveSettings: (...args) => state.saveSettings(...args),
    saveSettingsDebounced: (...args) => state.saveSettingsDebounced(...args),
    writeExtensionField: (...args) => (state.writeExtensionField || defaultWriteExtensionField)(...args),
    download: () => {},
    getFileText: async () => '',
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
    worldInfoEntry: {
        template: () => ({}),
        setGlobalSelection: (...args) => state.setGlobalSelection(...args),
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
    },
    addLocaleData: () => {},
    translate: (k) => String(k ?? ''),
    getCurrentLocale: () => 'en',
    registerExtensionApi: extensionRegistry.registerExtensionApi,
    getExtensionApi: extensionRegistry.getExtensionApi,
    eventSource: { on: () => {}, off: () => {}, removeListener: () => {}, emit: () => {} },
    eventTypes: { SETTINGS_UPDATED: 'settings_updated', CHAT_CHANGED: 'chat_changed' },
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
        yaml: {},
    },
};

installBrowserModuleContext(() => activeCtx);

const mainMod = await import('../../public/scripts/extensions/memory-graph/main.js');
const advMod = await import('../../public/scripts/extensions/memory-graph/config-iteration/advanced-settings.js');
const overridesMod = await import('../../public/scripts/extensions/memory-graph/character-overrides.js');
const eventsMod = await import('../../public/scripts/extensions/memory-graph/settings-events.js');
const quickTiersMod = await import('../../public/scripts/extensions/memory-graph/quick-tiers.js');
const settingsDefMod = await import('../../public/scripts/extensions/memory-graph/settings-def.js');

const { defaultSettings, getDefaultNodeTypeSchema, getSettings, normalizeNodeTypeSchema } = mainMod;
const { normalizeAdvancedSettings } = advMod;
const { configure: configureOverrides } = overridesMod;
const { subscribeMemorySettings } = eventsMod;
const { MEMORY_SETTINGS_DEF, memorySettingsStore } = settingsDefMod;

function makeFreshSettings(overrides = {}) {
    return {
        ...structuredClone(defaultSettings),
        nodeTypeSchema: getDefaultNodeTypeSchema(),
        ...overrides,
    };
}

function makeFakeRegistry(def = MEMORY_SETTINGS_DEF) {
    return {
        getSettingsDefs: ({ withQuickTiers = false } = {}) => (!withQuickTiers || def.quickTiers ? [def] : []),
        getSettingsDef: (id) => (id === def.id ? def : null),
    };
}

describe('memory-graph quickTiers & orchestration handoff API', () => {
    let mgApi;
    let notifySpy;
    let unsubSettings;

    beforeAll(() => {
        mgApi = extensionRegistry.getExtensionApi('memory-graph');
    });

    beforeEach(() => {
        for (const key of Object.keys(state.extensionSettings)) {
            delete state.extensionSettings[key];
        }
        state.extensionSettings.memory_graph = makeFreshSettings();
        state.characters = [];
        state.characterId = -1;
        state.resolveChatStateTarget = () => ({ is_group: false, avatar_url: 'alice.png', file_name: 'chat' });
        state.saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' }));
        state.saveSettingsDebounced = jest.fn();
        state.setGlobalSelection = jest.fn(async () => false);
        state.writeExtensionField = null;
        delete activeCtx.loadWorldInfo;
        delete activeCtx.saveWorldInfo;

        configureOverrides({
            MODULE_NAME: 'memory_graph',
            defaultSettings,
            normalizeNodeTypeSchema,
            normalizeAdvancedSettings,
            getSettings,
        });

        notifySpy = jest.fn();
        unsubSettings = subscribeMemorySettings(notifySpy);
    });

    afterEach(() => {
        unsubSettings?.();
        jest.restoreAllMocks();
    });

    test('MEMORY_SETTINGS_DEF passes schema & workbench hook validation and exposes expected choices', () => {
        expect(quickTiersMod).toBeDefined();
        expect(validateSettingsDef(MEMORY_SETTINGS_DEF)).toEqual({ ok: true, errors: [] });
        expect(validateWorkbenchHooks(MEMORY_SETTINGS_DEF.hooks)).toEqual([]);
        expect(listQuickTierChoices(MEMORY_SETTINGS_DEF).map((c) => c.value)).toEqual([
            'off',
            'light',
            'balanced',
            'fine',
        ]);
        expect(MEMORY_SETTINGS_DEF.quickTiers.tiers.find((t) => t.id === 'managed')?.hidden).toBe(true);
    });

    test('1. setManagedByOrchestration(true) captures preOrchestrationSnapshot, disables standalone switches, sets managedByOrchestration, and notifies', async () => {
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        });

        expect(mgApi.isManagedByOrchestration()).toBe(false);

        const res = await mgApi.setManagedByOrchestration(true, { ensureEnabled: true });

        expect(res).toEqual({ ok: true, managed: true });
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        const s = getSettings();
        expect(s.enabled).toBe(true);
        expect(s.managedByOrchestration).toBe(true);
        expect(s.autoExtractionEnabled).toBe(false);
        expect(s.autoCompressionEnabled).toBe(false);
        expect(s.recallEnabled).toBe(false);
        expect(s.preOrchestrationSnapshot).toEqual({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        });
        expect(notifySpy).toHaveBeenCalled();
        expect(state.saveSettings).toHaveBeenCalled();

        // Re-entering managed mode does not overwrite the original snapshot.
        await mgApi.setManagedByOrchestration(true);
        expect(getSettings().preOrchestrationSnapshot).toEqual({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        });
    });

    test('1b. setManagedByOrchestration(true) without ensureEnabled keeps enabled: false and rejects on saveSettings failure', async () => {
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: true,
            recallEnabled: true,
        });

        await mgApi.setManagedByOrchestration(true);
        expect(getSettings().enabled).toBe(false);
        expect(getSettings().autoExtractionEnabled).toBe(false);

        // Save error must propagate and roll back mutations.
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: true,
            autoExtractionEnabled: true,
            autoCompressionEnabled: true,
            recallEnabled: true,
        });
        state.saveSettings = jest.fn(async () => { throw new Error('disk full'); });

        await expect(mgApi.setManagedByOrchestration(true)).rejects.toThrow('disk full');
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        expect(getSettings().autoExtractionEnabled).toBe(true);
        expect(getSettings().autoCompressionEnabled).toBe(true);
        expect(getSettings().recallEnabled).toBe(true);
    });

    test('2. setManagedByOrchestration(false) losslessly restores prior switch states including false flags and enabled state', async () => {
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: true,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        });

        await mgApi.setManagedByOrchestration(true);
        expect(getSettings().autoExtractionEnabled).toBe(false);
        expect(getSettings().autoCompressionEnabled).toBe(false);
        expect(getSettings().recallEnabled).toBe(false);

        notifySpy.mockClear();
        state.saveSettings.mockClear();

        const released = await mgApi.setManagedByOrchestration(false);
        expect(released).toEqual({ ok: true, managed: false });
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        const s = getSettings();
        expect(s.enabled).toBe(true);
        expect(s.autoExtractionEnabled).toBe(true);
        expect(s.autoCompressionEnabled).toBe(false);
        expect(s.recallEnabled).toBe(true);
        expect(s.managedByOrchestration).toBe(false);
        expect(s.preOrchestrationSnapshot).toBeNull();
        expect(notifySpy).toHaveBeenCalled();
        expect(state.saveSettings).toHaveBeenCalled();

        // Also verifies restoring enabled: false when MG started off before ensureEnabled: true.
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: true,
            recallEnabled: false,
        });
        await mgApi.setManagedByOrchestration(true, { ensureEnabled: true });
        expect(getSettings().enabled).toBe(true);
        await mgApi.setManagedByOrchestration(false);
        expect(getSettings().enabled).toBe(false);
        expect(getSettings().autoExtractionEnabled).toBe(true);
        expect(getSettings().autoCompressionEnabled).toBe(true);
        expect(getSettings().recallEnabled).toBe(false);
    });

    test('3. setManagedByOrchestration(false) without preOrchestrationSnapshot clears flag without altering existing switches', async () => {
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: true,
            autoExtractionEnabled: false,
            autoCompressionEnabled: true,
            recallEnabled: false,
            managedByOrchestration: true,
            preOrchestrationSnapshot: null,
        });

        const res = await mgApi.setManagedByOrchestration(false);
        expect(res).toEqual({ ok: true, managed: false });
        const s = getSettings();
        expect(s.managedByOrchestration).toBe(false);
        expect(s.preOrchestrationSnapshot).toBeNull();
        expect(s.enabled).toBe(true);
        expect(s.autoExtractionEnabled).toBe(false);
        expect(s.autoCompressionEnabled).toBe(true);
        expect(s.recallEnabled).toBe(false);
    });

    test('4. quickTiers light/balanced/fine/off round-trip via detect(), and turning off while managed clears flag without re-enabling auto-tasks', async () => {
        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('off');

        for (const [tierId, expected] of [
            ['light', { updateEvery: 4, llmVisibleRecentMessages: 3 }],
            ['balanced', { updateEvery: 2, llmVisibleRecentMessages: 5 }],
            ['fine', { updateEvery: 1, llmVisibleRecentMessages: 8 }],
        ]) {
            expect(await applyQuickTier(MEMORY_SETTINGS_DEF, tierId)).toBe(true);
            expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe(tierId);
            expect(getSettings().enabled).toBe(true);
            expect(getSettings().updateEvery).toBe(expected.updateEvery);
            expect(getSettings().llmVisibleRecentMessages).toBe(expected.llmVisibleRecentMessages);
        }

        expect(await applyQuickTier(MEMORY_SETTINGS_DEF, 'off')).toBe(true);
        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('off');
        expect(getSettings().enabled).toBe(false);

        // Custom settings yield ''
        await memorySettingsStore.set('enabled', true);
        await memorySettingsStore.set('updateEvery', 7);
        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('');

        // Hidden 'managed' tier detects when enabled & managedByOrchestration
        await mgApi.setManagedByOrchestration(true, { ensureEnabled: true });
        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('managed');

        // Turning 'off' via quickTiers while managed clears managedByOrchestration WITHOUT re-enabling standalone auto-tasks
        await applyQuickTier(MEMORY_SETTINGS_DEF, 'off');
        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('off');
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        expect(getSettings().enabled).toBe(false);
        expect(getSettings().preOrchestrationSnapshot).toBeNull();
        expect(getSettings().autoExtractionEnabled).toBe(false);
        expect(getSettings().autoCompressionEnabled).toBe(false);
        expect(getSettings().recallEnabled).toBe(false);
    });

    test('5. Review Focus #3: sparse character advancedOverride patches ONLY cadence keys and restore() cleanly deletes newly added keys', async () => {
        const customSchema = [
            { id: 'event', label: 'Event', tableColumns: ['summary'] },
            { id: 'bond', label: 'Bond', tableColumns: ['title', 'level'] },
        ];
        state.characters = [
            {
                avatar: 'alice.png',
                name: 'Alice',
                data: {
                    extensions: {
                        memory_graph: {
                            advancedOverride: { extractMinMessages: 9 },
                            schemaOverride: structuredClone(customSchema),
                        },
                    },
                },
            },
        ];
        state.characterId = 0;

        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            updateEvery: 2,
            llmVisibleRecentMessages: 5,
            extractBatchTurns: 6,
            recallMaxIterations: 4,
        });

        const beforeCapture = MEMORY_SETTINGS_DEF.quickTiers.capture(memorySettingsStore, { owner: 'card' });
        const beforeModules = captureModules(activeCtx, { modules: ['memory-graph'], owner: 'card', registry: makeFakeRegistry() });

        await applyQuickTier(MEMORY_SETTINGS_DEF, 'fine');

        // Global cadence untouched; only enabled changed globally
        expect(getSettings().enabled).toBe(true);
        expect(getSettings().updateEvery).toBe(2);
        expect(getSettings().llmVisibleRecentMessages).toBe(5);
        expect(getSettings().extractBatchTurns).toBe(6);

        // Card override patched sparsely without freezing 50+ global keys and without touching schemaOverride
        const cardData = state.characters[0].data.extensions.memory_graph;
        expect(cardData.schemaOverride).toEqual(customSchema);
        expect(cardData.advancedOverride.extractMinMessages).toBe(9);
        expect(cardData.advancedOverride.updateEvery).toBe(1);
        expect(cardData.advancedOverride.llmVisibleRecentMessages).toBe(8);
        expect('extractBatchTurns' in cardData.advancedOverride).toBe(false);
        expect('recallMaxIterations' in cardData.advancedOverride).toBe(false);
        expect('extractTemplate' in cardData.advancedOverride).toBe(false);
        expect(Object.keys(cardData.advancedOverride).filter((k) => k !== 'promptDefaultsInitialized').sort()).toEqual([
            'extractMinMessages',
            'llmVisibleRecentMessages',
            'updateEvery',
        ]);

        // detect() reads getEffectiveSettings() and sees the character override's 'fine' cadence
        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('fine');
        expect(describeQuickTiers(MEMORY_SETTINGS_DEF).statusText).toContain('1');
        expect(describeQuickTiers(MEMORY_SETTINGS_DEF).statusText).toContain('8');

        // Restore via direct capture/restore removes newly added sparse keys cleanly
        await MEMORY_SETTINGS_DEF.quickTiers.restore(memorySettingsStore, beforeCapture);
        const restoredDirect = state.characters[0].data.extensions.memory_graph.advancedOverride;
        expect(restoredDirect.extractMinMessages).toBe(9);
        expect('updateEvery' in restoredDirect).toBe(false);
        expect('llmVisibleRecentMessages' in restoredDirect).toBe(false);
        expect(Object.keys(restoredDirect).filter((k) => k !== 'promptDefaultsInitialized')).toEqual(['extractMinMessages']);
        expect(state.characters[0].data.extensions.memory_graph.schemaOverride).toEqual(customSchema);
        expect(getSettings().enabled).toBe(false);

        // Re-apply and restore via Workbench modules.js diffCaptures/revertChanges path
        await applyQuickTier(MEMORY_SETTINGS_DEF, 'fine');
        const afterModules = captureModules(activeCtx, { modules: ['memory-graph'], owner: 'card', registry: makeFakeRegistry() });
        const changes = diffCaptures(beforeModules, afterModules);
        expect(changes.length).toBeGreaterThan(0);
        await revertChanges(activeCtx, changes, { registry: makeFakeRegistry() });
        const restoredViaWorkbench = state.characters[0].data.extensions.memory_graph.advancedOverride;
        expect(restoredViaWorkbench.extractMinMessages).toBe(9);
        expect('updateEvery' in restoredViaWorkbench).toBe(false);
        expect('llmVisibleRecentMessages' in restoredViaWorkbench).toBe(false);
        expect(getSettings().enabled).toBe(false);
    });

    test('6. filter facet (think-only, think-and-ui, off) and ignore-tags action deduplicate and restore cleanly', async () => {
        expect(detectFacet(MEMORY_SETTINGS_DEF, 'filter')).toBe('think-only');

        const initialCapture = MEMORY_SETTINGS_DEF.quickTiers.capture(memorySettingsStore, { owner: 'global' });

        await applyFacet(MEMORY_SETTINGS_DEF, 'filter', 'think-and-ui');
        expect(detectFacet(MEMORY_SETTINGS_DEF, 'filter')).toBe('think-and-ui');
        expect(state.extensionSettings.memory_lens.tagFilter.enabled).toBe(true);

        await applyFacet(MEMORY_SETTINGS_DEF, 'filter', 'off');
        expect(detectFacet(MEMORY_SETTINGS_DEF, 'filter')).toBe('off');
        expect(state.extensionSettings.memory_lens.tagFilter.enabled).toBe(false);

        // Restore removes tagFilter cleanly back to unset
        await MEMORY_SETTINGS_DEF.quickTiers.restore(memorySettingsStore, initialCapture);
        expect(state.extensionSettings.memory_lens?.tagFilter).toBeUndefined();
        expect(detectFacet(MEMORY_SETTINGS_DEF, 'filter')).toBe('think-only');

        // ignore-tags validation & deduplication
        const ignoreAction = MEMORY_SETTINGS_DEF.quickTiers.actions.find((a) => a.id === 'ignore-tags');
        expect(ignoreAction).toBeDefined();
        expect(ignoreAction.validate('')).toBe(false);
        expect(ignoreAction.validate('   ')).toBe(false);
        expect(ignoreAction.validate('ooc, <statusbar>, [time]')).toBe(true);
        expect(ignoreAction.describe('<ooc>')).toContain('ooc');

        const beforeTags = MEMORY_SETTINGS_DEF.quickTiers.capture(memorySettingsStore, { owner: 'global' });
        await ignoreAction.run(memorySettingsStore, '<thinking>, ooc, OOC, [status]');
        expect(memorySettingsStore.get('tagFilter.black')).toBe('think, thinking, ooc, [status]');
        // Custom black list falls out of preset options -> facet detect returns ''
        expect(detectFacet(MEMORY_SETTINGS_DEF, 'filter')).toBe('');

        await MEMORY_SETTINGS_DEF.quickTiers.restore(memorySettingsStore, beforeTags);
        expect(state.extensionSettings.memory_lens?.tagFilter).toBeUndefined();
    });

    test('6b. sparse override with pre-existing updateEvery restores prior value and deletes newly added llmVisibleRecentMessages', async () => {
        state.characters = [
            {
                avatar: 'alice.png',
                name: 'Alice',
                data: {
                    extensions: {
                        memory_graph: {
                            advancedOverride: { extractMinMessages: 9, updateEvery: 3 },
                        },
                    },
                },
            },
        ];
        state.characterId = 0;

        const before = MEMORY_SETTINGS_DEF.quickTiers.capture(memorySettingsStore, { owner: 'card' });
        await applyQuickTier(MEMORY_SETTINGS_DEF, 'fine');
        expect(state.characters[0].data.extensions.memory_graph.advancedOverride.updateEvery).toBe(1);
        expect(state.characters[0].data.extensions.memory_graph.advancedOverride.llmVisibleRecentMessages).toBe(8);

        await MEMORY_SETTINGS_DEF.quickTiers.restore(memorySettingsStore, before);
        const restored = state.characters[0].data.extensions.memory_graph.advancedOverride;
        expect(restored.extractMinMessages).toBe(9);
        expect(restored.updateEvery).toBe(3);
        expect('llmVisibleRecentMessages' in restored).toBe(false);
    });

    test('6c. check() and alerts() report missing settings, missing embedding profile in RAG mode, and all-auto-tasks-off warning', async () => {
        expect(MEMORY_SETTINGS_DEF.quickTiers.check(memorySettingsStore)).toEqual({ ok: true, missing: [] });
        expect(MEMORY_SETTINGS_DEF.quickTiers.alerts(memorySettingsStore)).toEqual([]);

        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: true,
            recallMethod: 'rag',
            embeddingProfileId: '',
        });
        const ragAlerts = MEMORY_SETTINGS_DEF.quickTiers.alerts(memorySettingsStore);
        expect(ragAlerts.map((a) => a.id)).toContain('missing-embedding-profile');

        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: true,
            autoExtractionEnabled: false,
            autoCompressionEnabled: false,
            recallEnabled: false,
            managedByOrchestration: false,
        });
        const autoAlerts = MEMORY_SETTINGS_DEF.quickTiers.alerts(memorySettingsStore);
        const offAlert = autoAlerts.find((a) => a.id === 'all-auto-tasks-off');
        expect(offAlert).toBeDefined();
        await offAlert.action.run();
        expect(getSettings().autoExtractionEnabled).toBe(true);
        expect(getSettings().autoCompressionEnabled).toBe(true);
        expect(getSettings().recallEnabled).toBe(true);

        state.extensionSettings.memory_graph = null;
        expect(MEMORY_SETTINGS_DEF.quickTiers.check(memorySettingsStore)).toEqual({ ok: false, missing: ['memory_graph'] });
    });

    test('7. hooks.wasConfiguredAtStartup() returns false on fresh defaults and true when enabled or custom schema/tagFilter exists', () => {
        const { wasConfiguredAtStartup } = MEMORY_SETTINGS_DEF.hooks;
        expect(wasConfiguredAtStartup()).toBe(false);

        // Empty uninitialized settings -> false
        state.extensionSettings.memory_graph = {};
        expect(wasConfiguredAtStartup()).toBe(false);

        // Enabled -> true
        state.extensionSettings.memory_graph = makeFreshSettings({ enabled: true });
        expect(wasConfiguredAtStartup()).toBe(true);

        // Custom global nodeTypeSchema -> true
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            nodeTypeSchema: [
                ...getDefaultNodeTypeSchema(),
                { id: 'custom_fact', label: 'Custom Fact', tableColumns: ['title'] },
            ],
        });
        expect(wasConfiguredAtStartup()).toBe(true);

        // Explicit tagFilter settings -> true
        state.extensionSettings.memory_graph = makeFreshSettings({ enabled: false });
        state.extensionSettings.memory_lens = {
            tagFilter: {
                enabled: false,
                active: 'default',
                presets: [{ id: 'default', name: 'Default', black: 'think, thinking', white: '' }],
            },
        };
        expect(wasConfiguredAtStartup()).toBe(true);

        // Active character card schemaOverride -> true
        delete state.extensionSettings.memory_lens;
        state.characters = [
            {
                avatar: 'alice.png',
                name: 'Alice',
                data: {
                    extensions: {
                        memory_graph: {
                            schemaOverride: [{ id: 'event', label: 'Event', tableColumns: ['summary'] }],
                        },
                    },
                },
            },
        ];
        state.characterId = 0;
        expect(wasConfiguredAtStartup()).toBe(true);
    });

    test('8. direct transition managed -> light avoids transient disable flip, restores snapshot auto-tasks, and uses a single saveSettings call', async () => {
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        });

        await mgApi.setManagedByOrchestration(true, { ensureEnabled: true });
        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('managed');

        const observedEnabledStates = [];
        const off = subscribeMemorySettings(() => {
            observedEnabledStates.push(Boolean(getSettings()?.enabled));
        });
        state.saveSettings.mockClear();
        state.setGlobalSelection.mockClear();

        try {
            await applyQuickTier(MEMORY_SETTINGS_DEF, 'light');
        } finally {
            off();
        }

        expect(detectQuickTier(MEMORY_SETTINGS_DEF)).toBe('light');
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        const s = getSettings();
        expect(s.enabled).toBe(true);
        expect(s.preOrchestrationSnapshot).toBeNull();
        expect(s.updateEvery).toBe(4);
        expect(s.llmVisibleRecentMessages).toBe(3);
        expect(s.autoExtractionEnabled).toBe(true);
        expect(s.autoCompressionEnabled).toBe(false);
        expect(s.recallEnabled).toBe(true);
        expect(observedEnabledStates.every((v) => v === true)).toBe(true);
        expect(state.setGlobalSelection).not.toHaveBeenCalledWith(expect.anything(), false);
        expect(state.saveSettings).toHaveBeenCalledTimes(1);
    });

    test('9. persistence failure rolls back light (global and sparse card-override) and off atomically', async () => {
        // (a) Global branch rollback from managed + disabled prior state
        const priorSnap = {
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        };
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            managedByOrchestration: true,
            preOrchestrationSnapshot: structuredClone(priorSnap),
            autoExtractionEnabled: false,
            autoCompressionEnabled: false,
            recallEnabled: false,
            updateEvery: 2,
            llmVisibleRecentMessages: 5,
        });
        state.saveSettings = jest.fn(async () => { throw new Error('global save failed'); });

        await expect(applyQuickTier(MEMORY_SETTINGS_DEF, 'light')).rejects.toThrow('global save failed');
        expect(getSettings().enabled).toBe(false);
        expect(getSettings().managedByOrchestration).toBe(true);
        expect(getSettings().preOrchestrationSnapshot).toEqual(priorSnap);
        expect(getSettings().autoExtractionEnabled).toBe(false);
        expect(getSettings().autoCompressionEnabled).toBe(false);
        expect(getSettings().recallEnabled).toBe(false);
        expect(getSettings().updateEvery).toBe(2);
        expect(getSettings().llmVisibleRecentMessages).toBe(5);

        // (b) Sparse card-override branch rollback when persistMemorySettings fails after card patch
        const customSchema = [{ id: 'event', label: 'Event', tableColumns: ['summary'] }];
        state.characters = [
            {
                avatar: 'alice.png',
                name: 'Alice',
                data: {
                    extensions: {
                        memory_graph: {
                            advancedOverride: { extractMinMessages: 9 },
                            schemaOverride: structuredClone(customSchema),
                        },
                    },
                },
            },
        ];
        state.characterId = 0;
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            managedByOrchestration: true,
            preOrchestrationSnapshot: structuredClone(priorSnap),
            autoExtractionEnabled: false,
            autoCompressionEnabled: false,
            recallEnabled: false,
            updateEvery: 2,
            llmVisibleRecentMessages: 5,
        });
        state.saveSettings = jest.fn(async () => { throw new Error('card settings save failed'); });

        await expect(applyQuickTier(MEMORY_SETTINGS_DEF, 'light')).rejects.toThrow('card settings save failed');
        expect(getSettings().enabled).toBe(false);
        expect(getSettings().managedByOrchestration).toBe(true);
        expect(getSettings().preOrchestrationSnapshot).toEqual(priorSnap);
        expect(getSettings().autoExtractionEnabled).toBe(false);
        expect(getSettings().autoCompressionEnabled).toBe(false);
        expect(getSettings().recallEnabled).toBe(false);
        const cardData = state.characters[0].data.extensions.memory_graph;
        expect(cardData.schemaOverride).toEqual(customSchema);
        expect(cardData.advancedOverride.extractMinMessages).toBe(9);
        expect('updateEvery' in cardData.advancedOverride).toBe(false);
        expect('llmVisibleRecentMessages' in cardData.advancedOverride).toBe(false);

        // (c) 'off' branch rollback on save failure
        state.characters = [];
        state.characterId = -1;
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: true,
            managedByOrchestration: true,
            preOrchestrationSnapshot: structuredClone(priorSnap),
            autoExtractionEnabled: false,
            autoCompressionEnabled: false,
            recallEnabled: false,
        });
        state.saveSettings = jest.fn(async () => { throw new Error('off save failed'); });

        await expect(applyQuickTier(MEMORY_SETTINGS_DEF, 'off')).rejects.toThrow('off save failed');
        expect(getSettings().enabled).toBe(true);
        expect(getSettings().managedByOrchestration).toBe(true);
        expect(getSettings().preOrchestrationSnapshot).toEqual(priorSnap);
        expect(getSettings().autoExtractionEnabled).toBe(false);
        expect(getSettings().autoCompressionEnabled).toBe(false);
        expect(getSettings().recallEnabled).toBe(false);

        // (d) Unmanaged global branch rollback when saveSettings fails from enabled: false
        state.extensionSettings.memory_graph = makeFreshSettings({
            enabled: false,
            updateEvery: 2,
            llmVisibleRecentMessages: 5,
        });
        state.saveSettings = jest.fn(async () => { throw new Error('unmanaged save failed'); });
        await expect(applyQuickTier(MEMORY_SETTINGS_DEF, 'light')).rejects.toThrow('unmanaged save failed');
        expect(getSettings().enabled).toBe(false);
        expect(getSettings().updateEvery).toBe(2);
        expect(getSettings().llmVisibleRecentMessages).toBe(5);
    });

    test('10. MEMORY_SETTINGS_DEF lorebook sync skips when worldInfo API is absent and logs via console.warn when worldInfo fails', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        activeCtx.loadWorldInfo = jest.fn(async () => { throw new Error('wi load boom'); });
        activeCtx.saveWorldInfo = jest.fn(async () => {});

        mainMod.setMemorySetting('enabled', true);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(activeCtx.loadWorldInfo).toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();
        const warnText = warnSpy.mock.calls.map((c) => String(c[0])).join(' ');
        expect(warnText).toContain('Failed to sync memory lorebook activation');
    });
});
