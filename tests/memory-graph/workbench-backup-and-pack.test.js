/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
} from '../util/browser-module-context.js';
import { validateSettingsDef } from '../../public/scripts/lens-shared/settings-schema/core.js';
import { validateWorkbenchHooks } from '../../public/scripts/extensions/workbench/model/settings-registry.js';

installDomReadyJQuery();

const extensionRegistry = createExtensionRegistry();
const openPresetPackModal = jest.fn();

const state = {
    extensionSettings: { memory_graph: {}, memory_lens: {} },
    characters: [],
    characterId: -1,
    saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
    saveSettingsDebounced: jest.fn(),
    setGlobalSelection: jest.fn(async () => false),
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
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'alice.png', file_name: 'chat' }),
    saveSettings: (...args) => state.saveSettings(...args),
    saveSettingsDebounced: (...args) => state.saveSettingsDebounced(...args),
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
    registerExtensionApi: extensionRegistry.registerExtensionApi,
    getExtensionApi: extensionRegistry.getExtensionApi,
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

let MEMORY_SETTINGS_DEF;
let defaultSettings;
let subscribeMemorySettings;

beforeAll(async () => {
    const defaultsMod = await import('../../public/scripts/extensions/memory-graph/defaults.js');
    defaultSettings = defaultsMod.defaultSettings;
    const eventsMod = await import('../../public/scripts/extensions/memory-graph/settings-events.js');
    subscribeMemorySettings = eventsMod.subscribeMemorySettings;
    const defMod = await import('../../public/scripts/extensions/memory-graph/settings-def.js');
    MEMORY_SETTINGS_DEF = defMod.MEMORY_SETTINGS_DEF;
});

beforeEach(() => {
    for (const k of Object.keys(state.extensionSettings)) delete state.extensionSettings[k];
    state.extensionSettings.memory_graph = structuredClone(defaultSettings);
    state.extensionSettings.memory_lens = {};
    state.characters.length = 0;
    state.characterId = -1;
    state.saveSettings.mockClear();
    state.saveSettingsDebounced.mockClear();
    openPresetPackModal.mockClear();
    extensionRegistry.registerExtensionApi('workbench', { apiVersion: 1, openPresetPackModal });
});

