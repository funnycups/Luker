/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
} from '../util/browser-module-context.js';
import {
    applyQuickTier,
    describeQuickTiers,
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

const EXT = fileURLToPath(new URL('../../public/scripts/extensions/', import.meta.url));
const POPUP_MOD = fileURLToPath(new URL('../../public/scripts/popup.js', import.meta.url));

// Mock only UI workspace / popup / connection-resolver boundary modules so real
// orchestrator + memory-graph settings, quick-tiers, stores, and APIs run live.
jest.unstable_mockModule(`${EXT}orchestrator/lens/index.js`, () => ({
    createOrchWorkspace: () => ({ id: 'orch', title: 'Orchestration', mount: () => ({ destroy() {} }) }),
}));
jest.unstable_mockModule(`${EXT}connection-manager/profile-resolver.js`, () => ({
    getChatCompletionConnectionProfiles: () => [],
}));
jest.unstable_mockModule(POPUP_MOD, () => ({
    Popup: class {},
    callGenericPopup: async () => null,
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 100 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
}));

const extensionRegistry = createExtensionRegistry();
const eventListeners = new Map();

const state = {
    extensionSettings: {
        orchestrator: {},
        memory_graph: {},
    },
    characters: [],
    characterId: -1,
    groupId: null,
    saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
    saveSettingsDebounced: jest.fn(),
    skillsList: jest.fn(async () => [{ name: 'test-skill', scope: { kind: 'global' } }]),
    workbenchNotify: jest.fn(),
    writeExtensionField: null,
};

function defaultWriteExtensionField(charIndex, key, updater) {
    const character = state.characters[charIndex];
    if (!character) return false;
    character.data ||= {};
    character.data.extensions ||= {};
    const prev = structuredClone(character.data.extensions[key] || {});
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (next === activeCtx.constants.unset) {
        delete character.data.extensions[key];
    } else {
        character.data.extensions[key] = structuredClone(next);
    }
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
    get groupId() { return state.groupId; },
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: state.characters[state.characterId]?.avatar || '', file_name: 'chat' }),
    saveSettings: (...args) => state.saveSettings(...args),
    saveSettingsDebounced: (...args) => state.saveSettingsDebounced(...args),
    writeExtensionField: (...args) => (state.writeExtensionField || defaultWriteExtensionField)(...args),
    download: () => {},
    getFileText: async () => '',
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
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
    },
    skills: {
        list: (...args) => state.skillsList(...args),
    },
    addLocaleData: () => {},
    translate: (k) => String(k ?? ''),
    getCurrentLocale: () => 'en',
    registerExtensionApi: extensionRegistry.registerExtensionApi,
    getExtensionApi: (name) => {
        if (name === 'workbench') return { apiVersion: 1, notify: () => state.workbenchNotify() };
        return extensionRegistry.getExtensionApi(name);
    },
    eventSource: {
        on(evt, fn) {
            if (!eventListeners.has(evt)) eventListeners.set(evt, new Set());
            eventListeners.get(evt).add(fn);
        },
        off(evt, fn) {
            eventListeners.get(evt)?.delete(fn);
        },
        removeListener(evt, fn) {
            eventListeners.get(evt)?.delete(fn);
        },
        emit(evt, ...args) {
            for (const fn of [...(eventListeners.get(evt) || [])]) fn(...args);
        },
    },
    eventTypes: { SETTINGS_UPDATED: 'settings_updated', CHAT_CHANGED: 'chat_changed' },
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
        yaml: {},
    },
};

installBrowserModuleContext(() => activeCtx);

const mgMainMod = await import('../../public/scripts/extensions/memory-graph/main.js');
const mgAdvMod = await import('../../public/scripts/extensions/memory-graph/config-iteration/advanced-settings.js');
const mgOverridesMod = await import('../../public/scripts/extensions/memory-graph/character-overrides.js');
const mgSettingsDefMod = await import('../../public/scripts/extensions/memory-graph/settings-def.js');

