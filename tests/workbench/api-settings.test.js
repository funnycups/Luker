/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { createApiSettingsPage } from '../../public/scripts/extensions/workbench/pages/api-settings.js';
import { BUILTIN_PRESET_REFS } from '../../public/scripts/lib/builtin-presets.js';
import {
    createQuickApiProfile,
    deleteApiProfile,
    fetchApiModels,
    getApiConnectionsState,
    openPlugDrawer,
    readSplitAuxiliaryModels,
    selectMainApiProfile,
    setAuxiliaryApiConfig,
    setSplitAuxiliaryEnabled,
    subscribe,
    updateSplitAuxiliaryModel,
    updateSplitAuxiliaryPreset,
} from '../../public/scripts/extensions/workbench/source-luker.js';
import { listAiSlots } from '../../public/scripts/extensions/workbench/model/modules.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { registerStandardPlugins } from './_plugin-defs.js';

/**
 * A Workbench registry holding the plugins' real settings declarations: the AI slots (memory extract /
 * recall / embedding / rerank, orchestration sub-assistant, search agent) are declared by the plugins
 * (hooks.aiSlots) and written through their stores.
 */
async function pluginRegistry() {
    const registry = createWorkbenchRegistry();
    await registerStandardPlugins(registry);
    jest.spyOn(registry, 'notify');
    return registry;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

afterEach(() => {
    delete globalThis.Luker;
});

beforeEach(() => {
    document.body.innerHTML = '';
});

describe('workbench source-luker <-> connection-manager extension API seam', () => {
    test('delegates state read (cc/embed/rerank), fetchModels, quick create, main/aux assign, delete + memory_graph cleanup, and plug drawer without leaking secrets', async () => {
        const profiles = [
            {
                id: 'p-main',
                name: 'Main Claude',
                mode: 'cc',
                api: 'claude',
                apiUrl: '',
                model: 'claude-sonnet-4',
                hasSecret: true,
                isMain: true,
                isAuxiliary: false,
            },
        ];
        const embedProfiles = [
            {
                id: 'e-1',
                name: 'Relay Embed',
                mode: 'embed',
                api: 'openai',
                apiUrl: 'https://embed.example.com/v1',
                model: 'text-embedding-3-small',
                hasSecret: true,
                isMain: false,
                isAuxiliary: false,
            },
        ];
        const rerankProfiles = [
            {
                id: 'r-1',
                name: 'Relay Rerank',
                mode: 'rerank',
                api: 'custom',
                apiUrl: 'https://rerank.example.com/v1',
                model: 'BAAI/bge-reranker-v2-m3',
                hasSecret: true,
                isMain: false,
                isAuxiliary: false,
            },
        ];
        const state = {
            selectedProfileId: 'p-main',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
        };
        const api = {
            getState: jest.fn(() => ({
                ...state,
                profiles: profiles.map(p => ({ ...p })),
                embedProfiles: embedProfiles.map(p => ({ ...p })),
                rerankProfiles: rerankProfiles.map(p => ({ ...p })),
            })),
            fetchModels: jest.fn(async () => ({ ok: true, models: ['gemini-2.5-flash', 'claude-sonnet-4'] })),
            selectMainProfile: jest.fn(async (idOrName) => {
                state.selectedProfileId = idOrName;
                for (const p of profiles) p.isMain = p.id === idOrName;
                return { ok: true, profile: profiles.find(p => p.id === idOrName) || null };
            }),
            setAuxiliaryConfig: jest.fn(async (patch) => {
                if ('profileName' in patch) state.auxiliaryProfile = patch.profileName;
                if ('presetName' in patch) state.auxiliaryPreset = patch.presetName;
                for (const p of profiles) p.isAuxiliary = Boolean(state.auxiliaryProfile) && p.name === state.auxiliaryProfile;
                return { ok: true, auxiliaryProfile: state.auxiliaryProfile, auxiliaryPreset: state.auxiliaryPreset };
            }),
            createQuickProfile: jest.fn(async (payload) => {
                const mode = payload.mode || 'cc';
                const created = {
                    id: mode === 'embed' ? 'e-2' : (mode === 'rerank' ? 'r-2' : 'p-aux'),
                    name: payload.name,
                    mode,
                    api: payload.provider,
                    apiUrl: payload.apiUrl || '',
                    model: payload.model || '',
                    hasSecret: Boolean(payload.apiKey),
                    isMain: mode === 'cc' && (payload.assignTo === 'main' || payload.assignTo === 'both'),
                    isAuxiliary: mode === 'cc' && (payload.assignTo === 'auxiliary' || payload.assignTo === 'both'),
                };
                if (mode === 'embed') embedProfiles.push(created);
                else if (mode === 'rerank') rerankProfiles.push(created);
                else {
                    profiles.push(created);
                    if (created.isAuxiliary) state.auxiliaryProfile = created.name;
                }
                return { ok: true, profile: created };
            }),
            deleteProfile: jest.fn(async (id) => {
                for (const bucket of [profiles, embedProfiles, rerankProfiles]) {
                    const idx = bucket.findIndex(p => p.id === id);
                    if (idx !== -1) {
                        const [removed] = bucket.splice(idx, 1);
                        if (state.selectedProfileId === id) state.selectedProfileId = '';
                        if (state.auxiliaryProfile === removed.name) state.auxiliaryProfile = '';
                        return { ok: true, id, name: removed.name, mode: removed.mode };
                    }
                }
                return { ok: false, error: 'Profile not found.' };
            }),
            openPlugDrawer: jest.fn(() => true),
        };

        const registry = await pluginRegistry();
        const ctx = {
            extensionSettings: {
                memory_graph: {
                    embeddingProfileId: 'e-1',
                    rerankProfileId: 'r-1',
                },
            },
            saveSettingsDebounced: jest.fn(),
            eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
            eventSource: { emit: jest.fn() },
            getExtensionApi: jest.fn(name => (name === 'connection-manager' ? api : null)),
        };
        globalThis.Luker = { getContext: () => ctx };

        const snap0 = getApiConnectionsState(ctx);
        expect(snap0.available).toBe(true);
        expect(snap0.selectedProfileId).toBe('p-main');
        expect(snap0.profiles).toHaveLength(1);
        expect(snap0.embedProfiles).toHaveLength(1);
        expect(snap0.rerankProfiles).toHaveLength(1);
        expect(snap0.profiles[0]).not.toHaveProperty('apiKey');
        expect(snap0.profiles[0]).not.toHaveProperty('secret-id');

        const fetched = await fetchApiModels({ mode: 'cc', provider: 'custom', apiUrl: 'https://relay.example.com/v1', apiKey: 'sk-probe' }, ctx);
        expect(fetched).toEqual({ ok: true, models: ['gemini-2.5-flash', 'claude-sonnet-4'] });
        expect(api.fetchModels).toHaveBeenCalledWith({ mode: 'cc', provider: 'custom', apiUrl: 'https://relay.example.com/v1', apiKey: 'sk-probe' });

        const created = await createQuickApiProfile({
            name: 'Fast Flash',
            provider: 'custom',
            apiUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-secret-value',
            model: 'gemini-2.5-flash',
            assignTo: 'auxiliary',
        }, ctx, registry);
        expect(created.ok).toBe(true);
        expect(created.profile.hasSecret).toBe(true);
        expect(JSON.stringify(created)).not.toContain('sk-secret-value');
        expect(registry.notify).toHaveBeenCalledTimes(1);

        // Partial update: updating presetName must not send profileName
        await setAuxiliaryApiConfig({ presetName: 'Jailbreak-A' }, ctx, registry);
        expect(api.setAuxiliaryConfig).toHaveBeenLastCalledWith({ presetName: 'Jailbreak-A' });
        expect(getApiConnectionsState(ctx).auxiliaryProfile).toBe('Fast Flash');
        expect(getApiConnectionsState(ctx).auxiliaryPreset).toBe('Jailbreak-A');

        await selectMainApiProfile('p-aux', ctx, registry);
        expect(api.selectMainProfile).toHaveBeenCalledWith('p-aux');

        // Deleting embed/rerank profiles clears dangling memory_graph profile IDs
        const delEmbed = await deleteApiProfile('e-1', ctx, registry);
        expect(delEmbed.ok).toBe(true);
        expect(ctx.extensionSettings.memory_graph.embeddingProfileId).toBe('');
        expect(ctx.saveSettingsDebounced).toHaveBeenCalled();

        const delRerank = await deleteApiProfile('r-1', ctx, registry);
        expect(delRerank.ok).toBe(true);
        expect(ctx.extensionSettings.memory_graph.rerankProfileId).toBe('');

        expect(openPlugDrawer(ctx)).toBe(true);
        expect(api.openPlugDrawer).toHaveBeenCalledTimes(1);
    });

    test('without the connection-manager API the state is unavailable and never reads its private settings or secrets', () => {
        const ctx = {
            extensionSettings: {
                connectionManager: {
                    selectedProfile: 'c1',
                    auxiliaryProfile: 'Chat A',
                    auxiliaryPreset: 'MyPreset',
                    profiles: [
                        { id: 'c1', mode: 'cc', name: 'Chat A', api: 'openai', model: 'gpt-4o', 'secret-id': 'sec-1' },
                        { id: 'e1', mode: 'embed', name: 'Embed Relay', source: 'openai', 'api-url': 'https://r.example.com/v1', 'proxy-password': 'sk-r', model: 'text-embedding-3-small' },
                        { id: 'r1', mode: 'rerank', name: 'Rerank Relay', source: 'custom', 'api-url': 'https://r.example.com/v1', 'proxy-password': 'sk-r2', model: 'bge-reranker' },
                    ],
                },
            },
        };
        // connection profiles belong to connection-manager: only its public API is read
        const snap = getApiConnectionsState(ctx);
        expect(snap.available).toBe(false);
        expect(snap.profiles).toEqual([]);
        expect(snap.embedProfiles).toEqual([]);
        expect(snap.rerankProfiles).toEqual([]);
        expect(JSON.stringify(snap)).not.toContain('sk-r');
    });

    test('readSplitAuxiliaryModels / setSplitAuxiliaryEnabled / updateSplitAuxiliaryModel / updateSplitAuxiliaryPreset read and write all 7 model fields and 5 preset fields', async () => {
        const ctx = {
            extensionSettings: {
                memory_graph: {},
                orchestrator: {},
                search_tools: {},
                workbench: {},
            },
            saveSettingsDebounced: jest.fn(),
            eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
            eventSource: { emit: jest.fn() },
        };
        globalThis.Luker = { getContext: () => ctx };
        const registry = await pluginRegistry();

        expect(readSplitAuxiliaryModels(ctx, registry)).toMatchObject({
            splitEnabled: false,
            hasAnyOverride: false,
            overrideCount: 0,
            presetOverrideCount: 0,
        });

        expect(await updateSplitAuxiliaryModel('memoryExtract', 'Fast Flash', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryModel('memoryRecall', 'Recall Model', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryModel('memoryEmbedding', 'embed-uuid-1', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryModel('memoryRerank', 'rerank-uuid-1', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryModel('orchSubagent', 'Orch Helper', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryModel('searchAgent', 'Search Helper', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryModel('workbenchAi', 'WB Helper', ctx, registry)).toBe(true);

        expect(await updateSplitAuxiliaryPreset('memoryExtract', 'Extract-Preset', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryPreset('memoryRecall', 'Recall-Preset', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryPreset('orchSubagent', 'Director-Custom', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryPreset('searchAgent', 'Search-Preset', ctx, registry)).toBe(true);
        expect(await updateSplitAuxiliaryPreset('workbenchAi', 'WB-Preset', ctx, registry)).toBe(true);
        // embed/rerank 槽位不支持预设写入
        expect(await updateSplitAuxiliaryPreset('memoryEmbedding', 'Nope', ctx, registry)).toBe(false);

        expect(ctx.extensionSettings.memory_graph.extractApiPresetName).toBe('Fast Flash');
        expect(ctx.extensionSettings.memory_graph.recallApiPresetName).toBe('Recall Model');
        expect(ctx.extensionSettings.memory_graph.embeddingProfileId).toBe('embed-uuid-1');
        expect(ctx.extensionSettings.memory_graph.rerankProfileId).toBe('rerank-uuid-1');
        expect(ctx.extensionSettings.orchestrator.llmNodeApiPresetName).toBe('Orch Helper');
        expect(ctx.extensionSettings.search_tools.agentApiPresetName).toBe('Search Helper');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('WB Helper');

        expect(ctx.extensionSettings.memory_graph.extractPresetName).toBe('Extract-Preset');
        expect(ctx.extensionSettings.memory_graph.recallPresetName).toBe('Recall-Preset');
        expect(ctx.extensionSettings.orchestrator.llmNodePresetName).toBe('Director-Custom');
        expect(ctx.extensionSettings.search_tools.agentPresetName).toBe('Search-Preset');
        expect(ctx.extensionSettings.workbench.ai.default.preset).toBe('WB-Preset');

        // Orchestrator update emits config-changed event
        expect(ctx.eventSource.emit).toHaveBeenCalledWith('luker.orchestrator.config-changed');

        // When no explicit boolean is stored yet, any existing override auto-expands splitEnabled
        const autoExpanded = readSplitAuxiliaryModels(ctx, registry);
        expect(autoExpanded.splitEnabled).toBe(true);
        expect(autoExpanded.overrideCount).toBe(7);
        expect(autoExpanded.presetOverrideCount).toBe(5);
        expect(autoExpanded.presetOverrides).toEqual({
            memoryExtract: 'Extract-Preset',
            memoryRecall: 'Recall-Preset',
            orchSubagent: 'Director-Custom',
            searchAgent: 'Search-Preset',
            workbenchAi: 'WB-Preset',
            // Image Generation declares two preset-only slots of its own (left empty here)
            sdIllustration: '',
            sdProfileAgent: '',
        });

        // Explicit toggle persists in extension_settings.workbench.splitAuxiliaryModels
        expect(setSplitAuxiliaryEnabled(false, ctx, registry)).toBe(true);
        expect(ctx.extensionSettings.workbench.splitAuxiliaryModels).toBe(false);
        expect(readSplitAuxiliaryModels(ctx, registry).splitEnabled).toBe(false);
    });

    test('subscribe registers listeners for all four CONNECTION_PROFILE_* events', () => {
        const handlers = new Map();
        const fakeCtx = {
            eventSource: {
                on: jest.fn((evt, fn) => handlers.set(evt, fn)),
                off: jest.fn((evt) => handlers.delete(evt)),
            },
            eventTypes: {
                CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
                CONNECTION_PROFILE_CREATED: 'connection_profile_created',
                CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
                CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
            },
        };
        const prev = globalThis.lukerContext;
        globalThis.lukerContext = fakeCtx;
        try {
            const onChange = jest.fn();
            const unsub = subscribe(onChange);
            for (const evt of Object.values(fakeCtx.eventTypes)) {
                expect(handlers.has(evt)).toBe(true);
                handlers.get(evt)();
            }
            expect(onChange).toHaveBeenCalledTimes(4);
            unsub();
            expect(handlers.size).toBe(0);
        } finally {
            globalThis.lukerContext = prev;
        }
    });
});

describe('workbench API settings page', () => {
    let declaredSlots = [];
    beforeAll(async () => {
        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => ({ extensionSettings: { memory_graph: {}, orchestrator: {}, search_tools: {}, sd: { illustration: {} } } }) };
        declaredSlots = listAiSlots(await pluginRegistry());
        globalThis.Luker = prevLuker;
    });

    function buildHarness({
        uiMode = 'simple',
        presets = ['Jailbreak-1', BUILTIN_PRESET_REFS.pluginOnly, 'Clean-2'],
        fetchModelsResult = { ok: true, models: ['gemini-2.5-flash', 'claude-sonnet-4', 'deepseek-chat'] },
    } = {}) {
        let mode = uiMode;
        let splitEnabled = false;
        const overrides = {
            memoryExtract: '',
            memoryRecall: '',
            memoryEmbedding: '',
            memoryRerank: '',
            orchSubagent: '',
            searchAgent: '',
            workbenchAi: '',
        };
        const presetOverrides = {
            memoryExtract: '',
            memoryRecall: '',
            orchSubagent: '',
            searchAgent: '',
            workbenchAi: '',
        };
        const state = {
            available: true,
            selectedProfileId: 'p1',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
            profiles: [
                {
                    id: 'p1',
                    name: 'Main Claude',
                    mode: 'cc',
                    api: 'claude',
                    apiUrl: '',
                    model: 'claude-sonnet-4',
                    hasSecret: true,
                    isMain: true,
                    isAuxiliary: false,
                },
            ],
            embedProfiles: [],
            rerankProfiles: [],
        };

        const app = {
            uiMode: () => mode,
            go: jest.fn(),
            toast: jest.fn(),
            openPlugDrawer: jest.fn(() => true),
            getApiConnectionsState: jest.fn(() => ({
                ...state,
                profiles: state.profiles.map(p => ({ ...p })),
                embedProfiles: state.embedProfiles.map(p => ({ ...p })),
                rerankProfiles: state.rerankProfiles.map(p => ({ ...p })),
            })),
            readSplitAuxiliaryModels: jest.fn(() => {
                const overrideCount = Object.values(overrides).filter(Boolean).length;
                const presetOverrideCount = Object.values(presetOverrides).filter(Boolean).length;
                return {
                    splitEnabled,
                    hasAnyOverride: (overrideCount + presetOverrideCount) > 0,
                    overrideCount,
                    presetOverrideCount,
                    overrides: { ...overrides },
                    presetOverrides: { ...presetOverrides },
                    // the slots the plugins declare, with this harness's values
                    slots: declaredSlots.map(sl => ({
                        ...sl,
                        connection: sl.connection ? { ...sl.connection, value: overrides[sl.id] || '' } : null,
                        preset: sl.preset ? { ...sl.preset, value: presetOverrides[sl.id] || '' } : null,
                    })),
                };
            }),
            setSplitAuxiliaryEnabled: jest.fn((next) => {
                splitEnabled = Boolean(next);
                return true;
            }),
            updateSplitAuxiliaryModel: jest.fn((slot, val) => {
                overrides[slot] = String(val || '').trim();
                return true;
            }),
            updateSplitAuxiliaryPreset: jest.fn((slot, val) => {
                presetOverrides[slot] = String(val || '').trim();
                return true;
            }),
            selectMainApiProfile: jest.fn(async (id) => {
                state.selectedProfileId = id;
                for (const p of state.profiles) p.isMain = p.id === id;
                return { ok: true };
            }),
            setAuxiliaryApiConfig: jest.fn(async (patch) => {
                if ('profileName' in patch) state.auxiliaryProfile = patch.profileName;
                if ('presetName' in patch) state.auxiliaryPreset = patch.presetName;
                for (const p of state.profiles) p.isAuxiliary = Boolean(state.auxiliaryProfile) && p.name === state.auxiliaryProfile;
                return { ok: true };
            }),
            createQuickApiProfile: jest.fn(async (payload) => {
                const m = payload.mode || 'cc';
                const id = `${m}-${state.profiles.length + state.embedProfiles.length + state.rerankProfiles.length + 1}`;
                const created = {
                    id,
                    name: payload.name,
                    mode: m,
                    api: payload.provider,
                    apiUrl: payload.apiUrl || '',
                    model: payload.model || '',
                    hasSecret: Boolean(payload.apiKey),
                    isMain: m === 'cc' && (payload.assignTo === 'main' || payload.assignTo === 'both'),
                    isAuxiliary: m === 'cc' && (payload.assignTo === 'auxiliary' || payload.assignTo === 'both'),
                };
                if (m === 'embed') state.embedProfiles.push(created);
                else if (m === 'rerank') state.rerankProfiles.push(created);
                else {
                    state.profiles.push(created);
                    if (created.isAuxiliary) state.auxiliaryProfile = created.name;
                }
                return { ok: true, profile: created };
            }),
            deleteApiProfile: jest.fn(async (id) => {
                for (const bucket of [state.profiles, state.embedProfiles, state.rerankProfiles]) {
                    const idx = bucket.findIndex(p => p.id === id);
                    if (idx >= 0) {
                        bucket.splice(idx, 1);
                        if (overrides.memoryEmbedding === id) overrides.memoryEmbedding = '';
                        if (overrides.memoryRerank === id) overrides.memoryRerank = '';
                        return { ok: true };
                    }
                }
                return { ok: false, error: 'Profile not found.' };
            }),
            source: {
                fetchApiModels: jest.fn(async () => fetchModelsResult),
                listAiChoices: jest.fn(async () => ({
                    connections: state.profiles.map(p => p.name),
                    presets,
                    builtinToolCleanId: BUILTIN_PRESET_REFS.pluginOnly,
                })),
            },
        };

        return {
            app,
            state,
            overrides,
            presetOverrides,
            setMode: (next) => { mode = next; },
        };
    }

    test('shows global background feature preset directly (not collapsed), filters built-in refs, and updates auxiliaryPreset', async () => {
        const { app } = buildHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        expect(app.source.listAiChoices).toHaveBeenCalledTimes(1);
        expect(page.el.querySelector('.wb-api-aux-details')).toBeNull();
        const presetRow = page.el.querySelector('[data-assign-field="aux-preset"]');
        expect(presetRow).not.toBeNull();
        const presetSelect = presetRow.querySelector('select');
        const values = Array.from(presetSelect?.options || []).map(o => o.value);
        expect(values).toEqual(['', 'Jailbreak-1', 'Clean-2']);
        expect(values).not.toContain(BUILTIN_PRESET_REFS.pluginOnly);

        presetSelect.value = 'Clean-2';
        presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();
        expect(app.setAuxiliaryApiConfig).toHaveBeenCalledWith({ presetName: 'Clean-2' });
    });

    test('skips DOM repaints when disconnected and renders 7 guide cards including memory-vector and orch warning', async () => {
        const { app } = buildHarness();
        const page = createApiSettingsPage(app);
        // Not appended yet -> disconnected
        page.onSnapshot();
        page.onRegistryUpdate();
        page.onUiModeChange();
        expect(app.getApiConnectionsState).not.toHaveBeenCalled();
        expect(app.source.listAiChoices).not.toHaveBeenCalled();

        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        const guideCards = page.el.querySelectorAll('.wb-api-guide-card');
        expect(guideCards).toHaveLength(7);
        expect(page.el.querySelector('.wb-api-guide-card[data-guide-id="memory-vector"]')).not.toBeNull();
        const orchGuide = page.el.querySelector('.wb-api-guide-card[data-guide-id="orch"]');
        expect(orchGuide?.classList.contains('is-warn-guide')).toBe(true);
    });

    test('fetches models, filters picker options, fills model input on click, and surfaces fetch errors', async () => {
        const { app } = buildHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        page.el.querySelector('.wb-api-add-toggle')?.click();
        // Custom provider with empty URL blocks fetch cleanly
        page.el.querySelector('button[data-api-fetch-models="true"]')?.click();
        await flushMicrotasks();
        expect(app.source.fetchApiModels).not.toHaveBeenCalled();
        expect(page.el.querySelector('[data-fetch-error="true"]')).not.toBeNull();

        // Fill URL + key and fetch models
        const urlEl = page.el.querySelector('input[data-api-field="apiUrl"]');
        urlEl.value = 'https://relay.example.com/v1';
        urlEl.dispatchEvent(new Event('input', { bubbles: true }));
        const keyEl = page.el.querySelector('input[data-api-field="apiKey"]');
        keyEl.value = 'sk-draft-key';
        keyEl.dispatchEvent(new Event('input', { bubbles: true }));

        page.el.querySelector('button[data-api-fetch-models="true"]')?.click();
        await flushMicrotasks();

        expect(app.source.fetchApiModels).toHaveBeenCalledWith({
            mode: 'cc',
            provider: 'custom',
            apiUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-draft-key',
        });
        expect(page.el.querySelector('[data-model-picker="ready"]')).not.toBeNull();
        expect(page.el.querySelectorAll('.wb-api-model-opt')).toHaveLength(3);

        // Filter and click to fill model input
        const filterInput = page.el.querySelector('input[data-api-model-filter="true"]');
        filterInput.value = 'flash';
        filterInput.dispatchEvent(new Event('input', { bubbles: true }));
        const opts = page.el.querySelectorAll('.wb-api-model-opt');
        expect(opts).toHaveLength(1);
        opts[0].click();
        expect(page.el.querySelector('input[data-api-field="model"]')?.value).toBe('gemini-2.5-flash');

        // Error case displays clear error alert
        app.source.fetchApiModels.mockResolvedValueOnce({ ok: false, error: 'Authentication failed.' });
        page.el.querySelector('button[data-api-fetch-models="true"]')?.click();
        await flushMicrotasks();
        expect(page.el.querySelector('[data-fetch-error="true"]')?.textContent).toContain('Authentication failed.');
    });

    test('supports split auxiliary models toggle, 7-slot assignment, and creating embed/rerank profiles assigned to Memory Graph', async () => {
        const { app, overrides } = buildHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        // Initially collapsed
        expect(page.el.querySelector('[data-split-panel="true"]')).toBeNull();

        // Toggle split switch on
        const switchBtn = page.el.querySelector('.wb-api-split-switch[role="switch"], .wb-api-split-switch [role="switch"], .wb-api-split-switch');
        switchBtn.click();

        expect(app.setSplitAuxiliaryEnabled).toHaveBeenCalledWith(true);
        const splitPanel = page.el.querySelector('[data-split-panel="true"]');
        expect(splitPanel).not.toBeNull();
        // 7 model slots + Image Generation's 2 preset-only slots, all declared by the plugins
        expect(splitPanel.querySelectorAll('[data-split-slot]')).toHaveLength(9);

        // Assign memoryExtract model & orchSubagent preset via split dropdowns
        const extractSelect = splitPanel.querySelector('[data-split-slot="memoryExtract"] select[data-split-field="model"]');
        extractSelect.value = 'Main Claude';
        extractSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(app.updateSplitAuxiliaryModel).toHaveBeenCalledWith('memoryExtract', 'Main Claude');

        // 5 dialogue slots have preset selects; embed/rerank do not
        for (const slot of ['memoryExtract', 'memoryRecall', 'orchSubagent', 'searchAgent', 'workbenchAi']) {
            expect(splitPanel.querySelector(`[data-split-slot="${slot}"] select[data-split-field="preset"]`)).not.toBeNull();
        }
        expect(splitPanel.querySelector('[data-split-slot="memoryEmbedding"] select[data-split-field="preset"]')).toBeNull();
        expect(splitPanel.querySelector('[data-split-slot="memoryRerank"] select[data-split-field="preset"]')).toBeNull();

        const orchPresetSel = splitPanel.querySelector('[data-split-slot="orchSubagent"] select[data-split-field="preset"]');
        expect(Array.from(orchPresetSel.options).map(o => o.value)).toEqual([
            '',
            BUILTIN_PRESET_REFS.pluginOnly,
            BUILTIN_PRESET_REFS.agentDirector,
            'Jailbreak-1',
            'Clean-2',
        ]);
        orchPresetSel.value = 'Jailbreak-1';
        orchPresetSel.dispatchEvent(new Event('change', { bubbles: true }));
        expect(app.updateSplitAuxiliaryPreset).toHaveBeenCalledWith('orchSubagent', 'Jailbreak-1');

        // Empty embed slot exposes quick-add link that opens create form directly in embed mode
        const addEmbedLink = splitPanel.querySelector('[data-split-slot="memoryEmbedding"] .wb-api-split-hint button');
        expect(addEmbedLink).not.toBeNull();
        addEmbedLink.click();

        expect(page.el.querySelector('.wb-api-form-slot')?.hidden).toBe(false);
        const nameEl = page.el.querySelector('input[data-api-field="name"]');
        nameEl.value = 'My Embed';
        nameEl.dispatchEvent(new Event('input', { bubbles: true }));
        const modelEl = page.el.querySelector('input[data-api-field="model"]');
        modelEl.value = 'text-embedding-3-small';
        modelEl.dispatchEvent(new Event('input', { bubbles: true }));
        page.el.querySelector('form.wb-apiform')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flushMicrotasks();

        expect(app.createQuickApiProfile).toHaveBeenCalledWith(expect.objectContaining({
            mode: 'embed',
            name: 'My Embed',
            provider: 'openai',
            model: 'text-embedding-3-small',
            assignTo: 'none',
        }));
        expect(overrides.memoryEmbedding).toBe('embed-2');
        expect(page.el.querySelector('.wb-api-card[data-profile-mode="embed"]')).not.toBeNull();
    });

    test('validates custom Base URL, submits quick profile with password input, clears draft, and supports 2-step delete + Escape', async () => {
        const { app } = buildHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        // Open create form
        page.el.querySelector('.wb-api-add-toggle')?.click();
        const nameInput = page.el.querySelector('input[data-api-field="name"]');
        const keyInput = page.el.querySelector('input[data-api-field="apiKey"]');
        const submitBtn = page.el.querySelector('button[data-api-submit="true"]');
        expect(keyInput?.getAttribute('type')).toBe('password');
        expect(submitBtn?.classList.contains('lw-btn')).toBe(true);
        expect(submitBtn?.classList.contains('is-primary')).toBe(true);
        expect(submitBtn?.classList.contains('is-sm')).toBe(true);

        // Missing URL on custom provider should block submit
        nameInput.value = 'Relay Flash';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        page.el.querySelector('form.wb-apiform')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
        expect(app.createQuickApiProfile).not.toHaveBeenCalled();
        expect(page.el.querySelector('.wb-api-error')).not.toBeNull();

        // Fill URL + key + model and submit
        page.el.querySelector('input[data-api-field="apiUrl"]').value = 'https://relay.example.com/v1';
        page.el.querySelector('input[data-api-field="apiUrl"]').dispatchEvent(new Event('input', { bubbles: true }));
        page.el.querySelector('input[data-api-field="apiKey"]').value = 'sk-super-secret';
        page.el.querySelector('input[data-api-field="apiKey"]').dispatchEvent(new Event('input', { bubbles: true }));
        page.el.querySelector('input[data-api-field="model"]').value = 'gemini-2.5-flash';
        page.el.querySelector('input[data-api-field="model"]').dispatchEvent(new Event('input', { bubbles: true }));

        page.el.querySelector('form.wb-apiform')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await flushMicrotasks();

        expect(app.createQuickApiProfile).toHaveBeenCalledWith({
            name: 'Relay Flash',
            provider: 'custom',
            apiUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-super-secret',
            model: 'gemini-2.5-flash',
            assignTo: 'auxiliary',
        });
        expect(page.el.querySelector('.wb-api-form-slot')?.hidden).toBe(true);
        expect(page.el.querySelectorAll('.wb-api-card')).toHaveLength(2);

        // Re-opening form must have cleared the previous API key draft
        page.el.querySelector('.wb-api-add-toggle')?.click();
        expect(page.el.querySelector('input[data-api-field="apiKey"]')?.value).toBe('');
        expect(page.onEscape()).toBe(true);
        expect(page.el.querySelector('.wb-api-form-slot')?.hidden).toBe(true);

        // Two-step delete: first click arms confirmation, Escape cancels it
        const secondCard = page.el.querySelector('.wb-api-card[data-profile-name="Relay Flash"]');
        const deleteBtn = Array.from(secondCard.querySelectorAll('button')).at(-1);
        deleteBtn.click();
        expect(app.deleteApiProfile).not.toHaveBeenCalled();
        expect(page.onEscape()).toBe(true);

        // Re-arm and confirm delete
        Array.from(page.el.querySelector('.wb-api-card[data-profile-name="Relay Flash"]').querySelectorAll('button')).at(-1).click();
        const confirmBtn = Array.from(page.el.querySelector('.wb-api-card[data-profile-name="Relay Flash"]').querySelectorAll('button'))
            .find(b => b.classList.contains('is-danger'));
        confirmBtn.click();
        await flushMicrotasks();
        expect(app.deleteApiProfile).toHaveBeenCalledTimes(1);
        expect(page.el.querySelectorAll('.wb-api-card')).toHaveLength(1);
    });
});

describe('connection-manager quick profile, probe-models & api-settings static contracts', () => {
    test('connection-manager keeps original plug DOM clean, restores active secret, and localizes all API errors', () => {
        const cmSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/extensions/connection-manager/index.js'), 'utf8');
        expect(cmSrc).not.toContain('connection_profile_auxiliary');
        expect(cmSrc).toContain('getActiveSecretIdForKey');
        expect(cmSrc).toContain('restoreActiveSecretSilently');
        expect(cmSrc).toMatch(/shouldPreserveActiveSecret[\s\S]*?prevActiveSecretId[\s\S]*?restoreActiveSecretSilently/);
        expect(cmSrc).toContain('allow_saved_secret');

        const zhCn = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/locales/zh-cn.json'), 'utf8'));
        const zhTw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/locales/zh-tw.json'), 'utf8'));
        const requiredErrorKeys = [
            'Profile not found.',
            'Failed to apply profile.',
            'Name cannot be empty.',
            'A profile with the same name already exists.',
            'Unsupported provider: ${0}',
            'API URL is required for OpenAI-compatible provider.',
            'API URL is required for this provider.',
            'Invalid API URL. Please include http:// or https://.',
            'Failed to store API key in server secret store.',
            'Profile ID is required.',
            'Please select a provider first.',
            'Model list is not supported for this provider.',
            'API key is required to fetch models.',
            'Authentication failed. Please check your API key.',
            'Models endpoint not found (404). Please check your API URL.',
            'Fetching models timed out. Please check your network or API URL.',
            'Failed to fetch models (HTTP ${0}).',
            'Network error while fetching models.',
        ];
        for (const key of requiredErrorKeys) {
            expect(zhCn[key]).toBeTruthy();
            expect(zhTw[key]).toBeTruthy();
        }
    });

    test('probe-models guards secrets.json against unsaved drafts, strips jina-ai/ prefix, and redacts keys in logs', () => {
        const ccSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/endpoints/backends/chat-completions.js'), 'utf8');
        expect(ccSrc).toContain('router.post(\'/probe-models\'');
        expect(ccSrc).toContain('isValidProbeHttpUrl');
        expect(ccSrc).toContain('allow_saved_secret');
        expect(ccSrc).toMatch(/jina-ai\\\//);
        expect(ccSrc).toContain('[REDACTED]');
    });

    test('api-settings.css uses only defined workbench/lens-shared color tokens (no --wb-ok)', () => {
        const css = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/extensions/workbench/css/api-settings.css'), 'utf8');
        expect(css).not.toMatch(/--wb-ok(?:-soft)?\b/);
    });
});
