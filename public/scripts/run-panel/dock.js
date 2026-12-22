// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared floating Run Dock: displays live and recent runs from any attached
// RunStore (orchestrator, search-tools, …) in one floating window across
// desktop and mobile viewports, with configurable small/large default size.

import { resolvePublicAssetUrl } from '../lib/asset-url.js';
import { isAnyNativePopupOpen } from '../lib/popup-dialog.js';
import { h, clear, put, copyText, debounce } from '../lens-shared/util.js';
import { accountLocalStorage, currentAccountHandle } from '../lens-shared/current-account.js';
import { loadPrefs as loadSharedPrefs } from '../lens-shared/prefs.js';
import { button, iconButton } from '../lens-shared/ui.js';
import { fitToViewport } from '../lens-shared/viewport.js';
import { icon } from './dock-icons.js';
import { i18n, i18nFormat, listSeparator, agentName, agentRole, statusLabel, modeInfo, humanizeId, toneOf, agentAvatar } from './dock-i18n.js';
import {
    buildRunView,
    formatDuration,
    formatTokens,
    buildBlocks,
    runCounts,
    liveSummary,
    currentBlock,
    blockLabel,
    segmentPreview,
} from './dock-model.js';
import { renderSections } from './dock-sections.js';
import { createRecorder, serializeRunTrace } from './recorder.js';
import { getWorkbenchApi } from '../lens-shared/workbench-api.js';
import { getMountedSettingsDefs, subscribeMountedSettingsDefs } from '../lens-shared/settings-schema/index.js';

const PREF_KEY = 'orchestraLens.dock.v1';
const TOKENS_CSS_ID = 'luker-lens-shared-tokens-css';
const DOCK_CSS_ID = 'luker-run-panel-dock-css';
const COMPACT_MAX_WIDTH = 640;
const COMPACT_QUERY = `(max-width: ${COMPACT_MAX_WIDTH}px)`;
const DEFAULT_SIZE = { width: 300, height: 560 };
const WIDTH_RANGE = [240, 560];
const MIN_HEIGHT = 160;
const NARROW_WIDTH = 280;
const DEFAULT_POS = { right: 20, bottom: 84 };
const DEFAULT_MOBILE_POS = { right: 12, bottom: 150 };
const MOBILE_COMPOSER_MAX_WIDTH = 1000; // viewport hardware breakpoint matching mobile-styles.css and lens.css full-width composer
const MOBILE_DEFAULT_WIDTH = 356;
const SHRINK_AFTER_MS = 4000;

function normalizeDefaultDockSize(value) {
    return value === 'large' ? 'large' : 'small';
}

function normalizePrefsObject(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        ...src,
        autoOpen: src.autoOpen !== false,
        defaultSize: normalizeDefaultDockSize(src.defaultSize),
    };
}

const prefListeners = new Set();
const liveDocks = new Set();

function notifyPrefListeners(prefs) {
    const snapshot = {
        autoOpen: prefs.autoOpen !== false,
        defaultSize: normalizeDefaultDockSize(prefs.defaultSize),
    };
    for (const fn of prefListeners) {
        try {
            fn(snapshot);
        } catch (err) {
            console.error('[run-panel] pref listener error:', err);
        }
    }
    return snapshot;
}

export function getRunDockPrefs() {
    const storage = accountLocalStorage();
    const handle = currentAccountHandle();
    const loaded = handle ? loadPrefs(storage) : {};
    const normalized = normalizePrefsObject(loaded);
    return {
        autoOpen: normalized.autoOpen,
        defaultSize: normalized.defaultSize,
    };
}

export function setRunDockPrefs(patch = {}) {
    const storage = accountLocalStorage();
    const handle = currentAccountHandle();
    if (!handle || !patch || typeof patch !== 'object') {
        return getRunDockPrefs();
    }
    const next = normalizePrefsObject(loadPrefs(storage));
    if (typeof patch.autoOpen === 'boolean') {
        next.autoOpen = patch.autoOpen;
    }
    if (patch.defaultSize === 'small' || patch.defaultSize === 'large') {
        next.defaultSize = patch.defaultSize;
    }
    if (patch.resetPosition) {
        delete next.pos;
        delete next.size;
        delete next.mobilePos;
        delete next.pillPos;
        delete next.mobilePillPos;
    }
    savePrefs(storage, next);
    for (const dock of liveDocks) {
        dock._applyExternalPrefs?.(patch);
    }
    return notifyPrefListeners(next);
}

export function resetRunDockPosition() {
    return setRunDockPrefs({ resetPosition: true });
}

export function subscribeRunDockPrefs(listener) {
    if (typeof listener !== 'function') return () => {};
    prefListeners.add(listener);
    return () => { prefListeners.delete(listener); };
}

export function ensureDockStyles(doc = globalThis.document) {
    if (!doc?.head) return;
    if (!doc.getElementById(TOKENS_CSS_ID) && !doc.querySelector('link[href*="lens-shared/tokens.css"]')) {
        const link = doc.createElement('link');
        link.id = TOKENS_CSS_ID;
        link.rel = 'stylesheet';
        link.href = resolvePublicAssetUrl('scripts/lens-shared/tokens.css');
        doc.head.appendChild(link);
    }
    if (!doc.getElementById(DOCK_CSS_ID) && !doc.querySelector('link[href*="run-panel/dock.css"]')) {
        const link = doc.createElement('link');
        link.id = DOCK_CSS_ID;
        link.rel = 'stylesheet';
        link.href = resolvePublicAssetUrl('scripts/run-panel/dock.css');
        doc.head.appendChild(link);
    }
}

function applyStylePatch(style, patch) {
    for (const [key, value] of Object.entries(patch)) {
        if (style[key] !== value) style[key] = value;
    }
}

function loadPrefs(prefStorage) {
    const raw = prefStorage?.getItem?.(PREF_KEY);
    if (raw == null || raw === '') return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
        console.error('[run-panel/dock] failed to parse dock preferences:', err);
        return {};
    }
}

function savePrefs(prefStorage, prefs) {
    if (!prefStorage?.getHandle?.()) return;
    const existingRaw = prefStorage?.getItem?.(PREF_KEY);
    if (existingRaw) {
        try {
            JSON.parse(existingRaw);
        } catch {
            // Preserve corrupted stored preferences rather than clobbering them.
            return;
        }
    }
    try {
        prefStorage?.setItem?.(PREF_KEY, JSON.stringify(prefs));
    } catch (err) {
        console.error('[run-panel/dock] failed to save dock preferences:', err);
    }
}

