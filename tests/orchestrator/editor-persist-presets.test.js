import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const extensionSettings = { orchestrator: {} };
const writes = [];
const __defaultStateErrors = globalThis.Luker?.getContext?.()?.stateErrors;

globalThis.Luker = {
    getContext: () => ({
        stateErrors: __defaultStateErrors,
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
            unset: Symbol('unset'),
        },
        lib: {
            yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        },
        extensionSettings,
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
    }),
};

let persist;
beforeAll(async () => {
    persist = await import('../../public/scripts/extensions/orchestrator/editor-persist.js');
});

beforeEach(() => {
    extensionSettings.orchestrator = {
        presetLibraries: {
            loop: { p1: { name: 'P1', system_prompt: 'OLD', tools: {}, max_rounds: 10, wall_clock_budget_ms: 60000 } },
            director: {}, agenda: {}, spec: {},
        },
        activePresetIds: { spec: '', agenda: '', loop: 'p1', director: '' },
    };
    writes.length = 0;
});

describe('editor-persist — global writes land in active preset', () => {
    test('persistGlobalLoopEditorFrom writes to the active preset slot', async () => {
        await persist.persistGlobalLoopEditorFrom(extensionSettings.orchestrator, {
            mode: 'loop', system_prompt: 'NEW-PROMPT', tools: {}, max_rounds: 12, wall_clock_budget_ms: 60000,
        });
        expect(extensionSettings.orchestrator.presetLibraries.loop.p1.system_prompt).toBe('NEW-PROMPT');
        // Name is preserved across the rewrite
        expect(extensionSettings.orchestrator.presetLibraries.loop.p1.name).toBe('P1');
        // No legacy slot is written
        expect(extensionSettings.orchestrator.loopProfile).toBeUndefined();
    });
});

