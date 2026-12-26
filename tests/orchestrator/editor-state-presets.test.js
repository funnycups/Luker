import { jest } from '@jest/globals';

const extensionSettings = { orchestrator: {} };

// defaults.js (transitively imported by preset-library.js) reads
// `Luker.getContext().constants.{promptRoles,wiPosition}` at module
// load time — added in 571c529c2 after the verbatim mock header in this
// plan was authored. Provide a minimal shim so module evaluation succeeds.
//
// editor-state.js (the module under test) also captures
// `Luker.getContext().extensionSettings` at module-load time into a
// local `extension_settings` const. Expose the shared `extensionSettings`
// here so beforeEach() mutations propagate into getSettings().
globalThis.Luker = {
    getContext: () => ({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        lib: {
            yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        },
        extensionSettings,
    }),
};

jest.unstable_mockModule('../../public/lib.js', async () => {
    const { default: lodash } = await import('lodash');
    return { lodash, yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) } };
});
// agenda-profile → editable-spec → agent-resolution → connection-manager →
// openai → group-chats → bookmarks → request-compression → '/lib.js' (note
// leading slash — not the same specifier as the mocked '../../public/lib.js').
// Sever the chain at the connection-manager gate so the real agent-resolution
// runs (it only pulls textgen-models.js transitively through this entry).
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: extensionSettings,
    getContext: () => ({}),
    writeExtensionField: async () => {},
    UNSET_VALUE: Symbol('unset'),
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    saveSettingsDebounced: () => {},
    saveSettings: async () => {},
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { IN_PROMPT: 0, IN_CHAT: 1 },
    substituteParams: (s) => s,
    chat_metadata: {},
    this_chid: 0,
    characters: [],
    getRequestHeaders: () => ({}),
    saveCharacterDebounced: () => {},
    menu_type: '',
    eventSource: { on: () => {}, off: () => {}, emit: () => {} },
    event_types: {},
    getExtensionPromptByName: () => '',
    saveMetadata: async () => {},
    getCurrentChatId: () => '',
    create_save: {},
    name1: '',
    buildObjectPatchOperations: () => [],
    buildObjectPatchOperationsAsync: async () => [],
    requestAsyncDiffForNextSettingsSave: () => {},
    getOneCharacter: () => null,
    select_selected_character: () => {},
    user_avatar: '',
    processDroppedFiles: () => {},
}));
jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
    wi_anchor_position: {},
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    addLocaleData: () => {},
    translate: (s) => String(s ?? ''),
    t: (s) => String(s ?? ''),
}));

let editorState;
beforeAll(async () => {
    editorState = await import('../../public/scripts/extensions/orchestrator/editor-state.js');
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
