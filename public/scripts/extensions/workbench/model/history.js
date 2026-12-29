// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Server-authoritative Change History model:
//   - AI / CLI / MCP VFS mutations live directly in server `TurnLedger`
//     (`GET /api/ai/turns`, `POST /api/ai/turns/revert`, live `AI_TURN_UPDATED`
//     WebSocket frames).
//   - Non-VFS Workbench actions (Quick Setup scenarios, feature tiers, Preset
//     Packs, etc.) persist in Luker's server-side Global State under
//     `workbench_change_history` (`getGlobalState` / `updateGlobalState`).
//   - Zero browser localStorage dependency; state stays consistent across
//     reloads, browsers, devices, CLI, and MCP.

import { i18n, i18nFormat, translate } from '../i18n.js';
import { AI_VFS_TURN_UNDO_KIND, fetchAiVfsTurns, revertAiVfsTurn } from './ask.js';

export { AI_VFS_TURN_UNDO_KIND };

export const WORKBENCH_HISTORY_NAMESPACE = 'workbench_change_history';
// downstream-limit(storage): bounds single Global State document size in SQLite/filesystem storage and LAN sync packs
const MAX_STATE_ENTRIES = 100;

const TURN_ENTRY_ID_PREFIX = 'turn:';

function defaultGetContext() {
    return globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
}

export function turnEntryId(turnId) {
    return `${TURN_ENTRY_ID_PREFIX}${String(turnId || '').trim()}`;
}

export function resolveTurnOrigin(turn) {
    const source = String(turn?.source || '').trim().toLowerCase();
    const sessionId = String(turn?.sessionId || '').trim().toLowerCase();
    const turnId = String(turn?.turnId || '').trim().toLowerCase();

    if (source === 'mcp' || sessionId === 'luker-mcp' || sessionId.startsWith('luker-mcp:')) {
        return { ws: 'mcp', from: 'MCP' };
    }
    if (source === 'cli' || sessionId === 'luker-cli' || sessionId.startsWith('luker-cli:') || turnId.startsWith('cli_')) {
        return { ws: 'cli', from: 'CLI' };
    }
    return { ws: 'ask', from: translate('AI Assistant', 'wb_ai_assistant') };
}

function formatTurnChangeLine(change, revertedSet) {
    const action = String(change?.action || 'modify');
    const name = String(change?.label || change?.path || change?.resourceId || '');
    const base = `${action}: ${name}`;
    if (revertedSet && change?.resourceId && revertedSet.has(change.resourceId)) {
        return `${base} (${i18n('Undone')})`;
    }
    return base;
}

function normalizeServerTurn(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const turnId = String(raw.turnId || '').trim();
    if (!turnId) return null;
    const changes = Array.isArray(raw.changes)
        ? raw.changes
            .filter(c => c && typeof c === 'object')
            .map(c => ({
                resourceId: String(c.resourceId || ''),
                path: String(c.path || ''),
                label: String(c.label || c.path || c.resourceId || ''),
                action: c.action === 'add' || c.action === 'delete' ? c.action : 'modify',
            }))
        : [];
    const revertedResourceIds = Array.isArray(raw.revertedResourceIds)
        ? [...new Set(raw.revertedResourceIds.map(id => String(id || '').trim()).filter(Boolean))]
        : [];
    const rawStatus = String(raw.status || 'finalized').trim();
    const status = (rawStatus === 'in_progress' || rawStatus === 'partially_reverted' || rawStatus === 'reverted')
        ? rawStatus
        : 'finalized';
    return {
        turnId,
        sessionId: String(raw.sessionId || ''),
        source: String(raw.source || '').trim(),
        status,
        startedAt: raw.startedAt || null,
        updatedAt: raw.updatedAt || raw.finalizedAt || raw.startedAt || null,
        finalizedAt: raw.finalizedAt || null,
        revertedAt: raw.revertedAt || null,
        revertedResourceIds,
        changes,
        ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
        ...(typeof raw.ws === 'string' && raw.ws.trim() ? { ws: raw.ws.trim() } : {}),
        ...(typeof raw.from === 'string' && raw.from.trim() ? { from: raw.from.trim() } : {}),
        ...(Array.isArray(raw.lines) && raw.lines.length ? { lines: raw.lines.map(String) } : {}),
    };
}

