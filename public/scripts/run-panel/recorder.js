// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Listens to one or more run-panel stores (orchestrator, search-tools, sd, …)
// and keeps:
//   - a live copy of each store's current run, plus per-section start/end stamps
//   - a per-account server-backed history of finished runs in Luker's Global
//     State (`run_panel_history` index + per-run `run_panel_run_*` documents),
//     preserving full unbounded traces across browsers and devices without
//     touching browser localStorage.
//
// Runs are keyed internally by composite `${source}:${runId}` so independent
// stores whose counters both start at 1 never collide on lookup, stop,
// delete, or trace export.

import { i18n } from './dock-i18n.js';

export const RUN_HISTORY_NAMESPACE = 'run_panel_history';
export const RUN_BODY_PREFIX = 'run_panel_run_';
export const HISTORY_KEY = RUN_HISTORY_NAMESPACE;

const TERMINAL = new Set(['done', 'failed', 'aborted']);
const UNINITIALIZED = Symbol('uninitialized');

function defaultGetContext() {
    return globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
}

export function runKeyOf(source, runId) {
    return `${String(source || 'run')}:${String(runId ?? '')}`;
}

export function parseRunKey(target) {
    if (!target) return { source: '', runId: '', runKey: '' };
    if (typeof target === 'string') {
        const idx = target.indexOf(':');
        if (idx < 0) return { source: '', runId: target, runKey: target };
        return { source: target.slice(0, idx), runId: target.slice(idx + 1), runKey: target };
    }
    if (typeof target === 'object') {
        if (target.runKey && target.runId == null) {
            const parsed = parseRunKey(target.runKey);
            if (!parsed.source && target.source) {
                const source = String(target.source);
                return { source, runId: parsed.runId, runKey: runKeyOf(source, parsed.runId) };
            }
            return parsed;
        }
        const source = String(target.source || '');
        const runId = target.runId == null ? '' : String(target.runId);
        return { source, runId, runKey: source ? runKeyOf(source, runId) : runId };
    }
    return { source: '', runId: '', runKey: '' };
}

function hashPair(text) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export function runDocNamespace(runKey) {
    const raw = String(runKey || '').trim();
    const prefix = raw
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 28) || 'run';
    return `${RUN_BODY_PREFIX}${prefix}_${hashPair(raw)}`;
}

function safeJson(value) {
    if (value == null) return null;
    try { return JSON.parse(JSON.stringify(value)); } catch { return null; }
}

function cloneRun(run) {
    if (!run) return null;
    return {
        runId: run.runId,
        mode: run.mode,
        status: run.status,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        chatKey: run.chatKey,
        finalText: run.finalText == null ? null : String(run.finalText),
        error: run.error,
        tokensSpent: run.tokensSpent ? { ...run.tokensSpent } : null,
        quiet: Boolean(run.quiet),
        rounds: (run.rounds || []).map(round => ({
            id: round.id,
            label: round.label,
            status: round.status,
            startedAt: round.startedAt,
            endedAt: round.endedAt,
            sections: (round.sections || []).map(section => ({
                id: section.id,
                kind: section.kind,
                title: section.title,
                status: section.status,
                body: String(section.body ?? ''),
                meta: safeJson(section.meta),
            })),
        })),
    };
}

export function serializeRunTrace(run) {
    if (!run) return '';
    return JSON.stringify(run, (key, value) => (key === 'abortFn' || key === 'stopFn' ? undefined : value), 2);
}

function resolveAccountHandle(ctx) {
    if (!ctx || typeof ctx !== 'object') return null;
    const handle = typeof ctx.currentUser?.handle === 'string' ? ctx.currentUser.handle.trim() : '';
    if (handle) return handle;
    if (ctx.accountsEnabled === true) return null;
    if (ctx.settingsReady === true || ctx.accountsEnabled === false) return 'default';
    return null;
}

function normalizeRecordedRun(item) {
    if (!item || typeof item !== 'object') return null;
    if (item.runId == null || !item.source) return null;
    return {
        ...item,
        runKey: item.runKey || runKeyOf(item.source, item.runId),
    };
}

