// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';

const sharedSkillsApi = { list: jest.fn(async () => []) };
const sharedSettings = {
    orchestrator: {
        agendaPlannerMaxRounds: 4,
        agendaMaxConcurrentAgents: 2,
        agendaMaxTotalRuns: 12,
        nodeIterationMaxRounds: 3,
    },
};
globalThis.Luker = {
    __settings: sharedSettings,
    getContext: () => ({
        skills: sharedSkillsApi,
        translate: (s) => String(s ?? ''),
        getCurrentLocale: () => 'en',
        addLocaleData: () => {},
        saveSettings: async () => {},
        extensionSettings: sharedSettings,
        connectionProfiles: { list: () => [] },
        resolveTaskAi: createTestResolveTaskAi(),
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
            unset: Symbol('unset'),
        },
        lib: {
            yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        },
    }),
};

describe('non-slug-ids', () => {
    const skillsApi = sharedSkillsApi;

    let getActivePreset;
    let createIterationEditorFromWorkingProfile;
    let sanitizePresetMap;

    beforeAll(async () => {
        ({ getActivePreset } = await import('../../public/scripts/extensions/orchestrator/preset-library.js'));
        ({ createIterationEditorFromWorkingProfile, sanitizePresetMap } = await import('../../public/scripts/extensions/orchestrator/editable-spec.js'));
    });

    const LOOKOUT = '瞭望 员';
    const LOOKOUT_BARE = '瞭望';
    const NIGHT = '守夜';
    const STAGE = '守望 阶段';
    const LOOKOUT_NODE = '瞭望 节点';
    const MODES = { SPEC: 'spec', LOOP: 'loop', AGENDA: 'agenda', DIRECTOR: 'director' };

    function storedProfile() {
        return {
            name: 'Watch',
            spec: {
                stages: [{
                    id: STAGE,
                    mode: 'serial',
                    nodes: [
                        { id: LOOKOUT_NODE, preset: LOOKOUT },
                        { id: NIGHT, preset: NIGHT, tools: { lorebook: { search: true } } },
                    ],
                }],
            },
            presets: {
                [LOOKOUT]: { systemPrompt: 'Keep the lookout log.', userPromptTemplate: 'Next bell.' },
                [LOOKOUT_BARE]: { systemPrompt: 'Spare lookout.', userPromptTemplate: 'Spare bell.' },
                [NIGHT]: { systemPrompt: 'Keep the night watch.', userPromptTemplate: 'Next watch.' },
            },
        };
    }

    function globalSettings() {
        return {
            presetLibraries: { spec: { watch: storedProfile() }, agenda: {}, loop: {}, director: {} },
            activePresetIds: { spec: 'watch', agenda: '', loop: '', director: '' },
        };
    }

    function readGlobal(settings) {
        return getActivePreset(settings, MODES.SPEC, { scope: 'global' }).state;
    }

    describe('read path keeps non-slug ids verbatim', () => {
        test('active preset read keeps stage ids, node ids, node refs and preset keys as stored', () => {
            const state = readGlobal(globalSettings());
            expect(Object.keys(state.presets)).toEqual([LOOKOUT, LOOKOUT_BARE, NIGHT]);
            expect(state.spec.stages[0].id).toBe(STAGE);
            expect(state.spec.stages[0].nodes.map(n => [n.id, n.preset])).toEqual([[LOOKOUT_NODE, LOOKOUT], [NIGHT, NIGHT]]);
        });

        test('ids that differ only in non-slug characters stay distinct', () => {
            const map = sanitizePresetMap({ '瞭望': { systemPrompt: 'a' }, '守夜': { systemPrompt: 'b' }, 'a b': { systemPrompt: 'c' }, 'a_b': { systemPrompt: 'd' } });
            expect(Object.keys(map)).toEqual(['瞭望', '守夜', 'a b', 'a_b']);
            expect(Object.values(map).map(p => p.systemPrompt)).toEqual(['a', 'b', 'c', 'd']);
        });
    });

    describe('runtime id lookups match non-slug ids', () => {
        test('review rerun targets resolve a non-slug prior worker node', async () => {
            const { extractReviewDecision, resolveReviewTargetEntries } = await import('../../public/scripts/extensions/orchestrator/spec-runtime.js');
            const stages = [{ id: STAGE, nodes: [{ id: LOOKOUT_NODE, preset: LOOKOUT }, { id: '复核', preset: NIGHT, type: 'review' }] }];
            const decision = extractReviewDecision([{ name: 'luker_orch_request_rerun', args: { target_node_ids: [` ${LOOKOUT_NODE} `], review_feedback: 'Tighten the log.' } }], '复核');
            expect(decision.targetNodeIds).toEqual([LOOKOUT_NODE]);
            const [entry] = resolveReviewTargetEntries(stages, 0, 1, decision.targetNodeIds);
            expect(entry).toMatchObject({ nodeId: LOOKOUT_NODE, preset: LOOKOUT });
        });

        test('agenda dispatch reaches a non-slug agent and keeps distinct todo ids apart', async () => {
            const { applyAgendaPlannerOps, normalizeAgendaDispatches } = await import('../../public/scripts/extensions/orchestrator/agenda-runtime.js');
            const state = { todos: [], runs: [] };
            applyAgendaPlannerOps(state, { todo_ops: [{ op: 'add', todo_id: '巡夜', goal: 'Walk the wall.' }, { op: 'add', todo_id: '守灯', goal: 'Tend the lamp.' }] });
            expect(state.todos.map(t => t.id)).toEqual(['巡夜', '守灯']);
            const profile = { agents: { [LOOKOUT]: { systemPrompt: 'x' }, [NIGHT]: { systemPrompt: 'y' } } };
            const dispatches = normalizeAgendaDispatches(state, { dispatches: [{ todo_id: '巡夜', agent: LOOKOUT, task_brief: 'Walk the wall.' }] }, profile, {});
            expect(dispatches.map(d => [d.todoId, d.agent])).toEqual([['巡夜', LOOKOUT]]);
        });
    });

    describe('read path relinks node refs that v2.8.0 left dangling', () => {
        // v2.8.0 "apply to global" stored preset keys through its slug
        // transform (trim, whitespace → `_`, `[^a-zA-Z0-9_-]` → `_`) and kept
        // node refs raw. This entry is that literal shape.
        function v280Settings() {
            const profile = {
                name: 'Legacy',
                spec: {
                    stages: [{
                        id: 'watch',
                        mode: 'serial',
                        nodes: [
                            { id: 'lookout', preset: 'Lookout 甲' },
                            { id: 'first', preset: '瞭望' },
                            { id: 'second', preset: '守夜' },
                            { id: 'night', preset: 'Night 乙' },
                            { id: 'night_direct', preset: 'Night__' },
                        ],
                    }],
                },
                presets: {
                    'Lookout__': { systemPrompt: 'Keep the lookout log.' },
                    '__': { systemPrompt: 'Merged watch.' },
                    'Night__': { systemPrompt: 'Keep the night watch.' },
                },
            };
            return {
                presetLibraries: { spec: { legacy: profile }, agenda: {}, loop: {}, director: {} },
                activePresetIds: { spec: 'legacy', agenda: '', loop: '', director: '' },
            };
        }

        function refs(state) {
            return Object.fromEntries(state.spec.stages[0].nodes.map(n => [n.id, n.preset]));
        }

        test('a dangling ref whose v2.8.0 slug is a key is relinked to it', () => {
            const state = readGlobal(v280Settings());
            expect(refs(state).lookout).toBe('Lookout__');
            expect(state.presets[refs(state).lookout].systemPrompt).toBe('Keep the lookout log.');
        });

        test('refs whose keys v2.8.0 merged into one slug key stay unrepaired', () => {
            const state = readGlobal(v280Settings());
            expect([refs(state).first, refs(state).second]).toEqual(['瞭望', '守夜']);
        });

        test('a ref whose slug key is referenced directly by another node stays unrepaired', () => {
            const state = readGlobal(v280Settings());
            expect([refs(state).night, refs(state).night_direct]).toEqual(['Night 乙', 'Night__']);
        });

        test('a ref shared with a string-form node stays unrepaired on every node', () => {
            const settings = v280Settings();
            const stored = settings.presetLibraries.spec.legacy;
            stored.spec.stages[0].nodes = ['Watch 丙', { id: 'relief', preset: 'Watch 丙' }];
            stored.presets = { 'Watch__': { systemPrompt: 'Keep the watch.' } };
            const nodes = readGlobal(settings).spec.stages[0].nodes;
            expect(nodes[0]).toBe('Watch 丙');
            expect(nodes[1].preset).toBe('Watch 丙');
        });

        test('preset keys are never renamed', () => {
            const state = readGlobal(v280Settings());
            expect(Object.keys(state.presets)).toEqual(['Lookout__', '__', 'Night__']);
        });

        test('profiles without dangling refs are read unchanged', async () => {
            const { sanitizeSpec } = await import('../../public/scripts/extensions/orchestrator/spec-schema.js');
            const raw = storedProfile();
            const state = readGlobal(globalSettings());
            expect(state.spec).toEqual(sanitizeSpec(raw.spec));
            expect(state.presets).toEqual(sanitizePresetMap(raw.presets));
        });

        test('a relinked profile builds a lossless editor', () => {
            const settings = v280Settings();
            const stored = settings.presetLibraries.spec.legacy;
            stored.spec.stages[0].nodes = stored.spec.stages[0].nodes.filter(n => n.id === 'lookout');
            const before = readGlobal(settings);
            expect(refs(before).lookout).toBe('Lookout__');
            const editor = createIterationEditorFromWorkingProfile(before);
            expect(editor.spec.stages[0].nodes.map(n => [n.id, n.preset])).toEqual(before.spec.stages[0].nodes.map(n => [n.id, n.preset]));
            expect(editor.presets).toEqual(before.presets);
        });
    });

    describe('agent and preset references resolve against stored ids', () => {
        const PADDED = ' 守夜';
        const AMBIGUOUS = { ' 守夜': { systemPrompt: 'a' }, '守夜 ': { systemPrompt: 'b' } };

        test('resolveStoredIdReference returns the stored key, else the trimmed reference', async () => {
            const { resolveStoredIdReference } = await import('../../public/scripts/extensions/orchestrator/editable-spec.js');
            expect(resolveStoredIdReference({ [PADDED]: {} }, '守夜')).toBe(PADDED);
            expect(resolveStoredIdReference({ '守夜': {}, [PADDED]: {} }, PADDED)).toBe(PADDED);
            expect(resolveStoredIdReference(AMBIGUOUS, '守夜')).toBe('守夜');
            expect(resolveStoredIdReference({}, ' 守夜 ')).toBe('守夜');
        });

        test('the agenda final agent resolves to a padded key and falls back when ambiguous', async () => {
            const { sanitizeAgendaWorkingProfile } = await import('../../public/scripts/extensions/orchestrator/agenda-profile.js');
            const finalizer = { systemPrompt: 'Finalize.' };
            expect(sanitizeAgendaWorkingProfile({ agents: { finalizer, [PADDED]: {} }, finalAgentId: '守夜' }).finalAgentId).toBe(PADDED);
            expect(sanitizeAgendaWorkingProfile({ agents: { finalizer, ...AMBIGUOUS }, finalAgentId: '守夜' }).finalAgentId).toBe('finalizer');
            expect(sanitizeAgendaWorkingProfile({ agents: { '守夜': {}, [PADDED]: {} }, finalAgentId: PADDED }).finalAgentId).toBe(PADDED);
        });

        test('the agenda editor final agent select keeps the stored key', async () => {
            const { setAgendaEditorFinalAgent } = await import('../../public/scripts/extensions/orchestrator/agenda-profile.js');
            const editor = { agents: { finalizer: {}, [PADDED]: {} }, finalAgentId: 'finalizer' };
            setAgendaEditorFinalAgent(editor, PADDED);
            expect(editor.finalAgentId).toBe(PADDED);
            setAgendaEditorFinalAgent(editor, '');
            expect(editor.finalAgentId).toBe(PADDED);
        });

        test('agenda dispatch reaches a padded agent by its trimmed id and drops an ambiguous one', async () => {
            const { normalizeAgendaDispatches } = await import('../../public/scripts/extensions/orchestrator/agenda-runtime.js');
            const dispatch = { todo_id: 'watch', agent: '守夜', task_brief: 'Keep the watch.' };
            const reached = normalizeAgendaDispatches({ todos: [], runs: [] }, { dispatches: [dispatch] }, { agents: { [PADDED]: {} } }, {});
            expect(reached.map(d => d.agent)).toEqual([PADDED]);
            expect(normalizeAgendaDispatches({ todos: [], runs: [] }, { dispatches: [dispatch] }, { agents: AMBIGUOUS }, {})).toEqual([]);
        });

        test('spec editor node refs resolve to a padded preset without adding a sibling', async () => {
            const { ensureEditorIntegrity, setEditorNodePreset } = await import('../../public/scripts/extensions/orchestrator/editor-state.js');
            const editor = createIterationEditorFromWorkingProfile({
                spec: { stages: [{ id: 'watch', mode: 'serial', nodes: [{ id: 'night', preset: '守夜' }, { id: 'lookout', preset: 'lookout' }] }] },
                presets: { lookout: {}, [PADDED]: { systemPrompt: 'Keep the night watch.' } },
            });
            expect(editor.spec.stages[0].nodes[0].preset).toBe(PADDED);
            setEditorNodePreset(editor, editor.spec.stages[0].nodes[1], PADDED);
            ensureEditorIntegrity(editor);
            expect(editor.spec.stages[0].nodes.map(n => n.preset)).toEqual([PADDED, PADDED]);
            expect(Object.keys(editor.presets)).toEqual(['lookout', PADDED]);

            const ambiguous = createIterationEditorFromWorkingProfile({
                spec: { stages: [{ id: 'watch', mode: 'serial', nodes: [{ id: 'night', preset: '守夜' }] }] },
                presets: AMBIGUOUS,
            });
            expect(ambiguous.spec.stages[0].nodes[0].preset).toBe('守夜');
            expect(Object.keys(ambiguous.presets)).toEqual(Object.keys(AMBIGUOUS));
        });

        test('copying agenda agents into a spec editor keeps a padded final agent', async () => {
            const { copyAgendaAgentsIntoSpecEditor } = await import('../../public/scripts/extensions/orchestrator/preset-io.js');
            const agendaEditor = { agents: { lookout: {}, [PADDED]: { systemPrompt: 'Keep the night watch.' } }, finalAgentId: PADDED };
            const specEditor = { spec: null, presets: {} };
            copyAgendaAgentsIntoSpecEditor(agendaEditor, specEditor);
            const finalStage = specEditor.spec.stages.at(-1);
            expect(finalStage.nodes.map(n => n.preset)).toEqual([PADDED]);
            expect(Object.keys(specEditor.presets)).toEqual(['lookout', PADDED]);
        });

        test('the preset removal guard follows resolved refs', async () => {
            const { isPresetReferencedInSpec } = await import('../../public/scripts/extensions/orchestrator/editable-spec.js');
            const spec = { stages: [{ id: 'watch', nodes: [{ id: 'night', preset: '守夜' }] }] };
            const withExact = { '守夜': {}, [PADDED]: {} };
            expect([isPresetReferencedInSpec(spec, '守夜', withExact), isPresetReferencedInSpec(spec, PADDED, withExact)]).toEqual([true, false]);
            expect(Object.keys(AMBIGUOUS).map(id => isPresetReferencedInSpec(spec, id, AMBIGUOUS))).toEqual([true, true]);
        });

        test('the legacy slug repair leaves a ref that resolves to a padded key', () => {
            const profile = {
                name: 'Legacy',
                spec: { stages: [{ id: 'watch', mode: 'serial', nodes: [{ id: 'night', preset: 'Night 乙' }] }] },
                presets: { 'Night 乙 ': { systemPrompt: 'Padded.' }, 'Night__': { systemPrompt: 'Slug.' } },
            };
            const state = readGlobal({
                presetLibraries: { spec: { legacy: profile }, agenda: {}, loop: {}, director: {} },
                activePresetIds: { spec: 'legacy', agenda: '', loop: '', director: '' },
            });
            expect(state.spec.stages[0].nodes[0].preset).toBe('Night 乙');
        });

        test('skill export reads the padded preset a node refers to', async () => {
            const { collectResolvedSkillsForOrchPreset } = await import('../../public/scripts/extensions/orchestrator/collect-active-skills.js');
            skillsApi.list.mockImplementation(async () => [{ name: 'night-log', description: 'd', scope: { kind: 'preset', name: 'night-preset' } }]);
            try {
                const payload = (presets) => ({
                    mode: 'spec',
                    name: 'Watch',
                    profile: {
                        skills: { visible: [], deny: [] },
                        spec: { stages: [{ id: 'watch', nodes: [{ id: 'night', preset: '守夜', skills: { visible: ['night-log'], deny: [] } }] }] },
                        presets,
                    },
                });
                const resolved = await collectResolvedSkillsForOrchPreset(payload({ [PADDED]: { promptPresetName: 'night-preset' } }));
                expect([...resolved.values()].flatMap(group => group.names)).toEqual(['night-log']);
                const ambiguous = await collectResolvedSkillsForOrchPreset(payload({
                    ' 守夜': { promptPresetName: 'night-preset' },
                    '守夜 ': { promptPresetName: 'night-preset' },
                }));
                expect([...ambiguous.values()].flatMap(group => group.names)).toEqual([]);
            } finally {
                skillsApi.list.mockImplementation(async () => []);
            }
        });
    });
});

