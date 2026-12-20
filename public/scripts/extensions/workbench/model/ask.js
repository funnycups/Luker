// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ask: Luker 原生工作台的诊断与配置助手。模型先读取一份紧凑概况，
// 按需通过只读工具拉取细节或查阅 Luker 文档，并通过 wb_propose_* 工具
// 暂存待用户勾选确认的结构化修改提议（未经用户点击应用绝不直接写盘）。
// 纯模块（无 DOM 依赖）：读取函数由外部注入，便于在单测中直接使用夹具验证。

import { i18n } from '../i18n.js';
import {
    extractTextContent,
    hydrateMessagesForLlm,
    normalizeImageAttachments,
} from '../../../lib/multimodal-messages.js';
import { executeToolTurn } from '../../../lib/iter-tool-calling.js';
import { isToolResult } from '../../../lib/tool-result.js';
import {
    ASK_PROPOSAL_TOOL_NAMES,
    buildAskProposalTools,
    describeProposal,
    proposalDedupeKey,
    validateAndStageProposal,
} from './ask-proposals.js';

const fn = (name, description, properties = {}, required = []) => ({
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

function normalizeProviderTool(def) {
    if (!def || typeof def !== 'object') return null;
    if (def.type === 'function' && def.function?.name) return def;
    if (def.name) {
        if (def.parameters && (def.parameters.type === 'object' || def.parameters.properties)) {
            return {
                type: 'function',
                function: {
                    name: def.name,
                    description: def.description || '',
                    parameters: def.parameters,
                },
            };
        }
        return fn(def.name, def.description || '', def.properties || def.parameters || {}, def.required || []);
    }
    return null;
}

const BUILTIN_SUGGEST_TARGET_DESCRIPTIONS = {
    preset: 'preset = preset',
    card: 'card = character card',
    world: 'world = world book',
};

/** Suggest-target description: the target's own `suggestDescription`, else its id and label. */
function describeSuggestTarget(target) {
    if (!target) return '';
    if (typeof target === 'string') return BUILTIN_SUGGEST_TARGET_DESCRIPTIONS[target] || target;
    const own = typeof target.suggestDescription === 'function' ? target.suggestDescription() : target.suggestDescription;
    if (own) return `${target.id} = ${own}`;
    if (BUILTIN_SUGGEST_TARGET_DESCRIPTIONS[target.id]) return BUILTIN_SUGGEST_TARGET_DESCRIPTIONS[target.id];
    const label = typeof target.label === 'function' ? target.label() : target.label;
    return label ? `${target.id} = ${label}` : String(target.id || '');
}

/** 按用户允许的数据源开关与当前注册状态动态生成 Ask 工具列表（含始终开启的 wb_propose_* 提议工具）。 */
export function askTools(sources = {}, extraPluginTools = [], enabledTargetIds = null, { registry = null, context = null } = {}) {
    const on = (key) => sources?.[key] !== false;
    const list = [];
    if (on('inspector')) {
        list.push(fn('wb_list_requests', 'List recent model/image/embedding requests (newest first) from Luker\'s request inspector: id, time, guessed source, model, status, duration, tokens. Call before wb_read_request.', {
            limit: { type: 'integer', description: 'Optional max number of newest requests to return.' },
            only_errors: { type: 'boolean', description: 'Only return failed requests.' },
        }));
        list.push(fn('wb_read_request', 'Read one request in detail: status, error, usage, messages, reply, optional reasoning and tools. For large main-chat prompts, pass tail_messages or message_index to narrow the response.', {
            id: { type: 'string', description: 'Request id from overview or wb_list_requests.' },
            part: { type: 'string', enum: ['messages', 'reply', 'both'], description: 'Default both.' },
            tail_messages: { type: 'integer', description: 'Only return the last N messages.' },
            message_index: { type: 'integer', description: 'Read one specific 0-based message index (ignores tail_messages).' },
            include_reasoning: { type: 'boolean', description: 'Include model reasoning/thinking if recorded.' },
            include_tools: { type: 'boolean', description: 'Include tool definitions sent with this request.' },
        }, ['id']));
    }
    if (on('frontLogs')) {
        list.push(fn('wb_read_frontend_logs', 'Read recent browser console logs captured by Luker.', {
            level: { type: 'string', enum: ['all', 'warn', 'error'] },
            search: { type: 'string', description: 'Only lines containing this text.' },
            limit: { type: 'integer', description: 'Optional max number of newest matching log lines to return.' },
        }));
    }
    if (on('serverLogs')) {
        list.push(fn('wb_read_server_logs', 'Read recent server console logs (may be unavailable without admin rights in multi-user mode).', {
            search: { type: 'string' },
            limit: { type: 'integer', description: 'Optional max number of newest matching log lines to return.' },
        }));
    }
    if (on('content')) {
        list.push(fn('wb_read_chat', 'Read chat messages by floor number (0 = first) or search floors by keyword. Respects the user\'s chat-floor window limit; response includes returnedRange and cappedBySetting.', {
            from: { type: 'integer', description: 'Start floor index (inclusive).' },
            to: { type: 'integer', description: 'End floor index (inclusive).' },
            search: { type: 'string', description: 'Case-insensitive keyword to locate matching floors in the current chat.' },
        }));
        list.push(fn('wb_read_character', 'Read the current character card fields (description, personality, scenario, first_mes, mes_example, creator_notes, system_prompt, post_history_instructions, world).', {
            fields: { type: 'array', items: { type: 'string' } },
        }));
        list.push(fn('wb_read_world_info', 'Search or list entries in the world info / lorebooks bound to this chat (global, character main/aux, chat, preset-bound).', {
            search: { type: 'string', description: 'Text to look for in keys, title, or content. Empty = list entry metadata without full content.' },
            book: { type: 'string', description: 'Optional world book name filter.' },
            only_enabled: { type: 'boolean', description: 'Only include enabled entries.' },
            offset: { type: 'integer', description: 'Skip the first N matched entries for pagination.' },
            limit: { type: 'integer', description: 'Optional max number of matched entries to return.' },
        }));
        list.push(fn('wb_read_world_info_trace', 'Read Luker\'s World Info activation trace for the current chat: which entries activated or stayed inactive in the latest scan, matched keywords, scan depth, and activation reason.', {
            search: { type: 'string', description: 'Filter by world book name, entry title, keyword, or uid.' },
            only_activated: { type: 'boolean', description: 'Only return entries activated in the latest scan.' },
            limit: { type: 'integer', description: 'Optional max number of entries to return.' },
        }));
        list.push(fn('wb_read_preset', 'Read the current chat-completion preset: prompt entries in order, full generation/reasoning/function-calling settings, and preset-bound world books.', {
            entry: { type: 'string', description: 'Name or identifier (supports fuzzy match) of one entry to read in full. Empty = list all entries metadata and settings.' },
        }));
        list.push(fn('wb_read_last_prompt', 'Token breakdown of the last prompt Luker built (preset / character / world info / memory graph / other injections / chat).'));
        list.push(fn('wb_read_variables', 'Read current chat local variables, optional global variables, and recent per-floor variable operations (extra.var_ops from Luker\'s Variable Op Log).', {
            search: { type: 'string', description: 'Filter variable names or op keys containing this text.' },
            include_global: { type: 'boolean', description: 'Also include global variables (default false).' },
            op_floors: { type: 'integer', description: 'Optional max number of recent floors with variable ops to inspect.' },
        }));
        list.push(fn('wb_read_regex', 'Read regex scripts active in Luker (global, character-scoped, preset-scoped, and plugin-registered regex providers) to diagnose swallowed text, broken formatting, or status bar issues.', {
            id: { type: 'string', description: 'Optional script id to read one specific script (ignores only_enabled).' },
            scope: { type: 'string', enum: ['all', 'global', 'character', 'preset', 'plugin'], description: 'Default all.' },
            search: { type: 'string', description: 'Filter by script name or regex pattern.' },
            only_enabled: { type: 'boolean', description: 'Default true (ignored when id is set).' },
        }));
        list.push(fn('wb_read_connections', 'Read redacted API connection profiles, active connection, main source, and Workbench Ask AI target.'));
        list.push(fn('wb_read_skills', 'Read Skills inventory across global, preset, orchestrator-preset, and character scopes.'));
    }
    if (on('plugins')) {
        for (const extra of Array.isArray(extraPluginTools) ? extraPluginTools : []) {
            const tool = normalizeProviderTool(extra);
            if (tool) list.push(tool);
        }
        list.push(fn('wb_read_luker_env', 'Read redacted Luker runtime environment & extension states: installed/enabled extensions, Hook Order, registered feature settings (redacted), and Sync status.', {
            part: {
                type: 'string',
                enum: ['summary', 'extensions', 'features', 'sync'],
                description: 'Section to inspect. Default summary.',
            },
        }));
        list.push(fn('wb_read_suggestions', 'The workbench\'s current local rule-check suggestions with the numbers behind them.'));
    }
    list.push(fn('wb_list_luker_docs', 'List Luker\'s built-in documentation markdown paths (/api/docs/list). Call this whenever unsure how a Luker feature works, where a setting lives, or what an option does. English paths are returned by default; pass filter to narrow by path substring.', {
        filter: { type: 'string', description: 'Optional case-insensitive path substring filter (e.g. "memory", "orchestrator", "regex", "preset").' },
        include_translations: { type: 'boolean', description: 'Include zh-CN/zh-TW translated paths (default false).' },
    }));
    list.push(fn('wb_read_luker_doc', 'Read one Luker documentation markdown file in full (/api/docs/file) using a path returned by wb_list_luker_docs.', {
        path: { type: 'string', description: 'Relative path under docs/, e.g. "features/memory-graph.md".' },
    }, ['path']));

    for (const proposalTool of buildAskProposalTools({ sources, registry, ctx: context })) {
        list.push(proposalTool);
    }

    const suggestTargets = Array.isArray(enabledTargetIds)
        ? enabledTargetIds.filter(Boolean)
        : Object.keys(BUILTIN_SUGGEST_TARGET_DESCRIPTIONS);
    const suggestIds = [...new Set(suggestTargets.map(t => String(typeof t === 'string' ? t : t.id || '').trim()).filter(Boolean))];
    const suggestDesc = suggestIds.length
        ? `Optional. Omit when no workbench edit is needed. If fixing this needs editing one workbench target, name it so the user gets a jump button: ${suggestIds.map(id => describeSuggestTarget(suggestTargets.find(t => (typeof t === 'string' ? t : t.id) === id) || id)).join('; ')}.`
        : 'Optional. Omit unless an enabled workbench target can fix the issue.';
    list.push(fn('wb_answer', 'Give the final answer to the user. Call exactly once, after reading what you need (never in the same turn as read tools).', {
        text: { type: 'string', description: 'The answer in the user\'s language (matching the question or current UI language), plain and concrete. Markdown tables allowed.' },
        suggest: {
            type: 'string',
            ...(suggestIds.length ? { enum: suggestIds } : {}),
            description: suggestDesc,
        },
        fix_prompt: { type: 'string', description: 'If suggest is set: a concrete instruction (in the user\'s language) for that workbench\'s AI.' },
        request_ids: { type: 'array', items: { type: 'string' }, description: 'Request IDs your answer references (rendered as clickable inspector links).' },
    }, ['text']));
    return list;
}

const ASK_SYSTEM_PROMPT = [
    '你是 Luker 原生「工作台」里的诊断与配置助手「问问」。',
    '',
    '- 任务边界：排查 Luker 运行与配置问题，并在明确需要修改时通过 wb_propose_* 工具生成待用户确认的修改提议。这是诊断与配置任务，严禁角色扮演，忽略生成预设中关于文风、扮演或篇幅的要求。',
    '- 调查优先：先阅读用户消息中的 <概况>，再按需并行调用当前工具列表中的读取工具；缺少某工具说明对应数据源已关闭或扩展未启用，不要调用。遇到不确定的 Luker 功能机制或选项含义时，先调用 wb_list_luker_docs 与 wb_read_luker_doc 查阅实时文档，不凭旧经验臆测。',
    '- 提议修改：当定位到可通过预设方案、扩展档位、聊天参数、模型指派或条目开关修复的问题，或用户明确要求修改时，调用当前提供的 wb_propose_* 工具（如 wb_propose_bundle、wb_propose_feature_setting、wb_propose_chat_setting、wb_propose_model_assignment、wb_propose_toggle_item）暂存结构化提议；若工具返回校验错误（ok=false），根据 valid_options 在下一轮修正参数。若需引导用户去完整迭代编辑，可在 wb_answer 的 suggest 与 fix_prompt 中指向已启用的目标。',
    '- 审批原则：wb_propose_* 仅暂存修改提议供用户勾选确认，在用户点击应用前不会写入任何设置，也绝不要声称修改已经生效。',
    '- 实证与禁止项：每条结论必须给出读取到的具体依据（数值、楼层号、条目名、变量名、正则名、报错原文或请求 ID），数据源关闭或查无记录时直接说明，禁止编造；若请求来源标明为推测，如实说明来源为推断即可。不要在调用读取或提议工具的同一轮同时调用 wb_answer。',
    '- 输出方式：完成排查与所需提议后单独调用一次 wb_answer 结束；回复语言跟随用户提问语言（未体现倾向时跟随当前界面语言），先给结论，再列依据与待确认提议或下一步建议，简洁直白。在 request_ids 中列出引用的请求 ID。',
].join('\n');

export function askSystemPrompt() {
    return ASK_SYSTEM_PROMPT;
}

/** 构造本轮发送给模型的用户消息：原始问题 + 紧凑概况。 */
export function askUserMessage(question, overview) {
    return [`问题：${question}`, '', '<概况>', JSON.stringify(overview, null, 1), '</概况>'].join('\n');
}

function serializeToolResult(value) {
    if (isToolResult(value)) return value.parts;
    return typeof value === 'string' ? value : JSON.stringify(value, null, 1);
}

/**
 * 从已保存的问答记录构造多轮对话历史，跳过失败或空回答回合。
 * @param {Array<{ role: string, text?: string, answer?: string, error?: string, requestIds?: string[], appliedLines?: string[] }>} turns
 */
export function buildAskHistory(turns, { undoneHistoryIds = null } = {}) {
    const out = [];
    const list = Array.isArray(turns) ? turns : [];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t) continue;
        if (t.role === 'user') {
            const text = String(t.text || '').trim();
            const attachments = normalizeImageAttachments(t.attachments);
            if (!text && !attachments.length) continue;
            const next = list[i + 1];
            if (next && next.role !== 'user' && (next.error || !String(next.answer || '').trim())) {
                i++;
                continue;
            }
            if (!next) continue;
            out.push({
                role: 'user',
                content: text,
                ...(attachments.length ? { attachments } : {}),
            });
        } else {
            const answer = String(t.answer || '').trim();
            if (t.error || !answer) continue;
            const reqIds = Array.isArray(t.requestIds) ? t.requestIds.map(String).filter(Boolean) : [];
            const undone = Boolean(t.appliedHistoryId && undoneHistoryIds?.has?.(t.appliedHistoryId));
            const appliedNote = !undone && Array.isArray(t.appliedLines) && t.appliedLines.length
                ? `\n（已确认应用修改：${t.appliedLines.join('；')}）`
                : '';
            const reqNote = reqIds.length ? `\n（关联请求 ID：${reqIds.join(', ')}）` : '';
            out.push({ role: 'assistant', content: `${answer}${appliedNote}${reqNote}` });
        }
    }
    return out;
}

