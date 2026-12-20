// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ask: Luker 原生工作台诊断与配置助手「问问」。
// 始终支持通过 wb_propose_* 生成结构化待确认修改提议卡片（未经用户勾选点击
// 应用绝不写盘），执行时经预检与独占写锁写入，并在改动记录留存持久撤回。
// In-flight runs are isolated by runId / sessionId so switching sessions
// mid-flight never bleeds progress or stop controls across sessions.

import { i18n, i18nFormat, translate } from '../i18n.js';
import { h, put, clear, formatTokens, relativeTime, copyText } from '../../../lens-shared/util.js';
import { confirmDialog } from '../../../lens-shared/ui.js';
import { icon } from '../icons.js';
import {
    button,
    iconButton,
    checkRow,
    helpButton,
    msgActions,
    select,
} from '../ui/components.js';
import { createChatScrollController } from '../ui/chat-scroll.js';
import { renderMarkdown } from '../ui/markdown.js';
import { runAsk, readsSummary, buildAskHistory } from '../model/ask.js';
import { describeProposal } from '../model/ask-proposals.js';
import {
    ASK_ACTIONS_UNDO_KIND,
    executeAskProposals,
    preflightValidateProposals,
} from '../model/ask-executors.js';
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
    let recentSessions = [];
    const sessionScopes = new Map();
    let selectionVersion = 0;
    let pendingNewSelection = -1;
    let refreshVersion = 0;
    const activeRuns = new Map();
    const pendingSessions = new Set();
    let sideOpen = false;
    let deleting = false;
    let counts = null;
    let undoingHistoryId = '';
    let historySelectControl = null;
    const proposalCardStates = new Map();

    const turnStateKey = (sessId, turnIndex, turnObj) => `${sessId || 'draft'}:${turnIndex}:${turnObj?.at ?? ''}`;
    const propItemKey = (proposal, idx) => String(proposal?.id || idx);
    function ensureCardState(turnKey) {
        let st = proposalCardStates.get(turnKey);
        if (!st) {
            st = { uncheckedKeys: new Set(), applying: false, error: '' };
            proposalCardStates.set(turnKey, st);
        }
        return st;
    }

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
            (session?.id && (activeRunForSession(session.id) || pendingSessions.has(session.id)))
            || (!session && pendingNewSelection === selectionVersion),
        );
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
            h('div', { class: 'wb-src-foot' }, button(i18n('Adjust in Settings'), () => app.go('settings'), { className: 'is-ghost is-sm' })));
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
        historySelectControl?.destroy?.();
        historySelectControl = null;
        clear(chatHead);
        const recent = recentSessions;

        put(chatHead,
            iconButton('list', i18n('What it can see'), () => { sideOpen = true; paintSide(); }, { className: 'wb-src-toggle' }),
            h('span', { class: 'wb-chat-title', text: i18n('Q&A') }),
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
        const sel = select(
            [
                { value: '', label: i18n('Earlier chats') },
                ...recent.map(s => ({ value: s.id, label: `${s.title} · ${relativeTime(s.updatedAt)}` })),
            ],
            session?.id || '',
            async (pickedId) => {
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
            },
            { ariaLabel: i18n('Earlier chats'), className: 'wb-chat-hist' },
        );
        historySelectControl = sel;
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
                    h('div', { text: i18n('For example: "why did this reply take so long", "why did she forget yesterday\'s promise", "which extension uses the most tokens". Ask looks through requests, logs, character cards and the memory graph by itself.') })));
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

    const getCtx = () => app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

    async function applyTurnProposals(turnIndex) {
        const targetSession = session;
        const turns = targetSession?.turns;
        if (!Array.isArray(turns) || turnIndex < 0 || turnIndex >= turns.length) return;
        const turnObj = turns[turnIndex];
        const proposals = Array.isArray(turnObj?.proposedActions) ? turnObj.proposedActions : [];
        if (!proposals.length || turnObj.appliedHistoryId || turnObj.appliedAt) return;

        const targetScope = scopeOf(targetSession);
        const turnKey = turnStateKey(targetSession?.id, turnIndex, turnObj);
        const cardState = ensureCardState(turnKey);
        if (cardState.applying) return;

        const selected = proposals.filter((p, idx) => !cardState.uncheckedKeys.has(propItemKey(p, idx)));
        if (!selected.length) return;

        cardState.applying = true;
        cardState.error = '';
        paintBody({ scroll: 'preserve' });

        try {
            const runExclusive = typeof app.runExclusiveWrite === 'function'
                ? app.runExclusiveWrite.bind(app)
                : async (fn) => ({ busy: false, value: await fn() });

            const lockRes = await runExclusive(async () => {
                const liveCtx = getCtx();
                const reg = app.registry;
                const preflight = await preflightValidateProposals(selected, { ctx: liveCtx, registry: reg });
                if (!preflight.ok) {
                    const detail = preflight.errors.map(e => e.error).filter(Boolean).join('; ');
                    const err = new Error(detail || i18n('Validation failed before applying changes.'));
                    err.code = preflight.errors[0]?.code || 'preflight_failed';
                    throw err;
                }
                if (
                    typeof app.backups?.createAuto === 'function'
                    && typeof liveCtx?.getGlobalState === 'function'
                    && typeof liveCtx?.updateGlobalState === 'function'
                ) {
                    try {
                        await app.backups.createAuto('auto-ask', i18nFormat('Before applying ${0} Q&A fix(es)', selected.length));
                    } catch (backupErr) {
                        app.toast?.(i18nFormat('Auto-backup skipped: ${0}', backupErr?.message || backupErr), { warn: true });
                    }
                }
                return await executeAskProposals(selected, { ctx: liveCtx, registry: reg });
            });

            if (lockRes?.busy === true || lockRes?.ok === false) {
                const msg = String(lockRes?.error || i18n('Another change is in progress — please wait a moment'));
                cardState.error = msg;
                app.toast?.(msg, { warn: true });
                return;
            }

            const execRes = lockRes?.value !== undefined ? lockRes.value : lockRes;
            const liveCtx = getCtx();
            const lines = Array.isArray(execRes?.appliedLines) && execRes.appliedLines.length > 0
                ? execRes.appliedLines
                : selected.map((p) => {
                    const d = describeProposal(p, { ctx: liveCtx, registry: app.registry });
                    return d.before
                        ? i18nFormat('${0}: ${1} → ${2}', d.title, d.before, d.after)
                        : i18nFormat('${0}: ${1}', d.title, d.after);
                });

            const hasUndoRecords = Array.isArray(execRes?.undoData?.records) && execRes.undoData.records.length > 0;
            let historyId = '';
            if (typeof app.history?.record === 'function') {
                const firstDesc = describeProposal(selected[0], { ctx: liveCtx, registry: app.registry });
                historyId = app.history.record({
                    ws: 'ask',
                    title: selected.length === 1
                        ? firstDesc.title
                        : i18nFormat('Q&A fixes · ${0} changes', selected.length),
                    lines,
                    from: i18n('Q&A'),
                    ...(hasUndoRecords
                        ? {
                            undoKind: execRes.undoKind || ASK_ACTIONS_UNDO_KIND,
                            undoData: execRes.undoData,
                        }
                        : {}),
                });
            }

            const appliedAt = Date.now();
            const appliedIds = selected.map(p => p?.id).filter(Boolean);
            const turnPatch = {
                appliedHistoryId: historyId,
                appliedLines: lines,
                appliedAt,
                ...(appliedIds.length ? { appliedProposalIds: appliedIds } : {}),
            };
            Object.assign(turnObj, turnPatch);

            if (store && targetSession?.id) {
                try {
                    const latest = await store.get(targetSession.id, targetScope);
                    const baseTurns = Array.isArray(latest?.turns) ? latest.turns : targetSession.turns;
                    const nextTurns = baseTurns.map((item, idx) => (idx === turnIndex ? { ...item, ...turnPatch } : item));
                    const updated = await store.update(targetSession.id, { turns: nextTurns }, targetScope);
                    if (updated && session?.id === targetSession.id) {
                        const updatedTurn = updated.turns?.[turnIndex];
                        session = (updatedTurn && (updatedTurn.appliedAt || updatedTurn.appliedHistoryId))
                            ? updated
                            : { ...updated, turns: nextTurns };
                    }
                } catch (persistErr) {
                    console.error('[workbench/ask] Failed to persist applied turn metadata:', persistErr);
                    app.toast?.(String(persistErr?.message || persistErr), { error: true });
                }
            }

            proposalCardStates.delete(turnKey);
            app.toast?.(i18nFormat('Applied ${0}', lines.length));
            if (typeof app.refresh === 'function') {
                app.refresh();
            } else {
                app.refreshBadges?.();
                app.reload?.();
            }
        } catch (err) {
            const msg = String(err?.message || err || i18n('Failed to apply changes.'));
            cardState.error = msg;
            app.toast?.(msg, { error: true });
        } finally {
            cardState.applying = false;
            paintBody({ scroll: 'preserve' });
        }
    }

    async function undoTurnApplied(turnObj, turnKey) {
        const histId = String(turnObj?.appliedHistoryId || '');
        if (!histId || undoingHistoryId) return;
        const cardState = ensureCardState(turnKey);
        cardState.error = '';
        undoingHistoryId = histId;
        paintBody({ scroll: 'preserve' });
        try {
            const runExclusive = typeof app.runExclusiveWrite === 'function'
                ? app.runExclusiveWrite.bind(app)
                : async (fn) => ({ busy: false, value: await fn() });
            const run = await runExclusive(() => app.history.undo(histId));
            if (run?.busy === true || run?.ok === false) {
                const msg = String(run?.error || i18n('Another change is in progress — please wait a moment'));
                cardState.error = msg;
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
            cardState.error = msg;
            app.toast?.(msg, { error: true });
        } finally {
            undoingHistoryId = '';
            paintBody({ scroll: 'preserve' });
        }
    }

    function renderProposalCard(t, i) {
        const proposals = Array.isArray(t?.proposedActions) ? t.proposedActions : [];
        if (!proposals.length) return null;

        const turnKey = turnStateKey(session?.id, i, t);
        const cardState = proposalCardStates.get(turnKey) || { uncheckedKeys: new Set(), applying: false, error: '' };
        const histId = String(t.appliedHistoryId || '');
        const histList = app.history?.list?.() || [];
        const histEntry = histId ? histList.find(e => e?.id === histId) || null : null;
        const isUndone = Boolean(histEntry?.undone);
        const canUndo = Boolean(histId && app.history?.canUndo?.(histId));
        const isUndoing = Boolean(histId && (undoingHistoryId === histId || app.history?.isUndoing?.(histId)));
        const isApplied = Boolean(histId || t.appliedAt);

        if (isApplied) {
            const lines = Array.isArray(t.appliedLines) ? t.appliedLines : [];
            return h('div', { class: `wb-ask-prop-applied ${isUndone ? 'is-undone' : ''}`.trim() },
                h('div', { class: 'wb-ask-prop-applied-head' },
                    h('span', { class: 'wb-ask-prop-applied-info' },
                        h('span', { class: 'wb-ask-prop-ok-icon' }, icon(isUndone ? 'undo' : 'check', { size: 14 })),
                        h('span', { text: isUndone ? i18n('Undone') : translate('Applied', 'wb_applied') })),
                    (canUndo || isUndoing)
                        ? button(translate('Undo', 'wb_undo'), () => { void undoTurnApplied(t, turnKey); }, {
                            iconName: 'undo',
                            ghost: true,
                            small: true,
                            disabled: isUndoing,
                            className: 'wb-ask-prop-undo-btn',
                        })
                        : null),
                lines.length
                    ? h('ul', { class: 'wb-ask-prop-applied-lines' }, lines.map(line => h('li', { text: line })))
                    : null,
                cardState.error
                    ? h('div', { class: 'wb-ask-prop-error', role: 'alert' }, icon('alert', { size: 13 }), h('span', { text: cardState.error }))
                    : null);
        }

        const liveCtx = getCtx();
        const isApplying = Boolean(cardState.applying);
        const selectedCount = proposals.filter((p, idx) => !cardState.uncheckedKeys.has(propItemKey(p, idx))).length;

        const applyBtn = button(
            isApplying ? i18n('Applying…') : i18nFormat('Apply selected (${0})', selectedCount),
            () => { void applyTurnProposals(i); },
            {
                primary: true,
                small: true,
                iconName: 'check',
                disabled: isApplying || selectedCount === 0,
                className: 'wb-ask-prop-apply-btn',
            },
        );

        const rowEls = proposals.map((p, idx) => {
            const itemKey = propItemKey(p, idx);
            const checked = !cardState.uncheckedKeys.has(itemKey);
            const desc = describeProposal(p, { ctx: liveCtx, registry: app.registry });
            const reasonText = desc.reason || p.reason || '';
            const cb = h('input', {
                type: 'checkbox',
                class: 'wb-ask-prop-check',
                checked,
                disabled: isApplying,
                'aria-label': i18nFormat('Select "${0}"', desc.title || p.toolName || ''),
                onChange: () => {
                    const st = ensureCardState(turnKey);
                    if (st.applying) return;
                    if (cb.checked) st.uncheckedKeys.delete(itemKey);
                    else st.uncheckedKeys.add(itemKey);
                    const nextCount = proposals.filter((item, j) => !st.uncheckedKeys.has(propItemKey(item, j))).length;
                    applyBtn.disabled = st.applying || nextCount === 0;
                    const labelSpan = applyBtn.querySelector('span');
                    if (labelSpan) labelSpan.textContent = i18nFormat('Apply selected (${0})', nextCount);
                },
            });

            const hasDiff = Boolean(desc.before || desc.after);
            const diffBadge = hasDiff
                ? h('span', { class: 'wb-ask-prop-diff' },
                    desc.before ? h('span', { class: 'wb-ask-prop-before', text: desc.before }) : null,
                    desc.before && desc.after ? h('span', { class: 'wb-ask-prop-arrow', 'aria-hidden': 'true', text: '→' }) : null,
                    desc.after ? h('span', { class: 'wb-ask-prop-after', text: desc.after }) : null)
                : null;

            return h('label', { class: 'wb-ask-prop-row' },
                cb,
                h('div', { class: 'wb-ask-prop-main' },
                    h('div', { class: 'wb-ask-prop-line' },
                        h('span', { class: 'wb-ask-prop-act-title', text: desc.title }),
                        diffBadge),
                    desc.note
                        ? h('div', { class: 'wb-ask-prop-note' }, icon('alert', { size: 12 }), h('span', { text: desc.note }))
                        : null,
                    reasonText ? h('div', { class: 'wb-ask-prop-reason', text: reasonText }) : null));
        });

        return h('div', { class: 'wb-ask-prop-card' },
            h('div', { class: 'wb-ask-prop-head' },
                icon('spark', { size: 14 }),
                h('span', { text: i18n('Proposed changes') })),
            h('div', { class: 'wb-ask-prop-list' }, rowEls),
            cardState.error
                ? h('div', { class: 'wb-ask-prop-error', role: 'alert' }, icon('alert', { size: 13 }), h('span', { text: cardState.error }))
                : null,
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
        return h('div', { class: 'wb-msg-ai' },
            reads ? h('div', { class: 'wb-reads' }, icon('eye', { size: 12 }), h('span', { text: i18nFormat('Read ${0}', reads) })) : null,
            t.error ? h('div', { class: 'wb-msg-error', text: t.error }) : renderMarkdown(t.answer),
            reqIds.length ? h('div', { class: 'wb-req-links' },
                reqIds.map(id => h('button', {
                    type: 'button',
                    class: 'wb-req-link',
                    title: i18nFormat('Inspect request ${0}', id),
                    onClick: () => void openReq(id),
                }, icon('eye', { size: 11 }), h('span', { class: 'wb-req-link-id', text: id })))) : null,
            canJumpSuggest ? h('div', { class: 'wb-ans-acts' },
                button(i18nFormat('Go edit ${0}', suggestLabel), () => app.go('ai', { ws: t.suggest, draft: t.fixPrompt || '', from: t.answer }), { iconName: 'spark' })) : null,
            renderProposalCard(t, i),
            t.sent ? h('details', { class: 'wb-sent' },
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
        opts.hidden = false;
        put(opts, checkRow({
            checked: s.ask?.previewBeforeSend,
            label: i18n('Show me before sending to the AI'),
            onChange: (v) => { const n = JSON.parse(JSON.stringify(app.settings())); n.ask = n.ask || {}; n.ask.previewBeforeSend = v; app.saveSettings(n); },
        }));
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
            if (askCfg.previewBeforeSend) {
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
                    registry: app.registry,
                    sources: askSources,
                    extraTools: app.source.askToolsForProviders?.() || [],
                    enabledTargetIds: app.iterateTargets?.() || [],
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
            const prevKey = activeScopeKey;
            const nextKey = scopeKey(currentScope());
            activeScopeKey = nextKey;
            if ((prevKey && prevKey !== nextKey) || (session && scopeKey(scopeOf(session)) !== nextKey)) {
                selectionVersion++;
                session = null;
                recentSessions = [];
            }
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
            syncInputPlaceholder();
            paintChips();
            paintSide();
            paintHead();
            paintBody({ scroll: 'preserve' });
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