describe('Memory Graph hooks.backup and hooks.presetPack', () => {
    test('1. MEMORY_SETTINGS_DEF passes validateSettingsDef and validateWorkbenchHooks with backup, presetPack, and Preset pack link', () => {
        const defRes = validateSettingsDef(MEMORY_SETTINGS_DEF);
        expect(defRes.errors).toEqual([]);
        expect(defRes.ok).toBe(true);

        const hookErrors = validateWorkbenchHooks(MEMORY_SETTINGS_DEF.hooks);
        expect(hookErrors).toEqual([]);
        expect(MEMORY_SETTINGS_DEF.hooks.backup.sections).toEqual(['memory_graph', 'memory_lens']);
        expect(MEMORY_SETTINGS_DEF.hooks.presetPack.kind).toBe('memory');

        const packLink = MEMORY_SETTINGS_DEF.links.find(l => l.id === 'memory-preset-pack');
        expect(packLink).toBeDefined();
        packLink.run({ renderer: 'workbench' });
        expect(openPresetPackModal).toHaveBeenCalledWith({ kind: 'memory' });
    });

    test('2. presetPack validates real nodeTypeSchema (tableColumns, no arbitrary caps), CONFIG_FIELDS markers, recallMethod, tagFilter, and strips local bindings', () => {
        const hook = MEMORY_SETTINGS_DEF.hooks.presetPack;
        const mg = state.extensionSettings.memory_graph;
        mg.enabled = true;
        mg.extractApiPresetName = 'Local Claude Conn';
        mg.recallApiPresetName = 'Local OpenAI Conn';
        mg.embeddingProfileId = 'emb-secret-1';
        mg.rerankProfileId = 'rerank-secret-2';
        mg.extractPresetName = 'Mystery Extract';
        mg.recallPresetName = 'Mystery Recall';
        mg.ragRewriteLlmPresetName = 'Mystery Rewrite';
        mg.recallMethod = 'rag';
        mg.vectorTopK = 30;
        mg.ragDefaultPerTypeK = 5;
        mg.ragScoreThreshold = 0.35;
        state.extensionSettings.memory_lens = {
            tagFilter: {
                enabled: true,
                mirrorPrompt: false,
                active: 'default',
                presets: [
                    { id: 'default', name: 'Default', black: 'think,status', white: '' },
                    { id: 'rp', name: 'RP Clean', black: 'ooc, statusbar', white: 'story' },
                ],
            },
        };

        const stripped = [];
        const extracted = hook.extract(MEMORY_SETTINGS_DEF.store, { stripped });
        expect(extracted.enabled).toBe(true);
        expect(extracted.recallMethod).toBe('rag');
        expect(extracted.vectorTopK).toBe(30);
        expect(extracted.ragDefaultPerTypeK).toBe(5);
        expect(extracted.ragScoreThreshold).toBe(0.35);
        expect(extracted.presetBindings).toEqual({
            extract: 'Mystery Extract',
            recall: 'Mystery Recall',
            ragRewrite: 'Mystery Rewrite',
        });
        expect(extracted.tagFilter.black).toBe('think,status');
        expect(extracted.tagFilter.active).toBe('default');
        expect(extracted.tagFilter.presets).toHaveLength(2);
        expect(JSON.stringify(extracted)).not.toContain('Local Claude Conn');
        expect(JSON.stringify(extracted)).not.toContain('emb-secret-1');
        expect(Array.isArray(extracted.schema)).toBe(true);
        expect(Array.isArray(extracted.schema[0].tableColumns)).toBe(true);

        // Large schema (30 types, 28 columns) and long prompt (> 32000 chars) are NOT rejected by arbitrary caps
        const largeTypes = Array.from({ length: 30 }, (_, idx) => ({
            id: `clue_type_${idx}`,
            label: `Clue ${idx}`,
            tableName: `clue_type_${idx}`,
            tableColumns: Array.from({ length: 28 }, (_, c) => `col_${c}`),
            embeddingColumns: ['col_0'],
            columnHints: { col_0: 'detail' },
            primaryKeyColumns: ['col_0'],
            compression: { mode: 'none', threshold: 10, fanIn: 4, maxDepth: 2, keepRecentLeaves: 2, summarizeInstruction: '' },
        }));
        const longPrompt = `${'A'.repeat(35000)} {{nodes}} {{edges}}`;
        const errors = [];
        const warnings = [];
        const validated = hook.validate({
            ...extracted,
            recallMethod: 'hybrid',
            schema: largeTypes,
            prompts: { extractTemplate: longPrompt },
        }, { path: 'payload', errors, warnings, stripped: [] });
        expect(errors).toEqual([]);
        expect(validated.recallMethod).toBe('rag');
        expect(validated.schema).toHaveLength(30);
        expect(validated.schema[0].tableColumns).toHaveLength(28);
        expect(validated.prompts.extractTemplate).toBe(longPrompt);

        // Missing required markers in extractTemplate MUST fail validation
        const markerErrors = [];
        const bad = hook.validate({
            ...extracted,
            prompts: { extractTemplate: 'Missing both markers' },
        }, { path: 'payload', errors: markerErrors, warnings: [], stripped: [] });
        expect(bad).toBeNull();
        expect(markerErrors.some(e => e.code === 'missing_template_markers')).toBe(true);
    });

    test('3. presetPack.apply and backup.import preserve local API/embedding/rerank bindings and active card overrides while notifying subscribers', async () => {
        const packHook = MEMORY_SETTINGS_DEF.hooks.presetPack;
        const backupHook = MEMORY_SETTINGS_DEF.hooks.backup;

        const cardOverride = {
            schemaOverride: [{ id: 'card_only', label: 'Card Only', tableColumns: ['val'] }],
            advancedOverride: { extractMinMessages: 9 },
        };
        state.characters = [{ avatar: 'alice.png', data: { extensions: { memory_graph: structuredClone(cardOverride) } } }];
        state.characterId = 0;

        const mg = state.extensionSettings.memory_graph;
        mg.extractApiPresetName = 'My Local Extract Conn';
        mg.recallApiPresetName = 'My Local Recall Conn';
        mg.embeddingProfileId = 'local-embed-id';
        mg.rerankProfileId = 'local-rerank-id';

        const notified = jest.fn();
        const off = subscribeMemorySettings(notified);
        let filterEvents = 0;
        const origDispatch = globalThis.dispatchEvent;
        globalThis.dispatchEvent = (ev) => {
            if (ev?.type === 'memory-lens:tagfilter') filterEvents += 1;
            return origDispatch ? origDispatch.call(globalThis, ev) : true;
        };
        try {
            const payload = {
                enabled: true,
                autoExtractionEnabled: true,
                autoCompressionEnabled: false,
                recallEnabled: true,
                recallMethod: 'rag',
                cadence: { updateEvery: 3, extractBatchTurns: 4, extractContextTurns: 3, extractExcludeRecentTurns: 1, llmVisibleRecentMessages: 10 },
                tagFilter: {
                    enabled: true,
                    mirrorPrompt: false,
                    active: 'rp',
                    presets: [
                        { id: 'default', name: 'Default', black: 'think', white: '' },
                        { id: 'rp', name: 'RP Clean', black: 'thought,ui', white: 'story' },
                    ],
                },
                presetBindings: {
                    extract: 'Pack Extract',
                    recall: 'Pack Recall',
                    ragRewrite: 'Pack Rewrite',
                    request: 'Pack Request',
                },
            };

            expect(packHook.presetRefs(payload)).toEqual(['Pack Extract', 'Pack Recall', 'Pack Rewrite', 'Pack Request']);
            const remapped = packHook.remapPresetRefs(payload, {
                'Pack Extract': 'Pack Extract (imported)',
            });
            expect(remapped.presetBindings.extract).toBe('Pack Extract (imported)');

            const validatedPayload = packHook.validate(remapped, { path: 'payload', errors: [], warnings: [], stripped: [] });
            await packHook.apply(MEMORY_SETTINGS_DEF.store, validatedPayload, { ctx: activeCtx });

            expect(mg.enabled).toBe(true);
            expect(mg.autoCompressionEnabled).toBe(false);
            expect(mg.updateEvery).toBe(3);
            expect(mg.extractBatchTurns).toBe(4);
            expect(mg.extractPresetName).toBe('Pack Extract (imported)');
            expect(Object.hasOwn(mg, 'requestLlmPresetName')).toBe(false);
            // Real runtime memory_lens.tagFilter structure written & event emitted
            expect(state.extensionSettings.memory_lens.tagFilter.active).toBe('rp');
            expect(state.extensionSettings.memory_lens.tagFilter.presets).toHaveLength(2);
            expect(state.extensionSettings.memory_lens.tagFilter.presets[1].black).toBe('thought,ui');
            expect(state.extensionSettings.memory_lens.tagFilter.profiles).toBeUndefined();
            expect(filterEvents).toBeGreaterThanOrEqual(1);
            // Local bindings & card override untouched
            expect(mg.extractApiPresetName).toBe('My Local Extract Conn');
            expect(mg.recallApiPresetName).toBe('My Local Recall Conn');
            expect(mg.embeddingProfileId).toBe('local-embed-id');
            expect(mg.rerankProfileId).toBe('local-rerank-id');
            expect(state.characters[0].data.extensions.memory_graph).toEqual(cardOverride);
            expect(notified).toHaveBeenCalled();

            // Backup export -> mutate -> backup import round-trip
            const exported = backupHook.export(MEMORY_SETTINGS_DEF.store, { stripped: [] });
            expect(exported.memory_graph.extractApiPresetName).toBeUndefined();
            expect(exported.memory_graph.embeddingProfileId).toBeUndefined();
            expect(backupHook.presetRefs(exported)).toContain('Pack Extract (imported)');

            mg.enabled = false;
            mg.updateEvery = 9;
            mg.extractPresetName = 'Changed';

            const normErrors = [];
            const normalized = backupHook.normalize(exported, { errors: normErrors, warnings: [], stripped: [] });
            expect(normErrors).toEqual([]);
            const filterBeforeImport = filterEvents;
            await backupHook.import(MEMORY_SETTINGS_DEF.store, normalized, { ctx: activeCtx });

            expect(mg.enabled).toBe(true);
            expect(mg.updateEvery).toBe(3);
            expect(mg.extractPresetName).toBe('Pack Extract (imported)');
            expect(filterEvents).toBe(filterBeforeImport + 1);
            // Local bindings still preserved in place!
            expect(mg.extractApiPresetName).toBe('My Local Extract Conn');
            expect(mg.embeddingProfileId).toBe('local-embed-id');
        } finally {
            globalThis.dispatchEvent = origDispatch;
            off();
        }
    });

    test('4. backup normalize and import strip pre-upgrade iteration AI fields from old snapshots', async () => {
        const backupHook = MEMORY_SETTINGS_DEF.hooks.backup;
        const mg = state.extensionSettings.memory_graph;
        const legacySnapshot = {
            memory_graph: {
                enabled: true,
                updateEvery: 5,
                requestApiPresetName: 'Old Conn',
                requestLlmPresetName: 'Old Preset',
                schemaIterationApiPresetName: 'Older Conn',
                schemaIterationPresetName: 'Older Preset',
            },
        };
        const errors = [];
        const normalized = backupHook.normalize(legacySnapshot, { errors, warnings: [], stripped: [] });
        expect(errors).toEqual([]);
        expect(normalized.memory_graph.requestApiPresetName).toBeUndefined();
        expect(normalized.memory_graph.requestLlmPresetName).toBeUndefined();
        expect(normalized.memory_graph.schemaIterationApiPresetName).toBeUndefined();
        expect(normalized.memory_graph.schemaIterationPresetName).toBeUndefined();

        await backupHook.import(MEMORY_SETTINGS_DEF.store, normalized, { ctx: activeCtx });
        expect(mg.updateEvery).toBe(5);
        expect(Object.hasOwn(mg, 'requestApiPresetName')).toBe(false);
        expect(Object.hasOwn(mg, 'requestLlmPresetName')).toBe(false);
        expect(Object.hasOwn(mg, 'schemaIterationApiPresetName')).toBe(false);
        expect(Object.hasOwn(mg, 'schemaIterationPresetName')).toBe(false);

        // Even direct import without normalize strips legacy fields
        await backupHook.import(MEMORY_SETTINGS_DEF.store, legacySnapshot, { ctx: activeCtx });
        expect(Object.hasOwn(mg, 'requestApiPresetName')).toBe(false);
        expect(Object.hasOwn(mg, 'requestLlmPresetName')).toBe(false);
        expect(Object.hasOwn(mg, 'schemaIterationApiPresetName')).toBe(false);
        expect(Object.hasOwn(mg, 'schemaIterationPresetName')).toBe(false);
    });
});