describe('editor-persist — character writes land in the card active slot', () => {
    test('persistCharacterLoopEditor seeds presetLibraries.loop and pins saved mode', async () => {
        const character = {
            avatar: 'alice.png',
            name: 'Alice',
            data: { extensions: { orchestrator: {} } },
        };
        const ctx = {
            characters: [character],
            // persistOrchestratorCharacterExtension calls ctx.writeExtensionField
            // (passed through context). The extensions.js mock above is here
            // for any transitive imports; the real write happens via ctx.
            writeExtensionField: async (id, key, value) => {
                const resolved = typeof value === 'function' ? value(character.data.extensions[key]) : value;
                character.data.extensions[key] = resolved;
                writes.push({ id, key, value: resolved });
            },
        };
        await persist.persistCharacterLoopEditor(ctx, extensionSettings.orchestrator, 'alice.png', {
            editor: { mode: 'loop', system_prompt: 'NEW-CARD-LOOP', tools: {}, max_rounds: 8, wall_clock_budget_ms: 60000 },
        });
        expect(writes.length).toBe(1);
        const payload = writes[0].value;
        expect(payload.presetLibraries.loop).toBeTruthy();
        const ids = Object.keys(payload.presetLibraries.loop);
        expect(ids.length).toBe(1);
        expect(payload.presetLibraries.loop[ids[0]].system_prompt).toBe('NEW-CARD-LOOP');
        // Single-scope model: persisting an editor draft activates the
        // card's slot; no overrideEnabled flag is written.
        expect(payload.activePresetIds.loop).toBe(ids[0]);
        expect(payload.overrideEnabled).toBeUndefined();
        expect(payload.override.mode).toBe('loop');
    });

    test('persistCharacterLoopEditor passes an updater so concurrent sibling mode edits survive', async () => {
        const character = {
            avatar: 'carol.png',
            name: 'Carol',
            data: { extensions: { orchestrator: {} } },
        };
        let passedFunction = false;
        const ctx = {
            characters: [character],
            writeExtensionField: async (id, key, value) => {
                passedFunction = typeof value === 'function';
                const concurrentState = {
                    presetLibraries: { director: { d1: { name: 'Director 1' } } },
                    activePresetIds: { director: 'd1' },
                };
                const resolved = typeof value === 'function' ? value(concurrentState) : value;
                character.data.extensions[key] = resolved;
                writes.push({ id, key, value: resolved });
            },
        };
        await persist.persistCharacterLoopEditor(ctx, extensionSettings.orchestrator, 'carol.png', {
            editor: { mode: 'loop', system_prompt: 'CONCURRENT-LOOP', tools: {}, max_rounds: 6, wall_clock_budget_ms: 60000 },
        });
        expect(passedFunction).toBe(true);
        expect(writes[0].value.presetLibraries.director.d1).toEqual({ name: 'Director 1' });
        expect(writes[0].value.activePresetIds.director).toBe('d1');
        expect(writes[0].value.presetLibraries.loop.default.system_prompt).toBe('CONCURRENT-LOOP');
    });

    test('persistOrchestratorCharacterExtension maps null updater return to UNSET_VALUE instead of literal null', async () => {
        const unsetSentinel = Symbol('test-unset');
        const character = {
            avatar: 'dana.png',
            name: 'Dana',
            data: { extensions: { orchestrator: { override: { mode: 'loop' } } } },
        };
        const recorded = [];
        const ctx = {
            constants: { unset: unsetSentinel },
            characters: [character],
            writeExtensionField: async (id, key, value) => {
                const resolved = typeof value === 'function'
                    ? await value(structuredClone(character.data.extensions[key]))
                    : value;
                recorded.push({ id, key, value: resolved });
                if (resolved === unsetSentinel) {
                    delete character.data.extensions[key];
                } else {
                    character.data.extensions[key] = resolved;
                }
                return true;
            },
        };

        const syncOk = await persist.persistOrchestratorCharacterExtension(ctx, 0, () => null);
        expect(syncOk).toBe(true);
        expect(recorded).toHaveLength(1);
        expect(recorded[0].value).toBe(unsetSentinel);
        expect(Object.prototype.hasOwnProperty.call(character.data.extensions, 'orchestrator')).toBe(false);

        character.data.extensions.orchestrator = { override: { mode: 'spec' } };
        const asyncOk = await persist.persistOrchestratorCharacterExtension(ctx, 0, async () => null);
        expect(asyncOk).toBe(true);
        expect(recorded).toHaveLength(2);
        expect(recorded[1].value).toBe(unsetSentinel);
        expect(Object.prototype.hasOwnProperty.call(character.data.extensions, 'orchestrator')).toBe(false);
    });

    test('setCharacterActivePresetForSavedMode validates avatar, mode, preset ownership, clearing, and persistence failure', async () => {
        const makeLibraries = () => ({
            override: { mode: 'loop' },
            presetLibraries: {
                spec: {},
                agenda: {},
                director: {},
                loop: {
                    reef_watch: { name: 'Reef watch', system_prompt: 'Keep the reef watch.', tools: {} },
                    tide_log: { name: 'Tide log', system_prompt: 'Keep the tide log.', tools: {} },
                },
            },
            activePresetIds: { spec: '', agenda: '', director: '', loop: 'reef_watch' },
        });
        const cardA = { avatar: 'watch-a.png', name: 'Maren', data: { extensions: { orchestrator: makeLibraries() } } };
        const cardB = { avatar: 'watch-b.png', name: 'Outer', data: { extensions: { orchestrator: makeLibraries() } } };
        const cardEmpty = { avatar: 'no-watch.png', name: 'Empty', data: { extensions: { orchestrator: {} } } };
        const settings = { executionMode: 'spec' };
        let shouldPersistSucceed = true;
        const writeCalls = [];
        const ctx = {
            characters: [cardA, cardB, cardEmpty],
            characterId: 0,
            extensionSettings: { orchestrator: settings },
            writeExtensionField: async (id, key, updater) => {
                writeCalls.push({ id, key });
                if (!shouldPersistSucceed) return false;
                const current = structuredClone(ctx.characters[id].data.extensions[key] || {});
                ctx.characters[id].data.extensions[key] = typeof updater === 'function' ? await updater(current) : updater;
                return true;
            },
        };

        // Invalid avatar, missing saved mode, unknown preset, and Object.prototype property reject without writing
        expect(await persist.setCharacterActivePresetForSavedMode(ctx, settings, 'missing.png', 'tide_log'))
            .toEqual({ ok: false, mode: '', reason: 'character_not_found' });
        expect(await persist.setCharacterActivePresetForSavedMode(ctx, settings, 'no-watch.png', 'tide_log'))
            .toEqual({ ok: false, mode: '', reason: 'no_saved_mode' });
        expect(await persist.setCharacterActivePresetForSavedMode(ctx, settings, 'watch-a.png', 'storm_drill'))
            .toEqual({ ok: false, mode: 'loop', reason: 'preset_not_found' });
        expect(await persist.setCharacterActivePresetForSavedMode(ctx, settings, 'watch-a.png', 'constructor'))
            .toEqual({ ok: false, mode: 'loop', reason: 'preset_not_found' });
        expect(writeCalls).toEqual([]);
        expect(settings.executionMode).toBe('spec');

        // Persist failure leaves stored activePresetIds and executionMode untouched
        shouldPersistSucceed = false;
        expect(await persist.setCharacterActivePresetForSavedMode(ctx, settings, 'watch-a.png', 'tide_log'))
            .toEqual({ ok: false, mode: 'loop', reason: 'persist_failed' });
        expect(cardA.data.extensions.orchestrator.activePresetIds.loop).toBe('reef_watch');
        expect(settings.executionMode).toBe('spec');

        // Valid switch on selected and unselected cards preserves presetLibraries; clearing resets activePresetId to ''
        shouldPersistSucceed = true;
        const preservedLibs = structuredClone(cardA.data.extensions.orchestrator.presetLibraries);
        expect(await persist.setCharacterActivePresetForSavedMode(ctx, settings, 'watch-a.png', 'tide_log'))
            .toEqual({ ok: true, mode: 'loop' });
        expect(cardA.data.extensions.orchestrator.activePresetIds.loop).toBe('tide_log');
        expect(cardA.data.extensions.orchestrator.presetLibraries).toEqual(preservedLibs);
        expect(settings.executionMode).toBe('loop');

        expect(await persist.setCharacterActivePresetForSavedMode(ctx, settings, 'watch-b.png', 'tide_log'))
            .toEqual({ ok: true, mode: 'loop' });
        expect(cardB.data.extensions.orchestrator.activePresetIds.loop).toBe('tide_log');

        expect(await persist.setCharacterActivePresetForSavedMode(ctx, settings, 'watch-a.png', ''))
            .toEqual({ ok: true, mode: 'loop' });
        expect(cardA.data.extensions.orchestrator.activePresetIds.loop).toBe('');
        expect(cardA.data.extensions.orchestrator.presetLibraries).toEqual(preservedLibs);
    });

    test('persistCharacterDirectorEditor preserves customTools, skills, subAgentMaxRounds, and all DIRECTOR_OWNED_KEYS while stripping passthrough fields', async () => {
        const character = {
            avatar: 'director_full.png',
            name: 'DirectorFull',
            data: { extensions: { orchestrator: {} } },
        };
        const settings = { allowedCardCustomTools: [] };
        const ctx = {
            characters: [character],
            saveSettingsDebounced: jest.fn(),
            writeExtensionField: async (id, key, value) => {
                const resolved = typeof value === 'function' ? value(character.data.extensions[key]) : value;
                character.data.extensions[key] = resolved;
                writes.push({ id, key, value: resolved });
                return true;
            },
        };

        const ok = await persist.persistCharacterDirectorEditor(ctx, settings, 'director_full.png', {
            editor: {
                avatar: 'director_full.png',
                mode: 'director',
                enabled: true,
                mainAgent: { systemPrompt: 'Main lead', skills: { visible: ['+', 'custom-main-skill'], deny: [] } },
                subAgents: [{ id: 'scout', systemPrompt: 'Scout prompt', maxRounds: 9 }],
                maxRounds: 25,
                maxConcurrentSubagents: 3,
                maxTotalSubagentRuns: 12,
                subAgentMaxRounds: 15,
                discardOnAbort: true,
                skills: { visible: ['mode-skill-a'], deny: ['mode-skill-b'] },
                customTools: [{
                    name: 'director_card_tool',
                    description: 'Custom director tool',
                    mode: 'read',
                    parameters: { type: 'object' },
                    body: 'return { ok: true };',
                }],
            },
        });

        expect(ok).toBe(true);
        const savedEntry = character.data.extensions.orchestrator.presetLibraries.director.default;
        expect(savedEntry.customTools.map(t => t.name)).toEqual(['director_card_tool']);
        expect(savedEntry.skills).toEqual({ visible: ['mode-skill-a'], deny: ['mode-skill-b'] });
        expect(savedEntry.subAgentMaxRounds).toBe(15);
        expect(savedEntry.subAgents[0].maxRounds).toBe(9);
        expect(savedEntry.discardOnAbort).toBe(true);
        expect(savedEntry.avatar).toBeUndefined();
        expect(savedEntry.enabled).toBeUndefined();
        expect(settings.allowedCardCustomTools).toEqual(['director_full.png']);
    });
});

