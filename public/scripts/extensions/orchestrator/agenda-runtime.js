/**
 * Agenda execution-mode runtime for the orchestrator.
 *
 * The "agenda" mode runs a planner that owns a TODO board and dispatches
 * one or more text agents per round. The planner can `add` / `set_status`
 * / `drop` todos via tool-call ops, and either `dispatches` agents on
 * each round or signals `finalize` to stop. After the planner loop ends,
 * a single configurable `finalAgentId` produces the orchestration
 * guidance text that becomes the capsule body.
 *
 * Module layout, top-down:
 *
 *   - State helpers:
 *     `AGENDA_TODO_STATUSES`, `normalizeAgendaTodoStatus`,
 *     `createAgendaRunId`, `createAgendaTodo`, `upsertAgendaTodo`,
 *     `selectAgendaRuns`, `applyAgendaPlannerOps`,
 *     `normalizeAgendaDispatches`.
 *   - Prompt-building helpers (all return markdown strings the
 *     planner / agents see in their user prompt):
 *     `buildAgendaRecentChatText`, `buildAgendaLastUserText`,
 *     `buildAgendaSelectedRunOutputsText`, `buildAgendaDistillerOutputText`,
 *     `buildAgendaSharedContextText`, `buildAgendaTodosText`,
 *     `buildAgendaRunsText`.
 *   - Trace bridge: `syncAgendaTrace` mirrors the agenda state into the
 *     runtime trace payload so the trace popup can render planner rounds,
 *     todos, and per-run outputs.
 *   - Tool-call drivers:
 *     `runAgendaPlannerStep` issues the planner tool call,
 *     `runAgendaTextAgent` issues an agent (or finalize) tool call.
 *   - Entry point: `runAgendaOrchestration` drives the planner loop up to
 *     `plannerMaxRounds`, dispatches agents in parallel honoring
 *     `maxConcurrentAgents` / `maxTotalRuns`, then runs the final agent
 *     and returns the same `{ stageOutputs, previousNodeOutputs,
 *     runtimeTrace, reviewRerunCount, agendaState }` envelope as
 *     spec mode.
 *
 * Limits read at runtime:
 *   - `plannerMaxRounds` — per-profile planner round limit (defaulting to
 *     `DEFAULT_AGENDA_PLANNER_MAX_ROUNDS`).
 *   - `maxConcurrentAgents` — caps `dispatches.length` per round.
 *   - `maxTotalRuns` — caps total agent runs across all rounds.
 */

const extension_settings = Luker.getContext().extensionSettings;
import { isAbortSignalLike, throwIfAborted } from './abort-utils.js';
import { extractLastUserMessage, getRecentMessages } from './anchors.js';
import { readPluginFloors } from '../../lib/plugin-floors.js';
import { createFirstChunkBarrier } from './dispatch-barrier.js';
import {
    AGENDA_PLANNER_TOOL,
    AGENDA_RESULT_TOOL,
    ORCH_EXECUTION_MODE_AGENDA,
    ORCH_NODE_TYPE_WORKER,
} from './defaults.js';
import {
    resolveOrchestrationAgentApiPresetName,
    resolveOrchestrationAgentPromptPresetName,
    resolveOrchestrationRuntimeWorldInfo,
} from './agent-resolution.js';
import {
    buildAgendaAvailableAgentsText,
    DEFAULT_AGENDA_MAX_CONCURRENT_AGENTS,
    DEFAULT_AGENDA_MAX_TOTAL_RUNS,
    DEFAULT_AGENDA_PLANNER_MAX_ROUNDS,
} from './agenda-profile.js';
import {
    createAgendaPlannerDraft,
    normalizeIdToken,
    resolveStoredIdReference,
} from './editable-spec.js';
import { toReadableYamlText } from './output-formatting.js';
import { buildAutoInjectedNodePromptPrelude } from './review-feedback.js';
import {
    appendRound, appendToSection, ensureSection,
    finishRun, setRoundStatus, setSectionStatus, startRun, addTokenUsage,
} from './run-state/store.js';
import { i18n, i18nFormat } from './i18n.js';
import { requireStoredPrompt } from '../../lib/prompt-values.js';
import { getChatKey } from './snapshot-cache.js';
import { normalizeNodeType } from './spec-schema.js';
import { getPreviousOrchestrationCapsuleText } from './snapshot-cache.js';
import {
    getNodeIterationMaxRounds,
    getReviewRerunMaxRounds,
} from './spec-schema.js';
import {
    normalizeTemplateForRuntime,
    renderTemplate,
} from './template-vars.js';
import {
    executeToolTurn,
    makeRuntimeToolCallId,
    normalizeToolCallRetryMax,
    requestToolTurn,
} from './tool-calling.js';
import { isToolResult } from '../../lib/tool-result.js';
import { buildRuntimeWorldInfoFromPayload } from './world-info.js';
import {
    hasAnyToolEnabled,
    resolveAgentToolFlags,
} from './persistence.js';
import {
    executeLoopTool,
    getEnabledToolSchemas,
    resolveToolSource,
} from './loop-tools.js';
import { attachToolContext, attachNotesFloorState, isStructuredToolError, ToolError } from './loop-runtime.js';
import { loadOpenNotesBlock } from './open-notes-injection.js';
import { buildPerRunCustomToolRegistry } from './per-run-custom-tools.js';

// Skill-resolution helpers are loaded lazily (script.js → lib.js dep makes
// eager import unfriendly to Node tests). Same pattern as director / loop /
// spec runtimes.
let _skillResolutionPromise = null;
async function loadSkillResolution() {
    if (!_skillResolutionPromise) {
        _skillResolutionPromise = import('./skill-resolution.js');
    }
    return _skillResolutionPromise;
}

const MODULE_NAME = 'orchestrator';

// Inline trace helpers. Replaces the deleted runtime-trace.js module so
// the existing trace data structure (consumed by the simulation-payload
// adapter and the legacy runtime-trace popup) is still produced by the
// runner. Run-panel state lives in run-state/store.js and is written in
// parallel via startRun / appendRound / appendToSection.

function buildRuntimeSlotKey(stageIndex, nodeIndex, nodeId = '') {
    return [Number(stageIndex), Number(nodeIndex), String(nodeId || '').trim()].join(':');
}

function cloneTraceValue(value) {
    if (typeof value === 'string') return String(value);
    if (value && typeof value === 'object') return structuredClone(value);
    return value;
}

function serializeTraceValue(value) {
    if (typeof value === 'string') return String(value || '');
    if (value && typeof value === 'object') return toReadableYamlText(value, '{}');
    if (value == null) return '';
    return String(value);
}

function truncateTracePreview(value, maxChars = 240) {
    const text = String(value || '').trim();
    if (!text) return '';
    return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}…` : text;
}

function sanitizeTraceConversation(conversation) {
    if (!conversation || typeof conversation !== 'object') return null;
    const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
    return { messages: messages.map(m => structuredClone(m)) };
}

function createRuntimeTrace(context, payload, extra = {}) {
    const now = new Date().toISOString();
    const trace = {
        runId: `orch_runtime_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
        chatKey: String(extra?.chatKey || getChatKey(context) || ''),
        status: 'running',
        startedAt: now,
        updatedAt: now,
        finishedAt: '',
        generationType: String(payload?.type || extra?.generationType || '').trim().toLowerCase(),
        targetLayer: 0,
        note: String(extra?.note || ''),
        capsuleText: '',
        error: '',
        mode: String(extra?.mode || ''),
        stages: [],
        attempts: [],
        events: [],
        nextEventSeq: 1,
        nextAttemptId: 1,
        reviewRerunCount: 0,
    };
    recordRuntimeEvent(trace, 'run_started', {
        status: trace.status,
        generationType: trace.generationType,
        targetLayer: trace.targetLayer,
        note: trace.note,
    });
    return trace;
}