const orchDefaultsMod = await import('../../public/scripts/extensions/orchestrator/defaults.js');
const orchPresetLibMod = await import('../../public/scripts/extensions/orchestrator/preset-library.js');
const orchSkillMod = await import('../../public/scripts/extensions/orchestrator/skill-resolution.js');
const orchEventsMod = await import('../../public/scripts/extensions/orchestrator/settings-events.js');
const orchQuickTiersMod = await import('../../public/scripts/extensions/orchestrator/quick-tiers.js');
const orchOverridesMod = await import('../../public/scripts/extensions/orchestrator/character-overrides.js');
const orchEditorStateMod = await import('../../public/scripts/extensions/orchestrator/editor-state.js');
const orchEditorPersistMod = await import('../../public/scripts/extensions/orchestrator/editor-persist.js');
const orchSettingsDefMod = await import('../../public/scripts/extensions/orchestrator/settings-def.js');
const conflictGuardMod = await import('../../public/scripts/extensions/orchestrator/lens/views/conflict-guard.js');
const sourceLukerMod = await import('../../public/scripts/extensions/orchestrator/lens/source-luker.js');

const { defaultSettings: mgDefaultSettings, getDefaultNodeTypeSchema, getSettings: getMgSettings, normalizeNodeTypeSchema } = mgMainMod;
const { normalizeAdvancedSettings } = mgAdvMod;
const { configure: configureMgOverrides } = mgOverridesMod;
const { MEMORY_SETTINGS_DEF } = mgSettingsDefMod;

const { defaultSettings: orchDefaultSettings, createFactoryPresetForMode } = orchDefaultsMod;
const { migrateGlobalLegacyToLibraries } = orchPresetLibMod;
const { invalidateSkillInventory, resolveAgentVisibleSkills } = orchSkillMod;
const { ORCH_CONFIG_CHANGED_EVENT, subscribeOrchSettings } = orchEventsMod;
const { ORCHESTRATOR_QUICK_TIERS, syncOrchestratorMemoryHandoff } = orchQuickTiersMod;
const { applyCharacterExecutionModeForAvatar } = orchOverridesMod;
const { initializeUiState, syncCharacterEditorWithActiveAvatar } = orchEditorStateMod;
const { setCharacterActivePresetForSavedMode } = orchEditorPersistMod;
const { ORCHESTRATOR_SETTINGS_DEF, orchestratorSettingsStore } = orchSettingsDefMod;
const { renderMemoryConflictCard } = conflictGuardMod;
const { createLukerSource } = sourceLukerMod;

function makeFreshMgSettings(overrides = {}) {
    return {
        ...structuredClone(mgDefaultSettings),
        nodeTypeSchema: getDefaultNodeTypeSchema(),
        ...overrides,
    };
}

function makeFreshOrchSettings(overrides = {}) {
    const base = structuredClone(orchDefaultSettings);
    migrateGlobalLegacyToLibraries(base);
    return {
        ...base,
        ...overrides,
    };
}

function makeFakeRegistry() {
    const defs = [MEMORY_SETTINGS_DEF, ORCHESTRATOR_SETTINGS_DEF];
    return {
        getSettingsDefs: ({ withQuickTiers = false } = {}) => defs.filter(d => !withQuickTiers || d.quickTiers),
        getSettingsDef: (id) => defs.find(d => d.id === id) || null,
    };
}