function hostTheme() {
    const tint = getComputedStyle(document.documentElement).getPropertyValue('--SmartThemeBlurTintColor').trim();
    const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(tint);
    if (m) {
        const [r, g, b] = m.slice(1, 4).map(Number);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140 ? 'light' : 'dark';
    }
    return globalThis.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function detectTheme() {
    const pref = loadSharedPrefs()?.theme;
    if (pref === 'light' || pref === 'dark') return pref;
    return hostTheme();
}

/**
 * @param {{
 *   recorder: object,
 *   getFlow?: (source?: string) => object|null,
 *   onInspect?: ((runKey: string) => void)|null,
 *   onDiagnose?: ((runKey: string) => void)|null,
 *   getInspectHandler?: ((source: string) => ((runKey: string) => void)|null)|null,
 *   getDiagnoseHandler?: ((source: string) => ((runKey: string) => void)|null)|null,
 *   container?: HTMLElement,
 * }} options
 */
export function createDock({
    recorder,
    getFlow = () => null,
    onInspect = null,
    onDiagnose = null,
    getInspectHandler = null,
    getDiagnoseHandler = null,
    container = document.body,
}) {
    ensureDockStyles(container?.ownerDocument || document);
    const prefStorage = accountLocalStorage();
    let prefsHandle = currentAccountHandle();
    let prefs = normalizePrefsObject(prefsHandle ? loadPrefs(prefStorage) : {});
    const compactMql = globalThis.matchMedia?.(COMPACT_QUERY);
    const vv = globalThis.visualViewport || null;
    let state = 'closed';
    let expanded = new Set();
    let expandedTextBlocks = new Set();
    let pinnedBottom = true;
    let shownRunKey = '';
    let shownBlockId = '';
    let destroyed = false;
    let size = normalizeDefaultDockSize(prefs.defaultSize);
    let menuOpen = false;
    let shrinkTimer = 0;
    const isCompact = () => {
        const layoutW = Number(globalThis.innerWidth);
        if (Number.isFinite(layoutW) && layoutW > 0) {
            return layoutW <= COMPACT_MAX_WIDTH;
        }
        return Boolean(compactMql?.matches);
    };
    let lastCompact = isCompact();

    const root = h('div', { class: 'rpdock lw-surface rp-dock', role: 'complementary', 'aria-label': i18n('Run panel'), tabIndex: -1, dataset: { state } });
    const head = h('header', { class: 'rp-dock-head' });
    const body = h('div', { class: 'rp-dock-body' });
    const resizer = h('div', { class: 'rp-dock-resize', title: i18n('Drag to resize'), 'aria-hidden': 'true' });
    const menu = h('div', { class: 'rp-menu rp-dock-menu', role: 'menu', hidden: true });
    const toastEl = h('div', { class: 'rp-dock-toast', hidden: true });
    put(root, resizer, head, body, menu, toastEl);
    let pillDragged = false;
    const pillMain = h('button', {
        type: 'button',
        class: 'rp-dock-pill-main',
        onClick: () => {
            if (pillDragged) { pillDragged = false; return; }
            syncPrefs();
            size = normalizeDefaultDockSize(prefs.defaultSize);
            setState('open');
        },
    });
    const pillClose = h('button', {
        type: 'button',
        class: 'rp-dock-pill-x',
        title: i18n('Close'),
        'aria-label': i18n('Close'),
        onClick: () => {
            setState('closed');
        },
    }, icon('x', { size: 13 }));
    const pill = h('div', { class: 'rpdock lw-surface rp-dock-pill', hidden: true }, pillMain, pillClose);
    const scrim = h('div', {
        class: 'rpdock lw-surface rp-dock-scrim',
        hidden: true,
        onClick: () => (normalizeDefaultDockSize(prefs.defaultSize) === 'large' ? collapse() : setSize('small')),
    });

    root.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            if (menuOpen) setMenu(false);
            else if (size === 'large' && normalizeDefaultDockSize(prefs.defaultSize) !== 'large') setSize('small');
            else collapse();
            return;
        }
        event.stopPropagation();
    });
    body.addEventListener('scroll', () => {
        pinnedBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    });

    function applyTheme() {
        const theme = detectTheme(prefStorage);
        root.dataset.theme = theme;
        pill.dataset.theme = theme;
        scrim.dataset.theme = theme;
    }

    const viewportSize = () => {
        const currentVv = globalThis.visualViewport || vv;
        const vvW = Number(currentVv?.width);
        const vvH = Number(currentVv?.height);
        const inW = Number(globalThis.innerWidth);
        const inH = Number(globalThis.innerHeight);
        return {
            vw: Math.round(Number.isFinite(vvW) && vvW > 0 ? vvW : (Number.isFinite(inW) && inW > 0 ? inW : 1280)),
            vh: Math.round(Number.isFinite(vvH) && vvH > 0 ? vvH : (Number.isFinite(inH) && inH > 0 ? inH : 800)),
            ox: Math.round(currentVv?.offsetLeft ?? 0),
            oy: Math.round(currentVv?.offsetTop ?? 0),
        };
    };
    const clampNum = (n, lo, hi) => Math.round(Math.min(Math.max(lo, Number(n) || 0), Math.max(lo, hi)));
    function clampPos(pos, width = floatSize.width) {
        const { vw, vh } = viewportSize();
        return { right: clampNum(pos?.right, 8, vw - width - 8), bottom: clampNum(pos?.bottom, 8, vh - 140) };
    }
    function clampMobilePos(pos, width) {
        const { vw, vh } = viewportSize();
        const w = width ?? clampNum(MOBILE_DEFAULT_WIDTH, 220, Math.max(220, vw - 24));
        return { right: clampNum(pos?.right, 8, Math.max(8, vw - w - 8)), bottom: clampNum(pos?.bottom, 8, Math.max(8, vh - 152)) };
    }
    function clampSize(sz, pos = floatPos) {
        const { vw, vh } = viewportSize();
        return {
            width: clampNum(sz?.width, WIDTH_RANGE[0], Math.min(WIDTH_RANGE[1], vw - pos.right - 8)),
            height: clampNum(sz?.height, MIN_HEIGHT, vh - pos.bottom - 16),
        };
    }

    let wantPos = { ...DEFAULT_POS, ...(prefs.pos || {}) };
    let wantSize = { ...DEFAULT_SIZE, ...(prefs.size || {}) };
    let wantMobilePos = { ...DEFAULT_MOBILE_POS, ...(prefs.mobilePos || {}) };
    let wantPillPos = prefs.pillPos && typeof prefs.pillPos === 'object' ? { ...prefs.pillPos } : null;
    let wantMobilePillPos = prefs.mobilePillPos && typeof prefs.mobilePillPos === 'object' ? { ...prefs.mobilePillPos } : null;
    let floatSize = { width: clampNum(wantSize.width, ...WIDTH_RANGE), height: wantSize.height };
    let floatPos = clampPos(wantPos);
    let mobileFloatPos = clampMobilePos(wantMobilePos);

    function reloadPrefsFromStorage({ updateSizeIfClosed = true } = {}) {
        prefs = normalizePrefsObject(prefsHandle ? loadPrefs(prefStorage) : {});
        wantPos = { ...DEFAULT_POS, ...(prefs.pos || {}) };
        wantSize = { ...DEFAULT_SIZE, ...(prefs.size || {}) };
        wantMobilePos = { ...DEFAULT_MOBILE_POS, ...(prefs.mobilePos || {}) };
        wantPillPos = prefs.pillPos && typeof prefs.pillPos === 'object' ? { ...prefs.pillPos } : null;
        wantMobilePillPos = prefs.mobilePillPos && typeof prefs.mobilePillPos === 'object' ? { ...prefs.mobilePillPos } : null;
        floatSize = { width: clampNum(wantSize.width, ...WIDTH_RANGE), height: wantSize.height };
        floatPos = clampPos(wantPos);
        mobileFloatPos = clampMobilePos(wantMobilePos);
        if (updateSizeIfClosed && state !== 'open') {
            size = normalizeDefaultDockSize(prefs.defaultSize);
        }
    }

    function syncPrefs() {
        const nextHandle = currentAccountHandle();
        if (nextHandle === prefsHandle) return;
        prefsHandle = nextHandle;
        reloadPrefsFromStorage({ updateSizeIfClosed: true });
    }

    function placeFloat() {
        if (destroyed || state !== 'open' || !root.isConnected) return;
        const { vw, vh, ox, oy } = viewportSize();
        const compact = isCompact();
        root.classList.toggle('is-compact', compact);
        floatPos = clampPos(wantPos, clampNum(wantSize.width, ...WIDTH_RANGE));
        floatSize = clampSize(wantSize, floatPos);
        const compactWidth = clampNum(MOBILE_DEFAULT_WIDTH, 220, Math.max(220, vw - 24));
        mobileFloatPos = clampMobilePos(wantMobilePos, compactWidth);
        const st = root.style;
        if (size === 'large') {
            const marginX = compact ? 24 : 48;
            const maxW = compact ? 560 : 820; // viewport hardware dimensions for centered modal readability
            const maxH = compact ? 680 : 920; // viewport hardware height limit for centered modal
            const ratioH = compact ? 0.78 : 0.86;
            const width = Math.max(240, Math.min(maxW, vw - marginX)); // viewport hardware dimensions for centered modal readability
            const height = Math.max(200, Math.min(Math.round(vh * ratioH), maxH)); // viewport hardware height limit for centered modal
            applyStylePatch(st, {
                left: `${ox + Math.round((vw - width) / 2)}px`,
                top: `${oy + Math.round((vh - height) / 2)}px`,
                right: '',
                bottom: '',
                width: `${width}px`,
                height: `${height}px`,
                maxHeight: '',
            });
            root.classList.remove('is-narrow');
            return;
        }
        if (compact) {
            // downstream-limit(ui-layout): cap compact mobile floating dock height at 340px so underlying chat viewport remains readable
            const maxH = clampNum(Math.min(Math.round(vh * 0.46), 340), 140, Math.max(140, vh - mobileFloatPos.bottom - 12));
            const vvRight = Math.max(0, Math.round((globalThis.innerWidth || vw) - (ox + vw)));
            const vvBottom = Math.max(0, Math.round((globalThis.innerHeight || vh) - (oy + vh)));
            applyStylePatch(st, {
                left: '',
                top: '',
                right: `${mobileFloatPos.right + vvRight}px`,
                bottom: `${mobileFloatPos.bottom + vvBottom}px`,
                width: `${compactWidth}px`,
                height: '',
                maxHeight: `${maxH}px`,
            });
            root.classList.toggle('is-narrow', compactWidth < NARROW_WIDTH);
            return;
        }
        applyStylePatch(st, { left: '', top: '', right: `${floatPos.right}px`, bottom: `${floatPos.bottom}px`, width: `${floatSize.width}px`, height: '', maxHeight: `${floatSize.height}px` });
        root.classList.toggle('is-narrow', floatSize.width < NARROW_WIDTH);
    }

    let sizing = null;
    function commitSizeDrag() {
        const nextSize = wantSize;
        const nextPos = wantPos;
        syncPrefs();
        wantSize = nextSize;
        wantPos = nextPos;
        prefs.size = wantSize;
        prefs.pos = wantPos;
        savePrefs(prefStorage, prefs);
    }
    function cancelSizeDrag() {
        if (!sizing) return;
        const { id, moved } = sizing;
        sizing = null;
        if (resizer.hasPointerCapture?.(id)) resizer.releasePointerCapture?.(id);
        root.classList.remove('is-resizing');
        if (moved) commitSizeDrag();
    }
    resizer.addEventListener('pointerdown', (event) => {
        if (isCompact() || size !== 'small' || event.button !== 0) return;
        cancelSizeDrag();
        const rect = root.getBoundingClientRect();
        sizing = { id: event.pointerId, x: event.clientX, y: event.clientY, width: rect.width, height: rect.height, pos: { ...floatPos }, moved: false };
        resizer.setPointerCapture?.(event.pointerId);
        root.classList.add('is-resizing');
        event.preventDefault();
        event.stopPropagation();
    });
    resizer.addEventListener('pointermove', (event) => {
        if (!sizing || event.pointerId !== sizing.id) return;
        sizing.moved = true;
        const dx = Math.max(event.clientX - sizing.x, 8 - sizing.pos.right);
        const dy = Math.max(event.clientY - sizing.y, 8 - sizing.pos.bottom);
        const width = clampNum(sizing.width + dx, ...WIDTH_RANGE);
        const height = Math.max(MIN_HEIGHT, Math.round(sizing.height + dy));
        wantPos = { right: sizing.pos.right - (width - sizing.width), bottom: sizing.pos.bottom - (height - sizing.height) };
        wantSize = clampSize({ width, height }, wantPos);
        placeFloat();
    });
    const endSize = (event) => {
        if (!sizing || event.pointerId !== sizing.id) return;
        const id = sizing.id;
        sizing = null;
        if (resizer.hasPointerCapture?.(id)) resizer.releasePointerCapture?.(id);
        root.classList.remove('is-resizing');
        commitSizeDrag();
    };
    resizer.addEventListener('pointerup', endSize);
    resizer.addEventListener('pointercancel', endSize);

    let drag = null;
    let cancelHeadDrag = null;
    let lastHeadTapAt = 0;
    let lastHeadTapPos = { x: 0, y: 0 };
    let lastHeadTouchDblAt = 0;
    const eCoord = (v) => Number(v) || 0;
    const onHeadMove = (event) => {
        if (!drag || event.pointerId !== drag.id) return;
        if (event.pointerType === 'mouse' && typeof event.buttons === 'number' && (event.buttons & 1) === 0) {
            finishHeadGesture(event, true);
            return;
        }
        if (size !== 'small') return;
        const dx = eCoord(event.clientX) - drag.x;
        const dy = eCoord(event.clientY) - drag.y;
        if (!drag.active) {
            if (Math.hypot(dx, dy) < 6) return;
            drag.active = true;
            head.setPointerCapture?.(event.pointerId);
            root.classList.add('is-dragging');
        }
        event.preventDefault();
        const nextRaw = { right: drag.pos.right - dx, bottom: drag.pos.bottom - dy };
        if (drag.compact) {
            wantMobilePos = clampMobilePos(nextRaw);
        } else {
            wantPos = clampPos(nextRaw);
        }
        placeFloat();
    };
    const onHeadUp = (e) => finishHeadGesture(e, false);
    const onHeadCancel = (e) => finishHeadGesture(e, true);
    const onHeadBlur = () => {
        if (drag) finishHeadGesture({ pointerId: drag.id }, true);
    };
    const detachHeadListeners = () => {
        globalThis.removeEventListener('pointermove', onHeadMove);
        globalThis.removeEventListener('pointerup', onHeadUp);
        globalThis.removeEventListener('pointercancel', onHeadCancel);
        globalThis.removeEventListener('blur', onHeadBlur);
        cancelHeadDrag = null;
    };
    function finishHeadGesture(event, cancelled = false) {
        if (!drag || event.pointerId !== drag.id) return;
        const pointerId = drag.id;
        const wasCompact = drag.compact;
        const wasActive = drag.active;
        drag = null;
        detachHeadListeners();
        root.classList.remove('is-dragging');
        if (wasActive) {
            if (cancelled && head.hasPointerCapture?.(pointerId)) head.releasePointerCapture?.(pointerId);
            if (wasCompact) {
                const nextMobilePos = wantMobilePos;
                syncPrefs();
                wantMobilePos = nextMobilePos;
                prefs.mobilePos = wantMobilePos;
            } else {
                const nextPos = wantPos;
                syncPrefs();
                wantPos = nextPos;
                prefs.pos = wantPos;
            }
            savePrefs(prefStorage, prefs);
            return;
        }
        if (!cancelled && event.pointerType !== 'mouse') {
            const now = Date.now();
            const cx = eCoord(event.clientX);
            const cy = eCoord(event.clientY);
            if (now - lastHeadTapAt < 320 && Math.hypot(cx - lastHeadTapPos.x, cy - lastHeadTapPos.y) < 28) {
                lastHeadTapAt = 0;
                lastHeadTouchDblAt = now;
                setSize(size === 'large' ? 'small' : 'large');
            } else {
                lastHeadTapAt = now;
                lastHeadTapPos = { x: cx, y: cy };
            }
        }
    }
    head.addEventListener('pointerdown', (event) => {
        if ((event.pointerType === 'mouse' && event.button !== 0) || event.target.closest('button')) return;
        cancelHeadDrag?.();
        const compact = isCompact();
        drag = {
            id: event.pointerId,
            x: eCoord(event.clientX),
            y: eCoord(event.clientY),
            compact,
            active: false,
            pos: compact ? { ...mobileFloatPos } : { ...floatPos },
        };
        cancelHeadDrag = onHeadBlur;
        globalThis.addEventListener('pointermove', onHeadMove);
        globalThis.addEventListener('pointerup', onHeadUp);
        globalThis.addEventListener('pointercancel', onHeadCancel);
        globalThis.addEventListener('blur', onHeadBlur);
    });
    head.addEventListener('dblclick', (event) => {
        if (event.target.closest('button')) return;
        if (Date.now() - lastHeadTouchDblAt < 450) return;
        setSize(size === 'large' ? 'small' : 'large');
    });

    function setSize(next) {
        size = normalizeDefaultDockSize(next);
        root.dataset.size = size;
        setMenu(false);
        setState(state);
    }

    function resolveInspect(source) {
        return getInspectHandler?.(source) || onInspect || null;
    }

    function resolveDiagnose(source) {
        return getDiagnoseHandler?.(source) || onDiagnose || null;
    }

    function updateDefaultSizeFromMenu(nextDefault) {
        const normalized = normalizeDefaultDockSize(nextDefault);
        if (currentAccountHandle()) {
            setRunDockPrefs({ defaultSize: normalized });
            setMenu(false);
        } else {
            prefs.defaultSize = normalized;
            setSize(normalized);
        }
    }

    function setMenu(open) {
        syncPrefs();
        menuOpen = open;
        menu.hidden = !open;
        if (!open) { clear(menu); return; }
        const item = (label, onClick, extra = {}) => h('button', { type: 'button', class: 'rp-menu-item', role: 'menuitem', onClick, ...extra },
            h('span', { class: 'rp-menu-check' }, extra['aria-checked'] === 'true' ? icon('check', { size: 13 }) : null),
            h('span', { class: 'rp-menu-title', text: label }));
        const sep = () => h('div', { class: 'rp-menu-sep', role: 'separator' });
        const data = currentView();
        const inspectFn = data ? resolveInspect(data.view.source) : null;
        const defSize = normalizeDefaultDockSize(prefs.defaultSize);
        put(clear(menu),
            item(i18n('Open automatically on run'), () => {
                syncPrefs();
                if (currentAccountHandle()) {
                    setRunDockPrefs({ autoOpen: !prefs.autoOpen });
                } else {
                    prefs.autoOpen = !prefs.autoOpen;
                }
                setMenu(true);
            }, { role: 'menuitemcheckbox', 'aria-checked': String(prefs.autoOpen) }),
            sep(),
            item(i18n('Open in small window by default'), () => updateDefaultSizeFromMenu('small'), { role: 'menuitemradio', 'aria-checked': String(defSize === 'small') }),
            item(i18n('Open in large window by default'), () => updateDefaultSizeFromMenu('large'), { role: 'menuitemradio', 'aria-checked': String(defSize === 'large') }),
            data ? sep() : null,
            data ? item(i18n('Export trace'), () => { setMenu(false); exportTrace(data.view); }) : null,
            inspectFn && data ? item(i18n('Inspect run'), () => { setMenu(false); inspectFn(data.view.runKey); }) : null);
        const { vh } = viewportSize();
        const headRect = head.getBoundingClientRect();
        const spaceBelow = vh - headRect.bottom;
        const flipUp = size === 'small' && spaceBelow < 240 && headRect.top > 220;
        menu.classList.toggle('is-up', flipUp);
    }
    const onOutside = (event) => {
        if (menuOpen && !menu.contains(event.target) && !event.target.closest?.('.rp-dock-more')) setMenu(false);
    };
    const onDocumentKeydown = (event) => {
        if (destroyed || event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
        if (state !== 'open' || (!menuOpen && size !== 'large')) return;
        if (isAnyNativePopupOpen() || document.querySelector('dialog[open]:not([closing]), .lw-att-lightbox, .lw-dialog-backdrop, .lw-ws-popup')) return;
        event.preventDefault();
        event.stopPropagation();
        if (menuOpen) setMenu(false);
        else if (size === 'large' && normalizeDefaultDockSize(prefs.defaultSize) !== 'large') setSize('small');
        else collapse();
    };
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onDocumentKeydown, true);

    function rawForView(view) {
        if (!view) return null;
        return recorder.getRun?.(view.runKey)
            || recorder.currents().find(item => `${item.source}:${item.runId}` === view.runKey)
            || recorder.history().find(item => `${item.source}:${item.runId}` === view.runKey)
            || null;
    }

    function serializeCurrentTrace() {
        const data = currentView();
        const raw = rawForView(data?.view);
        return serializeRunTrace(raw);
    }

    function exportTrace(view) {
        const raw = rawForView(view);
        if (!raw) return;
        const text = serializeRunTrace(raw);
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const link = h('a', { href: url, download: `${view.source === 'search' ? 'search-agent' : view.source || 'run'}-run-${view.runId}.json` });
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 0);
    }

    function scheduleShrink(delay = SHRINK_AFTER_MS) {
        clearTimeout(shrinkTimer);
        shrinkTimer = setTimeout(() => {
            if (destroyed || state !== 'open' || size !== 'small' || recorder.isRunning()) return;
            const hovered = (() => { try { return root.matches(':hover'); } catch { return false; } })();
            if (menuOpen || drag || sizing || expanded.size > 0 || hovered) { scheduleShrink(1500); return; }
            setState('pill');
        }, delay);
    }

    const scrimFit = fitToViewport(scrim, { vhVar: null, resetAnimation: false });
    let pillMetrics = null;
    function ownTranslate(el) {
        const tf = globalThis.getComputedStyle?.(el)?.transform;
        if (!tf || tf === 'none') return { x: 0, y: 0 };
        const m2 = /^matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([-\d.]+),\s*([-\d.]+)\)$/.exec(tf);
        if (m2) return { x: Number(m2[1]) || 0, y: Number(m2[2]) || 0 };
        const m3 = /^matrix3d\((?:[^,]+,){12}\s*([-\d.]+),\s*([-\d.]+),/.exec(tf);
        if (m3) return { x: Number(m3[1]) || 0, y: Number(m3[2]) || 0 };
        return { x: 0, y: 0 };
    }
    function clampPillPos(pos, pillW = 180, pillH = 38) {
        const { vw, vh } = viewportSize();
        return {
            right: clampNum(pos?.right, 6, Math.max(6, vw - pillW - 6)),
            bottom: clampNum(pos?.bottom, 6, Math.max(6, vh - pillH - 6)),
        };
    }
    function currentPillMargin(compact, pillW, pillH) {
        const custom = compact ? wantMobilePillPos : wantPillPos;
        if (custom) return clampPillPos(custom, pillW, pillH);
        if (compact) return clampPillPos(DEFAULT_MOBILE_POS, pillW, pillH);
        const { vw } = viewportSize();
        const basePos = clampPos(wantPos, clampNum(wantSize.width, ...WIDTH_RANGE));
        const fallback = (!prefs.pos && vw <= MOBILE_COMPOSER_MAX_WIDTH)
            ? { right: basePos.right, bottom: DEFAULT_MOBILE_POS.bottom }
            : basePos;
        return clampPillPos(fallback, pillW, pillH);
    }
    function measurePillMetrics(vw, compact, innerW, sig) {
        pill.style.left = 'auto';
        pill.style.right = '0px';
        pill.style.top = '0px';
        pill.style.bottom = 'auto';
        const r = pill.getBoundingClientRect();
        const tr = ownTranslate(pill);
        const rawScale = pill.offsetHeight > 0 && r.height > 0 ? r.height / pill.offsetHeight : 1;
        const scale = Math.abs(rawScale - 1) < 0.01 ? 1 : rawScale;
        pillMetrics = {
            cbRight: r.width > 0 ? (r.right - tr.x) : innerW,
            cbTop: r.top - tr.y,
            scale,
            visualH: r.height,
            logicalW: (r.width / scale) || 180,
            logicalH: (r.height / scale) || 38,
            innerW,
            compact,
            sig,
        };
        return pillMetrics;
    }
    function placePill({ measure = false } = {}) {
        if (pill.hidden || !pill.isConnected) return;
        const { vw, vh, ox, oy } = viewportSize();
        const compact = isCompact();
        const innerW = globalThis.innerWidth || vw;
        const sig = pill.dataset.sig || '';
        pill.classList.toggle('is-compact', compact);
        const needsMeasure = measure
            || !pillMetrics
            || pillMetrics.innerW !== innerW
            || pillMetrics.compact !== compact
            || pillMetrics.sig !== sig;
        const metrics = needsMeasure ? measurePillMetrics(vw, compact, innerW, sig) : pillMetrics;
        const { right: marginRight, bottom: marginBottom } = currentPillMargin(compact, metrics.logicalW, metrics.logicalH);
        applyStylePatch(pill.style, {
            left: 'auto',
            right: `${(metrics.cbRight - (ox + vw)) / metrics.scale + marginRight}px`,
            top: `${(oy + vh - metrics.visualH - metrics.cbTop) / metrics.scale - marginBottom}px`,
            bottom: 'auto',
        });
    }

    let cancelPillDrag = null;
    let pillDragResetTimer = null;
    pill.addEventListener('pointerdown', (event) => {
        if ((event.pointerType === 'mouse' && event.button !== 0) || event.target?.closest?.('.rp-dock-pill-x')) return;
        cancelPillDrag?.();
        clearTimeout(pillDragResetTimer);
        const pointerId = event.pointerId;
        const compact = isCompact();
        const r = pill.getBoundingClientRect();
        const startMargin = currentPillMargin(compact, r.width || 180, r.height || 38);
        const start = { x: event.clientX, y: event.clientY, ...startMargin, w: r.width || 180, h: r.height || 38 };
        let draggingPill = false;
        pillDragged = false;
        let finish = null;
        let onBlur = null;
        const cleanup = () => {
            pill.classList.remove('is-dragging');
            globalThis.removeEventListener('pointermove', move);
            globalThis.removeEventListener('pointerup', end);
            globalThis.removeEventListener('pointercancel', cancel);
            globalThis.removeEventListener('blur', onBlur);
            if (cancelPillDrag === onBlur) cancelPillDrag = null;
        };
        finish = (cancelled = false) => {
            cleanup();
            if (cancelled) pillDragged = false;
            if (!draggingPill) return;
            if (cancelled && pill.hasPointerCapture?.(pointerId)) pill.releasePointerCapture?.(pointerId);
            if (compact) {
                const nextMobilePillPos = wantMobilePillPos;
                syncPrefs();
                wantMobilePillPos = nextMobilePillPos;
                prefs.mobilePillPos = wantMobilePillPos;
            } else {
                const nextPillPos = wantPillPos;
                syncPrefs();
                wantPillPos = nextPillPos;
                prefs.pillPos = wantPillPos;
            }
            savePrefs(prefStorage, prefs);
            if (!cancelled) {
                clearTimeout(pillDragResetTimer);
                pillDragResetTimer = setTimeout(() => { pillDragged = false; }, 0);
            }
        };
        const move = (e) => {
            if (e.pointerId !== pointerId) return;
            if (e.pointerType === 'mouse' && typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
                finish(true);
                return;
            }
            const dx = e.clientX - start.x;
            const dy = e.clientY - start.y;
            if (!draggingPill) {
                if (Math.hypot(dx, dy) < 6) return;
                draggingPill = true;
                pillDragged = true;
                pill.setPointerCapture?.(pointerId);
                pill.classList.add('is-dragging');
            }
            e.preventDefault();
            const next = clampPillPos({ right: start.right - dx, bottom: start.bottom - dy }, start.w, start.h);
            if (compact) wantMobilePillPos = next;
            else wantPillPos = next;
            placePill();
        };
        const end = (e) => {
            if (e.pointerId !== pointerId) return;
            finish(false);
        };
        const cancel = (e) => {
            if (e.pointerId !== pointerId) return;
            finish(true);
        };
        onBlur = () => finish(true);
        cancelPillDrag = onBlur;
        globalThis.addEventListener('pointermove', move);
        globalThis.addEventListener('pointerup', end);
        globalThis.addEventListener('pointercancel', cancel);
        globalThis.addEventListener('blur', onBlur);
    });
    let orientTimer = 0;
    let resizeFrame = 0;
    const dockWin = container?.ownerDocument?.defaultView || globalThis;
    const cancelResizeFrame = () => {
        if (!resizeFrame) return;
        if (typeof dockWin.cancelAnimationFrame === 'function') dockWin.cancelAnimationFrame(resizeFrame);
        else if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(resizeFrame);
        resizeFrame = 0;
    };
    const hasVisibleSurface = () => state === 'open' || (state === 'pill' && !pill.hidden);
    const syncViewportLayout = () => {
        resizeFrame = 0;
        if (destroyed) return;
        const compact = isCompact();
        if (compact !== lastCompact) {
            lastCompact = compact;
            pillMetrics = null;
            cancelHeadDrag?.();
            cancelPillDrag?.();
            cancelSizeDrag();
            if (menuOpen) setMenu(false);
            root.classList.toggle('is-compact', compact);
            pill.classList.toggle('is-compact', compact);
        }
        if (!hasVisibleSurface()) return;
        if (state === 'open') {
            if (size === 'large') scrimFit.refresh();
            placeFloat();
        }
        if (!pill.hidden) placePill();
    };
    const scheduleViewportLayout = () => {
        if (destroyed) return;
        const compact = isCompact();
        if (compact !== lastCompact) {
            cancelResizeFrame();
            syncViewportLayout();
            return;
        }
        if (!hasVisibleSurface()) {
            cancelResizeFrame();
            return;
        }
        if (resizeFrame) return;
        if (typeof dockWin.requestAnimationFrame === 'function') {
            resizeFrame = dockWin.requestAnimationFrame(syncViewportLayout);
        } else if (typeof globalThis.requestAnimationFrame === 'function') {
            resizeFrame = globalThis.requestAnimationFrame(syncViewportLayout);
        } else {
            syncViewportLayout();
        }
    };
    const onResize = () => scheduleViewportLayout();
    const onStyleLoad = () => {
        pillMetrics = null;
        scheduleViewportLayout();
    };
    const onOrientation = () => {
        pillMetrics = null;
        clearTimeout(orientTimer);
        orientTimer = 0;
        if (destroyed || !root.isConnected || !hasVisibleSurface()) return;
        scheduleViewportLayout();
        orientTimer = setTimeout(() => {
            orientTimer = 0;
            pillMetrics = null;
            if (!destroyed && root.isConnected && hasVisibleSurface()) {
                scheduleViewportLayout();
            }
        }, 350);
    };
    const dockCssLink = (container?.ownerDocument || document).getElementById(DOCK_CSS_ID);
    dockCssLink?.addEventListener?.('load', onStyleLoad);
    (container?.ownerDocument || document).fonts?.ready?.then?.(() => {
        if (!destroyed && !pill.hidden) placePill({ measure: true });
    });
    globalThis.addEventListener('resize', onResize);
    globalThis.addEventListener('orientationchange', onOrientation);
    vv?.addEventListener('resize', onResize);
    vv?.addEventListener('scroll', onResize);

    function setState(next) {
        syncPrefs();
        if (next !== 'open') {
            cancelHeadDrag?.();
            cancelSizeDrag();
            setMenu(false);
            clearTimeout(shrinkTimer);
        }
        if (next !== 'pill') cancelPillDrag?.();
        state = next;
        root.dataset.state = state;
        const compact = isCompact();
        lastCompact = compact;
        root.classList.toggle('is-compact', compact);
        pill.classList.toggle('is-compact', compact);
        root.dataset.size = size;
        const showScrim = state === 'open' && size === 'large';
        scrim.hidden = !showScrim;
        if (showScrim) {
            scrimFit.refresh({ immediate: true });
        } else {
            scrimFit.refresh();
        }
        if (state === 'open') {
            placeFloat();
        }
        if (state === 'closed') {
            cancelResizeFrame();
            clearTimeout(orientTimer);
            orientTimer = 0;
        }
        render();
        if (state === 'open' && !root.contains(document.activeElement) && !isAnyNativePopupOpen() && !document.querySelector('dialog[open]:not([closing])')) {
            root.focus?.({ preventScroll: true });
        }
        if (!pill.hidden) placePill();
    }

    function collapse() {
        setState(recorder.isRunning() || currentView() ? 'pill' : 'closed');
    }

    function currentView() {
        const runs = recorder.currents().filter(run => !run.quiet);
        const live = runs.find(run => run.status === 'running');
        const raw = live || runs[0];
        if (!raw) return null;
        const flow = getFlow(raw.source) || null;
        const view = buildRunView(raw, Object.keys(flow?.agents || {}));
        view.source = raw.source;
        view.runKey = `${raw.source}:${raw.runId}`;
        view.mode = raw.source === 'search' ? 'search' : view.mode;
        if (view.mode === 'spec' && flow?.mode === 'single') view.displayMode = 'single';
        return { view, flow, others: runs.filter(run => run !== raw && run.status === 'running') };
    }

    function modeLabel(view) {
        return modeInfo(view.displayMode || view.mode).label;
    }

    function sourceIconName(source) {
        const customIcon = sourceConfigs.get(source)?.iconName;
        if (customIcon) return customIcon;
        if (source === 'search') return 'search';
        if (source === 'sd') return 'image';
        if (source === 'orchestrator') return 'conductor';
        return 'play';
    }

    function sourceShortLabel(source) {
        const customLabel = sourceConfigs.get(source)?.label;
        if (customLabel) return typeof customLabel === 'function' ? String(customLabel()) : String(customLabel);
        if (source === 'search') return i18n('Online search');
        if (source === 'sd') return i18n('Image Generation');
        if (source === 'orchestrator') return i18n('Orchestration');
        if (!source || source === 'run') return i18n('Run panel');
        return humanizeId(source);
    }

    function sourceTitle(view, separator = ' · ') {
        if (view.source === 'search') return i18n('Online search');
        if (view.source === 'sd') return i18n('Image Generation');
        const base = sourceShortLabel(view.source);
        const rawMode = String(view.displayMode || view.mode || '').trim();
        if (!rawMode) return base;
        const modeText = modeLabel(view);
        if (!modeText || modeText === base) return base;
        return `${base}${separator}${modeText}`;
    }

    function renderHead(view, counts) {
        const running = view.status === 'running';
        const large = size === 'large';
        if (!large) {
            put(clear(head),
                h('div', { class: 'rp-dock-title rp-dock-oneline' },
                    h('span', { class: 'rp-dock-mark', dataset: { source: view.source } }, icon(sourceIconName(view.source), { size: 14 })),
                    h('span', { class: 'rp-dock-name', text: sourceTitle(view, '·') }),
                    h('span', { class: 'rp-status', dataset: { status: running ? 'running' : view.status }, title: statusLabel(view.status) },
                        h('span', { class: 'rp-status-dot', 'aria-label': statusLabel(view.status) })),
                    h('span', { class: 'rp-dock-mini-stat', title: i18n('Time used'), text: formatDuration(view.duration) }),
                    view.tokens ? h('span', { class: 'rp-dock-mini-stat rp-dock-mini-tokens', title: `${formatTokens(view.tokens)} tokens`, text: formatTokens(view.tokens).replace(/\s+/g, '') }) : null,
                    h('span', { class: 'rp-spacer' }),
                    running ? iconButton('stop', i18n('Stop run'), () => { recorder.stop(view.runKey); }, { className: 'is-sm rp-dock-stop', renderIcon: icon, size: 14 }) : null,
                    iconButton('fit', i18n('Enlarge'), () => setSize('large'), { className: 'is-sm', renderIcon: icon, size: 14 }),
                    iconButton('minus', i18n('Collapse'), () => collapse(), { className: 'is-sm', renderIcon: icon, size: 14 }),
                    iconButton('more', i18n('More'), () => setMenu(!menuOpen), { className: 'is-sm rp-dock-more', pressed: menuOpen, renderIcon: icon, size: 14 })));
            return;
        }
        put(clear(head),
            h('div', { class: 'rp-dock-title' },
                h('span', { class: 'rp-dock-mark', dataset: { source: view.source } }, icon(sourceIconName(view.source), { size: 15 })),
                h('span', { class: 'rp-dock-name', text: sourceTitle(view, ' · ') }),
                h('span', { class: 'rp-status', dataset: { status: running ? 'running' : view.status } },
                    h('span', { class: 'rp-status-dot', 'aria-hidden': 'true' }),
                    h('span', { text: statusLabel(view.status) })),
                h('span', { class: 'rp-spacer' }),
                running ? iconButton('stop', i18n('Stop run'), () => { recorder.stop(view.runKey); }, { className: 'is-sm rp-dock-stop', renderIcon: icon, size: 15 }) : null,
                iconButton('shrink', i18n('Shrink'), () => setSize('small'), { className: 'is-sm', renderIcon: icon, size: 15 }),
                iconButton('minus', i18n('Collapse'), () => collapse(), { className: 'is-sm', renderIcon: icon, size: 15 }),
                iconButton('more', i18n('More'), () => setMenu(!menuOpen), { className: 'is-sm rp-dock-more', pressed: menuOpen, renderIcon: icon, size: 15 })),
            h('div', { class: 'rp-dock-stats' },
                h('span', { class: 'rp-dock-stat' }, icon('clock', { size: 12 }), h('span', { text: formatDuration(view.duration) })),
                counts.agents ? h('span', { class: 'rp-dock-stat' }, icon('user', { size: 12 }), h('span', { text: counts.running > 1 ? i18nFormat('${0} agents · ${1} working at once', counts.agents, counts.running) : i18nFormat('${0} agents', counts.agents) })) : null,
                counts.tools ? h('span', { class: 'rp-dock-stat' }, icon('tool', { size: 12 }), h('span', { text: i18nFormat('${0} calls', counts.tools) })) : null,
                view.tokens ? h('span', { class: 'rp-dock-stat' }, icon('bolt', { size: 12 }), h('span', { text: `${formatTokens(view.tokens)} tokens` })) : null));
    }

    function roundEl(blk, view) {
        const { tag, title } = blockLabel(blk);
        if (blk.id !== shownBlockId) { shownBlockId = blk.id; pinnedBottom = true; }
        return h('section', { class: 'rp-dock-round', dataset: { status: blk.status } },
            h('div', { class: 'rp-dock-round-head' },
                h('span', { class: 'rp-dock-block-dot', 'aria-hidden': 'true' }),
                h('span', { class: 'rp-dock-round-tag', text: tag }),
                title ? h('span', { class: 'rp-dock-block-title', text: title }) : null,
                blk.parallel ? h('span', { class: 'rp-colflag is-parallel' }, icon('layers', { size: 11 }), h('span', { text: i18n('At once') })) : null,
                blk.review ? h('span', { class: 'rp-colflag', text: i18n('Review step') }) : null,
                h('span', { class: 'rp-spacer' }),
                blk.status !== 'pending' ? h('span', { class: 'rp-dock-block-time', text: formatDuration(blk.duration) }) : null),
            h('ul', { class: 'rp-dock-agents' }, blk.segments.map(seg => agentRow(seg, view))));
    }

    function summaryLines(lines, seg) {
        const running = seg.status === 'running';
        if (size === 'small' || running) {
            const line = running ? lines[lines.length - 1] : lines[0];
            return line ? [line] : [];
        }
        return lines.slice(0, 4);
    }

    function agentRow(seg, view) {
        const pending = seg.pending;
        const open = expanded.has(seg.key);
        const preview = segmentPreview(seg, view.mode);
        return h('li', { class: 'rp-dock-agent', dataset: { tone: toneOf(seg.agentId), status: pending ? 'pending' : seg.status } },
            h('button', {
                type: 'button',
                class: 'rp-dock-agent-head',
                'aria-expanded': pending ? null : String(open),
                disabled: pending,
                title: agentRole(seg.agentId) || null,
                onClick: () => {
                    if (open) expanded.delete(seg.key); else expanded.add(seg.key);
                    render();
                },
            },
            agentAvatar(seg.agentId, { size: 'sm' }),
            h('span', { class: 'rp-dock-agent-name', text: agentName(seg.agentId) }),
            seg.todo ? h('span', { class: 'rp-dock-agent-tag', text: seg.todo }) : null,
            h('span', { class: 'rp-spacer' }),
            pending ? h('span', { class: 'rp-dock-agent-time', text: i18n('Queued') })
                : seg.status === 'running' ? h('span', { class: 'rp-dock-agent-live' }, h('span', { class: 'rp-pulse' }), h('span', { text: formatDuration(seg.duration) }))
                    : h('span', { class: 'rp-dock-agent-time', text: formatDuration(seg.duration) }),
            pending ? null : icon(seg.status === 'failed' ? 'alert' : open ? 'chevronUp' : 'chevronDown', { size: 13, className: 'rp-dock-agent-chev' })),
            !open && !pending ? h('ul', { class: 'rp-dock-lines' }, summaryLines(preview.lines, seg).map(line => h('li', { class: `rp-dock-line${line.muted ? ' is-muted' : ''}${line.quote ? ' is-quote' : ''}` },
                icon(line.icon, { size: 12 }), h('span', { text: line.text })))) : null,
            open ? h('div', { class: 'rp-dock-detail' }, renderSections(seg.sections, { app: dockApp(view), mode: view.mode, agentId: seg.agentId, sectionKeyPrefix: seg.key, expandedTextBlocks })) : null);
    }

    function blockEl(blk, view) {
        return h('section', { class: 'rp-dock-block', dataset: { status: blk.status, upcoming: blk.upcoming ? 'true' : null } },
            h('div', { class: 'rp-dock-block-head' },
                h('span', { class: 'rp-dock-block-dot', 'aria-hidden': 'true' }),
                blk.index ? h('span', { class: 'rp-col-tag', text: i18nFormat('Step ${0}', blk.index) }) : null,
                h('span', { class: 'rp-dock-block-title', text: blk.title }),
                blk.parallel ? h('span', { class: 'rp-colflag is-parallel' }, icon('layers', { size: 11 }), h('span', { text: i18n('At once') })) : null,
                blk.review ? h('span', { class: 'rp-colflag', text: i18n('Review step') }) : null,
                h('span', { class: 'rp-spacer' }),
                blk.status !== 'pending' ? h('span', { class: 'rp-dock-block-time', text: formatDuration(blk.duration) }) : null),
            blk.upcoming ? null : h('ul', { class: 'rp-dock-agents' }, blk.segments.map(seg => agentRow(seg, view))));
    }

    function finalEl(view) {
        if (!view.finalText) return null;
        const bodyText = view.mode === 'director';
        const noteText = view.source === 'orchestrator'
            ? (bodyText ? i18n('Reply text sent') : i18n('Injected for the main model'))
            : '';
        return h('section', { class: 'rp-final rp-dock-final' },
            h('div', { class: 'rp-final-head' },
                icon(bodyText ? 'pen' : 'capsule', { size: 14 }),
                h('span', { class: 'rp-final-title', text: i18n('Final result') }),
                h('span', { class: 'rp-final-note', text: noteText }),
                h('span', { class: 'rp-spacer' }),
                iconButton('copy', i18n('Copy'), async () => { if (await copyText(view.finalText)) toast(i18n('Copied')); }, { className: 'is-sm', renderIcon: icon, size: 14 })),
            h('div', { class: 'rp-final-text', text: view.finalText }));
    }

    let toastTimer = 0;
    function toast(text) {
        clearTimeout(toastTimer);
        toastEl.textContent = text;
        toastEl.hidden = false;
        toastTimer = setTimeout(() => { toastEl.hidden = true; }, 1600);
    }

    const dockApp = (view) => {
        const inspectFn = view ? resolveInspect(view.source) : null;
        return {
            notify: (text) => toast(text),
            showText: inspectFn ? () => inspectFn(view.runKey) : null,
        };
    };

    function storageErrorBanner() {
        const err = recorder.getStorageError?.();
        if (!err) return null;
        return h('div', { class: 'rp-run-error', role: 'alert' }, icon('alert', { size: 13 }), h('span', { text: err.message }));
    }

    function render() {
        if (destroyed) return;
        syncPrefs();
        applyTheme();
        const data = currentView();
        const pillWasHidden = pill.hidden;
        const liveRun = data?.view.status === 'running';
        pill.hidden = !(state === 'pill' && data);
        if (state === 'pill' && !data) {
            state = 'closed';
            root.dataset.state = state;
        }
        if (!data) {
            const large = size === 'large';
            const btnSize = large ? 15 : 14;
            put(clear(head), h('div', { class: `rp-dock-title${large ? '' : ' rp-dock-oneline'}` },
                h('span', { class: 'rp-dock-name', text: i18n('Run panel') }),
                h('span', { class: 'rp-spacer' }),
                iconButton(large ? 'shrink' : 'fit', i18n(large ? 'Shrink' : 'Enlarge'), () => setSize(large ? 'small' : 'large'), { className: 'is-sm', renderIcon: icon, size: btnSize }),
                iconButton('more', i18n('More'), () => setMenu(!menuOpen), { className: 'is-sm rp-dock-more', pressed: menuOpen, renderIcon: icon, size: btnSize }),
                iconButton('x', i18n('Close'), () => setState('closed'), { className: 'is-sm', renderIcon: icon, size: btnSize })));
            put(clear(body),
                storageErrorBanner(),
                h('p', { class: 'rp-dock-empty', text: i18n('After you send a message, orchestration and search progress shows here live.') }));
            shownBlockId = '';
            return;
        }
        const { view, flow, others } = data;
        const key = view.runKey;
        if (key !== shownRunKey) {
            shownRunKey = key;
            shownBlockId = '';
            expanded = new Set();
            expandedTextBlocks = new Set();
            pinnedBottom = true;
        }
        if (state === 'pill') {
            const summary = liveSummary(view, flow);
            const source = view.source === 'search' ? i18n('Search') : sourceShortLabel(view.source);
            const customLive = sourceConfigs.get(view.source)?.liveLabel;
            const liveLabel = customLive
                ? `${typeof customLive === 'function' ? String(customLive()) : String(customLive)}${summary ? ` · ${summary}` : ''}`
                : view.source === 'search'
                    ? i18n('Searching')
                    : view.source === 'sd'
                        ? i18n('Generating image')
                        : view.source === 'orchestrator'
                            ? `${i18n('Orchestrating')}${summary ? ` · ${summary}` : ''}`
                            : `${source}${summary ? ` · ${summary}` : ''}`;
            const pillText = liveRun
                ? `${liveLabel} · ${formatDuration(view.duration)}`
                : `${i18nFormat('${0} ${1}', source, statusLabel(view.status))} · ${formatDuration(view.duration)}`;
            pill.dataset.status = liveRun ? 'running' : view.status;
            pillClose.hidden = liveRun;
            put(clear(pillMain), liveRun ? h('span', { class: 'rp-pulse' }) : h('span', { class: 'rp-dock-pill-dot', 'aria-hidden': 'true' }),
                h('span', { class: 'rp-dock-pill-text', text: pillText }));
            const pillSig = `${pillClose.hidden ? '0' : '1'}:${pillText}`;
            if (pillWasHidden || pill.dataset.sig !== pillSig) {
                pill.dataset.sig = pillSig;
                placePill({ measure: true });
            }
        }
        if (state !== 'open') return;

        renderHead(view, runCounts(view));
        const blocks = buildBlocks(view, flow);
        const prevScroll = body.scrollTop;
        const prevTextScrolls = new Map();
        for (const el of body.querySelectorAll('[data-text-key]')) {
            if (el.scrollTop > 0) prevTextScrolls.set(el.dataset.textKey, el.scrollTop);
        }
        const prevFinalScroll = body.querySelector('.rp-final-text')?.scrollTop || 0;
        const restoreBodyScrolls = () => {
            if (prevTextScrolls.size > 0) {
                for (const el of body.querySelectorAll('[data-text-key]')) {
                    const saved = prevTextScrolls.get(el.dataset.textKey);
                    if (saved != null) el.scrollTop = saved;
                }
            }
            if (prevFinalScroll > 0) {
                const finalTextEl = body.querySelector('.rp-final-text');
                if (finalTextEl) finalTextEl.scrollTop = prevFinalScroll;
            }
            body.scrollTop = pinnedBottom ? body.scrollHeight : prevScroll;
        };
        const diagnoseFn = resolveDiagnose(view.source);
        const diag = diagnoseFn && view.status !== 'running'
            ? h('div', { class: 'rp-dock-diag' },
                button(
                    view.status === 'committed' ? i18n('Not happy with the result? AI diagnosis') : i18n('AI diagnosis of what went wrong'),
                    () => diagnoseFn(key),
                    { icon: icon('target', { size: 13 }), small: true },
                ))
            : null;
        if (size === 'small') {
            const cur = currentBlock(blocks);
            put(clear(body),
                storageErrorBanner(),
                others.length ? h('div', { class: 'rp-dock-also' }, icon('play', { size: 12 }), h('span', { text: i18nFormat('${0} also running', others.map(r => sourceShortLabel(r.source)).join(listSeparator())) })) : null,
                view.error && view.status !== 'committed' ? h('div', { class: 'rp-run-error' }, icon('alert', { size: 13 }), h('span', { text: humanError(view.error) })) : null,
                cur ? roundEl(cur, view) : h('p', { class: 'rp-dock-empty', text: i18n('Getting ready…') }),
                view.status !== 'running' ? finalEl(view) : null,
                diag);
            restoreBodyScrolls();
            return;
        }
        put(clear(body),
            storageErrorBanner(),
            others.length ? h('div', { class: 'rp-dock-also' }, icon('play', { size: 12 }), h('span', { text: i18nFormat('${0} also running', others.map(r => sourceShortLabel(r.source)).join(listSeparator())) })) : null,
            view.error && view.status !== 'committed' ? h('div', { class: 'rp-run-error' }, icon('alert', { size: 13 }), h('span', { text: humanError(view.error) })) : null,
            blocks.length ? h('div', { class: 'rp-dock-blocks' }, blocks.map(blk => blockEl(blk, view))) : h('p', { class: 'rp-dock-empty', text: i18n('Getting ready…') }),
            finalEl(view),
            diag);
        restoreBodyScrolls();
    }

    function humanError(text) {
        const value = String(text);
        if (/chat changed/i.test(value)) return i18n('The chat changed, so the run stopped');
        if (/abort|user_stopped|stopped/i.test(value)) return i18n('Stopped manually');
        return value;
    }

    const renderSoon = debounce(render, 60);
    const unsubscribe = recorder.subscribe((kind, payload) => {
        if (kind === 'error') {
            if (payload?.message) toast(payload.message);
            render();
            return;
        }
        if (kind === 'start') {
            const run = recorder.current();
            if (run?.quiet) return;
            clearTimeout(shrinkTimer);
            syncPrefs();
            const sourceAutoOpen = sourceConfigs.get(payload)?.autoOpen;
            const shouldAutoOpen = sourceAutoOpen === undefined ? prefs.autoOpen : (prefs.autoOpen && sourceAutoOpen);
            if (shouldAutoOpen && state !== 'open') {
                size = normalizeDefaultDockSize(prefs.defaultSize);
                setState('open');
            } else if (!shouldAutoOpen && state === 'closed' && sourceAutoOpen !== false) {
                setState('pill');
            } else {
                render();
            }
            return;
        }
        if (kind === 'clear') { render(); return; }
        if (kind === 'finish' && state === 'open' && size === 'small' && !recorder.isRunning()) scheduleShrink();
        renderSoon();
    });
    const ticker = setInterval(() => { if (state !== 'closed' && recorder.isRunning()) render(); }, 1000);
    const onCompact = () => {
        if (destroyed) return;
        syncViewportLayout();
        if (state !== 'closed') {
            setState(state);
        }
    };
    if (compactMql?.addEventListener) {
        compactMql.addEventListener('change', onCompact);
    } else {
        compactMql?.addListener?.(onCompact);
    }

    container.appendChild(scrim);
    container.appendChild(root);
    container.appendChild(pill);
    root.classList.toggle('is-compact', isCompact());
    root.dataset.size = size;
    applyTheme();
    if (currentView()?.view.status === 'running') {
        size = normalizeDefaultDockSize(prefs.defaultSize);
        setState(prefs.autoOpen ? 'open' : 'pill');
    }

    const api = {
        open: () => {
            syncPrefs();
            if (state !== 'open') {
                size = normalizeDefaultDockSize(prefs.defaultSize);
            }
            setState('open');
        },
        close: () => setState('closed'),
        toggle: () => {
            syncPrefs();
            if (state === 'open') {
                setState('closed');
                return;
            }
            size = normalizeDefaultDockSize(prefs.defaultSize);
            setState('open');
        },
        isOpen: () => state === 'open',
        getSize: () => size,
        setSize: (next) => setSize(next),
        isConnected: () => root.isConnected,
        refresh: render,
        serializeCurrentTrace,
        _applyExternalPrefs(patch = {}) {
            prefsHandle = currentAccountHandle();
            reloadPrefsFromStorage({ updateSizeIfClosed: false });
            if (patch.defaultSize === 'small' || patch.defaultSize === 'large') {
                size = normalizeDefaultDockSize(patch.defaultSize);
                root.dataset.size = size;
            }
            setState(state);
        },
        destroy() {
            if (destroyed) return;
            destroyed = true;
            cancelHeadDrag?.();
            cancelPillDrag?.();
            cancelSizeDrag();
            clearTimeout(pillDragResetTimer);
            liveDocks.delete(api);
            unsubscribe();
            clearInterval(ticker);
            clearTimeout(shrinkTimer);
            clearTimeout(toastTimer);
            clearTimeout(orientTimer);
            cancelResizeFrame();
            renderSoon.cancel?.();
            document.removeEventListener('pointerdown', onOutside, true);
            document.removeEventListener('keydown', onDocumentKeydown, true);
            if (compactMql?.removeEventListener) {
                compactMql.removeEventListener('change', onCompact);
            } else {
                compactMql?.removeListener?.(onCompact);
            }
            scrimFit.destroy();
            dockCssLink?.removeEventListener?.('load', onStyleLoad);
            globalThis.removeEventListener('resize', onResize);
            globalThis.removeEventListener('orientationchange', onOrientation);
            vv?.removeEventListener('resize', onResize);
            vv?.removeEventListener('scroll', onResize);
            root.remove();
            pill.remove();
            scrim.remove();
        },
    };
    liveDocks.add(api);
    return api;
}

