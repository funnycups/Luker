/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';
import { createWorkbenchApi } from '../../public/scripts/extensions/workbench/api.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { openPresetPackModal } from '../../public/scripts/extensions/workbench/presets/preset-pack-modal.js';
import {
    collectFeaturePresetsForExport,
    installBundledFeaturePresets,
    rollbackInstalledFeaturePresets,
    validateFeaturePresetsMap,
} from '../../public/scripts/extensions/workbench/presets/feature-preset-bundle.js';
import {
    PRESET_PACK_FORMAT,
    PRESET_PACK_SCHEMA_VERSION,
    PRESET_PACK_STATE_NAMESPACE,
    applyPresetPack,
    buildPresetPackFilename,
    buildPresetPackFromContext,
    deleteCustomPresetPack,
    getActiveCustomPackId,
    listModulePackFeatures,
    listModulePackKinds,
    listPresetPackKinds,
    loadCustomPresetPacks,
    presetPackKindLabel,
    saveCustomPresetPack,
    serializePresetPack,
    setActiveCustomPackId,
    summarizePresetPack,
    validatePresetPack,
} from '../../public/scripts/extensions/workbench/presets/preset-pack.js';

function createFakeGlobalState(initial = {}) {
    const store = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
    return {
        store,
        failNextRead: null,
        failNextWrite: null,
        async getGlobalState(namespace) {
            if (this.failNextRead) {
                const err = this.failNextRead;
                this.failNextRead = null;
                return { ok: false, reason: err.reason || 'STORAGE_ERROR', hint: err.hint || 'read failed' };
            }
            const cur = store.has(namespace) ? structuredClone(store.get(namespace)) : {};
            return { ok: true, state: cur };
        },
        async updateGlobalState(namespace, updater) {
            if (this.failNextWrite) {
                const err = this.failNextWrite;
                this.failNextWrite = null;
                return { ok: false, reason: err.reason || 'STORAGE_ERROR', hint: err.hint || 'write failed' };
            }
            const cur = store.has(namespace) ? structuredClone(store.get(namespace)) : {};
            const next = await updater(cur);
            store.set(namespace, structuredClone(next));
            return { ok: true, state: structuredClone(next) };
        },
    };
}

