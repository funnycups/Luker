// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The floating window: title bar (drag, double-click / double-tap to maximise),
// resize grips, maximise / collapse, and the entry pill. The pill is the
// workbench's resident entry point: it stays in a corner whenever the window is
// folded away, can be dragged, and remembers where it was put. Desktop (`box`)
// and narrow mobile (`mobileBox`, <= 640px) floating geometries are persisted
// independently.

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../lens-shared/util.js';
import { iconButton } from '../../lens-shared/ui.js';
import { icon } from '../icons.js';
import { fitToViewport } from '../viewport.js';
import { defaultBox, clampBox, compactDefaultBox, clampCompactBox, maxBox, pillPos, clampPill, isCompactWidth, parseSavedBox, COMPACT_QUERY } from '../model/geometry.js';
import { loadPrefs, savePrefs } from '../prefs.js';

/**
 * @param {{ title: string, onThemeToggle(): void, theme: () => string, defaultSize?: () => string, startCollapsed?: boolean, pillVisible?: () => boolean, onExpand?(): void, onCollapse?(): void, onLayout?: (info: { compact: boolean, width: number, height: number }) => void }} options
 * @returns {{ layer: HTMLElement, body: HTMLElement, win: HTMLElement, setContext(text: string): void, setPill(...nodes: any[]): void, setMaximised(next: boolean): void, resetPosition(): void, refresh(): void, collapse(): void, expand(): void, toggle(): void, isCollapsed(): boolean, isCompact(): boolean, paintTheme(): void, focus(): void, destroy(): void }}
 */