// ----- Platform singleton runtime --------------------------------------------

const RUN_PANEL_MENU_ID = 'luker_run_panel_menu_item';
const sourceConfigs = new Map();
let singletonRecorder = null;
let singletonDock = null;
let domReadyBound = false;
let menuWatchersBound = false;
let subscribedWorkbenchApi = null;
let unsubWorkbenchMenu = null;

function ensureWorkbenchMenuSubscription(ctx = globalThis.Luker?.getContext?.()) {
    const wb = getWorkbenchApi(ctx);
    const subscribableWb = wb && typeof wb.subscribe === 'function' ? wb : null;
    if (subscribedWorkbenchApi === subscribableWb) return;
    if (typeof unsubWorkbenchMenu === 'function') {
        try {
            unsubWorkbenchMenu();
        } catch {
            /* ignore stale unsubscribe failure */
        }
    }
    unsubWorkbenchMenu = null;
    subscribedWorkbenchApi = subscribableWb;
    if (subscribableWb) {
        const off = subscribableWb.subscribe(() => syncRunPanelMenuItem());
        unsubWorkbenchMenu = typeof off === 'function' ? off : null;
    }
}

/**
 * 判断是否存在已启用的运行面板生产者（通过扩展公开 `hooks.runPanelProducer`
 * 或 `attachDock(..., { isEnabled })` 注册），或当前已有活动/可查看任务。
 * 平台层不硬编码任何扩展的私有 `extensionSettings` 键名。
 * @param {object | null} recorder
 * @returns {boolean}
 */
