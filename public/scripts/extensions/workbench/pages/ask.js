// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Unified Workbench Agent page: multi-session AI troubleshooting & authoring
// backed by LukerVfs (`/api/ai/vfs/*`), browser Page Bridge (`/api/ai/page/action`),
// inline collapsible Unified Diff cards with 3-way non-destructive Undo
// (`ai-vfs-turn-v1`), context-usage ring, and manual/automatic compaction.
// In-flight runs are isolated by runId / sessionId so switching sessions
// mid-flight never bleeds progress or stop controls across sessions.

import { i18n, i18nFormat, translate } from '../i18n.js';
import { h, put, clear, formatTokens, relativeTime, copyText } from '../../../lens-shared/util.js';
import { confirmDialog } from '../../../lens-shared/ui.js';
import { icon } from '../icons.js';
import {
    button,
    iconButton,
    helpButton,
    msgActions,
    select,
} from '../ui/components.js';
import { createChatScrollController } from '../ui/chat-scroll.js';
import { renderMarkdown } from '../ui/markdown.js';
import {
    AI_VFS_TURN_UNDO_KIND,
    buildAskHistory,
    fetchAiVfsTurnSummary,
    readLabel,
    readsSummary,
    revertAiVfsTurn,
    runAsk,
    sanitizeReplayableToolMessages,
} from '../model/ask.js';
import {
    DEFAULT_CONTEXT_BUDGET,
    DEFAULT_RESPONSE_RESERVE,
    compactAgentHistory,
    computeCompactionThreshold,
    estimateMessageTokens,
    groupExchangeBlocks,
} from '../model/compaction.js';
import { titleFrom, toSessionSummary } from '../model/sessions.js';
import { withActivityLease } from '../model/activity.js';
import { isPageForeground } from '../../../lib/system-notification.js';
import {
    createImageAttachmentTray,
    renderMessageAttachments,
} from '../../../lens-shared/image-attachments.js';
import {
    collectAttachmentPathsFromRecords,
    normalizeImageAttachments,
} from '../../../lib/multimodal-messages.js';
import {
    copyChatAttachments,
    deleteChatAttachments,
    isAiAttachmentPath,
    rewriteAttachmentsWithCopyMap,
    uploadChatAttachments,
} from '../../../lib/chat-attachments-store.js';
import {
    CHAT_ARCHIVE_KINDS,
    buildArchiveFilenameStem,
    buildChatSessionExport,
    importChatSessionArchive,
    triggerBlobDownload,
} from '../../../lens-shared/chat-session-archive.js';

const CHIP_KEYS = [
    'Why was this reply written this way',
    'Why did that error happen',
    'Why did world book or variables not work',
    'Which extension uses the most tokens',
    'Write a bug report for me with the debug info',
];

const WS_NAME_KEYS = {
    memory: 'Memory graph config',
    memory_graph: 'Memory graph content',
    orch: 'Orchestration',
    sd: 'Image Generation',
    preset: 'Preset',
    card: 'Character card',
    world: 'World book',
};

export function chips() {
    return CHIP_KEYS.map(i18n);
}

export function wsName(id) {
    const key = WS_NAME_KEYS[id];
    return key ? i18n(key) : '';
}

function scopeKey(scope) {
    const kind = String(scope?.scope || 'global').trim().toLowerCase();
    if (kind === 'character') {
        return `character:${String(scope?.avatar || '').trim()}`;
    }
    if (kind === 'preset') {
        const ref = scope?.target ?? null;
        if (ref && typeof ref === 'object') {
            const origin = ref.origin && typeof ref.origin === 'object'
                ? `${String(ref.origin.kind || '')}:${String(ref.origin.avatar || '')}`
                : '';
            return `preset:${String(ref.collection || 'openai')}:${String(ref.name || '')}:${origin}`;
        }
        return `preset:${String(scope?.collection || 'openai')}`;
    }
    if (kind === 'chat') {
        const t = scope?.target;
        if (!t) return 'chat:active';
        return t.is_group
            ? `chat:group:${String(t.id || '')}`
            : `chat:${String(t.avatar_url || '')}:${String(t.file_name || '')}`;
    }
    return 'global';
}

function isHiddenUserTurn(t) {
    return Boolean(t?.role === 'user' && (t.hiddenFromUi || t.hidden));
}

function aiDisplayText(t) {
    return String(t?.answer ?? t?.text ?? t?.summary ?? '');
}

function mergeTurnWithCheckpoints(baseTurns, {
    turnId = '',
    aiTurn = null,
    compactionEvents = [],
    anchorUserAt = 0,
} = {}) {
    const next = Array.isArray(baseTurns) ? baseTurns.slice() : [];
    const preEvents = [];
    const midEvents = [];
    if (Array.isArray(compactionEvents)) {
        for (const ev of compactionEvents) {
            if (!ev || !String(ev.summaryText || '').trim()) continue;
            if (ev.placement === 'before-ai') midEvents.push(ev);
            else preEvents.push(ev);
        }
    }

    const toCompactionTurn = (ev) => ({
        role: 'compaction',
        ...(ev.id ? { compactionId: ev.id } : {}),
        reason: ev.reason || 'auto',
        placement: ev.placement || 'before-user',
        beforeTokens: ev.beforeTokens,
        afterTokens: ev.afterTokens,
        summaryText: ev.summaryText,
        at: ev.at || Date.now(),
    });

    const hasCompaction = (ev) => next.some(t => (
        t?.role === 'compaction'
        && (
            (ev.id && t.compactionId === ev.id)
            || (t.at === ev.at && t.summaryText === ev.summaryText && t.placement === (ev.placement || 'before-user'))
        )
    ));

    const findAnchorUserIdx = () => {
        if (anchorUserAt) {
            for (let idx = next.length - 1; idx >= 0; idx -= 1) {
                if (next[idx]?.role === 'user' && next[idx].at === anchorUserAt) return idx;
            }
        }
        for (let idx = next.length - 1; idx >= 0; idx -= 1) {
            if (next[idx]?.role === 'user') return idx;
        }
        return -1;
    };

    const newPre = preEvents.filter(ev => !hasCompaction(ev)).map(toCompactionTurn);
    if (newPre.length > 0) {
        const userIdx = findAnchorUserIdx();
        if (userIdx >= 0) next.splice(userIdx, 0, ...newPre);
        else next.push(...newPre);
    }

    let existingAiIdx = -1;
    if (turnId) {
        for (let idx = next.length - 1; idx >= 0; idx -= 1) {
            if (next[idx]?.role === 'ai' && next[idx].turnId === turnId) {
                existingAiIdx = idx;
                break;
            }
        }
    }

    const newMid = midEvents.filter(ev => !hasCompaction(ev)).map(toCompactionTurn);
    if (newMid.length > 0) {
        if (existingAiIdx >= 0) {
            next.splice(existingAiIdx, 0, ...newMid);
            existingAiIdx += newMid.length;
        } else {
            next.push(...newMid);
        }
    }

    if (aiTurn) {
        if (existingAiIdx >= 0) {
            next[existingAiIdx] = aiTurn;
        } else {
            next.push(aiTurn);
        }
    }

    return next;
}

function summarizeToolTraceSteps(toolMessages) {
    const valid = sanitizeReplayableToolMessages(toolMessages);
    if (!valid.length) return [];
    const resultsById = new Map();
    for (const m of valid) {
        if (m.role === 'tool' && m.tool_call_id) {
            const raw = typeof m.content === 'string'
                ? m.content
                : (Array.isArray(m.content) ? m.content.map(p => (p?.type === 'text' ? p.text : '[Attachment]')).join(' ') : JSON.stringify(m.content ?? ''));
            resultsById.set(m.tool_call_id, raw);
        }
    }
    const steps = [];
    for (const m of valid) {
        if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
        for (const call of m.tool_calls) {
            const name = String(call?.function?.name || call?.name || '').trim();
            if (!name) continue;
            const argsText = typeof call?.function?.arguments === 'string'
                ? call.function.arguments
                : JSON.stringify(call?.function?.arguments ?? {});
            const resultText = resultsById.get(call.id) || '';
            steps.push({ name, argsText, resultText });
        }
    }
    return steps;
}

function renderUnifiedDiffPre(diffText) {
    const pre = h('pre', { class: 'wb-diff-pre' });
    const lines = String(diffText || '').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        let cls = 'wb-diff-line';
        if (line.startsWith('+++') || line.startsWith('---')) cls += ' is-file';
        else if (line.startsWith('@@')) cls += ' is-hunk';
        else if (line.startsWith('+')) cls += ' is-add';
        else if (line.startsWith('-')) cls += ' is-del';
        pre.appendChild(h('span', { class: cls, text: `${line}${i < lines.length - 1 ? '\n' : ''}` }));
    }
    return pre;
}

function formatChangeLine(change) {
    const action = String(change?.action || 'modify');
    const name = String(change?.label || change?.path || change?.resourceId || '');
    return `${action}: ${name}`;
}

function buildContextRingSvg(pct) {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const r = 7;
    const circ = 2 * Math.PI * r;
    // downstream-limit(ui-layout): SVG progress ring stroke-dashoffset represents 0-100 percent circumference
    const clamped = Math.max(0, Math.min(100, pct));
    const offset = circ * (1 - clamped / 100);
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 18 18');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'wb-ctx-ring-svg');

    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('cx', '9');
    track.setAttribute('cy', '9');
    track.setAttribute('r', String(r));
    track.setAttribute('fill', 'none');
    track.setAttribute('stroke', 'currentColor');
    track.setAttribute('stroke-opacity', '0.22');
    track.setAttribute('stroke-width', '2.2');
    svg.appendChild(track);

    const bar = document.createElementNS(SVG_NS, 'circle');
    bar.setAttribute('cx', '9');
    bar.setAttribute('cy', '9');
    bar.setAttribute('r', String(r));
    bar.setAttribute('fill', 'none');
    bar.setAttribute('stroke', 'currentColor');
    bar.setAttribute('stroke-width', '2.2');
    bar.setAttribute('stroke-dasharray', String(circ.toFixed(2)));
    bar.setAttribute('stroke-dashoffset', String(offset.toFixed(2)));
    bar.setAttribute('transform', 'rotate(-90 9 9)');
    svg.appendChild(bar);
    return svg;
}