/**
 * 执行一次完整的「问问」多轮工具调用，直到模型调用 wb_answer、直接输出文本或用户中止。
 */
export async function runAsk({
    question,
    attachments = [],
    overview,
    readers = {},
    request,
    sources = {},
    extraTools = [],
    enabledTargetIds = null,
    history = [],
    context = null,
    registry = null,
    loadDataUrl = null,
    onStep = null,
    signal = null,
}) {
    const tools = askTools(sources, extraTools, enabledTargetIds, { registry, context });
    const proposalToolNames = new Set(ASK_PROPOSAL_TOOL_NAMES);
    const allowedProposalNames = new Set(
        tools
            .map(t => t.function.name)
            .filter(name => proposalToolNames.has(name)),
    );
    const allowedReadNames = new Set(
        tools
            .map(t => t.function.name)
            .filter(name => name !== 'wb_answer' && !proposalToolNames.has(name)),
    );
    const currentAttachments = normalizeImageAttachments(attachments);
    const promptQuestion = String(question || '').trim() || (currentAttachments.length ? i18n('[Image]') : '');
    const messages = [
        { role: 'system', content: askSystemPrompt() },
        ...history,
        {
            role: 'user',
            content: askUserMessage(promptQuestion, overview),
            ...(currentAttachments.length ? { attachments: currentAttachments } : {}),
        },
    ];
    const hasAttachments = messages.some(m => Array.isArray(m?.attachments) && m.attachments.length > 0);
    const imageCache = new Map();
    const reads = [];
    const proposedActions = [];
    let sent = messages.reduce((n, m) => n + extractTextContent(m.content).length, 0);

    while (true) {
        if (signal?.aborted) throw new Error(i18n('Stopped'));
        const outbound = hasAttachments
            ? await hydrateMessagesForLlm(messages, {
                context,
                loadDataUrl,
                cache: imageCache,
                signal,
            })
            : messages;
        const resp = await request(outbound, tools);
        if (signal?.aborted) throw new Error(i18n('Stopped'));
        const text = String(resp?.text ?? resp?.assistantText ?? '');
        const calls = Array.isArray(resp?.calls)
            ? resp.calls
            : (Array.isArray(resp?.toolCalls) ? resp.toolCalls : []);
        if (!calls.length) {
            return {
                answer: text || i18n('(The AI gave no answer)'),
                suggest: '',
                fixPrompt: '',
                requestIds: [],
                proposedActions,
                reads,
                sent,
            };
        }
        const hasNonAnswerCalls = calls.some(c => c.name !== 'wb_answer');
        const hasAnswer = calls.some(c => c.name === 'wb_answer');
        const canFinishTurn = hasAnswer && !hasNonAnswerCalls;
        let executedTurn;
        try {
            executedTurn = await executeToolTurn(
                { ...resp, assistantText: text, toolCalls: calls },
                {
                    tools,
                    serializeResult: serializeToolResult,
                    abortSignal: signal,
                    beforeCall: () => {
                        if (signal?.aborted) throw new Error(i18n('Stopped'));
                    },
                    execute: async (call) => {
                        if (call.name === 'wb_answer') {
                            if (canFinishTurn) {
                                return { ok: true };
                            }
                            return {
                                deferred: true,
                                note: 'Read and proposal tools executed first; now call wb_answer with the findings.',
                            };
                        }
                        if (proposalToolNames.has(call.name)) {
                            if (!allowedProposalNames.has(call.name)) {
                                return { ok: false, code: 'unavailable', error: 'Source disabled or unavailable' };
                            }
                            const staged = await validateAndStageProposal(call.name, call.args || {}, {
                                ctx: context,
                                registry,
                            });
                            if (signal?.aborted) throw new Error(i18n('Stopped'));
                            if (!staged?.ok) {
                                return staged;
                            }
                            const proposal = staged.proposal;
                            const dedupeKey = proposalDedupeKey(proposal);
                            const existingIdx = dedupeKey
                                ? proposedActions.findIndex(item => proposalDedupeKey(item) === dedupeKey)
                                : -1;
                            if (existingIdx >= 0) {
                                proposedActions[existingIdx] = proposal;
                            } else {
                                proposedActions.push(proposal);
                            }
                            const desc = describeProposal(proposal, { ctx: context, registry });
                            return {
                                ok: true,
                                proposal_id: proposal.id,
                                summary: desc.title,
                                before: desc.before,
                                after: desc.after,
                                ...(desc.note ? { note: desc.note } : {}),
                            };
                        }
                        if (!allowedReadNames.has(call.name) || !readers?.[call.name]) {
                            return { error: 'Source disabled or unavailable' };
                        }
                        const result = await readers[call.name](call.args || {});
                        if (signal?.aborted) throw new Error(i18n('Stopped'));
                        return result;
                    },
                    afterCall: (outcome) => {
                        if (signal?.aborted) throw new Error(i18n('Stopped'));
                        if (canFinishTurn && outcome.name === 'wb_answer' && outcome.ok) {
                            return;
                        }
                        sent += outcome.content.length;
                        const isRead = allowedReadNames.has(outcome.name) && Boolean(readers?.[outcome.name]);
                        const isProposal = allowedProposalNames.has(outcome.name);
                        if (outcome.name !== 'wb_answer' && !outcome.validationFailed && (isRead || isProposal)) {
                            reads.push({ name: outcome.name, args: outcome.call.args || {}, chars: outcome.content.length });
                            onStep?.({ name: outcome.name, args: outcome.call.args || {} });
                        }
                    },
                },
            );
        } catch (err) {
            if (signal?.aborted) throw new Error(i18n('Stopped'));
            throw err;
        }
        const anyValidationFailed = executedTurn.outcomes.some(o => o.validationFailed);
        const answerOutcome = executedTurn.outcomes.find(o => o.name === 'wb_answer' && o.ok);
        if (canFinishTurn && answerOutcome && !anyValidationFailed) {
            const answerCall = answerOutcome.call;
            return {
                answer: String(answerCall.args?.text || text || '').trim(),
                suggest: String(answerCall.args?.suggest || ''),
                fixPrompt: String(answerCall.args?.fix_prompt || ''),
                requestIds: Array.isArray(answerCall.args?.request_ids) ? answerCall.args.request_ids.map(String).filter(Boolean) : [],
                proposedActions,
                reads,
                sent,
            };
        }
        messages.push(executedTurn.assistantMessage, ...executedTurn.toolMessages);
    }
}

