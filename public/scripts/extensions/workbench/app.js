// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench shell: the floating window, the left rail and page/workspace
// switching, shared state (snapshot, settings), toasts, and live refresh.

import { resolvePublicAssetUrl } from '../../lib/asset-url.js';
import { cleanupPopupChildOverlays, hasOpenPopupChildOverlay } from '../../lib/popup-dialog.js';
import {
    formatNotificationBody,
    isPageForeground,
    NATIVE_BACKGROUND_EVENT,
    readGlobalNotificationSettings,
    sendSystemNotification,
} from '../../lib/system-notification.js';
import { i18n, i18nFormat, translate } from './i18n.js';
import { h, put, clear, debounce, formatTokens, scrollChildIntoView } from '../../lens-shared/util.js';
import { emptyState } from '../../lens-shared/ui.js';
import { icon } from './icons.js';
import { resolveText } from '../../lens-shared/settings-schema/core.js';
import { button, dot, simpleNavBar } from './ui/components.js';
import { createWindow } from './ui/window.js';
import { loadPrefs, savePrefs } from '../../lens-shared/prefs.js';
import {
    AI_VFS_TURN_UNDO_KIND,
    createAiVfsTurnUndoHandler,
    createHistory,
} from './model/history.js';
import { createConfigBackupManager } from './model/config-backups.js';
import { openPresetPackModal as mountPresetPackModal } from './presets/preset-pack-modal.js';
import { defaultRegistry } from './registry.js';
import { createLukerSource } from './source-luker.js';
import { createHomePage } from './pages/home.js';
import { createSimpleHomePage } from './pages/simple-home.js';
import { createAskPage } from './pages/ask.js';
import { createHistoryPage } from './pages/history.js';
import { createApiSettingsPage } from './pages/api-settings.js';
import { createSettingsPage } from './pages/settings.js';
import { createPluginSettingsPage } from './pages/plugin-settings.js';
import { getModule, listAiSlots, writeAiSlot } from './model/modules.js';
import {
    DEFAULT_RECOMMENDED_BUNDLE_ID,
    WORKBENCH_MODULES_UNDO_KIND,
    applyQuickModuleChange,
    applySimplePresetBundle,
    createWorkbenchModulesUndoHandler,
    formatModuleChangeLines,
} from './simple-presets.js';

const WORKBENCH_CSS_ID = 'luker-workbench-style-css';

const SIMPLE_PAGE = { id: 'simple', label: () => i18n('Quick Setup'), iconName: 'home' };
const SIMPLE_NAV_TABS = new Set(['simple', 'ask', 'hist', 'api']);

const CORE_PAGES = [
    { id: 'home', label: () => i18n('Overview'), iconName: 'home' },
    { id: 'ask', label: () => translate('AI Assistant', 'wb_ai_assistant'), iconName: 'ask' },
    { id: 'hist', label: () => i18n('Change history'), iconName: 'history' },
];

const API_PAGE = { id: 'api', label: () => i18n('API & Presets'), fullLabel: () => i18n('API & Feature Presets'), iconName: 'plug' };
const FOOTER_PAGE = { id: 'settings', label: () => i18n('Settings'), iconName: 'gear' };
const PLUGINS_PAGE = { id: 'plugins', label: () => i18n('Extensions'), fullLabel: () => i18n('Extension settings'), iconName: 'list' };

export function ensureWorkbenchStyles(doc = globalThis.document, onLoad = null) {
    if (!doc?.head) return;
    let wbLink = doc.getElementById(WORKBENCH_CSS_ID) || doc.querySelector('link[href*="workbench/style.css"]');
    if (!wbLink) {
        wbLink = doc.createElement('link');
        wbLink.id = WORKBENCH_CSS_ID;
        wbLink.rel = 'stylesheet';
        wbLink.href = resolvePublicAssetUrl('scripts/extensions/workbench/style.css');
        doc.head.appendChild(wbLink);
    }
    if (typeof onLoad === 'function' && wbLink && !wbLink.sheet) {
        wbLink.addEventListener('load', () => onLoad(), { once: true });
    }
}

