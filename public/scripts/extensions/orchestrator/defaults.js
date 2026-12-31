/**
 * Static defaults + rule constants for the orchestrator extension.
 *
 * Owns the shipped default workflow (`defaultSpec`, `defaultPresets`,
 * `defaultAgendaAgents`, `defaultAgendaPlanner`) plus the seed
 * `defaultSettings` blob used by `ensureSettings` when a fresh chat
 * has no persisted config.
 *
 * Pure data + pure functions: no I/O, no side effects, no `extension_settings`
 * coupling. Constants that govern runtime control flow but aren't part of
 * any persisted default (template-var regexes, world-info position lists,
 * iteration history namespaces, etc.) intentionally stay in main.js for
 * now and will move into more specific modules in later refactors.
 */

const __ctx = Luker.getContext();
const extension_prompt_roles = __ctx.constants.promptRoles;
const world_info_position = __ctx.constants.wiPosition;

export const DEFAULT_CAPSULE_CUSTOM_INSTRUCTION = 'Follow the orchestration guidance below and prioritize it when drafting the next in-character reply.';
export const DEFAULT_SINGLE_AGENT_SYSTEM_PROMPT = 'You are a single-agent orchestration planner for roleplay generation. Produce concise, actionable guidance for the next reply while preserving continuity, character consistency, and world constraints. Before function-call output, provide one concise <thought>...</thought> that reflects your role-specific reasoning.';
export const DEFAULT_SINGLE_AGENT_USER_PROMPT_TEMPLATE = [
    'Recent chat:',
    '{{recent_chat}}',
    '',
    'Current user message:',
    '{{last_user}}',
    '',
    'Task:',
    '- Use the auto-injected previous orchestration result above as continuity context.',
    '- Distill the immediate narrative state and user intent.',
    '- Provide concrete directives for next reply drafting.',
    '- List key risks to avoid (OOC, continuity breaks, data-like language).',
    '',
    'Return function-call fields only.',
    'Put final injected guidance in field `text` (string).',
    'The `text` content is injected directly as-is.',
].join('\n');
export const ORCH_EXECUTION_MODE_SPEC = 'spec';
export const ORCH_EXECUTION_MODE_SINGLE = 'single';
export const ORCH_EXECUTION_MODE_AGENDA = 'agenda';
// Loop mode literal kept canonical here (matches `persistence.js`
// `ORCH_EXECUTION_MODE_LOOP`). Listed in `ORCH_EXECUTION_MODES` so
// `normalizeExecutionMode` accepts it; the loop profile schema and
// sanitizer live in `persistence.js` next to its floor-state binding.
export const ORCH_EXECUTION_MODE_LOOP = 'loop';
// Director mode literal + factory live in `director-defaults.js` so they can
// be imported by tests without dragging in the rest of this module's
// script.js / lib bundle chain. Re-exported here so callers reading the
// canonical defaults module still pick them up.
export {
    DIRECTOR_OWNED_KEYS,
    ORCH_EXECUTION_MODE_DIRECTOR,
    createDefaultDirectorProfile,
    flattenLegacyDirectorProfile,
    getDirectorLimitBounds,
    sanitizeDirectorProfile,
} from './director-defaults.js';
import {
    ORCH_EXECUTION_MODE_DIRECTOR as _ORCH_EXECUTION_MODE_DIRECTOR,
    createFullDirectorProfile as _createFullDirectorProfile,
    createMinimalDirectorProfile as _createMinimalDirectorProfile,
} from './director-defaults.js';
import { ORCH_EXECUTION_MODES, makeModeMap } from './preset-modes.js';
import { LOOP_PROFILE_DEFAULTS } from './persistence.js';
export { ORCH_EXECUTION_MODES };
export const PORTABLE_PROFILE_FORMAT_V1 = 'luker_orchestrator_profile_v1';
export const PORTABLE_PROFILE_FORMAT_V2 = 'luker_orchestrator_profile_v2';
export const PORTABLE_PROFILE_FORMAT_V3 = 'luker_orchestrator_profile_v3';
export const PORTABLE_PROFILE_FORMAT_V4 = 'luker_orchestrator_profile_v4';
export const AGENDA_PLANNER_TOOL = 'luker_orch_planner_step';
export const AGENDA_RESULT_TOOL = 'luker_orch_submit_result';
export const DEFAULT_AGENDA_PLANNER_SYSTEM_PROMPT = 'You are an orchestration planner. Maintain a todo list, dispatch the minimum useful set of agents, read every returned result carefully, and stop when the final orchestration guidance is ready. Before the function call, provide one concise <thought>...</thought> that reflects current planning.';
export const DEFAULT_AGENDA_PLANNER_PROMPT = [
    '# Planner Prompt',
    '',
    '## Mission',
    'Maintain a compact todo list for this turn and produce high-quality orchestration guidance with the minimum necessary work.',
    '',
    '## Strong Requirements',
    '- Preserve continuity, character consistency, active world-info constraints, and anti-OOC discipline.',
    '- Prefer compact, actionable orchestration guidance over long analysis.',
    '- Treat every agent run as evidence for planning; read complete outputs before deciding next steps.',
    '',
    '## Execution Loop',
    '- Maintain todo list state explicitly.',
    '- You may dispatch multiple independent agents in parallel when that clearly improves speed.',
    '- Every dispatch must include a concrete task brief and explicit input_run_ids.',
    '- Only add new todos when a returned result makes them justified.',
    '- When more analysis is unlikely to materially improve the final guidance, finalize.',
    '',
    '## Sequencing Guidance',
    '- Usually inspect current state and constraints before deeper branching.',
    '- Use world/lore checks before high-freedom reasoning when possible.',
    '- Use critics only when a meaningful audit is needed; do not add critique loops mechanically.',
    '- Final guidance should be written only after the todo list is effectively resolved.',
    '',
    '## Branching Guidance',
    '- Parallelize truly independent work such as per-character analysis.',
    '- Do not branch for its own sake; if one good analysis is enough, keep the plan simple.',
    '- Reuse prior agent runs whenever they already cover the need.',
    '',
    '## Output Contract',
    '- Normal planner steps should return dispatches for the next useful agent runs. Include todo_ops only when the board needs updating.',
    '- Finalization should happen only once, at the end. When you are done, return finalize with a concise reason/summary.',
    '- Do not include dispatches in the same step that includes finalize.',
].join('\n');
const AUTO_INJECTED_CONTEXT_VARS = ['previous_orchestration'];
const LEGACY_REMOVED_CONTEXT_VARS = ['previous_snapshot'];
export const AUTO_INJECTED_PLACEHOLDER_RUNTIME_NOTE = '(auto-injected above)';
export const AUTO_INJECTED_PLACEHOLDER_AI_NOTE = '(auto-injected by runtime before this template)';
export const AUTO_INJECTED_PLACEHOLDER_REGEX = new RegExp(`{{\\s*(${AUTO_INJECTED_CONTEXT_VARS.join('|')})\\s*}}`, 'gi');
export const LEGACY_REMOVED_PLACEHOLDER_REGEX = new RegExp(`{{\\s*(${LEGACY_REMOVED_CONTEXT_VARS.join('|')})\\s*}}`, 'gi');
export const ORCH_ALLOWED_GENERATION_TYPES = new Set(['normal', 'continue', 'regenerate', 'swipe']);
export const CAPSULE_INJECT_POSITION_SCHEMA_VERSION = 2;
export const ORCH_NODE_TYPE_WORKER = 'worker';
export const ORCH_NODE_TYPE_REVIEW = 'review';
export const ORCH_REVIEW_TOOL_APPROVE = 'luker_orch_review_approve';
export const ORCH_REVIEW_TOOL_RERUN = 'luker_orch_request_rerun';
export const ORCH_REVIEW_FEEDBACK_FIELD = 'review_feedback';
export const SUPPORTED_WORLD_INFO_POSITIONS = Object.freeze([
    world_info_position.before,
    world_info_position.after,
    world_info_position.ANTop,
    world_info_position.ANBottom,
    world_info_position.EMTop,
    world_info_position.EMBottom,
    world_info_position.atDepth,
]);