function hasEnabledRunPanelProducer(recorder) {
    const ctx = globalThis.Luker?.getContext?.();
    const wbDefs = getWorkbenchApi(ctx)?.getSettingsDefs?.({ withHook: 'runPanelProducer' });
    const mountedDefs = getMountedSettingsDefs({ withHook: 'runPanelProducer' });
    const candidateDefs = new Set([
        ...(Array.isArray(wbDefs) ? wbDefs : []),
        ...(Array.isArray(mountedDefs) ? mountedDefs : []),
    ]);
    for (const def of candidateDefs) {
        try {
            if (def?.hooks?.runPanelProducer?.(def.store)) return true;
        } catch {
            /* 忽略单个扩展生产者钩子异常 */
        }
    }
    for (const cfg of sourceConfigs.values()) {
        if (typeof cfg?.isEnabled === 'function') {
            try {
                if (cfg.isEnabled()) return true;
            } catch {
                /* 忽略单个生产者判定异常 */
            }
        }
    }
    if (recorder) {
        if (recorder.isRunning?.()) return true;
        const currents = recorder.currents?.();
        if (Array.isArray(currents) && currents.some(run => run && !run.quiet)) {
            return true;
        }
    }
    return false;
}

/**
 * 在魔杖菜单 #extensionsMenu 中中立按需注册/同步「运行面板」入口。
 * 仅在存在已启用的生产者或已有活动任务时显示，避免平时常驻噪音。
 */