function turnToHistoryEntry(turn) {
    const changes = Array.isArray(turn.changes) ? turn.changes : [];
    const hasCustomLines = Array.isArray(turn.lines) && turn.lines.length > 0;
    const hasCustomTitle = Boolean(turn.title);
    if (changes.length === 0 && !hasCustomTitle && !hasCustomLines) {
        return null;
    }

    const origin = resolveTurnOrigin(turn);
    const ws = turn.ws || origin.ws;
    const from = turn.from || origin.from;
    const firstLabel = changes.length > 0
        ? String(changes[0]?.label || changes[0]?.path || changes[0]?.resourceId || '')
        : '';
    const title = turn.title || (
        changes.length === 1
            ? firstLabel
            : i18nFormat('${0} · ${1} changes', from, changes.length)
    );
    const revertedSet = turn.status === 'partially_reverted' && turn.revertedResourceIds.length > 0
        ? new Set(turn.revertedResourceIds)
        : null;
    const lines = hasCustomLines
        ? turn.lines
        : changes.map(c => formatTurnChangeLine(c, revertedSet));
    const parsedAt = Date.parse(turn.finalizedAt || turn.updatedAt || turn.startedAt || '');
    const at = Number.isFinite(parsedAt) && parsedAt > 0 ? parsedAt : Date.now();
    const parsedUndoneAt = Date.parse(turn.revertedAt || '');
    const undone = turn.status === 'reverted';

    return {
        id: turnEntryId(turn.turnId),
        turnId: turn.turnId,
        isServerTurn: true,
        ws,
        title,
        lines,
        from,
        at,
        undone,
        ...(undone && Number.isFinite(parsedUndoneAt) && parsedUndoneAt > 0 ? { undoneAt: parsedUndoneAt } : {}),
        turnStatus: turn.status,
        revertedResourceIds: turn.revertedResourceIds,
        changes,
        undoKind: AI_VFS_TURN_UNDO_KIND,
        undoData: { turnId: turn.turnId },
    };
}

function sanitizeStateEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || '').trim();
    if (!id) return null;
    const clean = {
        id,
        at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
        ws: String(raw.ws || ''),
        title: String(raw.title || ''),
        lines: Array.isArray(raw.lines) ? raw.lines.map(String) : [],
        from: String(raw.from || i18n('Workbench')),
        undone: Boolean(raw.undone),
    };
    if (raw.scope) clean.scope = String(raw.scope);
    if (Number.isFinite(Number(raw.undoneAt))) clean.undoneAt = Number(raw.undoneAt);
    if (typeof raw.undoKind === 'string' && raw.undoKind) clean.undoKind = raw.undoKind;
    if (raw.undoData !== undefined) {
        try {
            clean.undoData = JSON.parse(JSON.stringify(raw.undoData));
        } catch {
            // Drop non-serializable undoData rather than crashing persistence
        }
    }
    return clean;
}

function isGlobalStateMutationForNamespace(mutations, namespace) {
    if (!Array.isArray(mutations)) return false;
    return mutations.some((m) => {
        const domain = String(m?.domain || '').trim().toLowerCase();
        if (domain === 'global_state') {
            return String(m?.target || '').trim() === namespace;
        }
        if (domain === 'settings') {
            return String(m?.target || '').trim() === `global-state:${namespace}`;
        }
        return false;
    });
}

/**
 * Builds the persistent Undo handler for `'ai-vfs-turn-v1'` entries backed by
 * `POST /api/ai/turns/revert`. Rejects with structured conflict details if any
 * resource reports a 3-way merge conflict so the history entry remains undoable.
 *
 * @param {{
 *   getContext?: () => object | null,
 *   fetchFn?: typeof fetch,
 *   onReverted?: (result: object) => void,
 * }} [options]
 */
