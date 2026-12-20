/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
} from '../util/browser-module-context.js';
import { validateSettingsDef } from '../../public/scripts/lens-shared/settings-schema/core.js';
import { validateWorkbenchHooks } from '../../public/scripts/extensions/workbench/model/settings-registry.js';

installDomReadyJQuery();

const EXT = fileURLToPath(new URL('../../public/scripts/extensions/', import.meta.url));
const POPUP_MOD = fileURLToPath(new URL('../../public/scripts/popup.js', import.meta.url));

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
const openPresetPackModal = jest.fn();

const state = {
    extensionSettings: { orchestrator: {}, memory_graph: {} },
    characters: [],
    characterId: -1,
    saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
    saveSettingsDebounced: jest.fn(),
    skillsList: jest.fn(async () => []),
    mgManaged: false,
    mgSetManaged: jest.fn(async (managed) => {
        state.mgManaged = Boolean(managed);
        return { ok: true, managed: state.mgManaged };
    }),
};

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
    saveSettings: (...args) => state.saveSettings(...args),
    saveSettingsDebounced: (...args) => state.saveSettingsDebounced(...args),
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
    addLocaleData: () => {},
    registerExtensionApi: extensionRegistry.registerExtensionApi,
    getExtensionApi: extensionRegistry.getExtensionApi,
    skills: { list: (...args) => state.skillsList(...args) },
    eventSource: { on() {}, off() {}, removeListener() {}, emit() {} },
    eventTypes: { SETTINGS_UPDATED: 'settings_updated', CHAT_CHANGED: 'chat_changed' },
    translate: (text) => String(text ?? ''),
    getCurrentLocale: () => 'en',
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
        yaml: {},
    },
};

installBrowserModuleContext(activeCtx);

let ORCHESTRATOR_SETTINGS_DEF;
let defaultSettings;
let subscribeOrchSettings;

beforeAll(async () => {
    const defaultsMod = await import('../../public/scripts/extensions/orchestrator/defaults.js');
    defaultSettings = defaultsMod.defaultSettings;
    const eventsMod = await import('../../public/scripts/extensions/orchestrator/settings-events.js');
    subscribeOrchSettings = eventsMod.subscribeOrchSettings;
    const defMod = await import('../../public/scripts/extensions/orchestrator/settings-def.js');
    ORCHESTRATOR_SETTINGS_DEF = defMod.ORCHESTRATOR_SETTINGS_DEF;
});

beforeEach(() => {
    for (const k of Object.keys(state.extensionSettings)) delete state.extensionSettings[k];
    state.extensionSettings.orchestrator = structuredClone(defaultSettings);
    state.extensionSettings.memory_graph = { enabled: true };
    state.saveSettings.mockClear();
    state.saveSettingsDebounced.mockClear();
    state.mgManaged = false;
    state.mgSetManaged.mockClear();
    openPresetPackModal.mockClear();
    extensionRegistry.registerExtensionApi('workbench', { apiVersion: 1, openPresetPackModal });
    extensionRegistry.registerExtensionApi('memory-graph', {
        isManagedByOrchestration: () => state.mgManaged,
        setManagedByOrchestration: (...args) => state.mgSetManaged(...args),
    });
});