export function syncRunPanelMenuItem() {
    ensureWorkbenchMenuSubscription();
    if (typeof document === 'undefined') return false;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;

    const visible = hasEnabledRunPanelProducer(singletonRecorder);
    let item = document.getElementById(RUN_PANEL_MENU_ID);

    if (!item) {
        if (!visible) return false;
        item = document.createElement('div');
        item.id = RUN_PANEL_MENU_ID;
        item.className = 'list-group-item flex-container flexGap5';
        item.tabIndex = 0;
        item.setAttribute('role', 'button');
        const iconEl = document.createElement('div');
        iconEl.className = 'fa-solid fa-list-check extensionsMenuExtensionButton';
        const textEl = document.createElement('span');
        textEl.textContent = i18n('Run panel');
        item.append(iconEl, textEl);
        const activate = () => { void toggleRunDock(); };
        item.addEventListener('click', activate);
        item.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                activate();
            }
        });
        menu.appendChild(item);
    } else {
        const textEl = item.querySelector('span');
        if (textEl) textEl.textContent = i18n('Run panel');
    }

    item.hidden = !visible;
    item.style.display = visible ? '' : 'none';
    return visible;
}

function bindRunPanelMenuWatchers() {
    if (menuWatchersBound) return;
    menuWatchersBound = true;

    const recorder = getRunRecorder();
    recorder?.subscribe?.(() => {
        syncRunPanelMenuItem();
    });

    const ctx = globalThis.Luker?.getContext?.();
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.eventTypes;
    if (eventSource && typeof eventSource.on === 'function' && eventTypes) {
        for (const evt of [eventTypes.SETTINGS_UPDATED, eventTypes.APP_READY, eventTypes.EXTENSION_SETTINGS_LOADED]) {
            if (evt) eventSource.on(evt, () => syncRunPanelMenuItem());
        }
    }
    ensureWorkbenchMenuSubscription(ctx);
    subscribeMountedSettingsDefs(() => syncRunPanelMenuItem());

    if (typeof document !== 'undefined') {
        // 每次点击魔杖按钮打开菜单前即时重算一次显示态，防止漏掉未派发事件的开关改动
        document.addEventListener('click', (event) => {
            if (event.target?.closest?.('#extensionsMenuButton')) {
                syncRunPanelMenuItem();
            }
        }, true);
    }
}