export function createAiVfsTurnUndoHandler({
    getContext = defaultGetContext,
    fetchFn = undefined,
    onReverted = null,
} = {}) {
    return async (undoData) => {
        const turnId = String(undoData?.turnId || '').trim();
        if (!turnId) {
            throw new Error(i18n('Missing turnId for AI change revert.'));
        }
        const ctx = typeof getContext === 'function' ? getContext() : null;
        const res = await revertAiVfsTurn({
            turnId,
            resourceIds: Array.isArray(undoData?.resourceIds) ? undoData.resourceIds : undefined,
            tabId: ctx?.aiBridge?.getTabId?.() || undefined,
            context: ctx,
            ...(typeof fetchFn === 'function' ? { fetchFn } : {}),
        });
        if (!res.ok || res.conflicts.length > 0) {
            const summary = res.conflicts
                .map(c => `${c.label || c.path || c.resourceId}: ${c.reason || i18n('Modified concurrently')}`)
                .join('; ');
            const err = new Error(summary
                ? i18nFormat('Revert conflict: ${0}', summary)
                : i18n('Could not revert AI changes due to a conflict.'));
            err.code = 'revert_conflict';
            err.conflicts = res.conflicts;
            err.reverted = res.reverted;
            err.skippedNoop = res.skippedNoop;
            throw err;
        }
        onReverted?.(res);
        return {
            restored: res.reverted.length,
            skipped: res.skippedNoop.length,
            reverted: res.reverted,
            skippedNoop: res.skippedNoop,
            conflicts: [],
        };
    };
}

/**
 * Creates the server-backed Workbench Change History store uniting:
 * - Server `TurnLedger` turns (`GET /api/ai/turns` + `AI_TURN_UPDATED` frames)
 * - Server Global State entries (`workbench_change_history`) for non-VFS actions
 *
 * @param {{
 *   getContext?: () => object | null,
 *   fetchFn?: typeof fetch,
 *   onError?: (error: { type: string, message: string, cause?: unknown }) => void,
 *   undoHandlers?: Record<string, (data: any, entry: object) => Promise<any>>,
 * }} [options]
 */