function recordRuntimeEvent(trace, type, details = {}) {
    if (!trace || typeof trace !== 'object') return null;
    const event = {
        seq: Number(trace.nextEventSeq || 1),
        at: new Date().toISOString(),
        type: String(type || 'event'),
        ...(details && typeof details === 'object' ? structuredClone(details) : {}),
    };
    trace.nextEventSeq = event.seq + 1;
    trace.updatedAt = event.at;
    trace.events.push(event);
    return event;
}

function finalizeRuntimeTrace(trace, status, details = {}) {
    if (!trace || typeof trace !== 'object') return;
    const normalizedStatus = String(status || trace.status || 'completed');
    trace.status = normalizedStatus;
    trace.updatedAt = new Date().toISOString();
    trace.finishedAt = normalizedStatus === 'running' ? '' : trace.updatedAt;
    if (Object.prototype.hasOwnProperty.call(details || {}, 'capsuleText')) trace.capsuleText = String(details?.capsuleText || '');
    if (Object.prototype.hasOwnProperty.call(details || {}, 'note')) trace.note = String(details?.note || '');
    if (Object.prototype.hasOwnProperty.call(details || {}, 'error')) trace.error = String(details?.error || '');
    if (Object.prototype.hasOwnProperty.call(details || {}, 'reviewRerunCount')) {
        trace.reviewRerunCount = Math.max(0, Math.floor(Number(details?.reviewRerunCount) || 0));
    }
    recordRuntimeEvent(trace, 'run_finished', {
        status: normalizedStatus,
        note: trace.note,
        error: trace.error,
        reviewRerunCount: Number(trace.reviewRerunCount || 0),
    });
}

function beginRuntimeNodeAttempt(trace, meta = {}) {
    if (!trace || typeof trace !== 'object') return null;
    const attempt = {
        attemptId: `attempt_${Number(trace.nextAttemptId || 1)}`,
        sequence: Number(trace.nextEventSeq || 1),
        stageIndex: Number(meta?.stageIndex || 0),
        stageId: String(meta?.stageId || ''),
        nodeIndex: Number(meta?.nodeIndex || 0),
        nodeId: String(meta?.nodeId || ''),
        preset: String(meta?.preset || ''),
        nodeType: normalizeNodeType(meta?.nodeType),
        slotKey: String(meta?.slotKey || buildRuntimeSlotKey(meta?.stageIndex, meta?.nodeIndex, meta?.nodeId)),
        runKind: String(meta?.runKind || 'worker'),
        round: Math.max(1, Math.floor(Number(meta?.round) || 1)),
        startedAt: new Date().toISOString(),
        endedAt: '',
        status: 'running',
        rerunReason: String(meta?.rerunReason || ''),
        output: null,
        outputText: '',
        previewText: '',
        action: '',
        targetNodeIds: [],
        reason: '',
        replayResult: null,
        error: '',
        conversation: null,
    };
    trace.nextAttemptId = Number(trace.nextAttemptId || 1) + 1;
    trace.attempts.push(attempt);
    recordRuntimeEvent(trace, 'node_started', {
        attemptId: attempt.attemptId,
        stageIndex: attempt.stageIndex,
        stageId: attempt.stageId,
        nodeIndex: attempt.nodeIndex,
        nodeId: attempt.nodeId,
        preset: attempt.preset,
        nodeType: attempt.nodeType,
        runKind: attempt.runKind,
        round: attempt.round,
        rerunReason: attempt.rerunReason,
    });
    return attempt;
}

function finishRuntimeNodeAttempt(trace, attempt, details = {}) {
    if (!trace || typeof trace !== 'object' || !attempt || typeof attempt !== 'object') return;
    attempt.endedAt = new Date().toISOString();
    attempt.status = String(details?.status || attempt.status || 'completed');
    attempt.action = String(details?.action || attempt.action || '');
    attempt.reason = String(details?.reason || attempt.reason || '');
    attempt.rerunReason = String(
        Object.prototype.hasOwnProperty.call(details || {}, 'rerunReason')
            ? details?.rerunReason
            : attempt.rerunReason,
    ) || '';
    attempt.targetNodeIds = Array.isArray(details?.targetNodeIds)
        ? details.targetNodeIds.map(item => String(item || '').trim()).filter(Boolean)
        : (Array.isArray(attempt.targetNodeIds) ? attempt.targetNodeIds : []);
    attempt.replayResult = Object.prototype.hasOwnProperty.call(details || {}, 'replayResult')
        ? cloneTraceValue(details?.replayResult)
        : attempt.replayResult;
    attempt.error = String(details?.error || '');
    if (Object.prototype.hasOwnProperty.call(details || {}, 'output')) {
        attempt.output = cloneTraceValue(details?.output);
        attempt.outputText = serializeTraceValue(details?.output);
        attempt.previewText = truncateTracePreview(attempt.outputText);
    }
    if (Object.prototype.hasOwnProperty.call(details || {}, 'conversation')) {
        attempt.conversation = sanitizeTraceConversation(details?.conversation);
    }
    recordRuntimeEvent(trace, 'node_finished', {
        attemptId: attempt.attemptId,
        stageIndex: attempt.stageIndex,
        stageId: attempt.stageId,
        nodeIndex: attempt.nodeIndex,
        nodeId: attempt.nodeId,
        preset: attempt.preset,
        nodeType: attempt.nodeType,
        runKind: attempt.runKind,
        round: attempt.round,
        status: attempt.status,
        action: attempt.action,
        reason: attempt.reason,
        rerunReason: attempt.rerunReason,
        targetNodeIds: Array.isArray(attempt.targetNodeIds) ? attempt.targetNodeIds.slice() : [],
        previewText: attempt.previewText,
        error: attempt.error,
        replayResult: cloneTraceValue(attempt.replayResult),
    });
}

const AGENDA_TODO_STATUSES = Object.freeze(['todo', 'doing', 'done', 'blocked', 'dropped']);

function normalizeAgendaTodoStatus(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return AGENDA_TODO_STATUSES.includes(normalized) ? normalized : 'todo';
}

