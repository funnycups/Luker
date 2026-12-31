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
    setButtonExternalDisabled,
    wrapAsyncButtonAction,
} from '../ui/components.js';
import { createChatScrollController } from '../ui/chat-scroll.js';
import { renderMarkdown } from '../ui/markdown.js';
import {
    AI_VFS_TURN_UNDO_KIND,
    buildAskHistory,
    extractAskProcessRounds,
    fetchAiVfsTurnSummary,
    formatAskTurnCopyText,
    hasAskTurnCopyText,
    readLabel,
    readsSummary,
    revertAiVfsTurn,
    runAsk,
} from '../model/ask.js';
import {
    DEFAULT_CONTEXT_BUDGET,
    DEFAULT_RESPONSE_RESERVE,
    compactAgentHistory,
    computeCompactionThreshold,
    estimateMessageTokens,
    groupExchangeBlocks,
} from '../model/compaction.js';
import { createAskSessionController, scopeKey } from '../model/ask-session-controller.js';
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

// Structural pagination batch sizes for incremental Ask turn mounting; earlier turns mount on demand with zero truncation.
const INITIAL_VISIBLE_ENTRIES = 24;
const EARLIER_ENTRIES_STEP = 24;

function countProcessTools(rounds) {
    let count = 0;
    for (const r of rounds) {
        count += Array.isArray(r?.tools) ? r.tools.length : 0;
    }
    return count;
}

function summarizeChangesSig(changes) {
    if (!Array.isArray(changes) || changes.length === 0) return '';
    return changes
        .map(c => `${c?.action || ''}:${c?.resourceId || ''}:${c?.path || ''}:${c?.label || ''}:${String(c?.unifiedDiff || '').length}`)
        .join('|');
}

function classifyDiffLineClass(line) {
    if (line.startsWith('+++') || line.startsWith('---')) return 'wb-diff-line is-file';
    if (line.startsWith('@@')) return 'wb-diff-line is-hunk';
    if (line.startsWith('+')) return 'wb-diff-line is-add';
    if (line.startsWith('-')) return 'wb-diff-line is-del';
    return 'wb-diff-line';
}

function renderUnifiedDiffPre(diffText) {
    const pre = h('pre', { class: 'wb-diff-pre' });
    const raw = String(diffText || '');
    if (!raw) return pre;
    const lines = raw.split('\n');
    const doc = pre.ownerDocument || document;
    const frag = doc.createDocumentFragment();
    let runCls = '';
    let runLines = [];
    const flushRun = (hasMore) => {
        if (!runLines.length) return;
        const text = hasMore ? `${runLines.join('\n')}\n` : runLines.join('\n');
        frag.appendChild(h('span', { class: runCls, text }));
        runLines = [];
    };
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const cls = classifyDiffLineClass(line);
        if (runLines.length > 0 && cls !== runCls) {
            flushRun(true);
        }
        runCls = cls;
        runLines.push(line);
    }
    flushRun(false);
    pre.appendChild(frag);
    return pre;
}

/**
 * Builds a `<details>` element that skips creating its body DOM subtree while
 * collapsed, mounts synchronously on summary activation before opening, and
 * unmounts on collapse so closed tool traces and diffs carry zero layout cost.
 */
