// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolvePublicAssetUrl } from '../../../lib/asset-url.js';
import { h, clear, put } from '../../../lens-shared/util.js';
import { segmented } from '../../../lens-shared/ui.js';
import { createStudioView } from './views/studio-view.js';
import { createCharactersView } from './views/characters-view.js';
import { createRunView } from './views/run-view.js';
import { openCharacterBuilderDialog } from './views/character-builder-dialog.js';
import { getSdSettingsStore } from '../settings-store.js';
import { resolveSdConnectionBinding } from '../connection-binding.js';
import { formatCompactSizingBadge } from '../size-policy.js';
import { openSdExtensionSettings } from '../jump-to-settings.js';
import { icon } from './icons.js';
import { i18n } from './i18n.js';

const STYLE_LINK_ID = 'luker-sd-lens-css';
const VALID_SUBVIEWS = new Set(['studio', 'characters', 'run']);

export function ensureSdLensStyles(doc = globalThis.document) {
    if (!doc?.head) return;
    if (!doc.getElementById(STYLE_LINK_ID)) {
        const link = doc.createElement('link');
        link.id = STYLE_LINK_ID;
        link.rel = 'stylesheet';
        link.href = resolvePublicAssetUrl('scripts/extensions/stable-diffusion/lens/style.css');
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

    let activeView = VALID_SUBVIEWS.has(opts?.subview) ? opts.subview : 'studio';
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
        isHostOpen() {
            return hostApp?.isOpen?.() !== false;
        },
        openStudioSession(sessionId) {
            const targetId = String(sessionId || '').trim();
            if (typeof hostApp?.open === 'function') {
                return hostApp.open({
                    ws: 'sd',
                    subview: 'studio',
                    ...(targetId ? { sessionId: targetId } : {}),
                });
            }
            app.switchView('studio', targetId ? { sessionId: targetId } : {});
            return { opened: true };
        },
        hasBackgroundNotifier() {
            return typeof hostApp?.notifyBackgroundResult === 'function';
        },
        notifyBackgroundResult(payload) {
            return hostApp?.notifyBackgroundResult?.(payload);
        },
        dismissBackgroundNotification(id) {
            hostApp?.dismissBackgroundNotification?.(id);
        },
    };

    const views = {
        studio: createStudioView(app),
        characters: createCharactersView(app),
        run: createRunView(app),
    };

    function renderTopBar() {
        clear(topBar);
        const navOptions = [
            { value: 'studio', label: i18n('Image Studio'), iconName: 'image', tone: 'sd' },
            { value: 'characters', label: i18n('Character Archive'), iconName: 'users', dirty: Boolean(views.characters.isDirty?.()) },
            { value: 'run', label: i18n('Run Traces'), iconName: 'run' },
        ];
        const seg = segmented(navOptions, activeView, (next) => {
            app.switchView(next);
        }, {
            ariaLabel: i18n('Image Generation'),
            renderIcon: icon,
            iconOnlyMobile: true,
        });
        const segBtns = seg.querySelectorAll('.lw-seg-btn');
        navOptions.forEach((opt, idx) => {
            if (segBtns[idx]) segBtns[idx].dataset.sdNav = opt.value;
        });

        const hostContext = getContext?.();
        const sdSettings = hostContext?.extensionSettings?.sd || {};
        let effectiveGoogleApi = sdSettings.google_api || 'makersuite';
        try {
            const binding = resolveSdConnectionBinding(sdSettings, hostContext);
            if (binding.googleApi) {
                effectiveGoogleApi = binding.googleApi;
            }
        } catch {
            // Keep settings fallback when profile is missing/invalid.
        }
        const badge = formatCompactSizingBadge(sdSettings, { translate: i18n, effectiveGoogleApi });
        const jumpHint = i18n('Open Image Generation settings');
        const pillTitle = badge.text ? `${badge.text} — ${jumpHint}` : jumpHint;
        const settingsPill = h('button', {
            type: 'button',
            class: 'sdlens-settings-pill',
            'data-sd-role': 'settings-shortcut',
            title: pillTitle,
            'aria-label': pillTitle,
            onClick: () => {
                hostApp?.collapse?.();
                openSdExtensionSettings({
                    context: getContext?.(),
                    targetId: 'sd_sizing_section',
                    collapseWorkbench: true,
                    doc: root.ownerDocument || globalThis.document,
                });
            },
        },
        icon('gear', { size: 14, className: 'sdlens-settings-pill-icon' }),
        h('span', { class: 'sdlens-settings-pill-text' }, badge.text || jumpHint));

        put(topBar, seg, settingsPill);
    }

    function renderShell(viewOpts = {}) {
        renderTopBar();
        clear(body);
        const current = views[activeView] || views.studio;
        put(body, current.el);
        current.show?.(viewOpts);
    }

    container.appendChild(root);
    renderShell(opts || {});

    let destroyed = false;
    let syncQueued = false;
    const cleanups = [];
    function runSyncFromSnapshot() {
        syncQueued = false;
        if (destroyed) return;
        void views.studio.onSnapshot?.();
        const active = root.ownerDocument?.activeElement || globalThis.document?.activeElement;
        if (!active || !topBar.contains(active)) {
            renderTopBar();
        }
    }
    function syncFromSnapshot() {
        if (destroyed || syncQueued) return;
        syncQueued = true;
        queueMicrotask(runSyncFromSnapshot);
    }

    const hostCtx = getContext?.();
    const hostEvents = [
        hostCtx?.eventTypes?.SETTINGS_UPDATED,
        hostCtx?.eventTypes?.CONNECTION_PROFILE_LOADED,
        hostCtx?.eventTypes?.CONNECTION_PROFILE_UPDATED,
    ].filter(Boolean);
    if (hostCtx?.eventSource?.on && hostEvents.length > 0) {
        const onHostEvent = () => syncFromSnapshot();
        for (const evt of hostEvents) {
            hostCtx.eventSource.on(evt, onHostEvent);
            cleanups.push(() => {
                if (typeof hostCtx.eventSource.off === 'function') {
                    hostCtx.eventSource.off(evt, onHostEvent);
                } else if (typeof hostCtx.eventSource.removeListener === 'function') {
                    hostCtx.eventSource.removeListener(evt, onHostEvent);
                }
            });
        }
    }

    const store = getSdSettingsStore();
    if (typeof store?.subscribe === 'function') {
        const unsubStore = store.subscribe(() => syncFromSnapshot());
        if (typeof unsubStore === 'function') cleanups.push(unsubStore);
    }

    const doc = root.ownerDocument || globalThis.document;
    if (doc?.addEventListener) {
        const onCapabilitiesUpdated = () => syncFromSnapshot();
        doc.addEventListener('sd:capabilities-updated', onCapabilitiesUpdated);
        cleanups.push(() => doc.removeEventListener('sd:capabilities-updated', onCapabilitiesUpdated));
    }

    return {
        show(showOpts = {}) {
            if (VALID_SUBVIEWS.has(showOpts?.subview)) {
                activeView = showOpts.subview;
            }
            renderShell(showOpts || {});
        },
        hide() {},
        update(nextOpts = {}) {
            if (VALID_SUBVIEWS.has(nextOpts?.subview)) {
                activeView = nextOpts.subview;
            }
            renderShell(nextOpts || {});
        },
        onSnapshot() {
            syncFromSnapshot();
        },
        onEscape: () => false,
        unsavedCount: () => (views.characters.isDirty?.() ? 1 : 0),
        destroy() {
            destroyed = true;
            while (cleanups.length > 0) {
                const unsub = cleanups.pop();
                try { unsub?.(); } catch { /* ignore */ }
            }
            views.studio.destroy?.();
            views.characters.destroy?.();
            views.run.destroy?.();
            root.remove();
        },
    };
}
