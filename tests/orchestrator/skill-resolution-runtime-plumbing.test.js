// tests/orchestrator/skill-resolution-runtime-plumbing.test.js
//
// Verifies that `deps.activeOrchPresetName` threads from the three non-director
// runtime entry points (`runLoopOrchestration`, `runAgendaOrchestration`,
// `runSpecOrchestration`) into the real `skill-resolution.js` pipeline so
// `orch-preset`-scoped skills for `{ mode, name }` surface in the agent prompt
// messages while skills bound to other presets or modes stay excluded.

import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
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

const SKILL_FIXTURES = [
    { name: 'nightowl-loop-skill', description: 'Loop nightowl skill', scope: { kind: 'orch-preset', mode: 'loop', name: 'nightowl' } },
    { name: 'daybird-loop-skill', description: 'Loop daybird skill', scope: { kind: 'orch-preset', mode: 'loop', name: 'daybird' } },
    { name: 'nightowl-agenda-skill', description: 'Agenda nightowl skill', scope: { kind: 'orch-preset', mode: 'agenda', name: 'nightowl' } },
    { name: 'daybird-agenda-skill', description: 'Agenda daybird skill', scope: { kind: 'orch-preset', mode: 'agenda', name: 'daybird' } },
    { name: 'nightowl-spec-skill', description: 'Spec nightowl skill', scope: { kind: 'orch-preset', mode: 'spec', name: 'nightowl' } },
    { name: 'daybird-spec-skill', description: 'Spec daybird skill', scope: { kind: 'orch-preset', mode: 'spec', name: 'daybird' } },
];

const skillsListMock = jest.fn(async () => SKILL_FIXTURES);

const plannerResponses = [];
const agentResponses = [];
const specLlmResponses = [];
const capturedAgentTaskMessages = [];

function makeRuntimeContext() {
    return {
        extensionSettings,
        chatCompletionSettings: {},
        presets: { list: () => [] },
        __floorStateForNotes: { listAcrossFloors: async () => [] },
        generateTask: async (opts) => {
            const requiredFn = opts?.functionCallOptions?.requiredFunctionName || '';
            if (requiredFn === 'luker_orch_planner_step') {
                if (plannerResponses.length === 0) throw new Error('planner stub exhausted');
                const next = plannerResponses.shift();
                return Array.isArray(next?.toolCalls)
                    ? next
                    : { assistantText: '', reasoning: '', toolCalls: [{ id: 'tc_plan', name: requiredFn, args: next }] };
            }
            capturedAgentTaskMessages.push(structuredClone(opts?.taskMessages || []));
            if (requiredFn) {
                if (agentResponses.length === 0) throw new Error('agent stub exhausted');
                const next = agentResponses.shift();
                return Array.isArray(next?.toolCalls)
                    ? next
                    : { assistantText: '', reasoning: '', toolCalls: [{ id: 'tc_agent', name: requiredFn, args: next }] };
            }
            if (specLlmResponses.length > 0) return specLlmResponses.shift();
            if (agentResponses.length > 0) return agentResponses.shift();
            throw new Error('generateTask stub exhausted');
        },
    };
}

let browserEnv;
let invalidateSkillInventory;
let runAgendaOrchestration;
let runLoopOrchestration;
let runSpecOrchestration;

beforeAll(async () => {
    browserEnv = installBrowserModuleContext({
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        lib: { yaml },
        extensionSettings,
        connectionProfiles: { list: () => [] },
        skills: { list: skillsListMock },
        resolveTaskAi: createTestResolveTaskAi(),
    });
    ({ invalidateSkillInventory } = await import('../../public/scripts/extensions/orchestrator/skill-resolution.js'));
    ({ runAgendaOrchestration } = await import('../../public/scripts/extensions/orchestrator/agenda-runtime.js'));
    ({ runLoopOrchestration } = await import('../../public/scripts/extensions/orchestrator/loop-runtime.js'));
    ({ runSpecOrchestration } = await import('../../public/scripts/extensions/orchestrator/spec-runtime.js'));
});

afterAll(() => {
    browserEnv?.restore();
});