export function getRunRecorder() {
    if (!singletonRecorder) {
        singletonRecorder = createRecorder({
            storage: accountLocalStorage(),
            getRunContext: (source) => {
                const cfg = sourceConfigs.get(source);
                if (typeof cfg?.getRunContext === 'function') return cfg.getRunContext();
                const ctx = globalThis.Luker?.getContext?.();
                return ctx ? { chatId: ctx.chatId, chatLabel: ctx.name2 } : {};
            },
        });
    }
    return singletonRecorder;
}

function ensureDock() {
    if (typeof document === 'undefined' || !document.body) return null;
    ensureDockStyles(document);
    if (singletonDock && singletonDock.isConnected()) return singletonDock;
    if (singletonDock) {
        singletonDock.destroy();
        singletonDock = null;
    }
    singletonDock = createDock({
        recorder: getRunRecorder(),
        getFlow: (source) => sourceConfigs.get(source)?.getFlow?.() ?? null,
        getInspectHandler: (source) => sourceConfigs.get(source)?.onInspect ?? null,
        getDiagnoseHandler: (source) => {
            const cfg = sourceConfigs.get(source);
            if (!cfg?.onDiagnose) return null;
            if (cfg.canDiagnose) return cfg.canDiagnose() ? cfg.onDiagnose : null;
            return getWorkbenchApi(globalThis.Luker?.getContext?.())?.open ? cfg.onDiagnose : null;
        },
        container: document.body,
    });
    return singletonDock;
}

