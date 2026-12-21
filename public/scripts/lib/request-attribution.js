// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Request-inspector entries -> who sent them, generation grouping, and concise
// request summaries. Pure.

export const REQUEST_SOURCE_HEADER = 'X-Luker-Request-Source';

const EXPLICIT_SOURCE_ATTRIBUTION = Object.freeze({
    'workbench-agent': Object.freeze({ kind: 'workbench', label: '工作台' }),
});

/**
 * Build the deterministic request-source header object when an explicit
 * source identifier is provided.
 * @param {string|null|undefined} requestSource
 * @returns {Record<string, string>}
 */
export function requestSourceHeaders(requestSource) {
    if (requestSource === undefined || requestSource === null) return {};
    if (typeof requestSource !== 'string') {
        throw new TypeError('Expected requestSource to be a string.');
    }
    const trimmed = requestSource.trim();
    if (!trimmed) return {};
    return { [REQUEST_SOURCE_HEADER]: trimmed };
}

const RULES = [
    // workbench Ask & connection test (must precede domain rules so Ask's own
    // system prompt and tool outputs mentioning orchestrator/search/image/memory
    // are not hijacked)
    {
        kind: 'workbench',
        label: '工作台',
        test: /你是 Luker 原生「工作台」.*助手「问问」|「工作台」插件的只读助手「问问」|这是连接测试。调用\s*wb_ok\b/,
    },
    // memory-graph
    { kind: 'memory', label: '记忆图 · 召回规划', test: /memory recall planner|recall_query_context|candidate_nodes/i },
    { kind: 'memory', label: '记忆图 · 提取', test: /dialogue_batch|memory (graph )?extract|extract(ion)? (batch|schema)|mg_upsert|luker_rpg_memory/i },
    { kind: 'memory', label: '记忆图 · 压缩', test: /rollup|summarize the (following|child)|compress(ion)? (rule|instruction)/i },
    // orchestrator / search / sd illustration & studio
    { kind: 'orch', label: '编排', test: /luker_orch|orchestrat|agenda_planner|\bdirector\b.*\bdispatch/i },
    { kind: 'search', label: '联网搜索', test: /search_tools|luker_web_search|luker_search_agent|web_search|search agent/i },
    { kind: 'image', label: 'AI 插图 / 画室', test: /\b(?:add_image_prompt|explore_characters|generate_image|search_character_sources|visit_character_page|fetch_reference_image|save_character_profile|stage_character_profile|read_character_profiles)\b|visualInspection/i },
    // iteration studios
    { kind: 'iterate', label: 'AI 迭代 · 记忆图配置', test: /mg_schema_|mg_config_|schema iteration|configuration-editor ai/i },
    { kind: 'iterate', label: 'AI 迭代 · 记忆图内容', test: /mg_graph_|graph-editor ai|graph revision/i },
    { kind: 'iterate', label: 'AI 迭代 · 预设', test: /cpa_|completion preset assistant/i },
    { kind: 'iterate', label: 'AI 迭代 · 世界书', test: /this session edits world books only|帮用户修改「(?:世界书|世界書|World book)」/i },
    { kind: 'iterate', label: 'AI 迭代 · 角色卡', test: /cea_|character editor assistant/i },
    { kind: 'iterate', label: 'AI 迭代 · 图像生成', test: /\bsd_(?:list|read|update|upsert|delete|create|remove|search|inspect|test|simulate)_|illustration_prompt/i },
    { kind: 'workbench', label: '工作台', test: /wb_(read|list|search|answer|ask|ok)|工作台/ },
];

function textOf(messages) {
    let out = '';
    for (const m of Array.isArray(messages) ? messages : []) {
        if (m?.role !== 'system' && out.length > 4000) break;
        const c = m?.content;
        if (typeof c === 'string') out += `\n${c.slice(0, 6000)}`;
        else if (Array.isArray(c)) out += `\n${c.map(p => (typeof p === 'string' ? p : p?.text || '')).join(' ').slice(0, 6000)}`;
    }
    return out;
}

/**
 * @param {object} entry inspector list item or detail (searchText / fullMessages)
 * @param {{ mainReplyIds?: Set<string> }} [hints] ids known to be the main reply
 * @returns {{ kind: string, label: string, source?: string, guessed: boolean }}
 */
export function attribute(entry, { mainReplyIds = null } = {}) {
    const explicitSource = typeof entry?.explicitSource === 'string' ? entry.explicitSource.trim() : '';
    if (explicitSource) {
        const mapped = EXPLICIT_SOURCE_ATTRIBUTION[explicitSource];
        if (mapped) {
            return { kind: mapped.kind, source: explicitSource, label: mapped.label, guessed: false };
        }
        return { kind: explicitSource, source: explicitSource, label: explicitSource, guessed: false };
    }
    if (mainReplyIds?.has(entry?.id)) return { kind: 'main', label: '主模型回复', guessed: false };
    if (entry?.type === 'image') return { kind: 'image', label: '生图', guessed: false };
    if (entry?.type === 'embedding') return { kind: 'embedding', label: '向量检索', guessed: false };
    const precomputed = entry?.attribution;
    if (precomputed && typeof precomputed === 'object'
        && typeof precomputed.kind === 'string' && precomputed.kind
        && typeof precomputed.label === 'string' && precomputed.label) {
        return {
            kind: precomputed.kind,
            ...(typeof precomputed.source === 'string' && precomputed.source ? { source: precomputed.source } : {}),
            label: precomputed.label,
            guessed: Boolean(precomputed.guessed),
        };
    }
    const text = `${entry?.searchText || ''}\n${textOf(entry?.fullMessages)}`;
    for (const r of RULES) if (r.test.test(text)) return { kind: r.kind, label: r.label, guessed: true };
    // Plain chat requests with many messages are almost always the main reply.
    if ((entry?.messageCount || 0) >= 6) return { kind: 'main', label: '主模型回复', guessed: true };
    return { kind: 'other', label: '其他', guessed: true };
}

/**
 * Groups requests that belong to one generation: everything within `gapMs`
 * of each other, newest group first.
 */
export function groupByGeneration(entries, gapMs = 90e3) {
    const sorted = [...(entries || [])].sort((a, b) => a.timestamp - b.timestamp);
    const groups = [];
    let cur = null;
    for (const e of sorted) {
        const end = (cur?.end ?? 0);
        if (!cur || e.timestamp - end > gapMs) {
            cur = { start: e.timestamp, end: e.timestamp + (e.durationMs || 0), items: [] };
            groups.push(cur);
        }
        cur.items.push(e);
        cur.end = Math.max(cur.end, e.timestamp + (e.durationMs || 0));
    }
    return groups.reverse();
}

/** Short, key-free view of one request for the AI. */
export function describeRequest(e, attr = attribute(e)) {
    return {
        id: e.id,
        source: attr.label + (attr.guessed ? '（推测）' : ''),
        time: new Date(e.timestamp).toLocaleTimeString('zh-CN', { hour12: false }),
        model: e.model || '',
        status: e.status === 'error' || e.error ? `失败${e.httpStatus ? ` ${e.httpStatus}` : ''}` : e.status === 'running' ? '进行中' : '完成',
        error: e.error ? String(e.error).slice(0, 400) : '',
        durationMs: e.durationMs ?? null,
        tokens: e.usage ? { prompt: e.usage.prompt_tokens ?? null, completion: e.usage.completion_tokens ?? null } : null,
        messages: e.messageCount ?? null,
        finish: e.finishReason || '',
    };
}
