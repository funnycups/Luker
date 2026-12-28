// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Zero-DOM session selection and concurrency-lock state machine for Workbench
// Ask. Owns `selectionVersion`, `pendingNewSelection`, `pendingSessions`,
// `activeRuns`, `session`, scope-change invalidation, pre-run send locking,
// fork locking, and regenerate strip locking as a single source of truth shared
// between `pages/ask.js` and headless unit tests.

import { titleFrom as defaultTitleFrom, toSessionSummary as defaultToSessionSummary } from './sessions.js';

export function scopeKey(scope) {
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

/**
 * @param {{
 *   store: {
 *     get: (id: string, scope?: object) => Promise<any>,
 *     create: (fields: object, scope?: object) => Promise<any>,
 *     update: (id: string, patch: object, scope?: object) => Promise<any>,
 *   } | null,
 *   currentScope: () => object,
 *   activeContextKey: () => string,
 *   isScopeInCurrentContext: (scope: object) => boolean,
 *   titleFrom?: typeof defaultTitleFrom,
 *   toSessionSummary?: typeof defaultToSessionSummary,
 *   createRunId?: () => string,
 * }} deps
 */
export function createAskSessionController({
    store,
    currentScope,
    activeContextKey,
    isScopeInCurrentContext,
    titleFrom = defaultTitleFrom,
    toSessionSummary = defaultToSessionSummary,
    createRunId = () => `ask_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
}) {
    let session = null;
    let pendingSessionId = '';
    let pinnedForeignSessionId = '';
    let pinnedFromContextKey = '';
    let recentSessions = [];
    const sessionScopes = new Map();
    let selectionVersion = 0;
    let pendingNewSelection = -1;
    let pendingNewScope = null;
    const activeRuns = new Map();
    const pendingSessions = new Set();
    let compacting = false;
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

    function isBusy() {
        return Boolean(
            compacting
            || (session?.id && (activeRunForSession(session.id) || pendingSessions.has(session.id)))
            || (!session && pendingNewSelection === selectionVersion),
        );
    }

    function isPinnedInContext(nextKey) {
        return Boolean(
            session
            && session.id === pinnedForeignSessionId
            && pinnedFromContextKey
            && nextKey === pinnedFromContextKey,
        );
    }

    function resetSelection({
        nextSession = null,
        pendingId = '',
        pinnedForeignId = '',
        pinnedContextKey = '',
    } = {}) {
        selectionVersion += 1;
        session = nextSession;
        pendingSessionId = pendingId;
        pinnedForeignSessionId = pinnedForeignId;
        pinnedFromContextKey = pinnedContextKey;
        return selectionVersion;
    }

    function upsertRecentSummary(updated, ownerScope) {
        if (!updated || !isScopeInCurrentContext(ownerScope)) return;
        const summary = toSessionSummary(updated);
        const idx = recentSessions.findIndex(r => r.id === updated.id);
        if (idx >= 0) recentSessions[idx] = summary;
        else recentSessions = [summary, ...recentSessions];
    }

    async function selectHistorySession(pickedId, { onCached = null } = {}) {
        const version = resetSelection({ nextSession: pickedId ? session : null });
        if (!pickedId) {
            return { stale: false, session: null, loaded: null, targetScope: null, version };
        }
        const cached = recentSessions.find(s => s.id === pickedId) || null;
        if (cached && Array.isArray(cached.turns)) {
            session = cached;
            onCached?.(cached);
        }
        if (!store) {
            return { stale: false, session, loaded: null, targetScope: null, version };
        }
        const targetScope = sessionScopes.get(pickedId)?.scopeOpts || currentScope();
        const loaded = await store.get(pickedId, targetScope);
        if (version !== selectionVersion) {
            return { stale: true, session, loaded: null, targetScope, version };
        }
        session = loaded || (Array.isArray(cached?.turns) ? cached : null);
        return { stale: false, session, loaded, targetScope, version };
    }

    function syncScopeChange() {
        const nextKey = activeContextKey();
        const pinned = isPinnedInContext(nextKey);
        if (nextKey === activeScopeKey) {
            return { changed: false, pinned, sessionCleared: false, nextKey };
        }
        activeScopeKey = nextKey;
        const keepSession = Boolean(
            pinned
            || (session && isScopeInCurrentContext(scopeOf(session))),
        );
        const keepPendingNew = Boolean(
            !session
            && pendingNewSelection === selectionVersion
            && pendingNewScope
            && isScopeInCurrentContext(pendingNewScope),
        );
        recentSessions = recentSessions.filter(s => isScopeInCurrentContext(scopeOf(s)));
        if (pinned) {
            return { changed: true, pinned: true, sessionCleared: false, nextKey };
        }
        pinnedForeignSessionId = '';
        pinnedFromContextKey = '';
        let sessionCleared = false;
        if (!keepSession && !keepPendingNew) {
            selectionVersion += 1;
            if (session) {
                session = null;
                sessionCleared = true;
            }
        }
        return { changed: true, pinned: false, sessionCleared, nextKey };
    }

    /**
     * Acquires pre-run locks, creates or fetches the owning session, persists
     * the user turn, and promotes the lock into `activeRuns`. Returns a handle
     * whose `finish()` method idempotently releases all locks.
     */
    async function beginSend({
        question,
        attachments = [],
        hasAnyContent,
        hideSeedFromUi = false,
        commitAttachments = null,
        onLockChange = null,
    }) {
        if (!hasAnyContent || isBusy() || !store) {
            return { ok: false, persisted: false };
        }

        const selection = selectionVersion;
        const startingSession = session;
        const ownerScope = startingSession ? scopeOf(startingSession) : currentScope();
        const stillViewingStart = () => selection === selectionVersion && session === startingSession;
        let ownerId = startingSession?.id || '';
        let runId = '';
        let released = false;

        const releaseLocks = () => {
            if (released) return;
            released = true;
            if (pendingNewSelection === selection) {
                pendingNewSelection = -1;
                pendingNewScope = null;
            }
            if (ownerId) pendingSessions.delete(ownerId);
            if (runId) activeRuns.delete(runId);
        };

        if (ownerId) pendingSessions.add(ownerId);
        else {
            pendingNewSelection = selection;
            pendingNewScope = ownerScope;
        }
        onLockChange?.();

        try {
            const committedAttachments = typeof commitAttachments === 'function'
                ? await commitAttachments()
                : attachments;

            const explicitSessionId = !startingSession && pendingSessionId ? pendingSessionId : '';
            if (explicitSessionId) pendingSessionId = '';
            const owner = startingSession || await store.create({
                ...(explicitSessionId ? { id: explicitSessionId } : {}),
                kind: 'ask',
                title: titleFrom(question, committedAttachments),
            }, ownerScope);
            ownerId = owner.id;
            pendingSessions.add(ownerId);
            sessionScopes.set(ownerId, { kind: owner.kind || 'ask', scopeOpts: ownerScope });
            if (pendingNewSelection === selection) {
                pendingNewSelection = -1;
                pendingNewScope = null;
            }
            if (!startingSession && stillViewingStart()) session = owner;

            const started = await store.get(ownerId, ownerScope);
            if (!started) {
                releaseLocks();
                return { ok: false, persisted: false, ownerId, ownerScope, selection, stillViewingStart };
            }

            const saveTo = async (patch) => {
                const updated = await store.update(ownerId, patch, ownerScope);
                if (updated) {
                    if (session?.id === ownerId) session = updated;
                    upsertRecentSummary(updated, ownerScope);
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
                        ...(committedAttachments.length ? { attachments: committedAttachments } : {}),
                        at: userTurnAt,
                    },
                ],
            });
            if (!saved) {
                releaseLocks();
                return { ok: false, persisted: false, ownerId, ownerScope, selection, stillViewingStart };
            }

            runId = createRunId();
            const controller = new AbortController();
            const run = { runId, sessionId: ownerId, turnId: '', abort: controller, steps: [], timeline: [], estimatedTokens: 0 };
            activeRuns.set(runId, run);
            pendingSessions.delete(ownerId);

            return {
                ok: true,
                persisted: true,
                run,
                runId,
                controller,
                ownerId,
                ownerScope,
                selection,
                startingSession,
                priorTurns,
                userTurnAt,
                attachments: committedAttachments,
                saveTo,
                stillViewingStart,
                isViewingOwner: () => (ownerId ? session?.id === ownerId : stillViewingStart()),
                finish: releaseLocks,
            };
        } catch (err) {
            releaseLocks();
            throw err;
        }
    }

    /**
     * Locks the active session via `pendingSessions`, creates a forked branch
     * session in `currentScope()`, and selects it only if the active selection
     * has not changed while async preparation or store creation was awaiting.
     */
    async function forkSession({
        upto,
        title,
        prepareTurns = null,
        onRollback = null,
        onLockChange = null,
    }) {
        if (!session || !store || isBusy()) {
            return { ok: false, stale: false, created: null, scope: null, version: selectionVersion };
        }
        const version = selectionVersion;
        const src = session;
        const srcId = src.id;
        const targetScope = currentScope();
        pendingSessions.add(srcId);
        onLockChange?.();
        try {
            const turns = typeof prepareTurns === 'function'
                ? await prepareTurns(src, upto)
                : (Array.isArray(src.turns) ? src.turns.slice(0, upto).map(t => JSON.parse(JSON.stringify(t))) : []);

            if (version !== selectionVersion || session?.id !== srcId) {
                await onRollback?.();
                return { ok: false, stale: true, created: null, scope: targetScope, version: selectionVersion };
            }

            const created = await store.create({
                kind: 'ask',
                title,
                forkedFrom: src.title,
                turns,
            }, targetScope);
            sessionScopes.set(created.id, { kind: created.kind || 'ask', scopeOpts: targetScope });
            upsertRecentSummary(created, targetScope);

            if (version !== selectionVersion || session?.id !== srcId) {
                return { ok: false, stale: true, created, scope: targetScope, version: selectionVersion };
            }

            const nextVersion = resetSelection({ nextSession: created });
            return { ok: true, stale: false, created, scope: targetScope, version: nextVersion };
        } catch (err) {
            await onRollback?.();
            throw err;
        } finally {
            pendingSessions.delete(srcId);
            onLockChange?.();
        }
    }

    /**
     * Locks the active session via `pendingSessions`, strips the last
     * user+ai exchange via `store.update`, and releases the lock before
     * handing back whether the caller may proceed to re-send.
     */
    async function prepareRegenerate({ onLockChange = null } = {}) {
        if (!session || !store) return { ok: false, readyToSend: false, strippedPersisted: false };
        const version = selectionVersion;
        const targetId = session.id;
        const turns = Array.isArray(session.turns) ? session.turns : [];
        if (isBusy() || turns.length < 2) {
            return { ok: false, readyToSend: false, strippedPersisted: false };
        }
        if (turns[turns.length - 1]?.role !== 'ai') {
            return { ok: false, readyToSend: false, strippedPersisted: false };
        }

        let userIdx = -1;
        for (let idx = turns.length - 1; idx >= 0; idx -= 1) {
            if (turns[idx]?.role === 'user') {
                userIdx = idx;
                break;
            }
            if (turns[idx]?.role === 'compaction' && turns[idx]?.placement === 'manual') {
                break;
            }
        }
        if (userIdx < 0) return { ok: false, readyToSend: false, strippedPersisted: false };

        const userTurn = turns[userIdx];
        const removedSlice = turns.slice(userIdx);
        const scope = scopeOf(session);
        pendingSessions.add(targetId);
        onLockChange?.();
        let readyToSend = false;
        let strippedPersisted = false;
        try {
            const updated = await store.update(targetId, { turns: turns.slice(0, userIdx) }, scope);
            if (!updated) {
                return { ok: false, readyToSend: false, strippedPersisted: false };
            }
            strippedPersisted = true;
            if (version === selectionVersion && session?.id === targetId) {
                session = updated;
                readyToSend = true;
            }
            return {
                ok: true,
                readyToSend,
                strippedPersisted,
                userTurn,
                removedSlice,
                targetId,
                scope,
            };
        } finally {
            pendingSessions.delete(targetId);
            onLockChange?.();
        }
    }

    function abortAllRuns() {
        for (const run of activeRuns.values()) run.abort?.abort();
        activeRuns.clear();
        pendingSessions.clear();
    }

    return {
        getSession: () => session,
        setSession: (next) => { session = next; },
        getRecentSessions: () => recentSessions,
        setRecentSessions: (list) => { recentSessions = list; },
        getSelectionVersion: () => selectionVersion,
        getActiveScopeKey: () => activeScopeKey,
        setActiveScopeKey: (key) => { activeScopeKey = key; },
        isCompacting: () => compacting,
        setCompacting: (val) => { compacting = Boolean(val); },
        getSessionScope: (id) => sessionScopes.get(id) || null,
        setSessionScope: (id, entry) => { sessionScopes.set(id, entry); },
        deleteSessionScope: (id) => { sessionScopes.delete(id); },
        scopeOf,
        activeRunForSession,
        isBusy,
        isPinnedInContext,
        resetSelection,
        upsertRecentSummary,
        selectHistorySession,
        syncScopeChange,
        beginSend,
        forkSession,
        prepareRegenerate,
        abortAllRuns,
    };
}