function createAgendaRunId() {
    return `agenda_run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function createAgendaTodo({ id = '', goal = '', status = 'todo' } = {}) {
    const todoId = normalizeIdToken(id, '');
    const goalText = String(goal || '').trim();
    if (!todoId || !goalText) {
        return null;
    }
    return {
        id: todoId,
        goal: goalText,
        status: normalizeAgendaTodoStatus(status),
    };
}

function buildAgendaRecentChatText(messages, settings = extension_settings[MODULE_NAME]) {
    const source = Array.isArray(messages) ? messages : [];
    // All three roles: getRecentMessages slices keep interleaved system
    // floors, and their text used to surface in recent_chat verbatim.
    const cookedByIndex = new Map(
        readPluginFloors({ chat: source }, { roles: ['user', 'assistant', 'system'] })
            .map(record => [record.sourceIndex, record.mesCooked]),
    );
    const indexOf = new Map();
    for (let i = 0; i < source.length; i += 1) {
        indexOf.set(source[i], i);
    }
    return getRecentMessages(source, settings?.maxRecentMessages)
        .map(message => {
            const idx = indexOf.get(message);
            const rewrittenMes = (typeof idx === 'number' && cookedByIndex.has(idx))
                ? cookedByIndex.get(idx)
                : String(message?.mes ?? '');
            const speaker = message?.is_user ? 'User' : (message?.name || 'Assistant');
            return `${speaker}: ${rewrittenMes}`;
        })
        .join('\n');
}

function buildAgendaLastUserText(messages) {
    const source = Array.isArray(messages) ? messages : [];
    const { index, message } = extractLastUserMessage(source);
    if (index < 0 || !message) return '';
    const record = readPluginFloors({ chat: source }, { roles: ['user', 'assistant', 'system'] })
        .find(item => item.sourceIndex === index);
    return record?.mesCooked ?? String(message?.mes ?? '');
}

function selectAgendaRuns(runs = [], selectedRunIds = null) {
    const selected = selectedRunIds instanceof Set ? selectedRunIds : null;
    return (Array.isArray(runs) ? runs : []).filter((run) => {
        if (!selected) {
            return true;
        }
        return selected.has(String(run?.runId || ''));
    });
}

function buildAgendaSelectedRunOutputsText(runs = [], selectedRunIds = null) {
    const source = selectAgendaRuns(runs, selectedRunIds);
    if (source.length === 0) {
        return '(none)';
    }
    return source.map((run) => [
        `[${String(run?.runId || '')}] ${String(run?.agent || '')} / ${String(run?.todoId || '')}`,
        String(run?.outputText || ''),
    ].join('\n')).join('\n\n');
}

function buildAgendaDistillerOutputText(runs = [], selectedRunIds = null) {
    const selectedSource = selectAgendaRuns(runs, selectedRunIds);
    const selectedDistiller = selectedSource.filter(run => String(run?.agent || '') === 'distiller' && String(run?.outputText || '').trim());
    if (selectedDistiller.length > 0) {
        return String(selectedDistiller[selectedDistiller.length - 1]?.outputText || '');
    }
    const allDistiller = (Array.isArray(runs) ? runs : []).filter(run => String(run?.agent || '') === 'distiller' && String(run?.outputText || '').trim());
    return allDistiller.length > 0 ? String(allDistiller[allDistiller.length - 1]?.outputText || '') : '(none)';
}

function upsertAgendaTodo(state, nextTodo) {
    if (!state || !Array.isArray(state.todos) || !nextTodo) {
        return;
    }
    const index = state.todos.findIndex(todo => String(todo?.id || '') === String(nextTodo.id || ''));
    if (index >= 0) {
        state.todos[index] = {
            ...state.todos[index],
            ...nextTodo,
            status: normalizeAgendaTodoStatus(nextTodo.status || state.todos[index]?.status),
        };
        return;
    }
    state.todos.push({
        id: String(nextTodo.id || ''),
        goal: String(nextTodo.goal || ''),
        status: normalizeAgendaTodoStatus(nextTodo.status),
    });
}

/**
 * Resolve effective Agenda runtime limits from `profile.limits` with canonical
 * defaults when omitted or invalid.
 *
 * @param {object|null} profile
 * @returns {{ plannerMaxRounds: number, maxConcurrentAgents: number, maxTotalRuns: number }}
 */
export function resolveAgendaLimits(profile = null) {
    const limits = profile?.limits && typeof profile.limits === 'object' ? profile.limits : {};
    const pickPositiveInt = (candidate, fallback) => {
        const n = Math.floor(Number(candidate));
        return Number.isFinite(n) && n >= 1 ? n : fallback;
    };
    return {
        plannerMaxRounds: pickPositiveInt(limits.plannerMaxRounds, DEFAULT_AGENDA_PLANNER_MAX_ROUNDS),
        maxConcurrentAgents: pickPositiveInt(limits.maxConcurrentAgents, DEFAULT_AGENDA_MAX_CONCURRENT_AGENTS),
        maxTotalRuns: pickPositiveInt(limits.maxTotalRuns, DEFAULT_AGENDA_MAX_TOTAL_RUNS),
    };
}

export function buildAgendaSharedContextText(context, payload, messages, profile = null) {
    const settings = extension_settings[MODULE_NAME];
    const recent = buildAgendaRecentChatText(messages, settings);
    const lastUserText = buildAgendaLastUserText(messages);
    const limits = resolveAgendaLimits(profile, settings);
    return [
        '## shared_context',
        '### recent_chat',
        '```text',
        recent || '(empty)',
        '```',
        '### current_user_message',
        '```text',
        lastUserText,
        '```',
        '### runtime_limits',
        '```yaml',
        toReadableYamlText({
            planner_max_rounds: limits.plannerMaxRounds,
            max_concurrent_agents: limits.maxConcurrentAgents,
            max_total_runs: limits.maxTotalRuns,
            node_iteration_max_rounds: getNodeIterationMaxRounds(settings),
            review_rerun_max_rounds: getReviewRerunMaxRounds(settings),
        }, '{}'),
        '```',
    ].join('\n');
}

function buildAgendaTodosText(todos = []) {
    return [
        '## todo_board',
        '```yaml',
        toReadableYamlText(
            (Array.isArray(todos) ? todos : []).map(todo => ({
                id: String(todo?.id || ''),
                goal: String(todo?.goal || ''),
                status: normalizeAgendaTodoStatus(todo?.status),
            })),
            '[]',
        ),
        '```',
    ].join('\n');
}

function buildAgendaRunsText(runs = [], selectedRunIds = null) {
    const source = selectAgendaRuns(runs, selectedRunIds);
    if (source.length === 0) {
        return [
            '## prior_runs',
            '```text',
            '(none)',
            '```',
        ].join('\n');
    }
    return [
        '## prior_runs',
        ...source.map((run) => [
            `### ${String(run?.runId || '')}`,
            '```yaml',
            toReadableYamlText({
                todo_id: String(run?.todoId || ''),
                agent: String(run?.agent || ''),
                task_brief: String(run?.taskBrief || ''),
                input_run_ids: Array.isArray(run?.inputRunIds) ? run.inputRunIds.map(item => String(item || '')) : [],
            }, '{}'),
            '```',
            '```text',
            String(run?.outputText || ''),
            '```',
        ].join('\n')),
    ].join('\n\n');
}

function syncAgendaTrace(trace, state) {
    if (!trace || typeof trace !== 'object' || !state || typeof state !== 'object') {
        return;
    }
    trace.mode = ORCH_EXECUTION_MODE_AGENDA;
    trace.agenda = {
        plannerRounds: Math.max(0, Math.floor(Number(state.plannerRounds) || 0)),
        todos: Array.isArray(state.todos) ? structuredClone(state.todos) : [],
        runs: Array.isArray(state.runs) ? structuredClone(state.runs) : [],
        finalGuidance: String(state.finalGuidance || ''),
    };
}

export function applyAgendaPlannerOps(state, plannerStep = {}) {
    if (!state || typeof state !== 'object') {
        return;
    }
    for (const rawOp of Array.isArray(plannerStep?.todo_ops) ? plannerStep.todo_ops : []) {
        const op = String(rawOp?.op || '').trim().toLowerCase();
        const todoId = normalizeIdToken(rawOp?.todo_id, '');
        if (!todoId) {
            continue;
        }
        if (op === 'add') {
            const nextTodo = createAgendaTodo({
                id: todoId,
                goal: String(rawOp?.goal || ''),
                status: rawOp?.status || 'todo',
            });
            if (nextTodo) {
                upsertAgendaTodo(state, nextTodo);
            }
            continue;
        }
        const index = state.todos.findIndex(todo => String(todo?.id || '') === todoId);
        if (index < 0) {
            continue;
        }
        if (op === 'set_status') {
            state.todos[index].status = normalizeAgendaTodoStatus(rawOp?.status);
        } else if (op === 'drop') {
            state.todos[index].status = 'dropped';
        }
    }
}