function createLazyDetails({ className = '', summaryNode, buildContent, initialOpen = false }) {
    const detailsEl = h('details', { class: className }, summaryNode);
    let contentNode = null;
    const ensureMounted = () => {
        if (contentNode) return;
        const built = buildContent();
        if (!built) return;
        contentNode = built;
        detailsEl.appendChild(contentNode);
    };
    const unmount = () => {
        if (!contentNode) return;
        contentNode.remove();
        contentNode = null;
    };
    summaryNode?.addEventListener?.('click', (ev) => {
        if (ev?.defaultPrevented || detailsEl.open) return;
        ensureMounted();
        queueMicrotask(() => {
            if (!detailsEl.open) unmount();
        });
    });
    detailsEl.addEventListener('toggle', () => {
        if (detailsEl.open) {
            ensureMounted();
        } else {
            unmount();
        }
    });
    if (initialOpen) {
        ensureMounted();
        detailsEl.open = true;
    }
    return detailsEl;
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
    const sendBtn = button(i18n('Send'), () => send(), { iconName: 'send', className: 'is-primary wb-send', autoLock: false });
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
        const busy = currentBusy();
        put(chipsRow, chips().map(c => h('button', {
            type: 'button',
            class: 'wb-chip',
            disabled: busy,
            onClick: () => {
                if (currentBusy()) return;
                input.value = c;
                grow();
                input.focus({ preventScroll: true });
            },
        }, c)));
    }
    syncInputPlaceholder();

    let refreshVersion = 0;
    let sideOpen = false;
    let deleting = false;
    let archiving = false;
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
    let earlierBarNode = null;
    let renderedHiddenCount = 0;
    let quotaSessionId = '';
    let visibleEntryQuota = INITIAL_VISIBLE_ENTRIES;
    let lastTotalEntries = 0;
    let renderedTurns = [];
    let liveState = null;
    let cachedStatsKey = '';
    let cachedStatsSessionRef = null;
    let cachedStatsLastTurnRef = null;
    let cachedStatsValue = null;
    const diffCardErrors = new Map();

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

    const GLOBAL_SCOPE = Object.freeze({ scope: 'global' });

    function currentScope() {
        return GLOBAL_SCOPE;
    }

    function currentChatScope() {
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
        return hasChatId ? { scope: 'chat' } : null;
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

    function relatedLegacyScopes(primaryScope = currentScope()) {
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
        const chatScope = currentChatScope();
        if (chatScope) addIfNew(chatScope);
        const avatar = currentCharAvatar();
        if (avatar) addIfNew({ scope: 'character', avatar });
        const ref = currentPresetRef();
        if (ref) addIfNew({ scope: 'preset', target: ref });
        return extras;
    }

    function allActiveContextScopes() {
        const primary = currentScope();
        return [primary, ...relatedLegacyScopes(primary)];
    }

    function activeContextKey() {
        return allActiveContextScopes().map(scopeKey).join('|');
    }

    function isScopeInCurrentContext(sOpts) {
        const targetKey = scopeKey(sOpts);
        return allActiveContextScopes().some(s => scopeKey(s) === targetKey);
    }

    const sessionCtrl = createAskSessionController({
        store,
        currentScope,
        activeContextKey,
        isScopeInCurrentContext,
    });

    const scopeOf = (s) => sessionCtrl.scopeOf(s);
    const activeRunForSession = (sessionId) => sessionCtrl.activeRunForSession(sessionId);
    const currentBusy = () => sessionCtrl.isBusy();
    paintChips();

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
        const session = sessionCtrl.getSession();
        const budget = getBudgetConfig();
        const threshold = computeCompactionThreshold(budget);
        const turns = session?.turns || [];
        const lastTurnRef = turns.length > 0 ? turns[turns.length - 1] : null;
        const activeRun = session?.id ? activeRunForSession(session.id) : null;
        const busy = currentBusy();
        const liveEst = activeRun && activeRun.estimatedTokens > 0 ? activeRun.estimatedTokens : 0;
        const statsKey = `${session?.id || ''}:${turns.length}:${threshold}:${liveEst}:${busy ? 1 : 0}`;
        if (
            cachedStatsValue
            && cachedStatsKey === statsKey
            && cachedStatsSessionRef === session
            && cachedStatsLastTurnRef === lastTurnRef
        ) {
            return cachedStatsValue;
        }

        let usedTokens = 0;
        let historyMsgs = null;
        const getReadOnlyHistory = () => {
            if (!historyMsgs) {
                historyMsgs = buildAskHistory(turns, { cloneMessages: false });
            }
            return historyMsgs;
        };

        if (liveEst > 0) {
            usedTokens = liveEst;
        } else if (turns.length > 0) {
            let lastAi = null;
            let lastAiIdx = -1;
            let lastCompactIdx = -1;
            for (let idx = turns.length - 1; idx >= 0; idx -= 1) {
                const item = turns[idx];
                if (lastCompactIdx < 0 && item?.role === 'compaction') {
                    lastCompactIdx = idx;
                }
                if (!lastAi && item?.role === 'ai' && !item.error) {
                    lastAi = item;
                    lastAiIdx = idx;
                }
                if (lastAi && lastCompactIdx >= 0) break;
            }
            if (lastAi && lastAiIdx > lastCompactIdx && lastAi.usage) {
                const p = Number(lastAi.usage.prompt_tokens) || 0;
                const c = Number(lastAi.usage.completion_tokens) || 0;
                if (p + c > 0) usedTokens = p + c;
            }
            if (!usedTokens) {
                usedTokens = estimateMessageTokens(getReadOnlyHistory());
            }
        }
        // downstream-limit(ui-layout): context-usage ring percentage display spans 0-100 percent of threshold
        const pct = threshold > 0 ? Math.min(100, Math.round((usedTokens / threshold) * 100)) : 0;
        const { userIndices, standaloneAiIndices } = findCompactableUserTurnIndices(turns);
        const canCompact = !busy
            && Boolean(session?.id)
            && (
                userIndices.length >= 2
                || (userIndices.length === 1 && groupExchangeBlocks(getReadOnlyHistory()).length >= 2)
                || (standaloneAiIndices.length >= 1 && getReadOnlyHistory().length > 0)
            );
        const computed = { usedTokens, threshold, pct, canCompact };
        cachedStatsKey = statsKey;
        cachedStatsSessionRef = session;
        cachedStatsLastTurnRef = lastTurnRef;
        cachedStatsValue = computed;
        return computed;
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
            if (!input.disabled && !currentBusy()) {
                void send();
            }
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
                        try {
                            app.source.enableDebugLogging();
                            app.toast(i18n('Frontend debug logging is on'));
                            return loadCounts();
                        } catch (err) {
                            app.toast(String(err?.message || err), { error: true });
                        }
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
        const extraScopes = relatedLegacyScopes(primaryScope);
        const key = activeContextKey();
        const ver = ++refreshVersion;
        if (!store) {
            sessionCtrl.setRecentSessions([]);
            return;
        }
        try {
            const [primaryRes, ...extraResults] = await Promise.allSettled([
                store.list(null, primaryScope),
                ...extraScopes.map(sOpts => store.list(null, sOpts)),
            ]);
            if (ver !== refreshVersion || key !== sessionCtrl.getActiveScopeKey()) return;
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
                sessionCtrl.setSessionScope(s.id, { kind: s.kind || 'ask', scopeOpts: primaryScope });
                merged.push(s);
            }

            for (let i = 0; i < extraResults.length; i += 1) {
                const res = extraResults[i];
                const extraScope = extraScopes[i];
                if (res.status === 'rejected') {
                    const err = res.reason;
                    if (err?.code !== 'unsupported' && err?.code !== 'unavailable') {
                        console.error(`[workbench/ask] Failed to list legacy sessions for scope "${scopeKey(extraScope)}":`, err);
                    }
                    continue;
                }
                const list = (Array.isArray(res.value) ? res.value : [])
                    .filter(s => s && s.id && (!s.kind || s.kind === 'ask' || s.kind === 'iterate'));
                for (const s of list) {
                    if (seenIds.has(s.id)) continue;
                    seenIds.add(s.id);
                    sessionCtrl.setSessionScope(s.id, { kind: s.kind || 'ask', scopeOpts: extraScope });
                    merged.push(s);
                }
            }

            merged.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
            sessionCtrl.setRecentSessions(merged);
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
        const target = sessionCtrl.getSession();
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

        sessionCtrl.setCompacting(true);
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
            if (updated && sessionCtrl.getSession()?.id === target.id) {
                sessionCtrl.setSession(updated);
            }
            app.toast(i18nFormat('Context compacted (${0} → ${1} tokens)', formatTokens(checkpointTurn.beforeTokens), formatTokens(checkpointTurn.afterTokens)));
        } catch (err) {
            app.toast(i18nFormat('Could not compact context: ${0}', err?.message || err), { error: true });
        } finally {
            sessionCtrl.setCompacting(false);
            paintHead();
            paintBody({ scroll: 'follow' });
        }
    }

    let lastHeadSig = '';

    function computeHeadSig(recent, stats) {
        const session = sessionCtrl.getSession();
        const recentSig = recent.map(s => `${s.id}:${s.title || ''}:${s.updatedAt || 0}`).join('|');
        return [
            translate('AI Assistant', 'wb_ai_assistant'),
            session?.id || '',
            Boolean(store),
            currentBusy(),
            sessionCtrl.isCompacting(),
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
        const session = sessionCtrl.getSession();
        const compacting = sessionCtrl.isCompacting();
        const busy = currentBusy();
        const recent = sessionCtrl.getRecentSessions();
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
                () => compactCurrentSession(),
                { className: 'is-ghost is-sm wb-compact-btn', disabled: compacting || busy },
            )
            : null;

        const canExport = Boolean(store && !archiving && (session?.id || recent.length > 0));
        const exportBtn = store ? iconButton('download', i18n('Export chat history'), () => handleExportAskClick(), {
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
            session?.id && store ? iconButton('trash', i18n('Delete conversation'), () => deleteCurrentSession(), {
                className: 'wb-chat-del',
                size: 15,
                disabled: deleting,
            }) : null,
            button(i18n('New conversation'), () => {
                sessionCtrl.resetSelection();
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

    async function exportAskSessionEntries(entries) {
        if (!store || archiving || !Array.isArray(entries) || entries.length === 0) return;
        const session = sessionCtrl.getSession();
        archiving = true;
        paintHead();
        try {
            const fullSessions = [];
            for (const item of entries) {
                if (!item?.id) continue;
                const loaded = await store.get(item.id, scopeOf(item));
                if (loaded) {
                    fullSessions.push(loaded);
                } else if (session?.id === item.id) {
                    fullSessions.push(session);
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

    async function handleExportAskClick() {
        const session = sessionCtrl.getSession();
        const recentSessions = sessionCtrl.getRecentSessions();
        if (!store || archiving) return;
        const hasCurrent = Boolean(session?.id);
        const total = recentSessions.length;
        if (!hasCurrent && total === 0) return;

        let mode = '';
        if (hasCurrent && total > 1) {
            archiving = true;
            paintHead();
            try {
                mode = await chooseExportScope(total);
            } finally {
                archiving = false;
                paintHead();
            }
            if (!mode) return;
        } else if (hasCurrent) {
            mode = 'current';
        } else {
            mode = 'all';
        }

        if (mode === 'current') {
            await exportAskSessionEntries([session]);
        } else {
            await exportAskSessionEntries(recentSessions);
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
                sessionCtrl.setSessionScope(created.id, { kind: 'ask', scopeOpts: targetScope });
                if (!firstCreated) firstCreated = created;
            }
            await refreshRecent();
            if (firstCreated) {
                sessionCtrl.resetSelection({ nextSession: firstCreated });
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

    function resolveKnownSessionById(id) {
        const cleanId = String(id || '').trim();
        if (!cleanId) return null;
        const current = sessionCtrl.getSession();
        const fromRecent = sessionCtrl.getRecentSessions().find(s => s?.id === cleanId) || null;
        if (fromRecent) return fromRecent;
        if (current?.id === cleanId) return current;
        return { id: cleanId, title: '' };
    }

    async function deleteAskSessionsByIds(rawIds) {
        if (!store || deleting || archiving) return;
        const ids = [...new Set((Array.isArray(rawIds) ? rawIds : [rawIds]).map(id => String(id || '').trim()).filter(Boolean))];
        if (!ids.length) return;
        const targets = ids.map(resolveKnownSessionById).filter(Boolean);
        if (!targets.length) return;

        deleting = true;
        paintHead();
        try {
            const isBulk = targets.length > 1;
            const confirmed = await confirmDialog(app.layer || el, {
                title: isBulk ? i18n('Delete conversations') : i18n('Delete conversation'),
                message: isBulk
                    ? i18nFormat('Delete ${0} selected conversation(s)? This cannot be undone.', targets.length)
                    : i18nFormat('Delete "${0}"? This cannot be undone.', targets[0].title || i18n('New conversation')),
                okLabel: i18n('Delete'),
                danger: true,
            });
            if (!confirmed) return;

            const idSet = new Set(targets.map(t => t.id));
            for (const id of idSet) {
                activeRunForSession(id)?.abort?.abort();
                app.dismissBackgroundNotification?.(`ask:${id}`);
            }

            const byScope = new Map();
            for (const entry of targets) {
                const sOpts = scopeOf(entry);
                const sKey = scopeKey(sOpts);
                let bucket = byScope.get(sKey);
                if (!bucket) {
                    bucket = { scopeOpts: sOpts, ids: [] };
                    byScope.set(sKey, bucket);
                }
                bucket.ids.push(entry.id);
            }

            for (const bucket of byScope.values()) {
                if (bucket.ids.length > 1 && typeof store.removeMany === 'function') {
                    await store.removeMany(bucket.ids, bucket.scopeOpts);
                } else {
                    for (const id of bucket.ids) {
                        await store.remove(id, bucket.scopeOpts);
                    }
                }
            }

            for (const id of idSet) {
                sessionCtrl.deleteSessionScope(id);
            }
            sessionCtrl.setRecentSessions(sessionCtrl.getRecentSessions().filter(s => !idSet.has(s.id)));
            const activeRemoved = Boolean(sessionCtrl.getSession()?.id && idSet.has(sessionCtrl.getSession().id));
            if (activeRemoved) {
                sessionCtrl.resetSelection();
            }
            paintHead();
            if (activeRemoved) {
                paintBody({ scroll: 'bottom' });
            }
            app.toast(isBulk ? i18nFormat('Deleted ${0} conversation(s)', targets.length) : i18n('Conversation deleted'));
        } catch (err) {
            app.toast(String(err?.message || err), { error: true });
        } finally {
            deleting = false;
            paintHead();
        }
    }

    async function deleteCurrentSession() {
        const target = sessionCtrl.getSession();
        if (!target?.id) return;
        await deleteAskSessionsByIds([target.id]);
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
            sessionCtrl.getSession()?.id || '',
            async (pickedId) => {
                if (!pickedId) {
                    sessionCtrl.resetSelection();
                    paintHead();
                    paintBody({ scroll: 'bottom' });
                    return;
                }
                let pickVersion = -1;
                try {
                    const res = await sessionCtrl.selectHistorySession(pickedId, {
                        onCached: (cached) => {
                            if (isVisible()) app.dismissBackgroundNotification?.(`ask:${cached.id}`);
                            paintBody({ scroll: 'bottom' });
                        },
                    });
                    pickVersion = res.version;
                    if (res.stale) return;
                    if (res.session?.id && isVisible()) app.dismissBackgroundNotification?.(`ask:${res.session.id}`);
                    paintHead();
                    paintBody({ scroll: 'bottom' });
                    if (res.loaded) {
                        void reconcileInterruptedTurns(res.loaded, res.targetScope);
                        if (res.loaded.turns?.some(t => t?.role === 'ai' && Array.isArray(t?.changes) && t.changes.length > 0 && t?.turnId)) {
                            void app.history?.refresh?.({ turns: true, state: false });
                        }
                    }
                } catch (err) {
                    if (pickVersion === -1 || pickVersion === sessionCtrl.getSelectionVersion()) {
                        app.toast(String(err?.message || err), { error: true });
                    }
                }
            },
            {
                ariaLabel: i18n('Earlier chats'),
                className: 'wb-chat-hist',
                actions: store ? {
                    canDelete: (item) => Boolean(!deleting && !archiving && item?.value),
                    deleteButtonTitle: i18n('Delete conversation'),
                    bulkDeleteButtonTitle: i18n('Delete'),
                    bulkExportButtonTitle: i18n('Export'),
                    selectAllTitle: i18n('Select all'),
                    selectedLabel: i18n('Selected'),
                    clearSelectionLabel: i18n('Clear selection'),
                    onDelete: (item) => deleteAskSessionsByIds([item.value]),
                    onBulkDelete: (items) => deleteAskSessionsByIds(items.map(it => it.value)),
                    onBulkExport: (items) => {
                        const entries = items.map(it => resolveKnownSessionById(it.value)).filter(Boolean);
                        return exportAskSessionEntries(entries);
                    },
                } : null,
            },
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
            translate('Edit', 'wb_edit_message'),
            i18n('Answer again'),
            i18n('Branch from here'),
            translate('Undo', 'wb_undo'),
            i18n('Undone'),
            i18n('Stop answering'),
            i18n('Ask whatever you want to know'),
            i18n('Show ${0} earlier messages'),
            i18n('Show ${0} earlier messages · ${1} remaining'),
            i18n('Show all'),
        ].join('\0');
    }

    function turnContentSignature(t, index, rounds = null) {
        if (t?.role === 'compaction') {
            return `compaction:${index}:${t.at || ''}:${Number(t.beforeTokens) || 0}:${Number(t.afterTokens) || 0}:${String(t.summaryText || '')}`;
        }
        if (t?.role === 'user') {
            return `user:${index}:${t.at || ''}:${String(t.text || '')}:${JSON.stringify(t.attachments || [])}`;
        }
        const resolvedRounds = Array.isArray(rounds) ? rounds : extractAskProcessRounds(t);
        const roundsSig = resolvedRounds.map(r => `${r.text.length}:${r.tools.length}:${r.interrupted ? 1 : 0}`).join('|');
        const traceLen = Array.isArray(t?.toolMessages) ? t.toolMessages.length : 0;
        const reqSig = Array.isArray(t?.requestIds) ? t.requestIds.join(',') : '';
        return `ai:${index}:${String(t?.turnId || '')}:${String(t?.status || '')}:${String(t?.historyId || '')}:${t?.at || ''}:${t?.updatedAt || ''}:${String(t?.error || '')}:${aiDisplayText(t)}:${String(t?.partialAnswer || '')}:${readsSummary(t?.reads)}:${traceLen}:${roundsSig}:${reqSig}:${summarizeChangesSig(t?.changes)}`;
    }

    function syncActionButtonsDisabled(actsNode, busy) {
        if (!actsNode) return;
        for (let b = 1; b < actsNode.children.length; b += 1) {
            setButtonExternalDisabled(actsNode.children[b], busy);
        }
    }

    function renderLiveProgressContent(container, timeline) {
        clear(container);
        if (!Array.isArray(timeline) || timeline.length === 0) {
            container.hidden = true;
            return;
        }
        const nodes = [];
        let pendingTools = [];
        const flushTools = () => {
            if (!pendingTools.length) return;
            const summary = readsSummary(pendingTools);
            if (summary) {
                nodes.push(h('div', { class: 'wb-reads wb-iter-live-tools' }, icon('eye', { size: 12 }), h('span', { text: i18nFormat('Used ${0}', summary) })));
            }
            pendingTools = [];
        };
        for (const item of timeline) {
            if (item?.kind === 'text' && String(item.text || '').trim()) {
                flushTools();
                nodes.push(h('div', { class: 'wb-iter-round-text' }, renderMarkdown(item.text)));
            } else if (item?.kind === 'tool' && item.name) {
                pendingTools.push(item);
            }
        }
        flushTools();
        if (!nodes.length) {
            container.hidden = true;
            return;
        }
        container.hidden = false;
        put(container, nodes);
    }

    function resetRenderedBody() {
        clear(body);
        emptyNode = null;
        forkNoteNode = null;
        earlierBarNode = null;
        renderedHiddenCount = 0;
        renderedTurns = [];
        liveState = null;
        renderedSessionId = '';
        renderedLocaleSig = '';
        renderedForkedFrom = '';
    }

    function expandEarlierTurns(count) {
        const anchorNode = renderedTurns[0]?.node || null;
        const prevAnchorOffset = anchorNode ? anchorNode.offsetTop - body.scrollTop : 0;
        visibleEntryQuota += count;
        paintBody({ scroll: 'preserve' });
        if (anchorNode && anchorNode.isConnected) {
            body.scrollTop = Math.max(0, anchorNode.offsetTop - prevAnchorOffset);
        }
    }

    function renderEarlierBar(hiddenCount) {
        const stepCount = hiddenCount > EARLIER_ENTRIES_STEP ? EARLIER_ENTRIES_STEP : hiddenCount;
        const hasMoreAfterStep = hiddenCount > stepCount;
        const stepLabel = hasMoreAfterStep
            ? i18nFormat('Show ${0} earlier messages · ${1} remaining', stepCount, hiddenCount)
            : i18nFormat('Show ${0} earlier messages', hiddenCount);
        const stepBtn = button(stepLabel, () => expandEarlierTurns(stepCount), {
            ghost: true,
            small: true,
            className: 'wb-earlier-btn',
            autoLock: false,
        });
        stepBtn.dataset.wbAskLoadEarlier = 'step';
        const showAllBtn = hasMoreAfterStep
            ? button(i18n('Show all'), () => expandEarlierTurns(hiddenCount), {
                ghost: true,
                small: true,
                className: 'wb-earlier-all-btn',
                autoLock: false,
            })
            : null;
        if (showAllBtn) showAllBtn.dataset.wbAskLoadEarlier = 'all';
        return h('div', { class: 'wb-earlier-bar', dataset: { hiddenTurns: String(hiddenCount) } }, stepBtn, showAllBtn);
    }

    function createLazyLegacyHistoryLookup() {
        let map = null;
        return (id) => {
            if (!id || !app.history?.list) return null;
            if (!map) {
                map = new Map();
                for (const entry of app.history.list() || []) {
                    if (entry?.id) map.set(entry.id, entry);
                }
            }
            return map.get(id) || null;
        };
    }

    function updateLiveStatus() {
        const session = sessionCtrl.getSession();
        const busy = currentBusy();
        const run = session?.id ? activeRunForSession(session.id) : null;
        if (
            busy
            && !sessionCtrl.isCompacting()
            && liveState
            && liveState.runRef === run
            && liveState.textEl?.isConnected
            && body.contains(liveState.textEl)
        ) {
            bodyScroll.paint(() => {
                const timeline = run?.timeline || [];
                if (liveState.progressEl && liveState.timelineLen !== timeline.length) {
                    renderLiveProgressContent(liveState.progressEl, timeline);
                    liveState.timelineLen = timeline.length;
                }
                liveState.textEl.textContent = formatLiveStatusText(run?.steps || []);
            }, { scroll: 'follow' });
            return;
        }
        paintBody({ scroll: 'follow' });
    }

    function paintBody({ scroll = 'follow' } = {}) {
        const session = sessionCtrl.getSession();
        const compacting = sessionCtrl.isCompacting();
        const busy = currentBusy();
        const run = session?.id ? activeRunForSession(session.id) : null;
        const turns = session?.turns || [];
        const nextSessionId = session?.id || '';
        const nextLocaleSig = currentBodyLocaleSig();
        const nextForkedFrom = String(session?.forkedFrom || '');

        const rawEntries = [];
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
            rawEntries.push({
                turn: t,
                index: i,
                role,
                isLast: i === turns.length - 1,
            });
        });

        if (quotaSessionId !== nextSessionId) {
            quotaSessionId = nextSessionId;
            visibleEntryQuota = INITIAL_VISIBLE_ENTRIES;
            lastTotalEntries = rawEntries.length;
        } else if (rawEntries.length > lastTotalEntries) {
            visibleEntryQuota += (rawEntries.length - lastTotalEntries);
            lastTotalEntries = rawEntries.length;
        } else {
            lastTotalEntries = rawEntries.length;
        }

        const hiddenCount = rawEntries.length > visibleEntryQuota
            ? rawEntries.length - visibleEntryQuota
            : 0;
        const visibleRaw = hiddenCount > 0 ? rawEntries.slice(hiddenCount) : rawEntries;
        const lookupLegacyHist = createLazyLegacyHistoryLookup();
        const nextEntries = visibleRaw.map((raw) => {
            const rounds = raw.role === 'ai' ? extractAskProcessRounds(raw.turn) : null;
            const diffState = raw.role === 'ai' ? getDiffCardState(raw.turn, lookupLegacyHist) : null;
            return {
                ...raw,
                rounds,
                contentSig: turnContentSignature(raw.turn, raw.index, rounds),
                diffSig: diffState ? diffState.sig : '',
            };
        });

        const wantEmpty = rawEntries.length === 0 && !busy;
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
                    const beforeNode = emptyNode || earlierBarNode || renderedTurns[0]?.node || liveState?.node || null;
                    body.insertBefore(forkNoteNode, beforeNode);
                }
            } else if (forkNoteNode) {
                forkNoteNode.remove();
                forkNoteNode = null;
            }

            const existingByIndex = new Map();
            for (const rec of renderedTurns) {
                existingByIndex.set(rec.index, rec);
            }
            const nextIndexSet = new Set(nextEntries.map(e => e.index));
            for (const rec of renderedTurns) {
                if (!nextIndexSet.has(rec.index)) {
                    rec.node.remove();
                    existingByIndex.delete(rec.index);
                }
            }

            const liveAnchor = liveState?.node && liveState.node.isConnected && body.contains(liveState.node)
                ? liveState.node
                : null;
            const nextRendered = new Array(nextEntries.length);
            let nextSiblingCursor = liveAnchor;

            for (let k = nextEntries.length - 1; k >= 0; k -= 1) {
                const entry = nextEntries[k];
                const prevRec = existingByIndex.get(entry.index) || null;
                let rec = null;

                if (
                    prevRec
                    && prevRec.node.isConnected
                    && body.contains(prevRec.node)
                    && prevRec.role === entry.role
                    && prevRec.contentSig === entry.contentSig
                ) {
                    rec = prevRec;
                    if (rec.role === 'user') {
                        if (rec.busy !== busy) {
                            syncActionButtonsDisabled(rec.actsNode, busy);
                            rec.busy = busy;
                        }
                    } else if (rec.role === 'ai') {
                        if (rec.diffSig !== entry.diffSig) {
                            const openIndices = collectOpenDiffItemIndices(rec.diffNode);
                            const nextDiff = renderDiffCard(entry.turn, { lookupLegacyHist, openIndices });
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
                    if (rec.node.nextSibling !== nextSiblingCursor) {
                        body.insertBefore(rec.node, nextSiblingCursor);
                    }
                } else {
                    if (prevRec) {
                        prevRec.node.remove();
                        existingByIndex.delete(entry.index);
                    }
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
                        const built = answerBlock(entry.turn, entry.index, busy, entry.isLast, {
                            rounds: entry.rounds,
                            lookupLegacyHist,
                        });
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
                    body.insertBefore(rec.node, nextSiblingCursor);
                }

                nextRendered[k] = rec;
                nextSiblingCursor = rec.node;
            }
            renderedTurns = nextRendered;

            if (hiddenCount > 0) {
                if (
                    !earlierBarNode
                    || !earlierBarNode.isConnected
                    || !body.contains(earlierBarNode)
                    || renderedHiddenCount !== hiddenCount
                    || localeChanged
                ) {
                    const nextBar = renderEarlierBar(hiddenCount);
                    if (earlierBarNode && earlierBarNode.isConnected && body.contains(earlierBarNode)) {
                        earlierBarNode.replaceWith(nextBar);
                    } else {
                        if (earlierBarNode) earlierBarNode.remove();
                        const beforeNode = renderedTurns[0]?.node || liveAnchor || null;
                        body.insertBefore(nextBar, beforeNode);
                    }
                    earlierBarNode = nextBar;
                    renderedHiddenCount = hiddenCount;
                } else {
                    const beforeNode = renderedTurns[0]?.node || liveAnchor || null;
                    if (earlierBarNode.nextSibling !== beforeNode) {
                        body.insertBefore(earlierBarNode, beforeNode);
                    }
                }
            } else if (earlierBarNode) {
                earlierBarNode.remove();
                earlierBarNode = null;
                renderedHiddenCount = 0;
            }

            if (wantLive) {
                const timeline = run?.timeline || [];
                if (
                    liveState
                    && liveState.runRef === run
                    && liveState.node.isConnected
                    && body.contains(liveState.node)
                ) {
                    if (liveState.progressEl && liveState.timelineLen !== timeline.length) {
                        renderLiveProgressContent(liveState.progressEl, timeline);
                        liveState.timelineLen = timeline.length;
                    }
                    liveState.textEl.textContent = liveText;
                } else {
                    if (liveState) liveState.node.remove();
                    const progressEl = h('div', { class: 'wb-iter-rounds is-live', hidden: true });
                    renderLiveProgressContent(progressEl, timeline);
                    const textEl = h('span', { text: liveText });
                    const node = h('div', { class: 'wb-msg-ai' },
                        progressEl,
                        h('div', { class: 'wb-reads is-live' }, h('span', { class: 'wb-spinner', 'aria-hidden': 'true' }), textEl),
                        run ? button(i18n('Stop answering'), () => run.abort?.abort(), { iconName: 'stop', className: 'is-ghost is-sm' }) : null);
                    body.appendChild(node);
                    liveState = { node, textEl, progressEl, timelineLen: timeline.length, runRef: run };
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
            { iconName: 'edit', label: translate('Edit', 'wb_edit_message'), title: i18n('Edit this question in a new branch — the original chat stays as it is'), disabled: busy, onClick: () => editQuestion(i) },
        ]);
        const node = h('div', { class: 'wb-msg-turn' },
            h('div', { class: 'wb-msg-me' },
                t.text ? h('div', { text: t.text }) : null,
                attGrid),
            actsNode);
        return { node, actsNode };
    }

    function answerText(t) {
        return formatAskTurnCopyText(t);
    }

    async function undoTurnDiff(turnObj) {
        const histId = String(turnObj?.historyId || '');
        const turnId = String(turnObj?.turnId || '');
        const turnHistoryId = turnId ? `turn:${turnId}` : '';
        const key = turnId || histId;
        if (!key || undoingKey || currentBusy() || app.isWriteBusy?.()) return;
        diffCardErrors.delete(key);
        undoingKey = key;
        paintBody({ scroll: 'preserve' });

        try {
            const runExclusive = typeof app.runExclusiveWrite === 'function'
                ? app.runExclusiveWrite.bind(app)
                : async (fn) => ({ busy: false, value: await fn() });

            const run = await runExclusive(async () => {
                if (turnHistoryId && typeof app.history?.undo === 'function' && app.history.canUndo?.(turnHistoryId)) {
                    return await app.history.undo(turnHistoryId);
                }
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
                if (turnId) {
                    const revertedAt = new Date().toISOString();
                    if (typeof app.history?.applyTurnUpdate === 'function') {
                        app.history.applyTurnUpdate({
                            turnId,
                            source: 'workbench',
                            status: 'reverted',
                            updatedAt: revertedAt,
                            revertedAt,
                            changes: Array.isArray(turnObj?.changes) ? turnObj.changes : [],
                        });
                    } else {
                        turnObj.reverted = true;
                    }
                }
                return res;
            });

            if (run?.busy === true || run?.ok === false) {
                const msg = String(run?.error || i18n('Another change is in progress — please wait a moment'));
                diffCardErrors.set(key, { message: msg, conflicts: [] });
                app.toast?.(msg, { warn: true });
                return;
            }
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

    function getDiffCardState(t, lookupLegacyHist = null) {
        const changes = Array.isArray(t?.changes) ? t.changes : [];
        if (!changes.length) return null;

        const histId = String(t.historyId || '');
        const turnId = String(t.turnId || '');
        const turnHistoryId = turnId ? `turn:${turnId}` : '';
        const key = turnId || histId;
        const turnState = turnId ? app.history?.getTurnStatus?.(turnId) || null : null;
        let histEntry = null;
        if (!turnState && histId && histId !== turnHistoryId) {
            histEntry = typeof lookupLegacyHist === 'function'
                ? lookupLegacyHist(histId)
                : ((app.history?.list?.() || []).find(e => e?.id === histId) || null);
        }
        const isImported = Boolean(t.imported || sessionCtrl.getSession()?.imported);
        const isUndone = Boolean(turnState?.status === 'reverted' || histEntry?.undone || (!app.history && t.reverted === true));
        const canUndo = !isImported && !isUndone && Boolean(
            (turnHistoryId && app.history?.canUndo?.(turnHistoryId))
            || (histId && app.history?.canUndo?.(histId))
            || turnId,
        );
        const isUndoing = Boolean(key && (
            undoingKey === key
            || (turnHistoryId && app.history?.isUndoing?.(turnHistoryId))
            || (histId && app.history?.isUndoing?.(histId))
        ));
        const isUndoLocked = Boolean(isUndoing || undoingKey || currentBusy() || app.isWriteBusy?.());
        const errState = key ? diffCardErrors.get(key) : null;
        const sig = `${isUndone ? 1 : 0}:${canUndo ? 1 : 0}:${isUndoing ? 1 : 0}:${isUndoLocked ? 1 : 0}:${errState ? `${errState.message}|${JSON.stringify(errState.conflicts || [])}` : ''}`;
        return { changes, isUndone, canUndo, isUndoing, isUndoLocked, errState, sig };
    }

    function collectOpenDiffItemIndices(diffNode) {
        if (!diffNode || typeof diffNode.querySelectorAll !== 'function') return null;
        const openSet = new Set();
        const detailsNodes = diffNode.querySelectorAll('details.wb-diff-item');
        detailsNodes.forEach((node, idx) => {
            if (node.open) openSet.add(idx);
        });
        return openSet.size > 0 ? openSet : null;
    }

    function renderDiffCard(t, { lookupLegacyHist = null, openIndices = null } = {}) {
        const state = getDiffCardState(t, lookupLegacyHist);
        if (!state) return null;
        const { changes, isUndone, canUndo, isUndoing, isUndoLocked, errState } = state;

        const items = changes.map((chg, idx) => {
            const action = String(chg?.action || 'modify');
            const label = String(chg?.label || chg?.path || chg?.resourceId || '');
            const summaryNode = h('summary', { class: 'wb-diff-item-sum' },
                h('span', { class: `wb-diff-badge is-${action}`, text: action }),
                h('span', { class: 'wb-diff-path', text: label }),
                chg?.path && chg.path !== label ? h('span', { class: 'wb-diff-subpath', text: chg.path }) : null);
            return createLazyDetails({
                className: 'wb-diff-item',
                summaryNode,
                initialOpen: Boolean(openIndices?.has(idx)),
                buildContent: () => renderUnifiedDiffPre(chg?.unifiedDiff || ''),
            });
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
                    ? button(translate('Undo', 'wb_undo'), () => undoTurnDiff(t), {
                        iconName: 'undo',
                        ghost: true,
                        small: true,
                        disabled: isUndoLocked,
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
        const src = sessionCtrl.getSession();
        if (!store || !src || currentBusy()) return null;
        const ctx = getCtx();
        let copyMap = new Map();
        const rollbackCopies = async () => {
            if (copyMap.size === 0) return;
            const paths = [...copyMap.values()];
            copyMap = new Map();
            try {
                const cleanup = await deleteChatAttachments(ctx, paths);
                if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                    console.error('[workbench/ask] Partial failure rolling back forked attachments:', cleanup.failed);
                }
            } catch (cleanupErr) {
                console.error('[workbench/ask] Failed to roll back forked attachments:', cleanupErr);
            }
        };
        try {
            const res = await sessionCtrl.forkSession({
                upto,
                title: i18nFormat('${0} (branch)', src.title),
                onLockChange: () => paintOpts(),
                onRollback: rollbackCopies,
                prepareTurns: async (sourceSession, limit) => {
                    const rawTurns = sourceSession.turns.slice(0, limit).map(t => JSON.parse(JSON.stringify(t)));
                    const sourcePaths = collectAttachmentPathsFromRecords(rawTurns, { filter: isAiAttachmentPath });
                    if (sourcePaths.length > 0) {
                        copyMap = await copyChatAttachments(ctx, sourcePaths);
                    }
                    return rawTurns.map(t => {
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
                },
            });
            if (!res.ok || !res.created) return null;
            paintHead();
            paintBody({ scroll: 'bottom' });
            return res.created;
        } catch (err) {
            app.toast(String(err?.message || err), { error: true });
            return null;
        }
    }

    async function editQuestion(i) {
        const session = sessionCtrl.getSession();
        if (!session || currentBusy()) return;
        const targetTurn = session.turns[i];
        const text = targetTurn?.text || '';
        const origAttachments = normalizeImageAttachments(targetTurn?.attachments);
        const created = await forkAt(i);
        if (!created || sessionCtrl.getSession()?.id !== created.id || currentBusy()) return;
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
        let prep;
        try {
            prep = await sessionCtrl.prepareRegenerate({ onLockChange: () => paintOpts() });
        } catch (err) {
            app.toast(String(err?.message || err), { error: true });
            return;
        }
        if (!prep.ok) return;
        const { readyToSend, strippedPersisted, userTurn: q, removedSlice, targetId, scope } = prep;
        const reuseAttachments = normalizeImageAttachments(q.attachments);
        let sentResult = null;
        if (readyToSend) {
            sentResult = await send({
                overrideQuestion: q.text || '',
                reuseAttachments,
                hideSeedFromUi: Boolean(q.hiddenFromUi || q.hidden),
            });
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
                    survivingPaths = new Set(collectAttachmentPathsFromRecords(sessionCtrl.getSession()?.turns || [], { filter: isAiAttachmentPath }));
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
                    if (restored && sessionCtrl.getSession()?.id === targetId) {
                        sessionCtrl.setSession(restored);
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
            { iconName: 'copy', label: i18n('Copy'), done: i18n('Copied'), disabled: !hasAskTurnCopyText(t), onClick: () => copyText(answerText(t)) },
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

    function renderToolStepsDetails(tools, summaryNode, className = 'wb-saved-trace') {
        if (!Array.isArray(tools) || tools.length === 0) return null;
        return createLazyDetails({
            className,
            summaryNode,
            buildContent: () => h('div', { class: 'wb-saved-trace-list' }, tools.map((step, idx) => h('div', { class: 'wb-saved-trace-item' },
                h('div', { class: 'wb-saved-trace-head', text: `${idx + 1}. ${readLabel(step.name)} (${step.name})` }),
                step.argsText && step.argsText !== '{}'
                    ? h('pre', { class: 'wb-saved-trace-pre', text: step.argsText })
                    : null,
                step.resultText
                    ? h('pre', { class: 'wb-saved-trace-pre is-result', text: step.resultText })
                    : null))),
        });
    }

    function renderProcessSection(t, { isInterruptedOrError = false, rounds = null } = {}) {
        const resolvedRounds = Array.isArray(rounds) ? rounds : extractAskProcessRounds(t);
        const hasRoundText = resolvedRounds.some(r => Boolean(r.text));
        if (hasRoundText) {
            return h('div', { class: 'wb-iter-rounds' }, resolvedRounds.map((round) => {
                const toolSummary = round.tools.length > 0 ? readsSummary(round.tools) : '';
                const toolDetails = round.tools.length > 0
                    ? renderToolStepsDetails(
                        round.tools,
                        h('summary', { class: 'wb-saved-trace-sum is-pill' },
                            icon('eye', { size: 12 }),
                            h('span', { text: i18nFormat('Used ${0}', toolSummary) })),
                        'wb-saved-trace is-round',
                    )
                    : null;
                return h('div', { class: 'wb-iter-round' },
                    round.text ? h('div', { class: 'wb-iter-round-text' }, renderMarkdown(round.text)) : null,
                    toolDetails);
            }));
        }

        const allTools = resolvedRounds.flatMap(r => r.tools);
        if (allTools.length > 0) {
            if (isInterruptedOrError) {
                return renderToolStepsDetails(
                    allTools,
                    h('summary', {
                        class: 'wb-saved-trace-sum',
                        text: i18nFormat('Saved intermediate progress (${0} step(s))', allTools.length),
                    }),
                    'wb-saved-trace',
                );
            }
            const summary = readsSummary(allTools) || readsSummary(t.reads);
            return renderToolStepsDetails(
                allTools,
                h('summary', { class: 'wb-saved-trace-sum is-pill' },
                    icon('eye', { size: 12 }),
                    h('span', { text: i18nFormat('Used ${0}', summary) })),
                'wb-saved-trace is-compact',
            );
        }

        const reads = readsSummary(t.reads);
        return reads ? h('div', { class: 'wb-reads' }, icon('eye', { size: 12 }), h('span', { text: i18nFormat('Used ${0}', reads) })) : null;
    }

    function answerBlock(t, i, busy, last, { rounds = null, lookupLegacyHist = null } = {}) {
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
        const resolvedRounds = Array.isArray(rounds) ? rounds : extractAskProcessRounds(t);
        const savedStepsCount = countProcessTools(resolvedRounds);
        const processNode = renderProcessSection(t, { isInterruptedOrError: Boolean(t.error || isInterrupted), rounds: resolvedRounds });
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
        const diffNode = renderDiffCard(t, { lookupLegacyHist });
        const node = h('div', { class: 'wb-msg-ai' },
            processNode,
            t.error
                ? h('div', { class: 'wb-msg-error', text: t.error })
                : (interruptedNode || renderMarkdown(aiDisplayText(t))),
            errorContinuationHint,
            reqIds.length ? h('div', { class: 'wb-req-links' },
                reqIds.map((id) => {
                    let reqBtn = null;
                    reqBtn = h('button', {
                        type: 'button',
                        class: 'wb-req-link',
                        title: i18nFormat('Inspect request ${0}', id),
                        onClick: wrapAsyncButtonAction(() => reqBtn, () => openReq(id)),
                    }, icon('eye', { size: 11 }), h('span', { class: 'wb-req-link-id', text: id }));
                    return reqBtn;
                })) : null,
            diffNode,
            actsNode);
        return { node, diffNode, actsNode };
    }

    function paintOpts() {
        clear(opts);
        const busy = currentBusy();
        opts.hidden = true;
        setButtonExternalDisabled(sendBtn, busy);
        input.disabled = busy;
        attachmentTray.setDisabled(busy);
        for (const chip of chipsRow.children) {
            chip.disabled = busy;
        }
        const undoBlocked = Boolean(undoingKey || busy || app.isWriteBusy?.());
        for (const rec of renderedTurns) {
            if ((rec.role === 'user' || rec.role === 'ai') && rec.actsNode && rec.busy !== busy) {
                syncActionButtonsDisabled(rec.actsNode, busy);
                rec.busy = busy;
            }
            if (rec.role === 'ai' && rec.diffNode) {
                const undoBtn = rec.diffNode.querySelector('.wb-diff-undo-btn');
                if (undoBtn) setButtonExternalDisabled(undoBtn, undoBlocked);
            }
        }
        paintHead();
    }

    function syncTurnChangesToHistory(turnId, changes, summaryOverride = null) {
        if (!turnId || (!Array.isArray(changes) || changes.length === 0)) {
            return '';
        }
        const nowIso = new Date().toISOString();
        const descriptor = summaryOverride && typeof summaryOverride === 'object'
            ? { ...summaryOverride, turnId, changes }
            : {
                turnId,
                source: 'workbench',
                status: 'finalized',
                updatedAt: nowIso,
                finalizedAt: nowIso,
                changes,
            };
        if (typeof app.history?.applyTurnUpdate === 'function') {
            app.history.applyTurnUpdate(descriptor);
            return `turn:${turnId}`;
        }
        if (typeof app.history?.record === 'function') {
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
        return '';
    }

    async function send(sendOpts = {}) {
        const hasOverride = typeof sendOpts?.overrideQuestion === 'string';
        const question = (hasOverride ? sendOpts.overrideQuestion : input.value).trim();
        const hideSeedFromUi = Boolean(sendOpts?.hideSeedFromUi);
        const hasReuseAttachments = Array.isArray(sendOpts?.reuseAttachments);
        const hasTrayAttachments = !hasReuseAttachments && attachmentTray.hasItems();
        const hasAnyAttachments = (hasReuseAttachments && sendOpts.reuseAttachments.length > 0) || hasTrayAttachments;
        if ((!question && !hasAnyAttachments) || currentBusy() || !store) return { persisted: false };

        let sendHandle = null;
        let ownerId = '';
        let controller = null;
        let newlyCreatedAttachmentPaths = [];
        let turnPersisted = false;
        let aiTurnSaved = false;
        let capturedPathsToGuard = [];
        const persistedCheckpointCaptures = new Set();
        let completionNotice = null;
        const ctx = getCtx();
        try {
            const commitAttachments = hasTrayAttachments
                ? () => attachmentTray.commit(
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
                )
                : null;

            const beginResult = await sessionCtrl.beginSend({
                question,
                attachments: hasReuseAttachments ? normalizeImageAttachments(sendOpts.reuseAttachments) : [],
                hasAnyContent: Boolean(question || hasAnyAttachments),
                hideSeedFromUi,
                commitAttachments,
                onLockChange: () => paintOpts(),
            });
            if (!beginResult.ok) {
                return { persisted: false };
            }

            sendHandle = beginResult;
            ownerId = beginResult.ownerId;
            controller = beginResult.controller;
            const { run, ownerScope, selection, priorTurns, userTurnAt, attachments, saveTo } = beginResult;
            turnPersisted = true;
            if (hasTrayAttachments && selection === sessionCtrl.getSelectionVersion() && sessionCtrl.getSession()?.id === ownerId) {
                attachmentTray.clear();
            }
            if (!hasOverride && input.value.trim() === question) {
                input.value = '';
                grow();
            }

            if (sessionCtrl.getSession()?.id === ownerId) {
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
                        ...(cp.partialAnswer ? { partialAnswer: cp.partialAnswer } : {}),
                        ...(cp.partialReasoning ? { partialReasoning: cp.partialReasoning } : {}),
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
                    onAssistantText: (evt) => {
                        const text = String(evt?.text || '').trim();
                        if (!text) return;
                        run.timeline.push({ kind: 'text', text });
                        if (sessionCtrl.getSession()?.id === ownerId) updateLiveStatus();
                    },
                    onStep: (step) => {
                        run.steps.push(step);
                        run.timeline.push({ kind: 'tool', ...step });
                        if (sessionCtrl.getSession()?.id === ownerId) updateLiveStatus();
                    },
                    onUsage: (info) => {
                        run.estimatedTokens = Number(info?.estimatedTokens) || 0;
                        if (sessionCtrl.getSession()?.id === ownerId) paintHead();
                    },
                    onTurnBegin: (tid) => {
                        run.turnId = tid;
                    },
                    onCheckpoint: (cp) => persistCheckpoint(cp),
                }));

                finalTurnId = result.turnId || run.turnId;
                capturedPathsToGuard = Array.isArray(result.captureAttachmentPaths) ? result.captureAttachmentPaths : [];
                finalCompactionEvents = Array.isArray(result.compactionEvents) ? result.compactionEvents : [];

                const historyId = syncTurnChangesToHistory(result.turnId, result.changes);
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
                    ? syncTurnChangesToHistory(finalTurnId, partialChanges)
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
                    ...(err?.partialAnswer ? { partialAnswer: err.partialAnswer } : {}),
                    ...(err?.partialReasoning ? { partialReasoning: err.partialReasoning } : {}),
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
            const inViewNow = Boolean(isVisible() && ownerId && sessionCtrl.getSession()?.id === ownerId);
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
            sendHandle?.finish();
            await refreshRecent();
            paintHead();
            const viewingOwner = sendHandle ? sendHandle.isViewingOwner() : Boolean(ownerId && sessionCtrl.getSession()?.id === ownerId);
            if (viewingOwner) {
                paintBody({ scroll: 'follow' });
            } else {
                paintOpts();
            }
            if (completionNotice && ownerId && (aiTurnSaved || completionNotice.error)) {
                const targetSessionId = ownerId;
                const inView = Boolean(isVisible() && sessionCtrl.getSession()?.id === targetSessionId);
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
        const turns = sessionCtrl.getSession()?.turns || [];
        const lookupLegacyHist = createLazyLegacyHistoryLookup();
        const hasDiffChange = renderedTurns.some((rec) => {
            if (rec.role !== 'ai') return false;
            const nextDiffSig = getDiffCardState(turns[rec.index], lookupLegacyHist)?.sig || '';
            return nextDiffSig !== rec.diffSig;
        });
        if (hasDiffChange) paintBody({ scroll: 'preserve' });
    }) || (() => {});
    const unsubWriteBusy = app.subscribeWriteBusy?.(() => {
        if (!isVisible()) return;
        paintBody({ scroll: 'preserve' });
    }) || (() => {});

    const liveCtxForVfs = getCtx();
    const vfsEventName = liveCtxForVfs?.eventTypes?.VFS_MUTATED;
    const onVfsMutated = (payload) => {
        if (!isVisible()) return;
        const mutations = Array.isArray(payload?.mutations) ? payload.mutations : [];
        const touchedSessions = mutations.some((m) => {
            const domain = String(m?.domain || '').trim().toLowerCase();
            const tgt = String(m?.target || '').trim();
            if (domain === 'global_state') {
                return tgt === 'workbench_sessions' || tgt.startsWith('workbench_session_');
            }
            if (domain === 'settings') {
                return tgt === 'global-state:workbench_sessions' || tgt.startsWith('global-state:workbench_session_');
            }
            return false;
        });
        if (touchedSessions) {
            void refreshRecent();
        }
    };
    if (liveCtxForVfs?.eventSource && vfsEventName) {
        liveCtxForVfs.eventSource.on(vfsEventName, onVfsMutated);
    }

    async function syncScopeChange({ fetchRecent = true } = {}) {
        const res = sessionCtrl.syncScopeChange();
        if (!res.changed) return;
        if (!fetchRecent) return;
        if (res.sessionCleared) {
            paintBody({ scroll: 'bottom' });
        }
        paintHead();
        await refreshRecent();
        if (sessionCtrl.getActiveScopeKey() === res.nextKey) paintHead();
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
                        const historyId = syncTurnChangesToHistory(turnCopy.turnId, summary.changes, summary);
                        if (historyId && !turnCopy.historyId) {
                            turnCopy.historyId = historyId;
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
            if (updated && sessionCtrl.getSession()?.id === targetId) {
                sessionCtrl.setSession(updated);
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
        add(sessionCtrl.getSessionScope(requestedId)?.scopeOpts);
        for (const sOpts of allActiveContextScopes()) add(sOpts);
        for (const sOpts of candidates) {
            try {
                const found = await store.get(requestedId, sOpts);
                if (found) {
                    sessionCtrl.setSessionScope(found.id, { kind: found.kind || 'ask', scopeOpts: sOpts });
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
            const prevKey = sessionCtrl.getActiveScopeKey();
            const nextKey = activeContextKey();
            sessionCtrl.setActiveScopeKey(nextKey);
            const hasExplicitSessionId = typeof o.sessionId === 'string' && o.sessionId.trim().length > 0;
            const keepPinnedForeign = sessionCtrl.isPinnedInContext(nextKey);
            const currentSession = sessionCtrl.getSession();
            if (
                !hasExplicitSessionId
                && !keepPinnedForeign
                && currentSession
                && !isScopeInCurrentContext(scopeOf(currentSession))
            ) {
                sessionCtrl.resetSelection();
            }
            if (!hasExplicitSessionId && prevKey && prevKey !== nextKey) {
                sessionCtrl.setRecentSessions(
                    sessionCtrl.getRecentSessions().filter(s => isScopeInCurrentContext(scopeOf(s))),
                );
            }
            if (o.newSession) {
                sessionCtrl.resetSelection({ pendingId: hasExplicitSessionId ? o.sessionId.trim() : '' });
            } else if (hasExplicitSessionId) {
                const requestedId = o.sessionId.trim();
                const loaded = await loadSessionAcrossContext(requestedId);
                if (loaded) {
                    const liveKeyAfterLoad = activeContextKey();
                    sessionCtrl.setActiveScopeKey(liveKeyAfterLoad);
                    const inContext = isScopeInCurrentContext(scopeOf(loaded));
                    sessionCtrl.resetSelection({
                        nextSession: loaded,
                        pinnedForeignId: inContext ? '' : loaded.id,
                        pinnedContextKey: inContext ? '' : liveKeyAfterLoad,
                    });
                    void reconcileInterruptedTurns(loaded, scopeOf(loaded));
                } else {
                    sessionCtrl.resetSelection({ pendingId: requestedId });
                }
            }
            const shownSession = sessionCtrl.getSession();
            if (shownSession?.id && isVisible()) {
                app.dismissBackgroundNotification?.(`ask:${shownSession.id}`);
            }
            if (shownSession?.turns?.some(t => t?.role === 'ai' && Array.isArray(t?.changes) && t.changes.length > 0 && t?.turnId)) {
                void app.history?.refresh?.({ turns: true, state: false });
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
            const current = sessionCtrl.getSession();
            const run = current?.id ? activeRunForSession(current.id) : null;
            if (run) { run.abort?.abort(); return true; }
            return false;
        },
        destroy() {
            lastHeadSig = '';
            resetRenderedBody();
            historySelectControl?.destroy?.();
            historySelectControl = null;
            unsubHistory();
            unsubWriteBusy();
            if (liveCtxForVfs?.eventSource && vfsEventName) {
                liveCtxForVfs.eventSource.removeListener?.(vfsEventName, onVfsMutated)
                    ?? liveCtxForVfs.eventSource.off?.(vfsEventName, onVfsMutated);
            }
            bodyScroll.destroy();
            attachmentTray.destroy();
            sessionCtrl.abortAllRuns();
        },
    };
}
