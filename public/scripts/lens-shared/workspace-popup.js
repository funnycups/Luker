// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Opens an extension's workspace (the same `{ id, title, mount }` object it
// registers with the Workbench through `registerWorkspace`) in a full-window
// overlay. Used by native settings links when the Workbench extension is
// disabled, so complex views (memory graph, orchestration inspector, image
// studio) stay reachable. Provides the small host surface workspaces use:
// toast, isCompact, getUiMode ('advanced'), collapse (closes), refreshBadges.

import { h } from './util.js';
import { ensureDialogStyles } from './ui.js';
import { loadPrefs } from './prefs.js';
import {
    cleanupPopupChildOverlays,
    hasOpenPopupChildOverlay,
    isAnyNativePopupOpen,
} from '../lib/popup-dialog.js';
import { shouldBlockEscapeClose } from '../lib/code-editor-core.js';

const STYLE_ID = 'luker-lens-workspace-popup-css';
const t = (text) => globalThis.Luker?.getContext?.()?.translate?.(text) ?? String(text ?? '');

/** @type {Map<string, () => void>} */
const activePopups = new Map();

/** @type {Array<{ id: string, root: HTMLElement, close: () => void }>} */
const openWorkspacePopups = [];

function ensureStyles(doc) {
    ensureDialogStyles(doc);
    if (doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.lw-ws-popup { position: fixed; inset: 0; z-index: 9990; display: flex; flex-direction: column; background: var(--lw-bg); color: var(--lw-text); font-family: var(--lw-font); }
.lw-ws-popup-bar { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 0 8px 0 14px; border-bottom: 1px solid var(--lw-border); background: var(--lw-surface); }
.lw-ws-popup-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; font-size: 13px; }
.lw-ws-popup-close { width: 30px; height: 30px; border: 0; border-radius: var(--lw-r-sm); background: transparent; color: var(--lw-muted); font-size: 18px; cursor: pointer; }
.lw-ws-popup-close:hover { background: var(--lw-hover); color: var(--lw-text); }
.lw-ws-popup-body { position: relative; flex: 1 1 auto; min-height: 0; overflow: auto; }
`;
    doc.head.appendChild(style);
}

function resolveTheme() {
    const pref = loadPrefs().theme;
    if (pref === 'light' || pref === 'dark') return pref;
    return globalThis.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function closeAllWorkspacePopups() {
    for (const entry of [...openWorkspacePopups].reverse()) {
        entry.close();
    }
    activePopups.clear();
    openWorkspacePopups.length = 0;
}

/**
 * @param {{ id: string, title?: string, mount: (container: HTMLElement, ctx: object) => any }} workspace
 * @param {{ opts?: object, title?: string }} [options]
 * @returns {{ close: () => void } | null}
 */
export function openWorkspaceInPopup(workspace, { opts = null, title = '' } = {}) {
    const doc = globalThis.document;
    if (!doc?.body || typeof workspace?.mount !== 'function') return null;
    ensureStyles(doc);

    const wsId = String(workspace.id ?? '');
    const prevClose = activePopups.get(wsId);
    if (typeof prevClose === 'function') {
        prevClose();
    }

    const body = h('div', { class: 'lw-ws-popup-body' });
    const hostCtx = globalThis.Luker?.getContext?.() ?? null;
    const settingsUpdatedEvent = hostCtx?.eventTypes?.SETTINGS_UPDATED || hostCtx?.event_types?.SETTINGS_UPDATED;
    const hostEventSource = hostCtx?.eventSource;
    let instance = null;
    let closed = false;
    const onSettingsUpdated = () => {
        if (closed) return;
        instance?.onSnapshot?.();
    };
    const close = () => {
        if (closed) return;
        closed = true;
        const stackIdx = openWorkspacePopups.indexOf(stackEntry);
        if (stackIdx !== -1) {
            openWorkspacePopups.splice(stackIdx, 1);
        }
        if (activePopups.get(wsId) === close) {
            activePopups.delete(wsId);
        }
        doc.removeEventListener('keydown', onKey, true);
        if (settingsUpdatedEvent && hostEventSource) {
            if (typeof hostEventSource.off === 'function') {
                hostEventSource.off(settingsUpdatedEvent, onSettingsUpdated);
            } else if (typeof hostEventSource.removeListener === 'function') {
                hostEventSource.removeListener(settingsUpdatedEvent, onSettingsUpdated);
            }
        }
        cleanupPopupChildOverlays(root);
        try {
            instance?.destroy?.();
        } catch (err) {
            console.warn('[lens-shared/workspace-popup] destroy failed', err);
        }
        root.remove();
    };
    const isTopmostWorkspace = () => (
        openWorkspacePopups.length > 0
        && openWorkspacePopups[openWorkspacePopups.length - 1] === stackEntry
    );
    const hasBlockingModalOverlay = () => Boolean(
        isAnyNativePopupOpen()
        || globalThis.Luker?.getContext?.()?.Popup?.util?.isPopupOpen?.()
        || doc.querySelector('.lw-dialog-backdrop')
        || doc.querySelector('dialog[open]:not([closing])'),
    );
    const onKey = (event) => {
        if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
        if (!isTopmostWorkspace()) return;
        if (hasBlockingModalOverlay()) return;
        if (shouldBlockEscapeClose(event.target) || hasOpenPopupChildOverlay(root, doc)) return;
        if (instance?.onEscape?.()) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        close();
    };
    const root = h('div', {
        class: 'lw-surface lw-ws-popup',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title || workspace.title || wsId,
        dataset: { workspace: wsId, theme: resolveTheme() },
    },
    h('div', { class: 'lw-ws-popup-bar' },
        h('span', { class: 'lw-ws-popup-title', text: title || workspace.title || wsId }),
        h('button', { type: 'button', class: 'lw-ws-popup-close', title: t('Close'), 'aria-label': t('Close'), onClick: close }, '×')),
    body);
    const stackEntry = { id: wsId, root, close };
    openWorkspacePopups.push(stackEntry);
    activePopups.set(wsId, close);
    doc.body.appendChild(root);
    doc.addEventListener('keydown', onKey, true);
    if (settingsUpdatedEvent && hostEventSource?.on) {
        hostEventSource.on(settingsUpdatedEvent, onSettingsUpdated);
    }

    const hostApp = {
        toast: (msg, { error = false } = {}) => {
            if (error) globalThis.toastr?.error?.(String(msg));
            else globalThis.toastr?.success?.(String(msg));
        },
        notify: (msg, opts2 = {}) => hostApp.toast(msg, opts2),
        isCompact: () => (globalThis.innerWidth || 1024) < 720,
        getUiMode: () => 'advanced',
        setUiMode: () => {},
        refreshBadges: () => {},
        collapse: close,
    };
    try {
        instance = workspace.mount(body, { app: hostApp, opts: opts || {} });
        instance?.show?.(opts || {});
    } catch (err) {
        console.error('[lens-shared/workspace-popup] mount failed', err);
        globalThis.toastr?.error?.(String(err?.message || err));
        close();
        return null;
    }
    return { close };
}
