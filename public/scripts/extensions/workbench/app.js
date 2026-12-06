// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench shell: the floating window, the left rail and page/workspace
// switching, shared state (snapshot, settings), toasts, and live refresh.

import { i18n, i18nFormat } from './i18n.js';
import { h, put, clear, debounce, formatTokens, scrollChildIntoView } from '../../lens-shared/util.js';
import { emptyState } from '../../lens-shared/ui.js';
import { icon } from './icons.js';
import { button, dot } from './ui/components.js';
import { createWindow } from './ui/window.js';
import { loadPrefs, savePrefs } from '../../lens-shared/prefs.js';
import { createConfigBackupStore } from './model/config-backups.js';
import { createHistory } from './model/history.js';
import { ASK_UNDO_KIND, executeAskActions, undoAskActionData } from './model/ask-actions.js';
import { DEFAULT_BUNDLE_ID } from './model/simple-state.js';
import { defaultRegistry } from './registry.js';
import { createLukerSource } from './source-luker.js';
import { createHomePage } from './pages/home.js';
import { createSimpleHomePage } from './pages/simple-home.js';
import { createAskPage } from './pages/ask.js';
import { createIteratePage } from './pages/iterate.js';
import { createHistoryPage } from './pages/history.js';
import { createApiSettingsPage } from './pages/api-settings.js';
import { createSettingsPage } from './pages/settings.js';
import { createPluginSettingsPage } from './pages/plugin-settings.js';

const TOKENS_CSS_ID = 'luker-lens-shared-tokens-css';
const WORKBENCH_CSS_ID = 'luker-workbench-style-css';

const CORE_PAGES = [
    { id: 'home', label: () => i18n('Overview'), iconName: 'home' },
    { id: 'ask', label: () => i18n('Q&A'), iconName: 'ask' },
    { id: 'ai', label: () => i18n('AI iteration'), iconName: 'spark' },
    { id: 'hist', label: () => i18n('Change history'), iconName: 'history' },
];

// 侧栏宽 156px 放不下全称：侧栏显示缩写，悬停提示全称
const API_PAGE = { id: 'api', label: () => i18n('API & Presets'), fullLabel: () => i18n('API & Feature Presets'), iconName: 'plug' };
const FOOTER_PAGE = { id: 'settings', label: () => i18n('Settings'), iconName: 'gear' };
const PLUGINS_PAGE = { id: 'plugins', label: () => i18n('Extensions'), fullLabel: () => i18n('Extension settings'), iconName: 'list' };
const SIMPLE_SHELL_PAGES = new Set(['simple', 'ask', 'hist', 'api']);