function isRunHistoryVfsMutation(mutations) {
    if (!Array.isArray(mutations)) return false;
    return mutations.some((m) => {
        const domain = String(m?.domain || '').trim().toLowerCase();
        const tgt = String(m?.target || '').trim();
        if (domain === 'global_state') {
            return tgt === RUN_HISTORY_NAMESPACE || tgt.startsWith(RUN_BODY_PREFIX);
        }
        if (domain === 'settings') {
            return tgt === `global-state:${RUN_HISTORY_NAMESPACE}` || tgt.startsWith(`global-state:${RUN_BODY_PREFIX}`);
        }
        return false;
    });
}

/**
 * @param {{
 *   getContext?: () => object | null,
 *   now?: () => number,
 *   wallNow?: () => number,
 *   getRunContext?: (source: string) => object,
 *   onError?: (error: { type: string, message: string, cause?: unknown }) => void,
 * }} [options]
 */
export function createRecorder({
    getContext = defaultGetContext,
    now = () => globalThis.performance?.now?.() ?? Date.now(),
    wallNow = () => Date.now(),
    getRunContext = () => ({}),
    onError = null,
} = {}) {
    const attached = new Map();
    const listeners = new Set();

    /** @type {Array<object>} */
    let history = [];
    /** @type {Map<string, string>} */
    const docNsByRunKey = new Map();
    /** @type {Set<string>} */
    const pendingUpsertKeys = new Set();
    /** @type {Set<string>} */
    const pendingDeleteKeys = new Set();

    let owner = UNINITIALIZED;
    let loadedForOwner = false;
    let storageError = null;
    let latest = null;
    let seq = 0;
    let notifyQueued = false;
    let writeChain = Promise.resolve();
    let refreshSeq = 0;
    let destroyed = false;

    const resolveCtx = () => (typeof getContext === 'function' ? getContext() : null);

    const isUnauthenticated = () => {
        const ctx = resolveCtx();
        if (!ctx) return false;
        return ctx.accountsEnabled === true && !resolveAccountHandle(ctx);
    };

    function syncOwnerBoundary() {
        const ctx = resolveCtx();
        if (isUnauthenticated()) {
            owner = UNINITIALIZED;
            loadedForOwner = false;
            history = [];
            docNsByRunKey.clear();
            pendingUpsertKeys.clear();
            pendingDeleteKeys.clear();
            storageError = null;
            return false;
        }
        const currentHandle = resolveAccountHandle(ctx);
        if (currentHandle !== owner) {
            owner = currentHandle;
            loadedForOwner = false;
            history = [];
            docNsByRunKey.clear();
            pendingUpsertKeys.clear();
            pendingDeleteKeys.clear();
            storageError = null;
        }
        return true;
    }

    function emit(kind, payload) {
        if (destroyed) return;
        for (const fn of [...listeners]) {
            try { fn(kind, payload); } catch (err) { console.error('[run-panel/recorder] listener failed', err); }
        }
    }

    function reportError(type, cause) {
        const message = type === 'load'
            ? i18n('Run history could not be loaded from server.')
            : i18n('Run history could not be saved to server.');
        storageError = { type, message, cause };
        console.error('[run-panel/recorder]', message, cause);
        globalThis.toastr?.error?.(message);
        try { onError?.(storageError); } catch (err) { console.error('[run-panel/recorder] onError failed', err); }
        emit('error', storageError);
    }

    async function readBodiesForIndex(ctx, indexEntries) {
        const valid = indexEntries
            .filter(e => e && typeof e.runKey === 'string' && e.runKey)
            .map(e => ({
                runKey: e.runKey,
                docNs: typeof e.docNs === 'string' && e.docNs ? e.docNs : runDocNamespace(e.runKey),
            }));
        if (valid.length === 0) return [];

        const namespaces = valid.map(v => v.docNs);
        const bodyByNs = new Map();
        if (typeof ctx.getGlobalStateBatch === 'function') {
            const batch = await ctx.getGlobalStateBatch(namespaces);
            if (!batch || batch.ok !== true) {
                throw new Error(String(batch?.hint || batch?.reason || 'Batch Global State read failed'));
            }
            for (const [ns, entry] of batch.results.entries()) {
                if (entry && entry.ok === false) {
                    throw new Error(String(entry.hint || entry.reason || `Failed to read run body "${ns}"`));
                }
                if (entry?.ok && entry.state?.run) {
                    bodyByNs.set(ns, entry.state.run);
                }
            }
        } else if (typeof ctx.getGlobalState === 'function') {
            await Promise.all(namespaces.map(async (ns) => {
                const res = await ctx.getGlobalState(ns);
                if (!res || res.ok !== true) {
                    throw new Error(String(res?.hint || res?.reason || `Failed to read run body "${ns}"`));
                }
                if (res.state?.run) {
                    bodyByNs.set(ns, res.state.run);
                }
            }));
        }

        const out = [];
        for (const v of valid) {
            const run = normalizeRecordedRun(bodyByNs.get(v.docNs));
            if (run) {
                docNsByRunKey.set(run.runKey, v.docNs);
                out.push(run);
            }
        }
        return out;
    }

    async function refresh() {
        if (destroyed || !syncOwnerBoundary()) return [];
        const ctx = resolveCtx();
        if (typeof ctx?.getGlobalState !== 'function') {
            loadedForOwner = true;
            return history.slice();
        }
        const expectedOwner = owner;
        const seqId = ++refreshSeq;
        try {
            const indexRes = await ctx.getGlobalState(RUN_HISTORY_NAMESPACE);
            if (destroyed || seqId !== refreshSeq || owner !== expectedOwner) return history.slice();
            if (!indexRes || indexRes.ok !== true) {
                throw new Error(String(indexRes?.hint || indexRes?.reason || 'Failed to read run history index'));
            }
            const rawEntries = Array.isArray(indexRes.state?.entries) ? indexRes.state.entries : [];
            const remoteRuns = await readBodiesForIndex(ctx, rawEntries);
            if (destroyed || seqId !== refreshSeq || owner !== expectedOwner) return history.slice();

            const byKey = new Map();
            for (const item of remoteRuns) {
                if (!pendingDeleteKeys.has(item.runKey)) {
                    byKey.set(item.runKey, item);
                }
            }
            for (const item of history) {
                if (pendingUpsertKeys.has(item.runKey) && !pendingDeleteKeys.has(item.runKey)) {
                    byKey.set(item.runKey, item);
                }
            }
            history = [...byKey.values()].sort((a, b) => (Number(b.startedAtWall) || 0) - (Number(a.startedAtWall) || 0));
            loadedForOwner = true;
            storageError = null;
            emit('history');
            return history.slice();
        } catch (err) {
            if (destroyed || seqId !== refreshSeq) return history.slice();
            reportError('load', err);
            return history.slice();
        }
    }

    function enqueuePersistUpsert(snap, prevHistory) {
        const ctx = resolveCtx();
        if (typeof ctx?.updateGlobalState !== 'function') {
            return Promise.resolve(true);
        }
        const expectedOwner = owner;
        const runKey = snap.runKey;
        const docNs = docNsByRunKey.get(runKey) || runDocNamespace(runKey);
        docNsByRunKey.set(runKey, docNs);
        pendingUpsertKeys.add(runKey);
        pendingDeleteKeys.delete(runKey);

        const task = writeChain.then(async () => {
            if (destroyed || owner !== expectedOwner || isUnauthenticated()) return false;
            const liveCtx = resolveCtx();
            if (typeof liveCtx?.updateGlobalState !== 'function') return false;
            try {
                const bodyRes = await liveCtx.updateGlobalState(docNs, () => ({
                    version: 1,
                    run: snap,
                }));
                if (!bodyRes || bodyRes.ok !== true) {
                    throw new Error(String(bodyRes?.hint || bodyRes?.reason || 'Failed to save run trace body'));
                }
                const idxRes = await liveCtx.updateGlobalState(RUN_HISTORY_NAMESPACE, (current) => {
                    const existingEntries = Array.isArray(current?.entries) ? current.entries : [];
                    const filtered = existingEntries.filter(e => e && e.runKey !== runKey);
                    return {
                        version: 2,
                        entries: [
                            {
                                runKey,
                                docNs,
                                source: snap.source,
                                runId: snap.runId,
                                startedAtWall: snap.startedAtWall || Date.now(),
                            },
                            ...filtered,
                        ],
                    };
                });
                if (!idxRes || idxRes.ok !== true) {
                    throw new Error(String(idxRes?.hint || idxRes?.reason || 'Failed to save run history index'));
                }
                pendingUpsertKeys.delete(runKey);
                if (storageError) {
                    storageError = null;
                }
                return true;
            } catch (err) {
                pendingUpsertKeys.delete(runKey);
                if (owner === expectedOwner) {
                    history = prevHistory;
                }
                reportError('storage', err);
                return false;
            }
        });
        writeChain = task.catch(() => false);
        return task;
    }

    function enqueuePersistDelete(removedKeys, prevHistory) {
        const ctx = resolveCtx();
        if (typeof ctx?.updateGlobalState !== 'function') {
            return Promise.resolve(true);
        }
        const expectedOwner = owner;
        const removedSet = new Set(removedKeys);
        for (const k of removedKeys) {
            pendingDeleteKeys.add(k);
            pendingUpsertKeys.delete(k);
        }

        const task = writeChain.then(async () => {
            if (destroyed || owner !== expectedOwner || isUnauthenticated()) return false;
            const liveCtx = resolveCtx();
            if (typeof liveCtx?.updateGlobalState !== 'function') return false;
            try {
                const docNamespacesToDelete = new Set();
                for (const k of removedKeys) {
                    docNamespacesToDelete.add(docNsByRunKey.get(k) || runDocNamespace(k));
                }
                const idxRes = await liveCtx.updateGlobalState(RUN_HISTORY_NAMESPACE, (current) => {
                    const existingEntries = Array.isArray(current?.entries) ? current.entries : [];
                    for (const e of existingEntries) {
                        if (e && removedSet.has(e.runKey) && e.docNs) {
                            docNamespacesToDelete.add(e.docNs);
                        }
                    }
                    return {
                        version: 2,
                        entries: existingEntries.filter(e => e && !removedSet.has(e.runKey)),
                    };
                });
                if (!idxRes || idxRes.ok !== true) {
                    throw new Error(String(idxRes?.hint || idxRes?.reason || 'Failed to update run history index'));
                }
                if (typeof liveCtx.deleteGlobalState === 'function') {
                    await Promise.all([...docNamespacesToDelete].map(async (ns) => {
                        const delRes = await liveCtx.deleteGlobalState(ns);
                        if (delRes && delRes.ok === false) {
                            console.error(`[run-panel/recorder] Failed to delete run body "${ns}":`, delRes.hint || delRes.reason);
                        }
                    }));
                }
                for (const k of removedKeys) {
                    pendingDeleteKeys.delete(k);
                    docNsByRunKey.delete(k);
                }
                if (storageError) {
                    storageError = null;
                }
                return true;
            } catch (err) {
                for (const k of removedKeys) pendingDeleteKeys.delete(k);
                if (owner === expectedOwner) {
                    history = prevHistory;
                }
                reportError('storage', err);
                return false;
            }
        });
        writeChain = task.catch(() => false);
        return task;
    }

    function enqueuePersistClear(prevHistory) {
        const ctx = resolveCtx();
        if (typeof ctx?.updateGlobalState !== 'function' && typeof ctx?.deleteGlobalState !== 'function') {
            return Promise.resolve(true);
        }
        const expectedOwner = owner;
        const prevKeys = prevHistory.map(item => item.runKey);
        for (const k of prevKeys) {
            pendingDeleteKeys.add(k);
            pendingUpsertKeys.delete(k);
        }

        const task = writeChain.then(async () => {
            if (destroyed || owner !== expectedOwner || isUnauthenticated()) return false;
            const liveCtx = resolveCtx();
            try {
                const docNamespacesToDelete = new Set(prevKeys.map(k => docNsByRunKey.get(k) || runDocNamespace(k)));
                if (typeof liveCtx?.getGlobalState === 'function') {
                    const existingRes = await liveCtx.getGlobalState(RUN_HISTORY_NAMESPACE);
                    if (existingRes?.ok && Array.isArray(existingRes.state?.entries)) {
                        for (const e of existingRes.state.entries) {
                            if (e?.docNs) docNamespacesToDelete.add(e.docNs);
                        }
                    }
                }
                if (typeof liveCtx?.deleteGlobalState === 'function') {
                    const delIdx = await liveCtx.deleteGlobalState(RUN_HISTORY_NAMESPACE);
                    if (delIdx && delIdx.ok === false) {
                        throw new Error(String(delIdx.hint || delIdx.reason || 'Failed to delete run history index'));
                    }
                    await Promise.all([...docNamespacesToDelete].map(async (ns) => {
                        const delRes = await liveCtx.deleteGlobalState(ns);
                        if (delRes && delRes.ok === false) {
                            console.error(`[run-panel/recorder] Failed to delete run body "${ns}":`, delRes.hint || delRes.reason);
                        }
                    }));
                } else if (typeof liveCtx?.updateGlobalState === 'function') {
                    const clearRes = await liveCtx.updateGlobalState(RUN_HISTORY_NAMESPACE, () => ({
                        version: 2,
                        entries: [],
                    }));
                    if (!clearRes || clearRes.ok !== true) {
                        throw new Error(String(clearRes?.hint || clearRes?.reason || 'Failed to clear run history'));
                    }
                }
                for (const k of prevKeys) {
                    pendingDeleteKeys.delete(k);
                    docNsByRunKey.delete(k);
                }
                storageError = null;
                return true;
            } catch (err) {
                for (const k of prevKeys) pendingDeleteKeys.delete(k);
                if (owner === expectedOwner) {
                    history = prevHistory;
                }
                reportError('storage', err);
                return false;
            }
        });
        writeChain = task.catch(() => false);
        return task;
    }

    function runs() {
        if (!syncOwnerBoundary()) return [];
        if (!loadedForOwner) {
            const ctx = resolveCtx();
            if (typeof ctx?.getGlobalState === 'function') {
                loadedForOwner = true;
                void refresh();
            } else {
                loadedForOwner = true;
            }
        }
        return history;
    }

    function emitSoon() {
        if (notifyQueued) return;
        notifyQueued = true;
        const flushEmit = () => { notifyQueued = false; emit('update'); };
        if (globalThis.requestAnimationFrame) globalThis.requestAnimationFrame(flushEmit);
        else queueMicrotask(flushEmit);
    }

    function contextFor(source) {
        try { return getRunContext(source) || {}; } catch { return {}; }
    }

    function begin(entry, run, startedAtWall) {
        entry.current = {
            run,
            times: {},
            context: contextFor(entry.source),
            startedAtWall,
            finished: run?.status !== 'running',
            source: entry.source,
            seq: ++seq,
        };
        latest = entry.current;
    }

    function snapshot(current) {
        if (!current) return null;
        if (!current.run) return current.lastSnap || null;
        const snap = cloneRun(current.run);
        snap.times = JSON.parse(JSON.stringify(current.times));
        snap.startedAtWall = current.startedAtWall;
        snap.now = now();
        snap.source = current.source;
        snap.runKey = runKeyOf(current.source, snap.runId);
        snap.chatId = String(current.context.chatId || '');
        snap.chatLabel = String(current.context.chatLabel || '');
        snap.floor = Number(current.context.floor) || 0;
        snap.presetName = String(current.context.presetName || '');
        current.lastSnap = snap;
        return snap;
    }

    function finalize(current) {
        if (!current || current.finished) return;
        const snap = snapshot(current);
        current.finished = true;
        if (!snap || !syncOwnerBoundary()) return;
        const prevHistory = history.slice();
        history = [snap, ...history.filter(item => runKeyOf(item.source, item.runId) !== snap.runKey)];
        void enqueuePersistUpsert(snap, prevHistory);
    }

    function onEvent(entry, event) {
        const run = entry.store.getCurrentRun?.() || null;
        const current = entry.current;
        const stamp = (field) => {
            if (!current) return;
            const key = `${event.roundId}/${event.sectionId}`;
            const times = current.times[key] || (current.times[key] = {});
            if (field === 'start' && times.start != null) return;
            times[field] = now();
        };
        switch (event?.type) {
            case 'run_started':
                begin(entry, run, wallNow());
                emit('start', entry.source);
                return;
            case 'section_ensured':
                stamp('start');
                break;
            case 'section_status':
                if (TERMINAL.has(event.status)) stamp('end');
                break;
            case 'run_finished':
                if (current && run && current.run === run && !current.finished) {
                    finalize(current);
                    emit('finish', entry.source);
                }
                return;
            case 'run_cleared':
                if (current) {
                    finalize(current);
                    current.run = null;
                    current.cleared = true;
                }
                emit('clear', entry.source);
                return;
            default:
                break;
        }
        if (current && run && current.run !== run) current.run = run;
        emitSoon();
    }

    const running = () => [...attached.values()].map(entry => entry.current).filter(c => c?.run?.status === 'running');
    const currentSnapshots = () => [...attached.values()]
        .map(entry => entry.current)
        .filter(Boolean)
        .sort((a, b) => b.seq - a.seq)
        .map(c => snapshot(c))
        .filter(Boolean);

    let boundCtx = null;
    let onVfsMutated = null;
    function ensureEventBindings() {
        const ctx = resolveCtx();
        if (!ctx?.eventSource || boundCtx === ctx) return;
        unbindEvents();
        boundCtx = ctx;
        const vfsEvent = ctx.eventTypes?.VFS_MUTATED;
        if (vfsEvent) {
            onVfsMutated = (payload) => {
                if (destroyed) return;
                if (isRunHistoryVfsMutation(payload?.mutations)) {
                    void refresh();
                }
            };
            ctx.eventSource.on(vfsEvent, onVfsMutated);
        }
    }
    function unbindEvents() {
        if (!boundCtx?.eventSource || !onVfsMutated) return;
        const vfsEvent = boundCtx.eventTypes?.VFS_MUTATED;
        if (vfsEvent) {
            boundCtx.eventSource.removeListener?.(vfsEvent, onVfsMutated)
                ?? boundCtx.eventSource.off?.(vfsEvent, onVfsMutated);
        }
        boundCtx = null;
        onVfsMutated = null;
    }

    ensureEventBindings();

    return {
        attach(store, source = 'run') {
            if (!store?.subscribe || attached.has(store)) return;
            ensureEventBindings();
            const entry = { store, source: String(source || 'run'), current: null, unsubscribe: null };
            attached.set(store, entry);
            entry.unsubscribe = store.subscribe(event => onEvent(entry, event));
            const run = store.getCurrentRun?.();
            if (run) begin(entry, run, wallNow() - Math.max(0, now() - (run.startedAt || now())));
        },
        detach() {
            destroyed = true;
            unbindEvents();
            for (const entry of attached.values()) entry.unsubscribe?.();
            attached.clear();
        },
        hasSource: (source) => [...attached.values()].some(entry => entry.source === source),
        current: () => snapshot(latest),
        currents: currentSnapshots,
        getRun(target) {
            const { source, runId, runKey } = parseRunKey(target);
            if (!runKey) return null;
            const match = (item) => {
                if (source) return runKeyOf(item.source, item.runId) === runKey;
                return String(item.runId) === runId;
            };
            return currentSnapshots().find(match) || runs().find(match) || null;
        },
        isRunning: () => running().length > 0,
        stop(target) {
            const { source, runId, runKey } = parseRunKey(target);
            const live = running().sort((a, b) => b.seq - a.seq).find((current) => {
                if (!target) return true;
                if (source) return runKeyOf(current.source, current.run.runId) === runKey;
                return String(current.run.runId) === runId;
            });
            const fn = live?.run?.stopFn || live?.run?.abortFn;
            if (typeof fn !== 'function') return false;
            fn();
            return true;
        },
        history: () => runs().slice(),
        refresh,
        flush: () => writeChain,
        getStorageError: () => storageError,
        removeRun(target) {
            if (!syncOwnerBoundary()) return;
            const { source, runId, runKey } = parseRunKey(target);
            if (!runKey) return;
            const existing = runs();
            const prevHistory = existing.slice();
            const removed = [];
            history = existing.filter((item) => {
                const hit = source
                    ? runKeyOf(item.source, item.runId) === runKey
                    : String(item.runId) === runId;
                if (hit) removed.push(item.runKey);
                return !hit;
            });
            if (removed.length > 0) {
                emit('history');
                void enqueuePersistDelete(removed, prevHistory);
            }
        },
        removeWhere(predicate) {
            if (!syncOwnerBoundary()) return;
            const existing = runs();
            const prevHistory = existing.slice();
            const removed = [];
            history = existing.filter((item) => {
                if (predicate(item)) {
                    removed.push(item.runKey);
                    return false;
                }
                return true;
            });
            if (removed.length > 0) {
                emit('history');
                void enqueuePersistDelete(removed, prevHistory);
            }
        },
        clearHistory() {
            if (!syncOwnerBoundary()) return;
            const prevHistory = runs().slice();
            storageError = null;
            history = [];
            emit('history');
            void enqueuePersistClear(prevHistory);
        },
        serializeRunTrace(target) {
            const run = target && typeof target === 'object' && Array.isArray(target.rounds)
                ? target
                : this.getRun(target);
            return serializeRunTrace(run);
        },
        subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
    };
}
