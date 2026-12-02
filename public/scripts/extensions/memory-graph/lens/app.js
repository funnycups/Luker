// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Embedded Memory Lens workspace mounted inside Workbench. Owns view state,
// data loading / live refresh, layout (topbar · sidebar · stage · inspector),
// keyboard shortcuts, and compact responsive drawers.

import { h, clear, debounce, formatTime, put } from '../../../lens-shared/util.js';
import { icon } from './icons.js';
import { i18n, i18nFormat } from './i18n.js';
import { buildModel, defaultFilters } from './model.js';
import { createStore, loadPrefs } from './store.js';
import { createGraphView } from './views/graph-view.js';
import { createTimelineView } from './views/timeline-view.js';
import { createTableView } from './views/table-view.js';
import { createSidebar } from './panels/sidebar.js';
import { createInspector } from './panels/inspector.js';
import { createPalette } from './panels/palette.js';
import { tokenPanel } from './panels/token-panel.js';
import { createDialog } from './panels/dialog.js';
import { iconButton, segmented, emptyState, button, kbd, isTouch } from './ui/components.js';
import { createSchemaView } from './schema/schema-view.js';
import { createSettingsView } from './settings/settings-view.js';
import { openCreateNode } from './edit/node-forms.js';
import { buildLabelMaps } from './schema/schema-model.js';
import { setDisplayLabels } from './i18n.js';
import { fromEditText } from './edit/edit-model.js';
import { isEditing } from './edit/inline-edit.js';

const COMPACT_QUERY = '(max-width: 860px)';
const EDIT_UNDO_MS = 10000;
const ERROR_TEXT = { 'no-chat': 'Open a chat first.' };
const VALID_VIEWS = new Set(['graph', 'timeline', 'table', 'schema', 'settings']);

function detectTheme() {
    const pref = globalThis.matchMedia?.('(prefers-color-scheme: light)').matches;
    return pref ? 'light' : 'dark';
}

// 解析当前工作台界面模式（'simple' | 'advanced'）；无 workbench 的独立环境/老单测回退为 'advanced' 以保持兼容
function resolveUiMode(hostApp = null) {
    if (typeof hostApp?.getUiMode === 'function') {
        return hostApp.getUiMode() === 'advanced' ? 'advanced' : 'simple';
    }
    const ctx = globalThis.Luker?.getContext?.();
    const wb = ctx?.workbench;
    if (typeof wb?.getUiMode === 'function') {
        return wb.getUiMode() === 'advanced' ? 'advanced' : 'simple';
    }
    const stored = ctx?.extensionSettings?.workbench?.uiMode;
    if (stored === 'simple' || stored === 'advanced') {
        return stored;
    }
    return 'advanced';
}

/**
 * @param {{ source: object, container: HTMLElement, hostApp?: object | null, opts?: object | null, cytoscapeSrc?: string }} options
 */