export function createAskPage(app) {
    const store = app.sessions;
    const side = h('aside', { class: 'wb-src' });
    const chatHead = h('div', { class: 'wb-chat-head' });
    const body = h('div', { class: 'wb-chat-body', 'data-luker-ai-ignore-interact': 'true' });
    const bodyScroll = createChatScrollController(body);
    const input = h('textarea', {
        class: 'wb-input',
        rows: 1,
        placeholder: i18n('Ask anything, for example: why did she suddenly forget yesterday?'),
        'aria-label': translate('AI Assistant', 'wb_ai_assistant'),
    });
    const sendBtn = button(i18n('Send'), () => send(), { iconName: 'send', className: 'is-primary wb-send' });
    const chipsRow = h('div', { class: 'wb-chips' });
    const opts = h('div', { class: 'wb-composer-opts' });
    const composer = h('div', { class: 'wb-composer' });
    const attachmentTray = createImageAttachmentTray({
        composerEl: composer,
        textareaEl: input,
        acceptMode: 'all',
        buttonClass: 'wb-att-btn',
        onError: (msg) => app.toast(msg, { error: true }),
    });
    put(
        composer,
        chipsRow,
        attachmentTray.trayEl,
        h('div', { class: 'wb-input-row' }, attachmentTray.attachButton, attachmentTray.fileInput, input, sendBtn),
        opts,
    );
    const chat = h('section', { class: 'wb-chat' }, chatHead, body, composer);
    const splitWrap = h('div', { class: 'wb-ask-split is-split' }, side, chat);
    const el = h('div', { class: 'wb-page wb-ask-page' }, splitWrap);

    function syncInputPlaceholder() {
        input.placeholder = i18n('Ask anything, for example: why did she suddenly forget yesterday?');
    }

    function paintChips() {
        clear(chipsRow);
        put(chipsRow, chips().map(c => h('button', {
            type: 'button',
            class: 'wb-chip',
            onClick: () => {
                input.value = c;
                grow();
                input.focus({ preventScroll: true });
            },
        }, c)));
    }
    syncInputPlaceholder();
    paintChips();

    let session = null;
    let pendingSessionId = '';
    let pinnedForeignSessionId = '';
    let pinnedFromContextKey = '';
    let recentSessions = [];
    const sessionScopes = new Map();
    let selectionVersion = 0;
    let pendingNewSelection = -1;
    let refreshVersion = 0;
    const activeRuns = new Map();
    const pendingSessions = new Set();
    let sideOpen = false;
    let deleting = false;
    let archiving = false;
    let compacting = false;
    const importFileInput = h('input', {
        type: 'file',
        accept: '.json,.zip,application/json,application/zip',
        hidden: true,
        dataset: { wbAskImportFile: 'true' },
        onChange: (ev) => {
            const file = ev.target?.files?.[0];
            if (ev.target) ev.target.value = '';
            if (file) void handleImportAskFile(file);
        },
    });
    el.appendChild(importFileInput);
    let counts = null;
    let undoingKey = '';
    let historySelectControl = null;
    let renderedSessionId = '';
    let renderedLocaleSig = '';
    let renderedForkedFrom = '';
    let emptyNode = null;
    let forkNoteNode = null;
    let renderedTurns = [];
    let liveState = null;
    const diffCardErrors = new Map();
    const localUndoneTurnIds = new Set();

    const getCtx = () => app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

    function validChatTarget(t) {
        if (!t || typeof t !== 'object') return null;
        if (t.is_group === true && typeof t.id === 'string' && t.id) return { is_group: true, id: t.id };
        if (t.is_group !== true && typeof t.avatar_url === 'string' && t.avatar_url && typeof t.file_name === 'string' && t.file_name) {
            return {
                is_group: false,
                avatar_url: t.avatar_url,
                file_name: t.file_name,
                ...(typeof t.char_name === 'string' && t.char_name ? { char_name: t.char_name } : {}),
            };
        }
        return null;
    }

    function currentScope() {
        const snap = app.snapshot?.();
        const ctx = getCtx();
        const resolved = validChatTarget(ctx?.resolveChatStateTarget?.()) || validChatTarget(snap?.chat?.target);
        if (resolved) return { scope: 'chat', target: resolved };
        if (ctx?.groupId && Array.isArray(ctx.groups)) {
            const g = ctx.groups.find(x => String(x.id) === String(ctx.groupId));
            const id = String(g?.chat_id || snap?.chat?.chatId || '').trim();
            if (id) return { scope: 'chat', target: { is_group: true, id } };
        }
        const ch = Array.isArray(ctx?.characters) ? ctx.characters[ctx?.characterId] : null;
        const avatar = String(ch?.avatar || snap?.card?.avatar || '').trim();
        const file = String(ch?.chat || snap?.chat?.chatId || '').trim();
        if (avatar && file) {
            return { scope: 'chat', target: { is_group: false, avatar_url: avatar, file_name: file } };
        }
        const rawChatId = ctx?.getCurrentChatId?.();
        const hasChatId = Boolean(snap?.chat?.chatId || (typeof rawChatId === 'string' && rawChatId));
        return hasChatId ? { scope: 'chat' } : { scope: 'global' };
    }

    function currentCharAvatar() {
        const ctx = getCtx();
        if (ctx) {
            if (ctx.groupId) return '';
            const fromCtx = String(ctx.characters?.[ctx.characterId]?.avatar || '').trim();
            if (fromCtx) return fromCtx;
        }
        const snap = app.snapshot?.();
        if (snap?.chat?.target?.is_group) return '';
        return String(snap?.chat?.character?.avatar || snap?.card?.avatar || '').trim();
    }

    function currentPresetRef() {
        const ctx = getCtx();
        if (ctx?.presets?.getSelected) {
            const selected = ctx.presets.getSelected('openai');
            if (selected?.name) return JSON.parse(JSON.stringify(selected));
        }
        const snap = app.snapshot?.();
        if (snap?.preset?.ref?.name) return JSON.parse(JSON.stringify(snap.preset.ref));
        if (snap?.preset?.name) return { collection: 'openai', name: String(snap.preset.name) };
        return null;
    }

    function relatedLegacyIterateScopes(primaryScope = currentScope()) {
        const seen = new Set([scopeKey(primaryScope)]);
        const extras = [];
        const addIfNew = (candidate) => {
            if (!candidate) return;
            const k = scopeKey(candidate);
            if (!seen.has(k)) {
                seen.add(k);
                extras.push(candidate);
            }
        };
        const avatar = currentCharAvatar();
        if (avatar) addIfNew({ scope: 'character', avatar });
        const ref = currentPresetRef();
        if (ref) addIfNew({ scope: 'preset', target: ref });
        addIfNew({ scope: 'global' });
        return extras;
    }

    function allActiveContextScopes() {
        const primary = currentScope();
        return [primary, ...relatedLegacyIterateScopes(primary)];
    }

    function activeContextKey() {
        return allActiveContextScopes().map(scopeKey).join('|');
    }

    function isScopeInCurrentContext(sOpts) {
        const targetKey = scopeKey(sOpts);
        return allActiveContextScopes().some(s => scopeKey(s) === targetKey);
    }

    let activeScopeKey = activeContextKey();

    function scopeOf(s) {
        const entry = s?.id ? sessionScopes.get(s.id) : null;
        return entry?.scopeOpts || currentScope();
    }

    function activeRunForSession(sessionId) {
        if (!sessionId) return null;
        for (const run of activeRuns.values()) {
            if (run.sessionId === sessionId) return run;
        }
        return null;
    }

    function currentBusy() {
        return Boolean(
            compacting
            || (session?.id && (activeRunForSession(session.id) || pendingSessions.has(session.id)))
            || (!session && pendingNewSelection === selectionVersion),
        );
    }

    function getBudgetConfig() {
        const raw = app.source?.resolveAskBudget?.();
        return {
            maxContext: Number(raw?.maxContext) > 0 ? Number(raw.maxContext) : DEFAULT_CONTEXT_BUDGET,
            maxTokens: Number(raw?.maxTokens) >= 0 ? Number(raw.maxTokens) : DEFAULT_RESPONSE_RESERVE,
            acceptsImages: raw?.acceptsImages !== false,
            acceptsFiles: raw?.acceptsFiles === true,
        };
    }

    function findCompactableUserTurnIndices(turns) {
        const list = Array.isArray(turns) ? turns : [];
        let startIdx = 0;
        for (let idx = list.length - 1; idx >= 0; idx -= 1) {
            if (list[idx]?.role === 'compaction' && String(list[idx]?.summaryText || '').trim()) {
                startIdx = idx + 1;
                break;
            }
        }
        const userIndices = [];
        const standaloneAiIndices = [];
        for (let idx = startIdx; idx < list.length; idx += 1) {
            const t = list[idx];
            if (t?.role === 'user') {
                const next = list[idx + 1];
                if (next && next.role === 'ai' && !next.error && aiDisplayText(next).trim()) {
                    userIndices.push(idx);
                    idx += 1;
                }
            } else if (t?.role === 'ai' && !t.error && aiDisplayText(t).trim()) {
                standaloneAiIndices.push(idx);
            }
        }
        return { startIdx, userIndices, standaloneAiIndices };
    }

    function getCurrentContextStats() {
        const budget = getBudgetConfig();
        const threshold = computeCompactionThreshold(budget);
        const turns = session?.turns || [];
        const activeRun = session?.id ? activeRunForSession(session.id) : null;
        let usedTokens = 0;
        if (activeRun && activeRun.estimatedTokens > 0) {
            usedTokens = activeRun.estimatedTokens;
        } else if (turns.length > 0) {
            const historyMsgs = buildAskHistory(turns);
            const lastAi = [...turns].reverse().find(t => t?.role === 'ai' && !t.error);
            const lastIdx = lastAi ? turns.lastIndexOf(lastAi) : -1;
            const lastCompactIdx = turns.reduce((acc, t, idx) => (t?.role === 'compaction' ? idx : acc), -1);
            if (lastAi && lastIdx > lastCompactIdx && lastAi.usage) {
                const p = Number(lastAi.usage.prompt_tokens) || 0;
                const c = Number(lastAi.usage.completion_tokens) || 0;
                if (p + c > 0) usedTokens = p + c;
            }
            if (!usedTokens) {
                usedTokens = estimateMessageTokens(historyMsgs);
            }
        }
        // downstream-limit(ui-layout): context-usage ring percentage display spans 0-100 percent of threshold
        const pct = threshold > 0 ? Math.min(100, Math.round((usedTokens / threshold) * 100)) : 0;
        const { userIndices, standaloneAiIndices } = findCompactableUserTurnIndices(turns);
        const canCompact = !currentBusy()
            && Boolean(session?.id)
            && (
                userIndices.length >= 2
                || (userIndices.length === 1 && groupExchangeBlocks(buildAskHistory(turns)).length >= 2)
                || (standaloneAiIndices.length >= 1 && buildAskHistory(turns).length > 0)
            );
        return { usedTokens, threshold, pct, canCompact };
    }

    function grow() {
        input.style.height = 'auto';
        // downstream-limit(ui-layout): matches .wb-input max-height: 120px in css/chat.css so composer never pushes chat history off-screen
        input.style.height = `${Math.min(120, input.scrollHeight)}px`;
    }
    input.addEventListener('input', grow);
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !globalThis.matchMedia?.('(hover: none)').matches) {
            event.preventDefault();
            send();
        }
    });

    // ----- Left: active environment context --------------------------------
    async function loadCounts() {
        const s = app.source;
        const settled = await Promise.allSettled([s.listRequests?.(), s.frontendLogCount?.()]);
        counts = {
            requests: settled[0].status === 'fulfilled' ? settled[0].value?.length ?? null : null,
            requestsError: settled[0].status === 'rejected',
            logs: settled[1].status === 'fulfilled' ? settled[1].value : null,
            debug: s.debugLoggingOn?.() ?? null,
        };
        paintSide();
    }

    function paintSide() {
        clear(side);
        side.classList.toggle('is-open', sideOpen);
        const snap = app.snapshot();
        const item = (name, n, state = 'ok') => h('div', { class: 'wb-src-item' },
            h('span', { class: `wb-src-st is-${state}`, 'aria-hidden': 'true' }),
            h('span', { class: 'wb-src-name', text: name }),
            h('span', { class: 'wb-src-n', text: n }));
        const c = counts;

        const providerItems = [];
        for (const p of app.askProviders?.() || []) {
            const pSnap = snap?.providers?.[p.id];
            const info = typeof p.getSideInfo === 'function' ? p.getSideInfo(pSnap, snap) : null;
            if (info) {
                providerItems.push(item(info.label || p.label || p.id, info.countText || '—', info.status || 'ok'));
            }
        }

        const varKeysCount = Number(snap?.variables?.count || 0);
        const regexExtensionDisabled = Boolean(snap?.regex?.disabled);
        const regexEnabledCount = snap?.regex && snap.regex.enabledCount !== undefined
            ? snap.regex.enabledCount
            : null;

        put(side,
            h('div', { class: 'wb-src-head' },
                h('div', { class: 'wb-title-with-help' },
                    h('div', { class: 'wb-src-title', text: i18n('Workspace context') }),
                    helpButton(i18n('Workspace context'), () => [
                        i18n('Workbench Assistant inspects files and runtime diagnostics on demand via LukerVfs and records undoable diffs for every edit.'),
                    ])),
                sideOpen ? iconButton('x', i18n('Off'), () => { sideOpen = false; paintSide(); }, { className: 'wb-src-close' }) : null),
            h('div', { class: 'wb-src-list' },
                h('div', { class: 'wb-src-group', text: i18n('Run records') }),
                item(i18n('Request inspector'), c ? (c.requestsError ? i18n('Unreadable') : i18nFormat('${0} requests', c.requests ?? 0)) : '…', c?.requestsError ? 'warn' : 'ok'),
                item(i18n('Frontend logs'), c?.logs == null ? '…' : i18nFormat('${0} lines', c.logs.toLocaleString()), c?.debug === false ? 'warn' : 'ok'),
                item(i18n('Server logs'), i18n('Read when needed')),
                c?.debug === false ? h('div', { class: 'wb-src-warn' },
                    h('div', { text: i18n('"Frontend debug logging" is off, so API request logs are not being kept.') }),
                    button(i18n('Turn it on'), () => {
                        try { app.source.enableDebugLogging(); app.toast(i18n('Frontend debug logging is on')); loadCounts(); } catch (err) { app.toast(String(err?.message || err), { error: true }); }
                    }, { className: 'is-sm' })) : null,
                h('div', { class: 'wb-src-group', text: i18n('Current content') }),
                item(i18n('This chat'), snap?.chat?.label ? i18nFormat('${0} floors', snap.chat.floors) : i18n('Not open')),
                item(i18n('Character card'), snap?.card?.name || i18n('None selected')),
                item(i18n('World book'), snap?.card?.books?.length ? i18nFormat('${0} book(s)', snap.card.books.length) : '—'),
                item(i18n('Preset'), snap?.preset?.name || '—'),
                item(i18n('Variables'), varKeysCount > 0 ? i18nFormat('${0} keys', varKeysCount) : '—'),
                item(
                    i18n('Regex scripts'),
                    regexExtensionDisabled ? i18n('Off') : (regexEnabledCount == null ? '—' : i18nFormat('${0} enabled scripts', regexEnabledCount)),
                    regexExtensionDisabled ? 'off' : 'ok',
                ),
                item(i18n('Connection profile'), snap?.connection || '—'),
                h('div', { class: 'wb-src-group', text: i18n('Installed extensions') }),
                providerItems,
                item(i18n('Suggestions'), i18nFormat('${0} suggestion items', app.suggestions().length))),
            h('div', { class: 'wb-src-foot' }, button(i18n('Adjust in Settings'), () => app.go('settings'), { className: 'is-ghost is-sm' })));
    }

    async function refreshRecent() {
        const primaryScope = currentScope();
        const extraScopes = relatedLegacyIterateScopes(primaryScope);
        const key = activeContextKey();
        const ver = ++refreshVersion;
        if (!store) {
            recentSessions = [];
            return;
        }
        try {
            const [primaryRes, ...extraResults] = await Promise.allSettled([
                store.list(null, primaryScope),
                ...extraScopes.map(sOpts => store.list('iterate', sOpts)),
            ]);
            if (ver !== refreshVersion || key !== activeScopeKey) return;
            if (primaryRes.status === 'rejected') {
                throw primaryRes.reason;
            }
            const merged = [];
            const seenIds = new Set();

            const primaryList = (Array.isArray(primaryRes.value) ? primaryRes.value : [])
                .filter(s => s && s.id && (!s.kind || s.kind === 'ask' || s.kind === 'iterate'));
            for (const s of primaryList) {
                if (seenIds.has(s.id)) continue;
                seenIds.add(s.id);
                sessionScopes.set(s.id, { kind: s.kind || 'ask', scopeOpts: primaryScope });
                merged.push(s);
            }

            for (let i = 0; i < extraResults.length; i += 1) {
                const res = extraResults[i];
                const extraScope = extraScopes[i];
                if (res.status === 'rejected') {
                    const err = res.reason;
                    if (err?.code !== 'unsupported' && err?.code !== 'unavailable') {
                        console.error(`[workbench/ask] Failed to list legacy iterate sessions for scope "${scopeKey(extraScope)}":`, err);
                    }
                    continue;
                }
                const list = (Array.isArray(res.value) ? res.value : [])
                    .filter(s => s && s.id && s.kind === 'iterate');
                for (const s of list) {
                    if (seenIds.has(s.id)) continue;
                    seenIds.add(s.id);
                    sessionScopes.set(s.id, { kind: 'iterate', scopeOpts: extraScope });
                    merged.push(s);
                }
            }

            merged.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
            recentSessions = merged;
        } catch (err) {
            if (ver === refreshVersion) app.toast(String(err?.message || err), { error: true });
        }
    }

    // ----- Right: conversation header + context ring -----------------------
    function buildSummaryGenerator(signal = null) {
        if (typeof app.source?.aiGenerateSummary === 'function') {
            return (args) => app.source.aiGenerateSummary({ ...args, signal });
        }
        const ctx = getCtx();
        if (typeof ctx?.generateTask === 'function') {
            return async ({ systemPrompt, transcript, signal: s }) => {
                const res = await ctx.generateTask({
                    taskMessages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: transcript },
                    ],
                    includeCharacterCard: false,
                    worldInfoSource: 'none',
                    requestSource: 'workbench-agent',
                    abortSignal: s || signal,
                });
                return String(res?.assistantText ?? res?.text ?? '').trim();
            };
        }
        return null;
    }

    async function compactCurrentSession() {
        const target = session;
        if (!store || !target?.id || currentBusy()) return;
        const generateSummary = buildSummaryGenerator();
        if (!generateSummary) {
            app.toast(i18n('Context compaction is unavailable right now.'), { error: true });
            return;
        }
        const sOpts = scopeOf(target);
        const targetTurns = Array.isArray(target.turns) ? target.turns : [];
        const { userIndices } = findCompactableUserTurnIndices(targetTurns);
        const keepLastPair = userIndices.length >= 2;
        const splitIdx = keepLastPair ? userIndices[userIndices.length - 1] : targetTurns.length;
        const headMsgs = buildAskHistory(targetTurns.slice(0, splitIdx));
        if (headMsgs.length === 0) return;

        compacting = true;
        paintHead();
        paintOpts();
        try {
            const stats = getCurrentContextStats();
            const beforeTokens = stats.usedTokens || estimateMessageTokens(buildAskHistory(targetTurns));
            const compacted = await compactAgentHistory({
                messages: headMsgs,
                generateSummary,
                preserveTailGroups: 0,
                beforeTokens,
            });
            const latest = await store.get(target.id, sOpts);
            if (!latest) return;
            const latestTurns = Array.isArray(latest.turns) ? latest.turns : [];
            const latestInfo = findCompactableUserTurnIndices(latestTurns);
            const insertAt = keepLastPair && latestInfo.userIndices.length >= 2
                ? latestInfo.userIndices[latestInfo.userIndices.length - 1]
                : latestTurns.length;
            const checkpointTurn = {
                role: 'compaction',
                reason: 'manual',
                placement: 'manual',
                beforeTokens,
                afterTokens: compacted.afterTokens,
                summaryText: compacted.summaryText,
                at: Date.now(),
            };
            const nextTurns = [
                ...latestTurns.slice(0, insertAt),
                checkpointTurn,
                ...latestTurns.slice(insertAt),
            ];
            checkpointTurn.afterTokens = estimateMessageTokens(buildAskHistory(nextTurns));
            const updated = await store.update(target.id, { turns: nextTurns }, sOpts);
            if (updated && session?.id === target.id) {
                session = updated;
            }
            app.toast(i18nFormat('Context compacted (${0} → ${1} tokens)', formatTokens(checkpointTurn.beforeTokens), formatTokens(checkpointTurn.afterTokens)));
        } catch (err) {
            app.toast(i18nFormat('Could not compact context: ${0}', err?.message || err), { error: true });
        } finally {
            compacting = false;
            paintHead();
            paintBody({ scroll: 'follow' });
        }
    }

    let lastHeadSig = '';

    function computeHeadSig(recent, stats) {
        const recentSig = recent.map(s => `${s.id}:${s.title || ''}:${s.updatedAt || 0}`).join('|');
        return [
            translate('AI Assistant', 'wb_ai_assistant'),
            session?.id || '',
            Boolean(store),
            compacting,
            deleting,
            archiving,
            stats.usedTokens,
            stats.threshold,
            stats.pct,
            stats.canCompact,
            recentSig,
        ].join('\0');
    }

    function paintHead({ force = false } = {}) {
        const recent = recentSessions;
        const stats = getCurrentContextStats();
        const sig = computeHeadSig(recent, stats);
        if (!force && sig === lastHeadSig && chatHead.childElementCount > 0) return;
        lastHeadSig = sig;
        historySelectControl?.destroy?.();
        historySelectControl = null;
        clear(chatHead);
        const ringTone = stats.pct >= 85 ? 'is-danger' : stats.pct >= 70 ? 'is-warn' : '';
        const ctxRing = h('div', {
            class: `wb-ctx-ring ${ringTone}`.trim(),
            title: i18nFormat('Context usage: ${0} / ${1} tokens (${2}%)', formatTokens(stats.usedTokens), formatTokens(stats.threshold), stats.pct),
        },
        buildContextRingSvg(stats.pct),
        h('span', { class: 'wb-ctx-ring-text', text: `${formatTokens(stats.usedTokens)} / ${formatTokens(stats.threshold)}` }));

        const compactBtn = stats.canCompact || compacting
            ? button(
                compacting ? i18n('Compacting…') : i18n('Compact context now'),
                () => { void compactCurrentSession(); },
                { className: 'is-ghost is-sm wb-compact-btn', disabled: compacting },
            )
            : null;

        const canExport = Boolean(store && !archiving && (session?.id || recent.length > 0));
        const exportBtn = store ? iconButton('download', i18n('Export chat history'), () => { void handleExportAskClick(); }, {
            className: 'wb-chat-export',
            size: 15,
            disabled: !canExport,
        }) : null;
        if (exportBtn) exportBtn.dataset.wbAskExport = 'true';

        const importBtn = store ? iconButton('upload', i18n('Import chat history'), () => {
            if (!archiving) importFileInput.click();
        }, {
            className: 'wb-chat-import',
            size: 15,
            disabled: archiving,
        }) : null;
        if (importBtn) importBtn.dataset.wbAskImport = 'true';

        put(chatHead,
            iconButton('list', i18n('Workspace context'), () => { sideOpen = true; paintSide(); }, { className: 'wb-src-toggle' }),
            h('span', { class: 'wb-chat-title', text: translate('AI Assistant', 'wb_ai_assistant') }),
            ctxRing,
            compactBtn,
            h('span', { class: 'wb-spacer' }),
            recent.length ? historyMenu(recent) : null,
            exportBtn,
            importBtn,
            session?.id && store ? iconButton('trash', i18n('Delete conversation'), () => { void deleteCurrentSession(); }, {
                className: 'wb-chat-del',
                size: 15,
                disabled: deleting,
            }) : null,
            button(i18n('New conversation'), () => {
                selectionVersion++;
                pendingSessionId = '';
                pinnedForeignSessionId = '';
                pinnedFromContextKey = '';
                session = null;
                paintHead();
                paintBody({ scroll: 'bottom' });
                input.focus({ preventScroll: true });
            }, { iconName: 'plus', className: 'is-ghost wb-chat-new', title: i18n('New conversation') }));
    }

    function chooseExportScope(allCount) {
        const host = app.layer || el;
        return new Promise((resolve) => {
            let settled = false;
            const close = (choice) => {
                if (settled) return;
                settled = true;
                document.removeEventListener('keydown', onKey, true);
                backdrop.remove();
                resolve(choice);
            };
            const onKey = (ev) => {
                if (ev.key === 'Escape') {
                    ev.preventDefault();
                    ev.stopPropagation();
                    close('');
                }
            };
            const dlg = h('div', {
                class: 'lw-dialog',
                role: 'dialog',
                'aria-modal': 'true',
                dataset: { wbAskExportDialog: 'true' },
            },
            h('div', { class: 'lw-dialog-title', text: i18n('Export chat history') }),
            h('p', { class: 'lw-dialog-msg', text: i18n('Choose whether to export only the active conversation or every conversation in this list.') }),
            h('div', { class: 'lw-dialog-acts' },
                button(i18n('Cancel'), () => close(''), { className: 'is-ghost' }),
                button(i18nFormat('Export all (${0})', allCount), () => close('all'), { className: 'is-ghost' }),
                button(i18n('Export current'), () => close('current'), { className: 'is-primary' })));
            const backdrop = h('div', {
                class: 'lw-dialog-backdrop',
                dataset: { fromWorkbench: 'true' },
                onClick: (ev) => { if (ev.target === backdrop) close(''); },
            }, dlg);
            backdrop.__lwDismiss = () => close('');
            host.appendChild(backdrop);
            document.addEventListener('keydown', onKey, true);
        });
    }

    async function handleExportAskClick() {
        if (!store || archiving) return;
        const hasCurrent = Boolean(session?.id);
        const total = recentSessions.length;
        let mode = '';
        if (hasCurrent && total > 1) {
            mode = await chooseExportScope(total);
            if (!mode) return;
        } else if (hasCurrent) {
            mode = 'current';
        } else if (total > 0) {
            mode = 'all';
        } else {
            return;
        }

        archiving = true;
        paintHead();
        try {
            const fullSessions = [];
            if (mode === 'current') {
                const loaded = await store.get(session.id, scopeOf(session));
                fullSessions.push(loaded || session);
            } else {
                for (const item of recentSessions) {
                    const loaded = await store.get(item.id, scopeOf(item));
                    if (loaded) fullSessions.push(loaded);
                }
            }
            if (fullSessions.length === 0) {
                app.toast(i18n('No conversations available to export.'), { warn: true });
                return;
            }
            const titleHint = fullSessions.length === 1 ? fullSessions[0].title : '';
            const baseFilename = buildArchiveFilenameStem('luker-workbench-ask', titleHint);
            const result = await buildChatSessionExport({
                kind: CHAT_ARCHIVE_KINDS.WORKBENCH_ASK,
                sessions: fullSessions,
                baseFilename,
                context: getCtx(),
            });
            triggerBlobDownload(result.blob, result.filename);
            app.toast(i18nFormat('Exported ${0} conversation(s) (${1})', result.sessionCount, result.format.toUpperCase()));
            for (const warn of result.warnings) {
                app.toast(warn, { warn: true });
            }
        } catch (err) {
            app.toast(i18nFormat('Could not export chat history: ${0}', err?.message || err), { error: true });
        } finally {
            archiving = false;
            paintHead();
        }
    }

    async function handleImportAskFile(file) {
        if (!store || !file || archiving) return;
        archiving = true;
        paintHead();
        let importedArchive = null;
        const createdIds = [];
        const targetScope = currentScope();
        try {
            importedArchive = await importChatSessionArchive({
                file,
                expectedKind: CHAT_ARCHIVE_KINDS.WORKBENCH_ASK,
                context: getCtx(),
            });
            let firstCreated = null;
            for (const rawSess of importedArchive.sessions) {
                const rest = { ...rawSess };
                delete rest.id;
                const created = await store.create({
                    ...rest,
                    kind: 'ask',
                    title: String(rest.title || '').trim() || i18n('Imported conversation'),
                    turns: Array.isArray(rest.turns) ? rest.turns : [],
                    imported: true,
                }, targetScope);
                createdIds.push(created.id);
                sessionScopes.set(created.id, { kind: 'ask', scopeOpts: targetScope });
                if (!firstCreated) firstCreated = created;
            }
            await refreshRecent();
            if (firstCreated) {
                selectionVersion++;
                pendingSessionId = '';
                pinnedForeignSessionId = '';
                pinnedFromContextKey = '';
                session = firstCreated;
            }
            paintHead();
            paintBody({ scroll: 'bottom' });
            app.toast(i18nFormat('Imported ${0} conversation(s)', createdIds.length));
            for (const warn of importedArchive.warnings) {
                app.toast(warn, { warn: true });
            }
        } catch (err) {
            if (importedArchive && createdIds.length === 0) {
                await importedArchive.rollback();
            }
            app.toast(i18nFormat('Could not import chat history: ${0}', err?.message || err), { error: true });
        } finally {
            archiving = false;
            paintHead();
        }
    }

    async function deleteCurrentSession() {
        const target = session;
        if (!store || !target?.id || deleting) return;
        const confirmed = await confirmDialog(app.layer || el, {
            title: i18n('Delete conversation'),
            message: i18nFormat('Delete "${0}"? This cannot be undone.', target.title || i18n('New conversation')),
            okLabel: i18n('Delete'),
            danger: true,
        });
        if (!confirmed) return;

        const id = target.id;
        const sOpts = scopeOf(target);
        deleting = true;
        paintHead();
        try {
            activeRunForSession(id)?.abort?.abort();
            await store.remove(id, sOpts);
            sessionScopes.delete(id);
            recentSessions = recentSessions.filter(s => s.id !== id);
            if (session?.id === id) {
                selectionVersion++;
                session = null;
                pinnedForeignSessionId = '';
                pinnedFromContextKey = '';
            }
            paintHead();
            paintBody({ scroll: 'bottom' });
            app.toast(i18n('Conversation deleted'));
        } catch (err) {
            app.toast(String(err?.message || err), { error: true });
        } finally {
            deleting = false;
            paintHead();
        }
    }

    function historyMenu(recent) {
        const formatHistoryLabel = (s) => {
            const wsTag = s.kind === 'iterate' ? wsName(s.ws) : '';
            const baseTitle = s.title || i18n('New conversation');
            const title = wsTag ? `[${wsTag}] ${baseTitle}` : baseTitle;
            return `${title} · ${relativeTime(s.updatedAt)}`;
        };
        const sel = select(
            [
                { value: '', label: i18n('Earlier chats') },
                ...recent.map(s => ({ value: s.id, label: formatHistoryLabel(s) })),
            ],
            session?.id || '',
            async (pickedId) => {
                const version = ++selectionVersion;
                pendingSessionId = '';
                pinnedForeignSessionId = '';
                pinnedFromContextKey = '';
                if (!pickedId) {
                    session = null;
                    paintHead();
                    paintBody({ scroll: 'bottom' });
                    return;
                }
                const cached = recentSessions.find(s => s.id === pickedId) || null;
                if (cached && Array.isArray(cached.turns)) {
                    session = cached;
                    if (isVisible()) app.dismissBackgroundNotification?.(`ask:${cached.id}`);
                    paintBody({ scroll: 'bottom' });
                }
                if (!store) return;
                try {
                    const targetScope = sessionScopes.get(pickedId)?.scopeOpts || currentScope();
                    const loaded = await store.get(pickedId, targetScope);
                    if (version !== selectionVersion) return;
                    session = loaded || (Array.isArray(cached?.turns) ? cached : null);
                    if (session?.id && isVisible()) app.dismissBackgroundNotification?.(`ask:${session.id}`);
                    paintHead();
                    paintBody({ scroll: 'bottom' });
                    if (loaded) void reconcileInterruptedTurns(loaded, targetScope);
                } catch (err) {
                    if (version === selectionVersion) app.toast(String(err?.message || err), { error: true });
                }
            },
            { ariaLabel: i18n('Earlier chats'), className: 'wb-chat-hist' },
        );
        historySelectControl = sel;
        return sel;
    }

    function renderCompactionDivider(t) {
        const beforeStr = formatTokens(Number(t?.beforeTokens) || 0);
        const afterStr = formatTokens(Number(t?.afterTokens) || 0);
        return h('details', { class: 'wb-compact-divider' },
            h('summary', { class: 'wb-compact-divider-sum' },
                h('span', { text: i18nFormat('Context compacted (${0} → ${1} tokens)', beforeStr, afterStr) })),
            h('div', { class: 'wb-compact-summary', text: String(t?.summaryText || '') }));
    }

    function formatLiveStatusText(steps) {
        return steps.length ? i18nFormat('Running ${0}…', readsSummary(steps)) : i18n('Thinking it over…');
    }

    function currentBodyLocaleSig() {
        return [
            i18n('Copy'),
            i18n('Copied'),
            i18n('Edit and ask'),
            i18n('Answer again'),
            i18n('Branch from here'),
            translate('Undo', 'wb_undo'),
            i18n('Undone'),
            i18n('Stop answering'),
            i18n('Ask whatever you want to know'),
        ].join('\0');
    }

    function turnContentSignature(t, index) {
        if (t?.role === 'compaction') {
            return `compaction:${index}:${t.at || ''}:${Number(t.beforeTokens) || 0}:${Number(t.afterTokens) || 0}:${String(t.summaryText || '')}`;
        }
        if (t?.role === 'user') {
            return `user:${index}:${t.at || ''}:${String(t.text || '')}:${JSON.stringify(t.attachments || [])}`;
        }
        const traceLen = Array.isArray(t?.toolMessages) ? t.toolMessages.length : 0;
        return `ai:${index}:${String(t?.turnId || '')}:${String(t?.status || '')}:${String(t?.historyId || '')}:${t?.at || ''}:${String(t?.error || '')}:${aiDisplayText(t)}:${readsSummary(t?.reads)}:${traceLen}:${JSON.stringify(t?.requestIds || [])}:${JSON.stringify(t?.changes || [])}`;
    }

    function syncActionButtonsDisabled(actsNode, busy) {
        if (!actsNode) return;
        for (let b = 1; b < actsNode.children.length; b += 1) {
            actsNode.children[b].disabled = busy;
        }
    }

    function resetRenderedBody() {
        clear(body);
        emptyNode = null;
        forkNoteNode = null;
        renderedTurns = [];
        liveState = null;
        renderedSessionId = '';
        renderedLocaleSig = '';
        renderedForkedFrom = '';
    }

    function updateLiveStatus() {
        const busy = currentBusy();
        const run = session?.id ? activeRunForSession(session.id) : null;
        if (
            busy
            && !compacting
            && liveState
            && liveState.runRef === run
            && liveState.textEl?.isConnected
            && body.contains(liveState.textEl)
        ) {
            bodyScroll.paint(() => {
                liveState.textEl.textContent = formatLiveStatusText(run?.steps || []);
            }, { scroll: 'follow' });
            return;
        }
        paintBody({ scroll: 'follow' });
    }

    function paintBody({ scroll = 'follow' } = {}) {
        const busy = currentBusy();
        const run = session?.id ? activeRunForSession(session.id) : null;
        const turns = session?.turns || [];
        const nextSessionId = session?.id || '';
        const nextLocaleSig = currentBodyLocaleSig();
        const nextForkedFrom = String(session?.forkedFrom || '');

        const nextEntries = [];
        turns.forEach((t, i) => {
            if (t?.role === 'user' && isHiddenUserTurn(t)) return;
            if (
                t?.role === 'ai'
                && t.status === 'in_progress'
                && run
                && ((run.turnId && t.turnId === run.turnId) || i === turns.length - 1)
            ) {
                return;
            }
            const role = t?.role === 'compaction' ? 'compaction' : (t?.role === 'user' ? 'user' : 'ai');
            const diffState = role === 'ai' ? getDiffCardState(t) : null;
            nextEntries.push({
                turn: t,
                index: i,
                role,
                contentSig: turnContentSignature(t, i),
                diffSig: diffState ? diffState.sig : '',
                isLast: i === turns.length - 1,
            });
        });

        const wantEmpty = nextEntries.length === 0 && !busy;
        const wantLive = busy && !compacting;
        const liveText = wantLive ? formatLiveStatusText(run?.steps || []) : '';

        bodyScroll.paint(() => {
            const localeChanged = renderedLocaleSig !== nextLocaleSig;
            const sessionSwitched = renderedSessionId !== nextSessionId;
            if (localeChanged || (sessionSwitched && renderedTurns.length > 0)) {
                resetRenderedBody();
            }

            if (wantEmpty) {
                if (!emptyNode || !emptyNode.isConnected || !body.contains(emptyNode)) {
                    emptyNode = h('div', { class: 'wb-empty' },
                        icon('ask', { size: 28 }),
                        h('b', { text: i18n('Ask whatever you want to know') }),
                        h('div', { text: i18n('For example: "why did this reply take so long", "why did she forget yesterday\'s promise", "which extension uses the most tokens". Ask looks through requests, logs, character cards and the memory graph by itself.') }));
                    body.insertBefore(emptyNode, body.firstChild);
                }
            } else if (emptyNode) {
                emptyNode.remove();
                emptyNode = null;
            }

            if (nextForkedFrom) {
                if (!forkNoteNode || !forkNoteNode.isConnected || !body.contains(forkNoteNode) || renderedForkedFrom !== nextForkedFrom) {
                    if (forkNoteNode) forkNoteNode.remove();
                    forkNoteNode = h('div', { class: 'wb-fork-note', text: i18nFormat('Branched from "${0}"', nextForkedFrom) });
                    const beforeNode = renderedTurns[0]?.node || liveState?.node || null;
                    body.insertBefore(forkNoteNode, beforeNode);
                }
            } else if (forkNoteNode) {
                forkNoteNode.remove();
                forkNoteNode = null;
            }

            let matchLen = 0;
            const maxLen = Math.min(renderedTurns.length, nextEntries.length);
            while (
                matchLen < maxLen
                && renderedTurns[matchLen].node.isConnected
                && body.contains(renderedTurns[matchLen].node)
                && renderedTurns[matchLen].index === nextEntries[matchLen].index
                && renderedTurns[matchLen].role === nextEntries[matchLen].role
                && renderedTurns[matchLen].contentSig === nextEntries[matchLen].contentSig
            ) {
                matchLen += 1;
            }

            for (let k = matchLen; k < renderedTurns.length; k += 1) {
                renderedTurns[k].node.remove();
            }
            renderedTurns.length = matchLen;

            for (let k = 0; k < matchLen; k += 1) {
                const rec = renderedTurns[k];
                const entry = nextEntries[k];
                if (rec.role === 'user') {
                    if (rec.busy !== busy) {
                        syncActionButtonsDisabled(rec.actsNode, busy);
                        rec.busy = busy;
                    }
                } else if (rec.role === 'ai') {
                    if (rec.diffSig !== entry.diffSig) {
                        const nextDiff = renderDiffCard(entry.turn);
                        if (rec.diffNode && nextDiff) {
                            rec.diffNode.replaceWith(nextDiff);
                        } else if (rec.diffNode) {
                            rec.diffNode.remove();
                        } else if (nextDiff) {
                            rec.node.insertBefore(nextDiff, rec.actsNode);
                        }
                        rec.diffNode = nextDiff;
                        rec.diffSig = entry.diffSig;
                    }
                    if (rec.isLast !== entry.isLast) {
                        const nextActs = buildAnswerActions(entry.turn, entry.index, busy, entry.isLast);
                        rec.actsNode.replaceWith(nextActs);
                        rec.actsNode = nextActs;
                        rec.isLast = entry.isLast;
                        rec.busy = busy;
                    } else if (rec.busy !== busy) {
                        syncActionButtonsDisabled(rec.actsNode, busy);
                        rec.busy = busy;
                    }
                }
            }

            const insertBeforeNode = liveState?.node && liveState.node.isConnected && body.contains(liveState.node)
                ? liveState.node
                : null;
            for (let k = matchLen; k < nextEntries.length; k += 1) {
                const entry = nextEntries[k];
                let rec;
                if (entry.role === 'compaction') {
                    rec = {
                        index: entry.index,
                        role: entry.role,
                        contentSig: entry.contentSig,
                        diffSig: '',
                        isLast: entry.isLast,
                        busy,
                        node: renderCompactionDivider(entry.turn),
                        actsNode: null,
                        diffNode: null,
                    };
                } else if (entry.role === 'user') {
                    const built = userBlock(entry.turn, entry.index, busy);
                    rec = {
                        index: entry.index,
                        role: entry.role,
                        contentSig: entry.contentSig,
                        diffSig: '',
                        isLast: entry.isLast,
                        busy,
                        node: built.node,
                        actsNode: built.actsNode,
                        diffNode: null,
                    };
                } else {
                    const built = answerBlock(entry.turn, entry.index, busy, entry.isLast);
                    rec = {
                        index: entry.index,
                        role: entry.role,
                        contentSig: entry.contentSig,
                        diffSig: entry.diffSig,
                        isLast: entry.isLast,
                        busy,
                        node: built.node,
                        actsNode: built.actsNode,
                        diffNode: built.diffNode,
                    };
                }
                body.insertBefore(rec.node, insertBeforeNode);
                renderedTurns.push(rec);
            }

            if (wantLive) {
                if (
                    liveState
                    && liveState.runRef === run
                    && liveState.node.isConnected
                    && body.contains(liveState.node)
                ) {
                    liveState.textEl.textContent = liveText;
                } else {
                    if (liveState) liveState.node.remove();
                    const textEl = h('span', { text: liveText });
                    const node = h('div', { class: 'wb-msg-ai' },
                        h('div', { class: 'wb-reads is-live' }, h('span', { class: 'wb-spinner', 'aria-hidden': 'true' }), textEl),
                        run ? button(i18n('Stop answering'), () => run.abort?.abort(), { iconName: 'stop', className: 'is-ghost is-sm' }) : null);
                    body.appendChild(node);
                    liveState = { node, textEl, runRef: run };
                }
            } else if (liveState) {
                liveState.node.remove();
                liveState = null;
            }

            renderedSessionId = nextSessionId;
            renderedLocaleSig = nextLocaleSig;
            renderedForkedFrom = nextForkedFrom;
        }, { scroll });
        paintOpts();
    }

    // ----- message actions ------------------------------------------------
    function userBlock(t, i, busy) {
        const attGrid = renderMessageAttachments(t.attachments);
        const actsNode = msgActions([
            { iconName: 'copy', label: i18n('Copy'), done: i18n('Copied'), disabled: !t.text, onClick: () => copyText(t.text) },
            { iconName: 'edit', label: i18n('Edit and ask'), title: i18n('Edit this question in a new branch — the original chat stays as it is'), disabled: busy, onClick: () => editQuestion(i) },
        ]);
        const node = h('div', { class: 'wb-msg-turn' },
            h('div', { class: 'wb-msg-me' },
                t.text ? h('div', { text: t.text }) : null,
                attGrid),
            actsNode);
        return { node, actsNode };
    }

    function answerText(t) {
        return String(t?.error || aiDisplayText(t)).trim();
    }

    async function undoTurnDiff(turnObj) {
        const histId = String(turnObj?.historyId || '');
        const turnId = String(turnObj?.turnId || '');
        const key = histId || turnId;
        if (!key || undoingKey) return;
        diffCardErrors.delete(key);
        undoingKey = key;
        paintBody({ scroll: 'preserve' });

        try {
            const runExclusive = typeof app.runExclusiveWrite === 'function'
                ? app.runExclusiveWrite.bind(app)
                : async (fn) => ({ busy: false, value: await fn() });

            const run = await runExclusive(async () => {
                if (histId && typeof app.history?.undo === 'function' && app.history.canUndo?.(histId)) {
                    return await app.history.undo(histId);
                }
                const res = await revertAiVfsTurn({ turnId, context: getCtx() });
                if (!res.ok || res.conflicts.length > 0) {
                    const summary = res.conflicts
                        .map(c => `${c.label || c.path || c.resourceId}: ${c.reason || i18n('Modified concurrently')}`)
                        .join('; ');
                    const err = new Error(summary || i18n('Could not revert AI changes due to a conflict.'));
                    err.conflicts = res.conflicts;
                    throw err;
                }
                return res;
            });

            if (run?.busy === true || run?.ok === false) {
                const msg = String(run?.error || i18n('Another change is in progress — please wait a moment'));
                diffCardErrors.set(key, { message: msg, conflicts: [] });
                app.toast?.(msg, { warn: true });
                return;
            }
            if (turnId) localUndoneTurnIds.add(turnId);
            app.toast?.(i18n('Undone'));
            if (typeof app.refresh === 'function') {
                app.refresh();
            } else {
                app.refreshBadges?.();
                app.reload?.();
            }
        } catch (err) {
            const msg = i18nFormat('Could not undo: ${0}', err?.message || err);
            diffCardErrors.set(key, {
                message: msg,
                conflicts: Array.isArray(err?.conflicts) ? err.conflicts : [],
            });
            app.toast?.(msg, { error: true });
        } finally {
            undoingKey = '';
            paintBody({ scroll: 'preserve' });
        }
    }

    function getDiffCardState(t) {
        const changes = Array.isArray(t?.changes) ? t.changes : [];
        if (!changes.length) return null;

        const histId = String(t.historyId || '');
        const turnId = String(t.turnId || '');
        const key = histId || turnId;
        const histList = app.history?.list?.() || [];
        const histEntry = histId ? histList.find(e => e?.id === histId) || null : null;
        const isImported = Boolean(t.imported || session?.imported);
        const isUndone = Boolean(histEntry?.undone || (turnId && localUndoneTurnIds.has(turnId)));
        const canUndo = !isImported && !isUndone && Boolean((histId && app.history?.canUndo?.(histId)) || turnId);
        const isUndoing = Boolean(key && (undoingKey === key || (histId && app.history?.isUndoing?.(histId))));
        const errState = key ? diffCardErrors.get(key) : null;
        const sig = `${isUndone ? 1 : 0}:${canUndo ? 1 : 0}:${isUndoing ? 1 : 0}:${errState ? `${errState.message}|${JSON.stringify(errState.conflicts || [])}` : ''}`;
        return { changes, isUndone, canUndo, isUndoing, errState, sig };
    }

    function renderDiffCard(t) {
        const state = getDiffCardState(t);
        if (!state) return null;
        const { changes, isUndone, canUndo, isUndoing, errState } = state;

        const items = changes.map((chg) => {
            const action = String(chg?.action || 'modify');
            const label = String(chg?.label || chg?.path || chg?.resourceId || '');
            return h('details', { class: 'wb-diff-item' },
                h('summary', { class: 'wb-diff-item-sum' },
                    h('span', { class: `wb-diff-badge is-${action}`, text: action }),
                    h('span', { class: 'wb-diff-path', text: label }),
                    chg?.path && chg.path !== label ? h('span', { class: 'wb-diff-subpath', text: chg.path }) : null),
                renderUnifiedDiffPre(chg?.unifiedDiff || ''));
        });

        return h('div', { class: `wb-diff-card ${isUndone ? 'is-undone' : ''}`.trim() },
            h('div', { class: 'wb-diff-card-head' },
                h('span', { class: 'wb-diff-card-info' },
                    icon(isUndone ? 'undo' : 'edit', { size: 14 }),
                    h('span', {
                        text: isUndone
                            ? i18n('Undone')
                            : i18nFormat('${0} changes', changes.length),
                    })),
                (canUndo || isUndoing)
                    ? button(translate('Undo', 'wb_undo'), () => { void undoTurnDiff(t); }, {
                        iconName: 'undo',
                        ghost: true,
                        small: true,
                        disabled: isUndoing,
                        className: 'wb-diff-undo-btn',
                    })
                    : null),
            h('div', { class: 'wb-diff-list' }, items),
            errState
                ? h('div', { class: 'wb-diff-conflict', role: 'alert' },
                    icon('alert', { size: 13 }),
                    h('div', { class: 'wb-diff-conflict-body' },
                        h('div', { text: errState.message }),
                        errState.conflicts?.length
                            ? h('ul', { class: 'wb-diff-conflict-list' }, errState.conflicts.map(c => h('li', {
                                text: `${c.label || c.path || c.resourceId}: ${c.reason || i18n('Modified concurrently')}`,
                            })))
                            : null))
                : null);
    }

    /** New session holding turns [0, upto). */
    async function forkAt(upto) {
        if (!store || !session) return null;
        const src = session;
        const targetScope = currentScope();
        const rawTurns = src.turns.slice(0, upto).map(t => JSON.parse(JSON.stringify(t)));
        const ctx = getCtx();
        const sourcePaths = collectAttachmentPathsFromRecords(rawTurns, { filter: isAiAttachmentPath });
        let copyMap = new Map();
        try {
            if (sourcePaths.length > 0) {
                copyMap = await copyChatAttachments(ctx, sourcePaths);
            }
            const turns = rawTurns.map(t => {
                let next = t;
                if (Array.isArray(next.attachments) && next.attachments.length) {
                    next = { ...next, attachments: rewriteAttachmentsWithCopyMap(next.attachments, copyMap) };
                }
                if (Array.isArray(next.toolMessages) && next.toolMessages.length) {
                    next = {
                        ...next,
                        toolMessages: next.toolMessages.map(tm => (
                            Array.isArray(tm?.attachments) && tm.attachments.length
                                ? { ...tm, attachments: rewriteAttachmentsWithCopyMap(tm.attachments, copyMap) }
                                : tm
                        )),
                    };
                }
                return next;
            });
            const created = await store.create({ kind: 'ask', title: i18nFormat('${0} (branch)', src.title), forkedFrom: src.title, turns }, targetScope);
            sessionScopes.set(created.id, { kind: created.kind || 'ask', scopeOpts: targetScope });
            selectionVersion++;
            pinnedForeignSessionId = '';
            pinnedFromContextKey = '';
            session = created;
            await refreshRecent();
            paintHead();
            paintBody({ scroll: 'bottom' });
            return created;
        } catch (err) {
            if (copyMap.size > 0) {
                try {
                    const cleanup = await deleteChatAttachments(ctx, [...copyMap.values()]);
                    if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                        console.error('[workbench/ask] Partial failure rolling back forked attachments:', cleanup.failed);
                    }
                } catch (cleanupErr) {
                    console.error('[workbench/ask] Failed to roll back forked attachments:', cleanupErr);
                }
            }
            app.toast(String(err?.message || err), { error: true });
            return null;
        }
    }

    async function editQuestion(i) {
        if (!session || currentBusy()) return;
        const targetTurn = session.turns[i];
        const text = targetTurn?.text || '';
        const origAttachments = normalizeImageAttachments(targetTurn?.attachments);
        const created = await forkAt(i);
        if (!created) return;
        input.value = text;
        if (origAttachments.length > 0) {
            attachmentTray.setManagedItems(origAttachments, { cloneOnCommit: true });
        } else {
            attachmentTray.clear();
        }
        grow();
        input.focus({ preventScroll: true });
    }

    async function regenerate() {
        if (!session || !store) return;
        const version = selectionVersion;
        const targetId = session.id;
        const turns = Array.isArray(session.turns) ? session.turns : [];
        if (currentBusy() || turns.length < 2) return;
        if (turns[turns.length - 1]?.role !== 'ai') return;

        let userIdx = -1;
        for (let idx = turns.length - 1; idx >= 0; idx -= 1) {
            if (turns[idx]?.role === 'user') {
                userIdx = idx;
                break;
            }
            if (turns[idx]?.role === 'compaction' && turns[idx]?.placement === 'manual') {
                // Do not strip past a manual compaction checkpoint that already folded earlier user turns.
                break;
            }
        }
        if (userIdx < 0) return;
        const q = turns[userIdx];
        const removedSlice = turns.slice(userIdx);
        const scope = scopeOf(session);
        const reuseAttachments = normalizeImageAttachments(q.attachments);
        pendingSessions.add(targetId);
        paintOpts();
        let readyToSend = false;
        let strippedPersisted = false;
        try {
            const updated = await store.update(targetId, { turns: turns.slice(0, userIdx) }, scope);
            if (!updated) return;
            strippedPersisted = true;
            if (version === selectionVersion && session?.id === targetId) {
                session = updated;
                readyToSend = true;
            }
        } catch (err) {
            app.toast(String(err?.message || err), { error: true });
        } finally {
            pendingSessions.delete(targetId);
            paintOpts();
        }
        let sentResult = null;
        if (readyToSend) {
            input.value = q.text || '';
            sentResult = await send({ reuseAttachments, hideSeedFromUi: Boolean(q.hiddenFromUi || q.hidden) });
        }
        if (strippedPersisted && sentResult?.persisted) {
            const removedAiTurns = removedSlice.filter(t => t?.role === 'ai');
            const candidatePaths = collectAttachmentPathsFromRecords(removedAiTurns, { filter: isAiAttachmentPath });
            if (candidatePaths.length > 0) {
                let survivingPaths = new Set();
                try {
                    const latest = await store.get(targetId, scope);
                    survivingPaths = new Set(collectAttachmentPathsFromRecords(latest?.turns || [], { filter: isAiAttachmentPath }));
                } catch {
                    survivingPaths = new Set(collectAttachmentPathsFromRecords(session?.turns || [], { filter: isAiAttachmentPath }));
                }
                const orphanPaths = candidatePaths.filter(p => !survivingPaths.has(p));
                if (orphanPaths.length > 0) {
                    try {
                        const cleanup = await deleteChatAttachments(getCtx(), orphanPaths);
                        if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                            console.error('[workbench/ask] Partial failure cleaning up regenerated capture attachments:', cleanup.failed);
                        }
                    } catch (delErr) {
                        console.error('[workbench/ask] Failed to clean up regenerated capture attachments:', delErr);
                    }
                }
            }
        } else if (strippedPersisted && !sentResult?.persisted) {
            try {
                const current = await store.get(targetId, scope);
                if (current) {
                    const restored = await store.update(targetId, { turns: [...(current.turns || []), ...removedSlice] }, scope);
                    if (restored && session?.id === targetId) {
                        session = restored;
                        if (input.value === (q.text || '')) {
                            input.value = '';
                            grow();
                        }
                        paintBody({ scroll: 'preserve' });
                    }
                }
            } catch (restoreErr) {
                console.error('[workbench/ask] Failed to restore turns after cancelled regenerate:', restoreErr);
                app.toast(String(restoreErr?.message || restoreErr), { error: true });
            }
        }
    }

    function buildAnswerActions(t, i, busy, last) {
        return msgActions([
            { iconName: 'copy', label: i18n('Copy'), done: i18n('Copied'), disabled: !answerText(t), onClick: () => copyText(answerText(t)) },
            last ? { iconName: 'refresh', label: i18n('Answer again'), disabled: busy, onClick: () => regenerate() } : null,
            { iconName: 'fork', label: i18n('Branch from here'), title: i18n('Copy up to this message into a new chat and continue there'), disabled: busy, onClick: async () => {
                const forked = await forkAt(i + 1);
                if (forked) {
                    app.toast(i18n('Branched into a new chat — the original is still in Earlier chats'));
                    input.focus({ preventScroll: true });
                }
            } },
        ]);
    }

    function renderSavedToolTrace(t) {
        const steps = summarizeToolTraceSteps(t?.toolMessages);
        if (!steps.length) return null;
        return h('details', { class: 'wb-saved-trace' },
            h('summary', {
                class: 'wb-saved-trace-sum',
                text: i18nFormat('Saved intermediate progress (${0} step(s))', steps.length),
            }),
            h('div', { class: 'wb-saved-trace-list' }, steps.map((step, idx) => h('div', { class: 'wb-saved-trace-item' },
                h('div', { class: 'wb-saved-trace-head', text: `${idx + 1}. ${readLabel(step.name)} (${step.name})` }),
                step.argsText && step.argsText !== '{}'
                    ? h('pre', { class: 'wb-saved-trace-pre', text: step.argsText })
                    : null,
                step.resultText
                    ? h('pre', { class: 'wb-saved-trace-pre is-result', text: step.resultText })
                    : null))));
    }

    function answerBlock(t, i, busy, last) {
        const reads = readsSummary(t.reads);
        const actsNode = buildAnswerActions(t, i, busy, last);
        const reqIds = Array.isArray(t.requestIds) ? [...new Set(t.requestIds.map(String).filter(Boolean))] : [];
        const openReq = async (reqId) => {
            if (typeof app.source.openRequestInspector === 'function') {
                try {
                    await app.source.openRequestInspector(reqId);
                    return;
                } catch (err) {
                    console.error(`[workbench/ask] Failed to open request inspector for "${reqId}":`, err);
                    app.toast(String(err?.message || err), { error: true });
                    return;
                }
            }
            copyText(reqId);
            app.toast(i18n('Request ID copied'));
        };

        const isInterrupted = !t.error && (t.status === 'in_progress' || t.status === 'interrupted') && !aiDisplayText(t).trim();
        const savedStepsCount = summarizeToolTraceSteps(t.toolMessages).length;
        const showSavedTrace = Boolean((t.error || isInterrupted) && savedStepsCount > 0);
        const interruptedNode = isInterrupted
            ? h('div', { class: 'wb-msg-interrupted' },
                icon('alert', { size: 13 }),
                h('span', {
                    text: savedStepsCount > 0
                        ? i18nFormat('Interrupted before final reply — ${0} step(s) were saved. Send another message to continue.', savedStepsCount)
                        : i18n('Interrupted before final reply. Send another message or regenerate to retry.'),
                }))
            : null;
        const errorContinuationHint = t.error && savedStepsCount > 0
            ? h('div', {
                class: 'wb-msg-trace-hint',
                text: i18nFormat('${0} intermediate step(s) saved — your next message will continue from here.', savedStepsCount),
            })
            : null;
        const traceNode = showSavedTrace ? renderSavedToolTrace(t) : null;
        const diffNode = renderDiffCard(t);
        const node = h('div', { class: 'wb-msg-ai' },
            reads ? h('div', { class: 'wb-reads' }, icon('eye', { size: 12 }), h('span', { text: i18nFormat('Used ${0}', reads) })) : null,
            t.error
                ? h('div', { class: 'wb-msg-error', text: t.error })
                : (interruptedNode || renderMarkdown(aiDisplayText(t))),
            errorContinuationHint,
            traceNode,
            reqIds.length ? h('div', { class: 'wb-req-links' },
                reqIds.map(id => h('button', {
                    type: 'button',
                    class: 'wb-req-link',
                    title: i18nFormat('Inspect request ${0}', id),
                    onClick: () => void openReq(id),
                }, icon('eye', { size: 11 }), h('span', { class: 'wb-req-link-id', text: id })))) : null,
            diffNode,
            actsNode);
        return { node, diffNode, actsNode };
    }

    function paintOpts() {
        clear(opts);
        const busy = currentBusy();
        opts.hidden = true;
        sendBtn.disabled = busy;
        input.disabled = busy;
        attachmentTray.setDisabled(busy);
    }

    function recordTurnChangesToHistory(turnId, changes) {
        if (!Array.isArray(changes) || changes.length === 0 || typeof app.history?.record !== 'function') {
            return '';
        }
        const firstLabel = String(changes[0]?.label || changes[0]?.path || changes[0]?.resourceId || '');
        const title = changes.length === 1
            ? firstLabel
            : i18nFormat('AI Assistant edits · ${0} changes', changes.length);
        return app.history.record({
            ws: 'ask',
            title,
            lines: changes.map(formatChangeLine),
            from: translate('AI Assistant', 'wb_ai_assistant'),
            undoKind: AI_VFS_TURN_UNDO_KIND,
            undoData: { turnId },
            changes,
        });
    }

    async function send(sendOpts = {}) {
        const hasOverride = typeof sendOpts?.overrideQuestion === 'string';
        const question = (hasOverride ? sendOpts.overrideQuestion : input.value).trim();
        const hideSeedFromUi = Boolean(sendOpts?.hideSeedFromUi);
        const hasReuseAttachments = Array.isArray(sendOpts?.reuseAttachments);
        const hasTrayAttachments = !hasReuseAttachments && attachmentTray.hasItems();
        const hasAnyAttachments = (hasReuseAttachments && sendOpts.reuseAttachments.length > 0) || hasTrayAttachments;
        if ((!question && !hasAnyAttachments) || currentBusy() || !store) return { persisted: false };

        const selection = selectionVersion;
        const startingSession = session;
        const ownerScope = startingSession ? scopeOf(startingSession) : currentScope();
        const stillViewingStart = () => selection === selectionVersion && session === startingSession;
        let ownerId = startingSession?.id || '';
        if (ownerId) pendingSessions.add(ownerId);
        else pendingNewSelection = selection;
        paintOpts();

        let runId = '';
        let controller = null;
        let newlyCreatedAttachmentPaths = [];
        let turnPersisted = false;
        let aiTurnSaved = false;
        let capturedPathsToGuard = [];
        const persistedCheckpointCaptures = new Set();
        let completionNotice = null;
        const ctx = getCtx();
        try {
            let attachments = [];
            if (hasReuseAttachments) {
                attachments = normalizeImageAttachments(sendOpts.reuseAttachments);
            } else if (hasTrayAttachments) {
                attachments = await attachmentTray.commit(
                    async (files) => {
                        const uploaded = await uploadChatAttachments(ctx, files, { allowFiles: true });
                        for (const item of uploaded) newlyCreatedAttachmentPaths.push(item.path);
                        return uploaded;
                    },
                    {
                        cloneManaged: async (paths) => {
                            const map = await copyChatAttachments(ctx, paths);
                            for (const copiedPath of map.values()) newlyCreatedAttachmentPaths.push(copiedPath);
                            return map;
                        },
                        clearAfter: false,
                    },
                );
            }

            const explicitSessionId = !startingSession && pendingSessionId ? pendingSessionId : '';
            if (explicitSessionId) pendingSessionId = '';
            const owner = startingSession || await store.create({
                ...(explicitSessionId ? { id: explicitSessionId } : {}),
                kind: 'ask',
                title: titleFrom(question, attachments),
            }, ownerScope);
            ownerId = owner.id;
            pendingSessions.add(ownerId);
            sessionScopes.set(ownerId, { kind: owner.kind || 'ask', scopeOpts: ownerScope });
            if (pendingNewSelection === selection) pendingNewSelection = -1;
            if (!startingSession && stillViewingStart()) session = owner;

            const started = await store.get(ownerId, ownerScope);
            if (!started) return { persisted: false };
            const saveTo = async (patch) => {
                const updated = await store.update(ownerId, patch, ownerScope);
                if (updated) {
                    if (session?.id === ownerId) session = updated;
                    if (isScopeInCurrentContext(ownerScope)) {
                        const summary = toSessionSummary(updated);
                        const idx = recentSessions.findIndex(r => r.id === ownerId);
                        if (idx >= 0) recentSessions[idx] = summary;
                        else recentSessions = [summary, ...recentSessions];
                    }
                }
                return updated;
            };

            const priorTurns = Array.isArray(started.turns) ? started.turns : [];
            const userTurnAt = Date.now();
            const saved = await saveTo({
                turns: [
                    ...priorTurns,
                    {
                        role: 'user',
                        text: question,
                        ...(hideSeedFromUi ? { hiddenFromUi: true } : {}),
                        ...(attachments.length ? { attachments } : {}),
                        at: userTurnAt,
                    },
                ],
            });
            if (!saved) return { persisted: false };
            turnPersisted = true;
            if (hasTrayAttachments && selection === selectionVersion && session?.id === ownerId) {
                attachmentTray.clear();
            }
            if (!hasOverride && session?.id === ownerId && input.value.trim() === question) {
                input.value = '';
                grow();
            }

            runId = `ask_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
            controller = new AbortController();
            const run = { runId, sessionId: ownerId, turnId: '', abort: controller, steps: [], estimatedTokens: 0 };
            activeRuns.set(runId, run);
            pendingSessions.delete(ownerId);
            if (session?.id === ownerId) {
                paintHead();
                paintBody({ scroll: 'bottom' });
            }

            const budget = getBudgetConfig();
            const history = buildAskHistory(priorTurns);
            const customPrompt = String(app.settings?.()?.ask?.systemPrompt || '');
            const aiTurnStartedAt = Date.now();
            let checkpointQueue = Promise.resolve();
            const persistCheckpoint = (cp) => {
                if (cp?.turnId) run.turnId = cp.turnId;
                const task = checkpointQueue.then(async () => {
                    const current = await store.get(ownerId, ownerScope);
                    if (!current) return;
                    const inProgressTurn = {
                        role: 'ai',
                        turnId: cp.turnId,
                        status: 'in_progress',
                        answer: '',
                        reads: Array.isArray(cp.reads) ? cp.reads : [],
                        toolMessages: Array.isArray(cp.toolMessages) ? cp.toolMessages : [],
                        ...(Array.isArray(cp.changes) && cp.changes.length ? { changes: cp.changes } : {}),
                        ...(cp.usage ? { usage: cp.usage } : {}),
                        ...(Number.isFinite(cp.estimatedTokens) ? { estimatedTokens: cp.estimatedTokens } : {}),
                        ...(Number.isFinite(cp.sent) ? { sent: cp.sent } : {}),
                        at: aiTurnStartedAt,
                        updatedAt: Date.now(),
                    };
                    const nextTurns = mergeTurnWithCheckpoints(current.turns, {
                        turnId: cp.turnId,
                        aiTurn: inProgressTurn,
                        compactionEvents: cp.compactionEvents,
                        anchorUserAt: userTurnAt,
                    });
                    const updated = await saveTo({ turns: nextTurns });
                    if (updated && Array.isArray(cp.captureAttachmentPaths)) {
                        for (const p of cp.captureAttachmentPaths) {
                            persistedCheckpointCaptures.add(p);
                        }
                    }
                });
                checkpointQueue = task.catch((cpErr) => {
                    console.error('[workbench/ask] Incremental checkpoint save failed:', cpErr);
                });
                return task;
            };

            let finalCompactionEvents = [];
            let finalTurnId = '';
            let turn;
            try {
                const result = await withActivityLease({
                    source: 'workbench:ask',
                    label: i18n('Workbench AI ask'),
                    scope: 'global',
                    onCancel: () => controller.abort(),
                }, () => runAsk({
                    question,
                    attachments,
                    history,
                    sessionId: ownerId,
                    acceptsImages: budget.acceptsImages,
                    acceptsFiles: budget.acceptsFiles,
                    maxContext: budget.maxContext,
                    maxTokens: budget.maxTokens,
                    systemPrompt: customPrompt,
                    skillsConfig: app.settings?.()?.skills ?? null,
                    customTools: app.settings?.()?.customTools,
                    ...(typeof app.agentTools === 'function' ? { extensionTools: app.agentTools() } : {}),
                    context: ctx,
                    signal: controller.signal,
                    generateSummary: buildSummaryGenerator(controller.signal),
                    request: (messages, tools, meta) => app.source.aiRequest('ask', {
                        messages,
                        tools,
                        signal: controller.signal,
                        ...(meta?.requestSource ? { requestSource: meta.requestSource } : {}),
                    }),
                    onStep: (step) => {
                        run.steps.push(step);
                        if (session?.id === ownerId) updateLiveStatus();
                    },
                    onUsage: (info) => {
                        run.estimatedTokens = Number(info?.estimatedTokens) || 0;
                        if (session?.id === ownerId) paintHead();
                    },
                    onTurnBegin: (tid) => {
                        run.turnId = tid;
                    },
                    onCheckpoint: (cp) => persistCheckpoint(cp),
                }));

                finalTurnId = result.turnId || run.turnId;
                capturedPathsToGuard = Array.isArray(result.captureAttachmentPaths) ? result.captureAttachmentPaths : [];
                finalCompactionEvents = Array.isArray(result.compactionEvents) ? result.compactionEvents : [];

                const historyId = recordTurnChangesToHistory(result.turnId, result.changes);
                turn = {
                    role: 'ai',
                    turnId: result.turnId,
                    status: 'completed',
                    answer: result.answer,
                    ...(result.reasoning ? { reasoning: result.reasoning } : {}),
                    ...(result.signature ? { signature: result.signature } : {}),
                    ...(result.reasoningBlocks ? { reasoningBlocks: result.reasoningBlocks } : {}),
                    ...(result.reasoningDetails ? { reasoningDetails: result.reasoningDetails } : {}),
                    ...(result.nativeParts ? { nativeParts: result.nativeParts } : {}),
                    ...(result.nativeContentBlocks ? { nativeContentBlocks: result.nativeContentBlocks } : {}),
                    ...(result.responsesOutputItems ? { responsesOutputItems: result.responsesOutputItems } : {}),
                    changes: result.changes,
                    ...(historyId ? { historyId } : {}),
                    requestIds: result.requestIds,
                    reads: result.reads,
                    toolMessages: result.toolMessages,
                    usage: result.usage,
                    estimatedTokens: result.estimatedTokens,
                    sent: result.sent,
                    at: aiTurnStartedAt,
                    updatedAt: Date.now(),
                };
                if (!controller.signal.aborted) {
                    completionNotice = {
                        id: `ask:${ownerId}`,
                        kind: 'ask',
                        title: translate('AI Assistant', 'wb_ai_assistant'),
                        statusText: i18n('AI Assistant reply is ready'),
                        previewText: turn.answer,
                        error: false,
                        tag: `luker-workbench-ask-${ownerId}`,
                    };
                }
            } catch (err) {
                finalTurnId = err?.turnId || run.turnId || '';
                const partialChanges = Array.isArray(err?.changes) ? err.changes : [];
                const partialToolMessages = Array.isArray(err?.toolMessages) ? err.toolMessages : [];
                finalCompactionEvents = Array.isArray(err?.compactionEvents) ? err.compactionEvents : [];
                capturedPathsToGuard = Array.isArray(err?.captureAttachmentPaths) ? err.captureAttachmentPaths : [];
                const historyId = partialChanges.length > 0 && finalTurnId
                    ? recordTurnChangesToHistory(finalTurnId, partialChanges)
                    : '';
                turn = {
                    role: 'ai',
                    ...(finalTurnId ? { turnId: finalTurnId } : {}),
                    status: controller.signal.aborted ? 'stopped' : 'error',
                    answer: '',
                    error: controller.signal.aborted ? i18n('Stopped.') : i18nFormat('Could not ask: ${0}', err?.message || err),
                    ...(partialChanges.length ? { changes: partialChanges } : {}),
                    ...(historyId ? { historyId } : {}),
                    reads: Array.isArray(err?.reads) ? err.reads : run.steps.slice(),
                    ...(partialToolMessages.length ? { toolMessages: partialToolMessages } : {}),
                    ...(err?.usage ? { usage: err.usage } : {}),
                    ...(Number.isFinite(err?.estimatedTokens) ? { estimatedTokens: err.estimatedTokens } : {}),
                    ...(Number.isFinite(err?.sent) ? { sent: err.sent } : {}),
                    at: aiTurnStartedAt,
                    updatedAt: Date.now(),
                };
                if (!controller.signal.aborted) {
                    completionNotice = {
                        id: `ask:${ownerId}`,
                        kind: 'ask',
                        title: translate('AI Assistant', 'wb_ai_assistant'),
                        statusText: i18n('AI Assistant request failed'),
                        previewText: turn.error,
                        error: true,
                        tag: `luker-workbench-ask-${ownerId}`,
                    };
                }
            }

            await checkpointQueue;
            const finished = await store.get(ownerId, ownerScope);
            if (finished) {
                const nextTurns = mergeTurnWithCheckpoints(finished.turns, {
                    turnId: finalTurnId,
                    aiTurn: turn,
                    compactionEvents: finalCompactionEvents,
                    anchorUserAt: userTurnAt,
                });
                const updated = await saveTo({ turns: nextTurns });
                if (updated) aiTurnSaved = true;
            }
            return { persisted: turnPersisted };
        } catch (err) {
            const errMsg = String(err?.message || err);
            const inViewNow = Boolean(isVisible() && ownerId && session?.id === ownerId);
            const foregroundNow = isPageForeground(el.ownerDocument || globalThis.document);
            if (ownerId && turnPersisted && !controller?.signal?.aborted) {
                if (inViewNow) {
                    app.toast(errMsg, { error: true });
                }
                if (!inViewNow || !foregroundNow) {
                    completionNotice = {
                        id: `ask:${ownerId}`,
                        kind: 'ask',
                        title: translate('AI Assistant', 'wb_ai_assistant'),
                        statusText: i18n('AI Assistant request failed'),
                        previewText: errMsg,
                        error: true,
                        tag: `luker-workbench-ask-${ownerId}`,
                    };
                } else {
                    completionNotice = null;
                }
            } else {
                completionNotice = null;
                app.toast(errMsg, { error: true });
            }
            return { persisted: turnPersisted };
        } finally {
            if (!turnPersisted && newlyCreatedAttachmentPaths.length > 0) {
                try {
                    const cleanup = await deleteChatAttachments(ctx, newlyCreatedAttachmentPaths);
                    if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                        console.error('[workbench/ask] Partial failure cleaning up temporary attachments:', cleanup.failed);
                    }
                } catch (delErr) {
                    console.error('[workbench/ask] Failed to clean up temporary attachments:', delErr);
                }
            }
            if (!aiTurnSaved && capturedPathsToGuard.length > 0) {
                const orphanCaptures = capturedPathsToGuard.filter(p => isAiAttachmentPath(p) && !persistedCheckpointCaptures.has(p));
                if (orphanCaptures.length > 0) {
                    try {
                        await deleteChatAttachments(ctx, orphanCaptures);
                    } catch (delErr) {
                        console.error('[workbench/ask] Failed to clean up unpersisted capture attachments:', delErr);
                    }
                }
            }
            if (pendingNewSelection === selection) pendingNewSelection = -1;
            if (ownerId) pendingSessions.delete(ownerId);
            if (runId) activeRuns.delete(runId);
            await refreshRecent();
            paintHead();
            const viewingOwner = ownerId ? session?.id === ownerId : stillViewingStart();
            if (viewingOwner) {
                paintBody({ scroll: 'follow' });
            } else {
                paintOpts();
            }
            if (completionNotice && ownerId && (aiTurnSaved || completionNotice.error)) {
                const targetSessionId = ownerId;
                const inView = Boolean(isVisible() && session?.id === targetSessionId);
                app.notifyBackgroundResult?.({
                    ...completionNotice,
                    inView,
                    onOpen: () => {
                        void app.open({ page: 'ask', sessionId: targetSessionId });
                    },
                });
            }
        }
    }

    const isVisible = () => Boolean(el.isConnected && app.isOpen?.() !== false);
    const unsubHistory = app.history?.subscribe?.(() => {
        if (!isVisible()) return;
        const turns = session?.turns || [];
        const hasDiffChange = renderedTurns.some((rec) => {
            if (rec.role !== 'ai') return false;
            const nextDiffSig = getDiffCardState(turns[rec.index])?.sig || '';
            return nextDiffSig !== rec.diffSig;
        });
        if (hasDiffChange) paintBody({ scroll: 'preserve' });
    }) || (() => {});

    async function syncScopeChange({ fetchRecent = true } = {}) {
        const nextKey = activeContextKey();
        const isPinnedInSameContext = Boolean(
            session
            && session.id === pinnedForeignSessionId
            && pinnedFromContextKey
            && nextKey === pinnedFromContextKey,
        );
        if (nextKey === activeScopeKey) return;
        activeScopeKey = nextKey;
        if (isPinnedInSameContext) {
            recentSessions = [];
            if (!fetchRecent) return;
            paintHead();
            await refreshRecent();
            if (activeScopeKey === nextKey) paintHead();
            return;
        }
        pinnedForeignSessionId = '';
        pinnedFromContextKey = '';
        selectionVersion++;
        if (session && !isScopeInCurrentContext(scopeOf(session))) {
            session = null;
        }
        recentSessions = [];
        if (!fetchRecent) return;
        paintBody({ scroll: 'bottom' });
        paintHead();
        await refreshRecent();
        if (activeScopeKey === nextKey) paintHead();
    }

    async function reconcileInterruptedTurns(loadedSession, sOpts) {
        if (!store || !loadedSession?.id || !Array.isArray(loadedSession.turns)) return;
        const activeRun = activeRunForSession(loadedSession.id);
        const candidates = loadedSession.turns
            .map((t, idx) => ({ t, idx }))
            .filter(({ t }) => (
                t?.role === 'ai'
                && t.status === 'in_progress'
                && (!activeRun || (activeRun.turnId && activeRun.turnId !== t.turnId))
            ));
        if (!candidates.length) return;

        const targetId = loadedSession.id;
        let changed = false;
        const reconciledTurns = loadedSession.turns.map(t => (t && typeof t === 'object' ? { ...t } : t));
        for (const { idx } of candidates) {
            const turnCopy = reconciledTurns[idx];
            if (!turnCopy) continue;
            if (turnCopy.turnId && !loadedSession.imported && !turnCopy.imported && typeof globalThis.fetch === 'function') {
                try {
                    const summary = await fetchAiVfsTurnSummary({ turnId: turnCopy.turnId, context: getCtx() });
                    if (summary && Array.isArray(summary.changes) && summary.changes.length > 0) {
                        turnCopy.changes = summary.changes;
                        if (!turnCopy.historyId) {
                            const historyId = recordTurnChangesToHistory(turnCopy.turnId, summary.changes);
                            if (historyId) turnCopy.historyId = historyId;
                        }
                    }
                } catch (err) {
                    console.error(`[workbench/ask] Failed to reconcile interrupted turn "${turnCopy.turnId}":`, err);
                    continue;
                }
            }
            turnCopy.status = 'interrupted';
            changed = true;
        }
        if (!changed) return;
        if (activeRunForSession(targetId)) return;
        try {
            const updated = await store.update(targetId, { turns: reconciledTurns }, sOpts);
            if (updated && session?.id === targetId) {
                session = updated;
                paintHead();
                paintBody({ scroll: 'preserve' });
            }
        } catch (err) {
            console.error('[workbench/ask] Failed to persist reconciled interrupted turns:', err);
        }
    }

    async function loadSessionAcrossContext(requestedId) {
        if (!store) return null;
        const candidates = [];
        const seen = new Set();
        const add = (sOpts) => {
            if (!sOpts) return;
            const k = scopeKey(sOpts);
            if (!seen.has(k)) {
                seen.add(k);
                candidates.push(sOpts);
            }
        };
        add(sessionScopes.get(requestedId)?.scopeOpts);
        for (const sOpts of allActiveContextScopes()) add(sOpts);
        for (const sOpts of candidates) {
            try {
                const found = await store.get(requestedId, sOpts);
                if (found) {
                    sessionScopes.set(found.id, { kind: found.kind || 'ask', scopeOpts: sOpts });
                    return found;
                }
            } catch {
                // Continue checking remaining candidate scopes
            }
        }
        return null;
    }

    return {
        el,
        flush: true,
        async show(o = {}) {
            const prevKey = activeScopeKey;
            const nextKey = activeContextKey();
            activeScopeKey = nextKey;
            const hasExplicitSessionId = typeof o.sessionId === 'string' && o.sessionId.trim().length > 0;
            const keepPinnedForeign = Boolean(
                session
                && session.id === pinnedForeignSessionId
                && pinnedFromContextKey
                && nextKey === pinnedFromContextKey,
            );
            if (
                !hasExplicitSessionId
                && !keepPinnedForeign
                && ((prevKey && prevKey !== nextKey) || (session && !isScopeInCurrentContext(scopeOf(session))))
            ) {
                selectionVersion++;
                session = null;
                pendingSessionId = '';
                pinnedForeignSessionId = '';
                pinnedFromContextKey = '';
                recentSessions = [];
            }
            if (o.newSession) {
                selectionVersion++;
                session = null;
                pendingSessionId = hasExplicitSessionId ? o.sessionId.trim() : '';
                pinnedForeignSessionId = '';
                pinnedFromContextKey = '';
            } else if (hasExplicitSessionId) {
                const requestedId = o.sessionId.trim();
                const loaded = await loadSessionAcrossContext(requestedId);
                if (loaded) {
                    selectionVersion++;
                    session = loaded;
                    pendingSessionId = '';
                    const liveKeyAfterLoad = activeContextKey();
                    activeScopeKey = liveKeyAfterLoad;
                    if (isScopeInCurrentContext(scopeOf(loaded))) {
                        pinnedForeignSessionId = '';
                        pinnedFromContextKey = '';
                    } else {
                        pinnedForeignSessionId = loaded.id;
                        pinnedFromContextKey = liveKeyAfterLoad;
                    }
                    void reconcileInterruptedTurns(loaded, scopeOf(loaded));
                } else {
                    selectionVersion++;
                    session = null;
                    pendingSessionId = requestedId;
                    pinnedForeignSessionId = '';
                    pinnedFromContextKey = '';
                }
            }
            if (session?.id && isVisible()) {
                app.dismissBackgroundNotification?.(`ask:${session.id}`);
            }
            syncInputPlaceholder();
            paintChips();
            paintSide();
            paintHead();
            paintBody({ scroll: 'bottom' });
            loadCounts();
            if (o.draft) {
                input.value = o.draft;
                grow();
            } else if (o.seedPrompt && !o.autoSend && !o.hideSeedFromUi) {
                input.value = o.seedPrompt;
                grow();
            }
            await refreshRecent();
            paintHead();
            if (o.autoSend && (o.seedPrompt || o.draft)) {
                void send({
                    overrideQuestion: String(o.seedPrompt || o.draft),
                    hideSeedFromUi: Boolean(o.hideSeedFromUi),
                });
            } else {
                requestAnimationFrame(() => input.focus({ preventScroll: true }));
            }
            return { opened: true };
        },
        onSnapshot() {
            if (!isVisible()) {
                void syncScopeChange({ fetchRecent: false });
                return;
            }
            paintSide();
            void syncScopeChange({ fetchRecent: true });
        },
        onRegistryUpdate() {
            if (!isVisible()) return;
            syncInputPlaceholder();
            paintChips();
            paintSide();
            paintHead();
        },
        onUiModeChange() {
            if (!isVisible()) return;
            syncInputPlaceholder();
            paintChips();
            paintSide();
            paintHead();
            paintBody();
        },
        onEscape() {
            if (sideOpen) { sideOpen = false; paintSide(); return true; }
            const run = session?.id ? activeRunForSession(session.id) : null;
            if (run) { run.abort?.abort(); return true; }
            return false;
        },
        destroy() {
            lastHeadSig = '';
            resetRenderedBody();
            historySelectControl?.destroy?.();
            historySelectControl = null;
            unsubHistory();
            bodyScroll.destroy();
            attachmentTray.destroy();
            for (const run of activeRuns.values()) run.abort?.abort();
            activeRuns.clear();
            pendingSessions.clear();
        },
    };
}
