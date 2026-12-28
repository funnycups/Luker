// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure, DOM-free state, URL, SSE list, fetch, and wire-message helpers for
 * the Request Inspector. Kept free of DOM and UI imports so both the browser
 * panel (`request-inspector-core.js`) and Node unit tests share one source of
 * truth.
 */

import { normalizeRequestId, normalizeWireTools } from './request-inspector-tools.js';
import { describeImagePart } from '../request-inspector-images.js';

const MODULE_NAME = 'RequestInspector';

/**
 * Build the list endpoint URL with optional URL-encoded search query.
 *
 * @param {string} [query='']
 * @returns {string}
 */
export function buildRequestInspectorListUrl(query = '') {
    const q = String(query || '').trim();
    return q
        ? `/api/request-inspector/list?q=${encodeURIComponent(q)}`
        : '/api/request-inspector/list';
}

/**
 * Build the detail endpoint URL for a validated request ID, or null if invalid.
 *
 * @param {any} id
 * @returns {string | null}
 */
export function buildRequestInspectorDetailUrl(id) {
    const safeId = normalizeRequestId(id);
    if (!safeId) return null;
    return `/api/request-inspector/${encodeURIComponent(safeId)}`;
}

/**
 * Build the JSON export download URL for a validated request ID, or null if invalid.
 *
 * @param {any} id
 * @returns {string | null}
 */
export function buildRequestInspectorExportUrl(id) {
    const safeId = normalizeRequestId(id);
    if (!safeId) return null;
    return `/api/request-inspector/${encodeURIComponent(safeId)}/export`;
}

/**
 * Build the request abort endpoint URL for a validated request ID, or null if invalid.
 *
 * @param {any} id
 * @returns {string | null}
 */
export function buildRequestInspectorAbortUrl(id) {
    const safeId = normalizeRequestId(id);
    if (!safeId) return null;
    return `/api/request-inspector/${encodeURIComponent(safeId)}/abort`;
}

/**
 * Filter inspector list items by request type (`all` | `chat` | `image` | `embedding`).
 *
 * @param {Array<object>} items
 * @param {string} [filter='all']
 * @returns {Array<object>}
 */
export function filterInspectorItems(items, filter = 'all') {
    const list = Array.isArray(items) ? items : [];
    return filter === 'all'
        ? list
        : list.filter(item => (item.type || 'chat') === filter);
}

/**
 * Merge a live SSE `upsert` summary into a request list without mutating the
 * input array, sorted newest-first by `timestamp`.
 *
 * @param {Array<object>} items
 * @param {object} summary
 * @returns {Array<object>}
 */
export function applySseUpsert(items, summary) {
    if (!summary || typeof summary !== 'object' || !summary.id) return items;
    const next = items.slice();
    const idx = next.findIndex(item => item.id === summary.id);
    if (idx !== -1) {
        next[idx] = summary;
    } else {
        next.unshift(summary);
    }
    next.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
    return next;
}

/**
 * Remove an evicted entry from a request list by `id` without mutating the
 * input array. Returns the original array reference when nothing was removed.
 *
 * @param {Array<object>} items
 * @param {string} id
 * @returns {Array<object>}
 */
export function applySseRemove(items, id) {
    if (!id) return items;
    const idx = items.findIndex(item => item.id === id);
    if (idx === -1) return items;
    const next = items.slice();
    next.splice(idx, 1);
    return next;
}

/**
 * Fetch a single request detail entry with strict ID validation and explicit
 * `ok` / `not_found` / `error` classification.
 *
 * @param {any} id
 * @param {{ fetchFn?: typeof fetch, logger?: Pick<Console, 'error'> }} [deps]
 * @returns {Promise<{ status: 'ok' | 'not_found' | 'error', detail: object | null, error: string }>}
 */
export async function fetchRequestInspectorDetail(id, { fetchFn = null, logger = console } = {}) {
    const url = buildRequestInspectorDetailUrl(id);
    if (!url) return { status: 'not_found', detail: null, error: '' };
    const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
    try {
        const res = await doFetch(url);
        if (res.status === 404) {
            return { status: 'not_found', detail: null, error: '' };
        }
        if (!res.ok) {
            const error = `HTTP ${res.status}`;
            logger?.error?.(`[${MODULE_NAME}] Failed to fetch detail:`, error);
            return { status: 'error', detail: null, error };
        }
        const data = await res.json();
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            const error = 'Invalid response payload';
            logger?.error?.(`[${MODULE_NAME}] Failed to fetch detail:`, error);
            return { status: 'error', detail: null, error };
        }
        return { status: 'ok', detail: data, error: '' };
    } catch (err) {
        logger?.error?.(`[${MODULE_NAME}] Failed to fetch detail:`, err);
        return { status: 'error', detail: null, error: String(err?.message || err) };
    }
}