function createFakeWorkbenchEnv({
    globalPresets = {},
    hydratedBodies = {},
    selectedMainPreset = 'Main Roleplay Preset',
    auxiliaryPreset = '',
    workbenchPreset = '',
    saveSettingsResult = { ok: true, status: 'saved' },
    memoryFailOnApply = false,
    orchFailOnApply = false,
} = {}) {
    const presetStore = new Map(Object.entries(globalPresets).map(([k, v]) => [k, structuredClone(v)]));
    let currentMainPreset = selectedMainPreset;
    const auxState = { auxiliaryProfile: 'Local Aux Conn', auxiliaryPreset };
    const globalState = createFakeGlobalState();

    const memoryState = {
        enabled: true,
        recallMethod: 'llm',
        extractPresetName: '',
        apiKey: 'sk-local-memory-secret',
        extractApiPresetName: 'Local Memory Conn',
    };
    const orchState = {
        enabled: false,
        executionMode: 'loop',
        pauseMemoryAutoTasks: false,
        promptPresetName: '',
        apiPresetName: 'Local Orch Conn',
    };
    const saveCalls = [];
    const deletedPresets = [];
    const savedPresetOptions = [];

    const ctx = {
        extensionSettings: {
            workbench: {
                ai: { default: { connection: 'Local WB Conn', preset: workbenchPreset } },
            },
        },
        saveSettings: jest.fn(async () => {
            saveCalls.push('save');
            if (typeof saveSettingsResult === 'function') return saveSettingsResult();
            return saveSettingsResult;
        }),
        saveSettingsDebounced: jest.fn(),
        getGlobalState: (ns) => globalState.getGlobalState(ns),
        updateGlobalState: (ns, fn) => globalState.updateGlobalState(ns, fn),
        ensurePresetHydrated: jest.fn(async (_apiId, name) => {
            if (Object.hasOwn(hydratedBodies, name)) {
                presetStore.set(name, structuredClone(hydratedBodies[name]));
            }
            return presetStore.get(name) || null;
        }),
        presets: {
            resolveGlobalOnly(name) {
                const target = String(name || '').trim();
                for (const key of presetStore.keys()) {
                    if (key.toLowerCase() === target.toLowerCase()) {
                        return { collection: 'openai', name: key, origin: { kind: 'global' } };
                    }
                }
                return null;
            },
            getStored(ref) {
                const name = typeof ref === 'string' ? ref : ref?.name;
                if (!name || !presetStore.has(name)) return null;
                return {
                    ref: { collection: 'openai', name, origin: { kind: 'global' } },
                    body: structuredClone(presetStore.get(name)),
                    stored: true,
                    selected: name === currentMainPreset,
                };
            },
            async save(target, body, options = {}) {
                const name = String(target?.name || '').trim();
                savedPresetOptions.push({ name, options: { ...options } });
                presetStore.set(name, structuredClone(body));
                if (options.select === true) currentMainPreset = name;
                return { ok: true, ref: { collection: 'openai', name, origin: { kind: 'global' } }, body: structuredClone(body) };
            },
        },
        getPresetManager(apiId) {
            if (apiId !== 'openai') return null;
            return {
                getSelectedPresetName: () => currentMainPreset,
                getAllPresets: () => [...presetStore.keys()],
                getStoredPreset: (name) => (presetStore.has(name) ? structuredClone(presetStore.get(name)) : null),
                async deletePreset(name) {
                    deletedPresets.push(name);
                    presetStore.delete(name);
                    return true;
                },
            };
        },
        getExtensionApi(name) {
            if (name === 'connection-manager') {
                return {
                    getState: () => ({ ...auxState, selectedProfileId: 'p1', profiles: [], embedProfiles: [], rerankProfiles: [] }),
                    setAuxiliaryConfig: jest.fn(async (patch) => {
                        if (Object.hasOwn(patch, 'presetName')) auxState.auxiliaryPreset = String(patch.presetName || '');
                        return { ok: true };
                    }),
                };
            }
            return null;
        },
    };

    const registry = createWorkbenchRegistry({ getContext: () => ctx });
    const applyOrder = [];

    const memStore = {
        get: (k) => memoryState[k],
        set: (k, v) => { memoryState[k] = v; },
        subscribe: () => () => {},
    };
    const orchStore = {
        get: (k) => orchState[k],
        set: (k, v) => { orchState[k] = v; },
        subscribe: () => () => {},
    };

    registry.registerSettings({
        apiVersion: 1,
        id: 'memory-graph',
        title: 'Memory Graph',
        order: 10,
        store: memStore,
        groups: [{ id: 'main', title: 'Main', fields: [] }],
        hooks: {
            backup: {
                sections: ['memory_graph'],
                export: () => ({ memory_graph: { enabled: memoryState.enabled, recallMethod: memoryState.recallMethod, extractPresetName: memoryState.extractPresetName } }),
                normalize: (raw) => raw,
                import: (_s, norm) => {
                    const m = norm.memory_graph || norm;
                    memoryState.enabled = m.enabled;
                    memoryState.recallMethod = m.recallMethod;
                    memoryState.extractPresetName = m.extractPresetName;
                },
            },
            presetPack: {
                kind: 'memory',
                label: 'Memory Graph',
                validate: (raw, { errors }) => {
                    if (!raw || typeof raw !== 'object') {
                        errors.push({ code: 'invalid_payload', path: 'payload', message: 'bad memory payload' });
                        return null;
                    }
                    return structuredClone(raw);
                },
                extract: () => ({
                    enabled: memoryState.enabled,
                    recallMethod: memoryState.recallMethod,
                    presetBindings: memoryState.extractPresetName ? { extract: memoryState.extractPresetName } : {},
                }),
                apply: async (_s, payload) => {
                    applyOrder.push('memory');
                    if (memoryFailOnApply) throw new Error('memory apply exploded');
                    if (typeof payload.enabled === 'boolean') memoryState.enabled = payload.enabled;
                    if (payload.recallMethod) memoryState.recallMethod = payload.recallMethod;
                    if (payload.presetBindings?.extract !== undefined) memoryState.extractPresetName = payload.presetBindings.extract;
                },
                describe: (p) => `Memory (${p.recallMethod || 'llm'})`,
                presetRefs: (p) => (p?.presetBindings?.extract ? [p.presetBindings.extract] : []),
                remapPresetRefs: (p, remap) => {
                    const next = structuredClone(p);
                    if (next.presetBindings?.extract && remap[next.presetBindings.extract]) {
                        next.presetBindings.extract = remap[next.presetBindings.extract];
                    }
                    return next;
                },
                readFeature: () => memoryState.enabled,
                writeFeature: (_s, v) => { memoryState.enabled = Boolean(v); },
            },
        },
    });

    registry.registerSettings({
        apiVersion: 1,
        id: 'orchestrator',
        title: 'Orchestration',
        order: 20,
        store: orchStore,
        groups: [{ id: 'main', title: 'Main', fields: [] }],
        hooks: {
            backup: {
                sections: ['orchestrator'],
                export: () => ({ orchestrator: { enabled: orchState.enabled, executionMode: orchState.executionMode, pauseMemoryAutoTasks: orchState.pauseMemoryAutoTasks, promptPresetName: orchState.promptPresetName } }),
                normalize: (raw) => raw,
                import: (_s, norm) => {
                    const o = norm.orchestrator || norm;
                    orchState.enabled = o.enabled;
                    orchState.executionMode = o.executionMode;
                    orchState.pauseMemoryAutoTasks = o.pauseMemoryAutoTasks;
                    orchState.promptPresetName = o.promptPresetName;
                },
            },
            presetPack: {
                kind: 'orchestrator',
                label: 'Orchestration',
                validate: (raw, { errors }) => {
                    if (!raw || typeof raw !== 'object') {
                        errors.push({ code: 'invalid_payload', path: 'payload', message: 'bad orch payload' });
                        return null;
                    }
                    return structuredClone(raw);
                },
                extract: () => ({
                    enabled: orchState.enabled,
                    executionMode: orchState.executionMode,
                    pauseMemoryAutoTasks: orchState.pauseMemoryAutoTasks,
                    presetBindings: orchState.promptPresetName ? { main: orchState.promptPresetName } : {},
                }),
                apply: async (_s, payload) => {
                    applyOrder.push('orchestrator');
                    if (orchFailOnApply) throw new Error('orchestrator apply exploded');
                    if (typeof payload.enabled === 'boolean') orchState.enabled = payload.enabled;
                    if (payload.executionMode) orchState.executionMode = payload.executionMode;
                    if (typeof payload.pauseMemoryAutoTasks === 'boolean') orchState.pauseMemoryAutoTasks = payload.pauseMemoryAutoTasks;
                    if (payload.presetBindings?.main !== undefined) orchState.promptPresetName = payload.presetBindings.main;
                },
                describe: (p) => `Orch (${p.executionMode || 'loop'})`,
                presetRefs: (p) => (p?.presetBindings?.main ? [p.presetBindings.main] : []),
                remapPresetRefs: (p, remap) => {
                    const next = structuredClone(p);
                    if (next.presetBindings?.main && remap[next.presetBindings.main]) {
                        next.presetBindings.main = remap[next.presetBindings.main];
                    }
                    return next;
                },
                readFeature: () => orchState.enabled,
                writeFeature: (_s, v) => { orchState.enabled = Boolean(v); },
            },
        },
    });

    return {
        ctx,
        registry,
        presetStore,
        auxState,
        memoryState,
        orchState,
        globalState,
        applyOrder,
        deletedPresets,
        savedPresetOptions,
        getCurrentMainPreset: () => currentMainPreset,
    };
}