describe('stored-id-references-runtime', () => {
    const plannerResponses = [];
    const agentResponses = [];
    const agentRequests = [];
    let callSeq = 0;

    function makeRuntimeContext() {
        return {
            generateTask: async (opts) => {
                const requiredName = opts?.functionCallOptions?.requiredFunctionName || opts?.toolChoice?.function?.name || '';
                callSeq += 1;
                if (requiredName === 'luker_orch_planner_step') {
                    if (plannerResponses.length === 0) {
                        throw new Error('Planner LLM stub exhausted');
                    }
                    return {
                        toolCalls: [{ id: `tc_plan_${callSeq}`, name: requiredName, args: plannerResponses.shift() }],
                    };
                }
                agentRequests.push(JSON.stringify(opts));
                if (agentResponses.length === 0) {
                    throw new Error('Agent LLM stub exhausted');
                }
                const next = agentResponses.shift();
                if (Array.isArray(next?.toolCalls)) {
                    return next;
                }
                return {
                    toolCalls: [{ id: `tc_agent_${callSeq}`, name: requiredName || 'luker_orch_submit_result', args: next }],
                };
            },
        };
    }

    let runAgendaOrchestration;
    let runSpecOrchestration;

    beforeAll(async () => {
        ({ runAgendaOrchestration } = await import('../../public/scripts/extensions/orchestrator/agenda-runtime.js'));
        ({ runSpecOrchestration } = await import('../../public/scripts/extensions/orchestrator/spec-runtime.js'));
    });

    beforeEach(() => {
        plannerResponses.length = 0;
        agentResponses.length = 0;
        agentRequests.length = 0;
    });

    const PADDED = ' 守夜';
    const submit = text => ({ toolCalls: [{ id: `tc_${text}`, name: 'luker_orch_submit_result', args: { text } }], text: '', reasoning: '' });
    const finalGuidance = text => ({ toolCalls: [{ id: `tc_${text}`, name: 'luker_orch_final_guidance', args: { text } }], text: '', reasoning: '' });

    function agendaProfile(agents, finalAgentId) {
        return {
            mode: 'agenda',
            planner: { systemPrompt: 'plan', userPromptTemplate: 'plan' },
            agents,
            finalAgentId,
            limits: { plannerMaxRounds: 2, maxConcurrentAgents: 1, maxTotalRuns: 4 },
        };
    }

    describe('agenda runtime resolves agent references against stored keys', () => {
        test('a trimmed dispatch agent id and final agent id reach a padded agent', async () => {
            const profile = agendaProfile({ [PADDED]: { systemPrompt: 'NIGHT-WATCH-PROMPT', userPromptTemplate: 'watch', tools: { chat: { read_range: true } } } }, '守夜');
            plannerResponses.push({ dispatches: [{ todo_id: 'watch', agent: '守夜', task_brief: 'Keep the watch.', input_run_ids: [] }] });
            plannerResponses.push({ finalize: 'done.' });
            agentResponses.push(submit('watched'), submit('finalized'));
            await runAgendaOrchestration(makeRuntimeContext(), { signal: new AbortController().signal }, [], profile);
            expect(agentRequests).toHaveLength(2);
            expect(agentRequests.every(request => request.includes('NIGHT-WATCH-PROMPT'))).toBe(true);
        });

        test('an ambiguous final agent id is not resolved', async () => {
            const profile = agendaProfile({ ' 守夜': { systemPrompt: 'a' }, '守夜 ': { systemPrompt: 'b' } }, '守夜');
            plannerResponses.push({ finalize: 'done.' });
            await expect(runAgendaOrchestration(makeRuntimeContext(), { signal: new AbortController().signal }, [], profile))
                .rejects.toThrow('Agenda final agent \'守夜\' is not configured.');
            expect(agentRequests).toEqual([]);
        });
    });

    describe('spec runtime resolves node preset refs against stored keys', () => {
        function specProfile(mode, presets) {
            return {
                mode: 'spec',
                spec: { stages: [{ id: 'watch', mode, nodes: [{ id: 'night', preset: '守夜', type: 'worker' }] }] },
                presets,
            };
        }

        test.each(['serial', 'parallel'])('a %s node reaches a padded preset by its trimmed ref', async (mode) => {
            agentResponses.push(finalGuidance('watched'));
            await runSpecOrchestration(makeRuntimeContext(), { signal: new AbortController().signal }, [], specProfile(mode, { [PADDED]: { systemPrompt: 'NIGHT-WATCH-PROMPT', userPromptTemplate: 'watch' } }));
            expect(agentRequests).toHaveLength(1);
            expect(agentRequests[0]).toContain('NIGHT-WATCH-PROMPT');
        });

        test('a node ref matching several padded presets runs without either', async () => {
            agentResponses.push(finalGuidance('watched'));
            await runSpecOrchestration(makeRuntimeContext(), { signal: new AbortController().signal }, [], specProfile('serial', {
                ' 守夜': { systemPrompt: 'NIGHT-A' },
                '守夜 ': { systemPrompt: 'NIGHT-B' },
            }));
            expect(agentRequests).toHaveLength(1);
            expect(agentRequests[0]).not.toMatch(/NIGHT-[AB]/);
        });
    });
});

