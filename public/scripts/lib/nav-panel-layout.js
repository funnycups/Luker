// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Viewport breakpoint matching `public/css/mobile-styles.css`
 * (`@media screen and (max-width: 1000px)`), where top-bar drawers stack at
 * full viewport width without persistent sidebars.
 */
export const NAV_PANEL_NARROW_VIEWPORT_QUERY = '(max-width: 1000px)';

const NARROW_VIEWPORT_WIDTH_PX = 1000;

/**
 * Threshold in `vw` matching `public/style.css` (`.fillLeft, .fillRight`
 * `--fullscreenNavPanels: calc((var(--sheldWidth) - 74.5vw) * 1000)`), above
 * which side navigation panels expand to full viewport width.
 */
export const FULLSCREEN_SIDE_NAV_CHAT_WIDTH_VW = 74.5;

/**
 * Checks whether the current viewport matches the narrow single-drawer CSS breakpoint.
 * @param {Window | typeof globalThis | null | undefined} [win]
 * @returns {boolean}
 */
export function isNarrowDrawerViewport(win = globalThis.window) {
    if (typeof win?.matchMedia === 'function') {
        return Boolean(win.matchMedia(NAV_PANEL_NARROW_VIEWPORT_QUERY)?.matches);
    }
    if (typeof win?.innerWidth === 'number' && Number.isFinite(win.innerWidth) && win.innerWidth > 0) {
        return win.innerWidth <= NARROW_VIEWPORT_WIDTH_PX;
    }
    return false;
}

/**
 * Checks whether the runtime is an iOS or iPadOS touch device where
 * `@supports (-webkit-touch-callout: none)` renders drawers at full width
 * even when iPadOS reports a desktop Macintosh user agent.
 * @param {Window | typeof globalThis | null | undefined} [win]
 * @returns {boolean}
 */
export function isIosTouchDevice(win = globalThis.window) {
    const nav = win?.navigator ?? globalThis.navigator;
    const platform = String(nav?.platform || '');
    const maxTouchPoints = Number(nav?.maxTouchPoints || 0);
    return /iPad|iPhone|iPod/.test(platform) || (platform === 'MacIntel' && maxTouchPoints > 1);
}

/**
 * Checks whether the runtime is inside the Android native WebView shell,
 * which forces `--sheldWidth: 100vw` full-width layout.
 * @param {Window | typeof globalThis | null | undefined} [win]
 * @returns {boolean}
 */
export function isAndroidAppShell(win = globalThis.window) {
    return typeof win?.LukerAndroid === 'object' && win.LukerAndroid !== null;
}

/**
 * Returns true when all top-bar drawers render as full-screen mutually
 * exclusive overlays without persistent sidebars.
 * @param {{ win?: Window | typeof globalThis | null, isMobileDevice?: boolean }} [options]
 * @returns {boolean}
 */
export function isSingleDrawerViewport({ win = globalThis.window, isMobileDevice = false } = {}) {
    return Boolean(isMobileDevice)
        || isNarrowDrawerViewport(win)
        || isAndroidAppShell(win)
        || isIosTouchDevice(win);
}

/**
 * Returns true when `--sheldWidth` exceeds `74.5vw`, causing `.fillLeft` and
 * `.fillRight` panels to expand to full viewport width on wide screens.
 * @param {Document | null | undefined} [doc]
 * @returns {boolean}
 */
export function isSideNavFullscreenByChatWidth(doc = globalThis.document) {
    const raw = String(doc?.documentElement?.style?.getPropertyValue('--sheldWidth') || '').trim();
    const match = /^([0-9]+(?:\.[0-9]+)?)vw$/i.exec(raw);
    return Boolean(match && Number(match[1]) > FULLSCREEN_SIDE_NAV_CHAT_WIDTH_VW);
}

/**
 * Determines whether a specific drawer panel element is allowed to remain
 * pinned open alongside other drawers in the current layout.
 * @param {Element | null | undefined} panelEl
 * @param {{ win?: Window | typeof globalThis | null, doc?: Document | null, isMobileDevice?: boolean }} [options]
 * @returns {boolean}
 */
export function canPanelStayPinned(panelEl, { win = globalThis.window, doc = globalThis.document, isMobileDevice = false } = {}) {
    if (isSingleDrawerViewport({ win, isMobileDevice })) {
        return false;
    }
    const isSidePanel = Boolean(
        panelEl?.classList
        && (panelEl.classList.contains('fillLeft') || panelEl.classList.contains('fillRight')),
    );
    if (isSidePanel && isSideNavFullscreenByChatWidth(doc)) {
        return false;
    }
    return true;
}

/**
 * Collects currently open drawers and top-bar icons that should be closed when
 * switching drawers or clicking outside, honoring pinned state only for panels
 * that can stay pinned in the current layout.
 * @param {{ win?: Window | typeof globalThis | null, doc?: Document | null, isMobileDevice?: boolean }} [options]
 * @returns {{ drawers: Element[], icons: Element[] }}
 */
export function collectClosableOpenDrawersAndIcons({ win = globalThis.window, doc = globalThis.document, isMobileDevice = false } = {}) {
    if (!doc) {
        return { drawers: [], icons: [] };
    }
    const context = { win, doc, isMobileDevice };
    const drawers = Array.from(doc.querySelectorAll('.openDrawer')).filter((el) => {
        if (!el.classList.contains('pinnedOpen')) {
            return true;
        }
        return !canPanelStayPinned(el, context);
    });
    const icons = Array.from(doc.querySelectorAll('.openIcon')).filter((iconEl) => {
        if (!iconEl.classList.contains('drawerPinnedOpen')) {
            return true;
        }
        const drawerContent = iconEl.closest?.('.drawer')?.querySelector?.('.drawer-content') ?? null;
        return !canPanelStayPinned(drawerContent, context);
    });
    return { drawers, icons };
}

/**
 * Subscribes to layout transitions that affect whether nav panels can stay
 * pinned (crossing the narrow viewport breakpoint or `--sheldWidth` crossing
 * the fullscreen side-nav threshold).
 * @param {() => void} callback
 * @param {{ win?: Window | typeof globalThis | null, doc?: Document | null }} [options]
 * @returns {() => void}
 */
export function subscribeNavPanelLayoutChanges(callback, { win = globalThis.window, doc = globalThis.document } = {}) {
    const cleanups = [];

    if (typeof win?.matchMedia === 'function') {
        const mql = win.matchMedia(NAV_PANEL_NARROW_VIEWPORT_QUERY);
        if (mql) {
            if (typeof mql.addEventListener === 'function') {
                mql.addEventListener('change', callback);
                cleanups.push(() => mql.removeEventListener('change', callback));
            } else if (typeof mql.addListener === 'function') {
                mql.addListener(callback);
                cleanups.push(() => mql.removeListener(callback));
            }
        }
    }

    const MutationObserverClass = win?.MutationObserver ?? globalThis.MutationObserver;
    const rootEl = doc?.documentElement ?? null;
    if (typeof MutationObserverClass === 'function' && rootEl) {
        let lastFullscreenSideNav = isSideNavFullscreenByChatWidth(doc);
        const observer = new MutationObserverClass(() => {
            const nextFullscreenSideNav = isSideNavFullscreenByChatWidth(doc);
            if (nextFullscreenSideNav !== lastFullscreenSideNav) {
                lastFullscreenSideNav = nextFullscreenSideNav;
                callback();
            }
        });
        observer.observe(rootEl, { attributes: true, attributeFilter: ['style'] });
        cleanups.push(() => observer.disconnect());
    }

    return () => {
        for (const cleanup of cleanups) {
            cleanup();
        }
    };
}