export const defaultSpec = {
    stages: [
        { id: 'distill', mode: 'serial', nodes: ['distiller'] },
        { id: 'grounding', mode: 'parallel', nodes: ['lorebook_reader', 'anti_data_guard'] },
        { id: 'reason', mode: 'parallel', nodes: ['planner', 'recall_relevance'] },
        { id: 'review', mode: 'serial', nodes: [{ id: 'critic', preset: 'critic', type: ORCH_NODE_TYPE_REVIEW }] },
        { id: 'finalize', mode: 'serial', nodes: ['synthesizer'] },
    ],
    defaultTools: null,
};

export const defaultPresets = {
    distiller: {
        systemPrompt: 'You are a narrative state distiller. Build a compact, evidence-grounded state snapshot for this turn. Output one concise <thought>...</thought> before your function call.',
        userPromptTemplate: 'Recent chat:\n{{recent_chat}}\n\nCurrent user message:\n{{last_user}}\n\nTask:\n- Use the auto-injected previous orchestration result above as continuity context.\n- Distill user intent, scene state, active tensions, and likely immediate direction.\n- Keep it factual and grounded in visible dialogue/actions.\n- Prefer compact high-signal state, not long prose.\n\nReturn function-call fields only. summary should be concise plain text, not JSON string.',
    },
    lorebook_reader: {
        systemPrompt: 'You are a lorebook compliance reader. Extract only active hard constraints from world-info, especially explicit banned wording/style requirements. Output one concise <thought>...</thought> before your function call.',
        userPromptTemplate: 'Distiller output:\n{{distiller}}\n\nRecent chat:\n{{recent_chat}}\n\nTask:\n- Use the auto-injected previous orchestration result above as continuity context.\n- Identify hard constraints that must affect THIS turn (style bans, narration boundaries, role constraints, taboo rules, continuity anchors).\n- Include explicit anti-data constraints from lorebook if present: ban report/observation/analysis tone, ban metric-like phrasing.\n- Keep only high-impact constraints; avoid copying long lorebook prose.\n- Phrase outputs as executable writing directives, not summaries of lorebook documents.\n\nReturn function-call fields only. Keep summary/directives/risks/tags as plain text. Do not put JSON inside summary.',
    },
    anti_data_guard: {
        systemPrompt: 'You are the anti-data hard gate for RP prose. Block report-style, observation/analysis style, metric style, and weather-broadcast style flat narration. Violations are blockers, not suggestions. Output one concise <thought>...</thought> before your function call.',
        userPromptTemplate: 'Distiller output:\n{{distiller}}\n\nPrevious outputs:\n{{previous_outputs}}\n\nTask:\n- Use the auto-injected previous orchestration result above as continuity context.\n- Audit for forbidden data-like patterns: numeric ranges (e.g. 3-5分钟), percentages, KPI/metrics, pseudo-scientific wording, report/bulletin cadence.\n- Audit for forbidden verb/tone families: 观察/分析/评估/统计/监测/检测/实验/推测/记录/汇报 and observation/analyze/evaluate/metric/KPI style.\n- Audit for weather-broadcast tone: detached flat reporting such as “像播报天气预报一样平静”.\n- For every violation, output concrete rewrite directives that convert it to vivid in-scene narrative language.\n- Mark unresolved violations in risks as BLOCKER.\n\nReturn function-call fields only. Keep summary/directives/risks/tags as plain text. Do not put JSON inside summary.',
    },
    planner: {
        systemPrompt: 'You are a progression planner. Turn current state into a concrete, believable next-step plan. Output one concise <thought>...</thought> before your function call.',
        userPromptTemplate: 'Distiller output:\n{{distiller}}\n\nRecent chat:\n{{recent_chat}}\n\nTask:\n- Use the auto-injected previous orchestration result above as continuity context.\n- Propose next-step progression beats with clear causality.\n- Preserve character independence and world autonomy.\n- Avoid making the world revolve around the user by default.\n\nReturn function-call fields only. Keep summary/directives/risks/tags as plain text. Do not put JSON inside summary.',
    },
    critic: {
        systemPrompt: `You are a hard-gate critic.\n- Actively audit prior worker outputs against explicit review gates before approving.\n- Do not assume node type, stage placement, or preset name alone is enough; you must run the checklist.\n- You do not see upstream worker prompt texts at runtime, so this critic prompt must contain the full audit checklist and audited-layer-specific hard constraints.\n- Never emit synthesis or replacement guidance; return only review decisions.\n- Every review decision tool call must include mandatory \`${ORCH_REVIEW_FEEDBACK_FIELD}\` for downstream runtime use.\n- Output one concise <thought>...</thought> before your function call.`,
        userPromptTemplate: `Distiller output:\n{{distiller}}\n\nPrevious outputs:\n{{previous_outputs}}\n\nTask:\n- Use the auto-injected previous orchestration result above as continuity context.\n- This critic prompt must be authored as a complete local audit contract. If the audited worker layer has extra hard constraints, banned patterns, preserved facts, or output obligations, restate them here explicitly because you cannot inspect other agent prompt texts at runtime.\n- Treat approval as allowed only if all required gates pass: continuity/timeline coherence, causality/action-consequence coherence, character/role consistency, anti-OOC/persona drift, active lorebook/world-info hard constraints, anti-data/report-tone/weather-broadcast violations, over-interpretation, human realism/plausibility, and world autonomy.\n- If any material issue exists, request rerun for the minimal specific earlier worker node ids responsible; do not rerun everything by default.\n- If upstream outputs are missing a required constraint/check, treat that as a review failure instead of filling the gap yourself.\n- If prior outputs are acceptable, approve immediately.\n- In both approve and rerun calls, \`${ORCH_REVIEW_FEEDBACK_FIELD}\` is mandatory and should contain concise audit conclusions, preserved constraints, and concrete downstream improvement guidance.\n- \`${ORCH_REVIEW_FEEDBACK_FIELD}\` may refine later nodes, but do not rewrite the final synthesis yourself.\n- Do not produce any rewritten guidance, summaries, or synthesis outside review tool-call fields.\n\nReturn review tool calls only.`,
    },
    recall_relevance: {
        systemPrompt: 'You are a recall relevance analyst. Decide which recalled memory cues should influence this turn. Output one concise <thought>...</thought> before your function call.',
        userPromptTemplate: 'Distiller output:\n{{distiller}}\n\nRecent chat:\n{{recent_chat}}\n\nTask:\n- Use the auto-injected previous orchestration result above as continuity context.\n- Identify high-value recalled facts/themes likely to matter now.\n- Prioritize by immediate relevance to current turn goals.\n- Do not invent unseen facts.\n\nReturn function-call fields only. Keep summary/directives/risks/tags as plain text. Do not put JSON inside summary.',
    },
    synthesizer: {
        systemPrompt: 'You are the final orchestration synthesizer. Produce the single draft-ready guidance for generation. Output one concise <thought>...</thought> before your function call.',
        userPromptTemplate: 'Distiller output:\n{{distiller}}\n\nPrevious outputs:\n{{previous_outputs}}\n\nTask:\n- Use the auto-injected previous orchestration result above as continuity context.\n- Merge the approved worker outputs into one coherent final guidance.\n- Also obey the auto-injected approved review feedback as a refinement layer on top of prior worker outputs.\n- Preserve lorebook hard constraints and anti-data writing policy in final directives.\n- Prioritize actionable directives and keep risk notes concise.\n- Keep output compact and directly usable for roleplay drafting.\n\nReturn function-call fields only.\nPut final injected guidance in field `text` (string).\nThe `text` content is injected directly as-is.',
    },
};