export function normalizeAgendaDispatches(state, plannerStep = {}, profile = {}, settings = extension_settings[MODULE_NAME]) {
    const dispatches = [];
    const agents = profile?.agents && typeof profile.agents === 'object' ? profile.agents : {};
    const knownRunIds = new Set((Array.isArray(state?.runs) ? state.runs : []).map(run => String(run?.runId || '')).filter(Boolean));
    for (const rawDispatch of Array.isArray(plannerStep?.dispatches) ? plannerStep.dispatches : []) {
        const todoId = normalizeIdToken(rawDispatch?.todo_id, '');
        const agent = resolveStoredIdReference(agents, rawDispatch?.agent);
        const taskBrief = String(rawDispatch?.task_brief || '').trim();
        if (!todoId || !agent || !taskBrief || !agents[agent]) {
            continue;
        }
        const inputRunIds = [...new Set(
            (Array.isArray(rawDispatch?.input_run_ids) ? rawDispatch.input_run_ids : [])
                .map(item => String(item || '').trim())
                .filter(runId => runId && knownRunIds.has(runId)),
        )];
        if (!state.todos.some(todo => String(todo?.id || '') === todoId)) {
            upsertAgendaTodo(state, createAgendaTodo({ id: todoId, goal: taskBrief, status: 'todo' }));
        }
        dispatches.push({
            todoId,
            agent,
            taskBrief,
            inputRunIds,
        });
    }
    const { maxConcurrentAgents, maxTotalRuns } = resolveAgendaLimits(profile, settings);
    const remainingRunBudget = Math.max(0, maxTotalRuns - Number(state?.runs?.length || 0));
    return dispatches.slice(0, Math.min(maxConcurrentAgents, remainingRunBudget));
}

function isNonRetryableAgendaError(error, abortSignal) {
    if (isAbortSignalLike(abortSignal) && abortSignal.aborted) return true;
    const name = String(error?.name || '');
    const msg = String(error?.message || '').toLowerCase();
    return Boolean(
        name === 'AbortError'
        || error?.code === 'aborted'
        || msg.includes('abort')
        || error?.nonRetryable === true
        || error?.code === 'capability_conflict'
        || error?.cause?.nonRetryable === true
        || error?.cause?.code === 'capability_conflict',
    );
}

async function runBoundedAgendaSingleTool(context, settings, {
    taskMessages,
    runtimeWorldInfo,
    apiPresetName,
    llmPresetName,
    functionName,
    functionDescription,
    parameters,
    abortSignal,
}) {
    const tools = [{
        type: 'function',
        function: {
            name: functionName,
            description: functionDescription,
            parameters,
        },
    }];
    const maxRetries = normalizeToolCallRetryMax(settings?.toolCallRetryMax, 0);
    const activeMessages = [...taskMessages];
    const usedToolCallIds = new Set();
    const emptyMsg = `Model response did not contain a '${functionName}' tool call.`;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        throwIfAborted(abortSignal, 'Orchestration aborted.');
        let turn;
        try {
            turn = await requestToolTurn(context, settings, {
                taskMessages: activeMessages,
                runtimeWorldInfo,
                apiPresetName,
                llmPresetName,
                tools,
                toolChoice: { type: 'function', function: { name: functionName } },
                requiredFunctionName: functionName,
                retriesOverride: 0,
                reservedToolCallIds: usedToolCallIds,
                abortSignal,
                logLabel: `orchestrator:${functionName}`,
            });
        } catch (error) {
            if (isNonRetryableAgendaError(error, abortSignal) || attempt >= maxRetries) {
                throw error;
            }
            continue;
        }
        throwIfAborted(abortSignal, 'Orchestration aborted.');
        const calls = Array.isArray(turn?.toolCalls) ? turn.toolCalls : [];
        if (calls.length === 0) {
            if (attempt >= maxRetries) {
                throw new Error(emptyMsg);
            }
            continue;
        }

        let matchedArgs = null;
        const { assistantMessage, toolMessages, outcomes } = await executeToolTurn(turn, {
            tools,
            allowedNames: [functionName],
            abortSignal,
            execute: (call) => {
                if (call.name === functionName && matchedArgs === null) {
                    matchedArgs = call.args;
                }
                return { ok: true };
            },
        });
        if (matchedArgs !== null) {
            return matchedArgs;
        }
        if (attempt >= maxRetries) {
            throw new Error(outcomes.find(o => !o.ok)?.error || emptyMsg);
        }
        for (const outcome of outcomes) {
            if (outcome.id) usedToolCallIds.add(outcome.id);
        }
        activeMessages.push(assistantMessage, ...toolMessages);
    }
    throw new Error(emptyMsg);
}

async function requestMandatoryAgendaTurn(context, settings, turnOpts, emptyErrorMessage) {
    const emptyRetries = normalizeToolCallRetryMax(settings?.toolCallRetryMax, 0);
    for (let attempt = 0; attempt <= emptyRetries; attempt += 1) {
        throwIfAborted(turnOpts.abortSignal, 'Orchestration aborted.');
        const turn = await requestToolTurn(context, settings, {
            ...turnOpts,
            onFirstChunk: attempt === 0 ? turnOpts.onFirstChunk : null,
            logLabel: 'orchestrator:agenda',
        });
        throwIfAborted(turnOpts.abortSignal, 'Orchestration aborted.');
        if (Array.isArray(turn?.toolCalls) && turn.toolCalls.length > 0) {
            return turn;
        }
        if (attempt >= emptyRetries) {
            throw new Error(emptyErrorMessage);
        }
    }
    throw new Error(emptyErrorMessage);
}

export async function runAgendaPlannerStep(context, payload, messages, profile, state, abortSignal = null) {
    const settings = extension_settings[MODULE_NAME];
    const previousOrchestration = await getPreviousOrchestrationCapsuleText(context, payload);
    const planner = createAgendaPlannerDraft(profile?.planner);
    const llmPresetName = resolveOrchestrationAgentPromptPresetName(settings, planner, null, { mode: 'agenda' })?.name || '';
    const apiPresetName = resolveOrchestrationAgentApiPresetName(settings, planner)?.name || '';
    const promptText = [
        '## planner_prompt',
        requireStoredPrompt(planner.userPromptTemplate, i18n('Fill in the prompt or reset it to the default.')),
        '',
        buildAutoInjectedNodePromptPrelude({
            previousOrchestration,
            approvedReviewFeedbackEntries: [],
        }),
        buildAgendaSharedContextText(context, payload, messages, profile),
        buildAgendaAvailableAgentsText(profile),
        buildAgendaTodosText(state?.todos),
        buildAgendaRunsText(state?.runs),
    ].filter(Boolean).join('\n\n');
    const runtimeWorldInfo = await resolveOrchestrationRuntimeWorldInfo(context, settings, {
        worldInfoMessages: messages,
        worldInfoType: String(payload?.type || 'quiet'),
        runtimeWorldInfo: buildRuntimeWorldInfoFromPayload(payload),
        forceWorldInfoResimulate: Boolean(payload?.forceWorldInfoResimulate),
        abortSignal,
    });
    const systemText = requireStoredPrompt(planner.systemPrompt, i18n('Fill in the prompt or reset it to the default.'));
    const userText = promptText.trim();
    // Persistent Open Notes surfaced to the planner too — dispatch
    // decisions depend on knowing which plot threads are already open
    // (so the planner doesn't dispatch a notes_curator to open something
    // that's already there, and can weigh whether a scout should pick
    // up a specific thread this round). Inlined at the tail of the
    // trailing user `userText` so the system prefix stays byte-
    // identical across planner rounds when notes flip mid-run
    // (upstream prompt cache holds). A trailing user `<runtime_state>`
    // message would violate the consecutive-user-role constraint
    // (userText is already user role and some providers reject that).
    const openNotesBlock = await loadOpenNotesBlock(context);
    const userTextWithNotes = openNotesBlock
        ? userText + '\n\n' + openNotesBlock
        : userText;

    const plannerStep = await runBoundedAgendaSingleTool(context, settings, {
        taskMessages: [
            { role: 'system', content: systemText },
            { role: 'user', content: userTextWithNotes },
        ],
        runtimeWorldInfo,
        apiPresetName,
        llmPresetName,
        functionName: AGENDA_PLANNER_TOOL,
        functionDescription: 'Update agenda todos and dispatch the next agent calls. Use finalize only once on the last planner step, with a concise reason/summary.',
        parameters: {
            type: 'object',
            anyOf: [
                { required: ['dispatches'] },
                { required: ['finalize'] },
            ],
            properties: {
                todo_ops: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            op: { type: 'string', enum: ['add', 'set_status', 'drop'] },
                            todo_id: { type: 'string' },
                            goal: { type: 'string' },
                            status: { type: 'string', enum: AGENDA_TODO_STATUSES },
                        },
                        required: ['op', 'todo_id'],
                        additionalProperties: false,
                    },
                },
                dispatches: {
                    type: 'array',
                    minItems: 1,
                    items: {
                        type: 'object',
                        properties: {
                            todo_id: { type: 'string' },
                            agent: { type: 'string' },
                            task_brief: { type: 'string' },
                            input_run_ids: {
                                type: 'array',
                                items: { type: 'string' },
                            },
                        },
                        required: ['todo_id', 'agent', 'task_brief', 'input_run_ids'],
                        additionalProperties: false,
                    },
                },
                finalize: {
                    type: 'string',
                    minLength: 1,
                    description: 'Use only on the final planner step. Provide a concise reason/summary and do not include dispatches.',
                },
            },
            additionalProperties: false,
        },
        abortSignal,
    });
    const conversation = {
        messages: [
            { role: 'system', content: systemText },
            { role: 'user', content: userTextWithNotes },
            {
                role: 'assistant',
                content: '',
                reasoning: '',
                tool_calls: [{ id: '', name: AGENDA_PLANNER_TOOL, args: plannerStep || {} }],
            },
        ],
    };
    return { plannerStep, conversation };
}

