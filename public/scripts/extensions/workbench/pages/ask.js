// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ask: Luker 原生工作台诊断与辅助配置助手「问问」。
// 支持「可提议修改 / 仅只读」切换：开启可提议修改时，模型通过 wb_propose_changes
// 生成结构化待确认修改卡片，用户勾选点击确认后才真正写入并自动留存快照备份与一键撤回。
// In-flight runs are isolated by runId / sessionId so switching sessions
// mid-flight never bleeds progress or stop controls across sessions.

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear, formatTokens, relativeTime, copyText } from '../../../lens-shared/util.js';
import { confirmDialog } from '../../../lens-shared/ui.js';
import { icon } from '../icons.js';
import {
    button,
    iconButton,
    checkRow,
    helpButton,
    msgActions,
    pillTag,
    segmented,
    simpleNavBar,
} from '../ui/components.js';
import { createChatScrollController } from '../ui/chat-scroll.js';
import { renderMarkdown } from '../ui/markdown.js';
import { runAsk, readsSummary, buildAskHistory } from '../model/ask.js';
import { describeAskAction, executeAskActions } from '../model/ask-actions.js';
import { finishOverview } from '../../../lib/request-attribution.js';
import { titleFrom, toSessionSummary } from '../model/sessions.js';
import { withActivityLease } from '../model/activity.js';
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

const CHIP_KEYS = [
    'Why was this reply written this way',
    'Why did that error happen',
    'Why did world book or variables not work',
    'Which extension uses the most tokens',
    'Write a bug report for me with the debug info',
];

const SIMPLE_EDIT_CHIP_KEYS = [
    'Help me set up long story memory and filter status bars',
    'Turn on free web search for me',
    'Why was this reply written this way',
    'Why did world book or variables not work',
    'Why did that error happen',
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
    if (!scope || scope.scope !== 'chat') return 'global';
    const t = scope.target;
    if (!t) return 'chat:active';
    return t.is_group
        ? `chat:group:${String(t.id || '')}`
        : `chat:${String(t.avatar_url || '')}:${String(t.file_name || '')}`;
}