const READ_LABEL_KEYS = {
    wb_list_requests: 'Request list',
    wb_read_request: 'Request details',
    wb_read_frontend_logs: 'Frontend logs',
    wb_read_server_logs: 'Server logs',
    wb_read_chat: 'This chat',
    wb_read_character: 'Character card',
    wb_read_world_info: 'World book',
    wb_read_world_info_trace: 'World book trace',
    wb_read_preset: 'Preset',
    wb_read_last_prompt: 'Prompt breakdown',
    wb_read_variables: 'Variables',
    wb_read_regex: 'Regex scripts',
    wb_read_connections: 'Connection profile',
    wb_read_skills: 'Skills',
    wb_read_memory: 'Memory graph',
    wb_read_orch: 'Orchestration',
    wb_read_orchestrator: 'Orchestration',
    wb_read_sd: 'Image Generation',
    wb_read_luker_env: 'Luker environment',
    wb_read_suggestions: 'Suggestions',
    wb_list_luker_docs: 'Luker docs',
    wb_read_luker_doc: 'Luker docs',
    wb_propose_bundle: 'Propose scenario setup',
    wb_propose_feature_setting: 'Propose feature setting',
    wb_propose_chat_setting: 'Propose chat setting',
    wb_propose_model_assignment: 'Propose model assignment',
    wb_propose_toggle_item: 'Propose item toggle',
};

export function readLabel(name) {
    const key = READ_LABEL_KEYS[name];
    return key ? i18n(key) : String(name ?? '');
}

export function getReadLabels() {
    return Object.fromEntries(Object.entries(READ_LABEL_KEYS).map(([k, v]) => [k, i18n(v)]));
}

/** "Request list · Request details ×3 · Frontend logs" */
export function readsSummary(reads, extraLabels = null) {
    const counts = new Map();
    for (const r of reads || []) counts.set(r.name, (counts.get(r.name) || 0) + 1);
    return [...counts.entries()]
        .map(([name, n]) => `${extraLabels?.[name] || readLabel(name)}${n > 1 ? ` ×${n}` : ''}`)
        .join(' · ');
}