describe('agenda-final-agent-select', () => {
    let buildAgendaFinalAgentSelectModel;
    let validateStructure;
    let buildFlow;
    beforeAll(async () => {
        globalThis.Luker = globalThis.Luker || {
            getContext: () => ({
                extensionSettings: {},
                translate: (str) => String(str ?? ''),
                getCurrentLocale: () => 'en',
                addLocaleData: () => {},
            }),
        };
        ({ buildAgendaFinalAgentSelectModel, validateStructure } = await import('../../public/scripts/extensions/orchestrator/lens/model/edit.js'));
        ({ buildFlow } = await import('../../public/scripts/extensions/orchestrator/lens/model/profile.js'));
    });

    test('selects whitespace-padded agent by trimmed id and marks ambiguous padded ids as missing', () => {
        const PADDED = ' 守夜';
        const resolved = buildAgendaFinalAgentSelectModel({ finalizer: {}, [PADDED]: {} }, '守夜');
        expect(resolved.value).toBe(PADDED);
        expect(validateStructure('agenda', { agents: { finalizer: {}, [PADDED]: {} }, finalAgentId: '守夜' })).toEqual([]);
        const flow = buildFlow({ agents: { finalizer: {}, [PADDED]: {} }, finalAgentId: '守夜', planner: {} }, { mode: 'agenda' });
        expect(flow.agents[PADDED]?.kind).toBe('final');

        const ambiguous = buildAgendaFinalAgentSelectModel({ ' 守夜': {}, '守夜 ': {} }, '守夜');
        expect(ambiguous.value).toBe('守夜');
        expect(validateStructure('agenda', { agents: { ' 守夜': {}, '守夜 ': {} }, finalAgentId: '守夜' })).toHaveLength(1);
    });
});
