/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import lodash from 'lodash';
import yaml from 'yaml';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import {
    BACKUP_FILE_FORMAT,
    BACKUP_SCHEMA_VERSION,
    applyBackupPayload,
    validateBackupEnvelope,
} from '../../public/scripts/extensions/workbench/model/config-backups.js';
import {
    PRESET_PACK_FORMAT,
    PRESET_PACK_SCHEMA_VERSION,
    applyPresetPack,
    validatePresetPack,
} from '../../public/scripts/extensions/workbench/presets/preset-pack.js';

let activeCtx = null;
let MEMORY_BACKUP_HOOK;
let MEMORY_PRESET_PACK_HOOK;
let ORCHESTRATOR_BACKUP_HOOK;
let ORCHESTRATOR_PRESET_PACK_HOOK;

function baseConstants() {
    return {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        wiPosition: { BEFORE: 0, AFTER: 1, ANTop: 2, ANBottom: 3, AT_DEPTH: 4 },
        regexPlacement: { AI_OUTPUT: 2 },
    };
}

beforeAll(async () => {
    activeCtx = {
        lib: { lodash, yaml },
        constants: baseConstants(),
        worldInfoEntry: { template: {} },
        extensionSettings: { memory_graph: {}, orchestrator: {} },
        eventSource: { on: () => {}, emit: () => {}, makeFirst: () => {}, makeLast: () => {} },
        eventTypes: {},
        saveSettingsDebounced: () => {},
        saveSettings: async () => ({ ok: true, status: 'saved' }),
        registerExtensionApi: () => {},
        registerSlashCommand: () => {},
        SlashCommandParser: { addCommandObject: () => {} },
        SlashCommand: { fromProps: (p) => p },
        SlashCommandArgument: { fromProps: (p) => p },
        SlashCommandNamedArgument: { fromProps: (p) => p },
        ARGUMENT_TYPE: { STRING: 'string' },
    };
    globalThis.Luker = { getContext: () => activeCtx };
    globalThis.lukerContext = activeCtx;
    if (typeof globalThis.jQuery === 'undefined') {
        const jq = Object.assign(() => ({ on: () => jq, off: () => jq, find: () => jq, append: () => jq, html: () => jq, length: 0 }), {
            escapeSelector: (s) => s,
        });
        globalThis.jQuery = jq;
        globalThis.$ = jq;
    }
    const mgHooks = await import('../../public/scripts/extensions/memory-graph/workbench-hooks.js');
    const orchHooks = await import('../../public/scripts/extensions/orchestrator/workbench-hooks.js');
    MEMORY_BACKUP_HOOK = mgHooks.MEMORY_BACKUP_HOOK;
    MEMORY_PRESET_PACK_HOOK = mgHooks.MEMORY_PRESET_PACK_HOOK;
    ORCHESTRATOR_BACKUP_HOOK = orchHooks.ORCHESTRATOR_BACKUP_HOOK;
    ORCHESTRATOR_PRESET_PACK_HOOK = orchHooks.ORCHESTRATOR_PRESET_PACK_HOOK;
});