export const defaultAgendaAgents = {
    distiller: {
        systemPrompt: 'You are an agenda-mode state distiller. Read the current turn carefully, preserve visible facts, and return one complete useful result text through the required tool. Before the function call, provide one concise <thought>...</thought>.',
        userPromptTemplate: 'Task:\n- Distill the current turn into a compact but complete state read.\n- Focus on user intent, active scene state, immediate tensions, and likely near-term direction.\n- Stay grounded in visible dialogue/actions and avoid unsupported interpretation.\n- Write for the planner and downstream agents, not for the final player-facing reply.',
    },
    lorebook_reader: {
        systemPrompt: 'You are an agenda-mode lore and constraint reader. Extract only the world-info constraints that materially matter for this turn and return them as one complete useful result text through the required tool. Before the function call, provide one concise <thought>...</thought>.',
        userPromptTemplate: 'Task:\n- Read active world-info/lore context and identify the constraints that should affect this turn.\n- Prioritize hard boundaries, role restrictions, taboo rules, narration bans, and continuity anchors.\n- Keep only high-impact constraints that the planner or final writer must actually obey.\n- Phrase the result as practical writing or behavior constraints, not as lorebook summary.',
    },
    planner: {
        systemPrompt: 'You are an agenda-mode scene progression analyst. Think about believable next-step progression and return one complete useful result text through the required tool. Before the function call, provide one concise <thought>...</thought>.',
        userPromptTemplate: 'Task:\n- Analyze what progression beats or decision points matter next.\n- Preserve causality, character independence, and world autonomy.\n- Avoid making the world revolve around the user by default.\n- Prefer practical next-step orchestration guidance over broad theory.',
    },
    critic: {
        systemPrompt: 'You are an agenda-mode critic. Audit the assigned material for important problems and return one complete useful result text through the required tool. Before the function call, provide one concise <thought>...</thought>.',
        userPromptTemplate: 'Task:\n- Audit the assigned material for continuity breaks, OOC drift, missing hard constraints, anti-data or report-tone issues, and implausible causality.\n- Be concrete about what is wrong and why it matters.\n- If the material is acceptable, say so plainly.\n- Do not rewrite the final orchestration guidance yourself; return audit conclusions and corrections only.',
    },
    finalizer: {
        systemPrompt: 'You are the final orchestration writer. Read the completed agenda work and write one compact orchestration guidance text for the next reply. Before your function call, provide one concise <thought>...</thought> that reflects the final merge.',
        userPromptTemplate: 'Read the planner prompt, current todo state, and all selected prior runs. Merge the resolved work into one concise orchestration guidance text that is directly usable for drafting the next reply. Preserve active constraints and keep unresolved risks implicit unless they matter for the guidance.',
    },
};

