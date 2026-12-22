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

    test('does not create workbench or workbench.ai when no non-empty legacy values exist, while cleaning empty legacy keys', () => {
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
                requestApiPresetName: ' ',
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

    test('migrates legacy character_editor_assistant.request* to card-app-studio, deletes retired legacy keys, and does not seed retired iteration slots', () => {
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
                requestApiPresetName: ' CeaConn ',
                requestLlmPresetName: ' CeaPreset ',
                lorebookSyncApiPresetName: 'OldCeaConn',
                lorebookSyncLlmPresetName: 'OldCeaPreset',
            },
            completion_preset_assistant: {
                requestApiProfileName: 'CpaConnProfile',
                requestApiPresetName: 'CpaConnLegacy',
                requestLlmPresetName: 'CpaPreset',
                iterBaseSystemPrompt: 'Keep prompt',
            },
            sd: {
                presets: [{ name: 'Default', llm: { apiPresetName: 'SdConn', llmPresetName: 'SdPreset' } }],
            },
        };

        const first = migrateLegacyPluginIterationAi(ext);
        expect(first).toEqual({
            mutated: true,
            migratedTargets: ['card-app-studio'],
        });

        expect(ext.workbench.ai).toEqual({
            'card-app-studio': { connection: 'CeaConn', preset: 'CeaPreset' },
        });

        // Legacy keys are physically deleted while unrelated plugin fields remain
        expect(ext.memory_graph).toEqual({ enabled: true });
        expect(ext.orchestrator).toEqual({ enabled: true });
        expect(ext.character_editor_assistant).toEqual({ enabled: true });
        expect(ext.completion_preset_assistant).toEqual({ iterBaseSystemPrompt: 'Keep prompt' });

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

    test('prefers workbench.ai.card over older character_editor_assistant.request* and never overwrites existing card-app-studio fields', () => {
        const ext = {
            workbench: {
                uiMode: 'simple',
                ai: {
                    default: { connection: 'SharedConn', preset: 'SharedPreset' },
                    card: { connection: 'WbCardConn', preset: 'WbCardPreset' },
                },
            },
            character_editor_assistant: {
                requestApiPresetName: 'LegacyCeaConn',
                requestLlmPresetName: 'LegacyCeaPreset',
            },
        };

        expect(migrateLegacyPluginIterationAi(ext)).toEqual({
            mutated: true,
            migratedTargets: ['card-app-studio'],
        });
        expect(ext.workbench.uiMode).toBe('simple');
        expect(ext.workbench.ai['card-app-studio']).toEqual({
            connection: 'WbCardConn',
            preset: 'WbCardPreset',
        });
        expect(ext.character_editor_assistant).toEqual({});

        // Never overwrites existing non-empty fields in workbench.ai['card-app-studio']
        const extPartial = {
            workbench: {
                ai: {
                    card: { connection: 'CardConn', preset: 'CardPreset' },
                    'card-app-studio': { connection: 'KeepStudioConn', preset: '' },
                },
            },
        };
        expect(migrateLegacyPluginIterationAi(extPartial)).toEqual({
            mutated: true,
            migratedTargets: ['card-app-studio'],
        });
        expect(extPartial.workbench.ai['card-app-studio']).toEqual({
            connection: 'KeepStudioConn',
            preset: 'CardPreset',
        });
        expect(migrateLegacyPluginIterationAi(extPartial)).toEqual({
            mutated: false,
            migratedTargets: [],
        });
    });

    test('preserves luker_workbench settings when materializing workbench.ai["card-app-studio"]', () => {
        const ext = {
            luker_workbench: {
                uiMode: 'simple',
                hotkey: '',
                ai: {
                    default: { connection: 'LegacyShared', preset: 'LegacySharedPreset' },
                    card: { connection: 'LegacyCardConn', preset: 'LegacyCardPreset' },
                },
            },
        };

        expect(migrateLegacyPluginIterationAi(ext)).toEqual({
            mutated: true,
            migratedTargets: ['card-app-studio'],
        });
        expect(ext.workbench).toEqual({
            uiMode: 'simple',
            hotkey: '',
            ai: {
                default: { connection: 'LegacyShared', preset: 'LegacySharedPreset' },
                'card-app-studio': { connection: 'LegacyCardConn', preset: 'LegacyCardPreset' },
            },
        });
        expect(ext.workbench.ai.card).toBeUndefined();
        expect(ext.luker_workbench.ai.card).toBeUndefined();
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
});