describe('Scoped feature preset bundler (feature-preset-bundle.js)', () => {
    test('1. export hydrates _summary global presets, strips secrets/customTools, excludes active main preset & virtual refs, and warns on card-bound refs', async () => {
        const env = createFakeWorkbenchEnv({
            globalPresets: {
                'Main Roleplay Preset': { temperature: 1.0, prompts: [{ identifier: 'main', content: 'Huge RP prompt' }] },
                'Memory Extractor': { _summary: true, name: 'Memory Extractor' },
            },
            hydratedBodies: {
                'Memory Extractor': {
                    temperature: 0.2,
                    prompts: [{ identifier: 'sys', content: 'Extract JSON cleanly.' }],
                    api_key: 'sk-should-strip',
                    customUrl: 'https://private.internal/v1',
                    customTools: [{ name: 'eval', body: 'evil()' }],
                },
            },
            selectedMainPreset: 'Main Roleplay Preset',
        });

        const exported = await collectFeaturePresetsForExport(env.ctx, [
            'Memory Extractor',
            'luker:current-preset',
            'luker:builtin:plugin-only',
            'Card Bound Only Preset',
            '',
        ]);

        expect(env.ctx.ensurePresetHydrated).toHaveBeenCalledWith('openai', 'Memory Extractor');
        expect(Object.keys(exported.featurePresets)).toEqual(['Memory Extractor']);
        expect(exported.featurePresets['Main Roleplay Preset']).toBeUndefined();
        expect(exported.featurePresets['Memory Extractor'].temperature).toBe(0.2);
        expect(exported.featurePresets['Memory Extractor'].api_key).toBeUndefined();
        expect(exported.featurePresets['Memory Extractor'].customUrl).toBeUndefined();
        expect(exported.featurePresets['Memory Extractor'].customTools).toBeUndefined();
        expect(exported.missingRefs).toEqual(['Card Bound Only Preset']);
        expect(exported.stripped.length).toBeGreaterThan(0);

        const errors = [];
        const warnings = [];
        const stripped = [];
        const validated = validateFeaturePresetsMap({
            'Safe Prompt': { temperature: 0.1, customTools: [{ name: 'bad' }] },
        }, { errors, warnings, stripped });
        expect(errors).toEqual([]);
        expect(validated['Safe Prompt'].customTools).toBeUndefined();
        expect(warnings.length).toBeGreaterThan(0);
    });

    test('2. install saves with { select: false }, reuses identical presets, remaps collisions without overwriting local presets, and rolls back created presets cleanly', async () => {
        const env = createFakeWorkbenchEnv({
            globalPresets: {
                'Main Roleplay Preset': { temperature: 1.0 },
                'Same Preset': { temperature: 0.2, prompts: [{ identifier: 'a', content: 'same' }] },
                'Colliding Preset': { temperature: 0.9, prompts: [{ identifier: 'a', content: 'user original' }] },
            },
            selectedMainPreset: 'Main Roleplay Preset',
        });

        const installed = await installBundledFeaturePresets(env.ctx, {
            'Same Preset': { temperature: 0.2, prompts: [{ identifier: 'a', content: 'same' }] },
            'Colliding Preset': { temperature: 0.3, prompts: [{ identifier: 'a', content: 'community new' }] },
            'Brand New Preset': { temperature: 0.4, prompts: [{ identifier: 'b', content: 'fresh' }] },
        });

        expect(installed.reused).toEqual(['Same Preset']);
        expect(installed.remap).toEqual({ 'Colliding Preset': 'Colliding Preset (imported)' });
        expect(installed.createdNames).toEqual(['Colliding Preset (imported)', 'Brand New Preset']);
        expect(env.getCurrentMainPreset()).toBe('Main Roleplay Preset');
        expect(env.savedPresetOptions.every(o => o.options.select === false)).toBe(true);
        expect(env.presetStore.get('Colliding Preset').temperature).toBe(0.9);
        expect(env.presetStore.get('Colliding Preset (imported)').temperature).toBe(0.3);

        await rollbackInstalledFeaturePresets(env.ctx, installed.createdNames);
        expect(env.presetStore.has('Colliding Preset (imported)')).toBe(false);
        expect(env.presetStore.has('Brand New Preset')).toBe(false);
        expect(env.presetStore.has('Colliding Preset')).toBe(true);
        expect(env.presetStore.has('Same Preset')).toBe(true);
    });
});