export function createWindow({ title, onThemeToggle, theme, defaultSize = null, startCollapsed = false, pillVisible = () => true, onExpand = null, onCollapse = null, onLayout = null }) {
    const prefs = loadPrefs();
    let box = parseSavedBox(prefs.box);
    let mobileBox = parseSavedBox(prefs.mobileBox);
    const configuredDefault = () => {
        const val = typeof defaultSize === 'function' ? defaultSize() : '';
        return val === 'large' || val === 'small' ? val : '';
    };
    let maximised = typeof prefs.maximised === 'boolean'
        ? prefs.maximised
        : configuredDefault() === 'large';
    let pillAt = prefs.pill && typeof prefs.pill === 'object' ? prefs.pill : null;
    let mobilePillAt = prefs.mobilePill && typeof prefs.mobilePill === 'object' ? prefs.mobilePill : null;
    let collapsed = Boolean(startCollapsed);
    let compact = false;
    let hadInitialApply = false;
    let lastLayoutKey = '';
    let vw = globalThis.innerWidth || 1280;
    let vh = globalThis.innerHeight || 800;
    let pillRaf = 0;
    let cancelBarDrag = null;
    let cancelPillDrag = null;
    let cancelBottomResize = null;
    let cancelCornerResize = null;
    const compactMql = globalThis.matchMedia?.(COMPACT_QUERY);

    function syncViewportSize() {
        const vv = globalThis.visualViewport;
        const nextW = Math.round(vv?.width ?? globalThis.innerWidth ?? vw);
        const nextH = Math.round(vv?.height ?? globalThis.innerHeight ?? vh);
        if (nextW > 0) vw = nextW;
        if (nextH > 0) vh = nextH;
    }

    function resolveCompact() {
        const layoutW = Number(globalThis.innerWidth);
        return isCompactWidth(Number.isFinite(layoutW) && layoutW > 0 ? Math.round(layoutW) : vw);
    }

    function cancelActiveGestures() {
        cancelBarDrag?.();
        cancelPillDrag?.();
        cancelBottomResize?.();
        cancelCornerResize?.();
    }

    const ctx = h('span', { class: 'wb-title-ctx' });
    const themeBtn = iconButton('sun', i18n('Toggle light/dark'), () => { onThemeToggle(); paintTheme(); }, { renderIcon: icon });
    const maxBtn = iconButton('max', i18n('Maximize'), () => toggleMax(), { className: 'wb-ctl-max', renderIcon: icon });
    const bar = h('header', { class: 'wb-titlebar' },
        h('span', { class: 'wb-mark', 'aria-hidden': 'true' }, icon('mark', { size: 16 })),
        h('span', { class: 'wb-title', text: title }),
        ctx,
        h('span', { class: 'wb-spacer' }),
        themeBtn,
        maxBtn,
        iconButton('x', i18n('Fold to corner'), () => collapse(), { className: 'is-close', renderIcon: icon }));
    const body = h('div', { class: 'wb-body' });
    const bottomGrip = h('div', { class: 'wb-resize-y', 'aria-hidden': 'true' });
    const grip = h('div', { class: 'wb-resize', 'aria-hidden': 'true' });
    const win = h('section', { class: 'wb-win', role: 'dialog', 'aria-label': title, tabIndex: -1 }, bar, body, bottomGrip, grip);
    const pill = h('button', { type: 'button', class: 'wb-pill', hidden: true, 'aria-label': i18nFormat('Open the ${0}', title), title: i18nFormat('Open ${0} (draggable)', title) });
    const layer = h('div', { class: 'wbench lw-surface', style: { position: 'fixed' }, dataset: { theme: theme() } }, win, pill);

    function paintTheme() {
        layer.dataset.theme = theme();
        clear(themeBtn);
        put(themeBtn, icon(theme() === 'dark' ? 'sun' : 'moon'));
    }

    const NARROW_MAIN_MAX_W = 880;
    const DRAWER_SIDE_MAX_W = 720;
    const SHORT_WIN_MAX_H = 480;

    function syncLayoutClasses(b) {
        const narrowMain = !compact && b.width < NARROW_MAIN_MAX_W;
        const drawerSide = !compact && b.width < DRAWER_SIDE_MAX_W;
        const short = b.height <= SHORT_WIN_MAX_H;
        layer.classList.toggle('is-compact', compact);
        layer.classList.toggle('is-narrow-main', narrowMain);
        layer.classList.toggle('is-drawer-side', drawerSide);
        layer.classList.toggle('is-short', short);
        const key = `${compact ? 1 : 0}:${narrowMain ? 1 : 0}:${drawerSide ? 1 : 0}:${short ? 1 : 0}`;
        if (key !== lastLayoutKey) {
            lastLayoutKey = key;
            onLayout?.({ compact, narrowMain, drawerSide, short, width: b.width, height: b.height });
        }
    }

    function renderedBox() {
        if (maximised) return maxBox(vw, vh);
        if (compact) return clampCompactBox(mobileBox || compactDefaultBox(vw, vh), vw, vh);
        return clampBox(box || defaultBox(vw, vh), vw, vh);
    }

    function apply() {
        const nextCompact = resolveCompact();
        const crossedBreakpoint = hadInitialApply && nextCompact !== compact;
        if (crossedBreakpoint) {
            cancelActiveGestures();
        }
        compact = nextCompact;
        hadInitialApply = true;
        win.classList.toggle('is-max', maximised);
        clear(maxBtn);
        put(maxBtn, icon(maximised ? 'restore' : 'max'));
        maxBtn.title = maxBtn.ariaLabel = maximised ? i18n('Restore size') : i18n('Maximize');
        win.hidden = collapsed;
        pill.hidden = !collapsed || !pillVisible();
        const b = renderedBox();
        Object.assign(win.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` });
        syncLayoutClasses(b);
        placePill();
        if (crossedBreakpoint && !pill.hidden && globalThis.requestAnimationFrame) {
            if (pillRaf) globalThis.cancelAnimationFrame?.(pillRaf);
            pillRaf = globalThis.requestAnimationFrame(() => {
                pillRaf = 0;
                placePill();
            });
        }
    }

    function currentSavedPill(isCompactMode = compact) {
        return isCompactMode ? mobilePillAt : pillAt;
    }

    function placePill() {
        const size = pill.hidden ? undefined : { width: pill.offsetWidth || 200, height: pill.offsetHeight || 42 };
        const p = clampPill(currentSavedPill(compact) || pillPos(vw, vh, compact), vw, vh, size);
        Object.assign(pill.style, { right: `${p.right}px`, bottom: `${p.bottom}px` });
    }

    // ----- Pill: tap opens, drag moves (remembered) -----
    let dragged = false;
    pill.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        cancelPillDrag?.();
        const pointerId = event.pointerId;
        const isMobile = compact;
        const pillSize = () => ({ width: pill.offsetWidth || 200, height: pill.offsetHeight || 42 });
        const start = { x: event.clientX, y: event.clientY, ...clampPill(currentSavedPill(isMobile) || pillPos(vw, vh, isMobile), vw, vh, pillSize()) };
        dragged = false;
        pill.setPointerCapture?.(pointerId);
        const cleanup = () => {
            pill.classList.remove('is-dragging');
            pill.removeEventListener('pointermove', move);
            pill.removeEventListener('pointerup', end);
            pill.removeEventListener('pointercancel', end);
            if (cancelPillDrag === abort) cancelPillDrag = null;
        };
        const abort = () => {
            cleanup();
            if (pill.hasPointerCapture?.(pointerId)) pill.releasePointerCapture?.(pointerId);
            if (dragged) {
                savePrefs(isMobile ? { mobilePill: mobilePillAt } : { pill: pillAt });
            }
        };
        const move = (e) => {
            const dx = e.clientX - start.x;
            const dy = e.clientY - start.y;
            if (!dragged && Math.hypot(dx, dy) < 6) return;
            dragged = true;
            pill.classList.add('is-dragging');
            const nextPill = clampPill({ right: start.right - dx, bottom: start.bottom - dy }, vw, vh, pillSize());
            if (isMobile) mobilePillAt = nextPill;
            else pillAt = nextPill;
            Object.assign(pill.style, { right: `${nextPill.right}px`, bottom: `${nextPill.bottom}px` });
        };
        const end = () => {
            cleanup();
            if (dragged) {
                savePrefs(isMobile ? { mobilePill: mobilePillAt } : { pill: pillAt });
            }
        };
        cancelPillDrag = abort;
        pill.addEventListener('pointermove', move);
        pill.addEventListener('pointerup', end);
        pill.addEventListener('pointercancel', end);
    });
    pill.addEventListener('click', () => {
        if (dragged) { dragged = false; return; }
        expand();
    });

    const persist = () => savePrefs({ box, mobileBox, maximised });

    function toggleMax() {
        maximised = !maximised;
        apply();
        persist();
    }

    // ----- Drag (title bar with 6px deadzone & touch double-tap to maximise) -----
    let lastBarTapAt = 0;
    let lastBarTapPos = { x: 0, y: 0 };
    let lastTouchDblTapAt = 0;
    bar.addEventListener('pointerdown', (event) => {
        if ((event.pointerType === 'mouse' && event.button !== 0) || event.target.closest('button')) return;
        cancelBarDrag?.();
        const pointerId = event.pointerId;
        const isMobile = compact;
        const cur = renderedBox();
        const start = { x: event.clientX, y: event.clientY, left: cur.left, top: cur.top };
        let draggingBar = false;
        let abortGesture = null;
        const cleanup = () => {
            bar.classList.remove('is-dragging');
            globalThis.removeEventListener('pointermove', move);
            globalThis.removeEventListener('pointerup', end);
            globalThis.removeEventListener('pointercancel', cancel);
            globalThis.removeEventListener('blur', onBlur);
            if (cancelBarDrag === abortGesture) cancelBarDrag = null;
        };
        abortGesture = () => {
            cleanup();
            if (draggingBar) {
                if (bar.hasPointerCapture?.(pointerId)) bar.releasePointerCapture?.(pointerId);
                persist();
            }
        };
        const move = (e) => {
            if (e.pointerId !== pointerId) return;
            if (e.pointerType === 'mouse' && typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
                abortGesture();
                return;
            }
            if (maximised) return;
            const dx = e.clientX - start.x;
            const dy = e.clientY - start.y;
            if (!draggingBar) {
                if (Math.hypot(dx, dy) < 6) return;
                draggingBar = true;
                bar.setPointerCapture?.(pointerId);
                bar.classList.add('is-dragging');
            }
            e.preventDefault();
            if (isMobile) {
                mobileBox = clampCompactBox({ ...cur, ...(mobileBox || {}), left: start.left + dx, top: start.top + dy }, vw, vh);
                win.style.left = `${mobileBox.left}px`;
                win.style.top = `${mobileBox.top}px`;
            } else {
                box = clampBox({ ...cur, ...(box || {}), left: start.left + dx, top: start.top + dy }, vw, vh);
                win.style.left = `${box.left}px`;
                win.style.top = `${box.top}px`;
            }
        };
        const end = (e) => {
            if (e.pointerId !== pointerId) return;
            cleanup();
            if (draggingBar) {
                persist();
                return;
            }
            if (e.pointerType !== 'mouse') {
                const now = Date.now();
                if (now - lastBarTapAt < 320 && Math.hypot(e.clientX - lastBarTapPos.x, e.clientY - lastBarTapPos.y) < 28) {
                    lastBarTapAt = 0;
                    lastTouchDblTapAt = now;
                    toggleMax();
                } else {
                    lastBarTapAt = now;
                    lastBarTapPos = { x: e.clientX, y: e.clientY };
                }
            }
        };
        const cancel = (e) => {
            if (e.pointerId !== pointerId) return;
            abortGesture();
        };
        const onBlur = () => abortGesture();
        cancelBarDrag = abortGesture;
        globalThis.addEventListener('pointermove', move);
        globalThis.addEventListener('pointerup', end);
        globalThis.addEventListener('pointercancel', cancel);
        globalThis.addEventListener('blur', onBlur);
    });
    bar.addEventListener('dblclick', (event) => {
        if (event.target.closest('button')) return;
        if (Date.now() - lastTouchDblTapAt < 450) return;
        toggleMax();
    });

    // ----- Bottom-edge vertical resize (mobile thumb-friendly height drag) -----
    bottomGrip.addEventListener('pointerdown', (event) => {
        if ((event.pointerType === 'mouse' && event.button !== 0) || maximised) return;
        cancelBottomResize?.();
        event.preventDefault();
        const pointerId = event.pointerId;
        const isMobile = compact;
        const cur = renderedBox();
        const start = { y: event.clientY, top: cur.top, height: cur.height };
        bottomGrip.setPointerCapture?.(pointerId);
        const cleanup = () => {
            bottomGrip.removeEventListener('pointermove', move);
            bottomGrip.removeEventListener('pointerup', end);
            bottomGrip.removeEventListener('pointercancel', end);
            if (cancelBottomResize === abort) cancelBottomResize = null;
        };
        const abort = () => {
            cleanup();
            if (bottomGrip.hasPointerCapture?.(pointerId)) bottomGrip.releasePointerCapture?.(pointerId);
            persist();
        };
        const move = (e) => {
            const rawH = start.height + (e.clientY - start.y);
            if (isMobile) {
                const maxH = Math.max(0, vh - start.top);
                mobileBox = clampCompactBox({ ...cur, top: start.top, height: Math.min(rawH, maxH) }, vw, vh);
                win.style.top = `${mobileBox.top}px`;
                win.style.height = `${mobileBox.height}px`;
                syncLayoutClasses(mobileBox);
            } else {
                box = clampBox({ ...cur, height: rawH }, vw, vh);
                win.style.height = `${box.height}px`;
                syncLayoutClasses(box);
            }
        };
        const end = () => {
            cleanup();
            persist();
        };
        cancelBottomResize = abort;
        bottomGrip.addEventListener('pointermove', move);
        bottomGrip.addEventListener('pointerup', end);
        bottomGrip.addEventListener('pointercancel', end);
    });

    // ----- Resize (bottom-right grip) -----
    grip.addEventListener('pointerdown', (event) => {
        if ((event.pointerType === 'mouse' && event.button !== 0) || maximised) return;
        cancelCornerResize?.();
        event.preventDefault();
        const pointerId = event.pointerId;
        const isMobile = compact;
        const cur = renderedBox();
        const start = { x: event.clientX, y: event.clientY, left: cur.left, top: cur.top, width: cur.width, height: cur.height };
        grip.setPointerCapture?.(pointerId);
        const cleanup = () => {
            grip.removeEventListener('pointermove', move);
            grip.removeEventListener('pointerup', end);
            grip.removeEventListener('pointercancel', end);
            if (cancelCornerResize === abort) cancelCornerResize = null;
        };
        const abort = () => {
            cleanup();
            if (grip.hasPointerCapture?.(pointerId)) grip.releasePointerCapture?.(pointerId);
            persist();
        };
        const move = (e) => {
            if (isMobile) {
                const maxW = Math.max(0, vw - start.left);
                const maxH = Math.max(0, vh - start.top);
                mobileBox = clampCompactBox({
                    ...cur,
                    left: start.left,
                    top: start.top,
                    width: Math.min(start.width + e.clientX - start.x, maxW),
                    height: Math.min(start.height + e.clientY - start.y, maxH),
                }, vw, vh);
                win.style.left = `${mobileBox.left}px`;
                win.style.top = `${mobileBox.top}px`;
                win.style.width = `${mobileBox.width}px`;
                win.style.height = `${mobileBox.height}px`;
                syncLayoutClasses(mobileBox);
            } else {
                box = clampBox({ ...cur, width: start.width + e.clientX - start.x, height: start.height + e.clientY - start.y }, vw, vh);
                win.style.width = `${box.width}px`;
                win.style.height = `${box.height}px`;
                syncLayoutClasses(box);
            }
        };
        const end = () => {
            cleanup();
            persist();
        };
        cancelCornerResize = abort;
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', end);
        grip.addEventListener('pointercancel', end);
    });

    // The layer covers the visible viewport (iOS-safe); the window is
    // positioned inside it in px. Also react synchronously to resize /
    // compact breakpoint changes (e.g. folding/unfolding iPhone Duo across
    // 640px) so floating windows and pills never linger at off-screen coords.
    const fit = fitToViewport(layer, {
        layout: (w, hgt) => {
            vw = w;
            vh = hgt;
            queueMicrotask(apply);
            return null;
        },
    });
    const onViewportChange = () => {
        syncViewportSize();
        apply();
        fit.refresh();
    };
    globalThis.addEventListener?.('resize', onViewportChange);
    if (compactMql?.addEventListener) {
        compactMql.addEventListener('change', onViewportChange);
    } else {
        compactMql?.addListener?.(onViewportChange);
    }

    function collapse() {
        cancelActiveGestures();
        const wasCollapsed = collapsed;
        collapsed = true;
        apply();
        if (!wasCollapsed) onCollapse?.();
    }
    function expand() {
        syncViewportSize();
        collapsed = false;
        apply();
        fit.refresh();
        win.focus({ preventScroll: true });
        onExpand?.();
    }

    syncViewportSize();
    paintTheme();
    apply();

    return {
        layer,
        body,
        win,
        pill,
        setContext(text) {
            ctx.textContent = text || '';
            ctx.hidden = !text;
        },
        /** Pill content when collapsed (nodes). */
        setPill(...nodes) {
            clear(pill);
            put(pill, h('span', { class: 'wb-mark', 'aria-hidden': 'true' }, icon('mark', { size: 15 })), ...nodes);
            globalThis.requestAnimationFrame?.(placePill);
        },
        setMaximised(next) {
            maximised = Boolean(next);
            apply();
            persist();
        },
        resetPosition() {
            box = null;
            mobileBox = null;
            pillAt = null;
            mobilePillAt = null;
            const def = configuredDefault();
            maximised = def === 'large';
            try {
                const p = JSON.parse(globalThis.localStorage?.getItem('workbench.prefs.v1') || '{}');
                delete p.box;
                delete p.mobileBox;
                delete p.pill;
                delete p.mobilePill;
                delete p.maximised;
                globalThis.localStorage?.setItem('workbench.prefs.v1', JSON.stringify(p));
            } catch { /* ignore */ }
            apply();
        },
        refresh() {
            syncViewportSize();
            apply();
            fit.refresh();
        },
        collapse,
        expand,
        toggle: () => (collapsed ? expand() : collapse()),
        isCollapsed: () => collapsed,
        isCompact: () => compact,
        paintTheme,
        focus: () => win.focus({ preventScroll: true }),
        destroy() {
            cancelActiveGestures();
            if (pillRaf) {
                globalThis.cancelAnimationFrame?.(pillRaf);
                pillRaf = 0;
            }
            globalThis.removeEventListener?.('resize', onViewportChange);
            if (compactMql?.removeEventListener) {
                compactMql.removeEventListener('change', onViewportChange);
            } else {
                compactMql?.removeListener?.(onViewportChange);
            }
            fit.destroy();
            layer.remove();
        },
    };
}
