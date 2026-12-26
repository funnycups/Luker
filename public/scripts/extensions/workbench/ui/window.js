// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The floating window & bottom sheet shell:
// - Desktop: free floating window with pure-GPU translate3d title-bar drag,
//   rAF-batched resize grips, double-click maximise, and WAAPI scale/fade transitions.
// - Phone (<= 640px): bottom-anchored Bottom Sheet with scrim tap-to-close,
//   top drag handle, safe-area inset, and WAAPI slide transitions.
// - Collapsed entry pill: pure-GPU translate3d drag with 6px deadzone, 400ms
//   click suppression, elastic edge-snap, { side, yRatio } persistence, and
//   3.2s idle half-hide via independent CSS `translate`.
// - Host shield: data-swipe-ignore + shieldKeys isolating input keystrokes.

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear, prefersReducedMotion } from '../../../lens-shared/util.js';
import { iconButton } from '../../../lens-shared/ui.js';
import { icon } from '../icons.js';
import { fitToViewport } from '../viewport.js';
import {
    defaultBox,
    clampBox,
    maxBox,
    isCompactWidth,
    COMPACT_QUERY,
    parseSavedBox,
    normalizePillAnchor,
    resolvePillCoords,
    snapPillToEdge,
    mobileSheetBox,
    PILL_EDGE_MARGIN,
} from '../model/geometry.js';
import { loadPrefs, savePrefs } from '../../../lens-shared/prefs.js';

const IDLE_HIDE_MS = 3200;
const SNAP_MS = 480;
const CLICK_SUPPRESS_MS = 400;
const SHEET_DISMISS_DY = 110;
const EASE_OUT_SPRING = 'cubic-bezier(0.22, 1, 0.36, 1)';
/** @type {WeakMap<Element, Set<Element>>} */
const openWorkbenchWindows = new WeakMap();

function syncWorkbenchWindowOpenClass(docBody, winEl, isOpen) {
    if (!docBody?.classList) return;
    let set = openWorkbenchWindows.get(docBody);
    if (set) {
        for (const el of set) {
            if (!el.isConnected && el !== winEl) set.delete(el);
        }
    }
    if (isOpen) {
        if (!set) {
            set = new Set();
            openWorkbenchWindows.set(docBody, set);
        }
        set.add(winEl);
        if (!docBody.classList.contains('wb-win-open')) {
            docBody.classList.add('wb-win-open');
        }
    } else if (set) {
        set.delete(winEl);
        if (set.size === 0) {
            openWorkbenchWindows.delete(docBody);
            docBody.classList.remove('wb-win-open');
        }
    }
}

function setClass(el, cls, active) {
    const next = Boolean(active);
    if (el.classList.contains(cls) !== next) {
        el.classList.toggle(cls, next);
    }
}

function isEditableTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = String(target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return Boolean(target.isContentEditable || target.closest?.('[contenteditable=""], [contenteditable="true"]'));
}

/**
 * @param {{ title: string, onThemeToggle(): void, theme: () => string, defaultSize?: () => string, startCollapsed?: boolean, pillVisible?: () => boolean, uiMode?: () => string, onUiModeChange?: (mode: 'simple' | 'advanced') => void, onExpand?(): void, onCollapse?(): void, onLayout?: (info: { compact: boolean, width: number, height: number }) => void }} options
 * @returns {{ layer: HTMLElement, body: HTMLElement, win: HTMLElement, pill: HTMLElement, setTitle(text: string): void, setChrome(mode: 'full' | 'focused'): void, setSimpleShell(active: boolean): void, setReturnTo(info: { label: string, onReturn: () => void } | null): void, setFocusedActions(nodes: any[] | null): void, setUiMode(mode: 'simple' | 'advanced'): void, setContext(text: string): void, setPill(...nodes: any[]): void, setMaximised(next: boolean): void, resetPosition(): void, refresh(): void, collapse(): void, expand(): void, toggle(): void, isCollapsed(): boolean, isCompact(): boolean, paintTheme(): void, focus(): void, destroy(): void }}
 */
