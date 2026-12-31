import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import yaml from 'yaml';
import { installBrowserModuleContext } from '../util/browser-module-context.js';

const extensionSettings = { orchestrator: {} };

let browserEnv;
let editorState;
beforeAll(async () => {
    browserEnv = installBrowserModuleContext({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        lib: { yaml },
        extensionSettings,
    });
    editorState = await import('../../public/scripts/extensions/orchestrator/editor-state.js');
});

afterAll(() => {
    browserEnv?.restore();
});

beforeEach(() => {
    extensionSettings.orchestrator = {
        presetLibraries: {
            loop: { p1: { name: 'P1', system_prompt: 'PROMPT-FROM-P1', tools: {}, max_rounds: 10, wall_clock_budget_ms: 60000 } },
            director: {}, agenda: {}, spec: {},
        },
        activePresetIds: { spec: '', agenda: '', loop: 'p1', director: '' },
    };
});

describe('editor-state — load functions read active preset', () => {
    test('loadGlobalLoopEditorState returns the active loop preset payload', () => {
        const draft = editorState.loadGlobalLoopEditorState();
        expect(draft.system_prompt).toBe('PROMPT-FROM-P1');
    });

    test('switching activePresetIds.loop changes what loadGlobalLoopEditorState returns', () => {
        extensionSettings.orchestrator.presetLibraries.loop.p2 = {
            name: 'P2', system_prompt: 'PROMPT-FROM-P2', tools: {}, max_rounds: 5, wall_clock_budget_ms: 60000,
        };
        extensionSettings.orchestrator.activePresetIds.loop = 'p2';
        const draft = editorState.loadGlobalLoopEditorState();
        expect(draft.system_prompt).toBe('PROMPT-FROM-P2');
    });

    test('loadCharacterEditorState enabled reflects card active slot', () => {
        const avatar = 'default_Seraphina.png';
        extensionSettings.orchestrator = {
            executionMode: 'spec',
            presetLibraries: { spec: { g: { name: 'G', spec: { stages: [] }, presets: {} } }, agenda: {}, loop: {}, director: {} },
            activePresetIds: { spec: 'g', agenda: '', loop: '', director: '' },
        };
        const makeCtx = (orchExt) => ({
            characterId: 0,
            characters: [{ avatar, name: 'Seraphina', data: { extensions: { orchestrator: orchExt } } }],
        });

        expect(editorState.loadCharacterEditorState(makeCtx({
            presetLibraries: { spec: { c: { name: 'C', spec: { stages: [] }, presets: {} } } },
            activePresetIds: { spec: 'c' },
        }), avatar).enabled).toBe(true);

        expect(editorState.loadCharacterEditorState(makeCtx({
            presetLibraries: { spec: { c: { name: 'C', spec: { stages: [] }, presets: {} } } },
            activePresetIds: { spec: '' },
        }), avatar).enabled).toBe(false);
    });

    test('loadCharacterDirectorEditorState merges character overrides and preserves explicit empty clears', async () => {
        const { createDefaultDirectorProfile } = await import('../../public/scripts/extensions/orchestrator/director-defaults.js');
        const primeGlobal = (profile) => {
            extensionSettings.orchestrator = {
                presetLibrariesMigrationDone: 1,
                presetLibraries: { spec: {}, agenda: {}, loop: {}, director: { default: { name: 'Default', ...profile } } },
                activePresetIds: { spec: '', agenda: '', loop: '', director: 'default' },
            };
        };
        const makeCtx = (overrideDirector) => ({
            characterId: 0,
            characters: [{
                avatar: 'default_Seraphina.png',
                name: 'Seraphina',
                data: {
                    extensions: {
                        orchestrator: {
                            override: { mode: 'director' },
                            presetLibraries: { spec: {}, agenda: {}, loop: {}, director: { default: { name: 'Override', ...overrideDirector } } },
                            activePresetIds: { spec: '', agenda: '', loop: '', director: 'default' },
                            overrideEnabled: { director: true },
                        },
                    },
                },
            }],
        });

        primeGlobal(createDefaultDirectorProfile());
        const loaded = editorState.loadCharacterDirectorEditorState(makeCtx({
            mainAgent: { systemPrompt: 'OVERRIDE_MAIN_PROMPT_MARKER', apiPresetName: 'override-api', promptPresetName: 'override-prompt', tools: null },
            subAgents: [{ id: 'override_critic', description: 'override-only critic', systemPrompt: 'critic body', apiPresetName: '', promptPresetName: '', tools: null }],
            maxRounds: 7,
            maxConcurrentSubagents: 2,
            maxTotalSubagentRuns: 11,
            tools: {},
            discardOnAbort: true,
        }), 'default_Seraphina.png');
        expect(loaded.mainAgent.systemPrompt).toBe('OVERRIDE_MAIN_PROMPT_MARKER');
        expect(loaded.maxRounds).toBe(7);
        expect(loaded.maxConcurrentSubagents).toBe(2);
        expect(loaded.maxTotalSubagentRuns).toBe(11);
        expect(loaded.discardOnAbort).toBe(true);
        expect(loaded.subAgents).toHaveLength(1);
        expect(loaded.subAgents[0]).toMatchObject({ id: 'override_critic', systemPrompt: 'critic body' });
        expect(loaded.enabled).toBe(true);

        const globalProfile = createDefaultDirectorProfile();
        globalProfile.mainAgent.systemPrompt = 'GLOBAL_PROMPT';
        globalProfile.subAgents = [{ id: 'global_sub', description: 'd', systemPrompt: 'gp', apiPresetName: '', promptPresetName: '', tools: null }];
        primeGlobal(globalProfile);
        const cleared = editorState.loadCharacterDirectorEditorState(makeCtx({
            mainAgent: { systemPrompt: '', apiPresetName: '', promptPresetName: '', tools: null },
            subAgents: [],
            maxRounds: 9,
            tools: {},
        }), 'default_Seraphina.png');
        expect(cleared.mainAgent.systemPrompt).toBe('');
        expect(cleared.subAgents).toHaveLength(0);
        expect(cleared.maxRounds).toBe(9);
    });
});
