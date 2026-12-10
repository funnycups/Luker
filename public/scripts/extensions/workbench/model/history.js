// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Change history: everything the workbench wrote to Luker, newest first. Undo
// functions passed as closures live only in memory; entries recorded with a
// serializable `undoKind` + `undoData` are undone through a handler registered
// for that kind, so they stay undoable after a page reload.
// Persisted list: 'workbench.history.v1' in the storage the caller passes,
// which is scoped to the signed-in account.

import { i18n } from '../i18n.js';

const KEY = 'workbench.history.v1';
// cap-ok: downstream browser localStorage (~5 MiB per-origin UTF-16 quota shared across all account keys); bounds synchronous JSON serialization growth ahead of QuotaExceededError eviction.
const MAX_HISTORY_ENTRIES = 100;

function isQuotaError(err) {
    return Boolean(
        err?.name === 'QuotaExceededError'
        || err?.name === 'NS_ERROR_DOM_QUOTA_REACHED'
        || err?.code === 22
        || err?.code === 1014
        || /quota/i.test(String(err?.message || '')),
    );
}

/**
 * @param {{ getItem: Function, setItem: Function, removeItem?: Function } | null} [storage]
 * @param {{ onError?: (error: { type: string, message: string, cause?: unknown }) => void, undoHandlers?: Record<string, (data: any, entry: object) => Promise<any>> }} [options]
 */