function detectTheme() {
    return globalThis.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

const DEFAULT_PAGE_FACTORIES = {
    simple: createSimpleHomePage,
    home: createHomePage,
    ask: createAskPage,
    hist: createHistoryPage,
    api: createApiSettingsPage,
    settings: createSettingsPage,
    plugins: createPluginSettingsPage,
};

function createPlaceholderPage(def) {
    const label = typeof def.label === 'function' ? def.label() : String(def.label || def.id);
    return {
        el: h('div', { class: 'wb-page' }, emptyState(def.iconName || 'mark', label, i18n('Not available yet'), null, { renderIcon: icon })),
    };
}

/**
 * @param {{ source?: object, registry?: object, pages?: Record<string, (app: object) => object>, container?: HTMLElement, onClose?: () => void, startCollapsed?: boolean }} [options]
 */
export function mountWorkbench({
    source = null,
    registry = defaultRegistry,
    pages: pageFactories = null,
    container = document.body,
    onClose = null,
    startCollapsed = false,
} = {}) {
    ensureWorkbenchStyles(container?.ownerDocument || document);
    const activeSource = source || createLukerSource(registry);
    const prefs = loadPrefs();
    let theme = prefs.theme === 'light' || prefs.theme === 'dark' ? prefs.theme : detectTheme();
    const isKnownCore = (id) => id === SIMPLE_PAGE.id || id === API_PAGE.id || id === PLUGINS_PAGE.id || CORE_PAGES.some(p => p.id === id) || id === FOOTER_PAGE.id;
    const normalizedPrefPage = prefs.page === 'ai' ? 'ask' : prefs.page;
    let lastAdvancedTab = normalizedPrefPage && normalizedPrefPage !== SIMPLE_PAGE.id && isKnownCore(normalizedPrefPage) ? normalizedPrefPage : 'home';
    let activeTab = registry.getUiMode() === 'simple' ? SIMPLE_PAGE.id : lastAdvancedTab;
    let snapshot = null;
    let settings = activeSource.readSettings?.() || {};
    let suggestions = [];
    let loadError = '';
    let destroyed = false;
    let toastTimer = 0;
    let shown = !startCollapsed;
    let dirtyWhileCollapsed = startCollapsed;
    let current = null;
    let chrome = 'full';
    let returnTo = null;
    let focusedWsHint = '';
    let focusedExplicitWs = '';
    let explicitDisabledWs = '';
    let moreOpen = false;
    let preserveReturnToOnce = false;
    let lastRailSignature = '';
    let lastSimpleNavSignature = '';
    let lastScrolledActiveTab = '';
    let railScrollRaf = 0;
    const nodeIconIds = new WeakMap();
    let nextNodeIconId = 1;

    function iconSignature(value) {
        if (value instanceof Node) {
            let id = nodeIconIds.get(value);
            if (!id) {
                id = nextNodeIconId++;
                nodeIconIds.set(value, id);
            }
            return `node:${id}`;
        }
        return String(value || 'mark');
    }

    function cancelRailScrollRaf() {
        if (!railScrollRaf) return;
        globalThis.cancelAnimationFrame?.(railScrollRaf);
        railScrollRaf = 0;
    }

    function resolvePillVisible() {
        if (settings?.entryMode === 'topbar' || settings?.entryMode === 'pill' || settings?.entryMode === 'menu') {
            return settings.entryMode === 'pill';
        }
        if (typeof settings?.pill === 'boolean') return settings.pill;
        return registry.getEntryMode() === 'pill';
    }

    function restoreNativeDrawer(drawerIconId) {
        if (typeof document === 'undefined' || !drawerIconId) return;
        const iconEl = document.getElementById(String(drawerIconId));
        if (!iconEl) return;
        const drawer = iconEl.closest('.drawer');
        const content = drawer?.querySelector('.drawer-content');
        const alreadyOpen = Boolean(content?.classList.contains('openDrawer')) || iconEl.classList.contains('openIcon');
        if (!alreadyOpen) {
            iconEl.click();
        }
    }

    function closeFloatingDialogs() {
        if (activePresetPackModal) {
            const modalToClose = activePresetPackModal;
            activePresetPackModal = null;
            modalToClose.close?.();
        }
        const doc = container?.ownerDocument || globalThis.document;
        if (!doc?.querySelectorAll) return;
        for (const dlg of doc.querySelectorAll('dialog.wb-help-dialog, dialog.wb-fp-url-dialog')) {
            if (typeof dlg.__wbCancelImport === 'function') {
                try {
                    dlg.__wbCancelImport();
                    continue;
                } catch { /* ignore */ }
            }
            try {
                if (typeof dlg.close === 'function' && dlg.open) dlg.close();
            } catch { /* ignore */ }
            dlg.remove();
        }
        for (const pp of doc.querySelectorAll('[data-wb-preset-pack-modal="true"]')) {
            if (typeof pp.__lwDismiss === 'function') {
                pp.__lwDismiss();
            } else {
                pp.remove();
            }
        }
        for (const bd of doc.querySelectorAll('.lw-dialog-backdrop[data-from-workbench="true"]')) {
            if (typeof bd.__lwDismiss === 'function') {
                bd.__lwDismiss();
            } else {
                bd.remove();
            }
        }
        if (win?.layer) {
            for (const bd of win.layer.querySelectorAll('.lw-dialog-backdrop')) {
                if (typeof bd.__lwDismiss === 'function') {
                    bd.__lwDismiss();
                } else {
                    bd.remove();
                }
            }
        }
    }

    function handleReturn(explicitRet = returnTo) {
        const ret = explicitRet;
        returnTo = null;
        syncTitlebar();
        if (ret?.page || ret?.ws) {
            const targetPage = registry.getUiMode() === 'advanced' && ret.page === SIMPLE_PAGE.id
                ? (lastAdvancedTab || 'home')
                : ret.page;
            void app.open({
                ...(targetPage ? { page: targetPage } : {}),
                ...(ret.ws ? { ws: ret.ws } : {}),
                chrome: ret.chrome || 'full',
                ...(ret.opts && typeof ret.opts === 'object' ? ret.opts : {}),
            });
            return;
        }
        if (!ret?.keepOpen) {
            win.collapse();
        }
        if (typeof ret?.onReturn === 'function') {
            try {
                ret.onReturn();
            } catch (err) {
                console.error('[workbench] returnTo.onReturn failed:', err);
            }
        } else if (ret?.drawerIconId) {
            restoreNativeDrawer(ret.drawerIconId);
        }
    }

    const NOTICE_DISPLAY_MS = 10000;
    const activeNotices = new Map();
    const pendingNotices = new Map();
    let noticeSeq = 0;
    let toast = null;

    const win = createWindow({
        title: i18n('Workbench'),
        theme: () => theme,
        defaultSize: () => settings.defaultSize || 'small',
        onThemeToggle: () => { theme = theme === 'dark' ? 'light' : 'dark'; savePrefs({ theme }); },
        startCollapsed,
        pillVisible: () => resolvePillVisible(),
        hasActiveOverlay: () => activeNotices.size > 0 || Boolean(toast && !toast.hidden),
        uiMode: () => registry.getUiMode(),
        onUiModeChange: (next) => {
            void app.setUiMode(next).catch((err) => {
                showToast(String(err?.message || err), { error: true });
            });
        },
        onExpand: () => {
            if (!shown) {
                shown = true;
                showPage();
            } else {
                current?.show?.();
            }
            paintRail({ scrollActive: true });
            dirtyWhileCollapsed = false;
            load();
        },
        onLayout: (info) => {
            current?.onLayout?.(info);
        },
        onCollapse: () => {
            cleanupPopupChildOverlays(win.layer);
            closeFloatingDialogs();
            current?.hide?.();
            for (const p of Object.values(corePages)) p.onCollapse?.();
            const dirtyList = dirtyWorkspaces();
            if (dirtyList.length > 0) {
                const first = dirtyList[0];
                const msg = dirtyList.length === 1
                    ? i18nFormat('"${0}" has unsaved changes', first.title)
                    : i18nFormat('${0} workspaces have unsaved changes', dirtyList.length);
                showToast(msg, {
                    warn: true,
                    action: i18n('Reopen to save'),
                    onAction: () => { void app.open({ ws: first.id }); },
                });
            }
        },
    });

    const simpleNavHost = h('div', { class: 'wb-sh-nav-bar', hidden: true });
    const rail = h('nav', { class: 'wb-rail', role: 'tablist', 'aria-label': i18n('Workbench') });
    const main = h('main', { class: 'wb-main' });
    put(win.body, simpleNavHost, rail, main);
    toast = h('div', { class: 'wb-toast', role: 'status', 'aria-live': 'polite', hidden: true });
    const toastStack = h('div', { class: 'wb-toast-stack', role: 'region', 'aria-label': i18n('Background notifications') }, toast);
    put(win.layer, toastStack);

    function dismissBackgroundNotification(rawId) {
        const id = String(rawId || '').trim();
        if (!id) return;
        pendingNotices.delete(id);
        const active = activeNotices.get(id);
        if (!active) return;
        clearTimeout(active.timer);
        active.el.remove();
        activeNotices.delete(id);
    }

    function renderNoticeCard(entry) {
        if (destroyed) return;
        const prev = activeNotices.get(entry.id);
        if (prev) {
            clearTimeout(prev.timer);
            prev.el.remove();
            activeNotices.delete(entry.id);
        }
        const openBtn = typeof entry.onOpen === 'function'
            ? h('button', {
                type: 'button',
                class: 'wb-toast-btn wb-notice-open',
                dataset: { wbNoticeAction: 'open' },
                onClick: () => {
                    dismissBackgroundNotification(entry.id);
                    try {
                        entry.onOpen();
                    } catch (err) {
                        console.error('[workbench] background notice onOpen failed:', err);
                    }
                },
            }, icon('eye', { size: 13 }), h('span', { text: entry.actionLabel || i18n('View') }))
            : null;
        const closeBtn = h('button', {
            type: 'button',
            class: 'wb-notice-close',
            dataset: { wbNoticeAction: 'dismiss' },
            'aria-label': i18n('Dismiss'),
            title: i18n('Dismiss'),
            onClick: () => dismissBackgroundNotification(entry.id),
        }, icon('x', { size: 13 }));
        const subText = entry.statusText && entry.statusText !== entry.title ? entry.statusText : '';
        const card = h('div', {
            class: `wb-notice ${entry.error ? 'is-error' : ''}`.trim(),
            role: entry.error ? 'alert' : 'status',
            'aria-live': entry.error ? 'assertive' : 'polite',
            dataset: { noticeId: entry.id, ...(entry.kind ? { noticeKind: entry.kind } : {}) },
        },
        icon(entry.error ? 'alert' : 'check', { size: 15, className: 'wb-notice-icon' }),
        h('div', { class: 'wb-notice-main' },
            entry.title ? h('div', { class: 'wb-notice-title', text: entry.title }) : null,
            subText ? h('div', { class: 'wb-notice-sub', text: subText }) : null),
        h('div', { class: 'wb-notice-acts' }, openBtn, closeBtn));

        toastStack.insertBefore(card, toast);
        const timer = setTimeout(() => {
            dismissBackgroundNotification(entry.id);
        }, NOTICE_DISPLAY_MS);
        activeNotices.set(entry.id, { el: card, timer });
        win.refresh({ immediate: true });
    }

    const hostDocForNotices = container?.ownerDocument || globalThis.document;
    const hostWinForNotices = hostDocForNotices?.defaultView || globalThis.window;

    function flushPendingNotices() {
        if (destroyed || pendingNotices.size === 0) return;
        if (!isPageForeground(hostDocForNotices)) return;
        const queued = [...pendingNotices.values()];
        pendingNotices.clear();
        for (const entry of queued) {
            renderNoticeCard(entry);
        }
    }

    hostDocForNotices?.addEventListener?.('visibilitychange', flushPendingNotices);
    hostDocForNotices?.addEventListener?.(NATIVE_BACKGROUND_EVENT, flushPendingNotices);
    hostWinForNotices?.addEventListener?.('focus', flushPendingNotices);

    function notifyBackgroundResult(payload = {}) {
        if (destroyed || !payload || typeof payload !== 'object') {
            return { inApp: 'skipped', system: { sent: false, channel: 'none' } };
        }
        const id = String(payload.id || '').trim() || `wb_notice_${++noticeSeq}`;
        const title = String(payload.title || i18n('Workbench')).trim();
        const statusText = String(payload.statusText || '').trim();
        const previewText = String(payload.previewText || '').trim();
        const error = Boolean(payload.error);
        const inView = Boolean(payload.inView);
        const onOpen = typeof payload.onOpen === 'function' ? payload.onOpen : null;
        const actionLabel = String(payload.actionLabel || '').trim();
        const kind = String(payload.kind || '').trim();
        const tag = String(payload.tag || `luker-workbench-${id}`).trim();

        const doc = win.layer.ownerDocument || hostDocForNotices;
        const hostWin = doc?.defaultView || hostWinForNotices;
        const pageForeground = isPageForeground(doc);

        let inApp = 'skipped';
        if (!inView) {
            const entry = { id, kind, title, statusText, error, onOpen, actionLabel };
            if (pageForeground) {
                pendingNotices.delete(id);
                renderNoticeCard(entry);
                inApp = 'shown';
            } else {
                dismissBackgroundNotification(id);
                pendingNotices.set(id, entry);
                inApp = 'deferred';
            }
        }

        let system = { sent: false, channel: 'none' };
        const globalNotif = app.globalNotificationSettings();
        const systemAllowed = Boolean(globalNotif?.enabled && settings?.backgroundSystemNotification !== false);
        if (!pageForeground && systemAllowed) {
            const body = formatNotificationBody({
                statusText: statusText || title,
                previewText,
                detailMode: globalNotif.detailMode,
            });
            system = sendSystemNotification({
                title,
                body,
                tag,
                win: hostWin,
                onClick: () => {
                    dismissBackgroundNotification(id);
                    onOpen?.();
                },
            });
        }

        return { inApp, system };
    }

    function refreshSurface({ reload = true } = {}) {
        const fresh = activeSource.readSettings?.();
        if (fresh && typeof fresh === 'object') settings = fresh;
        computeSuggestions();
        paintRail();
        paintSimpleNav();
        syncTitlebar();
        win.refresh();
        for (const p of Object.values(corePages)) p.onRegistryUpdate?.();
        if (reload) {
            if (!win.isCollapsed()) void load();
            else dirtyWhileCollapsed = true;
        }
    }

    const liveContext = () => activeSource.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
    const backups = createConfigBackupManager({ getContext: liveContext, registry });
    let activePresetPackModal = null;
    let presetPackModalSeq = 0;
    const history = createHistory({
        getContext: liveContext,
        undoHandlers: {
            [WORKBENCH_MODULES_UNDO_KIND]: createWorkbenchModulesUndoHandler({
                getContext: liveContext,
                getRegistry: () => registry,
                onRestored: () => refreshSurface({ reload: false }),
            }),
            [AI_VFS_TURN_UNDO_KIND]: createAiVfsTurnUndoHandler({
                getContext: liveContext,
                onReverted: () => refreshSurface({ reload: true }),
            }),
        },
    });
    const workspaceViews = new Map();
    const mountingWorkspaces = new Set();
    let exclusiveWriteBusy = false;
    const writeBusyListeners = new Set();
    function notifyWriteBusy() {
        for (const fn of [...writeBusyListeners]) {
            try { fn(exclusiveWriteBusy); } catch (err) { console.error('[workbench] writeBusy listener failed:', err); }
        }
    }

    async function runGuardedWrite(fn, busyFallback = null) {
        const run = await app.runExclusiveWrite(fn);
        if (run.busy) {
            showToast(i18n('Another change is in progress — please wait a moment'), { warn: true });
            return busyFallback;
        }
        return run.value;
    }

    async function runExclusiveApiWrite(fn) {
        const run = await app.runExclusiveWrite(fn);
        if (run.busy) {
            return { ok: false, busy: true, error: i18n('Another change is in progress — please wait a moment') };
        }
        return run.value;
    }

    const app = {
        source: activeSource,
        registry,
        history,
        backups,
        sessions: activeSource.createSessions?.() ?? null,
        openPresetPackModal: async (opts = {}) => {
            const openSeq = ++presetPackModalSeq;
            if (activePresetPackModal) {
                const prev = activePresetPackModal;
                activePresetPackModal = null;
                prev.close?.();
            }
            const host = !win.isCollapsed() && win.layer?.isConnected
                ? win.layer
                : (container?.ownerDocument?.body || document.body);
            let modalHandle = null;
            const handle = await mountPresetPackModal({
                host,
                ctx: liveContext(),
                registry,
                backups,
                history,
                runExclusiveWrite: (fn) => app.runExclusiveWrite(fn),
                toast: (msg, toastOpts) => showToast(msg, toastOpts),
                reload: () => {
                    computeSuggestions();
                    paintRail();
                    paintSimpleNav();
                    corePages.simple?.onRegistryUpdate?.();
                    corePages.hist?.onRegistryUpdate?.();
                    void load();
                },
                onMount: (mounted) => {
                    modalHandle = mounted;
                    if (destroyed || openSeq !== presetPackModalSeq) {
                        mounted.close?.();
                        return;
                    }
                    activePresetPackModal = mounted;
                },
                onClose: () => {
                    if (activePresetPackModal === modalHandle) {
                        activePresetPackModal = null;
                    }
                },
                ...(opts && typeof opts === 'object' ? opts : {}),
            });
            return handle;
        },
        isWriteBusy: () => exclusiveWriteBusy,
        subscribeWriteBusy(fn) {
            if (typeof fn !== 'function') return () => {};
            writeBusyListeners.add(fn);
            return () => writeBusyListeners.delete(fn);
        },
        async runExclusiveWrite(fn) {
            if (exclusiveWriteBusy) return { busy: true, value: null };
            exclusiveWriteBusy = true;
            notifyWriteBusy();
            try {
                const value = await fn();
                return { busy: false, value };
            } finally {
                exclusiveWriteBusy = false;
                notifyWriteBusy();
            }
        },
        refreshBadges() {
            computeSuggestions();
            paintRail();
            corePages.home?.onSnapshot?.();
            corePages.simple?.onSnapshot?.();
        },
        layer: win.layer,
        snapshot: () => snapshot,
        settings: () => settings,
        suggestions: () => suggestions,
        loadError: () => loadError,
        isCompact: () => win.isCompact(),
        isOpen: () => !win.isCollapsed(),
        uiMode: () => registry.getUiMode(),
        setUiMode: async (mode) => {
            const nextMode = await registry.setUiMode(mode, activeSource.getContext?.() ?? null);
            settings = { ...settings, uiMode: nextMode };
            return nextMode;
        },
        entryMode: () => registry.getEntryMode(),
        setEntryMode: (mode) => {
            const nextMode = registry.setEntryMode(mode);
            settings = { ...settings, entryMode: nextMode, pill: nextMode === 'pill' };
            win.refresh();
            return nextMode;
        },
        quickFeatures: () => activeSource.listQuickFeatures?.() || [],
        toggleQuickFeature: (id, enabled) => runGuardedWrite(
            async () => (await activeSource.toggleQuickFeature?.(id, enabled)) ?? false,
            false,
        ),
        /** Quick-tier status of every feature declared via registerSettings, keyed by declaration id. */
        describeModules: () => activeSource.describeModules?.() || {},
        /** Switches one feature to a tier (and/or facet) with durable history undo. */
        applyModuleTier: (id, tierId = undefined, facets = null) => runGuardedWrite(async () => {
            const def = getModule(id, registry);
            if (!def?.quickTiers) {
                return (await activeSource.applyModuleTier?.(id, tierId, facets)) ?? false;
            }
            const liveCtx = activeSource.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
            const res = await applyQuickModuleChange(id, { tier: tierId, facets }, liveCtx, registry);
            let historyId = '';
            if (res.changes.length > 0) {
                const title = resolveText(def.quickTiers.label || def.title);
                historyId = history.record({
                    ws: 'simple',
                    title: i18nFormat('Feature · ${0}', title),
                    lines: formatModuleChangeLines(res.changes, registry),
                    from: i18n('Quick Setup'),
                    undoKind: WORKBENCH_MODULES_UNDO_KIND,
                    undoData: {
                        moduleId: id,
                        changes: res.changes,
                    },
                });
                await history.flush?.();
            }
            computeSuggestions();
            paintRail();
            paintSimpleNav();
            corePages.simple?.onRegistryUpdate?.();
            corePages.hist?.onRegistryUpdate?.();
            void load();
            return { ...res, historyId };
        }, false),
        /** Applies one of the 6 scenario bundles with durable history undo. */
        applySimplePreset: (bundleId) => runGuardedWrite(async () => {
            const liveCtx = activeSource.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
            if (typeof liveCtx?.getGlobalState === 'function' && typeof liveCtx?.updateGlobalState === 'function') {
                try {
                    await backups.createAuto('auto-bundle', i18nFormat('Before applying scenario "${0}"', bundleId));
                } catch (backupErr) {
                    showToast(i18nFormat('Auto-backup skipped: ${0}', backupErr?.message || backupErr), { warn: true });
                }
            }
            const res = await applySimplePresetBundle(bundleId, liveCtx, registry);
            let historyId = '';
            if (res.changes.length > 0) {
                historyId = history.record({
                    ws: 'simple',
                    title: i18nFormat('Scenario · ${0}', i18n(res.bundle.titleKey)),
                    lines: formatModuleChangeLines(res.changes, registry),
                    from: i18n('Quick Setup'),
                    undoKind: WORKBENCH_MODULES_UNDO_KIND,
                    undoData: {
                        bundleId: res.bundleId,
                        changes: res.changes,
                    },
                });
                await history.flush?.();
            }
            computeSuggestions();
            paintRail();
            paintSimpleNav();
            corePages.simple?.onRegistryUpdate?.();
            corePages.hist?.onRegistryUpdate?.();
            void load();
            return { ...res, historyId };
        }, null),
        /** Restores the recommended "Long story memory" bundle with durable undo. */
        restoreRecommended: () => app.applySimplePreset(DEFAULT_RECOMMENDED_BUNDLE_ID),
        moduleAlerts: (id) => activeSource.moduleAlerts?.(id) || [],
        /** Declarations with quick tiers, in display order. */
        quickModules: () => registry.getSettingsDefs({ withQuickTiers: true }),
        /** Every registered settings declaration (extension settings page). */
        settingsDefs: () => registry.getSettingsDefs(),
        readSimpleControls: () => activeSource.readSimpleControls?.() || {},
        setFunctionCalling: (enabled) => activeSource.setFunctionCalling?.(enabled) ?? false,
        hasEnabledRunPanelProducer: () => activeSource.hasEnabledRunPanelProducer?.() ?? false,
        openConnectionManager: () => {
            win.collapse();
            return activeSource.openConnectionManagerDrawer?.() ?? false;
        },
        openPlugDrawer: (mode = 'chat', profileId = '') => {
            win.collapse();
            return activeSource.openPlugDrawer?.(mode, profileId) ?? activeSource.openConnectionManagerDrawer?.(mode) ?? false;
        },
        openSecretManager: (secretKey = null) => activeSource.openSecretManager?.(secretKey) ?? Promise.resolve(false),
        listSavedSecrets: (secretKey) => activeSource.listSavedSecrets?.(secretKey) || [],
        openUserSettingsNotifications: () => {
            win.collapse();
            return activeSource.openUserSettingsNotifications?.() ?? false;
        },
        globalNotificationSettings: () => activeSource.readGlobalNotificationSettings?.() ?? readGlobalNotificationSettings(liveContext()),
        readApiState: () => activeSource.readApiState?.() ?? {
            available: false,
            selectedProfileId: '',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
            profiles: [],
            embedProfiles: [],
            rerankProfiles: [],
        },
        getQuickProviderCatalog: (mode) => activeSource.getQuickProviderCatalog?.(mode) ?? [],
        listModelsForDraft: (spec, opts) => activeSource.listModelsForDraft?.(spec, opts)
            ?? Promise.resolve({ ok: false, code: 'unavailable', message: 'Connection Manager is not available yet' }),
        listOpenAIPresetNames: () => activeSource.listOpenAIPresetNames?.() ?? [],
        saveOpenAIPreset: (name, preset, opts) => runExclusiveApiWrite(async () => {
            if (typeof activeSource.saveOpenAIPreset !== 'function') {
                throw new Error(i18n('OpenAI preset manager is unavailable.'));
            }
            return activeSource.saveOpenAIPreset(name, preset, { ...(opts && typeof opts === 'object' ? opts : {}), select: false });
        }),
        selectMainApiProfile: (id) => runExclusiveApiWrite(async () => {
            if (typeof activeSource.selectMainApiProfile !== 'function') {
                return { ok: false, error: i18n('Connection Manager is not available yet') };
            }
            return activeSource.selectMainApiProfile(id);
        }),
        setAuxiliaryApiConfig: (cfg) => runExclusiveApiWrite(async () => {
            if (typeof activeSource.setAuxiliaryApiConfig !== 'function') {
                return { ok: false, error: i18n('Connection Manager is not available yet') };
            }
            return activeSource.setAuxiliaryApiConfig(cfg);
        }),
        createQuickApiProfile: (spec) => runExclusiveApiWrite(async () => {
            if (typeof activeSource.createQuickApiProfile !== 'function') {
                return { ok: false, error: i18n('Connection Manager is not available yet') };
            }
            return activeSource.createQuickApiProfile(spec);
        }),
        updateQuickApiProfile: (spec) => runExclusiveApiWrite(async () => {
            if (typeof activeSource.updateQuickApiProfile !== 'function') {
                return { ok: false, error: i18n('Connection Manager is not available yet') };
            }
            return activeSource.updateQuickApiProfile(spec);
        }),
        deleteApiProfile: (target) => runExclusiveApiWrite(async () => {
            if (typeof activeSource.deleteApiProfile !== 'function') {
                return { ok: false, error: i18n('Connection Manager is not available yet') };
            }
            return activeSource.deleteApiProfile(target);
        }),
        listAiSlots: () => activeSource.listAiSlots?.() ?? listAiSlots(registry),
        writeAiSlot: (slotId, part, val) => runExclusiveApiWrite(async () => {
            if (typeof activeSource.writeAiSlot === 'function') {
                return activeSource.writeAiSlot(slotId, part, val);
            }
            return writeAiSlot(slotId, part, val, registry);
        }),
        updateWorkbenchDefaultAi: (patch = {}) => runExclusiveApiWrite(async () => {
            const next = JSON.parse(JSON.stringify(settings || {}));
            next.ai = next.ai && typeof next.ai === 'object' ? next.ai : {};
            next.ai.default = next.ai.default && typeof next.ai.default === 'object' ? next.ai.default : {};
            if (Object.hasOwn(patch, 'connection') && patch.connection !== undefined) {
                next.ai.default.connection = String(patch.connection || '').trim();
            }
            if (Object.hasOwn(patch, 'preset') && patch.preset !== undefined) {
                next.ai.default.preset = String(patch.preset || '').trim();
            }
            const wrote = activeSource.writeSettings ? await activeSource.writeSettings(next) : true;
            if (wrote === false || wrote?.ok === false) {
                return { ok: false, error: String(wrote?.error || i18n('Failed to save Workbench AI setting')) };
            }
            settings = next;
            computeSuggestions();
            paintRail();
            syncTitlebar();
            win.refresh();
            return { ok: true };
        }),
        hasPage: (id) => Boolean(corePages[id]),
        workspaces: (opts = {}) => registry.getWorkspaces({ enabledOnly: true, ...opts }),
        askProviders: (opts = {}) => registry.getAskProviders({ enabledOnly: true, ...opts }),
        suggestRuleProviders: (opts = {}) => registry.getSuggestRuleProviders({ enabledOnly: true, ...opts }),
        agentTools: () => registry.getAgentTools?.() || [],
        listAgentTools: () => registry.listAgentTools?.() || [],
        go(rawId, opts = {}) {
            const id = rawId === 'ai' ? 'ask' : rawId;
            const keepRet = preserveReturnToOnce;
            preserveReturnToOnce = false;
            const prevTab = activeTab;
            if (!keepRet && prevTab !== id) {
                returnTo = null;
                if (id !== `ws:${explicitDisabledWs}`) {
                    explicitDisabledWs = '';
                }
                if (chrome === 'focused' && !id.startsWith('ws:') && id !== 'ask') {
                    chrome = 'full';
                    focusedExplicitWs = '';
                }
            }
            if (prevTab !== id && prevTab.startsWith('ws:')) {
                const prevId = prevTab.slice(3);
                const prevEntry = workspaceViews.get(prevId);
                if (Number(prevEntry?.unsavedCount?.() || 0) > 0) {
                    const wsDef = registry.getWorkspaces({ enabledOnly: false }).find(w => w.id === prevId);
                    const wsTitle = wsDef?.title || prevId;
                    showToast(i18nFormat('"${0}" has unsaved changes', wsTitle), {
                        warn: true,
                        action: i18n('Return to save'),
                        onAction: () => { void app.go(prevTab, { ws: prevId }); },
                    });
                }
            }
            activeTab = id;
            if (opts?.ws) focusedWsHint = String(opts.ws);
            if (registry.getUiMode() === 'advanced' && id !== 'simple' && isKnownCore(id)) {
                lastAdvancedTab = id;
                savePrefs({ page: id });
            }
            paintRail({ scrollActive: true });
            syncTitlebar();
            return showPage(opts);
        },
        open(opts = {}) {
            const target = resolveNavigationTarget(opts);
            const uiMode = registry.getUiMode();
            const hasExplicitChrome = opts?.chrome === 'focused' || opts?.chrome === 'full';
            const nextChrome = hasExplicitChrome
                ? opts.chrome
                : (uiMode === 'simple' && !SIMPLE_NAV_TABS.has(target) ? 'focused' : 'full');
            chrome = nextChrome;
            returnTo = opts && Object.hasOwn(opts, 'returnTo') ? (opts.returnTo || null) : null;
            const reqPage = opts?.page ? String(opts.page) : '';
            const targetWs = target.startsWith('ws:') ? target.slice(3) : '';
            const isExplicitWs = Boolean(targetWs && (!reqPage || reqPage.startsWith('ws:')));
            focusedWsHint = opts?.ws ? String(opts.ws) : '';
            focusedExplicitWs = nextChrome === 'focused' && isExplicitWs ? targetWs : '';
            const isTargetEnabled = targetWs
                ? registry.getWorkspaces({ enabledOnly: true }).some(w => w.id === targetWs)
                : false;
            explicitDisabledWs = isExplicitWs && !isTargetEnabled ? targetWs : '';
            if (win.isCollapsed()) {
                shown = true;
                win.expand();
            }
            preserveReturnToOnce = true;
            const res = app.go(target, opts);
            if (res && typeof res.then === 'function') {
                return res.then(value => value ?? { opened: true });
            }
            return res ?? { opened: true };
        },
        saveSettings(next) {
            const prevUiMode = registry.getUiMode();
            const prevEntryMode = registry.getEntryMode();
            settings = next;
            activeSource.writeSettings?.(next);
            if (next?.uiMode && next.uiMode !== prevUiMode) {
                void registry.setUiMode(next.uiMode, activeSource.getContext?.() ?? null).catch((err) => {
                    showToast(String(err?.message || err), { error: true });
                });
            }
            if (next?.entryMode && next.entryMode !== prevEntryMode) {
                registry.setEntryMode(next.entryMode);
            }
            computeSuggestions();
            paintRail();
            syncTitlebar();
            win.refresh();
        },
        toast: showToast,
        notifyBackgroundResult,
        dismissBackgroundNotification,
        refresh: () => refreshSurface({ reload: true }),
        reload: () => load(),
        collapse: () => win.collapse(),
        setWindowSize: (mode) => win.setMaximised(mode === 'large'),
        resetWindowPosition: () => win.resetPosition(),
    };

    const buildCorePage = (def) => {
        const factory = pageFactories?.[def.id] ?? DEFAULT_PAGE_FACTORIES[def.id];
        return typeof factory === 'function' ? factory(app) : createPlaceholderPage(def);
    };

    const corePages = {
        simple: buildCorePage(SIMPLE_PAGE),
        home: buildCorePage(CORE_PAGES[0]),
        ask: buildCorePage(CORE_PAGES[1]),
        hist: buildCorePage(CORE_PAGES[2]),
        api: buildCorePage(API_PAGE),
        settings: buildCorePage(FOOTER_PAGE),
        plugins: buildCorePage(PLUGINS_PAGE),
    };

    function resolveNavigationTarget(opts = {}) {
        const rawPage = opts?.page ? String(opts.page) : '';
        const reqPage = rawPage === 'ai' ? 'ask' : rawPage;
        const reqWs = opts?.ws ? String(opts.ws) : '';
        if (reqPage && isKnownCore(reqPage)) return reqPage;
        if (reqPage && reqPage.startsWith('ws:')) return reqPage;
        if (reqWs && registry.getWorkspaces({ enabledOnly: false }).some(w => w.id === reqWs)) {
            return `ws:${reqWs}`;
        }
        return activeTab;
    }

    function paintSimpleNav() {
        const mode = registry.getUiMode();
        const show = mode === 'simple' && chrome === 'full';
        const nextHidden = !show;
        if (simpleNavHost.hidden !== nextHidden) simpleNavHost.hidden = nextHidden;
        if (!show) return;
        const sig = `${activeTab}\0${i18n('Quick Setup')}\0${translate('AI Assistant', 'wb_ai_assistant')}\0${i18n('Change history')}\0${i18n('API & Presets')}\0${i18n('Advanced mode')}`;
        if (sig === lastSimpleNavSignature && simpleNavHost.childNodes.length > 0) return;
        clear(simpleNavHost);
        put(simpleNavHost, simpleNavBar({
            activeTab,
            onSelectTab: (tabId) => app.go(tabId),
            onSwitchAdvanced: () => {
                void app.setUiMode('advanced').catch((err) => {
                    showToast(String(err?.message || err), { error: true });
                });
            },
        }));
        lastSimpleNavSignature = sig;
    }

    function syncTitlebar() {
        const mode = registry.getUiMode();
        win.setChrome(chrome);
        win.setSimpleShell(mode === 'simple');
        win.setUiMode(mode);
        paintSimpleNav();
        const activeReturnTo = returnTo || (mode === 'simple' && chrome === 'focused'
            ? { label: i18n('Back'), page: SIMPLE_PAGE.id, chrome: 'full' }
            : null);
        win.setReturnTo(activeReturnTo
            ? { label: activeReturnTo.label || i18n('Back'), onReturn: () => handleReturn(activeReturnTo) }
            : null);
        if (chrome !== 'focused') {
            win.setTitle(i18n('Workbench'));
            win.setFocusedActions(null);
            return;
        }
        const expandLabel = i18n('Expand workbench');
        const expandBtn = button(expandLabel, () => {
            chrome = 'full';
            focusedExplicitWs = '';
            syncTitlebar();
            paintRail();
        }, {
            iconName: 'panelLeft',
            className: 'is-ghost is-sm wb-focused-btn',
            title: expandLabel,
            ariaLabel: expandLabel,
        });

        if (activeTab.startsWith('ws:')) {
            const wsId = activeTab.slice(3);
            const wsDef = registry.getWorkspaces({ enabledOnly: false }).find(w => w.id === wsId);
            win.setTitle(wsDef?.title || wsId);
            const aiLabel = translate('AI Assistant', 'wb_ai_assistant');
            const acts = [
                button(aiLabel, () => {
                    void app.open({
                        page: 'ask',
                        ws: wsId,
                        chrome: 'focused',
                        returnTo: returnTo || {
                            label: i18nFormat('Back to ${0}', wsDef?.title || wsId),
                            onReturn: () => { void app.open({ ws: wsId, chrome: 'focused' }); },
                        },
                    });
                }, {
                    iconName: 'spark',
                    className: 'is-ghost is-sm wb-focused-btn',
                    title: aiLabel,
                    ariaLabel: aiLabel,
                }),
            ];
            if (mode !== 'simple') acts.push(expandBtn);
            win.setFocusedActions(acts);
            return;
        }
        if (activeTab === 'ask') {
            const wsDef = focusedWsHint
                ? registry.getWorkspaces({ enabledOnly: false }).find(w => w.id === focusedWsHint)
                : null;
            const hintLabels = {
                card: i18n('Character card'),
                world: i18n('World book'),
                preset: i18n('Preset'),
            };
            const label = wsDef?.title || hintLabels[focusedWsHint] || '';
            win.setTitle(label ? i18nFormat('AI Assistant · ${0}', label) : translate('AI Assistant', 'wb_ai_assistant'));
            win.setFocusedActions(mode === 'simple' ? null : [expandBtn]);
            return;
        }
        const coreDef = [SIMPLE_PAGE, ...CORE_PAGES, API_PAGE, PLUGINS_PAGE, FOOTER_PAGE].find(p => p.id === activeTab);
        win.setTitle(coreDef ? (coreDef.fullLabel ? coreDef.fullLabel() : coreDef.label()) : i18n('Workbench'));
        win.setFocusedActions(mode === 'simple' ? null : [expandBtn]);
    }

    function computeSuggestions() {
        if (typeof activeSource.runRules !== 'function') {
            suggestions = [];
            return;
        }
        suggestions = activeSource.runRules(snapshot || {}, {
            enabled: settings.rules,
            dismissed: settings.dismissed,
            providers: registry.getSuggestRuleProviders({ enabledOnly: true }),
        });
    }

    function dirtyWorkspaces() {
        const out = [];
        const allWs = registry.getWorkspaces({ enabledOnly: true });
        for (const ws of allWs) {
            const count = Number(workspaceViews.get(ws.id)?.unsavedCount?.() || 0);
            if (count > 0) {
                out.push({ id: ws.id, title: ws.title || ws.id, count });
            }
        }
        return out;
    }

    function railMoreFeatures(features = app.quickFeatures()) {
        if (!features.length) return null;
        return h('details', {
            class: 'wb-rail-more',
            open: moreOpen || null,
            onToggle: (e) => { moreOpen = e.target.open; },
        },
        h('summary', { class: 'wb-rail-more-sum' },
            icon('plus', { size: 13 }),
            h('span', { text: i18n('Enable more features') })),
        h('div', { class: 'wb-rail-more-list' }, features.map(f => h('label', { class: 'wb-rail-more-item', title: f.note },
            h('input', {
                type: 'checkbox',
                checked: f.enabled,
                onChange: (e) => {
                    const checked = Boolean(e.target.checked);
                    void Promise.resolve(app.toggleQuickFeature(f.id, checked)).finally(() => paintRail());
                },
            }),
            dot(f.tone),
            h('span', { class: 'wb-rail-more-name', text: f.label }),
            f.advanced ? h('span', { class: 'wb-rail-more-badge', text: i18n('Expert') }) : null))));
    }

    function paintRail({ scrollActive = false } = {}) {
        const enabledWorkspaces = registry.getWorkspaces({ enabledOnly: true });
        const quickFeatures = app.quickFeatures();
        const railSignature = [
            activeTab,
            ...CORE_PAGES.map(p => `${p.id}\0${p.label()}`),
            `${API_PAGE.id}\0${API_PAGE.label()}`,
            `${PLUGINS_PAGE.id}\0${PLUGINS_PAGE.label()}`,
            `${FOOTER_PAGE.id}\0${FOOTER_PAGE.label()}`,
            ...enabledWorkspaces.map((ws) => {
                const unsaved = Number(workspaceViews.get(ws.id)?.unsavedCount?.() || 0);
                return `${ws.id}\0${ws.title || ''}\0${iconSignature(ws.icon)}\0${ws.badge ?? ''}\0${unsaved}`;
            }),
            ...quickFeatures.map(f => `${f.id}\0${f.label}\0${Boolean(f.enabled)}\0${Boolean(f.advanced)}`),
        ].join('\x01');

        if (railSignature !== lastRailSignature || rail.childNodes.length === 0) {
            const prevRailScrollLeft = rail.scrollLeft;
            clear(rail);
            const coreTab = (def) => h('button', {
                type: 'button',
                role: 'tab',
                class: 'wb-tab',
                'aria-selected': String(activeTab === def.id),
                title: def.fullLabel ? def.fullLabel() : def.label(),
                onClick: () => app.go(def.id),
            },
            icon(def.iconName),
            h('span', { class: 'wb-tab-label', text: def.label() }));

            const wsTab = (ws) => {
                const tabId = `ws:${ws.id}`;
                const unsaved = Number(workspaceViews.get(ws.id)?.unsavedCount?.() || 0);
                return h('button', {
                    type: 'button',
                    role: 'tab',
                    class: `wb-tab ${unsaved > 0 ? 'is-dirty' : ''}`.trim(),
                    'aria-selected': String(activeTab === tabId),
                    title: unsaved > 0 ? i18nFormat('"${0}" has unsaved changes', ws.title || ws.id) : null,
                    onClick: () => app.go(tabId, { ws: ws.id }),
                },
                ws.icon instanceof Node ? ws.icon.cloneNode(true) : icon(ws.icon || 'mark'),
                h('span', { class: 'wb-tab-label', text: ws.title || ws.id }),
                unsaved > 0
                    ? h('span', { class: 'wb-tab-dirty', title: i18n('Unsaved changes'), text: String(unsaved) })
                    : (ws.badge ? h('span', { class: 'wb-tab-count', text: String(ws.badge) }) : null));
            };

            put(
                rail,
                CORE_PAGES.map(coreTab),
                enabledWorkspaces.length ? h('div', { class: 'wb-rail-sep', 'aria-hidden': 'true' }) : null,
                enabledWorkspaces.length ? h('div', { class: 'wb-rail-sec', text: i18n('Enabled features') }) : null,
                enabledWorkspaces.map(wsTab),
                h('div', { class: 'wb-rail-foot' }, railMoreFeatures(quickFeatures), coreTab(API_PAGE), coreTab(PLUGINS_PAGE), coreTab(FOOTER_PAGE)),
            );
            rail.scrollLeft = prevRailScrollLeft;
            lastRailSignature = railSignature;
        }
        if (win.isCompact() && (scrollActive || activeTab !== lastScrolledActiveTab)) {
            lastScrolledActiveTab = activeTab;
            cancelRailScrollRaf();
            if (typeof globalThis.requestAnimationFrame === 'function') {
                railScrollRaf = globalThis.requestAnimationFrame(() => {
                    railScrollRaf = 0;
                    if (destroyed) return;
                    scrollChildIntoView(rail, rail.querySelector('[aria-selected="true"]'), { inline: 'center' });
                });
            }
        }
        paintPill();
    }

    let lastPillSignature = '';
    function paintPill() {
        const todo = suggestions.length;
        const dirtyList = dirtyWorkspaces();
        const totalUnsaved = dirtyList.reduce((acc, item) => acc + item.count, 0);
        const tokenLabel = snapshot?.budget ? formatTokens(snapshot.budget.total) : '—';
        const promptLabel = i18n('Prompt ');
        const suffixLabel = totalUnsaved > 0
            ? `u:${i18n('Unsaved')}`
            : (todo ? `t:${todo}:${i18n(' to do')}` : '');
        const sig = `${promptLabel}\0${tokenLabel}\0${suffixLabel}`;
        if (sig === lastPillSignature && win.pill?.childNodes?.length > 0) return;
        lastPillSignature = sig;
        if (win.pill) {
            const hasUnsaved = totalUnsaved > 0;
            if (win.pill.classList.contains('has-unsaved') !== hasUnsaved) {
                win.pill.classList.toggle('has-unsaved', hasUnsaved);
            }
        }
        win.setPill(
            h('span', null, promptLabel, h('b', { text: tokenLabel })),
            totalUnsaved > 0
                ? h('span', { class: 'wb-pill-unsaved' }, '· ', h('b', { text: i18n('Unsaved') }))
                : (todo ? h('span', { class: 'wb-pill-todo' }, '· ', h('b', { text: String(todo) }), i18n(' to do')) : null),
        );
    }

    function unmountWorkspace(wsId) {
        const entry = workspaceViews.get(wsId);
        if (!entry) return;
        workspaceViews.delete(wsId);
        try {
            if (typeof entry.instance === 'function') entry.instance();
            else entry.instance?.destroy?.();
        } catch (err) {
            console.error('[workbench] workspace unmount failed:', wsId, err);
        }
        entry.el.remove();
    }

    function getOrMountWorkspace(ws, opts = {}) {
        const existing = workspaceViews.get(ws.id);
        if (existing) {
            if (typeof existing.instance === 'object' && existing.instance) {
                existing.instance.update?.(opts);
            }
            return existing;
        }
        const host = h('div', { class: 'wb-page wb-ws-host', dataset: { workspace: ws.id } });
        let instance = null;
        if (typeof ws.mount === 'function') {
            mountingWorkspaces.add(ws.id);
            try {
                instance = ws.mount(host, { app, opts });
            } finally {
                mountingWorkspaces.delete(ws.id);
            }
        }
        const view = {
            el: host,
            mount: ws.mount,
            flush: Boolean(ws.flush),
            instance,
            show: (showOpts) => {
                if (typeof instance === 'object' && instance) instance.show?.(showOpts);
            },
            hide: () => {
                if (typeof instance === 'object' && instance) instance.hide?.();
            },
            onEscape: () => (typeof instance === 'object' && instance ? instance.onEscape?.() : false),
            onSnapshot: () => {
                if (typeof instance === 'object' && instance) instance.onSnapshot?.();
            },
            unsavedCount: () => (typeof instance === 'object' && instance ? Number(instance.unsavedCount?.() || 0) : 0),
        };
        workspaceViews.set(ws.id, view);
        return view;
    }

    function showPage(opts = {}) {
        cleanupPopupChildOverlays(win.layer);
        let next = corePages[activeTab];
        if (!next && activeTab.startsWith('ws:')) {
            const wsId = activeTab.slice(3);
            let ws = registry.getWorkspaces({ enabledOnly: true }).find(w => w.id === wsId);
            if (!ws && ((chrome === 'focused' && focusedExplicitWs === wsId) || explicitDisabledWs === wsId)) {
                ws = registry.getWorkspaces({ enabledOnly: false }).find(w => w.id === wsId);
            }
            if (ws) {
                next = getOrMountWorkspace(ws, opts);
            } else {
                const fallbackPage = registry.getUiMode() === 'simple' ? SIMPLE_PAGE.id : 'home';
                activeTab = fallbackPage;
                next = corePages[fallbackPage];
                paintRail({ scrollActive: true });
                syncTitlebar();
            }
        }
        if (!next) {
            const fallbackPage = registry.getUiMode() === 'simple' ? SIMPLE_PAGE.id : 'home';
            activeTab = fallbackPage;
            next = corePages[fallbackPage];
        }
        if (current && current !== next) current.hide?.();
        current = next;
        main.classList.toggle('is-flush', Boolean(next.flush));
        clear(main);
        put(main, next.el);
        return next.show?.(opts);
    }

    function showToast(text, { action = '', actionIcon = 'undo', onAction = null, error = false, warn = false, duration = 3500 } = {}) {
        clearTimeout(toastTimer);
        clear(toast);
        toast.classList.toggle('is-error', Boolean(error));
        toast.classList.toggle('is-warn', Boolean(warn) && !error);
        let toastActionBtn = null;
        if (action) {
            let toastActionClicked = false;
            toastActionBtn = h('button', {
                type: 'button',
                class: 'wb-toast-btn',
                onClick: () => {
                    if (toastActionClicked || toastActionBtn.disabled) return;
                    toastActionClicked = true;
                    toastActionBtn.disabled = true;
                    toast.hidden = true;
                    onAction?.();
                },
            }, actionIcon ? icon(actionIcon, { size: 13 }) : null, h('span', { text: action }));
        }
        put(
            toast,
            icon(error || warn ? 'alert' : 'check', { size: 15 }),
            h('span', { text }),
            toastActionBtn,
        );
        toast.hidden = false;
        win.refresh({ immediate: true });
        toastTimer = setTimeout(() => { toast.hidden = true; }, action ? Math.max(duration, 10000) : duration);
    }

    async function load() {
        try {
            snapshot = await activeSource.loadSnapshot?.() ?? null;
            loadError = '';
        } catch (err) {
            loadError = String(err?.message || err);
        }
        if (destroyed) return;
        win.setContext(snapshot?.chat?.label ? `${snapshot.chat.label}` : snapshot ? i18n('No character card selected') : '');
        computeSuggestions();
        paintRail();
        for (const p of Object.values(corePages)) p.onSnapshot?.();
        for (const w of workspaceViews.values()) w.onSnapshot?.();
    }

    const scheduleLoad = debounce(() => {
        if (destroyed) return;
        if (win.isCollapsed()) {
            dirtyWhileCollapsed = true;
            return;
        }
        void load();
    }, 400);
    const unsubscribeSource = activeSource.subscribe?.(() => scheduleLoad()) || (() => {});

    const unsubscribeRegistry = registry.subscribe(() => {
        if (destroyed) return;
        const freshSettings = activeSource.readSettings?.();
        if (freshSettings && typeof freshSettings === 'object') {
            settings = freshSettings;
        }
        const enabledWorkspaces = registry.getWorkspaces({ enabledOnly: true });
        const enabledById = new Map(enabledWorkspaces.map(w => [w.id, w]));
        const isExplicitWsAllowed = (wsId) => (
            (chrome === 'focused' && focusedExplicitWs === wsId)
            || (explicitDisabledWs === wsId && activeTab === `ws:${wsId}`)
        );
        for (const [wsId, entry] of [...workspaceViews.entries()]) {
            const keepFocused = isExplicitWsAllowed(wsId);
            const currentDef = keepFocused
                ? registry.getWorkspaces({ enabledOnly: false }).find(w => w.id === wsId)
                : enabledById.get(wsId);
            if (!currentDef || currentDef.mount !== entry.mount) {
                unmountWorkspace(wsId);
            }
        }
        if (activeTab.startsWith('ws:')) {
            const curWsId = activeTab.slice(3);
            const keepFocused = isExplicitWsAllowed(curWsId)
                && registry.getWorkspaces({ enabledOnly: false }).some(w => w.id === curWsId);
            if (!keepFocused && !enabledById.has(curWsId)) {
                activeTab = registry.getUiMode() === 'simple' ? SIMPLE_PAGE.id : 'home';
                if (shown) showPage();
            } else if (!workspaceViews.has(curWsId) && !mountingWorkspaces.has(curWsId) && shown) {
                showPage();
            }
        }
        computeSuggestions();
        paintRail();
        syncTitlebar();
        win.refresh();
        for (const p of Object.values(corePages)) p.onRegistryUpdate?.();
        for (const w of workspaceViews.values()) w.onSnapshot?.();
    });

    const unsubscribeUiMode = registry.onUiModeChange?.((nextMode) => {
        if (destroyed) return;
        const resolved = nextMode || registry.getUiMode();
        settings = { ...settings, uiMode: resolved };
        if (resolved === 'advanced' && activeTab === SIMPLE_PAGE.id) {
            activeTab = lastAdvancedTab || 'home';
            if (shown) showPage();
        } else if (resolved === 'simple' && chrome === 'full' && !SIMPLE_NAV_TABS.has(activeTab)) {
            activeTab = SIMPLE_PAGE.id;
            if (shown) showPage();
        }
        paintRail();
        syncTitlebar();
        for (const p of Object.values(corePages)) p.onUiModeChange?.();
        for (const w of workspaceViews.values()) {
            if (typeof w.instance === 'object' && w.instance) {
                w.instance.onUiModeChange?.();
            }
            w.onSnapshot?.();
        }
    }) || (() => {});

    function onKeydown(event) {
        if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
        if (activePresetPackModal) {
            if (hasOpenPopupChildOverlay(activePresetPackModal.el, document)) return;
            event.preventDefault();
            event.stopPropagation();
            const modalToClose = activePresetPackModal;
            activePresetPackModal = null;
            modalToClose.close?.();
            return;
        }
        if (win.isCollapsed() || !win.layer.contains(document.activeElement)) return;
        if (hasOpenPopupChildOverlay(win.layer, document)) return;
        if (current?.onEscape?.()) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        win.collapse();
    }
    win.layer.addEventListener('keydown', onKeydown);

    function close() {
        if (destroyed) return;
        destroyed = true;
        cleanupPopupChildOverlays(win.layer);
        activePresetPackModal?.close?.();
        activePresetPackModal = null;
        closeFloatingDialogs();
        clearTimeout(toastTimer);
        hostDocForNotices?.removeEventListener?.('visibilitychange', flushPendingNotices);
        hostDocForNotices?.removeEventListener?.(NATIVE_BACKGROUND_EVENT, flushPendingNotices);
        hostWinForNotices?.removeEventListener?.('focus', flushPendingNotices);
        pendingNotices.clear();
        for (const active of activeNotices.values()) {
            clearTimeout(active.timer);
            active.el.remove();
        }
        activeNotices.clear();
        cancelRailScrollRaf();
        unsubscribeSource();
        unsubscribeRegistry();
        unsubscribeUiMode();
        scheduleLoad.cancel?.();
        for (const wsId of [...workspaceViews.keys()]) unmountWorkspace(wsId);
        for (const p of Object.values(corePages)) p.destroy?.();
        history.destroy?.();
        win.destroy();
        onClose?.();
    }

    container.appendChild(win.layer);
    ensureWorkbenchStyles(container?.ownerDocument || document, () => {
        if (!destroyed) win.refresh();
    });
    syncTitlebar();
    win.refresh({ immediate: !win.isCollapsed() });
    paintRail({ scrollActive: true });
    if (shown) {
        showPage();
        win.focus();
    }
    if (!win.isCollapsed()) {
        dirtyWhileCollapsed = false;
        load();
        void history.refresh?.();
    } else if (!dirtyWhileCollapsed) {
        dirtyWhileCollapsed = true;
    }

    return {
        history,
        backups,
        close,
        toggle: () => win.toggle(),
        expand: () => win.expand(),
        collapse: () => win.collapse(),
        open: (opts = {}) => app.open(opts),
        openPresetPackModal: (opts = {}) => app.openPresetPackModal(opts),
        focus: () => win.focus(),
        refresh: () => {
            const fresh = activeSource.readSettings?.();
            if (fresh && typeof fresh === 'object') settings = fresh;
            syncTitlebar();
            win.refresh();
        },
        isCollapsed: () => win.isCollapsed(),
        reload: () => load(),
    };
}
