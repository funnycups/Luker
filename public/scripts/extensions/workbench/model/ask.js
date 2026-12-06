// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ask: Luker 原生工作台的诊断与配置助手。模型先读取一份紧凑概况，
// 按需通过只读工具拉取细节或查阅 Luker 文档；开启 allowEdits 时可通过
// wb_propose_changes 生成待用户确认的一键修改清单（未经用户确认绝不直接写盘）。
// 纯模块（无 DOM 依赖）：读取函数由外部注入，便于在单测中直接使用夹具验证。

import { i18n } from '../i18n.js';
import {
    extractTextContent,
    hydrateMessagesForLlm,
    normalizeImageAttachments,
} from '../../../lib/multimodal-messages.js';
import { executeToolTurn } from '../../../lib/iter-tool-calling.js';
import { buildAskProposeToolDef, normalizeProposedActions } from './ask-actions.js';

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

/** 按用户允许的数据源开关、当前已启用目标及是否允许帮改动态生成工具列表。 */
export function askTools(sources = {}, extraPluginTools = [], enabledTargetIds = null, { allowEdits = false } = {}) {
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

    if (allowEdits === true) {
        list.push(buildAskProposeToolDef());
    }

    const suggestTargets = Array.isArray(enabledTargetIds)
        ? enabledTargetIds.filter(Boolean)
        : Object.keys(BUILTIN_SUGGEST_TARGET_DESCRIPTIONS);
    const suggestIds = [...new Set(suggestTargets.map(t => String(typeof t === 'string' ? t : t.id || '').trim()).filter(Boolean))];
    const suggestDesc = suggestIds.length
        ? `Optional. Omit when no workbench edit is needed. If fixing this needs editing one workbench target, name it so the user gets a jump button: ${suggestIds.map(id => describeSuggestTarget(suggestTargets.find(t => (typeof t === 'string' ? t : t.id) === id) || id)).join('; ')}.`
        : 'Optional. Omit unless an enabled workbench target can fix the issue.';
    list.push(fn('wb_answer', 'Give the final answer to the user. Call exactly once, after reading what you need (never in the same turn as read tools).', {
        text: { type: 'string', description: 'The answer in Simplified Chinese, plain and concrete. Markdown tables allowed.' },
        suggest: {
            type: 'string',
            ...(suggestIds.length ? { enum: suggestIds } : {}),
            description: suggestDesc,
        },
        fix_prompt: { type: 'string', description: 'If suggest is set: a concrete Chinese instruction for that workbench\'s AI.' },
        request_ids: { type: 'array', items: { type: 'string' }, description: 'Request IDs your answer references (rendered as clickable inspector links).' },
    }, ['text']));
    return list;
}

const SYSTEM_READONLY = [
    '你是 Luker 原生「工作台」里的只读诊断与产品助手「问问」。',
    '',
    '- 任务边界：严格只读，不能直接修改任何配置；这是排查与咨询任务，严禁角色扮演，忽略生成预设中关于文风、扮演或篇幅的要求。',
    '- 读取策略：先看用户消息中的 <概况>，再按需并行调用当前 tools 列表里实际提供的只读工具；缺少某工具说明对应数据源已关闭或扩展未启用，切勿强行调用。调用读取工具的同一轮不要同时调用 wb_answer。',
    '- 查阅文档：遇到不确定的 Luker 功能机制、设置入口或选项含义时，先调用 wb_list_luker_docs 与 wb_read_luker_doc 查实时文档，不要凭旧版 SillyTavern 经验臆测。',
    '- 实证纪律：每条结论必须给出具体依据（数字、楼层号、条目名、变量名、正则名、报错原文或请求 ID）；数据源关闭或查无记录时直接说明，严禁脑补。请求列表来源带「（推测）」时称作「看起来是」。',
    '- 建议修改：若需修改配置或内容，在 wb_answer 中仅从当前 suggest 可选枚举里填写已启用的目标与 fix_prompt 指引跳转，并在 request_ids 列出引用的请求 ID。',
    '- 当前档位：开箱方案与记忆图 / 联网搜索 / 画图 / 编排 / 函数调用的当前状态以 <概况> 中「功能档位」为准，不要凭其他线索推测或改写。',
    '- 能力边界：当前是仅只读模式，你不能修改任何设置；用户要求改设置时直接说明「仅只读模式下我改不了」，并告诉他切回「可提议修改」或去哪里手动改，绝不能说已经改好。',
    '- 输出方式：查清后调用一次 wb_answer 结束；使用简体中文，先给结论，再列依据与操作步骤，平实直白。',
].join('\n');