export async function runAgendaTextAgent(context, payload, messages, profile, state, dispatch, {
    kind = 'agent',
    finalReason = '',
    customToolRegistry = null,
    panelRunId = null,
    activeOrchPresetName = '',
    onFirstChunk = null,
}, abortSignal = null) {
    const settings = extension_settings[MODULE_NAME];
    const planner = createAgendaPlannerDraft(profile?.planner);
    const preset = profile?.agents?.[dispatch.agent] || {};
    const llmPresetName = resolveOrchestrationAgentPromptPresetName(settings, preset, null, { mode: 'agenda' })?.name || '';
    const apiPresetName = resolveOrchestrationAgentApiPresetName(settings, preset)?.name || '';
    const systemPrompt = [
        String(preset.systemPrompt || 'You are an orchestration agent. Complete the assigned task carefully and return the full useful result through the required tool.').trim(),
        '',
        'Agenda runtime override:',
        '- Ignore any legacy spec-mode output schema wording if present.',
        `- The only valid output is ${AGENDA_RESULT_TOOL} with one complete text result.`,
    ].filter(Boolean).join('\n');
    const selectedRunIds = new Set((Array.isArray(dispatch?.inputRunIds) ? dispatch.inputRunIds : []).map(item => String(item || '').trim()).filter(Boolean));
    const currentTodo = (Array.isArray(state?.todos) ? state.todos : []).find(todo => String(todo?.id || '') === String(dispatch?.todoId || '')) || null;
    const previousOrchestration = await getPreviousOrchestrationCapsuleText(context, payload);
    const renderedAgentPrompt = renderTemplate(
        normalizeTemplateForRuntime(String(preset?.userPromptTemplate || '')),
        {
            recent_chat: buildAgendaRecentChatText(messages, settings),
            last_user: buildAgendaLastUserText(messages),
            previous_outputs: buildAgendaSelectedRunOutputsText(state?.runs, selectedRunIds),
            distiller: buildAgendaDistillerOutputText(state?.runs, selectedRunIds),
        },
    ).trim();
    const promptText = [
        '## planner_prompt',
        requireStoredPrompt(planner.userPromptTemplate, i18n('Fill in the prompt or reset it to the default.')),
        '',
        buildAutoInjectedNodePromptPrelude({
            previousOrchestration,
            approvedReviewFeedbackEntries: [],
        }),
        '## current_todo',
        '```yaml',
        toReadableYamlText(currentTodo || {
            id: String(dispatch?.todoId || ''),
            goal: String(dispatch?.taskBrief || ''),
            status: 'doing',
        }, '{}'),
        '```',
        '## task_brief',
        '```text',
        String(dispatch?.taskBrief || ''),
        '```',
        finalReason ? ['## finalize_reason', '```text', String(finalReason || ''), '```'].join('\n') : '',
        buildAgendaSharedContextText(context, payload, messages, profile),
        buildAgendaRunsText(state?.runs, selectedRunIds),
        [
            '## agenda_mode_output_override',
            '- If copied prompt text mentions legacy spec-mode fields or schemas, ignore that wording.',
            `- The only valid output is ${AGENDA_RESULT_TOOL} with one complete text result.`,
        ].join('\n'),
        renderedAgentPrompt
            ? ['## agent_extra_prompt', '```text', renderedAgentPrompt, '```'].join('\n')
            : '',
        [
            '## result_contract',
            `- Return the full result through ${AGENDA_RESULT_TOOL}.`,
            '- The text should contain complete useful content, not a summary placeholder.',
        ].join('\n'),
    ].filter(Boolean).join('\n\n');
    const runtimeWorldInfo = await resolveOrchestrationRuntimeWorldInfo(context, settings, {
        worldInfoMessages: messages,
        worldInfoType: String(payload?.type || 'quiet'),
        runtimeWorldInfo: buildRuntimeWorldInfoFromPayload(payload),
        forceWorldInfoResimulate: Boolean(payload?.forceWorldInfoResimulate),
        abortSignal,
    });
    const systemText = systemPrompt.trim()
        || 'Return concise guidance through function-call fields.';
    const userText = promptText.trim()
        || 'Use function-call fields only. Do not put JSON strings into summary.';

    // Resolve skills visible to this agenda worker. Mode-level default
    // lives on `profile.skills`; per-agent `skills` (when set on
    // `preset`) layers via the `+` inheritance idiom. The catalog block
    // gets appended to the system prompt below; the visible list rides
    // on `toolContext.__visibleSkillsForAgent` in the multi-round path
    // so skill_list / skill_read / skill_search see scoped visibility
    // (calls without it are rejected by the exec).
    let visibleSkillsForAgent = [];
    let systemTextWithSkills = systemText;
    try {
        const skillRes = await loadSkillResolution();
        visibleSkillsForAgent = await skillRes.resolveAgentVisibleSkills({
            modeProfile: profile || {},
            agentConfig: preset,
            runtimeContext: skillRes.buildSkillRuntimeContext(
                context,
                preset,
                { mode: 'agenda', name: String(activeOrchPresetName || '').trim() },
            ),
        });
        const block = skillRes.buildAvailableSkillsBlock(visibleSkillsForAgent);
        if (block) systemTextWithSkills = systemText + '\n\n' + block;
    } catch (e) {
        console.warn('[orchestrator-agenda] worker skill resolution failed:', e?.message || e);
    }

    // Tool-cascade: preset.tools overrides profile.defaultTools, which
    // overrides the built-in (null = no tools, the historical agenda
    // behaviour). When the resolved set has any loop tool enabled, run
    // the multi-round tool loop instead of a single forced function call.
    const resolvedToolFlags = resolveAgentToolFlags(
        preset?.tools,
        profile?.defaultTools || null,
        null,
    );
    const enableLoopTools = hasAnyToolEnabled(resolvedToolFlags);

    const resultToolSchema = {
        type: 'function',
        function: {
            name: AGENDA_RESULT_TOOL,
            description: 'Submit the full textual result for the assigned orchestration task.',
            parameters: {
                type: 'object',
                properties: {
                    text: { type: 'string' },
                },
                required: ['text'],
                additionalProperties: false,
            },
        },
    };

    if (!enableLoopTools) {
        // Persistent Open Notes surfaced to single-round agents too.
        // Even a one-shot agent that only fills the result tool benefits
        // from knowing which plot threads are open (it may need to
        // reason about them to draft the correct text). Inlined at the
        // tail of the trailing user `userText` so the system prefix
        // (preset systemPrompt + skills catalog) stays byte-identical
        // across dispatches for prompt-cache reuse. A trailing user
        // `<runtime_state>` message would violate the consecutive-
        // user-role constraint (userText is already user role and some
        // providers reject that).
        const openNotesBlock = await loadOpenNotesBlock(context);
        const userTextWithNotes = openNotesBlock
            ? userText + '\n\n' + openNotesBlock
            : userText;
        const result = await runBoundedAgendaSingleTool(context, settings, {
            taskMessages: [
                { role: 'system', content: systemTextWithSkills },
                { role: 'user', content: userTextWithNotes },
            ],
            runtimeWorldInfo,
            apiPresetName,
            llmPresetName,
            functionName: AGENDA_RESULT_TOOL,
            functionDescription: resultToolSchema.function.description,
            parameters: resultToolSchema.function.parameters,
            abortSignal,
        });
        const conversation = {
            messages: [
                { role: 'system', content: systemTextWithSkills },
                { role: 'user', content: userTextWithNotes },
                {
                    role: 'assistant',
                    content: '',
                    reasoning: '',
                    tool_calls: [{ id: '', name: AGENDA_RESULT_TOOL, args: { text: String(result?.text || '') } }],
                },
            ],
        };
        return {
            runId: createAgendaRunId(),
            todoId: String(dispatch?.todoId || ''),
            agent: String(dispatch?.agent || ''),
            taskBrief: String(dispatch?.taskBrief || ''),
            inputRunIds: Array.isArray(dispatch?.inputRunIds) ? dispatch.inputRunIds.slice() : [],
            outputText: String(result?.text || '').trim(),
            kind: String(kind || 'agent'),
            conversation,
        };
    }

    // Multi-round path: agent can interleave loop tool calls with the
    // terminator. We reuse the loop-tool dispatch context (memory store,
    // notes adapter, activated lorebook keys) per attachToolContext.
    const loopToolSchemas = getEnabledToolSchemas({ tools: resolvedToolFlags }, customToolRegistry)
        .filter(s => String(s?.function?.name || '') !== 'finalize');
    const tools = [...loopToolSchemas, resultToolSchema];
    const allowedNames = new Set(tools.map(t => String(t?.function?.name || '').trim()).filter(Boolean));
    const toolContext = await attachToolContext(context, payload);
    if (toolContext && customToolRegistry) {
        toolContext.__customToolRegistry = customToolRegistry;
    }
    // Make the agent's scoped skill visibility reachable through the
    // tool dispatch context so skill_list / skill_read / skill_search
    // resolve against the filtered list.
    if (toolContext) toolContext.__visibleSkillsForAgent = visibleSkillsForAgent;
    const maxRounds = Math.max(1, getNodeIterationMaxRounds(settings));
    const runtimeToolMessages = [];
    let outputText = '';
    // Multi-round agenda agents are the ONE cache-alignment exception in
    // the orchestrator: Open Notes stay concatenated onto the system
    // prompt (the historical shape) instead of being inlined at the tail
    // of `userText` (the pattern loop / director / spec / agenda planner
    // / agenda single-round now use for cache friendliness).
    //
    // Why: the multi-round taskMessages is `[system, ...runtimeToolMessages,
    // user]` — the trailing user message (`userText`) is BUILT ONCE before
    // the round loop and reused verbatim across every round of this
    // dispatch (only `runtimeToolMessages` grows between rounds). Inlining
    // volatile Open Notes into that trailing user message would flip
    // `userText` every time notes change → cache miss on the [system,
    // ...pre-round-N tool messages, userText] prefix for round N+1, then
    // again for N+2, etc. Keeping notes in system loses the initial cache
    // when notes change, but preserves cache across every subsequent
    // round of the same dispatch.
    //
    // We can't push a trailing user `<runtime_state>` message either
    // (`userText` is already user role → consecutive-user-role is
    // rejected by some providers) and can't push a trailing system
    // message (Anthropic only allows one leading system message). The
    // clean fix would be to restructure the round loop to director's
    // `[system, user_task, ...round history]` shape where tail is
    // assistant / tool — that's a larger refactor deferred out of this
    // cache-alignment pass.
    //
    // Notes ARE rendered once per dispatch here (not once per round) so
    // the next dispatch sees any `note_open` / `note_close` an earlier
    // agent fired on the same round.
    const openNotesBlock = await loadOpenNotesBlock(context);
    const systemWithNotes = openNotesBlock
        ? `${systemTextWithSkills}\n\n${openNotesBlock}`
        : systemTextWithSkills;
    const conversation = {
        messages: [
            { role: 'system', content: systemWithNotes },
            { role: 'user', content: userText },
        ],
    };

    for (let round = 1; round <= maxRounds; round += 1) {
        throwIfAborted(abortSignal, 'Orchestration aborted.');
        const taskMessages = [
            { role: 'system', content: systemWithNotes },
            ...runtimeToolMessages,
            { role: 'user', content: userText },
        ];
        const detailed = await requestMandatoryAgendaTurn(context, settings, {
            taskMessages,
            runtimeWorldInfo,
            apiPresetName,
            llmPresetName,
            tools,
            abortSignal,
            // Fire the cache-warmup barrier signal only on round 1 —
            // subsequent rounds of this same agenda-agent dispatch
            // don't race sibling dispatches (siblings warmed the
            // cache on their own round 1 or moved past it). See
            // dispatch-barrier.js and the Promise.all(dispatches.map)
            // fan-out in the agenda main loop for the caller side.
            onFirstChunk: round === 1 && typeof onFirstChunk === 'function'
                ? onFirstChunk
                : null,
            onUsage: panelRunId
                ? (usage) => {
                    try { addTokenUsage({ runId: panelRunId, usage }); } catch (_) { /* store may have been cleared */ }
                }
                : null,
        }, `Agenda agent '${dispatch?.agent}' did not return tool calls.`);

        const normalizedCalls = (Array.isArray(detailed?.toolCalls) ? detailed.toolCalls : []).map(tc => ({
            ...tc,
            id: String(tc?.id || makeRuntimeToolCallId()),
            name: String(tc?.name || '').trim().replace(/\./g, '_'),
        }));
        const callSources = normalizedCalls.map(tc => resolveToolSource(tc.name, toolContext));

        let terminatedCall = null;
        const { assistantMessage, toolMessages, outcomes } = await executeToolTurn(
            { ...detailed, toolCalls: normalizedCalls },
            {
                tools,
                allowedNames,
                abortSignal,
                formatValidationError: (msg) => ({ ok: false, error: msg, code: 'INVALID_ARGS', hint: '' }),
                formatExecutionError: (toolError) => {
                    if (isStructuredToolError(toolError)) {
                        return {
                            ok: false,
                            error: String(toolError.message || ''),
                            code: String(toolError.code || 'TOOL_ERROR'),
                            hint: String(toolError.hint || ''),
                        };
                    }
                    throw toolError;
                },
                execute: async (call) => {
                    if (terminatedCall) {
                        return { ok: true, skipped: true };
                    }
                    if (call.name === AGENDA_RESULT_TOOL) {
                        const text = String(call.args?.text ?? '').trim();
                        if (!text) {
                            throw new ToolError(`Agenda agent '${dispatch?.agent}' returned empty result text.`, 'INVALID_ARGS');
                        }
                        outputText = text;
                        terminatedCall = call;
                        return { ok: true };
                    }
                    const raw = await executeLoopTool(call.name, call.args, toolContext);
                    // Post-execute abort check: surface user abort
                    // immediately instead of waiting for the next round
                    // boundary. Not gated pre-execute because tool side-
                    // effects already committed in this round belong to
                    // the completed round.
                    throwIfAborted(abortSignal, 'Orchestration aborted.');
                    return isToolResult(raw) ? raw : { ok: true, data: raw };
                },
            },
        );

        if (terminatedCall) {
            conversation.messages.push({
                role: 'assistant',
                content: String(detailed?.assistantText || ''),
                reasoning: String(detailed?.reasoning || ''),
                tool_calls: normalizedCalls.map((tc, i) => ({
                    id: tc.id,
                    name: tc.name,
                    args: tc.args || {},
                    source: callSources[i],
                })),
                _round: round,
            });
            for (const outcome of outcomes) {
                conversation.messages.push({
                    role: 'tool',
                    tool_call_id: outcome.id,
                    name: outcome.name,
                    content: outcome.content,
                    _round: round,
                });
            }
            break;
        }

        if (Array.isArray(assistantMessage.tool_calls)) {
            assistantMessage.tool_calls = assistantMessage.tool_calls.map((entry, i) => ({
                ...entry,
                source: callSources[i],
            }));
        }
        runtimeToolMessages.push(assistantMessage, ...toolMessages);
        conversation.messages.push({
            role: 'assistant',
            content: String(detailed?.assistantText || ''),
            reasoning: String(detailed?.reasoning || ''),
            tool_calls: normalizedCalls.map((tc, i) => ({
                id: tc.id,
                name: tc.name,
                args: tc.args || {},
                source: callSources[i],
            })),
            _round: round,
        });
        for (const outcome of outcomes) {
            conversation.messages.push({
                role: 'tool',
                tool_call_id: outcome.id,
                name: outcome.name,
                content: outcome.content,
                _round: round,
            });
        }
    }

    if (!outputText) {
        throw new Error(`Agenda agent '${dispatch?.agent}' exhausted rounds without calling ${AGENDA_RESULT_TOOL}.`);
    }

    return {
        runId: createAgendaRunId(),
        todoId: String(dispatch?.todoId || ''),
        agent: String(dispatch?.agent || ''),
        taskBrief: String(dispatch?.taskBrief || ''),
        inputRunIds: Array.isArray(dispatch?.inputRunIds) ? dispatch.inputRunIds.slice() : [],
        outputText,
        kind: String(kind || 'agent'),
        conversation,
    };
}