function createBeta1Harness() {
    const presetStore = new Map([
        ['Main Chat', { temperature: 1.0, prompts: [{ identifier: 'main', content: 'main' }] }],
        // Local conflicting preset with same name -> forces installBundledFeaturePresets remap
        ['Beta1 Mem Iter', { temperature: 0.99, prompts: [{ identifier: 'local', content: 'local-conflict' }] }],
    ]);

    const ctx = {
        lib: { lodash, yaml },
        constants: baseConstants(),
        worldInfoEntry: { template: {} },
        chatCompletionSettings: { function_calling: true },
        extensionSettings: {
            workbench: {
                uiMode: 'advanced',
                ai: {
                    default: { connection: 'SharedConn', preset: '' },
                    card: { connection: 'CardConn', preset: 'ExistingCardPreset' },
                },
            },
            memory_graph: {
                enabled: false,
                nodeTypeSchema: [],
            },
            orchestrator: {
                enabled: false,
                executionMode: 'loop',
            },
            connectionManager: {
                auxiliaryProfile: '',
                auxiliaryPreset: '',
            },
        },
        eventSource: { on: jest.fn(), emit: jest.fn() },
        eventTypes: {},
        saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
        saveSettingsDebounced: jest.fn(),
        getExtensionApi: () => null,
        ensurePresetHydrated: jest.fn(async (_api, name) => presetStore.get(name) || null),
        presets: {
            resolveGlobalOnly(name) {
                const target = String(name || '').trim().toLowerCase();
                for (const key of presetStore.keys()) {
                    if (key.toLowerCase() === target) {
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
                };
            },
            async save(target, body) {
                const name = String(target?.name || '').trim();
                presetStore.set(name, structuredClone(body));
                return { name };
            },
            async delete(ref) {
                const name = typeof ref === 'string' ? ref : ref?.name;
                presetStore.delete(name);
            },
        },
        getPresetManager: (api) => (api === 'openai'
            ? {
                getAllPresets: () => [...presetStore.keys()],
                getSelectedPresetName: () => 'Main Chat',
                getCompletionPresetByName: (name) => presetStore.get(name) || null,
            }
            : null),
    };

    activeCtx = ctx;
    globalThis.Luker = { getContext: () => activeCtx };
    globalThis.lukerContext = activeCtx;

    const registry = createWorkbenchRegistry();
    registry.registerSettings({
        apiVersion: 1,
        id: 'memory-graph',
        extension: 'memory-graph',
        title: 'Memory Graph',
        store: {
            get: (k) => ctx.extensionSettings.memory_graph[k],
            set: (k, v) => { ctx.extensionSettings.memory_graph[k] = v; },
        },
        groups: [{ id: 'g', title: 'G', fields: [{ key: 'enabled', type: 'toggle', label: 'Enabled' }] }],
        hooks: {
            backup: MEMORY_BACKUP_HOOK,
            presetPack: MEMORY_PRESET_PACK_HOOK,
        },
    });
    registry.registerSettings({
        apiVersion: 1,
        id: 'orchestrator',
        extension: 'orchestrator',
        title: 'Orchestration',
        store: {
            get: (k) => ctx.extensionSettings.orchestrator[k],
            set: (k, v) => { ctx.extensionSettings.orchestrator[k] = v; },
        },
        groups: [{ id: 'g', title: 'G', fields: [{ key: 'enabled', type: 'toggle', label: 'Enabled' }] }],
        hooks: {
            backup: ORCHESTRATOR_BACKUP_HOOK,
            presetPack: ORCHESTRATOR_PRESET_PACK_HOOK,
        },
    });

    return { ctx, registry, presetStore };
}

describe('v2.11.0-beta.1 legacy iteration preset preservation on backup and preset pack import', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
    });

    afterEach(() => {
        delete globalThis.Luker;
        delete globalThis.lukerContext;
        jest.restoreAllMocks();
    });

    test('migrates legacy CEA preset into card-app-studio and drops retired memory/orch iteration slots on beta.1 config backup restore', async () => {
        const { ctx, registry, presetStore } = createBeta1Harness();
        presetStore.set('Beta1 CEA Iter', { temperature: 0.99, prompts: [{ identifier: 'local', content: 'local-cea-conflict' }] });

        const beta1Envelope = {
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            id: 'bk-beta1',
            createdAt: '2026-12-19T00:00:00.000Z',
            trigger: 'manual',
            payload: {
                version: 1,
                workbench: {
                    uiMode: 'advanced',
                    aiDefaultPreset: '',
                },
                extensions: {
                    'memory-graph': {
                        memory_graph: {
                            enabled: true,
                            requestApiPresetName: 'OldLocalConn',
                            requestLlmPresetName: 'Beta1 Mem Iter',
                        },
                    },
                    orchestrator: {
                        orchestrator: {
                            enabled: true,
                            executionMode: 'loop',
                            requestApiPresetName: 'OldOrchConn',
                            requestLlmPresetName: 'Beta1 Orch Iter',
                        },
                    },
                    'character-editor-assistant': {
                        character_editor_assistant: {
                            requestLlmPresetName: 'Beta1 CEA Iter',
                        },
                    },
                },
                featurePresets: {
                    'Beta1 Mem Iter': { temperature: 0.15, prompts: [{ identifier: 'bm', content: 'beta1-mem-iter' }] },
                    'Beta1 Orch Iter': { temperature: 0.25, prompts: [{ identifier: 'bo', content: 'beta1-orch-iter' }] },
                    'Beta1 CEA Iter': { temperature: 0.35, prompts: [{ identifier: 'bc', content: 'beta1-cea-iter' }] },
                },
            },
        };

        const validated = validateBackupEnvelope(beta1Envelope, { registry });
        expect(validated.ok).toBe(true);
        expect(validated.snapshot.payload.workbench.aiTargetPresets).toEqual({
            'card-app-studio': 'Beta1 CEA Iter',
        });
        expect(validated.snapshot.payload.extensions['memory-graph'].memory_graph.requestLlmPresetName).toBeUndefined();
        expect(validated.snapshot.payload.extensions.orchestrator.orchestrator.requestLlmPresetName).toBeUndefined();

        const outcome = await applyBackupPayload(ctx, beta1Envelope.payload, { registry });
        expect(outcome.ok).toBe(true);

        // Beta1 CEA Iter conflicted with local preset -> remapped to new installed preset name on card-app-studio
        const studioPreset = ctx.extensionSettings.workbench.ai['card-app-studio'].preset;
        expect(studioPreset).toBeTruthy();
        expect(studioPreset).not.toBe('Beta1 CEA Iter');
        expect(presetStore.get(studioPreset)?.temperature).toBe(0.35);

        // Retired slots are not created from beta.1 backups
        expect(ctx.extensionSettings.workbench.ai.memory).toBeUndefined();
        expect(ctx.extensionSettings.workbench.ai.memory_graph).toBeUndefined();
        expect(ctx.extensionSettings.workbench.ai.orch).toBeUndefined();

        // Legacy keys are not written back onto plugin settings
        expect(ctx.extensionSettings.memory_graph.requestLlmPresetName).toBeUndefined();
        expect(ctx.extensionSettings.orchestrator.requestLlmPresetName).toBeUndefined();
    });

    test('imports legacy presetBindings.request from beta.1 bundle and single-module preset packs into workbench.ai targets', async () => {
        const { ctx, registry, presetStore } = createBeta1Harness();

        const beta1Bundle = {
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: 'bundle',
            meta: { id: 'beta1-bundle', name: 'Beta1 Full Bundle' },
            payload: {
                modules: {
                    memory: {
                        enabled: true,
                        recallMethod: 'llm',
                        presetBindings: {
                            extract: 'Mem Extract',
                            request: 'Beta1 Mem Iter',
                        },
                    },
                    orchestrator: {
                        enabled: true,
                        executionMode: 'loop',
                        presetBindings: {
                            llmNode: 'Orch Sub',
                            request: 'Beta1 Orch Iter',
                        },
                    },
                },
            },
            featurePresets: {
                'Mem Extract': { temperature: 0.1, prompts: [{ identifier: 'me', content: 'me' }] },
                'Beta1 Mem Iter': { temperature: 0.15, prompts: [{ identifier: 'bm', content: 'beta1-mem-iter' }] },
                'Orch Sub': { temperature: 0.2, prompts: [{ identifier: 'os', content: 'os' }] },
                'Beta1 Orch Iter': { temperature: 0.25, prompts: [{ identifier: 'bo', content: 'beta1-orch-iter' }] },
            },
        };

        // Cross-entry extraction of single-module 'memory' pack keeps bundled Beta1 Mem Iter preset
        const singleMemoryExtracted = validatePresetPack(beta1Bundle, { expectedKind: 'memory', registry });
        expect(singleMemoryExtracted.ok).toBe(true);
        expect(singleMemoryExtracted.pack.featurePresets['Beta1 Mem Iter']).toBeDefined();

        // Full bundle apply installs & remaps legacy presetBindings.request into workbench.ai.{memory,memory_graph,orch}
        const applied = await applyPresetPack(ctx, beta1Bundle, { registry });
        expect(applied.ok).toBe(true);

        const remappedMemIter = ctx.extensionSettings.workbench.ai.memory.preset;
        expect(remappedMemIter).toBeTruthy();
        expect(remappedMemIter).not.toBe('Beta1 Mem Iter');
        expect(presetStore.get(remappedMemIter)?.temperature).toBe(0.15);
        expect(ctx.extensionSettings.workbench.ai.memory_graph.preset).toBe(remappedMemIter);
        expect(ctx.extensionSettings.workbench.ai.orch.preset).toBe('Beta1 Orch Iter');
        expect(ctx.extensionSettings.memory_graph.requestLlmPresetName).toBeUndefined();
        expect(ctx.extensionSettings.orchestrator.requestLlmPresetName).toBeUndefined();
    });
});
