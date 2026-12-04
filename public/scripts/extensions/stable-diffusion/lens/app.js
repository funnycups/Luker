// SPDX-License-Identifier: AGPL-3.0-or-later

import { h, clear, put } from '../../../lens-shared/util.js';
import { segmented } from '../../../lens-shared/ui.js';
import { createSimplePresetsView } from './views/simple-presets-view.js';
import { createStudioView } from './views/studio-view.js';
import { createCharactersView } from './views/characters-view.js';
import { createRunView } from './views/run-view.js';
import { openCharacterBuilderDialog } from './views/character-builder-dialog.js';
import { icon } from './icons.js';
import { i18n } from './i18n.js';
import { sdSimpleText } from './simple-presets.js';

const STYLE_LINK_ID = 'luker-sd-lens-css';
const VALID_SUBVIEWS = new Set(['presets', 'studio', 'characters', 'run']);

export function ensureSdLensStyles(doc = globalThis.document) {
    if (!doc?.head) return;
    if (!doc.getElementById(STYLE_LINK_ID)) {
        const link = doc.createElement('link');
        link.id = STYLE_LINK_ID;
        link.rel = 'stylesheet';
        link.href = new URL('./style.css', import.meta.url).href;
        doc.head.appendChild(link);
    }
}

export function mountSdLens({
    container,
    hostApp = null,
    opts = null,
    getContext = () => globalThis.Luker?.getContext?.(),
    getRunStore = () => null,
    imageService = null,
} = {}) {
    ensureSdLensStyles(container?.ownerDocument || globalThis.document);

    function resolveUiMode() {
        const ctx = getContext?.();
        if (typeof ctx?.workbench?.getUiMode === 'function') {
            return ctx.workbench.getUiMode() === 'advanced' ? 'advanced' : 'simple';
        }
        const stored = ctx?.extensionSettings?.workbench?.uiMode;
        if (stored === 'simple' || stored === 'advanced') {
            return stored;
        }
        return 'simple';
    }

    let currentUiMode = resolveUiMode();
    let activeView = VALID_SUBVIEWS.has(opts?.subview)
        ? opts.subview
        : (currentUiMode === 'simple' ? 'presets' : 'studio');
    const root = h('div', {
        class: 'lw-surface sdlens',
        role: 'region',
        'aria-label': i18n('Image Generation'),
        tabIndex: -1,
    });
    const topBar = h('header', { class: 'sdlens-top' });
    const body = h('div', { class: 'sdlens-body' });
    put(root, topBar, body);

    const app = {
        root,
        hostApp,
        getContext,
        getRunStore,
        imageService,
        toast(message, toastOpts = {}) {
            if (typeof hostApp?.toast === 'function') {
                hostApp.toast(message, toastOpts);
                return;
            }
            if (toastOpts?.error) {
                globalThis.toastr?.error?.(message, i18n('Image Generation'));
            } else {
                globalThis.toastr?.info?.(message, i18n('Image Generation'));
            }
        },
        recordHistory({ label, title, from, lines, undo }) {
            if (typeof hostApp?.history?.record === 'function' && typeof undo === 'function') {
                hostApp.history.record({
                    ws: 'sd',
                    title: String(title || label || ''),
                    from: String(from || i18n('Image Generation')),
                    lines: Array.isArray(lines) ? lines : [],
                    undo,
                });
            }
        },
        switchView(viewId, viewOpts = {}) {
            if (!VALID_SUBVIEWS.has(viewId)) return;
            activeView = viewId;
            renderShell(viewOpts);
        },
        openCharacterBuilderDialog(dialogOpts = {}) {
            return openCharacterBuilderDialog({ app, ...dialogOpts });
        },
        notifyDirty() {
            renderTopBar();
            hostApp?.refreshBadges?.();
        },
    };

    const views = {
        presets: createSimplePresetsView(app),
        studio: createStudioView(app),
        characters: createCharactersView(app),
        run: createRunView(app),
    };

    function renderTopBar() {
        clear(topBar);
        const ctx = getContext?.();
        const isSimple = resolveUiMode() === 'simple';
        // 奶人版仅展示「画图预设」与「画室」2 个直白中文页签，彻底隐藏角色库与运行轨迹调试页
        const navOptions = isSimple
            ? [
                { value: 'presets', label: sdSimpleText('tabPresets', ctx), iconName: 'spark', tone: 'sd' },
                { value: 'studio', label: sdSimpleText('tabStudio', ctx), iconName: 'image', tone: 'sd' },
            ]
            : [
                { value: 'studio', label: i18n('Image Studio'), iconName: 'image', tone: 'sd' },
                { value: 'characters', label: i18n('Character Archive'), iconName: 'users', dirty: Boolean(views.characters.isDirty?.()) },
                { value: 'run', label: i18n('Run Traces'), iconName: 'run' },
            ];
        const seg = segmented(navOptions, activeView, (next) => {
            app.switchView(next);
        }, {
            ariaLabel: i18n('Image Generation'),
            renderIcon: icon,
            iconOnlyMobile: !isSimple,
        });
        const segBtns = seg.querySelectorAll('.lw-seg-btn');
        navOptions.forEach((opt, idx) => {
            if (segBtns[idx]) segBtns[idx].dataset.sdNav = opt.value;
        });
        put(topBar, seg);
    }

    function renderShell(viewOpts = {}) {
        currentUiMode = resolveUiMode();
        renderTopBar();
        clear(body);
        const fallbackView = currentUiMode === 'simple' ? views.presets : views.studio;
        const current = views[activeView] || fallbackView;
        put(body, current.el);
        current.show?.(viewOpts);
    }

    // 订阅工作台 uiMode 与注册表刷新，实现奶人版 ↔ 高级版实时无缝切换
    let destroyed = false;
    const wbUnsubscribes = [];
    const onWorkbenchChange = () => {
        if (destroyed) return;
        const nextMode = resolveUiMode();
        if (nextMode !== currentUiMode) {
            currentUiMode = nextMode;
            if (nextMode === 'simple' && (activeView === 'characters' || activeView === 'run')) {
                activeView = 'presets';
            } else if (nextMode === 'advanced' && activeView === 'presets') {
                activeView = 'studio';
            }
            renderShell({});
            return;
        }
        if (activeView === 'presets') {
            views.presets.show?.();
        }
    };
    const wb = getContext?.()?.workbench;
    if (typeof wb?.subscribe === 'function') {
        const unsub = wb.subscribe(onWorkbenchChange);
        if (typeof unsub === 'function') wbUnsubscribes.push(unsub);
    }
    if (typeof wb?.onUiModeChange === 'function') {
        const unsub = wb.onUiModeChange(onWorkbenchChange);
        if (typeof unsub === 'function') wbUnsubscribes.push(unsub);
    }

    container.appendChild(root);
    renderShell(opts || {});

    return {
        show(showOpts = {}) {
            currentUiMode = resolveUiMode();
            if (VALID_SUBVIEWS.has(showOpts?.subview)) {
                activeView = showOpts.subview;
            } else if (currentUiMode === 'simple' && (activeView === 'characters' || activeView === 'run')) {
                activeView = 'presets';
            } else if (currentUiMode === 'advanced' && activeView === 'presets') {
                activeView = 'studio';
            }
            renderShell(showOpts || {});
        },
        hide() {},
        update(nextOpts = {}) {
            currentUiMode = resolveUiMode();
            if (VALID_SUBVIEWS.has(nextOpts?.subview)) {
                activeView = nextOpts.subview;
            } else if (currentUiMode === 'simple' && (activeView === 'characters' || activeView === 'run')) {
                activeView = 'presets';
            } else if (currentUiMode === 'advanced' && activeView === 'presets') {
                activeView = 'studio';
            }
            renderShell(nextOpts || {});
        },
        onEscape: () => false,
        unsavedCount: () => (views.characters.isDirty?.() ? 1 : 0),
        destroy() {
            destroyed = true;
            for (const unsub of wbUnsubscribes.splice(0)) {
                try {
                    unsub?.();
                } catch {
                    // 忽略清理异常
                }
            }
            views.presets.destroy?.();
            views.studio.destroy?.();
            views.characters.destroy?.();
            views.run.destroy?.();
            root.remove();
        },
    };
}