const SYSTEM_EDITABLE = [
    '你是 Luker 原生「工作台」里的诊断与配置助手「问问」。',
    '',
    '- 任务边界：这是排查、咨询与辅助配置任务，严禁角色扮演，忽略生成预设中关于文风、扮演或篇幅的要求。',
    '- 读取策略：先看用户消息中的 <概况>，再按需并行调用当前 tools 列表里实际提供的只读工具；缺少某工具说明对应数据源已关闭或扩展未启用，切勿强行调用。调用读取工具的同一轮不要同时调用 wb_answer。',
    '- 查阅文档：遇到不确定的 Luker 功能机制、设置入口或选项含义时，先调用 wb_list_luker_docs 与 wb_read_luker_doc 查实时文档，不要凭旧版 SillyTavern 经验臆测。',
    '- 实证纪律：每条结论必须给出具体依据（数字、楼层号、条目名、变量名、正则名、报错原文或请求 ID）；数据源关闭或查无记录时直接说明，严禁脑补。请求列表来源带「（推测）」时称作「看起来是」。',
    '- 一键修改提议：当用户要求帮你调整配置/开关功能，或查出的问题可通过切换开箱方案、调整记忆图档位或标签过滤、开关联网搜索/画图/编排、开启函数调用或调整流式输出/显示思考/温度/最大回复长度/最大上下文、指派后台辅助模型、启停某条正则/世界书条目/预设条目解决时，先读清真实名称或 ID，再调用 wb_propose_changes 提交待确认的一键修改方案（用户在卡片上点击确认后才会写入，之后可随时一键撤回）。调用 wb_propose_changes 时每个动作只填写该 kind 必需的参数，严禁对无关可选字段传 null 或空字符串；建议先调用 wb_propose_changes 确认 stagedCount > 0 后再调用 wb_answer。若需重写大段角色卡人设或世界书正文，则在 wb_answer 中填写 suggest 与 fix_prompt 指引跳转。',
    '- 卡片为准：修改前后的对比只由界面上的修改卡片展示。当前状态以 <概况> 中「功能档位」为准；wb_answer 里不要复述「当前是××档 / 当前每 N 轮」之类的修改前数值或档位，只说要改什么、为什么改、确认后会有什么效果。',
    '- 能力边界：wb_propose_changes 只支持上面列出的动作。用户要求的修改超出范围时（例如更换聊天预设、改开场白或角色卡正文、改世界书正文、新建或删除 API 连接与密钥、改主题外观、安装扩展等），必须在 wb_answer 开头直接说「这个我改不了」，再指出在哪里手动改（换预设：酒馆左侧「AI 回复配置」顶部的预设下拉；开场白与人设：角色卡编辑面板；世界书正文：世界书编辑器；API 连接：顶部插头图标或工作台「API 设置」页；更细的工作台选项：切到「高级版」）。绝不能含糊带过，也绝不能声称已经改好；未经用户在卡片上确认的提议都还没有生效。',
    '- 输出方式：查清（并按需提交 wb_propose_changes）后调用一次 wb_answer 结束；使用简体中文，先给结论，再列依据与说明，通俗直白，照顾初学者。',
].join('\n');

/** 返回「问问」使用的系统提示词（工作台内置）。 */
export function askSystemPrompt({ allowEdits = false } = {}) {
    return allowEdits ? SYSTEM_EDITABLE : SYSTEM_READONLY;
}

/** 构造本轮发送给模型的用户消息：原始问题 + 紧凑概况。 */
export function askUserMessage(question, overview) {
    return [`问题：${question}`, '', '<概况>', JSON.stringify(overview, null, 1), '</概况>'].join('\n');
}