export function createHistory({
    getContext = defaultGetContext,
    fetchFn = undefined,
    onError = null,
    undoHandlers = null,
} = {}) {
    const handlers = new Map(Object.entries(undoHandlers && typeof undoHandlers === 'object' ? undoHandlers : {})
        .filter(([, fn]) => typeof fn === 'function'));
    const undos = new Map();
    const inFlightUndos = new Set();
    const listeners = new Set();
    /** @type {Array<object>} */
    let stateEntries = [];
    /** @type {Set<string>} */
    const dirtyStateIds = new Set();
    /** @type {Map<string, object>} */
    const serverTurns = new Map();

    let turnsLoaded = false;
    let loadingTurns = false;
    let storageError = null;
    let turnsError = null;
    let writeChain = Promise.resolve();
    let refreshTurnsSeq = 0;
    let refreshStateSeq = 0;
    let destroyed = false;

    const resolveCtx = () => (typeof getContext === 'function' ? getContext() : null);

    function notify() {
        if (destroyed) return;
        for (const fn of [...listeners]) {
            try { fn(); } catch (err) { console.error('[workbench/history] listener failed', err); }
        }
    }

    function reportStorageError(type, cause) {
        const message = type === 'load'
            ? i18n('Change history could not be loaded from server.')
            : i18n('Change history could not be saved to server.');
        storageError = { type, message, cause };
        console.error('[workbench/history]', message, cause);
        globalThis.toastr?.error?.(message);
        try { onError?.(storageError); } catch (err) { console.error('[workbench/history] onError failed', err); }
        notify();
    }

    function hasPersistentUndo(entry) {
        if (!entry?.undoKind || !entry.undoData || !handlers.has(entry.undoKind)) return false;
        if (Array.isArray(entry.undoData.records) && entry.undoData.records.length === 0) return false;
        return true;
    }

    function mergeStateLists(remoteList, localList) {
        const byId = new Map();
        for (const item of remoteList) {
            const clean = sanitizeStateEntry(item);
            if (clean) byId.set(clean.id, clean);
        }
        for (const item of localList) {
            const clean = sanitizeStateEntry(item);
            if (!clean) continue;
            if (!byId.has(clean.id) || dirtyStateIds.has(clean.id)) {
                byId.set(clean.id, clean);
            }
        }
        return [...byId.values()]
            .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
            .slice(0, MAX_STATE_ENTRIES);
    }

    function enqueueStateWrite(touchedIds) {
        const ctx = resolveCtx();
        if (typeof ctx?.updateGlobalState !== 'function') {
            return Promise.resolve(false);
        }
        for (const id of touchedIds) dirtyStateIds.add(id);

        const task = writeChain.then(async () => {
            if (destroyed) return false;
            const liveCtx = resolveCtx();
            if (typeof liveCtx?.updateGlobalState !== 'function') return false;
            try {
                const res = await liveCtx.updateGlobalState(WORKBENCH_HISTORY_NAMESPACE, (current) => {
                    const remoteEntries = Array.isArray(current?.entries) ? current.entries : [];
                    const merged = mergeStateLists(remoteEntries, stateEntries);
                    return {
                        version: 1,
                        entries: merged,
                    };
                });
                if (!res || res.ok !== true) {
                    const detail = res?.hint || res?.reason || 'Global state update failed';
                    throw new Error(String(detail));
                }
                if (Array.isArray(res.state?.entries)) {
                    stateEntries = res.state.entries.map(sanitizeStateEntry).filter(Boolean).slice(0, MAX_STATE_ENTRIES);
                }
                for (const id of touchedIds) dirtyStateIds.delete(id);
                if (storageError) {
                    storageError = null;
                }
                notify();
                return true;
            } catch (err) {
                reportStorageError('storage', err);
                return false;
            }
        });
        writeChain = task.catch(() => false);
        return task;
    }

    async function refreshState() {
        const ctx = resolveCtx();
        if (typeof ctx?.getGlobalState !== 'function') {
            return stateEntries.slice();
        }
        const seq = ++refreshStateSeq;
        try {
            const res = await ctx.getGlobalState(WORKBENCH_HISTORY_NAMESPACE);
            if (destroyed || seq !== refreshStateSeq) return stateEntries.slice();
            if (!res || res.ok !== true) {
                const detail = res?.hint || res?.reason || 'Global state read failed';
                throw new Error(String(detail));
            }
            const remote = Array.isArray(res.state?.entries) ? res.state.entries : [];
            stateEntries = mergeStateLists(remote, stateEntries);
            storageError = null;
            notify();
            return stateEntries.slice();
        } catch (err) {
            if (destroyed || seq !== refreshStateSeq) return stateEntries.slice();
            reportStorageError('load', err);
            return stateEntries.slice();
        }
    }

    async function refreshTurns() {
        const ctx = resolveCtx();
        const effectiveFetch = typeof fetchFn === 'function'
            ? fetchFn
            : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
        if (!effectiveFetch) {
            return [];
        }
        const seq = ++refreshTurnsSeq;
        loadingTurns = true;
        turnsError = null;
        notify();
        try {
            const turns = await fetchAiVfsTurns({ context: ctx, fetchFn: effectiveFetch });
            if (destroyed || seq !== refreshTurnsSeq) return [];
            serverTurns.clear();
            for (const raw of turns) {
                const norm = normalizeServerTurn(raw);
                if (norm) serverTurns.set(norm.turnId, norm);
            }
            turnsLoaded = true;
            turnsError = null;
            return turns;
        } catch (err) {
            if (destroyed || seq !== refreshTurnsSeq) return [];
            turnsError = {
                type: 'turns',
                message: String(err?.message || err),
                cause: err,
            };
            console.error('[workbench/history] Failed to load server turns:', err);
            return [];
        } finally {
            if (!destroyed && seq === refreshTurnsSeq) {
                loadingTurns = false;
                notify();
            }
        }
    }

    function applyTurnUpdate(rawTurn) {
        const norm = normalizeServerTurn(rawTurn);
        if (!norm) return false;
        const prev = serverTurns.get(norm.turnId);
        const merged = prev
            ? {
                ...prev,
                ...norm,
                changes: norm.changes.length > 0 ? norm.changes : prev.changes,
                source: norm.source || prev.source,
                sessionId: norm.sessionId || prev.sessionId,
                startedAt: norm.startedAt || prev.startedAt,
                finalizedAt: norm.finalizedAt || prev.finalizedAt,
            }
            : norm;
        if (merged.changes.length === 0 && !merged.title && !merged.lines && merged.status !== 'reverted') {
            serverTurns.delete(merged.turnId);
        } else {
            serverTurns.set(merged.turnId, merged);
        }
        notify();
        return true;
    }

    function buildMergedList() {
        const out = [];
        const coveredTurnIds = new Set();

        for (const turn of serverTurns.values()) {
            const mapped = turnToHistoryEntry(turn);
            if (mapped) {
                out.push(mapped);
                coveredTurnIds.add(turn.turnId);
            }
        }

        for (const entry of stateEntries) {
            const entryTurnId = entry?.undoKind === AI_VFS_TURN_UNDO_KIND
                ? String(entry?.undoData?.turnId || '').trim()
                : '';
            if (entryTurnId && coveredTurnIds.has(entryTurnId)) {
                continue;
            }
            out.push(entry);
        }

        out.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
        return out;
    }

    function findEntryById(rawId) {
        const id = String(rawId || '').trim();
        if (!id) return null;
        if (id.startsWith(TURN_ENTRY_ID_PREFIX)) {
            const tid = id.slice(TURN_ENTRY_ID_PREFIX.length);
            const turn = serverTurns.get(tid);
            if (turn) return turnToHistoryEntry(turn);
        }
        if (serverTurns.has(id)) {
            return turnToHistoryEntry(serverTurns.get(id));
        }
        return stateEntries.find(e => e.id === id) || null;
    }

    // Bind live server WebSocket turn events and Global State VFS mutations
    let boundCtx = null;
    let onTurnUpdated = null;
    let onVfsMutated = null;

    function ensureEventBindings() {
        const ctx = resolveCtx();
        if (!ctx?.eventSource || boundCtx === ctx) return;
        unbindEvents();
        boundCtx = ctx;
        const turnEventName = ctx.eventTypes?.AI_TURN_UPDATED || 'ai_turn_updated';
        onTurnUpdated = (payload) => {
            if (destroyed) return;
            if (payload?.turn?.turnId) {
                applyTurnUpdate(payload.turn);
            } else {
                void refreshTurns();
            }
        };
        ctx.eventSource.on(turnEventName, onTurnUpdated);

        const vfsEventName = ctx.eventTypes?.VFS_MUTATED;
        if (vfsEventName) {
            onVfsMutated = (payload) => {
                if (destroyed) return;
                if (isGlobalStateMutationForNamespace(payload?.mutations, WORKBENCH_HISTORY_NAMESPACE)) {
                    void refreshState();
                }
            };
            ctx.eventSource.on(vfsEventName, onVfsMutated);
        }
    }

    function unbindEvents() {
        if (!boundCtx?.eventSource) return;
        const remove = (evt, fn) => {
            if (!evt || !fn) return;
            boundCtx.eventSource.removeListener?.(evt, fn) ?? boundCtx.eventSource.off?.(evt, fn);
        };
        remove(boundCtx.eventTypes?.AI_TURN_UPDATED || 'ai_turn_updated', onTurnUpdated);
        remove(boundCtx.eventTypes?.VFS_MUTATED, onVfsMutated);
        boundCtx = null;
        onTurnUpdated = null;
        onVfsMutated = null;
    }

    ensureEventBindings();

    return {
        list: () => buildMergedList(),
        getStorageError: () => storageError,
        getTurnsError: () => turnsError,
        isLoadingTurns: () => loadingTurns,
        hasLoadedTurns: () => turnsLoaded,
        getTurnStatus: (turnId) => {
            const clean = String(turnId || '').trim();
            return clean ? (serverTurns.get(clean) ?? null) : null;
        },
        applyTurnUpdate,
        async refresh({ turns = true, state = true } = {}) {
            ensureEventBindings();
            const tasks = [];
            if (state) tasks.push(refreshState());
            if (turns) tasks.push(refreshTurns());
            await Promise.all(tasks);
            return buildMergedList();
        },
        flush: () => writeChain,
        /**
         * @param {{ ws, title, lines?: string[], from?: string, scope?: string, undo?: () => Promise<void>, undoKind?: string, undoData?: object, changes?: Array<object> }} entry
         */
        record({ undo, ...entry }) {
            ensureEventBindings();
            if (entry.undoKind === AI_VFS_TURN_UNDO_KIND && entry.undoData?.turnId) {
                const turnId = String(entry.undoData.turnId).trim();
                const nowIso = new Date().toISOString();
                const normalized = normalizeServerTurn({
                    turnId,
                    source: entry.ws === 'cli' ? 'cli' : (entry.ws === 'mcp' ? 'mcp' : 'workbench'),
                    status: entry.undone ? 'reverted' : 'finalized',
                    updatedAt: nowIso,
                    finalizedAt: nowIso,
                    changes: Array.isArray(entry.changes) ? entry.changes : [],
                    title: entry.title,
                    ws: entry.ws,
                    from: entry.from,
                    lines: entry.lines,
                });
                if (normalized) {
                    const id = turnEntryId(turnId);
                    serverTurns.set(turnId, normalized);
                    if (typeof undo === 'function') undos.set(id, undo);
                    notify();
                    return id;
                }
            }

            const id = `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
            const recordObj = sanitizeStateEntry({
                id,
                at: Date.now(),
                lines: [],
                from: i18n('Workbench'),
                undone: false,
                ...entry,
            });
            stateEntries = [recordObj, ...stateEntries.filter(e => e.id !== id)].slice(0, MAX_STATE_ENTRIES);
            if (typeof undo === 'function') undos.set(id, undo);
            notify();
            void enqueueStateWrite([id]);
            return id;
        },
        canUndo(rawId) {
            const entry = findEntryById(rawId);
            if (!entry || entry.undone) return false;
            if (inFlightUndos.has(entry.id) || inFlightUndos.has(rawId)) return false;
            return undos.has(entry.id) || hasPersistentUndo(entry);
        },
        isUndoing(rawId) {
            const entry = findEntryById(rawId);
            return inFlightUndos.has(rawId) || Boolean(entry && inFlightUndos.has(entry.id));
        },
        async undo(rawId) {
            const entry = findEntryById(rawId);
            const targetId = entry?.id || String(rawId || '').trim();
            if (inFlightUndos.has(targetId) || inFlightUndos.has(rawId)) return null;
            const fn = entry ? undos.get(entry.id) : null;
            if (!entry || entry.undone || (!fn && !hasPersistentUndo(entry))) {
                throw new Error(i18n('This change was made in an earlier session and can no longer be undone here'));
            }
            inFlightUndos.add(entry.id);
            notify();
            try {
                const result = fn
                    ? await fn()
                    : await handlers.get(entry.undoKind)(entry.undoData, entry);
                undos.delete(entry.id);

                if (entry.isServerTurn && entry.turnId) {
                    const prev = serverTurns.get(entry.turnId);
                    const revertedAt = new Date().toISOString();
                    if (prev) {
                        const allIds = prev.changes.map(c => c.resourceId).filter(Boolean);
                        serverTurns.set(entry.turnId, {
                            ...prev,
                            status: 'reverted',
                            updatedAt: revertedAt,
                            revertedAt,
                            revertedResourceIds: allIds.length > 0 ? allIds : prev.revertedResourceIds,
                        });
                    }
                    inFlightUndos.delete(entry.id);
                    notify();
                    return result ?? { restored: 0, skipped: 0 };
                }

                stateEntries = stateEntries.map(e => (
                    e.id === entry.id ? { ...e, undone: true, undoneAt: Date.now() } : e
                ));
                inFlightUndos.delete(entry.id);
                notify();
                await enqueueStateWrite([entry.id]);
                return result ?? { restored: 0, skipped: 0 };
            } catch (err) {
                inFlightUndos.delete(entry.id);
                notify();
                throw err;
            } finally {
                inFlightUndos.delete(entry.id);
            }
        },
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        destroy() {
            destroyed = true;
            unbindEvents();
            listeners.clear();
            undos.clear();
            inFlightUndos.clear();
        },
    };
}