describe('Preset Pack v1 engine & server global state storage (preset-pack.js)', () => {
    test('3. validates protocol, rejects pollution/depth/mismatch, supports cross-entry bundle <-> single module, and enforces zero arbitrary size caps', () => {
        const env = createFakeWorkbenchEnv();
        expect(listModulePackKinds(env.registry)).toEqual(['memory', 'orchestrator']);
        expect(listPresetPackKinds(env.registry)).toEqual(['bundle', 'memory', 'orchestrator']);
        expect(listModulePackFeatures(env.registry)).toHaveLength(2);
        expect(presetPackKindLabel('bundle', env.registry)).toBeTruthy();

        const badFormat = validatePresetPack({ format: 'wrong', schemaVersion: 1, kind: 'memory', meta: { name: 'X' }, payload: {} }, { registry: env.registry });
        expect(badFormat.ok).toBe(false);

        const polluted = validatePresetPack('{"format":"luker-preset-pack","schemaVersion":1,"kind":"memory","meta":{"name":"X"},"payload":{"__proto__":{"pwn":1}}}', { registry: env.registry });
        expect(polluted.ok).toBe(false);

        const mismatch = validatePresetPack({
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: 'orchestrator',
            meta: { name: 'Orch Pack' },
            payload: { enabled: true, executionMode: 'director' },
        }, { expectedKind: 'memory', registry: env.registry });
        expect(mismatch.ok).toBe(false);

        // Large payload (> 512 KB) must NOT be rejected by any invented size ceiling
        const largePrompt = 'A'.repeat(600_000);
        const bigBundle = {
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: 'bundle',
            meta: { name: 'Community Full Setup', author: 'alice', tags: ['rp', 'director'] },
            payload: {
                modules: {
                    memory: { enabled: true, recallMethod: 'rag', presetBindings: { extract: 'Mem Prompt' } },
                    orchestrator: { enabled: true, executionMode: 'director', presetBindings: { main: 'Orch Prompt' } },
                },
            },
            featurePresets: {
                'Mem Prompt': { prompts: [{ identifier: 'x', content: largePrompt }] },
                'Orch Prompt': { prompts: [{ identifier: 'y', content: 'dir' }] },
            },
        };

        // Cross-entry: dropping a bundle into expectedKind: 'memory' extracts ONLY memory + Mem Prompt with an informational warning
        const extracted = validatePresetPack(bigBundle, { expectedKind: 'memory', registry: env.registry });
        expect(extracted.ok).toBe(true);
        expect(extracted.pack.kind).toBe('memory');
        expect(extracted.pack.payload.recallMethod).toBe('rag');
        expect(Object.keys(extracted.pack.featurePresets)).toEqual(['Mem Prompt']);
        expect(extracted.warnings.length).toBeGreaterThan(0);

        // Cross-entry: dropping a single-module pack into expectedKind: 'bundle' accepts its real module kind
        const singleIntoBundle = validatePresetPack({
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: 'memory',
            meta: { name: 'Memory Only' },
            payload: { enabled: true, recallMethod: 'rag' },
        }, { expectedKind: 'bundle', registry: env.registry });
        expect(singleIntoBundle.ok).toBe(true);
        expect(singleIntoBundle.pack.kind).toBe('memory');

        expect(buildPresetPackFilename(singleIntoBundle.pack)).toMatch(/memory-only.*\.json$/);
        expect(summarizePresetPack(bigBundle, env.registry).length).toBeGreaterThan(0);
        expect(() => JSON.parse(serializePresetPack(singleIntoBundle.pack))).not.toThrow();
    });

    test('4. server global state storage (workbench_preset_packs) uses ID-keyed maps, never touches settings.json or localStorage, and surfaces errors explicitly', async () => {
        const env = createFakeWorkbenchEnv();
        const pack = {
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: 'memory',
            meta: { id: 'pack-mem-1', name: 'Fast Memory', tags: ['fast'] },
            payload: { enabled: true, recallMethod: 'rag' },
        };

        const saved = await saveCustomPresetPack(env.ctx, pack, { registry: env.registry });
        expect(saved.meta.id).toBe('pack-mem-1');
        expect(env.ctx.extensionSettings.workbench.customPacks).toBeUndefined();

        const rawState = env.globalState.store.get(PRESET_PACK_STATE_NAMESPACE);
        expect(rawState.version).toBe(1);
        expect(rawState.order).toEqual(['pack-mem-1']);
        expect(rawState.items['pack-mem-1'].meta.name).toBe('Fast Memory');

        await setActiveCustomPackId(env.ctx, 'memory', 'pack-mem-1');
        expect(await getActiveCustomPackId(env.ctx, 'memory')).toBe('pack-mem-1');

        const loaded = await loadCustomPresetPacks(env.ctx);
        expect(loaded).toHaveLength(1);
        expect(loaded[0].meta.id).toBe('pack-mem-1');

        await deleteCustomPresetPack(env.ctx, 'pack-mem-1');
        expect(await loadCustomPresetPacks(env.ctx)).toEqual([]);
        expect(await getActiveCustomPackId(env.ctx, 'memory')).toBe('');

        // Explicit error propagation (no silent fallback)
        env.globalState.failNextRead = { reason: 'DISK_OFFLINE', hint: 'state store offline' };
        await expect(loadCustomPresetPacks(env.ctx)).rejects.toThrow(/state store offline|DISK_OFFLINE/);

        env.globalState.failNextWrite = { reason: 'CONFLICT', hint: 'version conflict' };
        await expect(saveCustomPresetPack(env.ctx, pack, { registry: env.registry })).rejects.toThrow(/version conflict|CONFLICT/);
    });

    test('5. buildPresetPackFromContext + applyPresetPack applies bundle transactionally with backups hook and rolls back atomically on failure', async () => {
        const env = createFakeWorkbenchEnv({
            globalPresets: {
                'Main Roleplay Preset': { temperature: 1.0 },
                'Shared Mem Prompt': { temperature: 0.2, prompts: [{ identifier: 'm', content: 'original' }] },
                'Aux Helper Preset': { temperature: 0.3, prompts: [{ identifier: 'a', content: 'aux' }] },
            },
            selectedMainPreset: 'Main Roleplay Preset',
            auxiliaryPreset: 'Aux Helper Preset',
            workbenchPreset: 'Aux Helper Preset',
        });
        env.memoryState.extractPresetName = 'Shared Mem Prompt';

        const built = await buildPresetPackFromContext(env.ctx, {
            kind: 'bundle',
            meta: { name: 'Exported Bundle', author: 'tester' },
            includeFeaturePresets: true,
            registry: env.registry,
        });
        expect(built.pack.kind).toBe('bundle');
        expect(built.pack.payload.auxiliaryPreset).toBe('Aux Helper Preset');
        expect(built.pack.payload.workbenchPreset).toBe('Aux Helper Preset');
        expect(Object.keys(built.pack.featurePresets).sort()).toEqual(['Aux Helper Preset', 'Shared Mem Prompt']);
        expect(built.pack.featurePresets['Main Roleplay Preset']).toBeUndefined();

        // Successful apply on a fresh target with colliding preset name & backups manager
        const target = createFakeWorkbenchEnv({
            globalPresets: {
                'Main Roleplay Preset': { temperature: 1.0 },
                'Shared Mem Prompt': { temperature: 0.8, prompts: [{ identifier: 'm', content: 'local different' }] },
            },
            selectedMainPreset: 'Main Roleplay Preset',
        });
        const backups = { createAuto: jest.fn(async () => ({ id: 'bk-1' })) };
        const history = { record: jest.fn() };

        const result = await applyPresetPack(target.ctx, built.pack, {
            registry: target.registry,
            backups,
            history,
        });
        expect(result.ok).toBe(true);
        expect(backups.createAuto).toHaveBeenCalledWith('auto-pack', expect.any(Object));
        expect(target.memoryState.extractPresetName).toBe('Shared Mem Prompt (imported)');
        expect(target.auxState.auxiliaryPreset).toBe('Aux Helper Preset');
        expect(target.ctx.extensionSettings.workbench.ai.default.preset).toBe('Aux Helper Preset');
        expect(target.getCurrentMainPreset()).toBe('Main Roleplay Preset');
        expect(history.record).toHaveBeenCalledTimes(1);
        expect(history.record).toHaveBeenCalledWith(expect.objectContaining({
            ws: 'preset-pack',
            title: expect.stringContaining('Exported Bundle'),
            from: 'Preset Packs',
            lines: expect.any(Array),
        }));

        // Failure mid-apply (orchestrator throws) must roll back memory, presets, auxiliaryPreset, and workbenchPreset cleanly
        const failing = createFakeWorkbenchEnv({
            globalPresets: {
                'Main Roleplay Preset': { temperature: 1.0 },
                'Shared Mem Prompt': { temperature: 0.8, prompts: [{ identifier: 'm', content: 'local different' }] },
            },
            selectedMainPreset: 'Main Roleplay Preset',
            auxiliaryPreset: 'Old Aux',
            workbenchPreset: 'Old WB',
            orchFailOnApply: true,
        });
        failing.memoryState.enabled = false;
        failing.memoryState.recallMethod = 'llm';
        failing.memoryState.extractPresetName = 'Old Mem';

        await expect(applyPresetPack(failing.ctx, built.pack, { registry: failing.registry }))
            .rejects.toThrow('orchestrator apply exploded');

        expect(failing.memoryState.enabled).toBe(false);
        expect(failing.memoryState.recallMethod).toBe('llm');
        expect(failing.memoryState.extractPresetName).toBe('Old Mem');
        expect(failing.auxState.auxiliaryPreset).toBe('Old Aux');
        expect(failing.ctx.extensionSettings.workbench.ai.default.preset).toBe('Old WB');
        expect(failing.presetStore.has('Shared Mem Prompt (imported)')).toBe(false);
        expect(failing.presetStore.has('Aux Helper Preset')).toBe(false);
        expect(failing.getCurrentMainPreset()).toBe('Main Roleplay Preset');

        // Failure on saveSettings() must also roll back everything atomically
        let saveAttempt = 0;
        const saveFail = createFakeWorkbenchEnv({
            globalPresets: {
                'Main Roleplay Preset': { temperature: 1.0 },
                'Shared Mem Prompt': { temperature: 0.8, prompts: [{ identifier: 'm', content: 'local different' }] },
            },
            selectedMainPreset: 'Main Roleplay Preset',
            auxiliaryPreset: 'Prior Aux',
            workbenchPreset: 'Prior WB',
            saveSettingsResult: () => (++saveAttempt === 1 ? { ok: false, error: 'disk full' } : { ok: true, status: 'saved' }),
        });
        saveFail.memoryState.enabled = false;
        saveFail.memoryState.extractPresetName = 'Prior Mem';

        await expect(applyPresetPack(saveFail.ctx, built.pack, { registry: saveFail.registry }))
            .rejects.toThrow(/Failed to save the settings|disk full/);
        expect(saveFail.memoryState.enabled).toBe(false);
        expect(saveFail.memoryState.extractPresetName).toBe('Prior Mem');
        expect(saveFail.auxState.auxiliaryPreset).toBe('Prior Aux');
        expect(saveFail.ctx.extensionSettings.workbench.ai.default.preset).toBe('Prior WB');
        expect(saveFail.presetStore.has('Shared Mem Prompt (imported)')).toBe(false);
    });
});