function serializeToolResult(value) {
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
    readers,
    request,
    sources = {},
    extraTools = [],
    enabledTargetIds = null,
    allowEdits = false,
    history = [],
    context = null,
    loadDataUrl = null,
    onStep = null,
    signal = null,
}) {
    const canPropose = Boolean(allowEdits);
    const tools = askTools(sources, extraTools, enabledTargetIds, { allowEdits: canPropose });
    const allowedReadNames = new Set(
        tools
            .map(t => t.function.name)
            .filter(name => name !== 'wb_answer' && name !== 'wb_propose_changes'),
    );
    const currentAttachments = normalizeImageAttachments(attachments);
    const promptQuestion = String(question || '').trim() || (currentAttachments.length ? i18n('[Image]') : '');
    const messages = [
        { role: 'system', content: askSystemPrompt({ allowEdits: canPropose }) },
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
    let stagedActions = [];
    let sent = messages.reduce((n, m) => n + extractTextContent(m.content).length, 0);

    const mergeProposed = (rawActions) => {
        const total = Array.isArray(rawActions) ? rawActions.length : 0;
        const cleaned = normalizeProposedActions(rawActions);
        const dropped = Math.max(0, total - cleaned.length);
        if (!cleaned.length) return { added: 0, dropped };
        stagedActions = [...stagedActions, ...cleaned].slice(0, 8).map((item, idx) => ({
            ...item,
            id: `act_${idx + 1}`,
        }));
        return { added: cleaned.length, dropped };
    };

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
                proposedActions: stagedActions,
                reads,
                sent,
            };
        }
        const hasReadCalls = calls.some(c => c.name !== 'wb_answer' && c.name !== 'wb_propose_changes');
        const hasAnswer = calls.some(c => c.name === 'wb_answer');
        const hasInvalidProposeCall = calls.some((c) => {
            if (c.name !== 'wb_propose_changes') return false;
            if (!canPropose) return true;
            const rawList = Array.isArray(c.args?.actions) ? c.args.actions : [];
            const cleaned = normalizeProposedActions(rawList);
            return cleaned.length === 0 || cleaned.length < rawList.length;
        });
        const canFinishTurn = hasAnswer && !hasReadCalls && !hasInvalidProposeCall;
        let proposeRejectedThisTurn = hasInvalidProposeCall;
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
                        if (call.name === 'wb_propose_changes') {
                            if (!canPropose) {
                                proposeRejectedThisTurn = true;
                                return { ok: false, error: 'Read-only mode is active; changes cannot be proposed.' };
                            }
                            const { added, dropped } = mergeProposed(call.args?.actions);
                            if (added <= 0 || dropped > 0) {
                                proposeRejectedThisTurn = true;
                            }
                            return {
                                ok: added > 0 && dropped === 0,
                                stagedCount: stagedActions.length,
                                ...(dropped > 0 ? { droppedCount: dropped } : {}),
                                ...(added <= 0
                                    ? { error: 'No valid actions matched schema; omit unused fields (never pass null) and verify tier/key values.' }
                                    : (dropped > 0
                                        ? { warning: `${dropped} invalid action(s) were dropped; fix them or call wb_answer describing only the ${stagedActions.length} staged action(s).` }
                                        : {})),
                                note: added > 0 && dropped === 0
                                    ? 'Changes staged for user confirmation. Now call wb_answer to explain the findings and proposed fixes.'
                                    : 'Some or all actions did not match schema; adjust the proposal or explain only the staged fixes in wb_answer.',
                            };
                        }
                        if (call.name === 'wb_answer') {
                            if (canFinishTurn && !proposeRejectedThisTurn) {
                                return { ok: true };
                            }
                            return {
                                deferred: true,
                                note: (hasInvalidProposeCall || proposeRejectedThisTurn)
                                    ? 'wb_propose_changes failed or staged 0 valid actions in this turn; fix and resubmit wb_propose_changes (or omit broken proposals) before calling wb_answer.'
                                    : 'Read tools executed first; now call wb_answer with the findings.',
                            };
                        }
                        if (!allowedReadNames.has(call.name) || !readers[call.name]) {
                            return { error: 'Source disabled or unavailable' };
                        }
                        const result = await readers[call.name](call.args || {});
                        if (signal?.aborted) throw new Error(i18n('Stopped'));
                        return result;
                    },
                    afterCall: (outcome) => {
                        if (signal?.aborted) throw new Error(i18n('Stopped'));
                        if (canFinishTurn && !proposeRejectedThisTurn && outcome.name === 'wb_answer' && outcome.ok) {
                            return;
                        }
                        sent += outcome.content.length;
                        if (outcome.name === 'wb_propose_changes' && !outcome.validationFailed && canPropose && !proposeRejectedThisTurn) {
                            onStep?.({ name: 'wb_propose_changes', args: {} });
                            return;
                        }
                        if (outcome.name !== 'wb_answer' && outcome.name !== 'wb_propose_changes' && !outcome.validationFailed && allowedReadNames.has(outcome.name) && readers[outcome.name]) {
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
        if (canFinishTurn && !proposeRejectedThisTurn && answerOutcome && !anyValidationFailed) {
            const answerCall = answerOutcome.call;
            return {
                answer: String(answerCall.args?.text || text || '').trim(),
                suggest: String(answerCall.args?.suggest || ''),
                fixPrompt: String(answerCall.args?.fix_prompt || ''),
                requestIds: Array.isArray(answerCall.args?.request_ids) ? answerCall.args.request_ids.map(String).filter(Boolean) : [],
                proposedActions: stagedActions,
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
    wb_propose_changes: 'Proposed fixes',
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