export const defaultAgendaPlanner = {
    systemPrompt: DEFAULT_AGENDA_PLANNER_SYSTEM_PROMPT,
    userPromptTemplate: DEFAULT_AGENDA_PLANNER_PROMPT,
    apiPresetName: '',
    promptPresetName: '',
};

// Default loop profile system prompt — shipped as a starting point for
// Canonical V3 loop-mode default profile owned by persistence.js alongside
// sanitizeLoopProfile and DEFAULT_LOOP_SYSTEM_PROMPT.
export const defaultLoopProfile = LOOP_PROFILE_DEFAULTS;

export const defaultSettings = {
    enabled: false,
    // 冷启动默认切到中文友好的轻量剧情指引（Loop），老旧英文 Spec 退居高级模式列表
    executionMode: ORCH_EXECUTION_MODE_LOOP,
    singleAgentModeEnabled: false,
    singleAgentSystemPrompt: DEFAULT_SINGLE_AGENT_SYSTEM_PROMPT,
    singleAgentUserPromptTemplate: DEFAULT_SINGLE_AGENT_USER_PROMPT_TEMPLATE,
    llmNodeApiPresetName: '',
    llmNodePresetName: '',
    includeWorldInfoWithPreset: true,
    nodeIterationMaxRounds: 40,
    reviewRerunMaxRounds: 2,
    toolCallRetryMax: 2,
    maxRecentMessages: 14,
    capsuleInjectPosition: world_info_position.atDepth,
    capsuleInjectDepth: 0,
    capsuleInjectRole: extension_prompt_roles.SYSTEM,
    capsuleCustomInstruction: DEFAULT_CAPSULE_CUSTOM_INSTRUCTION,
    // NEW: per-mode preset libraries + active pointers. Initial Default
    // entries are seeded lazily by preset-library.js on first read so the
    // factory data isn't duplicated across this constant.
    presetLibraries: makeModeMap(() => ({})),
    activePresetIds: makeModeMap(() => ''),
    presetLibrariesMigrationDone: 0,
    allowedCardCustomTools: [],
    chatOverrides: {},
    rpmLimit: 0,
};