/**
 * Stateful list cache + sequence-guarded loader for Request Inspector.
 * Preserves the last valid `cachedList` on HTTP errors, malformed payloads,
 * network failures, and stale out-of-order responses.
 *
 * @param {{ fetchFn?: typeof fetch, logger?: Pick<Console, 'error'> }} [deps]
 */
export function createRequestInspectorListStore({ fetchFn = null, logger = console } = {}) {
    let cachedList = [];
    let listRequestSeq = 0;

    async function fetchList(query = '') {
        const seq = ++listRequestSeq;
        const url = buildRequestInspectorListUrl(query);
        const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
        try {
            const res = await doFetch(url);
            if (!res.ok) {
                const error = `HTTP ${res.status}`;
                logger?.error?.(`[${MODULE_NAME}] Failed to fetch list:`, error);
                return { status: seq !== listRequestSeq ? 'stale' : 'error', items: null, error };
            }
            const data = await res.json();
            if (!Array.isArray(data)) {
                const error = 'Invalid response payload';
                logger?.error?.(`[${MODULE_NAME}] Failed to fetch list:`, error);
                return { status: seq !== listRequestSeq ? 'stale' : 'error', items: null, error };
            }
            if (seq !== listRequestSeq) {
                return { status: 'stale', items: null, error: '' };
            }
            cachedList = data;
            return { status: 'ok', items: data, error: '' };
        } catch (err) {
            logger?.error?.(`[${MODULE_NAME}] Failed to fetch list:`, err);
            return { status: seq !== listRequestSeq ? 'stale' : 'error', items: null, error: String(err?.message || err) };
        }
    }

    function applyUpsert(summary) {
        cachedList = applySseUpsert(cachedList, summary);
        return cachedList;
    }

    function applyRemove(id) {
        const next = applySseRemove(cachedList, id);
        const changed = next !== cachedList;
        cachedList = next;
        return { changed, items: cachedList };
    }

    function reset() {
        ++listRequestSeq;
        cachedList = [];
    }

    return {
        fetchList,
        getCachedList: () => cachedList,
        applyUpsert,
        applyRemove,
        reset,
    };
}

export function formatToolCallArgs(rawArgs) {
    if (typeof rawArgs === 'string') {
        try { return JSON.stringify(JSON.parse(rawArgs), null, 2); } catch { return rawArgs; }
    }
    return JSON.stringify(rawArgs ?? {}, null, 2);
}

/**
 * Render a message's `content` (string, OpenAI/Claude array, or Gemini `parts`)
 * into readable plain text, replacing image parts with compact markers and
 * formatting Gemini `functionResponse` blocks with nested media parts.
 *
 * @param {any} content
 * @returns {string}
 */
export function formatMessageContent(content) {
    if (typeof content === 'string') return content;
    if (content == null) return '';
    if (!Array.isArray(content)) return JSON.stringify(content, null, 2);

    const parts = [];
    for (const part of content) {
        if (typeof part === 'string') { parts.push(part); continue; }
        if (part == null) continue;

        if (part.type === 'text' || typeof part.text === 'string') {
            parts.push(String(part.text ?? ''));
            continue;
        }
        // Image parts across every provider dialect (OpenAI image_url /
        // input_image, Claude image+source, Gemini inlineData / fileData)
        // render as a compact marker; the actual previews are lazy-mounted
        // onto the enclosing details element by bindLazyImagePreviews.
        const imageDesc = describeImagePart(part);
        if (imageDesc) {
            parts.push(imageDesc);
            continue;
        }
        if (part.type === 'tool_use') {
            const name = part.name || '?';
            const input = JSON.stringify(part.input ?? {}, null, 2);
            parts.push(`[tool_use: ${name}]\n${input}`);
            continue;
        }
        if (part.type === 'tool_result') {
            const inner = formatMessageContent(part.content);
            parts.push(`[tool_result: ${part.tool_use_id || ''}]\n${inner}`);
            continue;
        }
        if (part.functionResponse) {
            const fr = part.functionResponse;
            const response = fr.response && typeof fr.response === 'object'
                ? (typeof fr.response.content === 'string' ? fr.response.content : JSON.stringify(fr.response, null, 2))
                : String(fr.response ?? '');
            const media = formatMessageContent(Array.isArray(fr.parts) ? fr.parts : []);
            const body = [response, media].filter(Boolean).join('\n\n');
            parts.push(`[function_response: ${fr.name || '?'}]${body ? `\n${body}` : ''}`);
            continue;
        }
        // Skip thinking/redacted_thinking here — they render as separate reasoning
        // blocks in renderMessageItem via extractMessageReasoning(). Falling back
        // to raw JSON dump would duplicate them and swamp the content pre.
        if (part.type === 'thinking' || part.type === 'redacted_thinking') {
            continue;
        }
        parts.push(JSON.stringify(part, null, 2));
    }
    return parts.join('\n\n');
}