export async function runAgendaOrchestration(context, payload, messages, profile, deps = {}) {
    const settings = extension_settings[MODULE_NAME];
    const activeOrchPresetName = String(deps?.activeOrchPresetName || '').trim();
    const abortSignal = isAbortSignalLike(payload?.signal) ? payload.signal : null;
    // Notes adapter overlay — same shape loop-runtime / director mount.
    // Prototype-chain overlay so downstream consumers still see the live
    // ST APIs on the base context (createFloorState factory, chat, etc.).
    // Threaded to planner + agent dispatches so every agenda agent sees
    // the same `## Open Notes` block the loop / director agents see,
    // regardless of whether the agent has the `note` toolset enabled.
    // Best-effort: mount failure degrades to no Open Notes block, never
    // aborts orchestration.
    const contextForNotes = await (async () => {
        const notesCtx = Object.create(context);
        try { await attachNotesFloorState(notesCtx); } catch (_) { /* best-effort */ }
        return notesCtx;
    })();
    const trace = createRuntimeTrace(context, payload, { mode: ORCH_EXECUTION_MODE_AGENDA, note: 'Agenda mode runtime' });
    const chatKey = String(trace.chatKey || '');
    const runId = startRun({
        mode: 'agenda',
        chatKey,
        abortFn: () => { try { Luker.getContext().stopGeneration(); } catch (_) { /* best-effort */ } },
        // Fast-unwind hook installed by the top-level orchestration
        // dispatch; renderer prefers it over abortFn to skip the wait
        // for the LLM sender to reject. Undefined for iter-studio
        // simulations and direct-runtime invocations — those fall
        // back to raw abortFn semantics.
        stopFn: typeof payload?.__lukerResolveStopRequest === 'function'
            ? payload.__lukerResolveStopRequest
            : null,
        quiet: Boolean(payload?.__lukerSimulate),
    });
    const state = {
        plannerRounds: 0,
        todos: [{
            id: 'main',
            goal: 'Produce the best next-turn orchestration guidance for the current request.',
            status: 'todo',
        }],
        runs: [],
        finalGuidance: '',
    };
    // Layer-3 custom tools live on the profile root. Built once per
    // orchestration and threaded into every agent dispatch via the
    // dispatch options bag (NOT on `state`, which is structuredClone'd
    // into the runtime trace and would choke on the AsyncFunction refs
    // the registry holds).
    const customToolRegistry = buildPerRunCustomToolRegistry(profile, trace, recordRuntimeEvent, { settings });
    syncAgendaTrace(trace, state);
    const { plannerMaxRounds, maxTotalRuns } = resolveAgendaLimits(profile, settings);
    let finalizeReason = '';

    try {
        for (let round = 1; round <= plannerMaxRounds; round++) {
            throwIfAborted(abortSignal, 'Orchestration aborted.');
            state.plannerRounds = round;
            syncAgendaTrace(trace, state);
            const plannerAttempt = beginRuntimeNodeAttempt(trace, {
                stageIndex: round - 1,
                stageId: `agenda_planner_round_${round}`,
                nodeIndex: 0,
                nodeId: 'agenda_planner',
                preset: 'agenda_planner',
                nodeType: ORCH_NODE_TYPE_WORKER,
                runKind: 'planner',
                slotKey: buildRuntimeSlotKey(round - 1, 0, `agenda_planner_${round}`),
            });
            const plannerRoundId = `node-agenda_planner-${round}`;
            appendRound({ runId, round: { id: plannerRoundId, label: i18nFormat('Node: ${0} (attempt ${1})', 'agenda_planner', round) } });
            const { plannerStep, conversation: plannerConversation } = await runAgendaPlannerStep(contextForNotes, payload, messages, profile, state, abortSignal);
            finishRuntimeNodeAttempt(trace, plannerAttempt, {
                status: 'completed',
                output: plannerStep,
                conversation: plannerConversation,
            });
            const plannerSectionId = ensureSection({
                runId, roundId: plannerRoundId,
                section: { id: 'planner', kind: 'note', title: i18n('Note'), meta: { output: plannerStep } },
            });
            appendToSection({ runId, roundId: plannerRoundId, sectionId: plannerSectionId, delta: serializeTraceValue(plannerStep) });
            setSectionStatus({ runId, roundId: plannerRoundId, sectionId: plannerSectionId, status: 'done' });
            setRoundStatus({ runId, roundId: plannerRoundId, status: 'done' });
            applyAgendaPlannerOps(state, plannerStep);
            const dispatches = normalizeAgendaDispatches(state, plannerStep, profile, settings);
            const finalizeReasonText = String(plannerStep?.finalize || '').trim();
            const finalizeRequested = Boolean(finalizeReasonText);
            if (Array.isArray(plannerStep?.dispatches) && plannerStep.dispatches.length > 0 && dispatches.length === 0 && !finalizeRequested) {
                throw new Error('Agenda planner dispatched no valid agents. Check available agent ids and selected prior run ids.');
            }
            if (finalizeRequested && dispatches.length > 0) {
                throw new Error('Agenda planner cannot dispatch agents and finalize in the same step.');
            }
            for (const dispatch of dispatches) {
                const todo = state.todos.find(item => String(item?.id || '') === String(dispatch.todoId || ''));
                if (todo) {
                    todo.status = todo.status === 'done' ? 'done' : 'doing';
                }
            }
            syncAgendaTrace(trace, state);
            if (finalizeRequested) {
                finalizeReason = finalizeReasonText;
                break;
            }
            if (dispatches.length === 0) {
                finalizeReason = finalizeReasonText || 'Planner produced no further dispatches.';
                break;
            }
            // Cache-warmup barrier scoped to this planner round's
            // Promise.all fan-out. Same rationale as director sub-
            // agent fan-out and spec parallel stage (see
            // dispatch-barrier.js): dispatches on the same resolved
            // connection profile serialize their upstream first-chunk
            // moment so followers hit warm cache instead of racing a
            // cold cache-write.
            const roundBarrier = createFirstChunkBarrier();
            const newRuns = await Promise.all(dispatches.map(async (dispatch, dispatchIndex) => {
                const attempt = beginRuntimeNodeAttempt(trace, {
                    stageIndex: round - 1,
                    stageId: `agenda_agents_round_${round}`,
                    nodeIndex: dispatchIndex,
                    nodeId: `${dispatch.agent}:${dispatch.todoId}`,
                    preset: dispatch.agent,
                    nodeType: ORCH_NODE_TYPE_WORKER,
                    runKind: 'worker',
                    slotKey: buildRuntimeSlotKey(round - 1, dispatchIndex + 1, `${dispatch.agent}_${dispatch.todoId}_${round}`),
                });
                const workerRoundId = `node-${dispatch.agent}-${dispatch.todoId}-${round}`;
                appendRound({ runId, round: { id: workerRoundId, label: i18nFormat('Node: ${0} (attempt ${1})', `${dispatch.agent}:${dispatch.todoId}`, round) } });
                // Cache-warmup barrier grouping: resolve this dispatch's
                // connection profile so sibling dispatches on the same
                // profile can share cache-warmth. Falsy key or
                // non-streaming preset → barrier opt-out (see
                // dispatch-barrier.js). Same rationale as director sub-
                // agent fan-out and spec parallel stage.
                const dispatchPreset = profile?.agents?.[dispatch.agent] || {};
                const resolvedLlmPresetName = resolveOrchestrationAgentPromptPresetName(settings, dispatchPreset, null, { mode: 'agenda' })?.name || '';
                const resolvedApiPresetName = resolveOrchestrationAgentApiPresetName(settings, dispatchPreset)?.name || '';
                const streamEnabledForBarrier = typeof context?.isStreamingPresetEnabled === 'function'
                    && context.isStreamingPresetEnabled(resolvedLlmPresetName);
                const barrierKey = streamEnabledForBarrier ? resolvedApiPresetName : '';
                const barrierSlot = roundBarrier.acquire(barrierKey);
                try {
                    if (barrierSlot.role === 'follower') {
                        try { await barrierSlot.wait; } catch { /* wait cannot reject */ }
                        throwIfAborted(abortSignal, 'Orchestration aborted.');
                    }
                    const result = await runAgendaTextAgent(contextForNotes, payload, messages, profile, state, dispatch, {
                        kind: 'agent',
                        customToolRegistry,
                        panelRunId: runId,
                        activeOrchPresetName,
                        onFirstChunk: barrierSlot.role === 'lead' ? barrierSlot.signalFirstChunk : null,
                    }, abortSignal);
                    finishRuntimeNodeAttempt(trace, attempt, {
                        status: 'completed',
                        output: result.outputText,
                        conversation: result.conversation,
                    });
                    const workerSectionId = ensureSection({
                        runId, roundId: workerRoundId,
                        section: { id: 'output', kind: 'text', title: i18n('Text') },
                    });
                    appendToSection({ runId, roundId: workerRoundId, sectionId: workerSectionId, delta: String(result.outputText || '') });
                    setSectionStatus({ runId, roundId: workerRoundId, sectionId: workerSectionId, status: 'done' });
                    setRoundStatus({ runId, roundId: workerRoundId, status: 'done' });
                    return result;
                } catch (error) {
                    finishRuntimeNodeAttempt(trace, attempt, {
                        status: 'failed',
                        error: String(error?.message || error),
                    });
                    setRoundStatus({ runId, roundId: workerRoundId, status: 'failed' });
                    throw error;
                } finally {
                    // Fail-open barrier release — even if runAgendaTextAgent
                    // threw or aborted before firing signalFirstChunk,
                    // followers must not hang. release() resolves any
                    // still-waiting followers by contract.
                    try { barrierSlot.release(); } catch { /* barrier release must never throw */ }
                }
            }));
            state.runs.push(...newRuns);
            syncAgendaTrace(trace, state);
            if (state.runs.length >= maxTotalRuns) {
                finalizeReason = 'Reached maxTotalRuns limit. Finalizing with collected work.';
                break;
            }
        }

        const finalAgentId = resolveStoredIdReference(profile?.agents, profile?.finalAgentId)
            || Object.keys(profile?.agents || {})[0] || 'finalizer';
        if (!profile?.agents?.[finalAgentId]) {
            throw new Error(`Agenda final agent '${finalAgentId}' is not configured.`);
        }
        const finalDispatch = {
            todoId: 'finalize',
            agent: finalAgentId,
            taskBrief: 'Read the resolved todo state and all completed runs, then produce the final orchestration guidance text.',
            inputRunIds: state.runs.map(run => String(run?.runId || '')).filter(Boolean),
        };
        const finalAttempt = beginRuntimeNodeAttempt(trace, {
            stageIndex: plannerMaxRounds,
            stageId: 'agenda_finalize',
            nodeIndex: 0,
            nodeId: finalAgentId,
            preset: finalAgentId,
            nodeType: ORCH_NODE_TYPE_WORKER,
            runKind: 'final',
            slotKey: buildRuntimeSlotKey(plannerMaxRounds, 0, `agenda_final_${finalAgentId}`),
        });
        const finalRoundId = `node-${finalAgentId}-final`;
        appendRound({ runId, round: { id: finalRoundId, label: i18nFormat('Node: ${0} (attempt ${1})', finalAgentId, plannerMaxRounds + 1) } });
        const finalRun = await runAgendaTextAgent(contextForNotes, payload, messages, profile, state, finalDispatch, {
            kind: 'final',
            finalReason: finalizeReason,
            customToolRegistry,
            panelRunId: runId,
            activeOrchPresetName,
        }, abortSignal);
        if (!String(finalRun?.outputText || '').trim()) {
            finishRuntimeNodeAttempt(trace, finalAttempt, {
                status: 'failed',
                error: 'Agenda final agent returned empty guidance text.',
                conversation: finalRun?.conversation,
            });
            setRoundStatus({ runId, roundId: finalRoundId, status: 'failed' });
            throw new Error('Agenda final agent returned empty guidance text.');
        }
        finishRuntimeNodeAttempt(trace, finalAttempt, {
            status: 'completed',
            output: finalRun.outputText,
            conversation: finalRun.conversation,
        });
        const finalSectionId = ensureSection({
            runId, roundId: finalRoundId,
            section: { id: 'final', kind: 'text', title: i18n('Text') },
        });
        appendToSection({ runId, roundId: finalRoundId, sectionId: finalSectionId, delta: String(finalRun.outputText || '') });
        setSectionStatus({ runId, roundId: finalRoundId, sectionId: finalSectionId, status: 'done' });
        setRoundStatus({ runId, roundId: finalRoundId, status: 'done' });
        state.finalGuidance = String(finalRun.outputText || '').trim();
        state.runs.push(finalRun);
        syncAgendaTrace(trace, state);

        finalizeRuntimeTrace(trace, 'completed', { capsuleText: state.finalGuidance });
        try {
            finishRun({ runId, status: 'committed', finalText: state.finalGuidance });
        } catch (_) { /* run may already be cleared */ }

        return {
            stageOutputs: [{
                id: 'finalize',
                mode: 'serial',
                nodes: [{
                    node: finalAgentId,
                    output: state.finalGuidance,
                }],
            }],
            previousNodeOutputs: new Map([[finalAgentId, state.finalGuidance]]),
            runtimeTrace: trace,
            reviewRerunCount: 0,
            agendaState: structuredClone(state),
        };
    } catch (error) {
        finalizeRuntimeTrace(trace, 'failed', { error: String(error?.message || error) });
        try {
            // A stop from the run panel or an aborted generation aborts the
            // run's signal; report that as aborted rather than as a failure.
            finishRun({ runId, status: payload?.signal?.aborted ? 'aborted' : 'error', error: String(error?.message || error) });
        } catch (_) { /* run may already be cleared */ }
        throw error;
    }
}