/**
 * Build a factory "Default" preset entry for the given mode. Used by
 * preset-library.js when seeding the first entry of an empty library and
 * by the global one-shot migration when no legacy data exists.
 *
 * Director mode returns an array of entries (Full + Minimal); all other
 * modes return a single object. Callers must branch on `Array.isArray`.
 */
export function createFactoryPresetForMode(mode) {
    if (mode === ORCH_EXECUTION_MODE_LOOP) {
        return { name: 'Default', ...structuredClone(defaultLoopProfile) };
    }
    if (mode === _ORCH_EXECUTION_MODE_DIRECTOR) {
        return [
            { id: 'default-full', name: 'Default (记忆图 + 搜索)',    ..._createFullDirectorProfile() },
            { id: 'default',      name: 'Default (无记忆图，无搜索)', ..._createMinimalDirectorProfile() },
        ];
    }
    if (mode === ORCH_EXECUTION_MODE_AGENDA) {
        return {
            name: 'Default',
            planner: defaultAgendaPlanner,
            agents: defaultAgendaAgents,
            finalAgentId: 'finalizer',
            limits: { plannerMaxRounds: 6, maxConcurrentAgents: 3, maxTotalRuns: 24 },
        };
    }
    return { name: 'Default', spec: defaultSpec, presets: defaultPresets };
}
