// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeAll, afterAll, describe, expect, jest, test } from '@jest/globals';
import yaml from 'yaml';
import { installBrowserModuleContext } from '../util/browser-module-context.js';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';

jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
}));

jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/skill-resolution.js', () => ({
    buildSkillRuntimeContext: () => ({}),
    resolveAgentVisibleSkills: async () => [],
    buildAvailableSkillsBlock: () => '',
    invalidateSkillInventory: () => {},
}));

let runAgendaOrchestration;
let runSpecOrchestration;
let browserEnv;

beforeAll(async () => {
    browserEnv = installBrowserModuleContext({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiAnchor: {},
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        extensionSettings: {
            orchestrator: {
                toolCallRetryMax: 2,
                reviewRerunMaxRounds: 2,
                rpmLimit: 0,
                maxRecentMessages: 10,
                includeWorldInfo: false,
            },
        },
        lib: { yaml },
        resolveTaskAi: createTestResolveTaskAi(),
    });
    ({ runAgendaOrchestration } = await import('../../public/scripts/extensions/orchestrator/agenda-runtime.js'));
    ({ runSpecOrchestration } = await import('../../public/scripts/extensions/orchestrator/spec-runtime.js'));
});

afterAll(() => {
    browserEnv?.restore();
});

describe('orchestrator spec and agenda turn-primitive schema error feedback', () => {
    test('agenda planner feeds schema error back via role:tool and self-corrects within shared toolCallRetryMax budget', async () => {
        const captured = [];
        const responses = [
            // Round 1: invalid schema (dispatches is null instead of array)
            {
                assistantText: '',
                toolCalls: [{ id: 'p_bad', name: 'luker_orch_planner_step', args: { dispatches: null } }],
            },
            // Round 2: self-corrected valid dispatch
            {
                assistantText: '',
                toolCalls: [{
                    id: 'p_ok',
                    name: 'luker_orch_planner_step',
                    args: {
                        dispatches: [{ todo_id: 'main', agent: 'writer', task_brief: 'draft', input_run_ids: [] }],
                    },
                }],
            },
            // Agent call: valid single-round result
            {
                assistantText: '',
                toolCalls: [{ id: 'a_ok', name: 'luker_orch_submit_result', args: { text: 'Final agenda capsule' } }],
            },
            // Planner step 2: finalize
            {
                assistantText: '',
                toolCalls: [{ id: 'p_fin', name: 'luker_orch_planner_step', args: { finalize: 'done' } }],
            },
            // Finalizer agent call (finalAgentId='writer') produces the final capsule
            {
                assistantText: '',
                toolCalls: [{ id: 'a_fin', name: 'luker_orch_submit_result', args: { text: 'Final agenda capsule' } }],
            },
        ];

        const context = {
            chat: [{ is_user: true, mes: 'Hello' }],
            extensionSettings: {},
            chatCompletionSettings: {},
            presets: { list: () => [] },
            __openNotes: [],
            generateTask: jest.fn(async (opts) => {
                captured.push(structuredClone(opts.taskMessages));
                return responses.shift();
            }),
        };

        const profile = {
            mode: 'agenda',
            planner: { systemPrompt: 'Plan.', userPromptTemplate: 'User: {{last_user}}' },
            agents: {
                writer: { systemPrompt: 'Write.', userPromptTemplate: 'Brief: {{task_brief}}' },
            },
            finalAgentId: 'writer',
            limits: { plannerMaxRounds: 3, maxConcurrentAgents: 1, maxTotalRuns: 4 },
        };

        const out = await runAgendaOrchestration(
            context,
            { chat: [{ role: 'user', content: 'Hello' }], type: 'normal' },
            [{ role: 'user', content: 'Hello' }],
            profile,
        );

        expect(out.stageOutputs.at(-1).nodes[0].output).toBe('Final agenda capsule');
        // Round 2 planner request must carry the role:'tool' error for p_bad (not a blind identical resend).
        const round2ToolMsg = captured[1].find(m => m.role === 'tool' && m.tool_call_id === 'p_bad');
        expect(round2ToolMsg).toBeDefined();
        expect(JSON.parse(round2ToolMsg.content).error).toContain('expected type \'array\', got \'null\'');
    });

    test('spec review node feeds schema error back via role:tool and approves on self-corrected retry', async () => {
        const captured = [];
        const responses = [
            // Worker node output
            {
                assistantText: '',
                toolCalls: [{ id: 'w1', name: 'luker_orch_node_output', args: { summary: 'draft', guidance: 'keep steady' } }],
            },
            // Review node round 1: review_feedback is null instead of string
            {
                assistantText: '',
                toolCalls: [{ id: 'rev_bad', name: 'luker_orch_review_approve', args: { review_feedback: null } }],
            },
            // Review node round 2: valid approve
            {
                assistantText: '',
                toolCalls: [{ id: 'rev_ok', name: 'luker_orch_review_approve', args: { review_feedback: 'looks good' } }],
            },
            // Final stage worker output
            {
                assistantText: '',
                toolCalls: [{ id: 'w2', name: 'luker_orch_final_guidance', args: { text: 'Spec final guidance' } }],
            },
        ];

        const context = {
            chat: [{ is_user: true, mes: 'Hello' }],
            extensionSettings: {},
            chatCompletionSettings: {},
            presets: { list: () => [] },
            __openNotes: [],
            generateTask: jest.fn(async (opts) => {
                captured.push(structuredClone(opts.taskMessages));
                return responses.shift();
            }),
        };

        const profile = {
            mode: 'spec',
            spec: {
                stages: [
                    {
                        id: 's1',
                        mode: 'serial',
                        nodes: [
                            { id: 'worker1', preset: 'p_work', type: 'worker' },
                            { id: 'rev1', preset: 'p_rev', type: 'review' },
                        ],
                    },
                    {
                        id: 's2',
                        mode: 'serial',
                        nodes: [
                            { id: 'final1', preset: 'p_final', type: 'worker' },
                        ],
                    },
                ],
            },
            presets: {
                p_work: { id: 'p_work', systemPrompt: 'Work.', userPromptTemplate: '{{last_user}}' },
                p_rev: { id: 'p_rev', systemPrompt: 'Review.', userPromptTemplate: '{{last_user}}' },
                p_final: { id: 'p_final', systemPrompt: 'Finalize.', userPromptTemplate: '{{last_user}}' },
            },
        };

        const out = await runSpecOrchestration(
            context,
            { chat: [{ role: 'user', content: 'Hello' }], type: 'normal' },
            [{ role: 'user', content: 'Hello' }],
            profile,
        );

        expect(out.stageOutputs.at(-1).nodes[0].output).toBe('Spec final guidance');
        // Review round 2 (captured[2]) must receive the schema error for rev_bad.
        const reviewToolMsg = captured[2].find(m => m.role === 'tool' && m.tool_call_id === 'rev_bad');
        expect(reviewToolMsg).toBeDefined();
        expect(JSON.parse(reviewToolMsg.content).error).toContain('expected type \'string\', got \'null\'');
    });

    test('spec review node rerun replays assistant turn via buildAssistantTurnMessage and succeeds on subsequent approve', async () => {
        const captured = [];
        const responses = [
            // Initial worker1 output
            { assistantText: '', toolCalls: [{ id: 'w1_a', name: 'luker_orch_node_output', args: { summary: 'v1', guidance: 'draft' } }] },
            // Review requests rerun of worker1
            {
                assistantText: 'needs revision',
                signature: 'sig-rev-rerun',
                toolCalls: [{ id: 'rev_rerun', name: 'luker_orch_request_rerun', args: { target_node_ids: ['worker1'], review_feedback: 'tighten tone' } }],
            },
            // Worker1 rerun output
            { assistantText: '', toolCalls: [{ id: 'w1_b', name: 'luker_orch_node_output', args: { summary: 'v2', guidance: 'tightened' } }] },
            // Review approves on round 2
            { assistantText: '', toolCalls: [{ id: 'rev_ok', name: 'luker_orch_review_approve', args: { review_feedback: 'approved' } }] },
            // Final stage worker output
            { assistantText: '', toolCalls: [{ id: 'w2', name: 'luker_orch_final_guidance', args: { text: 'Rerun final guidance' } }] },
        ];
        const context = {
            chat: [{ is_user: true, mes: 'Hello' }],
            extensionSettings: {},
            chatCompletionSettings: {},
            presets: { list: () => [] },
            __openNotes: [],
            generateTask: jest.fn(async (opts) => {
                captured.push(structuredClone(opts.taskMessages));
                return responses.shift();
            }),
        };
        const profile = {
            mode: 'spec',
            spec: {
                stages: [
                    {
                        id: 's1',
                        mode: 'serial',
                        nodes: [
                            { id: 'worker1', preset: 'p_work', type: 'worker' },
                            { id: 'rev1', preset: 'p_rev', type: 'review' },
                        ],
                    },
                    {
                        id: 's2',
                        mode: 'serial',
                        nodes: [{ id: 'final1', preset: 'p_final', type: 'worker' }],
                    },
                ],
            },
            presets: {
                p_work: { id: 'p_work', systemPrompt: 'Work.', userPromptTemplate: '{{last_user}}' },
                p_rev: { id: 'p_rev', systemPrompt: 'Review.', userPromptTemplate: '{{last_user}}' },
                p_final: { id: 'p_final', systemPrompt: 'Finalize.', userPromptTemplate: '{{last_user}}' },
            },
        };

        const out = await runSpecOrchestration(
            context,
            { chat: [{ role: 'user', content: 'Hello' }], type: 'normal' },
            [{ role: 'user', content: 'Hello' }],
            profile,
        );

        expect(out.stageOutputs.at(-1).nodes[0].output).toBe('Rerun final guidance');
        const round2ReviewMsgs = captured[3];
        const replayedAssistant = round2ReviewMsgs.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
        expect(replayedAssistant?.signature).toBe('sig-rev-rerun');
        expect(round2ReviewMsgs.find(m => m.role === 'tool' && m.tool_call_id === 'rev_rerun')).toBeDefined();
    });

    test('spec review node rejects multi-call turn containing an invalid rerun alongside a valid rerun instead of accepting the schema-invalid entry', async () => {
        const captured = [];
        const responses = [
            // Worker output
            { assistantText: '', toolCalls: [{ id: 'w1', name: 'luker_orch_node_output', args: { summary: 'v1', guidance: 'draft' } }] },
            // Review round 1: [schema-invalid rerun with unexpected property, valid rerun] — must NOT accept invalid call[0]
            {
                assistantText: '',
                toolCalls: [
                    { id: 'rev_bad', name: 'luker_orch_request_rerun', args: { target_node_ids: ['worker1'], review_feedback: 'bad-extra', bogus: 123 } },
                    { id: 'rev_valid_2nd', name: 'luker_orch_request_rerun', args: { target_node_ids: ['worker1'], review_feedback: 'second' } },
                ],
            },
            // Review round 2: single valid approve
            {
                assistantText: '',
                toolCalls: [{ id: 'rev_ok', name: 'luker_orch_review_approve', args: { review_feedback: 'approved cleanly' } }],
            },
            // Final stage worker output
            { assistantText: '', toolCalls: [{ id: 'w2', name: 'luker_orch_final_guidance', args: { text: 'Clean final guidance' } }] },
        ];
        const context = {
            chat: [{ is_user: true, mes: 'Hello' }],
            extensionSettings: {},
            chatCompletionSettings: {},
            presets: { list: () => [] },
            __openNotes: [],
            generateTask: jest.fn(async (opts) => {
                captured.push(structuredClone(opts.taskMessages));
                return responses.shift();
            }),
        };
        const profile = {
            mode: 'spec',
            spec: {
                stages: [
                    {
                        id: 's1',
                        mode: 'serial',
                        nodes: [
                            { id: 'worker1', preset: 'p_work', type: 'worker' },
                            { id: 'rev1', preset: 'p_rev', type: 'review' },
                        ],
                    },
                    {
                        id: 's2',
                        mode: 'serial',
                        nodes: [{ id: 'final1', preset: 'p_final', type: 'worker' }],
                    },
                ],
            },
            presets: {
                p_work: { id: 'p_work', systemPrompt: 'Work.', userPromptTemplate: '{{last_user}}' },
                p_rev: { id: 'p_rev', systemPrompt: 'Review.', userPromptTemplate: '{{last_user}}' },
                p_final: { id: 'p_final', systemPrompt: 'Finalize.', userPromptTemplate: '{{last_user}}' },
            },
        };

        const out = await runSpecOrchestration(
            context,
            { chat: [{ role: 'user', content: 'Hello' }], type: 'normal' },
            [{ role: 'user', content: 'Hello' }],
            profile,
        );

        expect(out.stageOutputs.at(-1).nodes[0].output).toBe('Clean final guidance');
        expect(context.generateTask).toHaveBeenCalledTimes(4);
        const r2 = captured[2];
        expect(r2.find(m => m.role === 'tool' && m.tool_call_id === 'rev_bad')).toBeDefined();
        expect(r2.find(m => m.role === 'tool' && m.tool_call_id === 'rev_valid_2nd')).toBeDefined();
    });

    test('loop-enabled spec and agenda workers skip trailing side-effecting loop tools after terminal call', async () => {
        const specAppendedNotes = [];
        const specContext = {
            chat: [{ is_user: true, mes: 'Hello' }],
            extensionSettings: {},
            chatCompletionSettings: {},
            presets: { list: () => [] },
            __floorStateForNotes: {
                listAcrossFloors: async () => [],
                appendForFloor: async (_floor, note) => {
                    specAppendedNotes.push(note);
                    return 'n_spec';
                },
                updateStatusById: async () => ({ ok: true }),
            },
            generateTask: jest.fn(async () => ({
                assistantText: '',
                toolCalls: [
                    { id: 'fin_1', name: 'luker_orch_final_guidance', args: { text: 'Spec finalized' } },
                    { id: 'note_after', name: 'note_open', args: { text: 'must not execute after finalize' } },
                ],
            })),
        };
        const specProfile = {
            mode: 'spec',
            spec: {
                stages: [{
                    id: 's1',
                    mode: 'serial',
                    nodes: [{ id: 'final1', preset: 'p_final', type: 'worker', tools: { note: { open: true } } }],
                }],
            },
            presets: {
                p_final: { id: 'p_final', systemPrompt: 'Finalize.', userPromptTemplate: '{{last_user}}' },
            },
        };

        const specOut = await runSpecOrchestration(
            specContext,
            { chat: [{ role: 'user', content: 'Hello' }], type: 'normal' },
            [{ role: 'user', content: 'Hello' }],
            specProfile,
        );
        expect(specOut.stageOutputs.at(-1).nodes[0].output).toBe('Spec finalized');
        expect(specAppendedNotes).toEqual([]);

        const agendaAppendedNotes = [];
        const agendaResponses = [
            { assistantText: '', toolCalls: [{ id: 'p1', name: 'luker_orch_planner_step', args: { finalize: 'done' } }] },
            {
                assistantText: '',
                toolCalls: [
                    { id: 'a_fin', name: 'luker_orch_submit_result', args: { text: 'Agenda finalized' } },
                    { id: 'a_note_after', name: 'note_open', args: { text: 'must not execute after submit_result' } },
                ],
            },
        ];
        const agendaContext = {
            chat: [{ is_user: true, mes: 'Hello' }],
            extensionSettings: {},
            chatCompletionSettings: {},
            presets: { list: () => [] },
            __floorStateForNotes: {
                listAcrossFloors: async () => [],
                appendForFloor: async (_floor, note) => {
                    agendaAppendedNotes.push(note);
                    return 'n_agenda';
                },
                updateStatusById: async () => ({ ok: true }),
            },
            generateTask: jest.fn(async () => agendaResponses.shift()),
        };
        const agendaProfile = {
            mode: 'agenda',
            planner: { systemPrompt: 'Plan.', userPromptTemplate: '{{last_user}}' },
            agents: {
                writer: { systemPrompt: 'Write.', userPromptTemplate: '{{task_brief}}', tools: { note: { open: true } } },
            },
            finalAgentId: 'writer',
            limits: { plannerMaxRounds: 2, maxConcurrentAgents: 1, maxTotalRuns: 4 },
        };

        const agendaOut = await runAgendaOrchestration(
            agendaContext,
            { chat: [{ role: 'user', content: 'Hello' }], type: 'normal' },
            [{ role: 'user', content: 'Hello' }],
            agendaProfile,
        );
        expect(agendaOut.stageOutputs.at(-1).nodes[0].output).toBe('Agenda finalized');
        expect(agendaAppendedNotes).toEqual([]);
    });
});