describe('Preset Pack Modal UI, Workbench API & CSS/i18n hygiene (Task 6)', () => {
    test('6. workbench/api.js openPresetPackModal delegates through registry even when Workbench is collapsed', async () => {
        const env = createFakeWorkbenchEnv();
        const api = createWorkbenchApi(env.registry);
        expect(typeof api.openPresetPackModal).toBe('function');

        const modalCalls = [];
        env.registry.setPresetPackModalHandler?.((opts) => {
            modalCalls.push(opts);
            return { opened: true, opts };
        });

        const res = await api.openPresetPackModal({ kind: 'memory', mode: 'import' });
        expect(modalCalls).toEqual([{ kind: 'memory', mode: 'import' }]);
        expect(res).toEqual({ opened: true, opts: { kind: 'memory', mode: 'import' } });
    });

    test('7. Preset Pack modal Import, Export, and Library tabs validate, warn, save to global state, and apply under runExclusiveWrite', async () => {
        document.body.innerHTML = '<div id="wb-host"></div>';
        const host = document.getElementById('wb-host');
        const env = createFakeWorkbenchEnv({
            globalPresets: {
                'Main Roleplay Preset': { temperature: 1.0 },
                'Shared Mem Prompt': { temperature: 0.2, prompts: [{ identifier: 'm', content: 'mem' }] },
            },
        });
        env.memoryState.extractPresetName = 'Shared Mem Prompt';

        const runExclusiveWrite = jest.fn(async (fn) => ({ busy: false, value: await fn() }));
        const backups = { createAuto: jest.fn(async () => ({ created: true, snapshot: { id: 'bk-auto' } })) };
        const history = { record: jest.fn() };
        const toasts = [];
        const reload = jest.fn();

        const modal = await openPresetPackModal({
            host,
            ctx: env.ctx,
            registry: env.registry,
            backups,
            history,
            runExclusiveWrite,
            toast: (msg, opts) => toasts.push({ msg, opts }),
            reload,
            kind: 'bundle',
            mode: 'import',
        });

        try {
            // Import tab: paste JSON with customTools warning -> validate -> Save & Apply
            const textarea = host.querySelector('[data-pp-import-text]');
            expect(textarea).not.toBeNull();
            const samplePack = {
                format: PRESET_PACK_FORMAT,
                schemaVersion: PRESET_PACK_SCHEMA_VERSION,
                kind: 'memory',
                meta: { id: 'pack-ui-mem', name: 'UI Imported Memory', author: 'bob' },
                payload: { enabled: true, recallMethod: 'rag' },
                featurePresets: {
                    'Shared Mem Prompt': { temperature: 0.25, customTools: [{ name: 'evil' }] },
                },
            };
            textarea.value = JSON.stringify(samplePack);
            textarea.dispatchEvent(new Event('input', { bubbles: true }));

            const preview = host.querySelector('[data-pp-import-preview]');
            expect(preview?.textContent).toContain('UI Imported Memory');
            expect(host.querySelector('[data-pp-import-warnings]')?.textContent).toContain('customTools');

            const saveBtn = host.querySelector('[data-pp-import-save]');
            saveBtn.click();
            await new Promise(r => setTimeout(r, 20));
            expect(await loadCustomPresetPacks(env.ctx)).toHaveLength(1);

            const applyBtn = host.querySelector('[data-pp-import-apply]');
            applyBtn.click();
            await new Promise(r => setTimeout(r, 20));
            expect(runExclusiveWrite).toHaveBeenCalled();
            expect(backups.createAuto).toHaveBeenCalledWith('auto-pack', expect.any(Object));
            expect(env.memoryState.recallMethod).toBe('rag');

            // Switch to Export tab -> save a bundle pack to library
            host.querySelector('[data-pp-tab="export"]').click();
            await new Promise(r => setTimeout(r, 10));
            const nameInput = host.querySelector('[data-pp-export-name]');
            nameInput.value = 'My Exported Bundle';
            nameInput.dispatchEvent(new Event('input', { bubbles: true }));
            host.querySelector('[data-pp-export-save]').click();
            await new Promise(r => setTimeout(r, 30));
            const savedAfterExport = await loadCustomPresetPacks(env.ctx);
            expect(savedAfterExport.some(p => p.meta.name === 'My Exported Bundle')).toBe(true);

            // Switch to Library tab -> verify items listed & delete works (two-click confirm)
            host.querySelector('[data-pp-tab="library"]').click();
            await new Promise(r => setTimeout(r, 30));
            const cards = host.querySelectorAll('[data-pp-pack-card]');
            expect(cards.length).toBeGreaterThanOrEqual(2);
            const delBtn = host.querySelector('[data-pp-pack-delete="pack-ui-mem"]');
            expect(delBtn).not.toBeNull();
            delBtn.click(); // arm confirmation
            await new Promise(r => setTimeout(r, 10));
            host.querySelector('[data-pp-pack-delete="pack-ui-mem"]').click(); // confirm delete
            await new Promise(r => setTimeout(r, 30));
            expect((await loadCustomPresetPacks(env.ctx)).some(p => p.meta.id === 'pack-ui-mem')).toBe(false);
        } finally {
            modal.close();
            document.body.innerHTML = '';
        }
    });

    test('9. standalone Preset Pack modal syncs light data-theme and background library load does not wipe active Import tab focus', async () => {
        document.body.innerHTML = '<div class="wbench" data-theme="light"></div><div id="ext-host"></div>';
        const host = document.getElementById('ext-host');
        let resolveSlowRead;
        const env = createFakeWorkbenchEnv();
        let readCount = 0;
        const origGetState = env.ctx.getGlobalState;
        env.ctx.getGlobalState = async (ns) => {
            readCount += 1;
            if (readCount === 1) {
                await new Promise((resolve) => { resolveSlowRead = resolve; });
            }
            return origGetState(ns);
        };

        const openPromise = openPresetPackModal({
            host,
            ctx: env.ctx,
            registry: env.registry,
            kind: 'memory',
            mode: 'import',
        });
        await new Promise(r => setTimeout(r, 10));

        const backdrop = host.querySelector('[data-wb-preset-pack-modal]');
        expect(backdrop?.dataset.theme).toBe('light');

        const textarea = host.querySelector('[data-pp-import-text]');
        textarea.focus();
        textarea.value = '{"draft":true}';
        resolveSlowRead();
        const modal = await openPromise;

        // Background library load completing while on Import tab must NOT tear down the Import textarea DOM node
        expect(host.querySelector('[data-pp-import-text]')).toBe(textarea);
        expect(readCount).toBe(1);
        modal.close();
        document.body.innerHTML = '';
    });

    test('10. Preset Pack modal ignores dragged backdrop click, IME keyCode 229 Escape, and open child overlay Escape', async () => {
        document.body.innerHTML = '<div id="pp-guard-host"></div>';
        const host = document.getElementById('pp-guard-host');
        const env = createFakeWorkbenchEnv();
        const modal = await openPresetPackModal({
            host,
            ctx: env.ctx,
            registry: env.registry,
            kind: 'bundle',
            mode: 'export',
        });
        try {
            const backdrop = host.querySelector('[data-wb-preset-pack-modal="true"]');
            const dialog = host.querySelector('.wb-pp-dialog');
            expect(backdrop).not.toBeNull();
            expect(dialog).not.toBeNull();

            // Dragging selection from inside dialog to backdrop must not close the modal
            dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            expect(host.querySelector('[data-wb-preset-pack-modal="true"]')).toBe(backdrop);

            // IME composition Escape (keyCode 229) must not close the modal
            const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
            Object.defineProperty(imeEsc, 'keyCode', { value: 229 });
            document.dispatchEvent(imeEsc);
            expect(host.querySelector('[data-wb-preset-pack-modal="true"]')).toBe(backdrop);

            // Open child overlay inside dialog must absorb Escape instead of closing modal
            const selectOverlay = document.createElement('div');
            selectOverlay.className = 'luker-select is-open';
            const dismissSpy = jest.fn(() => selectOverlay.classList.remove('is-open'));
            selectOverlay[Symbol.for('luker.overlay.dismiss')] = dismissSpy;
            dialog.appendChild(selectOverlay);

            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(host.querySelector('[data-wb-preset-pack-modal="true"]')).toBe(backdrop);

            // Direct mousedown + click on backdrop closes modal and cleans up open child overlays
            backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            expect(dismissSpy).toHaveBeenCalledTimes(1);
            expect(host.querySelector('[data-wb-preset-pack-modal="true"]')).toBeNull();
        } finally {
            modal.close();
            document.body.innerHTML = '';
        }
    });
});