beforeEach(() => {
    plannerResponses.length = 0;
    agentResponses.length = 0;
    specLlmResponses.length = 0;
    capturedAgentTaskMessages.length = 0;
    skillsListMock.mockClear();
    invalidateSkillInventory();
});

describe('runtime plumbing — deps.activeOrchPresetName threads to buildSkillRuntimeContext', () => {
    test('runLoopOrchestration resolves orch-preset skills for {mode:"loop", name} from deps', async () => {
        let loopMessages = [];
        const sendLlm = jest.fn(async ({ messages }) => {
            loopMessages = structuredClone(messages || []);
            return {
                toolCalls: [{ id: 'tc1', name: 'finalize', args: { capsule_text: 'ok' } }],
                assistantText: '',
            };
        });
        const profile = {
            mode: 'loop',
            apiPresetName: '',
            promptPresetName: '',
            system_prompt: 'You are a research agent.',
            tools: { finalize: true },
            max_rounds: 1,
            capsule_inject: { position: 'atDepth', depth: 0, role: 'system', customInstruction: '' },
        };

        await runLoopOrchestration(makeRuntimeContext(), { signal: new AbortController().signal, coreChat: [] }, profile, {
            sendLlm,
            activeOrchPresetName: 'nightowl',
        });

        const joined = loopMessages.map(m => m.content).join('\n');
        expect(joined).toContain('nightowl-loop-skill');
        expect(joined).not.toContain('daybird-loop-skill');
        expect(joined).not.toContain('nightowl-agenda-skill');
        expect(joined).not.toContain('nightowl-spec-skill');
    });

    test('runAgendaOrchestration resolves orch-preset skills for {mode:"agenda", name} from deps across agent dispatches', async () => {
        const profile = {
            mode: 'agenda',
            planner: { systemPrompt: 'plan', userPromptTemplate: 'plan' },
            agents: {
                writer: {
                    systemPrompt: 'sys',
                    userPromptTemplate: 'user',
                },
            },
            finalAgentId: 'writer',
            limits: { plannerMaxRounds: 2, maxConcurrentAgents: 1, maxTotalRuns: 4 },
        };

        plannerResponses.push({
            dispatches: [{ todo_id: 'main', agent: 'writer', task_brief: 'do it', input_run_ids: [] }],
        });
        plannerResponses.push({ finalize: 'done.' });
        agentResponses.push({ text: 'writer output' });
        agentResponses.push({ text: 'final composed output' });

        await runAgendaOrchestration(makeRuntimeContext(), { signal: new AbortController().signal }, [], profile, {
            activeOrchPresetName: 'nightowl',
        });

        expect(capturedAgentTaskMessages.length).toBe(2);
        for (const taskMessages of capturedAgentTaskMessages) {
            const joined = taskMessages.map(m => m.content).join('\n');
            expect(joined).toContain('nightowl-agenda-skill');
            expect(joined).not.toContain('daybird-agenda-skill');
            expect(joined).not.toContain('nightowl-loop-skill');
            expect(joined).not.toContain('nightowl-spec-skill');
        }
    });

    test('runSpecOrchestration resolves orch-preset skills for {mode:"spec", name} from deps', async () => {
        const profile = {
            mode: 'spec',
            spec: {
                stages: [
                    {
                        id: 's1',
                        mode: 'serial',
                        nodes: [{ id: 'n1', preset: 'p1', type: 'worker' }],
                    },
                ],
            },
            presets: { p1: { id: 'p1', systemPrompt: 'sys', userPromptTemplate: 'user' } },
        };

        specLlmResponses.push({
            toolCalls: [{ id: 'tc1', name: 'luker_orch_final_guidance', args: { text: 'done' } }],
            assistantText: '',
            reasoning: '',
        });

        await runSpecOrchestration(makeRuntimeContext(), { signal: new AbortController().signal }, [], profile, {
            activeOrchPresetName: 'nightowl',
        });

        expect(capturedAgentTaskMessages).toHaveLength(1);
        const joined = capturedAgentTaskMessages[0].map(m => m.content).join('\n');
        expect(joined).toContain('nightowl-spec-skill');
        expect(joined).not.toContain('daybird-spec-skill');
        expect(joined).not.toContain('nightowl-loop-skill');
        expect(joined).not.toContain('nightowl-agenda-skill');
    });
});