export function createWindow({
    title,
    onThemeToggle,
    theme,
    defaultSize = null,
    startCollapsed = false,
    pillVisible = () => true,
    hasActiveOverlay = () => false,
    uiMode = () => 'simple',
    onUiModeChange = null,
    onExpand = null,
    onCollapse = null,
    onLayout = null,
}) {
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
    let pillRaw = prefs.pill && typeof prefs.pill === 'object' ? prefs.pill : null;
    let pillAnchor = null;
    let pillCoords = { x: 0, y: 0, side: 'right' };
    let collapsed = Boolean(startCollapsed);
    let compact = false;
    let lastLayoutKey = '';
    let vw = globalThis.innerWidth || 1280;
    let vh = globalThis.innerHeight || 800;
    let returnHandler = null;
    let lastTriggerEl = null;
    let idleTimer = 0;
    let snapTimer = 0;
    let winAnim = null;
    let scrimAnim = null;
    let animSeq = 0;
    let pillHoverOrFocus = false;
    let pillDragging = false;
    let suppressClickUntil = 0;
    let destroyed = false;
    let pillRaf = 0;

    function syncViewportSize() {
        const vv = globalThis.visualViewport;
        const vvW = Number(vv?.width);
        const vvH = Number(vv?.height);
        const inW = Number(globalThis.innerWidth);
        const inH = Number(globalThis.innerHeight);
        const nextW = Math.round(Number.isFinite(vvW) && vvW > 0 ? vvW : (Number.isFinite(inW) && inW > 0 ? inW : vw));
        const nextH = Math.round(Number.isFinite(vvH) && vvH > 0 ? vvH : (Number.isFinite(inH) && inH > 0 ? inH : vh));
        if (nextW > 0) vw = nextW;
        if (nextH > 0) vh = nextH;
    }
    syncViewportSize();

    const backLabel = h('span', { class: 'wb-back-label' });
    const backBtn = h('button', {
        type: 'button',
        class: 'wb-back-btn',
        hidden: true,
        onClick: () => returnHandler?.(),
    }, icon('arrowLeft', { size: 14 }), backLabel);
    const markEl = h('span', { class: 'wb-mark', 'aria-hidden': 'true' }, icon('mark', { size: 16 }));
    const titleEl = h('span', { class: 'wb-title', text: title });
    const ctx = h('span', { class: 'wb-title-ctx' });
    const focusedSlot = h('div', { class: 'wb-focused-acts', hidden: true });

    const simpleBtn = h('button', {
        type: 'button',
        class: 'wb-mode-btn',
        'aria-pressed': 'true',
        title: i18n('Simple mode: keep daily essentials up front'),
        onClick: () => onUiModeChange?.('simple'),
        text: i18n('Easy'),
    });
    const advancedBtn = h('button', {
        type: 'button',
        class: 'wb-mode-btn',
        'aria-pressed': 'false',
        title: i18n('Advanced mode: unlock full controls, custom overrides and orchestration'),
        onClick: () => onUiModeChange?.('advanced'),
        text: i18n('Expert'),
    });
    const modeSeg = h('div', {
        class: 'wb-mode-seg',
        role: 'group',
        'aria-label': i18n('Interface mode'),
    }, simpleBtn, advancedBtn);

    function syncUiMode(mode = typeof uiMode === 'function' ? uiMode() : 'simple') {
        const isAdv = mode === 'advanced';
        const nextSimple = String(!isAdv);
        const nextAdv = String(isAdv);
        const nextMode = isAdv ? 'advanced' : 'simple';
        if (simpleBtn.getAttribute('aria-pressed') !== nextSimple) {
            simpleBtn.setAttribute('aria-pressed', nextSimple);
        }
        if (advancedBtn.getAttribute('aria-pressed') !== nextAdv) {
            advancedBtn.setAttribute('aria-pressed', nextAdv);
        }
        if (layer.dataset.uiMode !== nextMode) {
            layer.dataset.uiMode = nextMode;
        }
    }

    const themeBtn = iconButton('sun', i18n('Toggle light/dark'), () => { onThemeToggle(); paintTheme(); }, { renderIcon: icon });
    const maxBtn = iconButton('max', i18n('Maximize'), () => toggleMax(), { className: 'wb-ctl-max', renderIcon: icon });
    const sheetHandle = h('div', { class: 'wb-sheet-handle', 'aria-hidden': 'true' },
        h('span', { class: 'wb-sheet-bar' }));
    const bar = h('header', { class: 'wb-titlebar' },
        backBtn,
        markEl,
        titleEl,
        ctx,
        h('span', { class: 'wb-spacer' }),
        focusedSlot,
        typeof onUiModeChange === 'function' ? modeSeg : null,
        themeBtn,
        maxBtn,
        iconButton('x', i18n('Fold to corner'), () => collapse(), { className: 'is-close', renderIcon: icon }));
    const body = h('div', { class: 'wb-body' });
    const bottomGrip = h('div', { class: 'wb-resize-y', 'aria-hidden': 'true' });
    const grip = h('div', { class: 'wb-resize', 'aria-hidden': 'true' });
    const scrim = h('div', {
        class: 'wb-scrim',
        'aria-hidden': 'true',
        hidden: true,
        onClick: () => collapse(),
    });
    const win = h('section', {
        class: 'wb-win',
        role: 'dialog',
        'aria-label': title,
        tabIndex: -1,
    }, sheetHandle, bar, body, bottomGrip, grip);
    const pill = h('button', {
        type: 'button',
        class: 'wb-pill',
        hidden: true,
        'aria-label': i18nFormat('Open the ${0}', title),
        title: i18nFormat('Open ${0} (draggable)', title),
    });
    const layer = h('div', {
        class: 'wbench lw-surface',
        style: { position: 'fixed' },
        dataset: { theme: theme(), swipeIgnore: 'true' },
    }, scrim, win, pill);
    layer.setAttribute('data-swipe-ignore', 'true');
    syncUiMode();

    // ----- Host protection shield: isolate editable inputs from ST global hotkeys -----
    function shieldKeys(event) {
        if (event.key === 'Escape' && !event.isComposing) return;
        if (isEditableTarget(event.target)) {
            event.stopPropagation();
        }
    }
    layer.addEventListener('keydown', shieldKeys);
    layer.addEventListener('keyup', shieldKeys);
    layer.addEventListener('keypress', shieldKeys);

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
        setClass(layer, 'is-compact', compact);
        setClass(layer, 'is-sheet', compact);
        setClass(layer, 'is-narrow-main', narrowMain);
        setClass(layer, 'is-drawer-side', drawerSide);
        setClass(layer, 'is-short', short);
        const key = `${compact ? 1 : 0}:${narrowMain ? 1 : 0}:${drawerSide ? 1 : 0}:${short ? 1 : 0}`;
        if (key !== lastLayoutKey) {
            lastLayoutKey = key;
            onLayout?.({ compact, narrowMain, drawerSide, short, width: b.width, height: b.height });
        }
    }

    function renderedBox() {
        if (compact) return mobileSheetBox(vw, vh, mobileBox, maximised);
        if (maximised) return maxBox(vw, vh);
        return clampBox(box || defaultBox(vw, vh), vw, vh);
    }

    function clearIdleTimer() {
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = 0;
        }
    }

    function wakePill() {
        clearIdleTimer();
        setClass(pill, 'is-idle', false);
    }

    function scheduleIdleHide() {
        clearIdleTimer();
        if (pill.hidden || pillDragging || pillHoverOrFocus) return;
        idleTimer = setTimeout(() => {
            idleTimer = 0;
            if (!pill.hidden && !pillDragging && !pillHoverOrFocus) {
                pill.classList.add('is-idle');
            }
        }, IDLE_HIDE_MS);
    }

    function cancelAnimations() {
        animSeq++;
        if (winAnim) {
            try { winAnim.cancel(); } catch { /* ignore */ }
            winAnim = null;
        }
        if (scrimAnim) {
            try { scrimAnim.cancel(); } catch { /* ignore */ }
            scrimAnim = null;
        }
    }

    let cachedPillSize = null;
    let renderedMaximised = null;

    function measurePillSize() {
        if (pill.hidden || !pill.isConnected) {
            return cachedPillSize || { width: 120, height: 42 };
        }
        const width = pill.offsetWidth || 120;
        const height = pill.offsetHeight || 42;
        cachedPillSize = { width, height };
        return cachedPillSize;
    }

    function placePill({ measure = false } = {}) {
        if (destroyed || pillDragging || pill.hidden) return;
        const size = (measure || !cachedPillSize) ? measurePillSize() : cachedPillSize;
        if (!pillAnchor) {
            pillAnchor = normalizePillAnchor(pillRaw, vw, vh, compact, size);
        }
        const resolved = resolvePillCoords(pillAnchor, vw, vh, size);
        pillCoords = { x: resolved.x, y: resolved.y, side: resolved.side };
        if (pill.dataset.side !== resolved.side) {
            pill.dataset.side = resolved.side;
        }
        const nextTransform = `translate3d(${resolved.x}px, ${resolved.y}px, 0)`;
        if (pill.style.transform !== nextTransform) {
            pill.style.transform = nextTransform;
        }
    }

    function syncBodyOpenState() {
        syncWorkbenchWindowOpenClass(
            layer.ownerDocument?.body || globalThis.document?.body,
            win,
            !destroyed && layer.isConnected && !win.hidden,
        );
    }

    function apply({ keepVisibleForExit = false } = {}) {
        if (destroyed) return;
        const nextCollapsedAttr = collapsed ? 'true' : 'false';
        if (layer.dataset.collapsed !== nextCollapsedAttr) {
            layer.dataset.collapsed = nextCollapsedAttr;
        }
        const prevCompact = compact;
        compact = isCompactWidth(vw);
        if (prevCompact !== compact) {
            cancelActiveGestures();
        }
        if (!keepVisibleForExit) {
            const nextWinHidden = Boolean(collapsed);
            const nextScrimHidden = Boolean(collapsed || !compact);
            if (win.hidden !== nextWinHidden) win.hidden = nextWinHidden;
            if (scrim.hidden !== nextScrimHidden) scrim.hidden = nextScrimHidden;
        }
        syncBodyOpenState();
        const pillWasHidden = pill.hidden;
        const nextPillHidden = Boolean(!collapsed || !pillVisible());
        if (pill.hidden !== nextPillHidden) pill.hidden = nextPillHidden;
        if (pill.hidden) {
            wakePill();
        } else if (pillWasHidden || (!idleTimer && !pill.classList.contains('is-idle'))) {
            scheduleIdleHide();
        }
        if (!win.hidden) {
            setClass(win, 'is-max', maximised);
            if (renderedMaximised !== maximised) {
                renderedMaximised = maximised;
                clear(maxBtn);
                put(maxBtn, icon(maximised ? 'restore' : 'max'));
                maxBtn.title = maxBtn.ariaLabel = maximised ? i18n('Restore size') : i18n('Maximize');
            }
            const b = renderedBox();
            const nextLeft = `${b.left}px`;
            const nextTop = `${b.top}px`;
            const nextWidth = `${b.width}px`;
            const nextHeight = `${b.height}px`;
            if (win.style.left !== nextLeft) win.style.left = nextLeft;
            if (win.style.top !== nextTop) win.style.top = nextTop;
            if (win.style.width !== nextWidth) win.style.width = nextWidth;
            if (win.style.height !== nextHeight) win.style.height = nextHeight;
            syncLayoutClasses(b);
        } else {
            setClass(layer, 'is-compact', compact);
            setClass(layer, 'is-sheet', compact);
        }
        if (!pill.hidden) {
            placePill({ measure: pillWasHidden });
        }
    }

    // ----- Pill: pure-GPU translate3d drag, elastic edge-snap & 3.2s idle half-hide -----
    pill.addEventListener('pointerenter', () => { pillHoverOrFocus = true; wakePill(); });
    pill.addEventListener('pointerleave', () => { pillHoverOrFocus = false; scheduleIdleHide(); });
    pill.addEventListener('focus', () => { pillHoverOrFocus = true; wakePill(); });
    pill.addEventListener('blur', () => { pillHoverOrFocus = false; scheduleIdleHide(); });
    pill.addEventListener('touchstart', () => { wakePill(); }, { passive: true });

    let cancelPillDrag = null;
    pill.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        cancelPillDrag?.();
        wakePill();
        if (snapTimer) {
            clearTimeout(snapTimer);
            snapTimer = 0;
        }
        pill.classList.remove('is-snapping');

        const pointerId = event.pointerId;
        const { width: pillW, height: pillH } = measurePillSize();
        if (!pillAnchor) {
            pillAnchor = normalizePillAnchor(pillRaw, vw, vh, compact, { width: pillW, height: pillH });
            const resolved = resolvePillCoords(pillAnchor, vw, vh, { width: pillW, height: pillH });
            pillCoords = { x: resolved.x, y: resolved.y, side: resolved.side };
        }
        const startX = event.clientX;
        const startY = event.clientY;
        const baseX = pillCoords.x;
        const baseY = pillCoords.y;
        let curX = baseX;
        let curY = baseY;
        let moved = false;

        pill.setPointerCapture?.(pointerId);

        const cleanup = () => {
            pillDragging = false;
            pill.classList.remove('is-dragging');
            pill.removeEventListener('pointermove', move);
            pill.removeEventListener('pointerup', end);
            pill.removeEventListener('pointercancel', end);
            if (cancelPillDrag === abort) cancelPillDrag = null;
        };

        const finishDrag = () => {
            cleanup();
            if (!moved) {
                scheduleIdleHide();
                return;
            }
            suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;
            const snapped = snapPillToEdge(curX, curY, vw, vh, { width: pillW, height: pillH });
            pillAnchor = { side: snapped.side, yRatio: snapped.yRatio };
            pillRaw = pillAnchor;
            pillCoords = { x: snapped.x, y: snapped.y, side: snapped.side };
            pill.dataset.side = snapped.side;
            if (!prefersReducedMotion()) {
                pill.classList.add('is-snapping');
                snapTimer = setTimeout(() => {
                    snapTimer = 0;
                    pill.classList.remove('is-snapping');
                }, SNAP_MS);
            }
            pill.style.transform = `translate3d(${snapped.x}px, ${snapped.y}px, 0)`;
            savePrefs({ pill: pillAnchor });
            scheduleIdleHide();
        };

        const move = (e) => {
            if (e.pointerId !== pointerId) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!moved) {
                if (Math.hypot(dx, dy) < 6) return;
                moved = true;
                pillDragging = true;
                pill.classList.add('is-dragging');
            }
            const maxX = Math.max(PILL_EDGE_MARGIN, vw - pillW - PILL_EDGE_MARGIN);
            const maxY = Math.max(PILL_EDGE_MARGIN, vh - pillH - PILL_EDGE_MARGIN);
            curX = Math.round(Math.min(Math.max(baseX + dx, PILL_EDGE_MARGIN), maxX));
            curY = Math.round(Math.min(Math.max(baseY + dy, PILL_EDGE_MARGIN), maxY));
            pill.style.transform = `translate3d(${curX}px, ${curY}px, 0)`;
        };

        const end = (e) => {
            if (e.pointerId !== pointerId) return;
            finishDrag();
        };

        const abort = () => {
            cleanup();
            if (pill.hasPointerCapture?.(pointerId)) pill.releasePointerCapture?.(pointerId);
            suppressClickUntil = 0;
            placePill();
            scheduleIdleHide();
        };

        cancelPillDrag = abort;
        pill.addEventListener('pointermove', move);
        pill.addEventListener('pointerup', end);
        pill.addEventListener('pointercancel', end);
    });

    pill.addEventListener('click', () => {
        if (Date.now() < suppressClickUntil) return;
        expand();
    });

    const persist = () => savePrefs({ box, mobileBox, maximised });

    function toggleMax() {
        maximised = !maximised;
        apply();
        persist();
    }

    // ----- Drag (desktop GPU translate3d drag; mobile sheet swipe-down / double-tap) -----
    let lastBarTapAt = 0;
    let lastBarTapPos = { x: 0, y: 0 };
    let lastTouchDblTapAt = 0;
    let cancelBarDrag = null;
    bar.addEventListener('pointerdown', (event) => {
        if ((event.pointerType === 'mouse' && event.button !== 0) || event.target.closest('button')) return;
        cancelBarDrag?.();
        const pointerId = event.pointerId;
        const isMobile = compact;
        const cur = renderedBox();
        const start = { x: event.clientX, y: event.clientY, left: cur.left, top: cur.top };
        let draggingBar = false;
        let dragBox = null;
        let sheetDy = 0;
        let abortGesture = null;

        const cleanup = () => {
            bar.classList.remove('is-dragging');
            win.classList.remove('is-dragging');
            globalThis.removeEventListener('pointermove', move);
            globalThis.removeEventListener('pointerup', end);
            globalThis.removeEventListener('pointercancel', cancel);
            globalThis.removeEventListener('blur', onBlur);
            if (cancelBarDrag === abortGesture) cancelBarDrag = null;
        };

        const commitBarDrag = () => {
            win.style.transform = '';
            if (isMobile) {
                if (sheetDy > SHEET_DISMISS_DY) {
                    collapse();
                }
                return;
            }
            if (dragBox) {
                box = dragBox;
                win.style.left = `${box.left}px`;
                win.style.top = `${box.top}px`;
                persist();
            }
        };

        abortGesture = () => {
            const wasDragging = draggingBar;
            draggingBar = false;
            cleanup();
            if (wasDragging) {
                if (bar.hasPointerCapture?.(pointerId)) bar.releasePointerCapture?.(pointerId);
                commitBarDrag();
            }
        };

        const move = (e) => {
            if (e.pointerId !== pointerId) return;
            if (e.pointerType === 'mouse' && typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
                abortGesture();
                return;
            }
            if (!isMobile && maximised) return;
            const dx = e.clientX - start.x;
            const dy = e.clientY - start.y;
            if (!draggingBar) {
                if (Math.hypot(dx, dy) < 6) return;
                draggingBar = true;
                bar.setPointerCapture?.(pointerId);
                bar.classList.add('is-dragging');
                win.classList.add('is-dragging');
            }
            e.preventDefault();
            if (isMobile) {
                sheetDy = Math.max(0, Math.round(dy));
                win.style.transform = `translate3d(0, ${sheetDy}px, 0)`;
            } else {
                dragBox = clampBox({ ...cur, ...(box || {}), left: start.left + dx, top: start.top + dy }, vw, vh);
                const tx = dragBox.left - start.left;
                const ty = dragBox.top - start.top;
                win.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
            }
        };

        const end = (e) => {
            if (e.pointerId !== pointerId) return;
            const wasDragging = draggingBar;
            draggingBar = false;
            cleanup();
            if (wasDragging) {
                commitBarDrag();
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

    // ----- Helper for rAF-batched resize gestures -----
    let resizeRaf = 0;
    let pendingResizeFn = null;
    function scheduleResize(fn) {
        pendingResizeFn = fn;
        if (resizeRaf) return;
        const raf = globalThis.requestAnimationFrame;
        if (typeof raf === 'function') {
            resizeRaf = raf(() => {
                resizeRaf = 0;
                const run = pendingResizeFn;
                pendingResizeFn = null;
                run?.();
            });
        } else {
            const run = pendingResizeFn;
            pendingResizeFn = null;
            run?.();
        }
    }
    function flushResize() {
        if (resizeRaf) {
            globalThis.cancelAnimationFrame?.(resizeRaf);
            resizeRaf = 0;
        }
        const run = pendingResizeFn;
        pendingResizeFn = null;
        run?.();
    }

    // ----- Mobile Bottom Sheet top grab handle: drag to resize or swipe down to dismiss -----
    let cancelSheetResize = null;
    sheetHandle.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        cancelSheetResize?.();
        event.preventDefault();
        const pointerId = event.pointerId;
        const cur = renderedBox();
        const startY = event.clientY;
        const startH = cur.height;
        let lastDy = 0;
        let moved = false;
        sheetHandle.setPointerCapture?.(pointerId);
        win.classList.add('is-dragging');

        const applySheetHeight = (dy) => {
            const nextH = startH - dy;
            if (dy > SHEET_DISMISS_DY) {
                win.style.transform = `translate3d(0, ${Math.round(dy - SHEET_DISMISS_DY)}px, 0)`;
                return;
            }
            win.style.transform = '';
            maximised = false;
            mobileBox = mobileSheetBox(vw, vh, { height: nextH }, false);
            win.style.top = `${mobileBox.top}px`;
            win.style.height = `${mobileBox.height}px`;
            syncLayoutClasses(mobileBox);
        };

        const cleanup = () => {
            sheetHandle.removeEventListener('pointermove', move);
            sheetHandle.removeEventListener('pointerup', end);
            sheetHandle.removeEventListener('pointercancel', end);
            if (cancelSheetResize === abort) cancelSheetResize = null;
        };

        const move = (e) => {
            if (e.pointerId !== pointerId) return;
            const dy = e.clientY - startY;
            if (!moved && Math.abs(dy) < 6) return;
            moved = true;
            lastDy = dy;
            scheduleResize(() => applySheetHeight(lastDy));
        };

        const end = (e) => {
            if (e.pointerId !== pointerId) return;
            cleanup();
            flushResize();
            win.classList.remove('is-dragging');
            win.style.transform = '';
            if (moved && lastDy > SHEET_DISMISS_DY) {
                collapse();
            } else if (moved) {
                persist();
            }
        };

        const abort = () => {
            cleanup();
            flushResize();
            if (sheetHandle.hasPointerCapture?.(pointerId)) sheetHandle.releasePointerCapture?.(pointerId);
            win.classList.remove('is-dragging');
            win.style.transform = '';
            if (moved) persist();
        };

        cancelSheetResize = abort;
        sheetHandle.addEventListener('pointermove', move);
        sheetHandle.addEventListener('pointerup', end);
        sheetHandle.addEventListener('pointercancel', end);
    });

    // ----- Bottom-edge vertical resize (rAF-batched, flushes synchronously on end) -----
    let cancelBottomResize = null;
    bottomGrip.addEventListener('pointerdown', (event) => {
        if ((event.pointerType === 'mouse' && event.button !== 0) || maximised) return;
        cancelBottomResize?.();
        event.preventDefault();
        const pointerId = event.pointerId;
        const isMobile = compact;
        const cur = renderedBox();
        const start = { y: event.clientY, top: cur.top, height: cur.height };
        bottomGrip.setPointerCapture?.(pointerId);
        win.classList.add('is-dragging');

        const applyBottomResize = (clientY) => {
            const rawH = start.height + (clientY - start.y);
            if (isMobile) {
                mobileBox = mobileSheetBox(vw, vh, { height: rawH }, false);
                win.style.top = `${mobileBox.top}px`;
                win.style.height = `${mobileBox.height}px`;
                syncLayoutClasses(mobileBox);
            } else {
                box = clampBox({ ...cur, height: rawH }, vw, vh);
                win.style.height = `${box.height}px`;
                syncLayoutClasses(box);
            }
        };

        const cleanup = () => {
            bottomGrip.removeEventListener('pointermove', move);
            bottomGrip.removeEventListener('pointerup', end);
            bottomGrip.removeEventListener('pointercancel', end);
            if (cancelBottomResize === abort) cancelBottomResize = null;
        };

        const move = (e) => {
            if (e.pointerId !== pointerId) return;
            const y = e.clientY;
            scheduleResize(() => applyBottomResize(y));
        };
        const end = (e) => {
            if (e.pointerId !== pointerId) return;
            cleanup();
            flushResize();
            win.classList.remove('is-dragging');
            persist();
        };
        const abort = () => {
            cleanup();
            flushResize();
            if (bottomGrip.hasPointerCapture?.(pointerId)) bottomGrip.releasePointerCapture?.(pointerId);
            win.classList.remove('is-dragging');
            persist();
        };
        cancelBottomResize = abort;
        bottomGrip.addEventListener('pointermove', move);
        bottomGrip.addEventListener('pointerup', end);
        bottomGrip.addEventListener('pointercancel', end);
    });

    // ----- Resize (bottom-right grip, rAF-batched) -----
    let cancelCornerResize = null;
    grip.addEventListener('pointerdown', (event) => {
        if ((event.pointerType === 'mouse' && event.button !== 0) || maximised) return;
        cancelCornerResize?.();
        event.preventDefault();
        const pointerId = event.pointerId;
        const isMobile = compact;
        const cur = renderedBox();
        const start = { x: event.clientX, y: event.clientY, left: cur.left, top: cur.top, width: cur.width, height: cur.height };
        grip.setPointerCapture?.(pointerId);
        win.classList.add('is-dragging');

        const applyCornerResize = (clientX, clientY) => {
            if (isMobile) {
                const rawH = start.height + (clientY - start.y);
                mobileBox = mobileSheetBox(vw, vh, { height: rawH }, false);
                win.style.left = `${mobileBox.left}px`;
                win.style.top = `${mobileBox.top}px`;
                win.style.width = `${mobileBox.width}px`;
                win.style.height = `${mobileBox.height}px`;
                syncLayoutClasses(mobileBox);
            } else {
                box = clampBox({ ...cur, width: start.width + clientX - start.x, height: start.height + clientY - start.y }, vw, vh);
                win.style.width = `${box.width}px`;
                win.style.height = `${box.height}px`;
                syncLayoutClasses(box);
            }
        };

        const cleanup = () => {
            grip.removeEventListener('pointermove', move);
            grip.removeEventListener('pointerup', end);
            grip.removeEventListener('pointercancel', end);
            if (cancelCornerResize === abort) cancelCornerResize = null;
        };

        const move = (e) => {
            if (e.pointerId !== pointerId) return;
            const x = e.clientX;
            const y = e.clientY;
            scheduleResize(() => applyCornerResize(x, y));
        };
        const end = (e) => {
            if (e.pointerId !== pointerId) return;
            cleanup();
            flushResize();
            win.classList.remove('is-dragging');
            persist();
        };
        const abort = () => {
            cleanup();
            flushResize();
            if (grip.hasPointerCapture?.(pointerId)) grip.releasePointerCapture?.(pointerId);
            win.classList.remove('is-dragging');
            persist();
        };
        cancelCornerResize = abort;
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', end);
        grip.addEventListener('pointercancel', end);
    });

    function cancelActiveGestures() {
        cancelBarDrag?.();
        cancelPillDrag?.();
        cancelSheetResize?.();
        cancelBottomResize?.();
        cancelCornerResize?.();
    }

    const isSurfaceActive = () => !collapsed || pillVisible() || Boolean(winAnim) || Boolean(hasActiveOverlay());

    const onViewportChange = () => {
        if (destroyed) return;
        const prevCompact = compact;
        syncViewportSize();
        const nextCompact = isCompactWidth(vw);
        if (nextCompact !== prevCompact) {
            compact = nextCompact;
            cancelActiveGestures();
            if (isSurfaceActive()) {
                apply();
            } else {
                layer.classList.toggle('is-compact', compact);
                layer.classList.toggle('is-sheet', compact);
            }
            return;
        }
        if (!isSurfaceActive()) return;
        if (!layer.isConnected) {
            apply();
        }
    };
    const compactMql = typeof globalThis.matchMedia === 'function'
        ? globalThis.matchMedia(COMPACT_QUERY)
        : null;
    globalThis.addEventListener?.('resize', onViewportChange);
    if (compactMql) {
        if (typeof compactMql.addEventListener === 'function') {
            compactMql.addEventListener('change', onViewportChange);
        } else if (typeof compactMql.addListener === 'function') {
            compactMql.addListener(onViewportChange);
        }
    }

    // The layer covers the visible viewport (iOS-safe); the window is
    // positioned inside it in px.
    const fit = fitToViewport(layer, {
        isActive: isSurfaceActive,
        layout: (w, hgt) => {
            if (destroyed) return false;
            if (Number.isFinite(w) && w > 0) vw = w;
            if (Number.isFinite(hgt) && hgt > 0) vh = hgt;
            syncViewportSize();
            queueMicrotask(() => {
                if (!destroyed) apply();
            });
            return null;
        },
    });

    function restoreFocusToAnchor() {
        const candidates = [
            lastTriggerEl,
            !pill.hidden ? pill : null,
            typeof document !== 'undefined' ? document.getElementById('workbench_topbar_drawer') : null,
        ];
        for (const el of candidates) {
            if (el && el.isConnected && !el.hidden && typeof el.focus === 'function') {
                try {
                    el.focus({ preventScroll: true });
                    return;
                } catch { /* try next */ }
            }
        }
    }

    function runOpenAnimation() {
        if (prefersReducedMotion() || typeof win.animate !== 'function') return;
        cancelAnimations();
        const mySeq = animSeq;
        if (compact) {
            winAnim = win.animate(
                [
                    { transform: 'translate3d(0, 100%, 0)' },
                    { transform: 'translate3d(0, 0, 0)' },
                ],
                { duration: 300, easing: EASE_OUT_SPRING },
            );
            if (typeof scrim.animate === 'function') {
                scrimAnim = scrim.animate(
                    [{ opacity: 0 }, { opacity: 1 }],
                    { duration: 220, easing: 'ease-out' },
                );
            }
        } else {
            winAnim = win.animate(
                [
                    { opacity: 0, transform: 'translate3d(0, 6px, 0) scale(0.94)' },
                    { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                ],
                { duration: 240, easing: EASE_OUT_SPRING },
            );
        }
        winAnim?.finished?.catch?.(() => {}).finally?.(() => {
            if (mySeq === animSeq) {
                winAnim = null;
                scrimAnim = null;
            }
        });
    }

    function collapse() {
        cancelBarDrag?.();
        flushResize();
        const wasCollapsed = collapsed;
        collapsed = true;
        cancelAnimations();

        const shouldAnimate = !wasCollapsed && !prefersReducedMotion() && typeof win.animate === 'function';
        if (shouldAnimate) {
            apply({ keepVisibleForExit: true });
            const mySeq = animSeq;
            if (compact) {
                winAnim = win.animate(
                    [
                        { transform: 'translate3d(0, 0, 0)' },
                        { transform: 'translate3d(0, 100%, 0)' },
                    ],
                    { duration: 200, easing: 'cubic-bezier(0.4, 0, 1, 1)' },
                );
                if (typeof scrim.animate === 'function') {
                    scrimAnim = scrim.animate(
                        [{ opacity: 1 }, { opacity: 0 }],
                        { duration: 180, easing: 'ease-in' },
                    );
                }
            } else {
                winAnim = win.animate(
                    [
                        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                        { opacity: 0, transform: 'translate3d(0, 6px, 0) scale(0.94)' },
                    ],
                    { duration: 160, easing: 'cubic-bezier(0.4, 0, 1, 1)' },
                );
            }
            winAnim?.finished?.catch?.(() => {}).finally?.(() => {
                if (mySeq === animSeq && collapsed) {
                    win.hidden = true;
                    scrim.hidden = true;
                    syncBodyOpenState();
                    winAnim = null;
                    scrimAnim = null;
                    fit.refresh();
                }
            });
        } else {
            apply();
            fit.refresh();
        }

        if (!wasCollapsed) {
            restoreFocusToAnchor();
            onCollapse?.();
        }
    }

    function expand() {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (active && active !== document.body && !layer.contains(active)) {
            lastTriggerEl = active;
        } else if (!pill.hidden) {
            lastTriggerEl = pill;
        }
        const wasCollapsed = collapsed;
        collapsed = false;
        cancelAnimations();
        syncViewportSize();
        fit.refresh({ immediate: true });
        apply();
        if (wasCollapsed) runOpenAnimation();
        win.focus({ preventScroll: true });
        onExpand?.();
    }

    paintTheme();
    apply();

    return {
        layer,
        body,
        win,
        pill,
        setTitle(text) {
            const next = String(text || title);
            if (titleEl.textContent !== next) titleEl.textContent = next;
            if (win.getAttribute('aria-label') !== next) win.setAttribute('aria-label', next);
        },
        setChrome(mode) {
            setClass(layer, 'is-focused', mode === 'focused');
        },
        setSimpleShell(active) {
            setClass(layer, 'is-simple-shell', active);
        },
        setReturnTo(info) {
            if (info && typeof info.onReturn === 'function') {
                returnHandler = info.onReturn;
                const nextLabel = String(info.label || i18n('Back'));
                if (backLabel.textContent !== nextLabel) backLabel.textContent = nextLabel;
                if (backBtn.title !== nextLabel) backBtn.title = nextLabel;
                if (backBtn.hidden) backBtn.hidden = false;
            } else {
                returnHandler = null;
                if (!backBtn.hidden) backBtn.hidden = true;
            }
        },
        setFocusedActions(nodes) {
            const list = Array.isArray(nodes) ? nodes.filter(Boolean) : [];
            if (list.length) {
                clear(focusedSlot);
                put(focusedSlot, list);
                if (focusedSlot.hidden) focusedSlot.hidden = false;
            } else {
                if (focusedSlot.firstChild) clear(focusedSlot);
                if (!focusedSlot.hidden) focusedSlot.hidden = true;
            }
        },
        setUiMode: syncUiMode,
        setContext(text) {
            const nextText = text || '';
            const nextHidden = !text;
            if (ctx.textContent !== nextText) ctx.textContent = nextText;
            if (ctx.hidden !== nextHidden) ctx.hidden = nextHidden;
        },
        /** Pill content when collapsed (nodes). */
        setPill(...nodes) {
            if (destroyed) return;
            cachedPillSize = null;
            clear(pill);
            put(pill, h('span', { class: 'wb-mark', 'aria-hidden': 'true' }, icon('mark', { size: 15 })), ...nodes);
            if (pillRaf) {
                globalThis.cancelAnimationFrame?.(pillRaf);
                pillRaf = 0;
            }
            if (pill.hidden) return;
            pillRaf = globalThis.requestAnimationFrame?.(() => {
                pillRaf = 0;
                if (!destroyed && !pill.hidden) placePill({ measure: true });
            }) || 0;
        },
        setMaximised(next) {
            maximised = Boolean(next);
            apply();
            persist();
        },
        resetPosition() {
            box = null;
            mobileBox = null;
            pillRaw = null;
            pillAnchor = null;
            const def = configuredDefault();
            maximised = def === 'large';
            try {
                const p = JSON.parse(globalThis.localStorage?.getItem('workbench.prefs.v1') || '{}');
                delete p.box;
                delete p.mobileBox;
                delete p.pill;
                delete p.maximised;
                globalThis.localStorage?.setItem('workbench.prefs.v1', JSON.stringify(p));
            } catch { /* ignore */ }
            apply();
        },
        refresh({ immediate = false } = {}) {
            apply();
            fit.refresh(immediate ? { immediate: true } : undefined);
        },
        collapse,
        expand,
        toggle: () => (collapsed ? expand() : collapse()),
        isCollapsed: () => collapsed,
        isCompact: () => compact,
        paintTheme,
        focus: () => win.focus({ preventScroll: true }),
        destroy() {
            if (destroyed) return;
            destroyed = true;
            syncBodyOpenState();
            cancelActiveGestures();
            cancelAnimations();
            clearIdleTimer();
            if (snapTimer) {
                clearTimeout(snapTimer);
                snapTimer = 0;
            }
            if (pillRaf) {
                globalThis.cancelAnimationFrame?.(pillRaf);
                pillRaf = 0;
            }
            if (resizeRaf) {
                globalThis.cancelAnimationFrame?.(resizeRaf);
                resizeRaf = 0;
            }
            pendingResizeFn = null;
            globalThis.removeEventListener?.('resize', onViewportChange);
            if (compactMql) {
                if (typeof compactMql.removeEventListener === 'function') {
                    compactMql.removeEventListener('change', onViewportChange);
                } else if (typeof compactMql.removeListener === 'function') {
                    compactMql.removeListener(onViewportChange);
                }
            }
            layer.removeEventListener('keydown', shieldKeys);
            layer.removeEventListener('keyup', shieldKeys);
            layer.removeEventListener('keypress', shieldKeys);
            fit.destroy();
            layer.remove();
        },
    };
}