describe('narrow patches — persistCustomToolsPatch & persistRuntimeLimitsPatch', () => {
    function makeNarrowSettings() {
        return {
            presetLibraries: {
                loop: {
                    p1: {
                        name: 'P1',
                        system_prompt: 'LOOP-SYS-UNCHANGED',
                        tools: { custom: { existing_tool: true } },
                        customTools: [{ name: 'existing_tool', description: 'was-here' }],
                        max_rounds: 10,
                    },
                },
                director: {
                    d1: {
                        name: 'D1',
                        mainAgent: { systemPrompt: 'DIRECTOR-MAIN-UNCHANGED' },
                        subAgents: [{ id: 'sub-a', systemPrompt: 'SUB-A-UNCHANGED' }],
                        tools: { custom: {} },
                        customTools: [],
                        maxRounds: 20,
                        maxConcurrentSubagents: 4,
                        maxTotalSubagentRuns: 16,
                        discardOnAbort: false,
                    },
                },
                agenda: {
                    a1: {
                        name: 'A1',
                        planner: { systemPrompt: 'AGENDA-PLANNER-UNCHANGED' },
                        agents: { 'ag-1': { systemPrompt: 'AG-1-UNCHANGED' } },
                        finalAgentId: 'ag-1',
                        limits: { plannerMaxRounds: 6, maxConcurrentAgents: 3, maxTotalRuns: 24 },
                        customTools: [{ name: 'existing_agenda_tool', description: 'was-here' }],
                        defaultTools: { custom: { some_flag: true } },
                    },
                },
                spec: {
                    s1: {
                        name: 'S1',
                        spec: { stages: [], defaultTools: { custom: {} }, customTools: [{ name: 'old_spec_tool', description: 'was-here' }] },
                        presets: {},
                    },
                },
            },
            activePresetIds: { spec: 's1', agenda: 'a1', loop: 'p1', director: 'd1' },
        };
    }

    function makeCardCtx() {
        const writes = [];
        const character = {
            avatar: 'alice.png',
            name: 'Alice',
            data: {
                extensions: {
                    orchestrator: {
                        presetLibraries: {
                            director: {
                                d1: {
                                    name: 'D1',
                                    mainAgent: { systemPrompt: 'CARD-MAIN-UNCHANGED' },
                                    subAgents: [],
                                    tools: { custom: {} },
                                    customTools: [],
                                    maxRounds: 30,
                                    maxConcurrentSubagents: 2,
                                    maxTotalSubagentRuns: 10,
                                },
                            },
                        },
                        activePresetIds: { spec: '', agenda: '', loop: '', director: 'd1' },
                        overrideEnabled: { director: true },
                    },
                },
            },
        };
        const ctx = {
            characters: [character],
            writeExtensionField: async (id, key, value) => {
                if (typeof value === 'function') value = await value(structuredClone(ctx.characters[id].data.extensions[key]));
                ctx.characters[id].data.extensions[key] = value;
                writes.push({ id, key, value });
                return true;
            },
        };
        return { ctx, writes };
    }

    test('persistCustomToolsPatch updates loop, spec, agenda, and character scope without clobbering sibling fields', async () => {
        const settings = makeNarrowSettings();
        await persist.persistCustomToolsPatch(null, settings, 'loop', 'global', [
            { name: 'new_alpha', description: 'A' },
            { name: 'new_beta', description: 'B' },
        ]);
        expect(settings.presetLibraries.loop.p1.customTools.map(t => t.name)).toEqual(['new_alpha', 'new_beta']);
        expect(settings.presetLibraries.loop.p1.tools.custom.existing_tool).toBe(true);
        expect(settings.presetLibraries.loop.p1.system_prompt).toBe('LOOP-SYS-UNCHANGED');

        await persist.persistCustomToolsPatch(null, settings, 'spec', 'global', [{ name: 'new_spec_tool', description: 'Z' }]);
        expect(settings.presetLibraries.spec.s1.spec.customTools.map(t => t.name)).toEqual(['new_spec_tool']);
        expect(settings.presetLibraries.spec.s1.customTools).toBeUndefined();

        await persist.persistCustomToolsPatch(null, settings, 'agenda', 'global', [{ name: 'agenda_new_tool', description: 'X' }]);
        const a = settings.presetLibraries.agenda.a1;
        expect(a.customTools.map(t => t.name)).toEqual(['agenda_new_tool']);
        expect(a.planner.systemPrompt).toBe('AGENDA-PLANNER-UNCHANGED');
        expect(a.agents['ag-1'].systemPrompt).toBe('AG-1-UNCHANGED');
        expect(a.finalAgentId).toBe('ag-1');
        expect(a.defaultTools.custom.some_flag).toBe(true);
        expect(a.limits).toEqual({ plannerMaxRounds: 6, maxConcurrentAgents: 3, maxTotalRuns: 24 });

        const { ctx, writes } = makeCardCtx();
        await persist.persistCustomToolsPatch(ctx, settings, 'director', 'character', [{ name: 'card_only_tool', description: 'X' }], { avatar: 'alice.png' });
        expect(writes).toHaveLength(1);
        expect(writes[0].value.presetLibraries.director.d1.customTools.map(t => t.name)).toEqual(['card_only_tool']);
        expect(writes[0].value.presetLibraries.director.d1.mainAgent.systemPrompt).toBe('CARD-MAIN-UNCHANGED');
        expect(writes[0].value.overrideEnabled.director).toBe(true);
    });

    test('persistRuntimeLimitsPatch merges limits across loop, director, agenda, and character scope without clobbering siblings', async () => {
        const settings = makeNarrowSettings();
        await persist.persistRuntimeLimitsPatch(null, settings, 'loop', 'global', { max_rounds: 99 });
        expect(settings.presetLibraries.loop.p1.max_rounds).toBe(99);
        expect(settings.presetLibraries.loop.p1.system_prompt).toBe('LOOP-SYS-UNCHANGED');

        await persist.persistRuntimeLimitsPatch(null, settings, 'director', 'global', { maxRounds: 99, maxConcurrentSubagents: 7 });
        expect(settings.presetLibraries.director.d1).toMatchObject({
            maxRounds: 99,
            maxConcurrentSubagents: 7,
            maxTotalSubagentRuns: 16,
        });
        expect(settings.presetLibraries.director.d1.mainAgent.systemPrompt).toBe('DIRECTOR-MAIN-UNCHANGED');

        await persist.persistRuntimeLimitsPatch(null, settings, 'agenda', 'global', { plannerMaxRounds: 12 });
        expect(settings.presetLibraries.agenda.a1.limits).toEqual({ plannerMaxRounds: 12, maxConcurrentAgents: 3, maxTotalRuns: 24 });
        expect(settings.presetLibraries.agenda.a1.customTools[0].name).toBe('existing_agenda_tool');
        expect(settings.presetLibraries.agenda.a1.defaultTools.custom.some_flag).toBe(true);

        const { ctx, writes } = makeCardCtx();
        await persist.persistRuntimeLimitsPatch(ctx, settings, 'director', 'character', { maxRounds: 55 }, { avatar: 'alice.png' });
        expect(writes).toHaveLength(1);
        expect(writes[0].value.presetLibraries.director.d1.maxRounds).toBe(55);
        expect(writes[0].value.presetLibraries.director.d1.mainAgent.systemPrompt).toBe('CARD-MAIN-UNCHANGED');
        expect(writes[0].value.overrideEnabled.director).toBe(true);
    });
});