export function createHistory(storage = null, { onError = null, undoHandlers = null } = {}) {
    const handlers = new Map(Object.entries(undoHandlers && typeof undoHandlers === 'object' ? undoHandlers : {})
        .filter(([, fn]) => typeof fn === 'function'));
    const undos = new Map();
    const inFlightUndos = new Set();
    const listeners = new Set();
    let list = [];
    let storageError = null;

    function reportError(type, cause) {
        const message = type === 'parse'
            ? i18n('Change history could not be loaded (stored data is corrupted). Existing data was preserved.')
            : type === 'quota'
                ? i18n('Change history could not be saved (storage quota exceeded).')
                : i18n('Change history could not be saved.');
        storageError = { type, message, cause };
        console.error('[workbench/history]', message, cause);
        globalThis.toastr?.error?.(message);
        try { onError?.(storageError); } catch (err) { console.error('[workbench/history] onError failed', err); }
    }

    const readFromStorage = ({ silent = false } = {}) => {
        const raw = storage?.getItem?.(KEY);
        if (raw == null || raw === '') return null;
        try {
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) {
                if (!silent) reportError('parse', new TypeError('Change history JSON is not an array'));
                return null;
            }
            return parsed;
        } catch (err) {
            if (!silent) reportError('parse', err);
            return null;
        }
    };

    const initial = readFromStorage({ silent: false });
    let storageConfirmedReadable = Boolean(initial);
    if (initial) list = initial.slice(0, MAX_HISTORY_ENTRIES);

    const refreshFromStorage = ({ fromEvent = false } = {}) => {
        if (storageError?.type === 'parse') return;
        const raw = storage?.getItem?.(KEY);
        if (raw == null || raw === '') {
            if (fromEvent || storageConfirmedReadable) {
                list = [];
                storageConfirmedReadable = false;
            }
            return;
        }
        const fresh = readFromStorage({ silent: true });
        if (fresh) {
            list = fresh.slice(0, MAX_HISTORY_ENTRIES);
            storageConfirmedReadable = true;
        }
    };

    const hasPersistentUndo = (entry) => {
        if (!entry?.undoKind || !entry.undoData || !handlers.has(entry.undoKind)) return false;
        if (Array.isArray(entry.undoData.records) && entry.undoData.records.length === 0) return false;
        return true;
    };

    const notify = () => {
        for (const fn of [...listeners]) {
            try { fn(); } catch (err) { console.error('[workbench/history] listener failed', err); }
        }
    };

    const save = () => {
        if (storageError?.type === 'parse') {
            reportError('parse', storageError.cause);
            notify();
            return false;
        }
        if (list.length > MAX_HISTORY_ENTRIES) {
            list = list.slice(0, MAX_HISTORY_ENTRIES);
        }
        try {
            storage?.setItem?.(KEY, JSON.stringify(list));
            try {
                const echoed = storage?.getItem?.(KEY);
                if (echoed != null && echoed !== '') storageConfirmedReadable = true;
            } catch { /* ignore */ }
            if (storageError?.type === 'quota' || storageError?.type === 'storage') {
                storageError = null;
            }
            notify();
            return true;
        } catch (err) {
            if (isQuotaError(err) && list.length > 1) {
                // 配额满时优先丢弃最旧的已撤回或最旧条目，确保最新改动记录能落盘
                const trimmed = list.slice();
                while (trimmed.length > 1) {
                    const dropIdx = trimmed.findLastIndex?.(e => e.undone);
                    trimmed.splice(dropIdx >= 0 ? dropIdx : trimmed.length - 1, 1);
                    try {
                        storage?.setItem?.(KEY, JSON.stringify(trimmed));
                        list = trimmed;
                        if (storageError?.type === 'quota' || storageError?.type === 'storage') {
                            storageError = null;
                        }
                        notify();
                        return true;
                    } catch (retryErr) {
                        if (!isQuotaError(retryErr)) break;
                    }
                }
            }
            reportError(isQuotaError(err) ? 'quota' : 'storage', err);
            notify();
            return false;
        }
    };

    function matchesAccountStorageKey(evKey) {
        if (evKey == null) return true;
        const k = String(evKey);
        if (typeof storage?.getHandle === 'function') {
            const handle = storage.getHandle();
            return Boolean(handle) && k === `${KEY}::${handle}`;
        }
        return k === KEY;
    }

    const onWindowStorage = (ev) => {
        if (!matchesAccountStorageKey(ev?.key)) return;
        refreshFromStorage({ fromEvent: true });
        notify();
    };

    if (typeof globalThis.addEventListener === 'function') {
        globalThis.addEventListener('storage', onWindowStorage);
    }

    return {
        list: () => list.slice(),
        getStorageError: () => storageError,
        /**
         * @param {{ ws, title, lines?: string[], from?: string, scope?: string, undo?: () => Promise<void> }} entry
         */
        record({ undo, ...entry }) {
            refreshFromStorage();
            const id = `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
            list = [{ id, at: Date.now(), lines: [], from: i18n('AI chat'), undone: false, ...entry }, ...list].slice(0, MAX_HISTORY_ENTRIES);
            if (typeof undo === 'function') undos.set(id, undo);
            save();
            return id;
        },
        canUndo(id) {
            if (inFlightUndos.has(id)) return false;
            const entry = list.find(e => e.id === id);
            if (!entry || entry.undone) return false;
            return undos.has(id) || hasPersistentUndo(entry);
        },
        isUndoing: (id) => inFlightUndos.has(id),
        async undo(id) {
            if (inFlightUndos.has(id)) return null;
            refreshFromStorage();
            const entry = list.find(e => e.id === id);
            const fn = undos.get(id);
            if (!entry || entry.undone || (!fn && !hasPersistentUndo(entry))) {
                throw new Error(i18n('This change was made in an earlier session and can no longer be undone here'));
            }
            inFlightUndos.add(id);
            notify();
            try {
                const result = fn
                    ? await fn()
                    : await handlers.get(entry.undoKind)(entry.undoData, entry);
                undos.delete(id);
                refreshFromStorage();
                list = list.map(e => (e.id === id ? { ...e, undone: true, undoneAt: Date.now() } : e));
                inFlightUndos.delete(id);
                save();
                return result ?? { restored: 0, skipped: 0 };
            } catch (err) {
                inFlightUndos.delete(id);
                notify();
                throw err;
            } finally {
                inFlightUndos.delete(id);
            }
        },
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        destroy() {
            if (typeof globalThis.removeEventListener === 'function') {
                globalThis.removeEventListener('storage', onWindowStorage);
            }
            listeners.clear();
            undos.clear();
            inFlightUndos.clear();
        },
    };
}
