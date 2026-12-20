// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { migrateLegacyPluginIterationAi } from '../../public/scripts/lens-shared/model/workbench-ai-migration.js';

describe('migrateLegacyPluginIterationAi', () => {
    test('handles null, undefined, primitives, and arrays safely without mutating', () => {
        for (const bad of [null, undefined, '', 42, true, []]) {
            expect(migrateLegacyPluginIterationAi(bad)).toEqual({
                mutated: false,
                migratedTargets: [],
            });
        }
    });

    test('does not create workbench or workbench.ai when no non-empty legacy values exist', () => {
        const emptyExt = {};
        expect(migrateLegacyPluginIterationAi(emptyExt)).toEqual({
            mutated: false,
            migratedTargets: [],
        });
        expect(emptyExt).toEqual({});

        const whitespaceOnlyExt = {
            memory_graph: {
                requestApiPresetName: '   ',
                requestLlmPresetName: '',
                schemaIterationApiPresetName: null,
                schemaIterationPresetName: undefined,
            },
            orchestrator: {
                requestApiPresetName: '',
                aiSuggestPromptPresetName: '  ',
            },
            character_editor_assistant: {
                lorebookSyncApiPresetName: '',
                lorebookSyncLlmPresetName: ' ',
            },
        };
        expect(migrateLegacyPluginIterationAi(whitespaceOnlyExt)).toEqual({
            mutated: true,
            migratedTargets: [],
        });
        expect(whitespaceOnlyExt.workbench).toBeUndefined();
        expect(whitespaceOnlyExt.memory_graph).toEqual({});
        expect(whitespaceOnlyExt.orchestrator).toEqual({});
        expect(whitespaceOnlyExt.character_editor_assistant).toEqual({});

        // Second call is strictly idempotent
        expect(migrateLegacyPluginIterationAi(whitespaceOnlyExt)).toEqual({
            mutated: false,
            migratedTargets: [],
        });
    });

    test('migrates request* generation keys across all three plugins, deletes legacy keys, creates workbench.ai when absent, and stays idempotent', () => {
        const ext = {
            memory_graph: {
                enabled: true,
                requestApiPresetName: ' MgConn ',
                requestLlmPresetName: ' MgPreset ',
                schemaIterationApiPresetName: 'OldMgConn',
                schemaIterationPresetName: 'OldMgPreset',
            },
            orchestrator: {
                enabled: true,
                requestApiPresetName: 'OrchConn',
                requestLlmPresetName: 'OrchPreset',
                aiSuggestApiPresetName: 'OldOrchConn',
                aiSuggestPresetName: 'OldOrchPreset',
                aiSuggestPromptPresetName: 'VeryOldOrchPreset',
            },
            character_editor_assistant: {
                enabled: true,
                requestApiPresetName: 'CeaConn',
                requestLlmPresetName: 'CeaPreset',
                lorebookSyncApiPresetName: 'OldCeaConn',
                lorebookSyncLlmPresetName: 'OldCeaPreset',
            },
            sd: {
                presets: [{ name: 'Default', llm: { apiPresetName: 'SdConn', llmPresetName: 'SdPreset' } }],
            },
        };

        const first = migrateLegacyPluginIterationAi(ext);
        expect(first.mutated).toBe(true);
        expect(first.migratedTargets).toEqual(['memory', 'memory_graph', 'orch', 'card', 'world']);

        expect(ext.workbench.ai).toEqual({
            memory: { connection: 'MgConn', preset: 'MgPreset' },
            memory_graph: { connection: 'MgConn', preset: 'MgPreset' },
            orch: { connection: 'OrchConn', preset: 'OrchPreset' },
            card: { connection: 'CeaConn', preset: 'CeaPreset' },
            world: { connection: 'OldCeaConn', preset: 'OldCeaPreset' },
        });

        // Legacy keys are physically deleted while unrelated plugin fields remain
        expect(ext.memory_graph).toEqual({ enabled: true });
        expect(ext.orchestrator).toEqual({ enabled: true });
        expect(ext.character_editor_assistant).toEqual({ enabled: true });

        // SD settings are never touched
        expect(ext.sd).toEqual({
            presets: [{ name: 'Default', llm: { apiPresetName: 'SdConn', llmPresetName: 'SdPreset' } }],
        });

        // Second call is strictly idempotent
        expect(migrateLegacyPluginIterationAi(ext)).toEqual({
            mutated: false,
            migratedTargets: [],
        });
    });

    test('migrates older generation keys (schemaIteration*, aiSuggest*, lorebookSync*) when newer request* keys are empty or absent', () => {
        const ext = {
            memory_graph: {
                schemaIterationApiPresetName: 'OldMgConn',
                schemaIterationPresetName: 'OldMgPreset',
            },
            orchestrator: {
                requestApiPresetName: ' ',
                aiSuggestApiPresetName: 'OldOrchConn',
                aiSuggestPresetName: '',
                aiSuggestPromptPresetName: 'VeryOldOrchPreset',
            },
            character_editor_assistant: {
                lorebookSyncApiPresetName: 'OldCeaConn',
                lorebookSyncLlmPresetName: 'OldCeaPreset',
            },
        };

        const result = migrateLegacyPluginIterationAi(ext);
        expect(result).toEqual({
            mutated: true,
            migratedTargets: ['memory', 'memory_graph', 'orch', 'world'],
        });
        expect(ext.workbench.ai).toEqual({
            memory: { connection: 'OldMgConn', preset: 'OldMgPreset' },
            memory_graph: { connection: 'OldMgConn', preset: 'OldMgPreset' },
            orch: { connection: 'OldOrchConn', preset: 'VeryOldOrchPreset' },
            world: { connection: 'OldCeaConn', preset: 'OldCeaPreset' },
        });
        expect(ext.memory_graph).toEqual({});
        expect(ext.orchestrator).toEqual({});
        expect(ext.character_editor_assistant).toEqual({});
    });

    test('falls back world target to request* keys when lorebookSync* keys are empty in character_editor_assistant', () => {
        const ext = {
            character_editor_assistant: {
                requestApiPresetName: 'SharedCeaConn',
                requestLlmPresetName: 'SharedCeaPreset',
                lorebookSyncApiPresetName: '  ',
                lorebookSyncLlmPresetName: '',
            },
        };
        const result = migrateLegacyPluginIterationAi(ext);
        expect(result).toEqual({
            mutated: true,
            migratedTargets: ['card', 'world'],
        });
        expect(ext.workbench.ai).toEqual({
            card: { connection: 'SharedCeaConn', preset: 'SharedCeaPreset' },
            world: { connection: 'SharedCeaConn', preset: 'SharedCeaPreset' },
        });
        expect(ext.character_editor_assistant).toEqual({});
    });

    test('prefers aiSuggestPresetName over aiSuggestPromptPresetName for orchestrator', () => {
        const ext = {
            orchestrator: {
                aiSuggestPresetName: 'MidOrchPreset',
                aiSuggestPromptPresetName: 'OldestOrchPreset',
            },
        };
        expect(migrateLegacyPluginIterationAi(ext)).toEqual({
            mutated: true,
            migratedTargets: ['orch'],
        });
        expect(ext.workbench.ai.orch).toEqual({ preset: 'MidOrchPreset' });
        expect(ext.orchestrator).toEqual({});
    });

    test('never overwrites existing non-empty workbench.ai target fields and fills only empty fields', () => {
        const ext = {
            workbench: {
                uiMode: 'simple',
                ai: {
                    default: { connection: 'SharedConn', preset: 'SharedPreset' },
                    memory: { connection: 'KeepMemConn', preset: '' },
                    memory_graph: { connection: '', preset: 'KeepGraphPreset' },
                    orch: { connection: 'KeepOrchConn', preset: 'KeepOrchPreset' },
                    card: { connection: 'KeepCardConn', preset: '' },
                    world: { connection: '', preset: '' },
                },
            },
            memory_graph: {
                requestApiPresetName: 'LegacyMgConn',
                requestLlmPresetName: 'LegacyMgPreset',
            },
            orchestrator: {
                requestApiPresetName: 'LegacyOrchConn',
                requestLlmPresetName: 'LegacyOrchPreset',
            },
            character_editor_assistant: {
                requestApiPresetName: 'LegacyCeaConn',
                requestLlmPresetName: 'LegacyCeaPreset',
            },
        };

        const result = migrateLegacyPluginIterationAi(ext);
        expect(result).toEqual({
            mutated: true,
            migratedTargets: ['memory', 'memory_graph', 'card', 'world'],
        });
        expect(ext.workbench.uiMode).toBe('simple');
        expect(ext.workbench.ai.default).toEqual({ connection: 'SharedConn', preset: 'SharedPreset' });
        expect(ext.workbench.ai.memory).toEqual({ connection: 'KeepMemConn', preset: 'LegacyMgPreset' });
        expect(ext.workbench.ai.memory_graph).toEqual({ connection: 'LegacyMgConn', preset: 'KeepGraphPreset' });
        expect(ext.workbench.ai.orch).toEqual({ connection: 'KeepOrchConn', preset: 'KeepOrchPreset' });
        expect(ext.workbench.ai.card).toEqual({ connection: 'KeepCardConn', preset: 'LegacyCeaPreset' });
        expect(ext.workbench.ai.world).toEqual({ connection: 'LegacyCeaConn', preset: 'LegacyCeaPreset' });
        expect(ext.memory_graph).toEqual({});
        expect(ext.orchestrator).toEqual({});
        expect(ext.character_editor_assistant).toEqual({});
    });

    test('preserves luker_workbench settings when creating workbench.ai during migration', () => {
        const ext = {
            luker_workbench: {
                uiMode: 'simple',
                hotkey: '',
                ai: {
                    default: { connection: 'LegacyShared', preset: 'LegacySharedPreset' },
                    memory: { connection: 'ExistingMemConn', preset: '' },
                },
            },
            memory_graph: {
                requestApiPresetName: 'OldMgConn',
                requestLlmPresetName: 'OldMgPreset',
            },
        };

        const result = migrateLegacyPluginIterationAi(ext);
        expect(result).toEqual({
            mutated: true,
            migratedTargets: ['memory', 'memory_graph'],
        });
        expect(ext.workbench).toEqual({
            uiMode: 'simple',
            hotkey: '',
            ai: {
                default: { connection: 'LegacyShared', preset: 'LegacySharedPreset' },
                memory: { connection: 'ExistingMemConn', preset: 'OldMgPreset' },
                memory_graph: { connection: 'OldMgConn', preset: 'OldMgPreset' },
            },
        });
    });

    test('does not materialize workbench from luker_workbench when nothing is migrated', () => {
        const ext = {
            luker_workbench: { uiMode: 'simple' },
            memory_graph: { requestApiPresetName: '' },
        };
        const result = migrateLegacyPluginIterationAi(ext);
        expect(result).toEqual({ mutated: true, migratedTargets: [] });
        expect(ext.workbench).toBeUndefined();
        expect(ext.luker_workbench).toEqual({ uiMode: 'simple' });
        expect(ext.memory_graph).toEqual({});
    });

    test('migrates legacy completion_preset_assistant keys into workbench.ai.preset idempotently without overwriting new config', () => {
        const ext = {
            completion_preset_assistant: {
                requestApiProfileName: 'CpaConnProfile',
                requestApiPresetName: 'CpaConnLegacy',
                requestLlmPresetName: 'CpaPreset',
                iterBaseSystemPrompt: 'Keep prompt',
            },
        };

        const first = migrateLegacyPluginIterationAi(ext);
        expect(first).toEqual({
            mutated: true,
            migratedTargets: ['preset'],
        });
        expect(ext.workbench.ai.preset).toEqual({
            connection: 'CpaConnProfile',
            preset: 'CpaPreset',
        });
        expect(ext.completion_preset_assistant).toEqual({
            iterBaseSystemPrompt: 'Keep prompt',
        });

        // Idempotent second run
        expect(migrateLegacyPluginIterationAi(ext)).toEqual({
            mutated: false,
            migratedTargets: [],
        });

        // Falls back to requestApiPresetName when requestApiProfileName is empty, and never overwrites non-empty target fields
        const extWithExisting = {
            workbench: {
                ai: {
                    preset: { connection: '', preset: 'UserNewPreset' },
                },
            },
            completion_preset_assistant: {
                requestApiPresetName: 'OldCpaConn',
                requestLlmPresetName: 'OldCpaPreset',
            },
        };
        const second = migrateLegacyPluginIterationAi(extWithExisting);
        expect(second).toEqual({
            mutated: true,
            migratedTargets: ['preset'],
        });
        expect(extWithExisting.workbench.ai.preset).toEqual({
            connection: 'OldCpaConn',
            preset: 'UserNewPreset',
        });
        expect(extWithExisting.completion_preset_assistant).toEqual({});
    });
});