export function mountMemoryLens({ source, container, hostApp = null, opts = null, cytoscapeSrc }) {
    const prefs = loadPrefs();
    const compactMql = globalThis.matchMedia?.(COMPACT_QUERY);
    const initialUiMode = resolveUiMode(hostApp);
    // 奶人版首次打开默认先看直观的「预制设置」页，避免空聊天或未启用时面对黑画布发呆
    const rawInitialView = VALID_VIEWS.has(opts?.subview)
        ? opts.subview
        : (initialUiMode === 'simple'
            ? 'settings'
            : (VALID_VIEWS.has(prefs.view) ? prefs.view : 'graph'));
    const initialView = initialUiMode === 'simple' && rawInitialView === 'schema' ? 'settings' : rawInitialView;
    const store = createStore({
        theme: prefs.theme === 'light' || prefs.theme === 'dark' ? prefs.theme : detectTheme(),
        uiMode: initialUiMode,
        view: initialView,
        graphLayout: prefs.graphLayout === 'chrono' ? 'chrono' : 'force',
        timelineOrder: prefs.timelineOrder === 'desc' ? 'desc' : 'asc',
        sidebarOpen: prefs.sidebarOpen !== false,
        inspectorOpen: prefs.inspectorOpen !== false,
        compact: Boolean(compactMql?.matches || hostApp?.isCompact?.()),
        drawer: '', // mobile: '' | 'sidebar' | 'inspector'
        status: 'loading', // loading | ready | error
        error: null,
        syncing: false,
        filters: defaultFilters(),
        selectedId: opts?.focusId ? String(opts.focusId) : '',
        matchIds: null,
    });
    let model = null;
    let destroyed = false;
    const modalClosers = [];

    const root = h('div', {
        class: 'mlens is-embedded',
        role: 'region',
        'aria-label': i18n('Memory Lens'),
        tabIndex: -1,
    });
    if (!hostApp) {
        root.dataset.theme = store.get().theme;
    }

    const app = {
        root,
        cytoscapeSrc,
        state: () => store.get(),
        setState: (patch) => store.set(patch),
        model: () => model,
        isCompact: () => store.get().compact,
        uiMode: () => store.get().uiMode,
        setUiMode(mode) {
            const next = mode === 'advanced' ? 'advanced' : 'simple';
            const wb = globalThis.Luker?.getContext?.()?.workbench;
            if (typeof hostApp?.setUiMode === 'function') {
                hostApp.setUiMode(next);
            } else if (typeof wb?.setUiMode === 'function') {
                wb.setUiMode(next);
            }
            const patch = { uiMode: next };
            if (next === 'simple' && (store.get().view === 'schema' || !model || !model.nodes?.size || !app.isMemoryEnabled())) {
                patch.view = 'settings';
                patch.drawer = '';
            }
            store.set(patch);
        },
        collapseHost() {
            hostApp?.collapse?.();
        },
        isMemoryEnabled() {
            try {
                const read = source.settings?.read?.();
                if (read && read.values && Object.prototype.hasOwnProperty.call(read.values, 'enabled')) {
                    return Boolean(read.values.enabled);
                }
            } catch { /* ignore */ }
            return true;
        },
        enableMemory() {
            if (typeof source.settings?.set !== 'function') return;
            source.settings.set('enabled', true);
            views.settings?.invalidate?.();
            showToast(i18n('Memory Graph enabled'));
            renderAll();
        },
        async fillCurrentChat() {
            if (typeof source.ops?.fill !== 'function') return;
            try {
                await source.ops.fill();
                await load({ manual: true });
            } catch (err) {
                showToast(String(err?.message || err || i18n('Operation failed')), { error: true });
            }
        },
        canFillChat: () => typeof source.ops?.fill === 'function',
        select(id) {
            const next = String(id || '');
            const patch = { selectedId: next };
            if (store.get().compact) patch.drawer = next ? 'inspector' : '';
            else if (next && !store.get().inspectorOpen) patch.inspectorOpen = true;
            store.set(patch);
        },
        setFilter(patch) {
            store.set({ filters: { ...store.get().filters, ...patch } });
        },
        resetFilters() {
            store.set({ filters: defaultFilters() });
        },
        setMatches(ids) {
            store.set({ matchIds: ids && ids.size ? ids : null });
        },
        focusEntity(id) {
            store.set({ filters: { ...store.get().filters, focusEntityId: id }, view: 'timeline', drawer: '' });
        },
        locate(id, { inGraph = false } = {}) {
            const targetId = String(id || '');
            if (!targetId) return;
            if (store.get().compact && store.get().drawer) store.set({ drawer: '' });
            const state = store.get();
            if (!inGraph && state.view !== 'graph' && views[state.view]?.locate?.(targetId)) {
                return;
            }
            if (state.view !== 'graph') store.set({ view: 'graph' });
            views.graph.locate?.(targetId);
        },
        fitGraph: () => views.graph.fit?.(),
        toggleTheme() {
            store.set({ theme: store.get().theme === 'dark' ? 'light' : 'dark' });
        },
        reload: () => load({ manual: true }),
        canEdit: () => Boolean(source.edit),
        notify: (text) => showToast(text),
        registerModal(closeFn) {
            modalClosers.push(closeFn);
            return () => {
                const idx = modalClosers.indexOf(closeFn);
                if (idx >= 0) modalClosers.splice(idx, 1);
            };
        },
        /** Saves one edited value; key '' = title. Offers undo afterwards. */
        async editNode(node, key, text, original, chatKey) {
            if (!source.edit) return;
            const value = key === '' ? String(text).trim() : fromEditText(text, original);
            const patch = key === '' ? { title: value }
                : key === 'title' && String(value).trim() ? { fields: { title: value }, title: String(value).trim() }
                    : { fields: { [key]: value } };
            await app.applyEdit(edit => edit.updateNode(node, patch), i18n('Modified'), chatKey);
        },
        showTokens() {
            const clearLog = source.clearTokens ? () => {
                const previous = source.clearTokens();
                dialog.close();
                showToast(i18n('Cleared'), {
                    action: i18n('Undo'),
                    onAction: () => { source.restoreTokens?.(previous); scheduleReload(); },
                    duration: EDIT_UNDO_MS,
                });
                scheduleReload();
            } : null;
            dialog.open(i18n('Injected tokens'), tokenPanel(model, { onClear: clearLog }));
        },
        showInjection() {
            const recall = model?.lastRecall;
            dialog.open(`${i18n('Latest injected text')}${recall?.at ? ` · ${formatTime(recall.at)}` : ''}`, [
                { title: i18n('Core memory packet'), text: recall?.blocks?.corePacket },
                { title: i18n('Focus memory packet'), text: recall?.blocks?.focusPacket },
            ]);
        },
        openStatus: (title, sections) => dialog.open(title, sections),
        refresh: () => scheduleReload(),
        showToast: (text, options) => showToast(text, options),
        /** Runs one graph edit and offers to undo it. */
        async applyEdit(run, doneText, chatKey = model?.chatKey) {
            if (!source.edit) return null;
            try {
                const edit = source.edit.forChat(chatKey);
                const snapshot = await run(edit);
                showToast(doneText, {
                    action: i18n('Undo'),
                    onAction: async () => {
                        try {
                            await edit.restore(snapshot);
                            showToast(i18n('Undone'));
                        } catch (err) {
                            showToast(i18nFormat('Edit failed: ${0}', String(err?.message || err)), { error: true });
                        }
                        scheduleReload();
                    },
                    duration: EDIT_UNDO_MS,
                });
                scheduleReload();
                return snapshot;
            } catch (err) {
                showToast(i18nFormat('Edit failed: ${0}', String(err?.message || err)), { error: true });
                scheduleReload();
                return null;
            }
        },
    };

    // ----- Layout ---------------------------------------------------------
    let renderTopbarReady = false;
    function notifyUnsavedChanged() {
        if (renderTopbarReady) renderTopbar();
        hostApp?.refreshBadges?.();
    }
    const views = {
        graph: createGraphView(app),
        timeline: createTimelineView(app),
        table: createTableView(app),
        schema: createSchemaView(app, source, { onDirtyChange: notifyUnsavedChanged }),
        settings: createSettingsView(app, source, { onDirtyChange: notifyUnsavedChanged }),
    };
    const isFullView = (view) => view === 'schema' || view === 'settings';
    const sidebar = createSidebar(app);
    const inspector = createInspector(app);
    const palette = createPalette(app);
    const dialog = createDialog();

    const titleChat = h('span', { class: 'ml-brand-chat' });
    const syncDot = h('span', { class: 'ml-sync', role: 'status', 'aria-live': 'polite' });
    const viewSwitch = h('div', { class: 'ml-viewswitch' });
    const topbarRight = h('div', { class: 'ml-topbar-right' });
    const topbar = h('header', { class: 'ml-topbar' },
        h('div', { class: 'ml-topbar-left' },
            iconButton('sidebarLeft', i18n('Sidebar'), () => toggleSidebar(), { className: 'ml-toggle-sidebar' }),
            h('div', { class: 'ml-brand' },
                h('span', { class: 'ml-brand-mark', 'aria-hidden': 'true' }, icon('lens', { size: 18 })),
                h('span', { class: 'ml-brand-name', text: i18n('Memory Lens') }),
                titleChat)),
        viewSwitch,
        topbarRight);

    const stage = h('main', { class: 'ml-stage' }, Object.values(views).map(view => h('div', { class: 'ml-view', dataset: { view: view.id } }, view.el)));
    const stateLayer = h('div', { class: 'ml-statelayer', hidden: true });
    const scrim = h('div', { class: 'ml-scrim', onClick: () => store.set({ drawer: '' }) });
    const bottomNav = h('nav', { class: 'ml-bottomnav', 'aria-label': i18n('Display') });
    const body = h('div', { class: 'ml-body' }, sidebar.el, h('div', { class: 'ml-stagewrap' }, stage, stateLayer), inspector.el, scrim);
    const toast = h('div', { class: 'ml-toast', role: 'status', 'aria-live': 'polite', hidden: true });
    let toastTimer = 0;
    function showToast(text, { action = '', onAction = null, duration = 3500, error = false } = {}) {
        if (typeof hostApp?.toast === 'function') {
            hostApp.toast(text, { action, onAction, duration, error });
            return;
        }
        clearTimeout(toastTimer);
        clear(toast);
        toast.classList.toggle('is-error', error);
        put(toast,
            icon(error ? 'alert' : 'check', { size: 15 }),
            h('span', { class: 'ml-toast-text', text }),
            action ? h('button', { type: 'button', class: 'ml-toast-btn', onClick: () => { toast.hidden = true; clearTimeout(toastTimer); onAction?.(); } }, icon('undo', { size: 14 }), h('span', { text: action })) : null);
        toast.hidden = false;
        toastTimer = setTimeout(() => { toast.hidden = true; }, duration);
    }
    put(root, topbar, body, bottomNav, palette.el, dialog.el, toast);

    function renderTopbar() {
        renderTopbarReady = true;
        const state = store.get();
        const isSimple = state.uiMode === 'simple';
        titleChat.textContent = model?.chatLabel ? model.chatLabel : '';
        titleChat.hidden = !model?.chatLabel;
        // 奶人版显示直白中文文字标签（预制设置 / 时间线 / 记录列表 / 关系图），并隐藏 + 新建结构节点与状态红点等工程师控件；
        // 高级版完整保留原有 5 页签、搜索、状态指示灯、新建节点与详情面板开关。
        const viewTabs = isSimple
            ? [
                { value: 'settings', label: i18n('Preset setup'), icon: 'gear' },
                { value: 'timeline', label: i18n('Timeline'), icon: 'timeline' },
                { value: 'table', label: i18n('Record list'), icon: 'table' },
                { value: 'graph', label: i18n('Relation map'), icon: 'graph' },
            ]
            : [
                { value: 'graph', label: i18n('Graph'), icon: 'graph' },
                { value: 'timeline', label: i18n('Timeline'), icon: 'timeline' },
                { value: 'table', label: i18n('Data table'), icon: 'table' },
                { value: 'schema', label: i18n('Memory structure'), icon: 'blocks', dirty: Boolean(views.schema.isDirty?.()) },
                { value: 'settings', label: i18n('Settings'), icon: 'gear', dirty: Number(views.settings.dirtyCount?.() || 0) > 0 },
            ];
        put(clear(viewSwitch), segmented(
            viewTabs,
            state.view,
            (value) => store.set(isFullView(value) ? { view: value, drawer: '' } : { view: value }),
            {
                ariaLabel: i18n('Display'),
                iconOnlyMobile: !isSimple,
                className: isSimple ? 'ml-seg-simple' : '',
            },
        ));
        put(clear(topbarRight),
            !isSimple || !isFullView(state.view)
                ? h('button', { type: 'button', class: 'ml-searchbtn', onClick: () => palette.open(), 'aria-label': i18n('Search'), title: i18n('Search nodes, characters, events…') },
                    icon('search', { size: 15 }), h('span', { class: 'ml-searchbtn-text', text: i18n('Search nodes, characters, events…') }), kbd('Mod', 'K'))
                : null,
            !isSimple ? syncDot : null,
            iconButton('refresh', i18n('Refresh'), () => load({ manual: true }), { className: state.syncing ? 'is-spinning' : '' }),
            !hostApp ? iconButton(state.theme === 'dark' ? 'sun' : 'moon', i18n('Toggle theme'), () => app.toggleTheme()) : null,
            !isSimple && source.edit ? iconButton('plus', i18n('New memory'), () => openCreateNode(app)) : null,
            iconButton('sidebarRight', i18n('Details panel'), () => toggleInspector(), { className: 'ml-toggle-inspector', pressed: state.inspectorOpen }));
        if (!isSimple) renderSync();
    }

    function renderSync() {
        const state = store.get();
        syncDot.dataset.state = state.syncing ? 'syncing' : state.status === 'error' ? 'error' : 'live';
        syncDot.title = state.syncing ? i18n('Syncing') : model ? `${i18n('Synced')} · ${formatTime(model.loadedAt)}` : '';
        syncDot.textContent = '';
        put(syncDot, h('span', { class: 'ml-sync-dot', 'aria-hidden': 'true' }), h('span', { class: 'ml-sync-text', text: state.syncing ? i18n('Syncing') : i18n('Live') }));
    }

    function renderBottomNav() {
        const state = store.get();
        put(clear(bottomNav),
            h('button', { type: 'button', class: 'ml-bn-btn', 'aria-pressed': String(state.drawer === 'sidebar'), onClick: () => toggleSidebar() }, icon('filter', { size: 18 }), h('span', { text: i18n('Filters') })),
            h('button', { type: 'button', class: 'ml-bn-btn', onClick: () => palette.open() }, icon('search', { size: 18 }), h('span', { text: i18n('Search') })),
            h('button', { type: 'button', class: 'ml-bn-btn', 'aria-pressed': String(state.drawer === 'inspector'), onClick: () => toggleInspector() }, icon('doc', { size: 18 }), h('span', { text: i18n('Details') })));
    }

    function toggleSidebar() {
        const state = store.get();
        if (state.compact) store.set({ drawer: state.drawer === 'sidebar' ? '' : 'sidebar' });
        else store.set({ sidebarOpen: !state.sidebarOpen });
    }

    function toggleInspector() {
        const state = store.get();
        if (state.compact) store.set({ drawer: state.drawer === 'inspector' ? '' : 'inspector' });
        else store.set({ inspectorOpen: !state.inspectorOpen });
    }

    function applyLayoutClasses() {
        const state = store.get();
        const fullView = isFullView(state.view);
        if (!hostApp) root.dataset.theme = state.theme;
        root.classList.toggle('is-compact', state.compact);
        root.classList.toggle('is-simple', state.uiMode === 'simple');
        root.classList.toggle('is-touch', isTouch());
        root.classList.toggle('sidebar-open', !fullView && (state.compact ? state.drawer === 'sidebar' : state.sidebarOpen));
        root.classList.toggle('inspector-open', !fullView && (state.compact ? state.drawer === 'inspector' : state.inspectorOpen));
        root.classList.toggle('drawer-open', !fullView && state.compact && Boolean(state.drawer));
        root.classList.toggle('is-full-view', fullView);
        bottomNav.hidden = fullView;
        for (const wrap of stage.children) wrap.hidden = wrap.dataset.view !== state.view;
        renderState();
    }

    let loadingFrame = 0;
    function renderState() {
        const state = store.get();
        cancelAnimationFrame(loadingFrame);
        loadingFrame = 0;
        if (state.status === 'ready' || isFullView(state.view)) {
            stateLayer.hidden = true;
            return;
        }
        if (state.status === 'loading') {
            loadingFrame = requestAnimationFrame(() => {
                loadingFrame = 0;
                const current = store.get();
                if (destroyed || current.status !== 'loading' || isFullView(current.view)) return;
                stateLayer.hidden = false;
                clear(stateLayer);
                put(stateLayer, h('div', { class: 'ml-loading' }, h('div', { class: 'ml-spinner', 'aria-hidden': 'true' }), h('span', { text: i18n('Reading memory…') })));
            });
            return;
        }
        stateLayer.hidden = false;
        clear(stateLayer);
        const code = state.error?.code;
        const actions = h('div', { class: 'ml-empty-actions' },
            button(i18n('Refresh'), () => load({ manual: true }), { iconName: 'refresh' }),
            code === 'no-chat'
                ? button(i18n('Open settings'), () => store.set({ view: 'settings' }), { iconName: 'gear', className: 'ml-btn-ghost' })
                : null);
        put(stateLayer, emptyState('graph', i18n(ERROR_TEXT[code] || 'Failed to read'), code ? '' : String(state.error?.message || ''), actions));
    }

    function renderAll() {
        applyLayoutClasses();
        renderTopbar();
        renderBottomNav();
        renderState();
        sidebar.render();
        inspector.render();
        if (model || isFullView(store.get().view)) views[store.get().view].render();
    }

    // ----- Data -----------------------------------------------------------
    let loadToken = 0;
    async function load({ manual = false } = {}) {
        const token = ++loadToken;
        store.set(model ? { syncing: true } : { status: 'loading', syncing: true });
        try {
            const snapshot = await source.load();
            if (token !== loadToken || destroyed) return;
            const chatChanged = model && snapshot.chatKey !== model.chatKey;
            setDisplayLabels(buildLabelMaps(snapshot.schema?.types, snapshot.columnLabels));
            model = buildModel(snapshot);
            for (const view of Object.values(views)) view.invalidate?.();
            const patch = { status: 'ready', error: null, syncing: false };
            if (chatChanged || (store.get().selectedId && !model.nodes.has(store.get().selectedId))) {
                patch.selectedId = '';
                patch.filters = defaultFilters();
            }
            store.set(patch);
            renderAll();
            if (manual && !chatChanged) showToast(i18n('Synced'));
        } catch (err) {
            if (token !== loadToken || destroyed) return;
            console.warn('[memory-graph/lens] load failed', err);
            views.schema.invalidate?.();
            views.settings?.invalidate?.();
            const code = err?.code || '';
            const message = String(err?.message || err);
            if (code === 'no-chat' || !model) {
                model = null;
                store.set({ status: 'error', error: { code, message }, syncing: false });
            } else {
                store.set({ syncing: false, error: { code, message } });
                showToast(message || i18n(ERROR_TEXT[code] || 'Failed to read'), { error: true });
            }
            renderAll();
        }
    }
    const scheduleReload = debounce(function retry() {
        if (isEditing()) { setTimeout(() => scheduleReload(), 600); return; }
        load();
    }, 400);
    const unsubscribeSource = source.subscribe?.(() => scheduleReload()) || (() => {});
    // 订阅工作台注册表状态变化，实时响应顶部「奶人版 | 高级版」模式切换
    const syncUiModeFromHost = () => {
        if (destroyed) return;
        const nextMode = resolveUiMode(hostApp);
        if (nextMode === store.get().uiMode) return;
        const patch = { uiMode: nextMode };
        if (nextMode === 'simple' && (store.get().view === 'schema' || !model || !model.nodes?.size || !app.isMemoryEnabled())) {
            patch.view = 'settings';
            patch.drawer = '';
        }
        store.set(patch);
    };
    const unsubscribeWorkbench = globalThis.Luker?.getContext?.()?.workbench?.subscribe?.(syncUiModeFromHost) || (() => {});

    // ----- Reactions ------------------------------------------------------
    store.subscribe((state, changed) => {
        if (changed.has('theme')) {
            if (!hostApp) root.dataset.theme = state.theme;
            views.graph.onThemeChange?.();
        }
        if (changed.has('uiMode')) {
            applyLayoutClasses();
            renderTopbar();
            views.settings?.onUiModeChange?.(state.uiMode);
            if (state.view === 'graph' && model) views.graph.render();
        }
        if (changed.has('compact') || changed.has('drawer') || changed.has('sidebarOpen') || changed.has('inspectorOpen') || changed.has('view')) {
            applyLayoutClasses();
            requestAnimationFrame(() => views.graph.onResize?.());
        }
        if (changed.has('view')) {
            const view = views[state.view];
            if (state.view === 'settings' || (model && !isFullView(state.view))) view.render();
            view.onShow?.();
        }
        if (changed.has('graphLayout') || changed.has('timelineOrder')) {
            if (model) views[state.view].render();
        }
        if (changed.has('filters')) {
            if (model) views[state.view].render();
            sidebar.render();
        }
        if (changed.has('selectedId')) {
            inspector.render();
            views[state.view].onSelectionChange?.();
        }
        if (changed.has('matchIds')) views.graph.onMatchesChange?.();
        if (changed.has('syncing') || changed.has('status')) renderSync();
        if (changed.has('theme') || changed.has('view') || changed.has('inspectorOpen') || changed.has('syncing') || changed.has('compact')) renderTopbar();
        if (changed.has('drawer') || changed.has('compact')) renderBottomNav();
    });

    const computeCompact = () => {
        const w = root.clientWidth;
        if (w > 0) return w <= 860;
        return Boolean(compactMql?.matches || hostApp?.isCompact?.());
    };
    const syncWidthTier = () => {
        const w = root.clientWidth;
        if (w <= 0) return;
        const tier = w <= 1060 ? 'narrow' : (w <= 1300 ? 'mid' : 'wide');
        if (root.dataset.widthTier !== tier) root.dataset.widthTier = tier;
    };
    const syncCompact = () => {
        syncWidthTier();
        const next = computeCompact();
        if (next !== store.get().compact) store.set({ compact: next, drawer: '' });
    };
    compactMql?.addEventListener?.('change', syncCompact);
    const onResize = debounce(() => {
        syncCompact();
        views.graph.onResize?.();
    }, 120);
    globalThis.addEventListener('resize', onResize);
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
        syncWidthTier();
        onResize();
    }) : null;
    resizeObserver?.observe(root);

    function isTypingTarget(target) {
        return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    }

    function handleEscape() {
        if (modalClosers.length) {
            const top = modalClosers[modalClosers.length - 1];
            top?.();
            return true;
        }
        if (palette.isOpen()) { palette.close(); return true; }
        if (dialog.isOpen()) { dialog.close(); return true; }
        if (isFullView(store.get().view) && views[store.get().view].onEscape?.()) return true;
        if (store.get().drawer) { store.set({ drawer: '' }); return true; }
        if (store.get().matchIds) { app.setMatches(null); return true; }
        if (store.get().selectedId) { app.select(''); return true; }
        return false;
    }

    function onKeydown(event) {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            event.stopPropagation();
            if (palette.isOpen()) palette.close(); else palette.open();
            return;
        }
        if (palette.isOpen()) return;
        if (event.key === 'Escape') {
            if (handleEscape()) {
                event.stopPropagation();
            }
            return;
        }
        if (isTypingTarget(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === '/') {
            event.preventDefault();
            palette.open();
        } else if (['1', '2', '3', '4', '5'].includes(event.key)) {
            const list = store.get().uiMode === 'simple'
                ? ['settings', 'timeline', 'table', 'graph']
                : ['graph', 'timeline', 'table', 'schema', 'settings'];
            const target = list[Number(event.key) - 1];
            if (target) store.set(isFullView(target) ? { view: target, drawer: '' } : { view: target });
        } else if (event.key === '[') {
            toggleSidebar();
        } else if (event.key === ']') {
            toggleInspector();
        }
    }
    root.addEventListener('keydown', onKeydown);

    // ----- Mount ----------------------------------------------------------
    container.appendChild(root);
    syncWidthTier();
    const hostThemeTarget = hostApp ? root.closest('[data-theme]') : null;
    const hostThemeObserver = hostThemeTarget && typeof MutationObserver === 'function'
        ? new MutationObserver(() => {
            requestAnimationFrame(() => views.graph.onThemeChange?.());
        })
        : null;
    hostThemeObserver?.observe(hostThemeTarget, { attributes: true, attributeFilter: ['data-theme'] });
    renderAll();
    load();

    function applyOpts(nextOpts) {
        if (!nextOpts || typeof nextOpts !== 'object') return;
        if (VALID_VIEWS.has(nextOpts.subview)) {
            store.set(isFullView(nextOpts.subview) ? { view: nextOpts.subview, drawer: '' } : { view: nextOpts.subview });
        }
        if (nextOpts.focusId) {
            app.select(nextOpts.focusId);
        }
    }

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        cancelAnimationFrame(loadingFrame);
        clearTimeout(toastTimer);
        scheduleReload.cancel();
        onResize.cancel?.();
        resizeObserver?.disconnect();
        hostThemeObserver?.disconnect();
        unsubscribeSource();
        unsubscribeWorkbench();
        compactMql?.removeEventListener?.('change', syncCompact);
        globalThis.removeEventListener('resize', onResize);
        while (modalClosers.length) modalClosers.pop()?.();
        for (const view of Object.values(views)) view.destroy?.();
        root.remove();
    }

    return {
        show(showOpts) {
            applyOpts(showOpts);
            syncCompact();
            requestAnimationFrame(() => views.graph.onResize?.());
        },
        hide() {},
        update(nextOpts) {
            applyOpts(nextOpts);
        },
        onEscape: handleEscape,
        onSnapshot() {
            views.settings?.invalidate?.();
            views.schema?.invalidate?.();
            scheduleReload();
        },
        unsavedCount: () => Number(views.settings.dirtyCount?.() || 0) + (views.schema.isDirty?.() ? 1 : 0),
        destroy,
        reload: () => load({ manual: true }),
        app,
    };
}