export function attachDock(store, opts = {}) {
    if (!store?.subscribe) {
        throw new Error('attachDock requires a RunStore');
    }
    const source = String(opts.source || 'run');
    sourceConfigs.set(source, {
        label: opts.label ?? null,
        liveLabel: opts.liveLabel ?? null,
        iconName: typeof opts.iconName === 'string' && opts.iconName.trim() ? opts.iconName.trim() : null,
        autoOpen: typeof opts.autoOpen === 'boolean' ? opts.autoOpen : undefined,
        isEnabled: typeof opts.isEnabled === 'function' ? opts.isEnabled : null,
        getRunContext: typeof opts.getRunContext === 'function' ? opts.getRunContext : null,
        getFlow: typeof opts.getFlow === 'function' ? opts.getFlow : null,
        onInspect: typeof opts.onInspect === 'function' ? opts.onInspect : null,
        canDiagnose: typeof opts.canDiagnose === 'function' ? opts.canDiagnose : null,
        onDiagnose: typeof opts.onDiagnose === 'function' ? opts.onDiagnose : null,
    });
    const recorder = getRunRecorder();
    recorder.attach(store, source);
    bindRunPanelMenuWatchers();
    if (typeof document !== 'undefined') {
        ensureDockStyles(document);
        if (document.body) {
            ensureDock();
            syncRunPanelMenuItem();
        } else if (!domReadyBound) {
            domReadyBound = true;
            document.addEventListener('DOMContentLoaded', () => {
                domReadyBound = false;
                ensureDock();
                syncRunPanelMenuItem();
            }, { once: true });
        }
    }
}

export async function openRunDock() {
    const dock = ensureDock();
    dock?.open();
}

export async function toggleRunDock() {
    const dock = ensureDock();
    dock?.toggle();
}