describe('orchestrator quickTiers & bidirectional memory-graph handoff', () => {
    let mgApi;
    let notifySpy;
    let unsubOrch;

    beforeAll(() => {
        mgApi = extensionRegistry.getExtensionApi('memory-graph');
    });

    beforeEach(() => {
        eventListeners.clear();
        for (const key of Object.keys(state.extensionSettings)) {
            delete state.extensionSettings[key];
        }
        state.extensionSettings.memory_graph = makeFreshMgSettings();
        state.extensionSettings.orchestrator = makeFreshOrchSettings();
        state.characters = [];
        state.characterId = -1;
        state.groupId = null;
        state.saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' }));
        state.saveSettingsDebounced = jest.fn();
        state.skillsList = jest.fn(async () => [{ name: 'test-skill', scope: { kind: 'global' } }]);
        state.workbenchNotify = jest.fn();
        state.writeExtensionField = null;

        configureMgOverrides({
            MODULE_NAME: 'memory_graph',
            defaultSettings: mgDefaultSettings,
            normalizeNodeTypeSchema,
            normalizeAdvancedSettings,
            getSettings: getMgSettings,
        });

        invalidateSkillInventory();
        notifySpy = jest.fn();
        unsubOrch = subscribeOrchSettings(notifySpy);
    });

    afterEach(() => {
        unsubOrch?.();
        jest.restoreAllMocks();
        document.body.innerHTML = '';
    });

    test('ORCHESTRATOR_SETTINGS_DEF passes schema & hook validation with expected quickTiers', () => {
        expect(validateSettingsDef(ORCHESTRATOR_SETTINGS_DEF)).toEqual({ ok: true, errors: [] });
        expect(validateWorkbenchHooks(ORCHESTRATOR_SETTINGS_DEF.hooks)).toEqual([]);
        expect(listQuickTierChoices(ORCHESTRATOR_SETTINGS_DEF).map(c => c.value)).toEqual([
            'off',
            'light-guide',
            'director-standard',
            'director-memory',
        ]);
        const dirMem = ORCHESTRATOR_QUICK_TIERS.tiers.find(t => t.id === 'director-memory');
        expect(dirMem?.requires).toEqual(['memory-graph']);
    });

    test('1. light-guide sets enabled: true, executionMode: loop via orchestratorSettingsStore, syncs singleAgentModeEnabled: false, and invalidates skill inventory', async () => {
        state.extensionSettings.orchestrator = makeFreshOrchSettings({
            enabled: false,
            executionMode: 'single',
            singleAgentModeEnabled: true,
        });

        // Warm skill inventory cache first.
        await resolveAgentVisibleSkills({ modeProfile: {}, agentConfig: null, runtimeContext: {} });
        await resolveAgentVisibleSkills({ modeProfile: {}, agentConfig: null, runtimeContext: {} });
        expect(state.skillsList).toHaveBeenCalledTimes(1);

        expect(await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'light-guide')).toBe(true);

        const orch = state.extensionSettings.orchestrator;
        expect(orch.enabled).toBe(true);
        expect(orch.executionMode).toBe('loop');
        expect(orch.singleAgentModeEnabled).toBe(false);
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('light-guide');
        expect(describeQuickTiers(ORCHESTRATOR_SETTINGS_DEF)).toMatchObject({
            tierId: 'light-guide',
            enabled: true,
        });

        // Skill inventory cache was invalidated by executionMode change.
        await resolveAgentVisibleSkills({ modeProfile: {}, agentConfig: null, runtimeContext: {} });
        expect(state.skillsList).toHaveBeenCalledTimes(2);
    });

    test('2. director-memory enables Memory Graph, hands off auto-tasks, switches factory default -> default-full, preserves custom user preset, and detects director-memory', async () => {
        state.extensionSettings.memory_graph = makeFreshMgSettings({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        });
        state.extensionSettings.orchestrator = makeFreshOrchSettings({
            enabled: false,
            executionMode: 'loop',
            activePresetIds: {
                ...makeFreshOrchSettings().activePresetIds,
                director: 'default',
            },
        });

        const spy = jest.spyOn(mgApi, 'setManagedByOrchestration');

        expect(await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory')).toBe(true);

        const orch = state.extensionSettings.orchestrator;
        const mg = state.extensionSettings.memory_graph;
        expect(orch.enabled).toBe(true);
        expect(orch.executionMode).toBe('director');
        expect(orch.singleAgentModeEnabled).toBe(false);
        expect(orch.activePresetIds.director).toBe('default-full');
        expect(spy).toHaveBeenCalledWith(true, expect.objectContaining({ ensureEnabled: true }));
        expect(mg.enabled).toBe(true);
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        expect(mg.autoExtractionEnabled).toBe(false);
        expect(mg.autoCompressionEnabled).toBe(false);
        expect(mg.recallEnabled).toBe(false);
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('director-memory');

        // Custom user director preset ID must be preserved instead of overwritten by 'default-full'.
        await mgApi.setManagedByOrchestration(false);
        const factoryDir = createFactoryPresetForMode('director');
        state.extensionSettings.orchestrator.presetLibraries.director.custom_dir = {
            ...structuredClone(factoryDir[0]),
            name: 'My Custom Director',
        };
        state.extensionSettings.orchestrator.activePresetIds.director = 'custom_dir';

        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(state.extensionSettings.orchestrator.activePresetIds.director).toBe('custom_dir');
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('director-memory');
    });

    test('3. director-standard sets director mode, switches factory default-full -> default, preserves custom user presets, and releases Memory Graph', async () => {
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(state.extensionSettings.orchestrator.activePresetIds.director).toBe('default-full');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        const spy = jest.spyOn(mgApi, 'setManagedByOrchestration');
        expect(await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-standard')).toBe(true);

        expect(state.extensionSettings.orchestrator.enabled).toBe(true);
        expect(state.extensionSettings.orchestrator.executionMode).toBe('director');
        expect(state.extensionSettings.orchestrator.activePresetIds.director).toBe('default');
        expect(spy).toHaveBeenCalledWith(false);
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('director-standard');

        // Custom user preset ID preserved when applying director-standard.
        const factoryDir = createFactoryPresetForMode('director');
        state.extensionSettings.orchestrator.presetLibraries.director.custom_min = {
            ...structuredClone(factoryDir[1]),
            name: 'My Minimal Custom',
        };
        state.extensionSettings.orchestrator.activePresetIds.director = 'custom_min';
        await mgApi.setManagedByOrchestration(true, { ensureEnabled: true });

        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-standard');
        expect(state.extensionSettings.orchestrator.activePresetIds.director).toBe('custom_min');
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('director-standard');
    });

    test('4. detect() returns "" (Custom/conflict) when director + default-full runs alongside enabled unmanaged Memory Graph, and for advanced modes', async () => {
        state.extensionSettings.orchestrator = makeFreshOrchSettings({
            enabled: true,
            executionMode: 'director',
            activePresetIds: {
                ...makeFreshOrchSettings().activePresetIds,
                director: 'default-full',
            },
        });
        state.extensionSettings.memory_graph = makeFreshMgSettings({
            enabled: true,
            managedByOrchestration: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: true,
            recallEnabled: true,
        });

        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('');

        // Also verify conflict alert & describe() text in conflict state
        expect(describeQuickTiers(ORCHESTRATOR_SETTINGS_DEF).statusText).toBe('Custom · Memory conflict');
        const conflictAlerts = ORCHESTRATOR_QUICK_TIERS.alerts(orchestratorSettingsStore);
        const conflictAlert = conflictAlerts.find(a => a.id === 'memory-graph-director-conflict');
        expect(conflictAlert).toBeDefined();
        await conflictAlert.action.run();
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('director-memory');
        await mgApi.setManagedByOrchestration(false);
        state.extensionSettings.orchestrator.executionMode = 'director';

        // Advanced modes (spec, agenda, single) also report ''
        for (const advMode of ['spec', 'agenda', 'single']) {
            state.extensionSettings.orchestrator.executionMode = advMode;
            expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('');
        }
    });

    test('5. disabling Orchestrator or leaving director mode from ANY entry point automatically calls mgApi.setManagedByOrchestration(false)', async () => {
        // (a) Via orchestratorSettingsStore.set('enabled', false)
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        const spy = jest.spyOn(mgApi, 'setManagedByOrchestration');

        await orchestratorSettingsStore.set('enabled', false);
        expect(spy).toHaveBeenCalledWith(false);
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        // (b) Via orchestratorSettingsStore.set('executionMode', 'loop')
        spy.mockClear();
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        await orchestratorSettingsStore.set('executionMode', 'loop');
        expect(spy).toHaveBeenCalledWith(false);
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        // (c) Via syncOrchestratorMemoryHandoff(ctx) directly
        spy.mockClear();
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        state.extensionSettings.orchestrator.executionMode = 'spec';
        expect(await syncOrchestratorMemoryHandoff(activeCtx)).toBe(true);
        expect(spy).toHaveBeenCalledWith(false);
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        // (d) Via Orchestra Lens source.setEnabled(false) and source.setMode('loop')
        const source = createLukerSource({ getContext: () => activeCtx });
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        spy.mockClear();
        await source.setEnabled(false);
        expect(spy).toHaveBeenCalledWith(false);
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        spy.mockClear();
        await source.setMode('loop');
        expect(spy).toHaveBeenCalledWith(false);
        expect(mgApi.isManagedByOrchestration()).toBe(false);
    });

    test('6. when active character card pins override.mode, quickTiers.apply does NOT overwrite it and alerts() reports an actionable notice', async () => {
        state.characters = [
            {
                avatar: 'alice.png',
                name: 'Alice',
                data: {
                    extensions: {
                        orchestrator: {
                            override: { mode: 'director' },
                        },
                    },
                },
            },
        ];
        state.characterId = 0;

        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'light-guide');

        expect(state.characters[0].data.extensions.orchestrator.override.mode).toBe('director');
        expect(state.extensionSettings.orchestrator.executionMode).toBe('loop');

        const alerts = ORCHESTRATOR_QUICK_TIERS.alerts(orchestratorSettingsStore);
        expect(alerts.length).toBeGreaterThanOrEqual(1);
        const pinAlert = alerts.find(a => a.id === 'character-pinned-mode');
        expect(pinAlert).toBeDefined();
        expect(pinAlert.text()).toContain('Alice');
        expect(pinAlert.action).toBeDefined();

        // Clicking alert action switches global mode to card's pinned mode cleanly.
        await pinAlert.action.run();
        expect(state.extensionSettings.orchestrator.executionMode).toBe('director');

        // Card-active preset override without mode mismatch reports character-active-override.
        state.characters[0].data.extensions.orchestrator = {
            override: { mode: 'director' },
            presetLibraries: { director: { card_dir: { ...structuredClone(createFactoryPresetForMode('director')[0]), name: 'Card Dir' } } },
            activePresetIds: { director: 'card_dir' },
        };
        const overrideAlerts = ORCHESTRATOR_QUICK_TIERS.alerts(orchestratorSettingsStore);
        expect(overrideAlerts.some(a => a.id === 'character-active-override')).toBe(true);
    });

    test('7. conflict-guard.js renders an active Hand off to Orchestration button invoking setManagedByOrchestration(true) and saveSettings()', async () => {
        state.extensionSettings.memory_graph = makeFreshMgSettings({
            enabled: true,
            autoExtractionEnabled: true,
            autoCompressionEnabled: true,
            recallEnabled: true,
            managedByOrchestration: false,
        });
        const fullProfile = createFactoryPresetForMode('director')[0];
        const spy = jest.spyOn(mgApi, 'setManagedByOrchestration');
        const onResolved = jest.fn();
        const notify = jest.fn();
        const configEventSpy = jest.fn();
        activeCtx.eventSource.on(ORCH_CONFIG_CHANGED_EVENT, configEventSpy);

        const card = renderMemoryConflictCard({
            ctx: activeCtx,
            mode: 'director',
            profile: fullProfile,
            onResolved,
            notify,
        });
        expect(card).not.toBeNull();
        document.body.appendChild(card);

        const btn = card.querySelector('button');
        expect(btn).not.toBeNull();
        expect(btn.textContent).toContain('Hand off to Orchestration');

        state.saveSettings.mockClear();
        btn.click();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(spy).toHaveBeenCalledWith(true);
        expect(state.saveSettings).toHaveBeenCalled();
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        expect(configEventSpy).toHaveBeenCalled();
        expect(state.workbenchNotify).toHaveBeenCalled();
        expect(onResolved).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalled();

        // When saveSettings rejects on a mocked mgApi, button handler rolls back and reports error.
        await mgApi.setManagedByOrchestration(false);
        state.saveSettings = jest.fn(async () => { throw new Error('persist blocked'); });
        const card2 = renderMemoryConflictCard({
            ctx: activeCtx,
            mode: 'director',
            profile: fullProfile,
            onResolved: jest.fn(),
            notify,
        });
        document.body.appendChild(card2);
        notify.mockClear();
        card2.querySelector('button').click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('persist blocked'), { error: true });
    });

    test('8. Review Focus #4: capture() + apply(off) + restore(before) paired with Memory Graph brings both extensions back to director-memory + managedByOrchestration: true', async () => {
        // Seed initial MG switches before entering director-memory
        state.extensionSettings.memory_graph = makeFreshMgSettings({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        });

        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        // (a) Direct capture() / restore() pair
        const orchBefore = ORCHESTRATOR_QUICK_TIERS.capture(orchestratorSettingsStore, { owner: 'global' });
        const mgBefore = MEMORY_SETTINGS_DEF.quickTiers.capture(mgSettingsDefMod.memorySettingsStore, { owner: 'global' });

        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'off');
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('off');
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        expect(state.extensionSettings.memory_graph.enabled).toBe(false);

        await ORCHESTRATOR_QUICK_TIERS.restore(orchestratorSettingsStore, orchBefore);
        await MEMORY_SETTINGS_DEF.quickTiers.restore(mgSettingsDefMod.memorySettingsStore, mgBefore);

        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('director-memory');
        expect(state.extensionSettings.orchestrator.enabled).toBe(true);
        expect(state.extensionSettings.orchestrator.executionMode).toBe('director');
        expect(state.extensionSettings.orchestrator.activePresetIds.director).toBe('default-full');
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        expect(state.extensionSettings.memory_graph.enabled).toBe(true);
        expect(state.extensionSettings.memory_graph.autoExtractionEnabled).toBe(false);
        expect(state.extensionSettings.memory_graph.autoCompressionEnabled).toBe(false);
        expect(state.extensionSettings.memory_graph.recallEnabled).toBe(false);
        expect(state.extensionSettings.memory_graph.preOrchestrationSnapshot).toEqual({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
        });

        // (b) Workbench modules.js captureModules / diffCaptures / revertChanges round-trip
        const registry = makeFakeRegistry();
        const wbBefore = captureModules(activeCtx, { modules: ['orchestrator', 'memory-graph'], owner: 'global', registry, core: false });
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'off');
        const wbAfter = captureModules(activeCtx, { modules: ['orchestrator', 'memory-graph'], owner: 'global', registry, core: false });
        const changes = diffCaptures(wbBefore, wbAfter);
        expect(changes.length).toBeGreaterThan(0);

        await revertChanges(activeCtx, changes, { registry });
        expect(detectQuickTier(ORCHESTRATOR_SETTINGS_DEF)).toBe('director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        expect(state.extensionSettings.memory_graph.enabled).toBe(true);
        expect(state.extensionSettings.memory_graph.autoExtractionEnabled).toBe(false);
    });

    test('9. rollback on persistence error leaves neither Orchestrator nor Memory Graph half-mutated, and hooks.wasConfiguredAtStartup + check() work accurately', async () => {
        // wasConfiguredAtStartup: false on fresh/factory defaults
        const { wasConfiguredAtStartup } = ORCHESTRATOR_SETTINGS_DEF.hooks;
        expect(wasConfiguredAtStartup()).toBe(false);

        // Enabled -> true
        state.extensionSettings.orchestrator.enabled = true;
        expect(wasConfiguredAtStartup()).toBe(true);

        // Non-loop mode -> true
        state.extensionSettings.orchestrator = makeFreshOrchSettings({ enabled: false, executionMode: 'director' });
        expect(wasConfiguredAtStartup()).toBe(true);

        // Custom preset -> true
        state.extensionSettings.orchestrator = makeFreshOrchSettings({ enabled: false, executionMode: 'loop' });
        state.extensionSettings.orchestrator.presetLibraries.loop.custom_loop = {
            ...structuredClone(state.extensionSettings.orchestrator.presetLibraries.loop.default),
            name: 'Custom Loop',
        };
        expect(wasConfiguredAtStartup()).toBe(true);

        // Reset to fresh loop off
        state.extensionSettings.orchestrator = makeFreshOrchSettings({ enabled: false, executionMode: 'loop' });
        expect(wasConfiguredAtStartup()).toBe(false);

        // Rollback when saveSettings fails during director-memory
        state.extensionSettings.orchestrator.activePresetIds.director = 'default';
        state.extensionSettings.memory_graph = makeFreshMgSettings({ enabled: false, managedByOrchestration: false });
        state.saveSettings = jest.fn(async () => { throw new Error('disk full'); });
        await expect(applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory')).rejects.toThrow('disk full');
        expect(state.extensionSettings.orchestrator.enabled).toBe(false);
        expect(state.extensionSettings.orchestrator.executionMode).toBe('loop');
        expect(state.extensionSettings.orchestrator.activePresetIds.director).toBe('default');
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        expect(state.extensionSettings.memory_graph.enabled).toBe(false);

        // Rollback when mgApi fails during off from director-memory
        state.saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' }));
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        jest.spyOn(mgApi, 'setManagedByOrchestration').mockRejectedValueOnce(new Error('mg handoff fail'));
        await expect(applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'off')).rejects.toThrow('mg handoff fail');
        expect(state.extensionSettings.orchestrator.enabled).toBe(true);
        expect(state.extensionSettings.orchestrator.executionMode).toBe('director');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        // Rollback when orchestratorSettingsStore.set('enabled', false) fails to release MG
        jest.spyOn(mgApi, 'setManagedByOrchestration').mockRejectedValueOnce(new Error('store release fail'));
        await expect(orchestratorSettingsStore.set('enabled', false)).rejects.toThrow('store release fail');
        expect(state.extensionSettings.orchestrator.enabled).toBe(true);
        expect(state.extensionSettings.orchestrator.executionMode).toBe('director');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        // Unseeded settings object -> director-memory seeds & rolls back cleanly on error
        state.extensionSettings.orchestrator = { enabled: false };
        state.extensionSettings.memory_graph = makeFreshMgSettings({ enabled: false, managedByOrchestration: false });
        state.saveSettings = jest.fn(async () => { throw new Error('unseeded save fail'); });
        await expect(applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory')).rejects.toThrow('unseeded save fail');
        expect(state.extensionSettings.orchestrator).toEqual({ enabled: false });
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        // check()
        expect(ORCHESTRATOR_QUICK_TIERS.check(orchestratorSettingsStore)).toEqual({ ok: true, missing: [] });
        state.extensionSettings.orchestrator = null;
        expect(ORCHESTRATOR_QUICK_TIERS.check(orchestratorSettingsStore)).toEqual({ ok: false, missing: ['orchestrator'] });
    });

    test('10. applyCharacterExecutionModeForAvatar, card switch, pinMode, clearCharacter, and setCharacterActivePresetForSavedMode release Memory Graph when leaving director', async () => {
        const makeLoopCard = (avatar, name) => ({
            avatar,
            name,
            data: {
                extensions: {
                    orchestrator: {
                        override: { mode: 'loop' },
                        presetLibraries: {
                            loop: {
                                card_loop: { ...structuredClone(createFactoryPresetForMode('loop')), name: 'Card Loop' },
                            },
                        },
                        activePresetIds: { loop: 'card_loop' },
                    },
                },
            },
        });
        const makeDualModeCard = (avatar, name, pinned = 'director') => ({
            avatar,
            name,
            data: {
                extensions: {
                    orchestrator: {
                        override: { mode: pinned },
                        presetLibraries: {
                            director: {
                                card_dir: { ...structuredClone(createFactoryPresetForMode('director')[0]), name: 'Card Director' },
                            },
                            loop: {
                                card_loop: { ...structuredClone(createFactoryPresetForMode('loop')), name: 'Card Loop' },
                            },
                        },
                        activePresetIds: { director: 'card_dir', loop: 'card_loop' },
                    },
                },
            },
        });

        // (a) Direct applyCharacterExecutionModeForAvatar switching director -> loop releases Memory Graph
        state.extensionSettings.memory_graph = makeFreshMgSettings({
            enabled: false,
            autoExtractionEnabled: true,
            autoCompressionEnabled: true,
            recallEnabled: true,
        });
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        state.characters = [makeLoopCard('bob.png', 'Bob')];
        state.characterId = 0;
        const changed = applyCharacterExecutionModeForAvatar(activeCtx, state.extensionSettings.orchestrator, 'bob.png');
        expect(changed).toBe(true);
        expect(state.extensionSettings.orchestrator.executionMode).toBe('loop');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mgApi.isManagedByOrchestration()).toBe(false);
        expect(state.extensionSettings.memory_graph.enabled).toBe(false);

        // (b) syncCharacterEditorWithActiveAvatar (CHAT_CHANGED card switch) switching director -> loop releases Memory Graph
        state.characters = [
            { avatar: 'plain.png', name: 'Plain', data: { extensions: {} } },
            makeLoopCard('carol.png', 'Carol'),
        ];
        state.characterId = 0;
        initializeUiState(activeCtx);
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        state.characterId = 1;
        syncCharacterEditorWithActiveAvatar(activeCtx);
        expect(state.extensionSettings.orchestrator.executionMode).toBe('loop');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        // If release rejects during sync card switch, console.error surfaces it without an unhandled rejection
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        state.characterId = 0;
        syncCharacterEditorWithActiveAvatar(activeCtx);
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        jest.spyOn(mgApi, 'setManagedByOrchestration').mockRejectedValueOnce(new Error('card switch mg release failed'));
        state.characterId = 1;
        syncCharacterEditorWithActiveAvatar(activeCtx);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(errorSpy).toHaveBeenCalled();
        errorSpy.mockRestore();

        // (c) Orchestra Lens presets.pinMode transitioning director -> loop awaits handoff release
        const source = createLukerSource({ getContext: () => activeCtx });
        state.characters = [makeDualModeCard('dana.png', 'Dana', 'director')];
        state.characterId = 0;
        initializeUiState(activeCtx);
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        const loadedBeforePin = await source.load();
        await source.presets.pinMode(loadedBeforePin.target, 'loop');
        expect(state.extensionSettings.orchestrator.executionMode).toBe('loop');
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        // If MG release fails during awaited pinMode, the error rejects rather than disappearing silently.
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);
        jest.spyOn(mgApi, 'setManagedByOrchestration').mockRejectedValueOnce(new Error('pinMode mg fail'));
        const loadedPinErr = await source.load();
        await expect(source.presets.pinMode(loadedPinErr.target, 'loop')).rejects.toThrow('pinMode mg fail');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        // (d) Orchestra Lens presets.clearCharacter removing director while loop library remains releases Memory Graph
        state.characters = [makeDualModeCard('erin.png', 'Erin', 'director')];
        state.characterId = 0;
        initializeUiState(activeCtx);
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        const loadedBeforeClear = await source.load();
        await source.presets.clearCharacter(loadedBeforeClear.target);
        expect(state.extensionSettings.orchestrator.executionMode).toBe('loop');
        expect(mgApi.isManagedByOrchestration()).toBe(false);

        // (e) setCharacterActivePresetForSavedMode transitioning director -> spec releases Memory Graph
        state.characters = [{
            avatar: 'faye.png',
            name: 'Faye',
            data: {
                extensions: {
                    orchestrator: {
                        override: { mode: 'spec' },
                        presetLibraries: {
                            spec: {
                                card_spec: { ...structuredClone(createFactoryPresetForMode('spec')), name: 'Card Spec' },
                            },
                        },
                        activePresetIds: { spec: 'card_spec' },
                    },
                },
            },
        }];
        state.characterId = 0;
        initializeUiState(activeCtx);
        await applyQuickTier(ORCHESTRATOR_SETTINGS_DEF, 'director-memory');
        expect(mgApi.isManagedByOrchestration()).toBe(true);

        const switchRes = await setCharacterActivePresetForSavedMode(activeCtx, state.extensionSettings.orchestrator, 'faye.png', 'card_spec');
        expect(switchRes).toEqual({ ok: true, mode: 'spec' });
        expect(state.extensionSettings.orchestrator.executionMode).toBe('spec');
        expect(mgApi.isManagedByOrchestration()).toBe(false);
    });
});
