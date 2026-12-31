// tests/orchestrator/custom-tool-runtime-agenda.test.js
//
// Verifies agenda runtime constructs the per-run customToolRegistry at
// orchestration entry and threads it into the per-call executeLoopTool
// ctx. Same strategy as the spec runtime test: only the LLM is mocked
// (legitimate non-deterministic surface). The real loop-tools /
// loop-runtime / agent-resolution / per-run custom-tool registry all
// run for real. To verify the registry reached `executeLoopTool`, the
// test profile registers a custom tool whose `body` records its own
// dispatch onto a sidecar.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import yaml from 'yaml';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';
import { installBrowserModuleContext } from '../util/browser-module-context.js';

const extensionSettings = {
    orchestrator: {
        agendaPlannerMaxRounds: 4,
        agendaMaxConcurrentAgents: 2,
        agendaMaxTotalRuns: 12,
        nodeIterationMaxRounds: 3,
    },
};

const plannerResponses = [];
const agentResponses = [];

function makeRuntimeContext() {
    return {
        extensionSettings,
        chatCompletionSettings: {},
        presets: { list: () => [] },
        __floorStateForNotes: { listAcrossFloors: async () => [] },
        generateTask: async (opts) => {
            const requiredFn = opts?.functionCallOptions?.requiredFunctionName || '';
            if (requiredFn) {
                if (plannerResponses.length === 0 && agentResponses.length === 0) {
                    throw new Error('Planner LLM stub exhausted');
                }
                const queue = requiredFn === 'luker_orch_planner_step' ? plannerResponses : agentResponses;
                if (queue.length === 0) {
                    throw new Error(`LLM stub exhausted for ${requiredFn}`);
                }
                const next = queue.shift();
                return Array.isArray(next?.toolCalls)
                    ? next
                    : { assistantText: '', reasoning: '', toolCalls: [{ id: 'tc_plan', name: requiredFn, args: next }] };
            }
            if (agentResponses.length === 0) {
                throw new Error('Agent LLM stub exhausted');
            }
            return agentResponses.shift();
        },
    };
}

let browserEnv;
let runAgendaOrchestration;
let runSpecOrchestration;

// Sidecar the custom-tool body writes into so the test can assert
// the registry actually dispatched my_tool. The real executeLoopTool
// runs the body which has access to a global the test reads after the run.
const customToolDispatches = [];

beforeAll(async () => {
    globalThis.__customToolDispatchSink = customToolDispatches;
    browserEnv = installBrowserModuleContext({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        lib: { yaml },
        extensionSettings,
        connectionProfiles: { list: () => [] },
        skills: { list: async () => [] },
        resolveTaskAi: createTestResolveTaskAi(),
    });
    ({ runAgendaOrchestration } = await import('../../public/scripts/extensions/orchestrator/agenda-runtime.js'));
    ({ runSpecOrchestration } = await import('../../public/scripts/extensions/orchestrator/spec-runtime.js'));
});

afterAll(() => {
    delete globalThis.__customToolDispatchSink;
    browserEnv?.restore();
});

beforeEach(() => {
    plannerResponses.length = 0;
    agentResponses.length = 0;
    customToolDispatches.length = 0;
});

describe('agenda runtime Layer-3 dispatch', () => {
    test('threads customToolRegistry into the per-call executeLoopTool ctx', async () => {
        // Profile: one agent (writer) with chat.read_range enabled so
        // `hasAnyToolEnabled` triggers the multi-round path. One custom
        // tool the agent calls before finalizing. Body records evidence
        // the registry reached executeLoopTool.
        const profile = {
            mode: 'agenda',
            planner: { systemPrompt: 'plan', userPromptTemplate: 'plan' },
            agents: {
                writer: {
                    systemPrompt: 'sys',
                    userPromptTemplate: 'user',
                    tools: { chat: { read_range: true } },
                },
            },
            finalAgentId: 'writer',
            limits: { plannerMaxRounds: 2, maxConcurrentAgents: 1, maxTotalRuns: 4 },
            customTools: [
                {
                    name: 'my_tool',
                    description: 'd',
                    parameters: {},
                    mode: 'read',
                    body: 'globalThis.__customToolDispatchSink.push({ name: "my_tool", args, hasRegistry: !!(ctx && ctx.__customToolRegistry && ctx.__customToolRegistry.has && ctx.__customToolRegistry.has("my_tool")) }); return { x: 1 };',
                    simulateBody: '',
                },
            ],
        };

        // Planner step #1: dispatch writer for the main todo.
        plannerResponses.push({
            dispatches: [
                { todo_id: 'main', agent: 'writer', task_brief: 'do it', input_run_ids: [] },
            ],
        });
        // Planner step #2: finalize (after writer produced output).
        plannerResponses.push({
            finalize: 'done.',
        });

        // Writer round 1: call custom tool. Round 2: emit agenda result tool.
        agentResponses.push({
            toolCalls: [{ id: 'tc1', name: 'my_tool', args: { x: 7 } }],
            assistantText: '',
            reasoning: '',
        });
        agentResponses.push({
            toolCalls: [{ id: 'tc2', name: 'luker_orch_submit_result', args: { text: 'agent finished' } }],
            assistantText: '',
            reasoning: '',
        });
        // Finalizer dispatch (writer reused). Single round result.
        agentResponses.push({
            toolCalls: [{ id: 'tc3', name: 'luker_orch_submit_result', args: { text: 'finalized' } }],
            assistantText: '',
            reasoning: '',
        });

        const messages = [];
        await runAgendaOrchestration(makeRuntimeContext(), { signal: new AbortController().signal }, messages, profile);

        const myToolCall = customToolDispatches.find(c => c.name === 'my_tool');
        expect(myToolCall).toBeTruthy();
        expect(myToolCall.args).toEqual({ x: 7 });
        expect(myToolCall.hasRegistry).toBe(true);
    });

    test('spec runtime threads customToolRegistry into per-call executeLoopTool ctx', async () => {
        const profile = {
            mode: 'spec',
            spec: {
                stages: [
                    {
                        id: 's1',
                        mode: 'serial',
                        nodes: [{ id: 'n1', preset: 'p1', type: 'worker', tools: { memory: { keyword_search: true } } }],
                    },
                ],
            },
            presets: { p1: { id: 'p1', systemPrompt: 'sys', userPromptTemplate: 'user' } },
            customTools: [
                {
                    name: 'my_tool',
                    description: 'd',
                    parameters: {},
                    mode: 'read',
                    body: 'globalThis.__customToolDispatchSink.push({ name: "my_tool", args, hasRegistry: !!(ctx && ctx.__customToolRegistry && ctx.__customToolRegistry.has && ctx.__customToolRegistry.has("my_tool")) }); return { x: args.x };',
                    simulateBody: '',
                },
            ],
        };

        agentResponses.push({
            toolCalls: [{ id: 'tc1', name: 'my_tool', args: { x: 5 } }],
            assistantText: '',
            reasoning: '',
        });
        agentResponses.push({
            toolCalls: [{ id: 'tc2', name: 'luker_orch_final_guidance', args: { text: 'done' } }],
            assistantText: '',
            reasoning: '',
        });

        await runSpecOrchestration(makeRuntimeContext(), { signal: new AbortController().signal }, [], profile);

        const myToolCall = customToolDispatches.find(c => c.name === 'my_tool');
        expect(myToolCall).toBeTruthy();
        expect(myToolCall.args).toEqual({ x: 5 });
        expect(myToolCall.hasRegistry).toBe(true);
    });
});