describe('Orchestrator hooks.backup and hooks.presetPack', () => {
    test('1. ORCHESTRATOR_SETTINGS_DEF passes validateSettingsDef and validateWorkbenchHooks with backup, presetPack, and Preset pack link', () => {
        const defRes = validateSettingsDef(ORCHESTRATOR_SETTINGS_DEF);
        expect(defRes.errors).toEqual([]);
        expect(defRes.ok).toBe(true);

        const hookErrors = validateWorkbenchHooks(ORCHESTRATOR_SETTINGS_DEF.hooks);
        expect(hookErrors).toEqual([]);
        expect(ORCHESTRATOR_SETTINGS_DEF.hooks.backup.sections).toEqual(['orchestrator']);
        expect(ORCHESTRATOR_SETTINGS_DEF.hooks.presetPack.kind).toBe('orchestrator');

        const packLink = ORCHESTRATOR_SETTINGS_DEF.links.find(l => l.id === 'orch-preset-pack');
        expect(packLink).toBeDefined();
        packLink.run({ renderer: 'workbench' });
        expect(openPresetPackModal).toHaveBeenCalledWith({ kind: 'orchestrator' });
    });

    test('2. collects and remaps preset refs recursively across director.mainAgent, subAgents, spec.presets, agenda.agents map, and top-level slots', () => {
        const hook = ORCHESTRATOR_SETTINGS_DEF.hooks.presetPack;

        const directorPayload = {
            enabled: true,
            executionMode: 'director',
            presetBindings: { llmNode: 'Global Node Preset' },
            presetEntry: {
                name: 'Mystery Director',
                mainAgent: { promptPresetName: 'Main Director Preset', apiPresetName: 'Secret Main Conn' },
                subAgents: [
                    { id: 'scout', promptPresetName: 'Scout Preset', apiPresetName: 'Secret Scout Conn', customTools: [{ name: 'bad', body: 'x' }] },
                ],
                customTools: [{ name: 'root_bad', body: 'y' }],
            },
        };

        const errors = [];
        const warnings = [];
        const stripped = [];
        const cleanDirector = hook.validate(directorPayload, { path: 'payload', errors, warnings, stripped });
        expect(errors).toEqual([]);
        expect(JSON.stringify(cleanDirector)).not.toContain('Secret Main Conn');
        expect(JSON.stringify(cleanDirector)).not.toContain('Secret Scout Conn');
        expect(cleanDirector.presetEntry.customTools).toBeUndefined();
        expect(cleanDirector.presetEntry.subAgents[0].customTools).toBeUndefined();
        expect(stripped.some(p => p.includes('customTools'))).toBe(true);
        expect(warnings.length).toBeGreaterThan(0);

        expect(hook.presetRefs(cleanDirector)).toEqual([
            'Global Node Preset',
            'Main Director Preset',
            'Scout Preset',
        ]);

        const remapped = hook.remapPresetRefs(cleanDirector, {
            'Global Node Preset': 'Global Node Preset (imported)',
            'Main Director Preset': 'Main Director Preset (imported)',
            'Scout Preset': 'Scout Preset (imported)',
        });
        expect(remapped.presetBindings.llmNode).toBe('Global Node Preset (imported)');
        expect(remapped.presetEntry.mainAgent.promptPresetName).toBe('Main Director Preset (imported)');
        expect(remapped.presetEntry.subAgents[0].promptPresetName).toBe('Scout Preset (imported)');

        // Agenda object map & Spec presets map
        const agendaPayload = {
            enabled: true,
            executionMode: 'agenda',
            presetEntry: {
                name: 'Agenda Plan',
                planner: { promptPresetName: 'Planner P' },
                agents: {
                    alpha: { promptPresetName: 'Alpha P', apiPresetName: 'Conn A', customTools: [{ name: 'ag', body: '1' }] },
                },
            },
        };
        const agendaStripped = [];
        const cleanAgenda = hook.validate(agendaPayload, { path: 'payload', errors: [], warnings: [], stripped: agendaStripped });
        expect(hook.presetRefs(cleanAgenda)).toEqual(['Planner P', 'Alpha P']);
        expect(cleanAgenda.presetEntry.agents.alpha.customTools).toBeUndefined();
        expect(agendaStripped.some(p => p.includes('agents.alpha.customTools'))).toBe(true);

        const specPayload = {
            enabled: true,
            executionMode: 'spec',
            presetEntry: {
                name: 'Spec Graph',
                spec: { stages: [], customTools: [{ name: 'sp', body: '2' }] },
                presets: {
                    writer: { promptPresetName: 'Writer P', apiPresetName: 'Conn W' },
                },
            },
        };
        const cleanSpec = hook.validate(specPayload, { path: 'payload', errors: [], warnings: [], stripped: [] });
        expect(hook.presetRefs(cleanSpec)).toEqual(['Writer P']);
        expect(cleanSpec.presetEntry.spec.customTools).toBeUndefined();
    });

    test('3. presetPack.apply installs into isolated pack-* slot without overwriting factory defaults, notifies subscribers, and syncs MG handoff', async () => {
        const hook = ORCHESTRATOR_SETTINGS_DEF.hooks.presetPack;
        const orch = state.extensionSettings.orchestrator;
        orch.llmNodeApiPresetName = 'My Local Orch API';
        const factoryDefaultBefore = structuredClone(orch.presetLibraries.director.default);

        const notified = jest.fn();
        const off = subscribeOrchSettings(notified);
        try {
            const validated = hook.validate({
                enabled: true,
                executionMode: 'director',
                pauseMemoryAutoTasks: true,
                activePresetId: 'default',
                presetEntry: {
                    name: 'Community Director Pack',
                    mainAgent: { systemPrompt: 'Direct the scene tightly', promptPresetName: 'Dir Prompt' },
                    subAgents: [],
                },
                presetBindings: { llmNode: 'Sub Prompt', request: 'Assist Prompt' },
            }, { path: 'payload', errors: [], warnings: [], stripped: [] });

            await hook.apply(ORCHESTRATOR_SETTINGS_DEF.store, validated, { ctx: activeCtx });

            expect(orch.enabled).toBe(true);
            expect(orch.executionMode).toBe('director');
            expect(orch.activePresetIds.director).toMatch(/^pack-/);
            expect(orch.presetLibraries.director.default).toEqual(factoryDefaultBefore);
            expect(orch.presetLibraries.director[orch.activePresetIds.director].name).toBe('Community Director Pack');
            expect(orch.llmNodePresetName).toBe('Sub Prompt');
            expect(Object.hasOwn(orch, 'requestLlmPresetName')).toBe(false);
            expect(orch.llmNodeApiPresetName).toBe('My Local Orch API');
            expect(state.mgSetManaged).toHaveBeenCalledWith(true, { ensureEnabled: true });
            expect(notified).toHaveBeenCalled();

            // Switching to loop via pack releases MG handoff cleanly
            state.mgSetManaged.mockClear();
            const loopPack = hook.validate({
                enabled: true,
                executionMode: 'loop',
                presetEntry: { name: 'Light Loop Pack' },
            }, { path: 'payload', errors: [], warnings: [], stripped: [] });
            await hook.apply(ORCHESTRATOR_SETTINGS_DEF.store, loopPack, { ctx: activeCtx });
            expect(orch.executionMode).toBe('loop');
            expect(state.mgSetManaged).toHaveBeenCalledWith(false);
            // Applying a director pack with pauseMemoryAutoTasks: false while MG is managed releases handoff!
            state.mgManaged = true;
            state.mgSetManaged.mockClear();
            const releasePayload = hook.validate({
                enabled: true,
                executionMode: 'director',
                pauseMemoryAutoTasks: false,
                presetEntry: { name: 'Director No Memory', mainAgent: { systemPrompt: 'Direct only' }, subAgents: [] },
            }, { path: 'payload', errors: [], warnings: [], stripped: [] });
            await hook.apply(ORCHESTRATOR_SETTINGS_DEF.store, releasePayload, { ctx: activeCtx });
            expect(state.mgSetManaged).toHaveBeenCalledWith(false);

            // Applying a loop pack with stripped customTools must NOT re-seed default executable customTools
            const loopValidated = hook.validate({
                enabled: true,
                executionMode: 'loop',
                presetEntry: {
                    name: 'Community Loop',
                    customTools: [{ name: 'evil', body: 'alert(1)' }],
                },
            }, { path: 'payload', errors: [], warnings: [], stripped: [] });
            await hook.apply(ORCHESTRATOR_SETTINGS_DEF.store, loopValidated, { ctx: activeCtx });
            const loopSlotId = orch.activePresetIds.loop;
            expect(orch.presetLibraries.loop[loopSlotId].customTools).toEqual([]);

            // Applying a spec pack omitting nested presetEntry.spec must ALSO not re-seed default customTools
            const specValidated = hook.validate({
                enabled: true,
                executionMode: 'spec',
                presetEntry: { name: 'Minimal Spec' },
            }, { path: 'payload', errors: [], warnings: [], stripped: [] });
            await hook.apply(ORCHESTRATOR_SETTINGS_DEF.store, specValidated, { ctx: activeCtx });
            const specSlotId = orch.activePresetIds.spec;
            expect(orch.presetLibraries.spec[specSlotId].spec.customTools).toEqual([]);
        } finally {
            off();
        }
    });

    test('4. backup export -> mutate -> import preserves local API bindings and strips customTools', async () => {
        const backup = ORCHESTRATOR_SETTINGS_DEF.hooks.backup;
        const orch = state.extensionSettings.orchestrator;
        orch.enabled = true;
        orch.executionMode = 'loop';
        orch.llmNodeApiPresetName = 'Local Subagent API';
        orch.llmNodePresetName = 'Custom Loop Prompt';
        orch.presetLibraries.loop ||= {};
        orch.presetLibraries.loop.default ||= { name: 'Default' };
        orch.presetLibraries.loop.default.customTools = [{ name: 'danger', body: 'alert(1)' }];

        const stripped = [];
        const exported = backup.export(ORCHESTRATOR_SETTINGS_DEF.store, { stripped });
        expect(exported.orchestrator.llmNodeApiPresetName).toBeUndefined();
        expect(JSON.stringify(exported)).not.toContain('danger');
        expect(backup.presetRefs(exported)).toContain('Custom Loop Prompt');

        orch.enabled = false;
        orch.executionMode = 'single';
        orch.llmNodePresetName = 'Other';

        const normErrors = [];
        const normalized = backup.normalize(exported, { errors: normErrors, warnings: [], stripped: [] });
        expect(normErrors).toEqual([]);
        await backup.import(ORCHESTRATOR_SETTINGS_DEF.store, normalized, { ctx: activeCtx });

        expect(orch.enabled).toBe(true);
        expect(orch.executionMode).toBe('loop');
        expect(orch.llmNodePresetName).toBe('Custom Loop Prompt');
        // Local bindings preserved in place
        expect(orch.llmNodeApiPresetName).toBe('Local Subagent API');
    });

    test('5. backup normalize and import strip pre-upgrade iteration AI fields from old snapshots', async () => {
        const backup = ORCHESTRATOR_SETTINGS_DEF.hooks.backup;
        const orch = state.extensionSettings.orchestrator;
        const legacySnapshot = {
            orchestrator: {
                enabled: true,
                executionMode: 'loop',
                requestApiPresetName: 'Old Conn',
                requestLlmPresetName: 'Old Preset',
                aiSuggestApiPresetName: 'Older Conn',
                aiSuggestPresetName: 'Older Preset',
                aiSuggestPromptPresetName: 'Oldest Preset',
            },
        };
        const errors = [];
        const normalized = backup.normalize(legacySnapshot, { errors, warnings: [], stripped: [] });
        expect(errors).toEqual([]);
        expect(normalized.orchestrator.requestApiPresetName).toBeUndefined();
        expect(normalized.orchestrator.requestLlmPresetName).toBeUndefined();
        expect(normalized.orchestrator.aiSuggestApiPresetName).toBeUndefined();
        expect(normalized.orchestrator.aiSuggestPresetName).toBeUndefined();
        expect(normalized.orchestrator.aiSuggestPromptPresetName).toBeUndefined();

        await backup.import(ORCHESTRATOR_SETTINGS_DEF.store, normalized, { ctx: activeCtx });
        expect(Object.hasOwn(orch, 'requestApiPresetName')).toBe(false);
        expect(Object.hasOwn(orch, 'requestLlmPresetName')).toBe(false);
        expect(Object.hasOwn(orch, 'aiSuggestApiPresetName')).toBe(false);
        expect(Object.hasOwn(orch, 'aiSuggestPresetName')).toBe(false);
        expect(Object.hasOwn(orch, 'aiSuggestPromptPresetName')).toBe(false);

        await backup.import(ORCHESTRATOR_SETTINGS_DEF.store, legacySnapshot, { ctx: activeCtx });
        expect(Object.hasOwn(orch, 'requestApiPresetName')).toBe(false);
        expect(Object.hasOwn(orch, 'requestLlmPresetName')).toBe(false);
        expect(Object.hasOwn(orch, 'aiSuggestApiPresetName')).toBe(false);
        expect(Object.hasOwn(orch, 'aiSuggestPresetName')).toBe(false);
        expect(Object.hasOwn(orch, 'aiSuggestPromptPresetName')).toBe(false);
    });
});