export function createAskPage(app) {
    const store = app.sessions;
    const navSlot = h('div', { class: 'wb-ask-nav-slot', hidden: true });
    const side = h('aside', { class: 'wb-src' });
    const chatHead = h('div', { class: 'wb-chat-head' });
    const body = h('div', { class: 'wb-chat-body' });
    const bodyScroll = createChatScrollController(body);
    const input = h('textarea', {
        class: 'wb-input',
        rows: 1,
        placeholder: i18n('Ask anything, for example: why did she suddenly forget yesterday?'),
        'aria-label': i18n('Q&A'),
    });
    const sendBtn = button(i18n('Send'), () => send(), { iconName: 'send', className: 'is-primary wb-send' });
    const chipsRow = h('div', { class: 'wb-chips' });
    const opts = h('div', { class: 'wb-composer-opts' });
    const composer = h('div', { class: 'wb-composer' });
    const attachmentTray = createImageAttachmentTray({
        composerEl: composer,
        textareaEl: input,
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
    const el = h('div', { class: 'wb-page wb-ask-page' }, navSlot, splitWrap);

    const isSimpleMode = () => (typeof app.uiMode === 'function' ? app.uiMode() === 'simple' : false);
    const isAllowEdits = () => app.settings?.()?.ask?.allowEdits !== false;

    function syncInputPlaceholder() {
        input.placeholder = isAllowEdits()
            ? i18n('Ask anything or tell me what to configure, e.g. filter status bars or enable memory…')
            : i18n('Ask anything, for example: why did she suddenly forget yesterday?');
    }

    function paintTopNav() {
        clear(navSlot);
        const nav = simpleNavBar(app, 'ask');
        navSlot.hidden = !nav;
        if (nav) put(navSlot, nav);
    }

    function activeChipLabels() {
        if (isAllowEdits() && isSimpleMode()) {
            return SIMPLE_EDIT_CHIP_KEYS.map(i18n);
        }
        return chips();
    }

    function paintChips() {
        clear(chipsRow);
        put(chipsRow, activeChipLabels().map(c => h('button', {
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
    let recentSessions = [];
    const sessionScopes = new Map();
    const proposalSelections = new Map();
    let applyingTurnKey = '';
    let selectionVersion = 0;
    let pendingNewSelection = -1;
    let refreshVersion = 0;
    const activeRuns = new Map();
    const pendingSessions = new Set();
    let sideOpen = false;
    let deleting = false;
    let counts = null;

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
        const ctx = globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
        const resolved = validChatTarget(snap?.chat?.target) || validChatTarget(ctx?.resolveChatStateTarget?.());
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

    let activeScopeKey = scopeKey(currentScope());

    function scopeOf(s) {
        return (s?.id && sessionScopes.get(s.id)) || currentScope();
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
            applyingTurnKey
            || (session?.id && (activeRunForSession(session.id) || pendingSessions.has(session.id)))
            || (!session && pendingNewSelection === selectionVersion),
        );
    }

    function grow() {
        input.style.height = 'auto';
        input.style.height = `${Math.min(120, input.scrollHeight)}px`; // cap-ok: matches .wb-input max-height: 120px viewport layout constraint in css/chat.css
    }
    input.addEventListener('input', grow);
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !globalThis.matchMedia?.('(hover: none)').matches) {
            event.preventDefault();
            send();
        }
    });

    // ----- Left: sources ---------------------------------------------------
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
        const allowed = app.settings().ask?.sources || {};
        const item = (name, n, key, state = 'ok') => h('div', { class: 'wb-src-item' },
            h('span', { class: `wb-src-st is-${allowed[key] === false ? 'off' : state}`, 'aria-hidden': 'true' }),
            h('span', { class: 'wb-src-name', text: name }),
            h('span', { class: 'wb-src-n', text: allowed[key] === false ? i18n('Not read') : n }));
        const c = counts;

        const providerItems = [];
        for (const p of app.askProviders?.() || []) {
            const pSnap = snap?.providers?.[p.id];
            const info = typeof p.getSideInfo === 'function' ? p.getSideInfo(pSnap, snap) : null;
            if (info) {
                providerItems.push(item(info.label || p.label || p.id, info.countText || '—', 'plugins', info.status || 'ok'));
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
                    h('div', { class: 'wb-src-title', text: i18n('What Ask can see') }),
                    helpButton(i18n('What Ask can see'), () => [
                        i18n('Everything is read locally, and only what the answer needs goes to the AI.'),
                        i18n('API keys and endpoint addresses are stripped automatically when redaction is enabled.'),
                    ])),
                sideOpen ? iconButton('x', i18n('Off'), () => { sideOpen = false; paintSide(); }, { className: 'wb-src-close' }) : null),
            h('div', { class: 'wb-src-list' },
                h('div', { class: 'wb-src-group', text: i18n('Run records') }),
                item(i18n('Request inspector'), c ? (c.requestsError ? i18n('Unreadable') : i18nFormat('${0} requests', c.requests ?? 0)) : '…', 'inspector', c?.requestsError ? 'warn' : 'ok'),
                item(i18n('Frontend logs'), c?.logs == null ? '…' : i18nFormat('${0} lines', c.logs.toLocaleString()), 'frontLogs', c?.debug === false ? 'warn' : 'ok'),
                item(i18n('Server logs'), i18n('Read when needed'), 'serverLogs'),
                c?.debug === false && allowed.frontLogs !== false ? h('div', { class: 'wb-src-warn' },
                    h('div', { text: i18n('"Frontend debug logging" is off, so API request logs are not being kept.') }),
                    button(i18n('Turn it on'), () => {
                        try { app.source.enableDebugLogging(); app.toast(i18n('Frontend debug logging is on')); loadCounts(); } catch (err) { app.toast(String(err?.message || err), { error: true }); }
                    }, { className: 'is-sm' })) : null,
                h('div', { class: 'wb-src-group', text: i18n('Current content') }),
                item(i18n('This chat'), snap?.chat?.label ? i18nFormat('${0} floors', snap.chat.floors) : i18n('Not open'), 'content'),
                item(i18n('Character card'), snap?.card?.name || i18n('None selected'), 'content'),
                item(i18n('World book'), snap?.card?.books?.length ? i18nFormat('${0} book(s)', snap.card.books.length) : '—', 'content'),
                item(i18n('Preset'), snap?.preset?.name || '—', 'content'),
                item(i18n('Variables'), varKeysCount > 0 ? i18nFormat('${0} keys', varKeysCount) : '—', 'content'),
                item(
                    i18n('Regex scripts'),
                    regexExtensionDisabled ? i18n('Off') : (regexEnabledCount == null ? '—' : i18nFormat('${0} enabled scripts', regexEnabledCount)),
                    'content',
                    regexExtensionDisabled ? 'off' : 'ok',
                ),
                item(i18n('Connection profile'), snap?.connection || '—', 'content'),
                h('div', { class: 'wb-src-group', text: i18n('Installed extensions') }),
                providerItems,
                item(i18n('Suggestions'), i18nFormat('${0} suggestion items', app.suggestions().length), 'plugins')),
            !isSimpleMode()
                ? h('div', { class: 'wb-src-foot' }, button(i18n('Adjust in Settings'), () => app.go('settings'), { className: 'is-ghost is-sm' }))
                : null);
    }

    async function refreshRecent() {
        const scope = currentScope();
        const key = scopeKey(scope);
        const ver = ++refreshVersion;
        if (!store) {
            recentSessions = [];
            return;
        }
        try {
            const list = await store.list('ask', scope);
            if (ver !== refreshVersion || key !== activeScopeKey) return;
            for (const s of list) sessionScopes.set(s.id, scope);
            recentSessions = list;
        } catch (err) {
            if (ver === refreshVersion) app.toast(String(err?.message || err), { error: true });
        }
    }

    // ----- Right: conversation ---------------------------------------------
    function paintHead() {
        clear(chatHead);
        const recent = recentSessions.slice(0, 8);
        const allowEdits = isAllowEdits();
        const modeSeg = segmented(
            [
                { value: 'edit', label: i18n('Can propose fixes') },
                { value: 'readonly', label: i18n('Read-only') },
            ],
            allowEdits ? 'edit' : 'readonly',
            (val) => {
                const nextAllow = val === 'edit';
                const next = JSON.parse(JSON.stringify(app.settings?.() || {}));
                next.ask = next.ask || {};
                next.ask.allowEdits = nextAllow;
                app.saveSettings?.(next);
                syncInputPlaceholder();
                paintChips();
                paintHead();
            },
            { ariaLabel: i18n('Q&A mode'), className: 'is-sm wb-ask-mode-seg' },
        );

        put(chatHead,
            iconButton('list', i18n('What it can see'), () => { sideOpen = true; paintSide(); }, { className: 'wb-src-toggle' }),
            h('span', { class: 'wb-chat-title', text: i18n('Q&A') }),
            modeSeg,
            helpButton(i18n('Q&A mode'), () => [
                { label: i18n('Can propose fixes:'), text: i18n('The AI never modifies settings silently in the background. It generates a checklist card for you to review — nothing is written until you click Apply, and your old setup is backed up automatically.') },
                { label: i18n('Read-only:'), text: i18n('Strictly inspects logs, requests, and settings to explain issues without proposing any one-click setting changes.') },
            ]),
            h('span', { class: 'wb-spacer' }),
            recent.length ? historyMenu(recent) : null,
            session?.id && store ? iconButton('trash', i18n('Delete conversation'), () => { void deleteCurrentSession(); }, {
                className: 'wb-chat-del',
                size: 15,
                disabled: deleting,
            }) : null,
            button(i18n('New conversation'), () => {
                selectionVersion++;
                session = null;
                paintHead();
                paintBody({ scroll: 'bottom' });
                input.focus({ preventScroll: true });
            }, { iconName: 'plus', className: 'is-ghost wb-chat-new', title: i18n('New conversation') }));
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
            for (const selKey of [...proposalSelections.keys()]) {
                if (selKey.startsWith(`${id}:`)) {
                    proposalSelections.delete(selKey);
                }
            }
            recentSessions = recentSessions.filter(s => s.id !== id);
            if (session?.id === id) {
                selectionVersion++;
                session = null;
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
        const sel = h('select', { class: 'lw-select wb-chat-hist', 'aria-label': i18n('Earlier chats') },
            h('option', { value: '', text: i18n('Earlier chats') }),
            recent.map(s => h('option', { value: s.id, text: `${s.title} · ${relativeTime(s.updatedAt)}` })));
        sel.value = session?.id || '';
        sel.addEventListener('change', async () => {
            const pickedId = sel.value;
            const version = ++selectionVersion;
            if (!pickedId) {
                session = null;
                paintHead();
                paintBody({ scroll: 'bottom' });
                return;
            }
            const cached = recentSessions.find(s => s.id === pickedId) || null;
            if (cached && Array.isArray(cached.turns)) {
                session = cached;
                paintBody({ scroll: 'bottom' });
            }
            if (!store) return;
            try {
                const loaded = await store.get(pickedId, sessionScopes.get(pickedId) || currentScope());
                if (version !== selectionVersion) return;
                session = loaded || (Array.isArray(cached?.turns) ? cached : null);
                paintHead();
                paintBody({ scroll: 'bottom' });
            } catch (err) {
                if (version === selectionVersion) app.toast(String(err?.message || err), { error: true });
            }
        });
        return sel;
    }

    function paintBody({ scroll = 'follow' } = {}) {
        const busy = currentBusy();
        const run = session?.id ? activeRunForSession(session.id) : null;
        const turns = session?.turns || [];
        bodyScroll.paint(() => {
            clear(body);
            if (!turns.length && !busy) {
                put(body, h('div', { class: 'wb-empty' },
                    icon('ask', { size: 28 }),
                    h('b', { text: i18n('Ask whatever you want to know') }),
                    h('div', { text: isAllowEdits()
                        ? i18n('Ask why a reply behaved strangely, or tell Ask what you want to set up — it inspects your setup and prepares safe one-click fixes.')
                        : i18n('For example: "why did this reply take so long", "why did she forget yesterday\'s promise", "which extension uses the most tokens". Ask looks through requests, logs, character cards and the memory graph by itself.') })));
            }
            if (session?.forkedFrom) put(body, h('div', { class: 'wb-fork-note', text: i18nFormat('Branched from "${0}"', session.forkedFrom) }));
            turns.forEach((t, i) => put(body, t.role === 'user' ? userBlock(t, i, busy) : answerBlock(t, i, busy)));
            if (busy) {
                const liveSteps = run?.steps || [];
                put(body, h('div', { class: 'wb-msg-ai' },
                    h('div', { class: 'wb-reads is-live' }, h('span', { class: 'wb-spinner', 'aria-hidden': 'true' }),
                        h('span', { text: liveSteps.length ? i18nFormat('Reading ${0}…', readsSummary(liveSteps)) : i18n('Thinking it over…') })),
                    run ? button(i18n('Stop answering'), () => run.abort?.abort(), { iconName: 'stop', className: 'is-ghost is-sm' }) : null));
            }
        }, { scroll });
        paintOpts();
    }

    // ----- message actions ------------------------------------------------
    const isLast = (i) => i === (session?.turns?.length || 0) - 1;

    function userBlock(t, i, busy) {
        const attGrid = renderMessageAttachments(t.attachments);
        return h('div', { class: 'wb-msg-turn' },
            h('div', { class: 'wb-msg-me' },
                t.text ? h('div', { text: t.text }) : null,
                attGrid),
            msgActions([
                { iconName: 'copy', label: i18n('Copy'), done: i18n('Copied'), disabled: !t.text, onClick: () => copyText(t.text) },
                { iconName: 'edit', label: i18n('Edit and ask'), title: i18n('Edit this question in a new branch — the original chat stays as it is'), disabled: busy, onClick: () => editQuestion(i) },
            ]));
    }

    function targetDisplayName(id) {
        if (!id) return '';
        const list = app.iterateTargets?.() || [];
        const hit = list.find(t => t?.id === id);
        if (hit?.label) return typeof hit.label === 'function' ? hit.label() : String(hit.label);
        return wsName(id) || String(id);
    }

    function answerText(t) {
        return t.error || [t.answer, t.fixPrompt ? `\n${i18nFormat('Suggested fix in "${0}": ${1}', targetDisplayName(t.suggest), t.fixPrompt)}` : ''].join('').trim();
    }

    const getCtx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

    /** 持久化更新指定会话中第 turnIndex 条记录（绑定触发瞬间的会话 ID、作用域与时间戳，防止异步等待期间切会话或重新回答串改）。 */
    async function persistTurnPatch(targetSessionId, targetScope, fallbackSession, turnIndex, expectedAt, transformTurn) {
        const matchesTurn = (item) => Boolean(item) && (expectedAt == null || item.at === expectedAt);
        if (store && targetSessionId) {
            const existing = await store.get(targetSessionId, targetScope);
            const baseTurns = existing?.turns || fallbackSession?.turns;
            if (!Array.isArray(baseTurns) || !matchesTurn(baseTurns[turnIndex])) return null;
            const nextTurns = baseTurns.map((item, idx) => (idx === turnIndex ? transformTurn(item) : item));
            const updated = await store.update(targetSessionId, { turns: nextTurns }, targetScope);
            if (updated) {
                if (session?.id === targetSessionId) {
                    session = updated;
                }
                const summary = toSessionSummary(updated);
                const rIdx = recentSessions.findIndex(r => r.id === targetSessionId);
                if (rIdx >= 0) recentSessions[rIdx] = summary;
                return updated;
            }
            return null;
        }
        if (!targetSessionId && session === fallbackSession && Array.isArray(session?.turns) && matchesTurn(session.turns[turnIndex])) {
            const nextTurns = session.turns.map((item, idx) => (idx === turnIndex ? transformTurn(item) : item));
            session = { ...session, turns: nextTurns };
            return session;
        }
        return null;
    }

    function renderProposalBlock(t, turnIndex, busy) {
        if (!Array.isArray(t.proposedActions) || t.proposedActions.length === 0) return null;
        const turnKey = `${session?.id || 'local'}:${turnIndex}:${t.at || turnIndex}`;
        const isApplying = applyingTurnKey === turnKey;
        const histRecord = t.appliedHistoryId
            ? (app.history?.list?.() || []).find(e => e.id === t.appliedHistoryId)
            : null;
        const undoneInHistory = Boolean(histRecord?.undone);

        if (t.appliedAt && !undoneInHistory) {
            const appliedCount = Array.isArray(t.appliedLines) && t.appliedLines.length > 0
                ? t.appliedLines.length
                : t.proposedActions.length;
            const canUndo = Boolean(t.appliedHistoryId && app.history?.canUndo?.(t.appliedHistoryId));

            const actionBtn = canUndo
                ? button(
                    i18n('Undo fixes'),
                    async () => {
                        if (applyingTurnKey) return;
                        const capturedSession = session;
                        const capturedSessionId = capturedSession?.id || '';
                        const capturedScope = scopeOf(capturedSession);
                        const capturedTurnAt = t.at ?? null;
                        applyingTurnKey = turnKey;
                        paintBody({ scroll: 'preserve' });
                        try {
                            const runExclusive = typeof app.runExclusiveWrite === 'function'
                                ? app.runExclusiveWrite
                                : async (fn) => ({ busy: false, value: await fn() });
                            const run = await runExclusive(() => app.history.undo(t.appliedHistoryId));
                            if (run.busy) {
                                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                                return;
                            }
                            const undoRes = run.value;
                            if (undoRes === null) return;
                            await persistTurnPatch(capturedSessionId, capturedScope, capturedSession, turnIndex, capturedTurnAt, (prev) => {
                                const copy = { ...prev };
                                delete copy.appliedAt;
                                delete copy.appliedHistoryId;
                                delete copy.appliedLines;
                                return copy;
                            });
                            app.toast?.(undoRes?.skipped > 0
                                ? i18nFormat('Undone · ${0} item(s) changed again later were kept', undoRes.skipped)
                                : i18n('Undone'));
                            app.reload?.();
                        } catch (err) {
                            app.toast?.(i18nFormat('Could not undo: ${0}', err?.message || err), { error: true });
                        } finally {
                            applyingTurnKey = '';
                            if (el.isConnected) paintBody({ scroll: 'preserve' });
                        }
                    },
                    { iconName: 'undo', small: true, ghost: true, disabled: busy || isApplying, className: 'wb-ask-undo-btn' },
                )
                : button(
                    i18n('Restore in Backups'),
                    () => app.go?.('hist'),
                    { iconName: 'history', small: true, ghost: true, className: 'wb-ask-restore-btn' },
                );

            return h('div', { class: 'wb-ask-prop-applied', dataset: { askProposal: 'applied' } },
                h('div', { class: 'wb-ask-prop-applied-info' },
                    h('span', { class: 'wb-ask-prop-ok-icon', 'aria-hidden': 'true' }, icon('check', { size: 14 })),
                    h('span', { text: i18nFormat('Applied ${0} fix(es) · Undo anytime', appliedCount) })),
                actionBtn);
        }

        let selectedIds = proposalSelections.get(turnKey);
        if (!selectedIds) {
            selectedIds = new Set(t.proposedActions.map((act, idx) => act.id || `act_${idx + 1}`));
            proposalSelections.set(turnKey, selectedIds);
        }

        const liveCtx = getCtx();
        const applyBtn = button(
            i18n('Apply selected fixes'),
            async () => {
                if (applyingTurnKey || busy) return;
                const selected = t.proposedActions.filter((act, idx) => selectedIds.has(act.id || `act_${idx + 1}`));
                if (!selected.length) return;
                const capturedSession = session;
                const capturedSessionId = capturedSession?.id || '';
                const capturedScope = scopeOf(capturedSession);
                const capturedTurnAt = t.at ?? null;
                applyingTurnKey = turnKey;
                paintBody({ scroll: 'preserve' });
                try {
                    const runExclusive = typeof app.runExclusiveWrite === 'function'
                        ? app.runExclusiveWrite
                        : async (fn) => ({ busy: false, value: await fn() });
                    const run = await runExclusive(async () => {
                        app.backups?.ensureAutoBackup?.({ reason: i18n('Before applying Q&A fixes') });
                        return executeAskActions(selected, getCtx(), { registry: app.registry || null });
                    });
                    if (run.busy) {
                        app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                        return;
                    }
                    const res = run.value;
                    const hasChanges = Array.isArray(res.undoData?.records) && res.undoData.records.length > 0;
                    const histId = app.history?.record
                        ? app.history.record({
                            ws: res.primaryWs,
                            title: res.appliedLines[0] || i18n('Applied Q&A fixes'),
                            lines: res.appliedLines,
                            from: i18n('Q&A'),
                            ...(hasChanges ? { undoKind: res.undoKind, undoData: res.undoData } : {}),
                        })
                        : '';
                    await persistTurnPatch(capturedSessionId, capturedScope, capturedSession, turnIndex, capturedTurnAt, prev => ({
                        ...prev,
                        appliedAt: Date.now(),
                        appliedLines: res.appliedLines,
                        appliedHistoryId: histId,
                    }));
                    app.toast?.(hasChanges
                        ? i18n('Fixes applied — undo anytime')
                        : i18n('No settings needed to change (already up to date)'));
                    app.reload?.();
                } catch (err) {
                    app.toast?.(String(err?.message || err), { error: true });
                } finally {
                    applyingTurnKey = '';
                    if (el.isConnected) paintBody({ scroll: 'preserve' });
                }
            },
            {
                iconName: 'check',
                primary: true,
                small: true,
                disabled: selectedIds.size === 0 || busy || isApplying,
                className: 'wb-ask-apply-btn',
            },
        );

        const syncApplyDisabled = () => {
            applyBtn.disabled = selectedIds.size === 0 || busy || isApplying;
        };

        const rows = t.proposedActions.map((act, idx) => {
            const key = act.id || `act_${idx + 1}`;
            const desc = describeAskAction(act, liveCtx);
            const checkbox = h('input', {
                type: 'checkbox',
                class: 'wb-ask-prop-check',
                checked: selectedIds.has(key),
                disabled: busy || isApplying,
                onChange: (e) => {
                    if (e.target.checked) selectedIds.add(key);
                    else selectedIds.delete(key);
                    syncApplyDisabled();
                },
            });
            return h('label', { class: 'wb-ask-prop-row', dataset: { actionKind: act.kind } },
                checkbox,
                h('div', { class: 'wb-ask-prop-main' },
                    h('div', { class: 'wb-ask-prop-line' },
                        h('span', { class: 'wb-ask-prop-act-title', text: desc.title }),
                        desc.detail ? pillTag(desc.detail, 'ok') : null),
                    act.reason ? h('div', { class: 'wb-ask-prop-reason', text: act.reason }) : null));
        });

        return h('div', { class: 'wb-ask-prop-card', dataset: { askProposal: 'pending' } },
            h('div', { class: 'wb-ask-prop-head' },
                icon('spark', { size: 14 }),
                h('span', { class: 'wb-ask-prop-title', text: i18n('Proposed fixes (nothing changes until you confirm)') }),
                undoneInHistory ? pillTag(i18n('Undone'), '') : null),
            h('div', { class: 'wb-ask-prop-list' }, rows),
            h('div', { class: 'wb-ask-prop-foot' }, applyBtn));
    }

    /** New session holding turns [0, upto). */
    async function forkAt(upto) {
        if (!store || !session) return null;
        const src = session;
        const scope = scopeOf(src);
        const rawTurns = src.turns.slice(0, upto).map(t => JSON.parse(JSON.stringify(t)));
        const ctx = getCtx();
        const sourcePaths = collectAttachmentPathsFromRecords(rawTurns, { filter: isAiAttachmentPath });
        let copyMap = new Map();
        try {
            if (sourcePaths.length > 0) {
                copyMap = await copyChatAttachments(ctx, sourcePaths);
            }
            const turns = rawTurns.map(t => {
                if (t.role !== 'user' || !Array.isArray(t.attachments) || !t.attachments.length) return t;
                return { ...t, attachments: rewriteAttachmentsWithCopyMap(t.attachments, copyMap) };
            });
            const created = await store.create({ kind: 'ask', title: i18nFormat('${0} (branch)', src.title), forkedFrom: src.title, turns }, scope);
            sessionScopes.set(created.id, scope);
            selectionVersion++;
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
        const turns = session.turns;
        const q = turns[turns.length - 2];
        const removedPair = turns.slice(-2);
        if (currentBusy() || !q || q.role !== 'user') return;
        const scope = scopeOf(session);
        const reuseAttachments = normalizeImageAttachments(q.attachments);
        pendingSessions.add(targetId);
        paintOpts();
        let readyToSend = false;
        let strippedPersisted = false;
        try {
            const updated = await store.update(targetId, { turns: turns.slice(0, -2) }, scope);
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
            sentResult = await send({ reuseAttachments });
        }
        if (strippedPersisted && !sentResult?.persisted) {
            try {
                const current = await store.get(targetId, scope);
                if (current) {
                    const restored = await store.update(targetId, { turns: [...(current.turns || []), ...removedPair] }, scope);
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

    function answerBlock(t, i, busy) {
        const reads = readsSummary(t.reads || []);
        const acts = msgActions([
            { iconName: 'copy', label: i18n('Copy'), done: i18n('Copied'), disabled: !answerText(t), onClick: () => copyText(answerText(t)) },
            isLast(i) ? { iconName: 'refresh', label: i18n('Answer again'), disabled: busy, onClick: () => regenerate() } : null,
            { iconName: 'fork', label: i18n('Branch from here'), title: i18n('Copy up to this message into a new chat and continue there'), disabled: busy, onClick: async () => {
                const forked = await forkAt(i + 1);
                if (forked) {
                    app.toast(i18n('Branched into a new chat — the original is still in Earlier chats'));
                    input.focus({ preventScroll: true });
                }
            } },
        ]);
        const askSources = app.settings().ask?.sources || {};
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
        const snap = app.snapshot?.();
        const hasOpenChat = Boolean(snap?.chat?.chatId || snap?.chat?.label);
        const registeredTargets = app.iterateTargets?.() || [];
        const suggestLabel = targetDisplayName(t.suggest);
        const suggestTarget = registeredTargets.find(target => target?.id === t.suggest) || null;
        const canJumpSuggest = Boolean(
            t.suggest
            && suggestLabel
            && (!suggestTarget?.requiresChat || hasOpenChat)
            && (!registeredTargets.length || suggestTarget),
        );
        const proposalNode = renderProposalBlock(t, i, busy);
        return h('div', { class: 'wb-msg-ai' },
            reads ? h('div', { class: 'wb-reads' }, icon('eye', { size: 12 }), h('span', { text: i18nFormat('Read ${0}', reads) })) : null,
            t.error ? h('div', { class: 'wb-msg-error', text: t.error }) : renderMarkdown(t.answer),
            proposalNode,
            reqIds.length ? h('div', { class: 'wb-req-links' },
                reqIds.map(id => h('button', {
                    type: 'button',
                    class: 'wb-req-link',
                    title: i18nFormat('Inspect request ${0}', id),
                    onClick: () => void openReq(id),
                }, icon('eye', { size: 11 }), h('span', { text: id.length > 18 ? `${id.slice(0, 16)}…` : id })))) : null,
            canJumpSuggest ? h('div', { class: 'wb-ans-acts' },
                button(i18nFormat('Go edit ${0}', suggestLabel), () => app.go('ai', { ws: t.suggest, draft: t.fixPrompt || '', from: t.answer }), { iconName: 'spark' })) : null,
            t.sent && !isSimpleMode() ? h('details', { class: 'wb-sent' },
                h('summary', null, icon('up', { size: 12 }), h('span', { text: i18nFormat('Sent to the AI (about ${0} tokens)', formatTokens(Math.round(t.sent / 1.6))) })),
                h('ul', null,
                    h('li', { text: askSources.inspector !== false ? i18n('The question and an overview (chat, preset, prompt usage, status of the last 8 requests)') : i18n('The question and an overview (chat, preset, prompt usage)') }),
                    (t.reads || []).map(r => h('li', { text: i18nFormat('${0}${1} (${2} characters)', readsSummary([r]), r.args && Object.keys(r.args).length ? i18nFormat(': ${0}', JSON.stringify(r.args)) : '', r.chars.toLocaleString()) })),
                    app.settings().ask?.redact !== false ? h('li', { text: i18n('API keys and endpoint addresses were removed') }) : null)) : null,
            acts);
    }

    function paintOpts() {
        clear(opts);
        const s = app.settings();
        const busy = currentBusy();
        opts.hidden = isSimpleMode();
        if (!isSimpleMode()) {
            put(opts, checkRow({
                checked: s.ask?.previewBeforeSend,
                label: i18n('Show me before sending to the AI'),
                onChange: (v) => { const n = JSON.parse(JSON.stringify(app.settings())); n.ask = n.ask || {}; n.ask.previewBeforeSend = v; app.saveSettings(n); },
            }));
        }
        sendBtn.disabled = busy;
        input.disabled = busy;
        attachmentTray.setDisabled(busy);
    }

    async function send(sendOpts = {}) {
        const question = input.value.trim();
        const hasReuseAttachments = Array.isArray(sendOpts?.reuseAttachments);
        const hasTrayAttachments = !hasReuseAttachments && attachmentTray.hasItems();
        const hasAnyAttachments = (hasReuseAttachments && sendOpts.reuseAttachments.length > 0) || hasTrayAttachments;
        if ((!question && !hasAnyAttachments) || currentBusy() || !store) return;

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
        const ctx = getCtx();
        try {
            const s = app.settings();
            const askCfg = s.ask || {};
            const askSources = askCfg.sources || {};
            const allowEdits = askCfg.allowEdits !== false;
            const filter = { sources: askSources, redactText: askCfg.redact !== false };
            let overview;
            try {
                overview = await app.source.askOverview(filter);
            } catch (err) {
                overview = finishOverview({ 错误: String(err?.message || err) }, filter);
            }
            const pendingCount = hasReuseAttachments
                ? sendOpts.reuseAttachments.length
                : (hasTrayAttachments ? attachmentTray.getItems().length : 0);
            const questionPreview = pendingCount > 0
                ? `${question || i18n('[Image]')} (${i18n('[Image]')} ×${pendingCount})`
                : question;
            if (askCfg.previewBeforeSend && !isSimpleMode()) {
                const approved = await confirmDialog(app.layer || el, {
                    title: i18n('Preview before sending'),
                    lines: [
                        i18nFormat('Question: ${0}', questionPreview),
                        i18n('The AI will then read data as needed.'),
                    ],
                    codeBlock: JSON.stringify(overview, null, 2),
                    okLabel: i18n('Continue'),
                    cancelLabel: i18n('Cancel'),
                    wide: true,
                });
                if (!approved) {
                    return { persisted: false };
                }
            }

            let attachments = [];
            if (hasReuseAttachments) {
                attachments = normalizeImageAttachments(sendOpts.reuseAttachments);
            } else if (hasTrayAttachments) {
                attachments = await attachmentTray.commit(
                    async (files) => {
                        const uploaded = await uploadChatAttachments(ctx, files);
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

            const owner = startingSession || await store.create({ kind: 'ask', title: titleFrom(question, attachments) }, ownerScope);
            ownerId = owner.id;
            pendingSessions.add(ownerId);
            sessionScopes.set(ownerId, ownerScope);
            if (pendingNewSelection === selection) pendingNewSelection = -1;
            if (!startingSession && stillViewingStart()) session = owner;

            const started = await store.get(ownerId, ownerScope);
            if (!started) return;
            const saveTo = async (patch) => {
                const updated = await store.update(ownerId, patch, ownerScope);
                if (updated) {
                    if (session?.id === ownerId) session = updated;
                    if (scopeKey(ownerScope) === activeScopeKey) {
                        const summary = toSessionSummary(updated);
                        const idx = recentSessions.findIndex(r => r.id === ownerId);
                        if (idx >= 0) recentSessions[idx] = summary;
                        else recentSessions = [summary, ...recentSessions];
                    }
                }
                return updated;
            };

            const priorTurns = Array.isArray(started.turns) ? started.turns : [];
            const saved = await saveTo({
                turns: [
                    ...priorTurns,
                    {
                        role: 'user',
                        text: question,
                        ...(attachments.length ? { attachments } : {}),
                        at: Date.now(),
                    },
                ],
            });
            if (!saved) return;
            turnPersisted = true;
            if (hasTrayAttachments && selection === selectionVersion && session?.id === ownerId) {
                attachmentTray.clear();
            }
            if (session?.id === ownerId && input.value.trim() === question) {
                input.value = '';
                grow();
            }

            runId = `ask_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
            controller = new AbortController();
            const run = { runId, sessionId: ownerId, abort: controller, steps: [] };
            activeRuns.set(runId, run);
            pendingSessions.delete(ownerId);
            if (session?.id === ownerId) {
                paintHead();
                paintBody({ scroll: 'bottom' });
            }

            const undoneHistoryIds = new Set(
                (app.history?.list?.() || []).filter(e => e?.undone).map(e => e.id),
            );
            const history = buildAskHistory(priorTurns, { undoneHistoryIds });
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
                    overview,
                    history,
                    context: ctx,
                    sources: askSources,
                    extraTools: app.source.askToolsForProviders?.() || [],
                    enabledTargetIds: app.iterateTargets?.() || [],
                    allowEdits,
                    signal: controller.signal,
                    readers: app.source.askReaders({ redactText: askCfg.redact !== false, suggestions: () => app.suggestions(), sources: askSources }),
                    request: (messages, tools) => app.source.aiRequest('ask', { messages, tools, signal: controller.signal }),
                    onStep: (step) => {
                        run.steps.push(step);
                        if (session?.id === ownerId) paintBody({ scroll: 'follow' });
                    },
                }));
                turn = { role: 'ai', ...result, at: Date.now() };
            } catch (err) {
                turn = {
                    role: 'ai',
                    answer: '',
                    error: controller.signal.aborted ? i18n('Stopped.') : i18nFormat('Could not ask: ${0}', err?.message || err),
                    reads: run.steps.slice(),
                    at: Date.now(),
                };
            }

            const finished = await store.get(ownerId, ownerScope);
            if (finished) await saveTo({ turns: [...finished.turns, turn] });
            return { persisted: turnPersisted };
        } catch (err) {
            app.toast(String(err?.message || err), { error: true });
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
        }
    }

    const isVisible = () => Boolean(el.isConnected && app.isOpen?.() !== false);
    const unsubHistory = app.history?.subscribe?.(() => {
        if (isVisible()) paintBody({ scroll: 'preserve' });
    }) || (() => {});

    async function syncScopeChange({ fetchRecent = true } = {}) {
        const nextScope = currentScope();
        const nextKey = scopeKey(nextScope);
        if (nextKey === activeScopeKey) return;
        activeScopeKey = nextKey;
        selectionVersion++;
        if (session && scopeKey(scopeOf(session)) !== nextKey) {
            session = null;
        }
        recentSessions = [];
        if (!fetchRecent) return;
        paintBody({ scroll: 'bottom' });
        paintHead();
        await refreshRecent();
        if (activeScopeKey === nextKey) paintHead();
    }

    return {
        el,
        flush: true,
        async show(o = {}) {
            activeScopeKey = scopeKey(currentScope());
            paintTopNav();
            syncInputPlaceholder();
            paintChips();
            paintSide();
            paintHead();
            paintBody({ scroll: 'bottom' });
            loadCounts();
            if (o.draft) { input.value = o.draft; grow(); }
            await refreshRecent();
            paintHead();
            requestAnimationFrame(() => input.focus({ preventScroll: true }));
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
            paintTopNav();
            syncInputPlaceholder();
            paintChips();
            paintSide();
            paintHead();
            paintBody();
        },
        onUiModeChange() {
            if (!isVisible()) return;
            paintTopNav();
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
            unsubHistory();
            bodyScroll.destroy();
            attachmentTray.destroy();
            for (const run of activeRuns.values()) run.abort?.abort();
            activeRuns.clear();
            pendingSessions.clear();
            proposalSelections.clear();
        },
    };
}