export function formatMessage(msg) {
    const sections = [];

    if (msg?.role === 'tool' && msg?.tool_call_id) {
        sections.push(`[tool_result: ${msg.tool_call_id}]`);
    }

    const content = formatMessageContent(msg?.content);
    if (content) sections.push(content);

    if (Array.isArray(msg?.tool_calls)) {
        for (const tc of msg.tool_calls) {
            const name = tc?.function?.name || tc?.name || '?';
            const id = tc?.id || '';
            const args = formatToolCallArgs(tc?.function?.arguments ?? tc?.arguments);
            sections.push(`[tool_call: ${name} (id=${id})]\n${args}`);
        }
    }

    if (msg?.function_call) {
        const fc = msg.function_call;
        const name = fc?.name || '?';
        const args = formatToolCallArgs(fc?.arguments);
        sections.push(`[function_call: ${name}]\n${args}`);
    }

    return sections.join('\n\n');
}

/**
 * Pull a `{ systemText, items, otherKeys }` view out of a provider-native
 * wire request body across Claude, OpenAI, Gemini, and OpenAI Responses shapes.
 *
 * @param {object} wr
 * @returns {{ systemText: string | null, items: Array<object>, otherKeys: string[] }}
 */
export function extractWireMessages(wr) {
    let systemText = null;
    if (typeof wr.system === 'string') {
        systemText = wr.system;
    } else if (Array.isArray(wr.system)) {
        systemText = wr.system.map(s => typeof s === 'string' ? s : (s?.text ?? '')).join('\n\n');
    } else if (typeof wr.instructions === 'string') {
        systemText = wr.instructions;
    } else if (Array.isArray(wr.instructions)) {
        systemText = wr.instructions.map(s => typeof s === 'string' ? s : (s?.text ?? '')).join('\n\n');
    } else {
        const si = wr.systemInstruction || wr.system_instruction;
        if (typeof si === 'string') {
            systemText = si;
        } else if (Array.isArray(si?.parts)) {
            systemText = si.parts.map(p => p?.text ?? '').join('\n\n');
        } else if (typeof si?.text === 'string') {
            systemText = si.text;
        }
    }

    const items = [];
    const rawMessages = Array.isArray(wr.messages) ? wr.messages : (Array.isArray(wr.contents) ? wr.contents : (Array.isArray(wr.input) ? wr.input : []));
    for (const m of rawMessages) {
        if (!m) continue;
        if (m.type === 'function_call') {
            items.push({
                role: 'assistant',
                content: '',
                tool_calls: [{
                    id: String(m.call_id || m.id || ''),
                    type: 'function',
                    function: { name: String(m.name || ''), arguments: String(m.arguments || '{}') },
                }],
            });
            continue;
        }
        if (m.type === 'function_call_output') {
            items.push({
                role: 'tool',
                tool_call_id: String(m.call_id || ''),
                content: m.output != null ? m.output : '',
            });
            continue;
        }
        const role = m.role || (m.type === 'message' ? (m.role || 'assistant') : '?');
        // Claude/OAI carry `content`; Gemini carries `parts` — pass through, formatMessageContent handles both.
        const content = (m.content != null) ? m.content : (Array.isArray(m.parts) ? m.parts : '');
        const item = { role, content };
        // Preserve reasoning-shaped fields verbatim so renderMessageItem ->
        // extractMessageReasoning() can surface them as styled blocks.
        if (typeof m.reasoning_content === 'string') item.reasoning_content = m.reasoning_content;
        if (typeof m.reasoning === 'string') item.reasoning = m.reasoning;
        if (Array.isArray(m.reasoning_blocks)) item.reasoning_blocks = m.reasoning_blocks;
        if (Array.isArray(m.reasoning_details)) item.reasoning_details = m.reasoning_details;
        if (typeof m.signature === 'string') item.signature = m.signature;
        if (Array.isArray(m.tool_calls)) item.tool_calls = m.tool_calls;
        if (typeof m.tool_call_id === 'string') item.tool_call_id = m.tool_call_id;
        if (typeof m.name === 'string') item.name = m.name;
        items.push(item);
    }

    const consumedKeys = new Set(['messages', 'contents', 'input', 'system', 'instructions', 'systemInstruction', 'system_instruction']);
    // Tools are rendered by buildToolsSectionHtml(). Only claim the tool keys
    // when there is something to render, so a bare `tool_choice` with no tools
    // still shows up under Other Params instead of silently disappearing.
    if (normalizeWireTools(wr).tools.length) {
        for (const key of ['tools', 'functions', 'tool_choice', 'toolChoice', 'function_call']) consumedKeys.add(key);
    }
    const otherKeys = Object.keys(wr).filter(k => !consumedKeys.has(k));
    return { systemText, items, otherKeys };
}
