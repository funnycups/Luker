/**
 * Request Inspector — DevTools-like Network panel for generation requests.
 * Shows per-user request history with timing, token usage, and full message export.
 * Supports both chat (LLM) and image generation requests.
 */

import { t } from './i18n.js';
import {
    normalizeWireTools,
    describeToolChoice,
    buildToolParamRows,
    countToolParams,
    normalizeRequestId,
} from './lib/request-inspector-tools.js';
import {
    extractMessageReasoning,
    renderReasoningItem,
    renderReasoningItems,
} from './request-inspector-reasoning.js';
import {
    describeImagePart,
    elideBase64Json,
    extractMessageImages,
    imageToHtml,
    responsePartToImage,
} from './request-inspector-images.js';

export function createRequestInspector({ callGenericPopup, POPUP_TYPE, getRequestHeaders, EventSourceCtor = undefined }) {
    const MODULE_NAME = 'RequestInspector';
    const SEARCH_DEBOUNCE_MS = 200;
    const SSE_SEARCH_REFRESH_DEBOUNCE_MS = 250;
    let cachedList = [];
    let cachedDetail = null;
    let currentFilter = 'all'; // 'all' | 'chat' | 'image' | 'embedding'
    let currentSearch = '';
    let currentDetailSearch = '';
    let listRequestSeq = 0;
    let detailRequestSeq = 0;
    let activeSessionCleanup = null;
    const rowCellsCache = new WeakMap();
    const sectionHtmlCache = new WeakMap();

    function formatTimestamp(ts) {
        const d = new Date(ts);
        return d.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function formatDuration(ms) {
        if (ms == null) return '\u2014';
        if (ms < 1000) return `${ms}ms`;
        return `${(ms / 1000).toFixed(1)}s`;
    }

    function formatTokens(n) {
        if (n == null) return '\u2014';
        if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
        return String(n);
    }

    function formatBytes(n) {
        if (n == null) return '\u2014';
        if (n < 1024) return `${n}B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
        return `${(n / (1024 * 1024)).toFixed(1)}MB`;
    }

    function statusIcon(status) {
        switch (status) {
            case 'success': return '<span class="ri-status ri-success">\u2713</span>';
            case 'error': return '<span class="ri-status ri-error">\u2717</span>';
            case 'aborted': return '<span class="ri-status ri-aborted">\u2298</span>';
            case 'running': return '<span class="ri-status ri-running">\u27F3</span>';
            default: return '<span class="ri-status">?</span>';
        }
    }

    function typeIcon(type) {
        if (type === 'image') return '<span class="ri-type-badge ri-type-image" title="Image">\uD83C\uDFA8</span>';
        if (type === 'embedding') return '<span class="ri-type-badge ri-type-embedding" title="Embedding">\uD83D\uDD22</span>';
        return '<span class="ri-type-badge ri-type-chat" title="Chat">\uD83D\uDCAC</span>';
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    function escapeRegex(s) {
        return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    /**
     * Escape HTML then highlight substring matches of `query` (case-insensitive)
     * by wrapping them in <mark class="ri-hl">. Query is also escaped to avoid
     * mismatching entities introduced by escapeHtml.
     */
    function highlightHtml(text, query) {
        const safe = escapeHtml(text);
        const q = (query || '').trim();
        if (!q) return safe;
        const safeQ = escapeHtml(q);
        if (!safeQ) return safe;
        const re = new RegExp(escapeRegex(safeQ), 'gi');
        return safe.replace(re, m => `<mark class="ri-hl">${m}</mark>`);
    }

    function formatToolCallArgs(rawArgs) {
        if (typeof rawArgs === 'string') {
            try { return JSON.stringify(JSON.parse(rawArgs), null, 2); } catch { return rawArgs; }
        }
        return JSON.stringify(rawArgs ?? {}, null, 2);
    }

    function formatMessage(msg) {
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

    function formatMessageContent(content) {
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

    async function fetchList(query = currentSearch) {
        const seq = ++listRequestSeq;
        const q = String(query || '').trim();
        const url = q
            ? `/api/request-inspector/list?q=${encodeURIComponent(q)}`
            : '/api/request-inspector/list';
        try {
            const res = await fetch(url);
            if (!res.ok) {
                const error = `HTTP ${res.status}`;
                console.error(`[${MODULE_NAME}] Failed to fetch list:`, error);
                return { status: seq !== listRequestSeq ? 'stale' : 'error', items: null, error };
            }
            const data = await res.json();
            if (!Array.isArray(data)) {
                const error = 'Invalid response payload';
                console.error(`[${MODULE_NAME}] Failed to fetch list:`, error);
                return { status: seq !== listRequestSeq ? 'stale' : 'error', items: null, error };
            }
            if (seq !== listRequestSeq) {
                return { status: 'stale', items: null, error: '' };
            }
            cachedList = data;
            return { status: 'ok', items: data, error: '' };
        } catch (err) {
            console.error(`[${MODULE_NAME}] Failed to fetch list:`, err);
            return { status: seq !== listRequestSeq ? 'stale' : 'error', items: null, error: String(err?.message || err) };
        }
    }

    async function fetchDetail(id) {
        const safeId = normalizeRequestId(id);
        if (!safeId) return { status: 'not_found', detail: null, error: '' };
        try {
            const res = await fetch(`/api/request-inspector/${encodeURIComponent(safeId)}`);
            if (res.status === 404) {
                return { status: 'not_found', detail: null, error: '' };
            }
            if (!res.ok) {
                const error = `HTTP ${res.status}`;
                console.error(`[${MODULE_NAME}] Failed to fetch detail:`, error);
                return { status: 'error', detail: null, error };
            }
            const data = await res.json();
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                const error = 'Invalid response payload';
                console.error(`[${MODULE_NAME}] Failed to fetch detail:`, error);
                return { status: 'error', detail: null, error };
            }
            return { status: 'ok', detail: data, error: '' };
        } catch (err) {
            console.error(`[${MODULE_NAME}] Failed to fetch detail:`, err);
            return { status: 'error', detail: null, error: String(err?.message || err) };
        }
    }

    function buildFilterBar() {
        const q = escapeHtml(currentSearch);
        return `
     <div class="ri-filter-bar">
     <button class="ri-filter-btn menu_button ${currentFilter === 'all' ? 'active' : ''}" data-filter="all">${t`All`}</button>
     <button class="ri-filter-btn menu_button ${currentFilter === 'chat' ? 'active' : ''}" data-filter="chat">\uD83D\uDCAC ${t`Chat`}</button>
     <button class="ri-filter-btn menu_button ${currentFilter === 'image' ? 'active' : ''}" data-filter="image">\uD83C\uDFA8 ${t`Image`}</button>
     <button class="ri-filter-btn menu_button ${currentFilter === 'embedding' ? 'active' : ''}" data-filter="embedding">\uD83D\uDD22 ${t`Embedding`}</button>
     <input type="text" class="ri-search-input text_pole" placeholder="${t`Search source / model / messages / response...`}" value="${q}" />
     </div>`;
    }

    function getFilteredItems(items) {
        return currentFilter === 'all'
            ? items
            : items.filter(item => (item.type || 'chat') === currentFilter);
    }

    function applySseUpsert(items, summary) {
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

    function applySseRemove(items, id) {
        if (!id) return items;
        const idx = items.findIndex(item => item.id === id);
        if (idx === -1) return items;
        const next = items.slice();
        next.splice(idx, 1);
        return next;
    }

    function buildEmptyListHtml() {
        return `<div class="ri-empty">${t`No generation requests recorded yet.`}</div>`;
    }

    function buildRowCellsHtml(item) {
        const type = item.type || 'chat';
        const modelShort = (item.model || '').replace(/^(.*\/)?/, '').slice(0, 28);
        return `
     <td class="ri-mono">${formatTimestamp(item.timestamp)}</td>
     <td>${typeIcon(type)}</td>
     <td>${escapeHtml(item.source)}</td>
     <td title="${escapeHtml(item.model)}">${escapeHtml(modelShort)}</td>
     <td class="ri-info-cell">${buildInfoCell(item)}</td>
     <td class="ri-mono">${formatDuration(item.durationMs)}</td>
     <td>${statusIcon(item.status)}${item.abortKind ? ` <button class="ri-abort-btn menu_button" data-id="${escapeHtml(item.id)}" data-job-id="${escapeHtml(item.generationJobId || '')}" data-abort-kind="${escapeHtml(item.abortKind)}" title="${escapeHtml(t`Abort Request`)}">${escapeHtml(t`Abort`)}</button>` : ''}</td>`;
    }

    function seedRowCellsCache(rootEl, items) {
        const tbody = rootEl?.querySelector?.('.ri-table tbody');
        if (!tbody) return;
        const filtered = getFilteredItems(items);
        const rows = tbody.children;
        for (let i = 0; i < rows.length && i < filtered.length; i++) {
            const tr = rows[i];
            if (tr.getAttribute?.('data-id') === String(filtered[i].id)) {
                rowCellsCache.set(tr, buildRowCellsHtml(filtered[i]));
            }
        }
    }

    function captureListScroll(content) {
        const scrollHost = content.closest('.popup-content')[0];
        const tableWrap = content[0]?.querySelector?.('.ri-table-wrap');
        return {
            scrollTop: scrollHost ? scrollHost.scrollTop : 0,
            scrollLeft: tableWrap ? tableWrap.scrollLeft : 0,
        };
    }

    function restoreListScroll(content, saved) {
        if (!saved) return;
        const scrollHost = content.closest('.popup-content')[0];
        if (scrollHost && saved.scrollTop != null) {
            scrollHost.scrollTop = saved.scrollTop;
        }
        const tableWrap = content[0]?.querySelector?.('.ri-table-wrap');
        if (tableWrap && saved.scrollLeft != null) {
            tableWrap.scrollLeft = saved.scrollLeft;
        }
    }

    function captureListScrollAnchor(scrollHost, tbody, survivingIds) {
        if (!scrollHost || scrollHost.scrollTop <= 0 || !tbody) return null;
        const hostRect = scrollHost.getBoundingClientRect?.();
        if (!hostRect || hostRect.height <= 0) return null;
        for (const child of tbody.children) {
            const id = child.getAttribute?.('data-id');
            if (!id || !survivingIds.has(id)) continue;
            const rect = child.getBoundingClientRect?.();
            if (rect && rect.bottom > hostRect.top) {
                return { el: child, topBefore: rect.top };
            }
        }
        return null;
    }

    function applyScrollAnchorDelta(scrollHost, anchor) {
        if (!scrollHost || !anchor || !anchor.el?.isConnected) return false;
        const topAfter = anchor.el.getBoundingClientRect?.().top;
        if (typeof topAfter !== 'number') return false;
        const delta = topAfter - anchor.topBefore;
        if (Math.abs(delta) > 0.5) {
            scrollHost.scrollTop = Math.max(0, scrollHost.scrollTop + delta);
        }
        return true;
    }

    function renderTableBodyInPlace(content, items, { preserveScrollAnchor = true } = {}) {
        const listBody = content.find('.ri-list-body');
        if (!listBody.length) {
            content.html(buildListHtml(items));
            seedRowCellsCache(content[0], items);
            return;
        }

        const filtered = getFilteredItems(items);
        if (!filtered.length) {
            const existingEmpty = listBody[0]?.querySelector?.('.ri-empty');
            if (!existingEmpty || listBody[0].children.length !== 1) {
                listBody.html(buildEmptyListHtml());
            }
            return;
        }

        const tbody = listBody[0]?.querySelector?.('.ri-table-wrap > table.ri-table > tbody');
        if (!tbody) {
            const scrollHost = content.closest('.popup-content')[0];
            const prevScrollTop = scrollHost ? scrollHost.scrollTop : null;
            listBody.html(buildTableHtml(items));
            seedRowCellsCache(content[0], items);
            if (scrollHost && prevScrollTop != null && scrollHost.scrollTop !== prevScrollTop) {
                scrollHost.scrollTop = prevScrollTop;
            }
            return;
        }

        const nextCells = filtered.map(item => buildRowCellsHtml(item));

        // Fast no-op check: skip all DOM and scroll mutations when visible rows are identical.
        if (tbody.children.length === filtered.length) {
            let identical = true;
            for (let i = 0; i < filtered.length; i++) {
                const tr = tbody.children[i];
                if (tr.getAttribute('data-id') !== String(filtered[i].id) || rowCellsCache.get(tr) !== nextCells[i]) {
                    identical = false;
                    break;
                }
            }
            if (identical) return;
        }

        const nextIdSet = new Set(filtered.map(item => String(item.id)));
        const scrollHost = content.closest('.popup-content')[0];
        const anchor = preserveScrollAnchor
            ? captureListScrollAnchor(scrollHost, tbody, nextIdSet)
            : null;

        const existingRows = new Map();
        for (const tr of Array.from(tbody.children)) {
            const id = tr.getAttribute('data-id');
            if (!id || !nextIdSet.has(id) || existingRows.has(id)) {
                tr.remove();
            } else {
                existingRows.set(id, tr);
            }
        }

        for (let i = 0; i < filtered.length; i++) {
            const id = String(filtered[i].id);
            const cellsHtml = nextCells[i];
            let tr = existingRows.get(id);
            if (!tr) {
                tr = document.createElement('tr');
                tr.className = 'ri-row';
                tr.setAttribute('data-id', id);
                tr.innerHTML = cellsHtml;
                rowCellsCache.set(tr, cellsHtml);
            } else if (rowCellsCache.get(tr) !== cellsHtml) {
                tr.innerHTML = cellsHtml;
                rowCellsCache.set(tr, cellsHtml);
            }
            const refNode = tbody.children[i] || null;
            if (refNode !== tr) {
                tbody.insertBefore(tr, refNode);
            }
        }

        if (anchor) {
            applyScrollAnchorDelta(scrollHost, anchor);
        }
    }

    function buildInfoCell(item) {
        const type = item.type || 'chat';
        if (type === 'image') {
            const dims = (item.width && item.height) ? `${item.width}\u00D7${item.height}` : '';
            const promptSnippet = escapeHtml((item.prompt || '').slice(0, 40));
            return `<span class="ri-info-prompt" title="${escapeHtml(item.prompt || '')}">${promptSnippet}</span>${dims ? ` <span class="ri-info-dims">${dims}</span>` : ''}`;
        }
        if (type === 'embedding') {
            const op = escapeHtml(item.operation || 'embed');
            const inputStat = `${(item.inputCount || 0)}\u00D7${(item.inputCharTotal || 0).toLocaleString()}c`;
            const collection = item.collectionId
                ? ` <span class="ri-info-collection" title="${escapeHtml(item.collectionId)}">${escapeHtml(String(item.collectionId).slice(0, 20))}</span>`
                : '';
            const query = item.query ? ` \u00B7 <span class="ri-info-query" title="${escapeHtml(item.query)}">${escapeHtml(item.query.slice(0, 40))}</span>` : '';
            const result = item.resultCount != null ? ` \u2192 ${item.resultCount}` : '';
            return `<span class="ri-info-op">${op}</span> <span class="ri-info-inputstat">${inputStat}</span>${collection}${query}${result}`;
        }
        const msgs = item.messageCount != null ? `${item.messageCount} ${t`msgs`}` : '';
        const tokens = item.usage?.prompt_tokens != null ? ` \u00B7 ${formatTokens(item.usage.prompt_tokens)}\u2192${formatTokens(item.usage.completion_tokens)}` : '';
        const ptBadge = item.plainTextFunctionCall?.enabled
            ? ` <span class="ri-list-badge ri-list-badge-pt">${escapeHtml(t`Plain-Text Function Call`)}</span>`
            : '';
        const parseErrBadge = item.parseError
            ? ` <span class="ri-list-badge ri-list-badge-err">${escapeHtml(t`Parse Failed`)}</span>`
            : '';
        return `${msgs}${tokens}${ptBadge}${parseErrBadge}`;
    }

    function buildTableHtml(items) {
        const filtered = getFilteredItems(items);
        if (!filtered.length) {
            return buildEmptyListHtml();
        }

        let html = `
     <div class="ri-table-wrap">
     <table class="ri-table">
     <thead>
     <tr>
     <th>${t`Time`}</th>
     <th>${t`Type`}</th>
     <th>${t`Source`}</th>
     <th>${t`Model`}</th>
     <th>${t`Info`}</th>
     <th>${t`Duration`}</th>
     <th>${t`Status`}</th>
     </tr>
     </thead>
     <tbody>`;

        for (const item of filtered) {
            html += `
     <tr class="ri-row" data-id="${escapeHtml(item.id)}">${buildRowCellsHtml(item)}
     </tr>`;
        }

        html += `
     </tbody>
     </table>
     </div>`;
        return html;
    }

    function buildListHtml(items) {
        return buildFilterBar() + `<div class="ri-list-body">${buildTableHtml(items)}</div>`;
    }

    function formatToolCallArgsJson(args) {
        if (args == null) return '{}';
        if (typeof args === 'string') return args;
        try { return JSON.stringify(args, null, 2); } catch { return String(args); }
    }

    function formatDiagnosticPayload(rawDiagnostic) {
        if (rawDiagnostic == null) return '';
        if (typeof rawDiagnostic === 'string') return rawDiagnostic;
        try { return JSON.stringify(rawDiagnostic, null, 2); } catch { return String(rawDiagnostic); }
    }

    function buildPlainTextStatusBadge(status) {
        switch (status) {
            case 'parsed':
                return `<span class="ri-pt-status ri-pt-status-parsed">${escapeHtml(t`Parsed`)}</span>`;
            case 'parse_failed':
                return `<span class="ri-pt-status ri-pt-status-failed">${escapeHtml(t`Parse Failed`)}</span>`;
            case 'parsing':
            case 'pending':
                return `<span class="ri-pt-status ri-pt-status-parsing">${escapeHtml(t`Parsing...`)}</span>`;
            case 'aborted':
                return `<span class="ri-pt-status ri-pt-status-aborted">${escapeHtml(t`Aborted`)}</span>`;
            case 'network_error':
                return `<span class="ri-pt-status ri-pt-status-failed">${escapeHtml(t`Network Error`)}</span>`;
            default:
                return '';
        }
    }

    function buildPlainTextCallRegionHtml(part, regionIdx, q) {
        const status = String(part?.status || 'parsed');
        const statusBadge = buildPlainTextStatusBadge(status);
        const hasRaw = typeof part?.callRegionRaw === 'string' && part.callRegionRaw.length > 0;
        const toggleBtn = hasRaw
            ? `<button type="button" class="ri-pt-raw-toggle menu_button" data-region-idx="${regionIdx}" data-mode="parsed">${escapeHtml(t`Show Call Raw Text`)}</button>`
            : '';

        let parsedBodyHtml = '';
        if (status === 'parsed') {
            const calls = Array.isArray(part.calls) ? part.calls : [];
            parsedBodyHtml = calls.map((call) => {
                const argsJson = formatToolCallArgsJson(call?.args);
                const idLine = call?.id ? `<span class="ri-tool-call-id" title="${escapeHtml(call.id)}">${escapeHtml(call.id)}</span>` : '';
                return `
     <div class="ri-tool-call">
     <div class="ri-tool-call-header">
     <span class="ri-tool-call-badge">${escapeHtml(t`Function Call`)}</span>
     <span class="ri-tool-call-name">${highlightHtml(call?.name || '?', q)}</span>
     ${idLine}
     </div>
     <pre class="ri-tool-call-args">${highlightHtml(argsJson, q)}</pre>
     </div>`;
            }).join('\n');
        } else if (status === 'parsing' || status === 'pending') {
            parsedBodyHtml = `<div class="ri-pt-parsing-note">${escapeHtml(t`Parsing plain-text function call...`)}</div>`;
        } else {
            const errMsg = part?.error || t`Parse Failed`;
            parsedBodyHtml = `
     <div class="ri-pt-error-box">
     <div class="ri-pt-error-title">${escapeHtml(t`Parse Failed`)}</div>
     <pre class="ri-pt-error-msg">${highlightHtml(errMsg, q)}</pre>
     </div>`;
        }

        const rawViewHtml = hasRaw
            ? `<div class="ri-pt-raw-view" hidden><pre class="ri-msg-content ri-pt-raw-text">${highlightHtml(part.callRegionRaw, q)}</pre></div>`
            : '';

        return `
     <div class="ri-pt-call-region ri-pt-call-region-${escapeHtml(status)}" data-region-idx="${regionIdx}">
     <div class="ri-pt-header">
     <span class="ri-pt-badge">${escapeHtml(t`Plain-Text Function Call`)}</span>
     ${statusBadge}
     ${toggleBtn}
     </div>
     <div class="ri-pt-parsed-view">${parsedBodyHtml}</div>
     ${rawViewHtml}
     </div>`;
    }

    function buildProtocolParseErrorHtml(detail, q) {
        const pe = detail?.parseError;
        if (!pe || typeof pe !== 'object') return '';
        const diagText = formatDiagnosticPayload(detail.rawDiagnostic);
        return `
     <div class="ri-parse-error-box">
     <div class="ri-parse-error-header">
     <span class="ri-pt-status ri-pt-status-failed">${escapeHtml(t`Protocol Parse Error`)}</span>
     </div>
     <table class="ri-kv ri-parse-error-kv">
     <tr><td>${escapeHtml(t`Expected Protocol`)}</td><td class="ri-mono">${escapeHtml(String(pe.protocol || 'unknown'))}</td></tr>
     <tr><td>${escapeHtml(t`Stage`)}</td><td class="ri-mono">${escapeHtml(String(pe.stage || 'payload'))}</td></tr>
     <tr><td>${escapeHtml(t`Location`)}</td><td class="ri-mono">${escapeHtml(String(pe.location || 'root'))}</td></tr>
     <tr><td>${escapeHtml(t`Error`)}</td><td class="ri-error-text">${highlightHtml(String(pe.message || detail.error || ''), q)}</td></tr>
     </table>
     ${diagText ? `
     <details class="ri-wire-meta" data-ri-key="parse-error-raw">
     <summary>${escapeHtml(t`Raw Diagnostic Payload`)}</summary>
     <pre class="ri-msg-content">${highlightHtml(diagText, q)}</pre>
     </details>` : ''}
     </div>`;
    }

    function buildResponseBodyHtml(detail, q) {
        if (detail?.parseError) {
            return buildProtocolParseErrorHtml(detail, q);
        }

        const parts = Array.isArray(detail.responseParts) ? detail.responseParts : [];

        if (!parts.length) {
            // Legacy entry without parts: render plain responseText.
            return `<pre class="ri-msg-content ri-response-body">${highlightHtml(detail.responseText || t`(empty)`, q)}</pre>`;
        }

        const blocks = [];
        let ptRegionIdx = 0;
        let reasoningIdx = 0;
        for (const part of parts) {
            if (part?.type === 'plain_text_tool_calls') {
                blocks.push(buildPlainTextCallRegionHtml(part, ptRegionIdx++, q));
            } else if (part?.type === 'tool_call') {
                const argsJson = formatToolCallArgsJson(part.args);
                const idLine = part.id ? `<span class="ri-tool-call-id" title="${escapeHtml(part.id)}">${escapeHtml(part.id)}</span>` : '';
                blocks.push(`
     <div class="ri-tool-call">
     <div class="ri-tool-call-header">
     <span class="ri-tool-call-badge">${t`Function Call`}</span>
     <span class="ri-tool-call-name">${highlightHtml(part.name || '?', q)}</span>
     ${idLine}
     </div>
     <pre class="ri-tool-call-args">${highlightHtml(argsJson, q)}</pre>
     </div>`);
            } else if (part?.type === 'reasoning') {
                // Server-side extractPartsFromStreamEvents / extractPartsFromPayload
                // emits reasoning parts in the same shape as extractMessageReasoning
                // uses; renderReasoningItem consumes both with no adapter.
                blocks.push(renderReasoningItem(part, q, t, `response-reasoning-${reasoningIdx++}`));
            } else if (part?.type === 'image') {
                // Gemini image output, normalized server-side to
                // {type:'image', mime, data} — render the actual image.
                const image = responsePartToImage(part);
                if (image) blocks.push(`<div class="ri-msg-images ri-response-images">${imageToHtml(image)}</div>`);
            } else if (part?.type === 'text' && part.text) {
                blocks.push(`<pre class="ri-msg-content ri-response-body">${highlightHtml(part.text, q)}</pre>`);
            }
        }

        if (!blocks.length) {
            return `<pre class="ri-msg-content ri-response-body">${escapeHtml(t`(empty)`)}</pre>`;
        }
        return blocks.join('\n');
    }

    // Images extracted during a detail render, keyed deterministically per
    // section so unchanged sections produce identical HTML, stay mounted, and
    // retain valid lazy-mount entries while replaced/closed sections release theirs.
    const pendingImageRegistry = new Map();
    const pendingImageKeysBySection = new Map();

    function clearAllPendingImages() {
        pendingImageRegistry.clear();
        pendingImageKeysBySection.clear();
    }

    function removeSectionImages(sectionName) {
        const oldKeys = pendingImageKeysBySection.get(sectionName);
        if (!oldKeys) return;
        for (const key of oldKeys) {
            pendingImageRegistry.delete(key);
        }
        pendingImageKeysBySection.delete(sectionName);
    }

    function commitSectionImages(sectionName, collector) {
        removeSectionImages(sectionName);
        if (!collector || collector.size === 0) return;
        const keys = new Set();
        for (const [key, images] of collector.entries()) {
            pendingImageRegistry.set(key, images);
            keys.add(key);
        }
        pendingImageKeysBySection.set(sectionName, keys);
    }

    function registerPendingImages(collector, key, images) {
        if (collector) {
            collector.set(key, images);
        } else {
            pendingImageRegistry.set(key, images);
        }
        return key;
    }

    function mountImagesFor(detailsEl) {
        const key = detailsEl.getAttribute('data-ri-imgkey');
        const container = detailsEl.querySelector('.ri-msg-images');
        if (!key || !container || container.childElementCount > 0) return;
        const images = pendingImageRegistry.get(key) ?? [];
        container.innerHTML = images.map(imageToHtml).join('');
    }

    /**
     * Attach lazy mounting to every message details that carries images. The
     * `toggle` event does not bubble, so listeners are bound per element right
     * after the detail HTML lands in the DOM; details that render already open
     * (search hits) mount immediately.
     * @param {HTMLElement|Element} rootEl
     */
    function bindLazyImagePreviews(rootEl) {
        rootEl?.querySelectorAll?.('details.ri-msg[data-ri-imgkey]').forEach((el) => {
            el.addEventListener('toggle', () => { if (el.open) mountImagesFor(el); });
            if (el.open) mountImagesFor(el);
        });
    }

    function renderMessageItem(msg, index, q, { detailId = '', section = '', msgKey = '', imageCollector = null } = {}) {
        const role = msg?.role || '?';
        const content = formatMessage(msg);
        const reasoningItems = extractMessageReasoning(msg);
        const reasoningHtml = renderReasoningItems(reasoningItems, q, t, msgKey ? `${msgKey}-reasoning` : '');
        const reasoningTextForHit = reasoningItems.map(it => {
            if (it.kind === 'text' || it.kind === 'thinking') return String(it.text || '');
            if (it.kind === 'redacted_thinking') return String(it.data || '');
            if (it.kind === 'signature') return String(it.signature || '');
            if (it.kind === 'details') {
                try { return JSON.stringify(it.details || []); } catch { return ''; }
            }
            return '';
        }).join('\n');
        const charLen = content.length;
        const qLower = q ? q.trim().toLowerCase() : '';
        const hit = !!(qLower && (content.toLowerCase().includes(qLower) || reasoningTextForHit.toLowerCase().includes(qLower)));
        const indexHtml = index != null ? `<span class="ri-msg-index">#${index}</span>` : '';
        const reasoningBadge = reasoningItems.length
            ? `<span class="ri-msg-reasoning-badge" title="${escapeHtml(t`This message carries reasoning artifacts`)}">${escapeHtml(t`reasoning`)}</span>`
            : '';
        const images = extractMessageImages(msg?.content);
        const stableKey = msgKey || `msg-${index ?? 'x'}`;
        const rawImgKey = `${detailId}:${section}:${stableKey}`;
        const imgKey = images.length ? registerPendingImages(imageCollector, rawImgKey, images) : '';
        const escapedImgKey = imgKey ? escapeHtml(imgKey) : '';
        const contentPre = content
            ? `<pre class="ri-msg-content">${highlightHtml(content, q)}</pre>`
            : (reasoningHtml ? '' : `<pre class="ri-msg-content">${escapeHtml(t`(empty)`)}</pre>`);
        return `
     <details class="ri-msg${hit ? ' ri-msg-hit' : ''}" data-ri-key="${escapeHtml(stableKey)}"${hit ? ' open' : ''}${escapedImgKey ? ` data-ri-imgkey="${escapedImgKey}"` : ''}>
     <summary class="ri-msg-summary">
     ${indexHtml}
     <span class="ri-msg-role ri-role-${escapeHtml(role)}">${escapeHtml(role)}</span>
     ${reasoningBadge}
     <span class="ri-msg-len">${charLen.toLocaleString()} ${t`chars`}</span>
     </summary>
     ${reasoningHtml ? `<div class="ri-msg-reasoning-wrap">${reasoningHtml}</div>` : ''}
     ${contentPre}
     ${escapedImgKey ? `\n <div class="ri-msg-images" data-ri-imgkey="${escapedImgKey}"></div>` : ''}
     </details>`;
    }

    // Pull a `{ systemText, items, otherKeys }` view out of a wire request body.
    // Handles four known shapes:
    //   - Claude:  { system: [{type,text}] | string, messages: [{role,content}], ... }
    //   - OpenAI:  { messages: [{role,content}], ... }   (system rides inside messages)
    //   - Gemini:  { contents: [{role,parts:[{text}]}], systemInstruction: {parts}, ... }
    //   - OpenAI Responses: { instructions: string, input: [{role,content}|{type:'function_call'|'function_call_output'}], ... }
    function extractWireMessages(wr) {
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
            // Preserve reasoning-shaped fields verbatim so renderMessageItem →
            // extractMessageReasoning() can surface them as styled blocks. Without
            // these, DeepSeek `reasoning_content`, OpenRouter `reasoning_details`,
            // Anthropic `reasoning_blocks`, and per-message `signature` would be
            // stripped and never appear in the UI.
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

    // Surface the reasoning-effort value actually sent upstream. The wire body is
    // provider-native, so probe each dialect's key.
    function extractWireReasoningEffort(wr) {
        if (!wr || typeof wr !== 'object') return null;
        if (typeof wr.reasoning_effort === 'string' && wr.reasoning_effort) return wr.reasoning_effort;
        if (wr.reasoning && typeof wr.reasoning === 'object') {
            if (typeof wr.reasoning.effort === 'string' && wr.reasoning.effort) return wr.reasoning.effort;
            if (typeof wr.reasoning.max_tokens === 'number') return `max_tokens: ${wr.reasoning.max_tokens}`;
        }
        if (wr.output_config && typeof wr.output_config.effort === 'string' && wr.output_config.effort) return wr.output_config.effort;
        if (typeof wr.reasoning_format === 'string' && wr.reasoning_format) return `format: ${wr.reasoning_format}`;
        if (typeof wr.enable_thinking === 'boolean') return wr.enable_thinking ? 'on' : 'off';
        if (wr.thinking && typeof wr.thinking === 'object' && typeof wr.thinking.type === 'string') return wr.thinking.type;
        const tc = wr.thinkingConfig || wr.generationConfig?.thinkingConfig;
        if (tc && typeof tc === 'object') {
            if (typeof tc.thinkingLevel === 'string') return tc.thinkingLevel;
            if (typeof tc.thinkingBudget === 'number') return `budget: ${tc.thinkingBudget}`;
        }
        return null;
    }

    // Render the request's tool definitions as a dedicated section: one foldable
    // row per tool (name · description · parameter count) that expands into a
    // parameter table. Tools are pulled out of `Other Params` by
    // extractWireMessages() so they never appear twice.
    function buildToolsSectionHtml(wr, q) {
        const { tools, toolChoice } = normalizeWireTools(wr);
        if (!tools.length) return '';

        const qLower = q ? q.trim().toLowerCase() : '';
        const choiceLabel = describeToolChoice(toolChoice);

        const rows = tools.map((tool, toolIdx) => {
            const paramCount = countToolParams(tool.parameters);
            const paramRows = buildToolParamRows(tool.parameters);
            const searchText = [tool.name, tool.description, ...paramRows.map(r => `${r.name} ${r.type} ${r.description}`)]
                .join(' ').toLowerCase();
            const hit = !!(qLower && searchText.includes(qLower));

            const descHtml = tool.description
                ? `<span class="ri-tool-desc" title="${escapeHtml(tool.description)}">${highlightHtml(tool.description, q)}</span>`
                : '<span class="ri-tool-desc"></span>';
            const countHtml = paramCount
                ? `<span class="ri-tool-count">${paramCount} ${escapeHtml(paramCount === 1 ? t`param` : t`params`)}</span>`
                : '';
            // The summary keeps a one-line preview; the expanded body carries the
            // full description in a height-capped scroll area so long tool
            // descriptions are readable without stretching the row.
            const fullDescHtml = tool.description
                ? `<div class="ri-tool-desc-full">${highlightHtml(tool.description, q)}</div>`
                : '';

            let bodyHtml;
            if (paramRows.length) {
                const trs = paramRows.map(r => {
                    const indent = r.depth ? ` style="padding-left:${r.depth * 14}px"` : '';
                    const req = r.required
                        ? ` <span class="ri-param-req" title="${escapeHtml(t`Required`)}">*</span>`
                        : '';
                    const descBody = r.description
                        ? highlightHtml(r.description, q)
                        : '<span class="ri-param-desc-empty">\u2014</span>';
                    return `<tr><td class="ri-param-name"${indent}>${highlightHtml(r.name, q)}${req}</td><td class="ri-param-type">${escapeHtml(r.type)}</td><td class="ri-param-desc"><div class="ri-param-desc-text">${descBody}</div></td></tr>`;
                }).join('\n');
                bodyHtml = `<div class="ri-tool-schema"><table class="ri-params"><thead><tr><th>${t`Parameter`}</th><th>${t`Type`}</th><th>${t`Description`}</th></tr></thead><tbody>${trs}</tbody></table></div>`;
            } else {
                bodyHtml = `<div class="ri-tool-schema"><div class="ri-tool-empty">${escapeHtml(t`(no parameters)`)}</div></div>`;
            }

            return `
     <details class="ri-msg ri-tool${hit ? ' ri-msg-hit' : ''}" data-ri-key="${escapeHtml(`tool-${toolIdx}-${tool.name}`)}"${hit ? ' open' : ''}>
     <summary class="ri-msg-summary">
     <span class="ri-tool-name">${highlightHtml(tool.name, q)}</span>
     ${descHtml}
     ${countHtml}
     </summary>
     ${fullDescHtml}
     ${bodyHtml}
     </details>`;
        }).join('\n');

        const choiceHtml = choiceLabel
            ? `<span class="ri-tool-choice" title="${escapeHtml(t`Tool Choice`)}">${escapeHtml(choiceLabel)}</span>`
            : '';

        return `
     <div class="ri-tools-head">
     <h4>${t`Tools`} (${tools.length})</h4>
     ${choiceHtml}
     </div>
     <div class="ri-messages">
     ${rows}
     </div>`;
    }

    function buildWireRequestInnerHtml(detail, q, imageCollector) {
        const wr = detail.wireRequest;
        if (!wr || typeof wr !== 'object') {
            return `
     <h4>${t`Wire Request`}</h4>
     <div class="ri-empty">${t`No wire request captured.`}</div>`;
        }

        const detailId = String(detail.id || '');
        const { systemText, items, otherKeys } = extractWireMessages(wr);
        const blocks = [];
        if (systemText) {
            blocks.push(renderMessageItem({ role: 'system', content: systemText }, null, q, {
                detailId,
                section: 'wire-request',
                msgKey: 'wire-msg-system',
                imageCollector,
            }));
        }
        items.forEach((m, i) => {
            blocks.push(renderMessageItem(m, i, q, {
                detailId,
                section: 'wire-request',
                msgKey: `wire-msg-${i}`,
                imageCollector,
            }));
        });

        const otherJson = otherKeys.length
            ? elideBase64Json(Object.fromEntries(otherKeys.map(k => [k, wr[k]])))
            : '';

        const count = (systemText ? 1 : 0) + items.length;
        return `
     <h4>${t`Wire Request`} (${count})</h4>
     <div class="ri-messages">
     ${blocks.join('\n') || `<div class="ri-empty">${t`No wire messages.`}</div>`}
     </div>
     ${otherJson ? `
     <details class="ri-wire-meta" data-ri-key="wire-other-params">
     <summary>${t`Other Params`}</summary>
     <pre class="ri-msg-content">${highlightHtml(otherJson, q)}</pre>
     </details>` : ''}`;
    }

    function buildChatDetailSections(detail) {
        const q = currentDetailSearch;
        const detailId = String(detail.id || '');
        const sections = [];

        const toolCallCount = Array.isArray(detail.responseParts)
            ? detail.responseParts.reduce((count, p) => {
                if (p?.type === 'tool_call') return count + 1;
                if (p?.type === 'plain_text_tool_calls' && Array.isArray(p.calls)) return count + p.calls.length;
                return count;
            }, 0)
            : 0;
        const reasoningCount = Array.isArray(detail.responseParts)
            ? detail.responseParts.filter(p => p?.type === 'reasoning').length
            : 0;
        const respHeaderExtras = [
            toolCallCount > 0 ? `${toolCallCount} ${t`function calls`}` : '',
            reasoningCount > 0 ? `${reasoningCount} ${t`reasoning parts`}` : '',
        ].filter(Boolean).join(', ');
        const responseHeader = respHeaderExtras
            ? `${t`Response Body`} (${(detail.responseText || '').length.toLocaleString()} ${t`chars`}, ${respHeaderExtras})`
            : `${t`Response Body`} (${(detail.responseText || '').length.toLocaleString()} ${t`chars`})`;

        sections.push({
            name: 'response',
            innerHtml: `
     <h4>${responseHeader}</h4>
     ${buildResponseBodyHtml(detail, q)}`,
            images: null,
        });

        const wireImages = new Map();
        sections.push({
            name: 'wire-request',
            innerHtml: buildWireRequestInnerHtml(detail, q, wireImages),
            images: wireImages,
        });

        const toolsSource = (detail.wireRequest && normalizeWireTools(detail.wireRequest).tools.length > 0)
            ? detail.wireRequest
            : (detail.plainTextFunctionCall?.tools?.length
                ? { tools: detail.plainTextFunctionCall.tools, tool_choice: detail.plainTextFunctionCall.toolChoice }
                : detail.wireRequest);
        const toolsInnerHtml = buildToolsSectionHtml(toolsSource, q);
        if (toolsInnerHtml) {
            sections.push({
                name: 'tools',
                innerHtml: toolsInnerHtml,
                images: null,
            });
        }

        const sourceImages = new Map();
        let sourceMessagesHtml = '';
        if (Array.isArray(detail.fullMessages)) {
            for (let i = 0; i < detail.fullMessages.length; i++) {
                sourceMessagesHtml += renderMessageItem(detail.fullMessages[i], i, q, {
                    detailId,
                    section: 'source-messages',
                    msgKey: `source-msg-${i}`,
                    imageCollector: sourceImages,
                });
            }
        }
        sections.push({
            name: 'source-messages',
            innerHtml: `
     <h4>${t`Source Messages`} (${detail.messageCount})</h4>
     <div class="ri-messages">
     ${sourceMessagesHtml || `<div class="ri-empty">${t`No messages captured.`}</div>`}
     </div>`,
            images: sourceImages,
        });

        return sections;
    }

    function buildAbortButton(detail) {
        if (!detail?.abortKind) return '';
        return `<button class="ri-abort menu_button" data-id="${escapeHtml(detail.id)}" data-job-id="${escapeHtml(detail.generationJobId || '')}" data-abort-kind="${escapeHtml(detail.abortKind)}">${escapeHtml(t`Abort Request`)}</button>`;
    }

    function formatNetworkProxy(networkProxy) {
        const scope = networkProxy?.scope;
        if (scope !== 'profile' && scope !== 'global' && scope !== 'direct') {
            return '';
        }
        const label = scope === 'profile'
            ? t`Profile proxy`
            : scope === 'global'
                ? t`Global proxy`
                : t`Direct connection`;
        return networkProxy.url ? `${label} \u00B7 ${networkProxy.url}` : label;
    }

    function buildChatDetailGridHtml(detail) {
        const usage = detail.usage || {};
        const wireReasoningEffort = extractWireReasoningEffort(detail.wireRequest);
        const reasoningEffortRow = wireReasoningEffort != null
            ? `<tr><td>${t`Reasoning Effort`}</td><td class="ri-mono">${escapeHtml(wireReasoningEffort)}</td></tr>`
            : '';
        const networkProxyText = formatNetworkProxy(detail.networkProxy);
        const networkProxyRow = networkProxyText
            ? `<tr><td>${t`Network Proxy`}</td><td class="ri-mono" title="${escapeHtml(networkProxyText)}">${escapeHtml(networkProxyText)}</td></tr>`
            : '';
        const cacheInfo = (usage.cache_read != null || usage.cache_write != null)
            ? `<tr><td>${t`Cache Read`}</td><td>${formatTokens(usage.cache_read)}</td></tr>
     <tr><td>${t`Cache Write`}</td><td>${formatTokens(usage.cache_write)}</td></tr>`
            : '';

        const endpointRow = detail.endpoint
            ? `<tr><td>${t`Endpoint URL`}</td><td class="ri-mono" title="${escapeHtml(detail.endpoint)}">${escapeHtml(detail.endpoint)}</td></tr>`
            : '';
        const keyRow = detail.apiKeyFingerprint
            ? `<tr><td>${t`API Key`}</td><td class="ri-mono" title="${escapeHtml(detail.apiKeyFingerprint)}">${escapeHtml(detail.apiKeyFingerprint)}</td></tr>`
            : '';

        // Two finish-reason fields on the entry:
        //   finishReason        — normalized to OAI vocabulary (stop/length/…)
        //   nativeFinishReason  — provider-original string, verbatim
        // Show the native row whenever we captured one. Only add the normalized
        // row when it exists AND differs from native — otherwise both rows would
        // show the same string for plain-OpenAI providers.
        const native = detail.nativeFinishReason;
        const norm = detail.finishReason;
        const finishRows = [
            native ? `<tr><td>${t`Provider Reason`}</td><td class="ri-mono">${escapeHtml(native)}</td></tr>` : '',
            (norm && norm !== native) ? `<tr><td>${t`Finish Reason`}</td><td class="ri-mono">${escapeHtml(norm)}</td></tr>` : '',
        ].join('');

        const pt = detail.plainTextFunctionCall;
        const ptRows = pt?.enabled
            ? [
                `<tr><td>${t`Plain-Text Function Call`}</td><td><span class="ri-pt-badge">${escapeHtml(t`Plain-Text Function Call`)}</span> ${buildPlainTextStatusBadge(pt.status)}</td></tr>`,
                (Number(detail.attempt || pt.attempt || 1) > 1 || Number(pt.maxAttempts || 1) > 1)
                    ? `<tr><td>${t`Attempt`}</td><td class="ri-mono">${escapeHtml(String(detail.attempt || pt.attempt || 1))} / ${escapeHtml(String(pt.maxAttempts || 1))}</td></tr>`
                    : '',
                detail.retryOf
                    ? `<tr><td>${t`Retry Of`}</td><td><button type="button" class="ri-jump-entry menu_button" data-id="${escapeHtml(detail.retryOf)}">${escapeHtml(String(detail.retryOf).slice(0, 8))}</button></td></tr>`
                    : '',
                Array.isArray(detail.retryEntryIds) && detail.retryEntryIds.length > 0
                    ? `<tr><td>${t`Retry Attempts`}</td><td>${detail.retryEntryIds.map((rid, idx) => `<button type="button" class="ri-jump-entry menu_button" data-id="${escapeHtml(rid)}">#${idx + 2} (${escapeHtml(String(rid).slice(0, 8))})</button>`).join(' ')}</td></tr>`
                    : '',
                detail.originalError
                    ? `<tr><td>${t`Original Error`}</td><td class="ri-error-text">${escapeHtml(detail.originalError)}</td></tr>`
                    : '',
                (pt.finalStatus && pt.finalStatus !== pt.status)
                    ? `<tr><td>${t`Final Status`}</td><td>${buildPlainTextStatusBadge(pt.finalStatus)}</td></tr>`
                    : '',
            ].filter(Boolean).join('')
            : '';

        return `
     <div class="ri-detail-section">
     <h4>${t`Request`}</h4>
     <table class="ri-kv">
     <tr><td>${t`Source`}</td><td>${escapeHtml(detail.source)}</td></tr>
     <tr><td>${t`Model`}</td><td>${escapeHtml(detail.model)}</td></tr>
     ${endpointRow}
     ${keyRow}
     ${networkProxyRow}
     <tr><td>${t`Stream`}</td><td>${detail.stream ? t`Yes` : t`No`}</td></tr>
     <tr><td>${t`Messages`}</td><td>${detail.messageCount}</td></tr>
     <tr><td>${t`Prompt Chars`}</td><td>${(detail.promptCharLength || 0).toLocaleString()}</td></tr>
     <tr><td>${t`Max Tokens`}</td><td>${detail.maxTokens ?? '\u2014'}</td></tr>
     ${reasoningEffortRow}
      </table>
     </div>

     <div class="ri-detail-section">
     <h4>${t`Response`}</h4>
     <table class="ri-kv">
     <tr><td>${t`Status`}</td><td>${statusIcon(detail.status)} ${escapeHtml(detail.status)}</td></tr>
     <tr><td>HTTP</td><td>${detail.httpStatus ?? '\u2014'}</td></tr>
     ${finishRows}
     ${ptRows}
     <tr><td>${t`Duration`}</td><td>${formatDuration(detail.durationMs)}</td></tr>
     <tr><td>${t`Prompt Tokens`}</td><td>${formatTokens(usage.prompt_tokens)}</td></tr>
     <tr><td>${t`Completion Tokens`}</td><td>${formatTokens(usage.completion_tokens)}</td></tr>
     <tr><td>${t`Total Tokens`}</td><td>${formatTokens(usage.total_tokens)}</td></tr>
     ${cacheInfo}
     ${detail.error ? `<tr><td>${t`Error`}</td><td class="ri-error-text">${escapeHtml(detail.error)}</td></tr>` : ''}
     </table>
     </div>`;
    }

    function buildImageDetailGridHtml(detail) {
        const dims = (detail.width && detail.height) ? `${detail.width} \u00D7 ${detail.height}` : '\u2014';
        const endpointRow = detail.endpoint
            ? `<tr><td>${t`Endpoint URL`}</td><td class="ri-mono" title="${escapeHtml(detail.endpoint)}">${escapeHtml(detail.endpoint)}</td></tr>`
            : '';
        const keyRow = detail.apiKeyFingerprint
            ? `<tr><td>${t`API Key`}</td><td class="ri-mono" title="${escapeHtml(detail.apiKeyFingerprint)}">${escapeHtml(detail.apiKeyFingerprint)}</td></tr>`
            : '';

        return `
     <div class="ri-detail-section">
     <h4>${t`Image Generation`}</h4>
     <table class="ri-kv">
     <tr><td>${t`Source`}</td><td>${escapeHtml(detail.source)}</td></tr>
     <tr><td>${t`Model`}</td><td>${escapeHtml(detail.model || '\u2014')}</td></tr>
     ${endpointRow}
     ${keyRow}
     <tr><td>${t`Dimensions`}</td><td>${dims}</td></tr>
     <tr><td>${t`Steps`}</td><td>${detail.steps ?? '\u2014'}</td></tr>
     <tr><td>${t`CFG Scale`}</td><td>${detail.cfgScale ?? '\u2014'}</td></tr>
     <tr><td>${t`Seed`}</td><td>${detail.seed ?? '\u2014'}</td></tr>
     <tr><td>${t`Sampler`}</td><td>${escapeHtml(detail.sampler || '\u2014')}</td></tr>
     </table>
     </div>

     <div class="ri-detail-section">
     <h4>${t`Response`}</h4>
     <table class="ri-kv">
     <tr><td>${t`Status`}</td><td>${statusIcon(detail.status)} ${escapeHtml(detail.status)}</td></tr>
     <tr><td>HTTP</td><td>${detail.httpStatus ?? '\u2014'}</td></tr>
     <tr><td>${t`Duration`}</td><td>${formatDuration(detail.durationMs)}</td></tr>
     <tr><td>${t`Output Format`}</td><td>${escapeHtml(detail.outputFormat || '\u2014')}</td></tr>
     <tr><td>${t`Output Size`}</td><td>${formatBytes(detail.outputSizeBytes)}</td></tr>
     ${detail.error ? `<tr><td>${t`Error`}</td><td class="ri-error-text">${escapeHtml(detail.error)}</td></tr>` : ''}
     </table>
     </div>`;
    }

    function buildImageDetailSections(detail) {
        const sections = [];
        const outputImage = responsePartToImage(detail.outputImage);
        if (outputImage) {
            sections.push({
                name: 'output-image',
                innerHtml: `
     <h4>${t`Output Image`}</h4>
     <div class="ri-msg-images">${imageToHtml(outputImage)}</div>`,
                images: null,
            });
        }
        sections.push({
            name: 'prompt',
            innerHtml: `
     <h4>${t`Prompt`}</h4>
     <pre class="ri-img-prompt">${escapeHtml(detail.prompt || t`(empty)`)}</pre>`,
            images: null,
        });
        if (detail.negativePrompt) {
            sections.push({
                name: 'negative-prompt',
                innerHtml: `
     <h4>${t`Negative Prompt`}</h4>
     <pre class="ri-img-prompt ri-img-neg-prompt">${escapeHtml(detail.negativePrompt)}</pre>`,
                images: null,
            });
        }
        return sections;
    }

    function buildEmbeddingDetailGridHtml(detail) {
        const isRerank = detail.operation === 'rerank';

        const endpointRow = detail.endpoint
            ? `<tr><td>${t`Endpoint URL`}</td><td class="ri-mono" title="${escapeHtml(detail.endpoint)}">${escapeHtml(detail.endpoint)}</td></tr>`
            : '';
        const keyRow = detail.apiKeyFingerprint
            ? `<tr><td>${t`API Key`}</td><td class="ri-mono" title="${escapeHtml(detail.apiKeyFingerprint)}">${escapeHtml(detail.apiKeyFingerprint)}</td></tr>`
            : '';
        const collectionRow = detail.collectionId != null
            ? `<tr><td>${t`Collection`}</td><td class="ri-mono">${escapeHtml(String(detail.collectionId))}</td></tr>`
            : (Array.isArray(detail.collectionIds) && detail.collectionIds.length
                ? `<tr><td>${t`Collections`}</td><td class="ri-mono">${escapeHtml(detail.collectionIds.join(', '))}</td></tr>`
                : '');

        return `
     <div class="ri-detail-section">
     <h4>${isRerank ? t`Rerank` : t`Embedding`}</h4>
     <table class="ri-kv">
     <tr><td>${t`Source`}</td><td>${escapeHtml(detail.source)}</td></tr>
     <tr><td>${t`Model`}</td><td>${escapeHtml(detail.model || '\u2014')}</td></tr>
     <tr><td>${t`Operation`}</td><td>${escapeHtml(detail.operation || 'embed')}</td></tr>
     <tr><td>${t`Route`}</td><td class="ri-mono">${escapeHtml(detail.routeKind || '\u2014')}</td></tr>
     ${endpointRow}
     ${keyRow}
     ${collectionRow}
     <tr><td>${t`Input Count`}</td><td>${(detail.inputCount || 0).toLocaleString()}</td></tr>
     <tr><td>${t`Input Chars`}</td><td>${(detail.inputCharTotal || 0).toLocaleString()}</td></tr>
     <tr><td>${t`Top K`}</td><td>${detail.topK ?? '\u2014'}</td></tr>
     ${!isRerank ? `<tr><td>${t`Threshold`}</td><td>${detail.threshold ?? '\u2014'}</td></tr>` : ''}
     </table>
     </div>

     <div class="ri-detail-section">
     <h4>${t`Response`}</h4>
     <table class="ri-kv">
     <tr><td>${t`Status`}</td><td>${statusIcon(detail.status)} ${escapeHtml(detail.status)}</td></tr>
     <tr><td>HTTP</td><td>${detail.httpStatus ?? '\u2014'}</td></tr>
     <tr><td>${t`Duration`}</td><td>${formatDuration(detail.durationMs)}</td></tr>
     <tr><td>${t`Result Count`}</td><td>${detail.resultCount ?? '\u2014'}</td></tr>
     <tr><td>${t`Vector Dim`}</td><td>${detail.vectorDim ?? '\u2014'}</td></tr>
     ${detail.error ? `<tr><td>${t`Error`}</td><td class="ri-error-text">${escapeHtml(detail.error)}</td></tr>` : ''}
     </table>
     </div>`;
    }

    function buildEmbeddingDetailSections(detail) {
        const q = currentDetailSearch;
        const qLower = q ? q.trim().toLowerCase() : '';
        const isRerank = detail.operation === 'rerank';
        const sections = [];

        // Every foldable row uses the same <details> pattern as chat's
        // renderMessageItem: default-collapsed so the DOM stays cheap even for
        // rerank runs that ship hundreds of documents, and auto-open only when
        // the row's content matches the detail-panel search. Content itself is
        // stored verbatim (no truncation) — matches how chat `fullMessages` and
        // `wireRequest` snapshots preserve request bodies untouched.
        function foldedRow({ key, index, label, extras, body }) {
            const bodyStr = String(body || '');
            const hit = !!(qLower && bodyStr.toLowerCase().includes(qLower));
            const bodyHtml = bodyStr
                ? `<pre class="ri-msg-content">${highlightHtml(bodyStr, q)}</pre>`
                : `<pre class="ri-msg-content">${escapeHtml(t`(empty)`)}</pre>`;
            return `
     <details class="ri-msg${hit ? ' ri-msg-hit' : ''}" data-ri-key="${escapeHtml(key)}"${hit ? ' open' : ''}>
     <summary class="ri-msg-summary">
     ${index != null ? `<span class="ri-msg-index">#${escapeHtml(String(index))}</span>` : ''}
     ${label ? `<span class="ri-msg-role">${escapeHtml(label)}</span>` : ''}
     ${extras || ''}
     <span class="ri-msg-len">${bodyStr.length.toLocaleString()} ${t`chars`}</span>
     </summary>
     ${bodyHtml}
     </details>`;
        }

        // Rerank ships a distinct top-level `query` string alongside its documents;
        // for insert/query/query-multi the sole input text lives in inputTexts so
        // there is no separate Query section to render.
        if (isRerank && detail.query) {
            sections.push({
                name: 'query',
                innerHtml: `<h4>${t`Rerank Query`} (${detail.query.length.toLocaleString()} ${t`chars`})</h4><pre class="ri-msg-content">${highlightHtml(detail.query, q)}</pre>`,
                images: null,
            });
        }

        let inputLabel;
        if (isRerank) inputLabel = t`Documents`;
        else if (detail.routeKind === 'query' || detail.routeKind === 'query-multi') inputLabel = t`Search Text`;
        else inputLabel = t`Input Items`;

        const inputTexts = Array.isArray(detail.inputTexts) ? detail.inputTexts : [];
        const inputTextsHtml = inputTexts.length
            ? inputTexts.map((s, i) => foldedRow({
                key: `emb-input-${s.index ?? i}`,
                index: s.index,
                label: '',
                extras: '',
                body: s.text,
            })).join('\n')
            : `<div class="ri-empty">${t`(no input captured)`}</div>`;

        sections.push({
            name: 'inputs',
            innerHtml: `
     <h4>${inputLabel} (${(detail.inputCount || 0).toLocaleString()})</h4>
     <div class="ri-messages">${inputTextsHtml}</div>`,
            images: null,
        });

        const hits = Array.isArray(detail.hits) ? detail.hits : [];
        if (hits.length) {
            const hitsHtml = hits.map((h, i) => {
                const scoreStr = typeof h.score === 'number' ? h.score.toFixed(4) : '\u2014';
                const extras = [];
                if (h.collectionId) extras.push(`<span class="ri-hit-collection">${escapeHtml(String(h.collectionId))}</span>`);
                if (h.hash != null) extras.push(`<span class="ri-hit-hash">#${escapeHtml(String(h.hash))}</span>`);
                if (h.index != null) extras.push(`<span class="ri-hit-index">${t`idx`} ${escapeHtml(String(h.index))}</span>`);
                extras.push(`<span class="ri-hit-score">${escapeHtml(scoreStr)}</span>`);
                return foldedRow({
                    key: `emb-hit-${i}`,
                    index: i,
                    label: '',
                    extras: extras.join(' '),
                    body: h.text,
                });
            }).join('\n');
            sections.push({
                name: 'hits',
                innerHtml: `
     <h4>${isRerank ? t`Reranked Results` : t`Top Hits`} (${detail.resultCount ?? hits.length})</h4>
     <div class="ri-messages">${hitsHtml}</div>`,
                images: null,
            });
        }

        let wireRequestJson = '';
        if (detail.wireRequest != null) {
            // Base64 media payloads are elided so the wire dump stays readable
            // and the DOM node stays cheap; full bytes remain in the message
            // image previews and the export endpoint.
            wireRequestJson = elideBase64Json(detail.wireRequest);
        }
        if (wireRequestJson) {
            const wireHit = !!(qLower && wireRequestJson.toLowerCase().includes(qLower));
            sections.push({
                name: 'wire-request',
                innerHtml: `
     <details class="ri-wire-meta" data-ri-key="emb-wire-request"${wireHit ? ' open' : ''}>
     <summary><h4 style="display:inline;">${t`Wire Request`} (${wireRequestJson.length.toLocaleString()} ${t`chars`})</h4></summary>
     <pre class="ri-msg-content">${highlightHtml(wireRequestJson, q)}</pre>
     </details>`,
                images: null,
            });
        }

        return sections;
    }

    function buildDetailGridHtml(detail) {
        const type = detail.type || 'chat';
        if (type === 'image') return buildImageDetailGridHtml(detail);
        if (type === 'embedding') return buildEmbeddingDetailGridHtml(detail);
        return buildChatDetailGridHtml(detail);
    }

    function buildDetailSections(detail) {
        const type = detail.type || 'chat';
        if (type === 'image') return buildImageDetailSections(detail);
        if (type === 'embedding') return buildEmbeddingDetailSections(detail);
        return buildChatDetailSections(detail);
    }

    const DETAIL_SCROLLABLE_SELECTOR = '.ri-msg-content, .ri-response-body, .ri-reasoning-body, .ri-tool-desc-full, .ri-param-desc-text, .ri-img-prompt, .ri-tool-call-args';

    function getScrollableSlotKey(el, occurrenceCounts) {
        const ownerDetails = el.closest?.('details[data-ri-key]');
        const ownerRegion = el.closest?.('.ri-pt-call-region[data-region-idx]');
        const scope = ownerDetails
            ? `d:${ownerDetails.getAttribute('data-ri-key')}`
            : (ownerRegion ? `r:${ownerRegion.getAttribute('data-region-idx')}` : 'root');
        const base = `${scope}|${el.className || el.tagName}`;
        const count = occurrenceCounts.get(base) || 0;
        occurrenceCounts.set(base, count + 1);
        return `${base}#${count}`;
    }

    function captureSectionUiState(sectionEl) {
        const detailsOpen = new Map();
        sectionEl.querySelectorAll?.('details[data-ri-key]')?.forEach((el) => {
            const key = el.getAttribute('data-ri-key');
            if (key) detailsOpen.set(key, Boolean(el.open));
        });

        const ptRawModes = new Map();
        sectionEl.querySelectorAll?.('.ri-pt-call-region[data-region-idx]')?.forEach((region) => {
            const idx = region.getAttribute('data-region-idx');
            const toggle = region.querySelector('.ri-pt-raw-toggle');
            if (idx != null && toggle) {
                ptRawModes.set(idx, toggle.getAttribute('data-mode') === 'raw');
            }
        });

        const innerScrolls = new Map();
        const occurrenceCounts = new Map();
        sectionEl.querySelectorAll?.(DETAIL_SCROLLABLE_SELECTOR)?.forEach((el) => {
            const key = getScrollableSlotKey(el, occurrenceCounts);
            if (el.scrollTop > 0 || el.scrollLeft > 0) {
                innerScrolls.set(key, { scrollTop: el.scrollTop, scrollLeft: el.scrollLeft });
            }
        });

        return { detailsOpen, ptRawModes, innerScrolls };
    }

    function restoreSectionUiState(sectionEl, snapshot, { preserveDetailsOpen = true } = {}) {
        if (!snapshot) return;

        if (preserveDetailsOpen && snapshot.detailsOpen.size > 0) {
            sectionEl.querySelectorAll?.('details[data-ri-key]')?.forEach((el) => {
                const key = el.getAttribute('data-ri-key');
                if (key && snapshot.detailsOpen.has(key)) {
                    el.open = snapshot.detailsOpen.get(key);
                }
            });
        }

        if (snapshot.ptRawModes.size > 0) {
            sectionEl.querySelectorAll?.('.ri-pt-call-region[data-region-idx]')?.forEach((region) => {
                const idx = region.getAttribute('data-region-idx');
                if (idx == null || !snapshot.ptRawModes.get(idx)) return;
                const toggle = region.querySelector('.ri-pt-raw-toggle');
                const parsedView = region.querySelector('.ri-pt-parsed-view');
                const rawView = region.querySelector('.ri-pt-raw-view');
                if (parsedView) parsedView.setAttribute('hidden', 'hidden');
                if (rawView) rawView.removeAttribute('hidden');
                if (toggle) {
                    toggle.setAttribute('data-mode', 'raw');
                    toggle.textContent = t`Show Parsed Calls`;
                }
            });
        }

        bindLazyImagePreviews(sectionEl);

        if (snapshot.innerScrolls.size > 0) {
            const occurrenceCounts = new Map();
            sectionEl.querySelectorAll?.(DETAIL_SCROLLABLE_SELECTOR)?.forEach((el) => {
                const key = getScrollableSlotKey(el, occurrenceCounts);
                const saved = snapshot.innerScrolls.get(key);
                if (!saved) return;
                el.scrollTop = saved.scrollTop;
                el.scrollLeft = saved.scrollLeft;
            });
        }
    }

    function captureDetailScrollAnchor(scrollHost, detailBodyEl, unchangedNames, survivingNames) {
        if (!scrollHost || scrollHost.scrollTop <= 0 || !detailBodyEl) return null;
        const hostRect = scrollHost.getBoundingClientRect?.();
        if (!hostRect || hostRect.height <= 0) return null;

        for (const secEl of detailBodyEl.children) {
            const name = secEl.getAttribute?.('data-ri-section');
            if (!name || !survivingNames.has(name)) continue;
            const secRect = secEl.getBoundingClientRect?.();
            if (!secRect || secRect.bottom <= hostRect.top) continue;

            if (unchangedNames.has(name)) {
                const detailsList = secEl.querySelectorAll?.('details[data-ri-key]') || [];
                for (const det of detailsList) {
                    const rect = det.getBoundingClientRect?.();
                    if (rect && rect.bottom > hostRect.top) {
                        return { el: det, topBefore: rect.top };
                    }
                }
            }
            return { el: secEl, topBefore: secRect.top };
        }

        return null;
    }

    function syncDetailAbortButton(detailEl, detail) {
        const header = detailEl?.querySelector?.('.ri-detail-header');
        if (!header) return;
        const existing = header.querySelector('.ri-abort');
        if (!detail?.abortKind) {
            existing?.remove();
            return;
        }
        if (existing) {
            existing.setAttribute('data-id', String(detail.id || ''));
            existing.setAttribute('data-job-id', String(detail.generationJobId || ''));
            existing.setAttribute('data-abort-kind', String(detail.abortKind));
            return;
        }
        const tpl = document.createElement('template');
        tpl.innerHTML = buildAbortButton(detail).trim();
        const btn = tpl.content.firstElementChild;
        if (!btn) return;
        const exportBtn = header.querySelector('.ri-export');
        header.insertBefore(btn, exportBtn || null);
    }

    function mountDetailView(content, detail) {
        clearAllPendingImages();
        if (!detail) {
            content.html(`<div class="ri-detail">
     <div class="ri-detail-header">
     <button class="ri-back menu_button">\u2190 ${t`Back`}</button>
     </div>
     <div class="ri-empty">${t`Failed to load request details.`}</div>
     </div>`);
            return;
        }

        const type = detail.type || 'chat';
        const hasSearch = type === 'chat' || type === 'embedding';
        const gridHtml = buildDetailGridHtml(detail);
        const sections = buildDetailSections(detail);

        for (const sec of sections) {
            commitSectionImages(sec.name, sec.images);
        }

        const sectionsHtml = sections.map(sec => `
     <div class="ri-detail-section" data-ri-section="${escapeHtml(sec.name)}">${sec.innerHtml}
     </div>`).join('\n');

        content.html(`
     <div class="ri-detail" data-detail-id="${escapeHtml(detail.id)}" data-detail-type="${escapeHtml(type)}">
     <div class="ri-detail-header">
     <button class="ri-back menu_button">\u2190 ${t`Back`}</button>
     ${buildAbortButton(detail)}
     <button class="ri-export menu_button" data-id="${escapeHtml(detail.id)}">${t`Export JSON`}</button>
     ${hasSearch ? `<input type="text" class="ri-detail-search text_pole" placeholder="${t`Search in this request...`}" value="${escapeHtml(currentDetailSearch)}" />` : ''}
     </div>

     <div class="ri-detail-grid">${gridHtml}
     </div>

     <div class="ri-detail-body">${sectionsHtml}
     </div>
     </div>`);

        const detailEl = content[0]?.querySelector?.('.ri-detail');
        const gridEl = detailEl?.querySelector?.('.ri-detail-grid');
        if (gridEl) sectionHtmlCache.set(gridEl, gridHtml);
        const bodyEl = detailEl?.querySelector?.('.ri-detail-body');
        if (bodyEl) {
            const byName = new Map(sections.map(s => [s.name, s]));
            for (const secEl of bodyEl.children) {
                const name = secEl.getAttribute?.('data-ri-section');
                const spec = name ? byName.get(name) : null;
                if (spec) sectionHtmlCache.set(secEl, spec.innerHtml);
            }
        }
        bindLazyImagePreviews(content[0]);
    }

    function reconcileDetailSections(content, detail, { preserveDetailsOpen = true, updateHeaderAndGrid = false } = {}) {
        const detailEl = content[0]?.querySelector?.('.ri-detail');
        const type = detail?.type || 'chat';
        if (!detailEl
            || detailEl.getAttribute('data-detail-id') !== String(detail?.id || '')
            || detailEl.getAttribute('data-detail-type') !== type) {
            mountDetailView(content, detail);
            return;
        }

        const gridEl = detailEl.querySelector('.ri-detail-grid');
        const bodyEl = detailEl.querySelector('.ri-detail-body');
        if (!bodyEl) {
            mountDetailView(content, detail);
            return;
        }

        const nextGridHtml = updateHeaderAndGrid ? buildDetailGridHtml(detail) : null;
        const nextSections = buildDetailSections(detail);
        const nextSectionNames = new Set(nextSections.map(s => s.name));
        const existingSections = new Map();
        for (const secEl of Array.from(bodyEl.children)) {
            const name = secEl.getAttribute('data-ri-section');
            if (name) existingSections.set(name, secEl);
        }

        const unchangedSectionNames = new Set();
        for (const spec of nextSections) {
            const existingEl = existingSections.get(spec.name);
            if (existingEl && sectionHtmlCache.get(existingEl) === spec.innerHtml) {
                unchangedSectionNames.add(spec.name);
            }
        }

        const scrollHost = content.closest('.popup-content')[0];
        const prevScrollTop = scrollHost ? scrollHost.scrollTop : null;
        const anchor = captureDetailScrollAnchor(scrollHost, bodyEl, unchangedSectionNames, nextSectionNames);

        if (updateHeaderAndGrid) {
            syncDetailAbortButton(detailEl, detail);
            if (gridEl && nextGridHtml != null && sectionHtmlCache.get(gridEl) !== nextGridHtml) {
                gridEl.innerHTML = nextGridHtml;
                sectionHtmlCache.set(gridEl, nextGridHtml);
            }
        }

        for (const [name, secEl] of existingSections.entries()) {
            if (!nextSectionNames.has(name)) {
                removeSectionImages(name);
                secEl.remove();
                existingSections.delete(name);
            }
        }

        for (let i = 0; i < nextSections.length; i++) {
            const spec = nextSections[i];
            let secEl = existingSections.get(spec.name);
            if (!secEl) {
                commitSectionImages(spec.name, spec.images);
                secEl = document.createElement('div');
                secEl.className = 'ri-detail-section';
                secEl.setAttribute('data-ri-section', spec.name);
                secEl.innerHTML = spec.innerHtml;
                sectionHtmlCache.set(secEl, spec.innerHtml);
                bindLazyImagePreviews(secEl);
            } else if (!unchangedSectionNames.has(spec.name)) {
                const uiState = captureSectionUiState(secEl);
                commitSectionImages(spec.name, spec.images);
                secEl.innerHTML = spec.innerHtml;
                sectionHtmlCache.set(secEl, spec.innerHtml);
                restoreSectionUiState(secEl, uiState, { preserveDetailsOpen });
            }

            const refNode = bodyEl.children[i] || null;
            if (refNode !== secEl) {
                bodyEl.insertBefore(secEl, refNode);
            }
        }

        if (anchor) {
            applyScrollAnchorDelta(scrollHost, anchor);
        } else if (scrollHost && prevScrollTop != null && scrollHost.scrollTop !== prevScrollTop) {
            scrollHost.scrollTop = prevScrollTop;
        }
    }

    function renderDetailInPlace(content, detail, { preserveDetailsOpen = true } = {}) {
        reconcileDetailSections(content, detail, { preserveDetailsOpen, updateHeaderAndGrid: true });
    }

    function stashContentNodes(content) {
        const root = content[0];
        const fragment = document.createDocumentFragment();
        if (root) {
            while (root.firstChild) {
                fragment.appendChild(root.firstChild);
            }
        }
        return fragment;
    }

    function restoreStashedNodes(content, fragment) {
        const root = content[0];
        if (!root) return;
        root.innerHTML = '';
        root.appendChild(fragment);
    }

    function buildListErrorHtml(error) {
        const message = error ? `${t`Failed to load request list.`} (${error})` : t`Failed to load request list.`;
        return `<div class="ri-empty ri-list-error">${escapeHtml(message)}</div>`;
    }

    function renderListResult(content, listResult, { preserveOnError = false, restoreScroll = null } = {}) {
        if (listResult.status === 'stale') {
            return false;
        }
        if (listResult.status === 'ok') {
            content.html(buildListHtml(listResult.items));
            seedRowCellsCache(content[0], listResult.items);
            restoreListScroll(content, restoreScroll);
            return true;
        }
        globalThis.toastr?.error?.(`${t`Failed to load request list.`} (${listResult.error})`, t`Request Inspector`);
        if (!preserveOnError) {
            content.html(buildListErrorHtml(listResult.error));
        }
        return false;
    }

    async function readAbortError(res) {
        let message = `HTTP ${res.status}`;
        try {
            const body = await res.json();
            if (body?.error) message = String(body.error);
        } catch { /* non-JSON error body */ }
        return message;
    }

    async function abortInspectorRequest({ id, jobId, abortKind }) {
        if (abortKind === 'job') {
            const res = await fetch(`/api/generation/${encodeURIComponent(jobId)}/abort`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ source: 'inspector' }),
            });
            if (!res.ok) throw new Error(await readAbortError(res));
            return;
        }
        if (abortKind === 'request') {
            const res = await fetch(`/api/request-inspector/${encodeURIComponent(id)}/abort`, {
                method: 'POST',
                headers: getRequestHeaders(),
            });
            if (!res.ok) throw new Error(await readAbortError(res));
            return;
        }
        throw new Error('not_abortable');
    }

    async function refreshInspectorView(content) {
        if (cachedDetail?.id) {
            const targetId = cachedDetail.id;
            const seq = ++detailRequestSeq;
            const result = await fetchDetail(targetId);
            if (seq !== detailRequestSeq || cachedDetail?.id !== targetId) return;
            if (result.status === 'ok') {
                cachedDetail = result.detail;
                renderDetailInPlace(content, result.detail);
                return;
            }
            if (result.status === 'not_found') {
                cachedDetail = null;
                clearAllPendingImages();
                globalThis.toastr?.info?.(t`Request record not found or expired.`, t`Request Inspector`);
                const listResult = await fetchList(currentSearch);
                if (seq !== detailRequestSeq) return;
                renderListResult(content, listResult);
                return;
            }
            globalThis.toastr?.error?.(`${t`Failed to load request details.`} (${result.error})`, t`Request Inspector`);
            return;
        }
        const listResult = await fetchList(currentSearch);
        if (listResult.status === 'stale') return;
        if (listResult.status === 'ok') {
            renderTableBodyInPlace(content, listResult.items);
            return;
        }
        globalThis.toastr?.error?.(`${t`Failed to load request list.`} (${listResult.error})`, t`Request Inspector`);
    }

    /**
     * 打开请求检查器弹窗；传入 requestId 时直接定位并展示对应请求详情。
     *
     * @param {string} [requestId='']
     */
    async function openRequestInspector(requestId = '') {
        return openInspectorPanel(requestId);
    }

    async function openInspectorPanel(initialRequestId = '') {
        activeSessionCleanup?.();

        const targetId = String(initialRequestId || '').trim();
        const content = $('<div class="ri-container"></div>');
        currentDetailSearch = '';
        currentSearch = '';
        cachedDetail = null;
        clearAllPendingImages();
        content.html(`<div class="ri-loading">${t`Loading...`}</div>`);

        let closed = false;
        let initialLoadPending = true;
        /** @type {{ kind: 'upsert' | 'remove', data: any }[]} */
        const pendingSseEvents = [];
        let searchTimer = null;
        let sseSearchTimer = null;
        let eventSource = null;
        let hasOpenedSse = false;
        let savedListScroll = null;
        let detailLiveRefreshInFlight = false;
        let detailLiveRefreshQueued = false;
        /** @type {'none' | 'opening-detail' | 'returning-to-list'} */
        let navTransitionKind = 'none';
        let openingDetailTargetId = '';
        let detailUpdatedDuringOpen = false;
        let listDirtyDuringTransition = false;

        function clearTimers() {
            if (searchTimer !== null) {
                clearTimeout(searchTimer);
                searchTimer = null;
            }
            if (sseSearchTimer !== null) {
                clearTimeout(sseSearchTimer);
                sseSearchTimer = null;
            }
        }

        function cleanupSession() {
            if (closed) return;
            closed = true;
            clearTimers();
            ++listRequestSeq;
            ++detailRequestSeq;
            navTransitionKind = 'none';
            openingDetailTargetId = '';
            detailUpdatedDuringOpen = false;
            listDirtyDuringTransition = false;
            cachedList = [];
            cachedDetail = null;
            savedListScroll = null;
            clearAllPendingImages();
            if (eventSource) {
                try { eventSource.close(); } catch { /* ignore */ }
                eventSource = null;
            }
            if (activeSessionCleanup === cleanupSession) {
                activeSessionCleanup = null;
            }
        }
        activeSessionCleanup = cleanupSession;

        async function refreshActiveSearchInPlace() {
            const listResult = await fetchList(currentSearch);
            if (closed || cachedDetail || navTransitionKind !== 'none' || listResult.status === 'stale') return;
            if (listResult.status === 'ok') {
                renderTableBodyInPlace(content, listResult.items);
                return;
            }
            globalThis.toastr?.error?.(`${t`Failed to load request list.`} (${listResult.error})`, t`Request Inspector`);
        }

        async function refreshActiveDetailInPlace(expectedId) {
            if (closed || !expectedId || cachedDetail?.id !== expectedId) return;
            if (detailLiveRefreshInFlight) {
                detailLiveRefreshQueued = true;
                return;
            }
            detailLiveRefreshInFlight = true;
            detailLiveRefreshQueued = false;
            const seq = ++detailRequestSeq;
            try {
                const result = await fetchDetail(expectedId);
                if (closed || seq !== detailRequestSeq || cachedDetail?.id !== expectedId) return;
                if (result.status === 'ok') {
                    cachedDetail = result.detail;
                    renderDetailInPlace(content, result.detail);
                }
            } finally {
                detailLiveRefreshInFlight = false;
                if (detailLiveRefreshQueued && !closed && cachedDetail?.id === expectedId) {
                    detailLiveRefreshQueued = false;
                    void refreshActiveDetailInPlace(expectedId);
                }
            }
        }

        function scheduleSseSearchRefresh() {
            if (sseSearchTimer !== null) {
                clearTimeout(sseSearchTimer);
            }
            sseSearchTimer = setTimeout(() => {
                sseSearchTimer = null;
                if (closed || cachedDetail || initialLoadPending || navTransitionKind !== 'none') return;
                void refreshActiveSearchInPlace();
            }, SSE_SEARCH_REFRESH_DEBOUNCE_MS);
        }

        function flushDeferredListRefresh() {
            if (!listDirtyDuringTransition || closed || cachedDetail || navTransitionKind !== 'none') return;
            listDirtyDuringTransition = false;
            if (currentSearch.trim()) {
                scheduleSseSearchRefresh();
            } else {
                renderTableBodyInPlace(content, cachedList);
            }
        }

        function handleLiveEvent(kind, payload) {
            if (closed) return;
            if (kind === 'remove') {
                const next = applySseRemove(cachedList, payload?.id);
                if (next !== cachedList) {
                    cachedList = next;
                    if (navTransitionKind !== 'none') {
                        listDirtyDuringTransition = true;
                    } else if (!cachedDetail) {
                        renderTableBodyInPlace(content, cachedList);
                    }
                }
                return;
            }
            if (kind === 'upsert') {
                if (navTransitionKind === 'opening-detail') {
                    if (!currentSearch.trim()) {
                        cachedList = applySseUpsert(cachedList, payload);
                    }
                    listDirtyDuringTransition = true;
                    if (payload?.id && payload.id === openingDetailTargetId) {
                        detailUpdatedDuringOpen = true;
                    }
                    return;
                }
                if (navTransitionKind === 'returning-to-list') {
                    if (!currentSearch.trim()) {
                        cachedList = applySseUpsert(cachedList, payload);
                    }
                    listDirtyDuringTransition = true;
                    return;
                }
                if (cachedDetail) {
                    if (!currentSearch.trim()) {
                        cachedList = applySseUpsert(cachedList, payload);
                    }
                    if (payload?.id && payload.id === cachedDetail.id) {
                        void refreshActiveDetailInPlace(cachedDetail.id);
                    }
                    return;
                }
                if (currentSearch.trim()) {
                    scheduleSseSearchRefresh();
                    return;
                }
                cachedList = applySseUpsert(cachedList, payload);
                renderTableBodyInPlace(content, cachedList);
            }
        }

        function onSsePayload(kind, event) {
            if (closed) return;
            let data;
            try {
                data = JSON.parse(event?.data || '');
            } catch {
                return;
            }
            if (initialLoadPending) {
                pendingSseEvents.push({ kind, data });
                return;
            }
            handleLiveEvent(kind, data);
        }

        const ES = EventSourceCtor ?? globalThis.EventSource;
        if (typeof ES === 'function') {
            try {
                eventSource = new ES('/api/request-inspector/events');
                eventSource.addEventListener('open', () => {
                    if (closed) return;
                    if (hasOpenedSse && !initialLoadPending) {
                        if (cachedDetail?.id) {
                            if (cachedDetail.status === 'running') {
                                void refreshActiveDetailInPlace(cachedDetail.id);
                            }
                        } else {
                            void refreshActiveSearchInPlace();
                        }
                    }
                    hasOpenedSse = true;
                });
                eventSource.addEventListener('upsert', (event) => onSsePayload('upsert', event));
                eventSource.addEventListener('remove', (event) => onSsePayload('remove', event));
            } catch (err) {
                console.error(`[${MODULE_NAME}] Failed to open live update stream:`, err);
                eventSource = null;
            }
        }

        content.on('click', '.ri-filter-btn', function () {
            currentFilter = $(this).data('filter');
            content[0]?.querySelectorAll?.('.ri-filter-btn').forEach((btn) => {
                btn.classList.toggle('active', btn.getAttribute('data-filter') === currentFilter);
            });
            renderTableBodyInPlace(content, cachedList, { preserveScrollAnchor: false });
        });

        content.on('input', '.ri-search-input', function () {
            currentSearch = $(this).val() || '';
            clearTimers();
            searchTimer = setTimeout(() => {
                searchTimer = null;
                if (closed || cachedDetail) return;
                void refreshActiveSearchInPlace();
            }, SEARCH_DEBOUNCE_MS);
        });

        content.on('click', '.ri-row, .ri-jump-entry', async function () {
            const id = $(this).data('id');
            if (!id) return;
            clearTimers();
            const prevDetail = cachedDetail;
            const prevScroll = prevDetail
                ? { scrollTop: content.closest('.popup-content')[0]?.scrollTop ?? 0, scrollLeft: 0 }
                : captureListScroll(content);
            if (!prevDetail) {
                savedListScroll = prevScroll;
            }
            const stashedNodes = stashContentNodes(content);
            content.html(`<div class="ri-loading">${t`Loading...`}</div>`);
            navTransitionKind = 'opening-detail';
            openingDetailTargetId = String(id);
            detailUpdatedDuringOpen = false;
            listDirtyDuringTransition = false;
            const seq = ++detailRequestSeq;
            const result = await fetchDetail(id);
            if (closed || seq !== detailRequestSeq) return;
            const shouldRefreshOpenedDetail = detailUpdatedDuringOpen;
            navTransitionKind = 'none';
            openingDetailTargetId = '';
            detailUpdatedDuringOpen = false;
            if (result.status === 'ok') {
                listDirtyDuringTransition = false;
                currentDetailSearch = '';
                cachedDetail = result.detail;
                mountDetailView(content, result.detail);
                content.closest('.popup-content').scrollTop(0);
                if (shouldRefreshOpenedDetail) {
                    void refreshActiveDetailInPlace(result.detail.id);
                }
                return;
            }
            if (result.status === 'not_found') {
                globalThis.toastr?.info?.(t`Request record not found or expired.`, t`Request Inspector`);
                if (prevDetail) {
                    listDirtyDuringTransition = false;
                    cachedDetail = prevDetail;
                    restoreStashedNodes(content, stashedNodes);
                    const scrollHost = content.closest('.popup-content')[0];
                    if (scrollHost) scrollHost.scrollTop = prevScroll.scrollTop;
                } else {
                    cachedDetail = null;
                    listDirtyDuringTransition = false;
                    const listResult = await fetchList(currentSearch);
                    if (closed) return;
                    if (listResult.status === 'ok') {
                        renderListResult(content, listResult, { restoreScroll: prevScroll });
                    } else if (listResult.status !== 'stale') {
                        restoreStashedNodes(content, stashedNodes);
                        restoreListScroll(content, prevScroll);
                        flushDeferredListRefresh();
                        globalThis.toastr?.error?.(`${t`Failed to load request list.`} (${listResult.error})`, t`Request Inspector`);
                    }
                }
                return;
            }
            cachedDetail = prevDetail;
            restoreStashedNodes(content, stashedNodes);
            if (prevDetail) {
                listDirtyDuringTransition = false;
                const scrollHost = content.closest('.popup-content')[0];
                if (scrollHost) scrollHost.scrollTop = prevScroll.scrollTop;
            } else {
                restoreListScroll(content, prevScroll);
                flushDeferredListRefresh();
            }
            globalThis.toastr?.error?.(`${t`Failed to load request details.`} (${result.error})`, t`Request Inspector`);
        });

        content.on('click', '.ri-pt-raw-toggle', function () {
            const $btn = $(this);
            const $region = $btn.closest('.ri-pt-call-region');
            const showingRaw = $btn.attr('data-mode') === 'raw';
            if (showingRaw) {
                $region.find('.ri-pt-raw-view').attr('hidden', 'hidden');
                $region.find('.ri-pt-parsed-view').removeAttr('hidden');
                $btn.attr('data-mode', 'parsed').text(t`Show Call Raw Text`);
            } else {
                $region.find('.ri-pt-parsed-view').attr('hidden', 'hidden');
                $region.find('.ri-pt-raw-view').removeAttr('hidden');
                $btn.attr('data-mode', 'raw').text(t`Show Parsed Calls`);
            }
        });

        content.on('click', '.ri-abort, .ri-abort-btn', async function (event) {
            event.stopPropagation();
            const $btn = $(this);
            const id = String($btn.attr('data-id') || '');
            const jobId = String($btn.attr('data-job-id') || '');
            const abortKind = String($btn.attr('data-abort-kind') || '');
            if (!abortKind) return;
            $btn.prop('disabled', true);
            try {
                await abortInspectorRequest({ id, jobId, abortKind });
                toastr.success(t`Request aborted.`, t`Request Inspector`);
                if (!closed) {
                    await refreshInspectorView(content);
                }
            } catch (err) {
                console.error(`[${MODULE_NAME}] Failed to abort request:`, err);
                toastr.error(t`Failed to abort request.`, t`Request Inspector`);
            } finally {
                $btn.prop('disabled', false);
            }
        });

        content.on('click', '.ri-back', async function () {
            clearTimers();
            const navSeq = ++detailRequestSeq;
            currentDetailSearch = '';
            cachedDetail = null;
            clearAllPendingImages();
            const scrollToRestore = savedListScroll || { scrollTop: 0, scrollLeft: 0 };
            savedListScroll = null;
            navTransitionKind = 'returning-to-list';
            openingDetailTargetId = '';
            detailUpdatedDuringOpen = false;
            listDirtyDuringTransition = false;
            const listResult = await fetchList(currentSearch);
            if (closed || navSeq !== detailRequestSeq) return;
            navTransitionKind = 'none';
            renderListResult(content, listResult, { restoreScroll: scrollToRestore });
            flushDeferredListRefresh();
        });

        content.on('input', '.ri-detail-search', function () {
            currentDetailSearch = $(this).val() || '';
            if (!cachedDetail) return;
            const detailType = cachedDetail.type || 'chat';
            if (detailType === 'chat' || detailType === 'embedding') {
                reconcileDetailSections(content, cachedDetail, { preserveDetailsOpen: false, updateHeaderAndGrid: false });
            }
        });

        content.on('click', '.ri-export', function () {
            const id = normalizeRequestId($(this).data('id'));
            if (!id) return;
            const a = document.createElement('a');
            a.href = `/api/request-inspector/${encodeURIComponent(id)}/export`;
            a.download = '';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
        });

        // Open popup immediately with loading placeholder before fetching data.
        callGenericPopup(content, POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            leftAlign: true,
            okButton: t`Close`,
            allowVerticalScrolling: true,
            onClose: cleanupSession,
        });

        if (targetId) {
            const seq = ++detailRequestSeq;
            const result = await fetchDetail(targetId);
            if (closed || seq !== detailRequestSeq) return;
            if (result.status === 'ok') {
                cachedDetail = result.detail;
                mountDetailView(content, result.detail);
            } else {
                cachedDetail = null;
                if (result.status === 'not_found') {
                    globalThis.toastr?.info?.(t`Request record not found or expired.`, t`Request Inspector`);
                } else {
                    globalThis.toastr?.error?.(`${t`Failed to load request details.`} (${result.error})`, t`Request Inspector`);
                }
                const listResult = await fetchList();
                if (closed) return;
                renderListResult(content, listResult);
            }
        } else {
            const listResult = await fetchList();
            if (closed) return;
            renderListResult(content, listResult);
        }

        initialLoadPending = false;
        if (!closed && pendingSseEvents.length > 0) {
            const queued = pendingSseEvents.splice(0, pendingSseEvents.length);
            for (const ev of queued) {
                handleLiveEvent(ev.kind, ev.data);
            }
        } else {
            pendingSseEvents.length = 0;
        }
    }

    return { openRequestInspector };
}