export function ensureWorkbenchStyles(doc = globalThis.document, onLoad = null) {
    if (!doc?.head) return;
    if (!doc.getElementById(TOKENS_CSS_ID) && !doc.querySelector('link[href*="lens-shared/tokens.css"]')) {
        const link = doc.createElement('link');
        link.id = TOKENS_CSS_ID;
        link.rel = 'stylesheet';
        link.href = new URL('../../lens-shared/tokens.css', import.meta.url).href;
        doc.head.appendChild(link);
    }
    let wbLink = doc.getElementById(WORKBENCH_CSS_ID) || doc.querySelector('link[href*="workbench/style.css"]');
    if (!wbLink) {
        wbLink = doc.createElement('link');
        wbLink.id = WORKBENCH_CSS_ID;
        wbLink.rel = 'stylesheet';
        wbLink.href = new URL('./style.css', import.meta.url).href;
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
    ai: createIteratePage,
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
    const isKnownCore = (id) => id === 'simple' || id === API_PAGE.id || id === PLUGINS_PAGE.id || CORE_PAGES.some(p => p.id === id) || id === FOOTER_PAGE.id;
    let lastAdvancedTab = prefs.page && prefs.page !== 'simple' && isKnownCore(prefs.page) ? prefs.page : 'home';
    let activeTab = registry.getUiMode() === 'simple' ? 'simple' : lastAdvancedTab;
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
    let moreOpen = false;
    let preserveReturnToOnce = false;
    let lastRailSignature = '';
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
        const doc = container?.ownerDocument || globalThis.document;
        if (!doc?.querySelectorAll) return;
        for (const dlg of doc.querySelectorAll('dialog.wb-help-dialog, dialog.lw-pp-dialog')) {
            try {
                if (typeof dlg.close === 'function' && dlg.open) dlg.close();
            } catch { /* ignore */ }
            dlg.remove();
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

    function handleReturn() {
        const ret = returnTo;
        returnTo = null;
        syncTitlebar();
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

    const win = createWindow({
        title: i18n('Workbench'),
        theme: () => theme,
        defaultSize: () => settings.defaultSize || 'small',
        onThemeToggle: () => { theme = theme === 'dark' ? 'light' : 'dark'; savePrefs({ theme }); },
        startCollapsed,
        pillVisible: () => resolvePillVisible(),
        uiMode: () => registry.getUiMode(),
        onUiModeChange: (nextMode) => {
            registry.setUiMode(nextMode);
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

    const rail = h('nav', { class: 'wb-rail', role: 'tablist', 'aria-label': i18n('Workbench') });
    const main = h('main', { class: 'wb-main' });
    put(win.body, rail, main);
    const toast = h('div', { class: 'wb-toast', role: 'status', 'aria-live': 'polite', hidden: true });
    put(win.layer, toast);

    const storage = activeSource.historyStorage?.() ?? null;
    const getLiveCtx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
    const history = createHistory(storage, {
        undoHandlers: {
            [ASK_UNDO_KIND]: (data) => undoAskActionData(data, getLiveCtx(), { registry }),
        },
    });
    const backups = createConfigBackupStore(storage, { registry });
    const workspaceViews = new Map();
    let exclusiveWriteBusy = false;

    const app = {
        source: activeSource,
        registry,
        history,
        backups,
        sessions: activeSource.createSessions?.() ?? null,
        isWriteBusy: () => exclusiveWriteBusy,
        async runExclusiveWrite(fn) {
            if (exclusiveWriteBusy) return { busy: true, value: null };
            exclusiveWriteBusy = true;
            try {
                const value = await fn();
                return { busy: false, value };
            } finally {
                exclusiveWriteBusy = false;
            }
        },
        refreshBadges() {
            computeSuggestions();
            paintRail();
            corePages.home?.onSnapshot?.();
        },
        layer: win.layer,
        snapshot: () => snapshot,
        settings: () => settings,
        suggestions: () => suggestions,
        loadError: () => loadError,
        isCompact: () => win.isCompact(),
        isOpen: () => !win.isCollapsed(),
        uiMode: () => registry.getUiMode(),
        setUiMode: (mode) => registry.setUiMode(mode),
        entryMode: () => registry.getEntryMode(),
        setEntryMode: (mode) => {
            const nextMode = registry.setEntryMode(mode);
            settings = { ...settings, entryMode: nextMode, pill: nextMode === 'pill' };
            win.refresh();
            return nextMode;
        },
        quickFeatures: () => activeSource.listQuickFeatures?.() || [],
        toggleQuickFeature: (id, enabled) => activeSource.toggleQuickFeature?.(id, enabled) ?? false,
        applySimplePreset: async (id) => {
            backups.ensureAutoBackup({ reason: i18n('Before switching preset bundle') });
            return (await activeSource.applySimplePreset?.(id)) ?? null;
        },
        matchSimplePreset: () => activeSource.matchSimplePreset?.() || '',
        /** 「回到推荐设置」：先自动备份，再切到「长剧情防遗忘」并把其余模块恢复为干净默认值，写入可撤回的改动记录。 */
        async restoreRecommended() {
            const run = await app.runExclusiveWrite(async () => {
                const ctx = getLiveCtx();
                if (!ctx) throw new Error(i18n('Luker context is unavailable'));
                backups.ensureAutoBackup({ reason: i18n('Before going back to the recommended setup') });
                const res = await executeAskActions([{ kind: 'apply_bundle', bundle_id: DEFAULT_BUNDLE_ID }], ctx, { registry });
                const changed = Array.isArray(res.undoData?.records) && res.undoData.records.length > 0;
                const id = history.record({
                    ws: 'memory',
                    title: i18n('Back to recommended setup'),
                    lines: res.appliedLines,
                    from: i18n('Backups & History'),
                    ...(changed ? { undoKind: res.undoKind, undoData: res.undoData } : {}),
                });
                return { id, changed };
            });
            if (run.busy) return null;
            return run.value;
        },
        setupHealth: () => activeSource.checkSimpleSetupHealth?.() || null,
        testSimpleConnections: () => activeSource.testSimpleConnections?.() ?? Promise.resolve(null),
        readCardBinding: () => activeSource.readCardBinding?.() || { avatar: '', name: '', bound: false },
        bindCurrentCard: () => activeSource.bindCurrentCard?.() ?? false,
        unbindCurrentCard: () => activeSource.unbindCurrentCard?.() ?? false,
        isWizardDone: () => activeSource.isWizardDone?.() ?? true,
        markWizardDone: () => activeSource.markWizardDone?.() ?? false,
        /** Quick-tier status of every feature declared via registerSettings, keyed by declaration id. */
        describeModules: () => activeSource.describeModules?.() || {},
        /** Switches one feature to a tier through its declaration. */
        applyModuleTier: async (id, tierId) => (await activeSource.applyModuleTier?.(id, tierId)) ?? false,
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
        openPlugDrawer: () => {
            win.collapse();
            return activeSource.openPlugDrawer?.() ?? activeSource.openConnectionManagerDrawer?.() ?? false;
        },
        getApiConnectionsState: () => activeSource.getApiConnectionsState?.() || {
            available: false,
            selectedProfileId: '',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
            profiles: [],
            embedProfiles: [],
            rerankProfiles: [],
        },
        fetchApiModels: (payload) => activeSource.fetchApiModels?.(payload),
        selectMainApiProfile: (idOrName) => activeSource.selectMainApiProfile?.(idOrName),
        setAuxiliaryApiConfig: (patch) => activeSource.setAuxiliaryApiConfig?.(patch),
        createQuickApiProfile: (payload) => activeSource.createQuickApiProfile?.(payload),
        deleteApiProfile: (id) => activeSource.deleteApiProfile?.(id),
        readSplitAuxiliaryModels: () => activeSource.readSplitAuxiliaryModels?.() || {
            splitEnabled: false,
            hasAnyOverride: false,
            overrideCount: 0,
            presetOverrideCount: 0,
            overrides: {},
            presetOverrides: {},
            slots: [],
        },
        setSplitAuxiliaryEnabled: (enabled) => activeSource.setSplitAuxiliaryEnabled?.(enabled) ?? false,
        updateSplitAuxiliaryModel: (slot, val) => activeSource.updateSplitAuxiliaryModel?.(slot, val) ?? false,
        updateSplitAuxiliaryPreset: (slot, val) => activeSource.updateSplitAuxiliaryPreset?.(slot, val) ?? false,
        workspaces: (opts = {}) => registry.getWorkspaces({ enabledOnly: true, ...opts }),
        iterateTargets: (opts = {}) => registry.getIterateTargets({ enabledOnly: true, ...opts }),
        askProviders: (opts = {}) => registry.getAskProviders({ enabledOnly: true, ...opts }),
        suggestRuleProviders: (opts = {}) => registry.getSuggestRuleProviders({ enabledOnly: true, ...opts }),
        go(id, opts = {}) {
            const keepRet = preserveReturnToOnce;
            preserveReturnToOnce = false;
            const prevTab = activeTab;
            if (!keepRet && prevTab !== id) {
                returnTo = null;
                if (chrome === 'focused' && !id.startsWith('ws:') && id !== 'ai') {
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
            const prevTab = activeTab;
            const target = resolveNavigationTarget(opts);
            const autoFocusInSimple = registry.getUiMode() === 'simple'
                && !opts?.chrome
                && !SIMPLE_SHELL_PAGES.has(target);
            const nextChrome = opts?.chrome === 'focused' || autoFocusInSimple ? 'focused' : 'full';
            chrome = nextChrome;
            if (opts && Object.hasOwn(opts, 'returnTo')) {
                returnTo = opts.returnTo || null;
            } else if (autoFocusInSimple) {
                const backPage = SIMPLE_SHELL_PAGES.has(prevTab) ? prevTab : 'simple';
                returnTo = {
                    label: i18n('Back'),
                    onReturn: () => { void app.open({ page: backPage, chrome: 'full' }); },
                };
            } else if (nextChrome === 'full') {
                returnTo = null;
            }
            focusedWsHint = opts?.ws ? String(opts.ws) : '';
            focusedExplicitWs = opts?.chrome === 'focused' && opts?.ws && !opts?.page ? String(opts.ws) : '';
            if (win.isCollapsed()) {
                shown = true;
                win.expand();
            }
            preserveReturnToOnce = true;
            return app.go(target, opts);
        },
        saveSettings(next) {
            const prevUiMode = registry.getUiMode();
            const prevEntryMode = registry.getEntryMode();
            settings = next;
            activeSource.writeSettings?.(next);
            if (next?.uiMode && next.uiMode !== prevUiMode) {
                registry.setUiMode(next.uiMode);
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
        simple: buildCorePage({ id: 'simple', label: () => i18n('Simple Home'), iconName: 'home' }),
        home: buildCorePage(CORE_PAGES[0]),
        ask: buildCorePage(CORE_PAGES[1]),
        ai: buildCorePage(CORE_PAGES[2]),
        hist: buildCorePage(CORE_PAGES[3]),
        api: buildCorePage(API_PAGE),
        settings: buildCorePage(FOOTER_PAGE),
        plugins: buildCorePage(PLUGINS_PAGE),
    };

    function resolveNavigationTarget(opts = {}) {
        const reqPage = opts?.page ? String(opts.page) : '';
        const reqWs = opts?.ws ? String(opts.ws) : '';
        if (reqPage && isKnownCore(reqPage)) return reqPage;
        if (reqPage && reqPage.startsWith('ws:')) return reqPage;
        if (reqWs) {
            if (registry.getWorkspaces({ enabledOnly: true }).some(w => w.id === reqWs)) {
                return `ws:${reqWs}`;
            }
            // 聚焦态由扩展抽屉直达时，即使尚未开启总开关也允许挂载展示其内嵌引导开关
            if (opts?.chrome === 'focused' && registry.getWorkspaces({ enabledOnly: false }).some(w => w.id === reqWs)) {
                return `ws:${reqWs}`;
            }
        }
        if (registry.getUiMode() === 'simple' && opts?.chrome !== 'focused') {
            return 'simple';
        }
        return activeTab === 'simple' ? lastAdvancedTab : activeTab;
    }

    function findIterateTargetForWorkspace(wsId) {
        if (!wsId) return null;
        const enabledTargets = registry.getIterateTargets({ enabledOnly: true });
        return enabledTargets.find(t => t.id === wsId)
            || enabledTargets.find(t => t.workspace === wsId)
            || null;
    }

    function syncTitlebar() {
        const mode = registry.getUiMode();
        const simpleShell = mode === 'simple' && chrome !== 'focused' && SIMPLE_SHELL_PAGES.has(activeTab);
        win.setChrome(chrome);
        win.setSimpleShell(simpleShell);
        win.setUiMode(mode);
        win.setReturnTo(returnTo ? { label: returnTo.label || i18n('Back'), onReturn: handleReturn } : null);
        if (chrome !== 'focused') {
            win.setTitle(simpleShell ? i18n('Simple Home') : i18n('Workbench'));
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
            // 奶人版专注态保持标题栏极简：隐藏极客「AI 迭代」星标与「展开工作台」；若无左上角 returnTo 则提供回奶人版首页按钮
            if (mode === 'simple') {
                const homeLabel = i18n('Out-of-the-box presets');
                const homeBtn = returnTo
                    ? null
                    : button(homeLabel, () => {
                        void app.open({ page: 'simple', chrome: 'full' });
                    }, {
                        iconName: 'home',
                        className: 'is-ghost is-sm wb-focused-btn',
                        title: homeLabel,
                        ariaLabel: homeLabel,
                    });
                win.setFocusedActions(homeBtn ? [homeBtn] : null);
                return;
            }
            const matchTarget = findIterateTargetForWorkspace(wsId);
            const acts = [];
            if (matchTarget) {
                const aiLabel = i18n('AI iteration');
                acts.push(button(aiLabel, () => {
                    void app.open({
                        page: 'ai',
                        ws: matchTarget.id,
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
                }));
            }
            acts.push(expandBtn);
            win.setFocusedActions(acts);
            return;
        }
        if (activeTab === 'ai') {
            const targetDef = registry.getIterateTargets({ enabledOnly: false }).find(t => t.id === focusedWsHint);
            const label = targetDef ? (typeof targetDef.label === 'function' ? targetDef.label() : targetDef.label) : '';
            win.setTitle(label ? i18nFormat('AI edit · ${0}', label) : i18n('AI iteration'));
            win.setFocusedActions(mode === 'simple' ? null : [expandBtn]);
            return;
        }
        const coreDef = [...CORE_PAGES, API_PAGE, PLUGINS_PAGE, FOOTER_PAGE].find(p => p.id === activeTab);
        win.setTitle(coreDef ? (coreDef.fullLabel ? coreDef.fullLabel() : coreDef.label()) : i18n('Workbench'));
        win.setFocusedActions(mode === 'simple' ? null : [expandBtn]);
    }

    function pendingCount() {
        return corePages.ai?.pendingCount?.() || 0;
    }

    function computeSuggestions() {
        if (typeof activeSource.runRules !== 'function') {
            suggestions = [];
            return;
        }
        const snap = snapshot ? { ...snapshot, card: { ...snapshot.card, ...(corePages.ai?.pendingInfo?.() || {}) } } : {};
        suggestions = activeSource.runRules(snap, {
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
        const aiPending = pendingCount();
        const railSignature = [
            activeTab,
            String(aiPending),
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
                title: def.fullLabel ? def.fullLabel() : null,
                onClick: () => app.go(def.id),
            },
            icon(def.iconName),
            h('span', { class: 'wb-tab-label', text: def.label() }),
            def.id === 'ai' && aiPending ? h('span', { class: 'wb-tab-count', text: String(aiPending) }) : null);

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

    function paintPill() {
        const todo = suggestions.length;
        const dirtyList = dirtyWorkspaces();
        const totalUnsaved = dirtyList.reduce((acc, item) => acc + item.count, 0);
        win.pill?.classList.toggle('has-unsaved', totalUnsaved > 0);
        win.setPill(
            h('span', null, i18n('Prompt '), h('b', { text: snapshot?.budget ? formatTokens(snapshot.budget.total) : '—' })),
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
            instance = ws.mount(host, { app, opts });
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
        let next = corePages[activeTab];
        if (!next && activeTab.startsWith('ws:')) {
            const wsId = activeTab.slice(3);
            let ws = registry.getWorkspaces({ enabledOnly: true }).find(w => w.id === wsId);
            if (!ws && chrome === 'focused' && focusedExplicitWs === wsId) {
                ws = registry.getWorkspaces({ enabledOnly: false }).find(w => w.id === wsId);
            }
            if (ws) {
                next = getOrMountWorkspace(ws, opts);
            } else {
                activeTab = 'home';
                next = corePages.home;
                paintRail({ scrollActive: true });
                syncTitlebar();
            }
        }
        if (!next) {
            activeTab = 'home';
            next = corePages.home;
        }
        if (current && current !== next) current.hide?.();
        current = next;
        main.classList.toggle('is-flush', Boolean(next.flush));
        clear(main);
        put(main, next.el);
        return next.show?.(opts);
    }

    function showToast(text, { action = '', onAction = null, error = false, warn = false, duration = 3500 } = {}) {
        clearTimeout(toastTimer);
        clear(toast);
        toast.classList.toggle('is-error', Boolean(error));
        toast.classList.toggle('is-warn', Boolean(warn) && !error);
        put(
            toast,
            icon(error || warn ? 'alert' : 'check', { size: 15 }),
            h('span', { text }),
            action
                ? h('button', { type: 'button', class: 'wb-toast-btn', onClick: () => { toast.hidden = true; onAction?.(); } }, icon('undo', { size: 13 }), h('span', { text: action }))
                : null,
        );
        toast.hidden = false;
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
        for (const [wsId, entry] of [...workspaceViews.entries()]) {
            const keepFocused = chrome === 'focused' && focusedExplicitWs === wsId;
            const currentDef = keepFocused
                ? registry.getWorkspaces({ enabledOnly: false }).find(w => w.id === wsId)
                : enabledById.get(wsId);
            if (!currentDef || currentDef.mount !== entry.mount) {
                unmountWorkspace(wsId);
            }
        }
        if (activeTab.startsWith('ws:')) {
            const curWsId = activeTab.slice(3);
            const keepFocused = chrome === 'focused' && focusedExplicitWs === curWsId
                && registry.getWorkspaces({ enabledOnly: false }).some(w => w.id === curWsId);
            if (!keepFocused && !enabledById.has(curWsId)) {
                activeTab = 'home';
                if (shown) showPage();
            } else if (!workspaceViews.has(curWsId) && shown) {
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
        if (resolved === 'advanced' && activeTab === 'simple') {
            activeTab = lastAdvancedTab || 'home';
            if (shown) showPage();
        } else if (resolved === 'simple' && chrome !== 'focused' && !SIMPLE_SHELL_PAGES.has(activeTab)) {
            activeTab = 'simple';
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
        if (event.key !== 'Escape' || event.isComposing) return;
        if (win.isCollapsed() || !win.layer.contains(document.activeElement)) return;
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
        closeFloatingDialogs();
        clearTimeout(toastTimer);
        cancelRailScrollRaf();
        unsubscribeSource();
        unsubscribeRegistry();
        unsubscribeUiMode();
        scheduleLoad.cancel?.();
        for (const wsId of [...workspaceViews.keys()]) unmountWorkspace(wsId);
        for (const p of Object.values(corePages)) p.destroy?.();
        win.destroy();
        onClose?.();
    }

    container.appendChild(win.layer);
    ensureWorkbenchStyles(container?.ownerDocument || document, () => {
        if (!destroyed) win.refresh();
    });
    syncTitlebar();
    win.refresh();
    paintRail({ scrollActive: true });
    if (shown) {
        showPage();
        win.focus();
    }
    if (!win.isCollapsed()) {
        dirtyWhileCollapsed = false;
        load();
    } else if (!dirtyWhileCollapsed) {
        dirtyWhileCollapsed = true;
    }

    return {
        close,
        toggle: () => win.toggle(),
        expand: () => win.expand(),
        collapse: () => win.collapse(),
        open: (opts = {}) => app.open(opts),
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
