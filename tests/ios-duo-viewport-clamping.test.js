/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { clampPill } from '../public/scripts/extensions/workbench/model/geometry.js';
import { createWindow } from '../public/scripts/extensions/workbench/ui/window.js';
import { createDock } from '../public/scripts/run-panel/dock.js';
import { createRecorder, createMemoryStorage } from '../public/scripts/run-panel/recorder.js';
import { createRunStore } from '../public/scripts/run-panel/store.js';

function firePointer(el, type, props = {}) {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(ev, {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
        clientX: 0,
        clientY: 0,
        ...props,
    });
    el.dispatchEvent(ev);
    return ev;
}

function createControllableMatchMedia(initialMatches = false) {
    const listeners = new Set();
    const legacyListeners = new Set();
    let currentMatches = initialMatches;
    const mql = {
        media: '(max-width: 640px)',
        get matches() {
            return currentMatches;
        },
        addEventListener: jest.fn((event, fn) => {
            if (event === 'change') listeners.add(fn);
        }),
        removeEventListener: jest.fn((event, fn) => {
            if (event === 'change') listeners.delete(fn);
        }),
        addListener: jest.fn((fn) => legacyListeners.add(fn)),
        removeListener: jest.fn((fn) => legacyListeners.delete(fn)),
        setMatches(next) {
            currentMatches = Boolean(next);
            const ev = { matches: currentMatches, media: mql.media };
            for (const fn of [...listeners]) fn(ev);
            for (const fn of [...legacyListeners]) fn(ev);
        },
        listenerCount() {
            return listeners.size + legacyListeners.size;
        },
    };
    return {
        mql,
        matchMedia: jest.fn((q) => (q === '(max-width: 640px)'
            ? mql
            : { matches: false, media: q, addEventListener: jest.fn(), removeEventListener: jest.fn() })),
    };
}

function createControllableVisualViewport(width = 1280, height = 800) {
    const listeners = new Map();
    const vv = {
        width,
        height,
        offsetLeft: 0,
        offsetTop: 0,
        addEventListener: jest.fn((ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, new Set());
            listeners.get(ev).add(fn);
        }),
        removeEventListener: jest.fn((ev, fn) => {
            listeners.get(ev)?.delete(fn);
        }),
        emit(ev) {
            for (const fn of [...(listeners.get(ev) || [])]) fn();
        },
        listenerCount(ev) {
            return listeners.get(ev)?.size || 0;
        },
    };
    return vv;
}

function setViewportSize(vw, vh, vv = null, mql = null) {
    Object.defineProperty(window, 'innerWidth', { value: vw, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: vh, configurable: true });
    if (vv) {
        vv.width = vw;
        vv.height = vh;
    }
    if (mql) {
        mql.setMatches(vw <= 640);
    }
    window.dispatchEvent(new Event('resize'));
    vv?.emit('resize');
}

function setAccountContext({ handle = 'alice', translate = (s) => s } = {}) {
    globalThis.Luker = {
        getContext: () => ({
            accountsEnabled: true,
            currentUser: handle ? { handle } : null,
            settingsReady: true,
            translate,
            getCurrentLocale: () => 'en',
        }),
    };
}

function parseTranslate3d(transform) {
    const m = String(transform || '').match(/translate3d\(\s*([-\d.]+)px\s*,\s*([-\d.]+)px/);
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

function flushRaf() {
    return new Promise((r) => setTimeout(r, 20));
}

describe('iOS Duo multi-size viewport & 640px floating-panel clamping', () => {
    let origMatchMedia;
    let origVisualViewport;
    let origInnerWidth;
    let origInnerHeight;
    let origLuker;

    beforeAll(() => {
        if (!globalThis.requestAnimationFrame) {
            globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
        }
        if (!globalThis.cancelAnimationFrame) {
            globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
        }
    });

    beforeEach(() => {
        origMatchMedia = globalThis.matchMedia;
        origVisualViewport = globalThis.visualViewport;
        origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
        origLuker = globalThis.Luker;
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        localStorage.clear();
        setAccountContext();
    });

    afterEach(() => {
        globalThis.matchMedia = origMatchMedia;
        Object.defineProperty(globalThis, 'visualViewport', { value: origVisualViewport, configurable: true });
        if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth);
        if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
        globalThis.Luker = origLuker;
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    describe('geometry.clampPill', () => {
        test('falls back to safe pill dimensions when size.width <= 0 or size.height <= 0', () => {
            expect(clampPill({ right: 5000, bottom: 5000 }, 390, 844, { width: 0, height: 0 })).toEqual({
                right: 186,
                bottom: 798,
            });
            expect(clampPill({ right: 5000, bottom: 5000 }, 390, 844, { width: -80, height: -40 })).toEqual({
                right: 186,
                bottom: 798,
            });
        });

        test('keeps bottom >= 4 and finite when pillH exceeds vh', () => {
            expect(clampPill({ right: 16, bottom: 300 }, 390, 260, { width: 180, height: 420 })).toEqual({
                right: 16,
                bottom: 4,
            });
        });

        test('returns finite coordinates within legal bounds for NaN and Infinity inputs', () => {
            const badCases = [
                clampPill({ right: NaN, bottom: Infinity }, 390, 844, { width: NaN, height: Infinity }),
                clampPill({ right: -Infinity, bottom: undefined }, Infinity, NaN, { width: Infinity, height: -5 }),
                clampPill(null, 0, -100, null),
            ];
            for (const res of badCases) {
                expect(Number.isFinite(res.right)).toBe(true);
                expect(Number.isFinite(res.bottom)).toBe(true);
                expect(res.right).toBeGreaterThanOrEqual(4);
                expect(res.bottom).toBeGreaterThanOrEqual(4);
            }
        });
    });

    describe('extensions/workbench/ui/window.js', () => {
        test('clamps floating window and pill across 640px fold/unfold transitions', async () => {
            const { mql, matchMedia } = createControllableMatchMedia(false);
            const vv = createControllableVisualViewport(1280, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            localStorage.setItem('workbench.prefs.v1', JSON.stringify({
                box: { left: 900, top: 300, width: 700, height: 500 },
                mobileBox: { left: 260, top: 500, width: 360, height: 450 },
                pill: { right: 980, bottom: 680 },
            }));

            const win = createWindow({
                title: 'Workbench',
                theme: () => 'dark',
                onThemeToggle: () => {},
            });
            document.body.appendChild(win.layer);
            await Promise.resolve();
            await flushRaf();

            try {
                expect(win.isCompact()).toBe(false);
                // Fold across 640px (1280x800 -> 390x844)
                setViewportSize(390, 844, vv, mql);
                await Promise.resolve();
                await flushRaf();

                expect(win.isCompact()).toBe(true);
                expect(win.layer.classList.contains('is-compact')).toBe(true);
                const wLeft = parseInt(win.win.style.left, 10);
                const wTop = parseInt(win.win.style.top, 10);
                const wWidth = parseInt(win.win.style.width, 10);
                const wHeight = parseInt(win.win.style.height, 10);
                expect(wLeft).toBeGreaterThanOrEqual(0);
                expect(wTop).toBeGreaterThanOrEqual(0);
                expect(wLeft + wWidth).toBeLessThanOrEqual(390);
                expect(wTop + wHeight).toBeLessThanOrEqual(844);

                // Collapse to pill at 390x844 and check clamped pill bounds
                win.collapse();
                const pillCompact = parseTranslate3d(win.pill.style.transform);
                expect(pillCompact).not.toBeNull();
                expect(pillCompact.x).toBeGreaterThanOrEqual(8);
                expect(pillCompact.x).toBeLessThanOrEqual(390 - 120 - 8);
                expect(pillCompact.y).toBeGreaterThanOrEqual(8);
                expect(pillCompact.y).toBeLessThanOrEqual(844 - 42 - 8);

                // Unfold across 640px (390x844 -> 960x720)
                setViewportSize(960, 720, vv, mql);
                await Promise.resolve();
                await flushRaf();
                expect(win.isCompact()).toBe(false);
                const pillWide = parseTranslate3d(win.pill.style.transform);
                expect(pillWide).not.toBeNull();
                expect(pillWide.x).toBeGreaterThanOrEqual(8);
                expect(pillWide.x).toBeLessThanOrEqual(960 - 120 - 8);
                expect(pillWide.y).toBeGreaterThanOrEqual(8);
                expect(pillWide.y).toBeLessThanOrEqual(720 - 42 - 8);

                win.expand();
                expect(parseInt(win.win.style.left, 10)).toBeLessThanOrEqual(960 - 120);
                expect(parseInt(win.win.style.top, 10)).toBeLessThanOrEqual(720 - 46);
            } finally {
                win.destroy();
            }
        });

        test('falls back to innerWidth/innerHeight when visualViewport width or height is 0', async () => {
            const { matchMedia } = createControllableMatchMedia(true);
            const vv = createControllableVisualViewport(0, 0);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

            const win = createWindow({
                title: 'Workbench',
                theme: () => 'dark',
                onThemeToggle: () => {},
            });
            document.body.appendChild(win.layer);
            win.refresh();
            await Promise.resolve();
            await flushRaf();

            try {
                expect(win.isCompact()).toBe(true);
                expect(win.layer.style.width).toBe('390px');
                expect(win.layer.style.height).toBe('844px');
                expect(parseInt(win.win.style.width, 10)).toBe(390);
                expect(parseInt(win.win.style.height, 10)).toBeGreaterThan(200);
                expect(parseInt(win.win.style.height, 10)).toBeLessThanOrEqual(844);

                // Transition to desktop width while visualViewport still transiently reports 0
                Object.defineProperty(window, 'innerWidth', { value: 900, configurable: true });
                Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });
                window.dispatchEvent(new Event('resize'));
                win.refresh();
                await Promise.resolve();
                await flushRaf();

                expect(win.isCompact()).toBe(false);
                expect(win.layer.style.width).toBe('900px');
                expect(win.layer.style.height).toBe('700px');
                expect(parseInt(win.win.style.width, 10)).toBeGreaterThanOrEqual(560);
                expect(parseInt(win.win.style.width, 10)).toBeLessThanOrEqual(900);
            } finally {
                win.destroy();
            }
        });

        test('aborts pill drag across 640px and clears click suppression so subsequent click/keyboard activation expands', async () => {
            const { mql, matchMedia } = createControllableMatchMedia(false);
            const vv = createControllableVisualViewport(900, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 900, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            const win = createWindow({
                title: 'Workbench',
                theme: () => 'dark',
                onThemeToggle: () => {},
                startCollapsed: true,
            });
            document.body.appendChild(win.layer);
            await Promise.resolve();
            await flushRaf();

            try {
                expect(win.isCollapsed()).toBe(true);
                firePointer(win.pill, 'pointerdown', { pointerId: 1, clientX: 800, clientY: 700 });
                firePointer(win.pill, 'pointermove', { pointerId: 1, clientX: 600, clientY: 600 });
                expect(win.pill.classList.contains('is-dragging')).toBe(true);

                // Cross 640px mid-drag -> gesture aborts, class clears, click suppression resets
                setViewportSize(390, 844, vv, mql);
                expect(win.pill.classList.contains('is-dragging')).toBe(false);

                const transformAfterAbort = win.pill.style.transform;
                firePointer(win.pill, 'pointermove', { pointerId: 1, clientX: 100, clientY: 200 });
                expect(win.pill.style.transform).toBe(transformAfterAbort);

                // Next click / keyboard activation expands immediately
                win.pill.click();
                expect(win.isCollapsed()).toBe(false);
            } finally {
                win.destroy();
            }
        });

        test('filters pointerId across pill drag, titlebar drag, bottom-edge resize, and corner resize', async () => {
            const { matchMedia } = createControllableMatchMedia(false);
            const vv = createControllableVisualViewport(1200, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            const win = createWindow({
                title: 'Workbench',
                theme: () => 'dark',
                onThemeToggle: () => {},
            });
            document.body.appendChild(win.layer);
            await Promise.resolve();
            await flushRaf();

            try {
                const bar = win.win.querySelector('.wb-titlebar');
                const bottomGrip = win.win.querySelector('.wb-resize-y');
                const cornerGrip = win.win.querySelector('.wb-resize');

                // 1) Titlebar drag ignores secondary pointerId
                const initLeft = parseInt(win.win.style.left, 10);
                firePointer(bar, 'pointerdown', { pointerId: 10, clientX: 300, clientY: 100 });
                firePointer(globalThis, 'pointermove', { pointerId: 20, clientX: 450, clientY: 200 });
                firePointer(globalThis, 'pointerup', { pointerId: 20, clientX: 450, clientY: 200 });
                expect(parseInt(win.win.style.left, 10)).toBe(initLeft);
                firePointer(globalThis, 'pointermove', { pointerId: 10, clientX: 340, clientY: 100 });
                firePointer(globalThis, 'pointerup', { pointerId: 10, clientX: 340, clientY: 100 });
                expect(parseInt(win.win.style.left, 10)).toBe(initLeft + 40);

                // 2) Bottom-edge resize ignores secondary pointerId
                const hBeforeBottom = parseInt(win.win.style.height, 10);
                firePointer(bottomGrip, 'pointerdown', { pointerId: 11, clientX: 300, clientY: 500 });
                firePointer(bottomGrip, 'pointermove', { pointerId: 21, clientX: 300, clientY: 650 });
                firePointer(bottomGrip, 'pointerup', { pointerId: 21, clientX: 300, clientY: 650 });
                expect(parseInt(win.win.style.height, 10)).toBe(hBeforeBottom);
                firePointer(bottomGrip, 'pointermove', { pointerId: 11, clientX: 300, clientY: 540 });
                firePointer(bottomGrip, 'pointerup', { pointerId: 11, clientX: 300, clientY: 540 });
                expect(parseInt(win.win.style.height, 10)).toBe(hBeforeBottom + 40);

                // 3) Corner resize ignores secondary pointerId
                const wBeforeCorner = parseInt(win.win.style.width, 10);
                firePointer(cornerGrip, 'pointerdown', { pointerId: 12, clientX: 700, clientY: 600 });
                firePointer(cornerGrip, 'pointermove', { pointerId: 22, clientX: 880, clientY: 600 });
                firePointer(cornerGrip, 'pointerup', { pointerId: 22, clientX: 880, clientY: 600 });
                expect(parseInt(win.win.style.width, 10)).toBe(wBeforeCorner);
                firePointer(cornerGrip, 'pointermove', { pointerId: 12, clientX: 740, clientY: 600 });
                firePointer(cornerGrip, 'pointerup', { pointerId: 12, clientX: 740, clientY: 600 });
                expect(parseInt(win.win.style.width, 10)).toBe(wBeforeCorner + 40);

                // 4) Pill drag ignores secondary pointerId
                win.collapse();
                const pillTransformBefore = win.pill.style.transform;
                firePointer(win.pill, 'pointerdown', { pointerId: 13, clientX: 900, clientY: 700 });
                firePointer(win.pill, 'pointermove', { pointerId: 23, clientX: 700, clientY: 700 });
                firePointer(win.pill, 'pointerup', { pointerId: 23, clientX: 700, clientY: 700 });
                expect(win.pill.style.transform).toBe(pillTransformBefore);
                firePointer(win.pill, 'pointermove', { pointerId: 13, clientX: 200, clientY: 400 });
                firePointer(win.pill, 'pointerup', { pointerId: 13, clientX: 200, clientY: 400 });
                expect(win.pill.dataset.side).toBe('left');
            } finally {
                win.destroy();
            }
        });

        test('destroy() prevents pending microtasks, rAF callbacks, and late resize/matchMedia events from mutating DOM', async () => {
            const { mql, matchMedia } = createControllableMatchMedia(false);
            const vv = createControllableVisualViewport(1200, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            const win = createWindow({
                title: 'Workbench',
                theme: () => 'dark',
                onThemeToggle: () => {},
                startCollapsed: true,
            });
            document.body.appendChild(win.layer);

            win.setPill('2');
            win.win.style.left = '999px';
            win.pill.style.transform = 'translate3d(999px, 999px, 0)';
            const winStyleBefore = win.win.style.cssText;
            const pillStyleBefore = win.pill.style.cssText;
            const layerClassBefore = win.layer.className;

            win.destroy();

            await Promise.resolve();
            await flushRaf();

            setViewportSize(390, 844, vv, mql);
            await Promise.resolve();

            expect(win.layer.isConnected).toBe(false);
            expect(win.win.style.cssText).toBe(winStyleBefore);
            expect(win.pill.style.cssText).toBe(pillStyleBefore);
            expect(win.layer.className).toBe(layerClassBefore);
            expect(mql.listenerCount()).toBe(0);
        });
    });

    describe('run-panel/dock.js', () => {
        test('clamps floating dock and pill across 640px fold/unfold transitions', () => {
            const { mql, matchMedia } = createControllableMatchMedia(false);
            const vv = createControllableVisualViewport(1280, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            localStorage.setItem('orchestraLens.dock.v1::alice', JSON.stringify({
                autoOpen: true,
                pos: { right: 900, bottom: 500 },
                size: { width: 320, height: 500 },
                mobilePos: { right: 320, bottom: 720 },
                pillPos: { right: 980, bottom: 680 },
                mobilePillPos: { right: 340, bottom: 790 },
            }));

            const store = createRecorder({ storage: createMemoryStorage() });
            const dock = createDock({ recorder: store, container: document.body });
            const dockEl = document.querySelector('.rp-dock');
            const pillEl = document.querySelector('.rp-dock-pill');

            try {
                dock.open();
                expect(dockEl.classList.contains('is-compact')).toBe(false);

                // Fold across 640px (1280x800 -> 390x844)
                setViewportSize(390, 844, vv, mql);
                expect(dockEl.classList.contains('is-compact')).toBe(true);
                expect(pillEl.classList.contains('is-compact')).toBe(true);
                const mobileRight = parseInt(dockEl.style.right, 10);
                const mobileBottom = parseInt(dockEl.style.bottom, 10);
                const mobileWidth = parseInt(dockEl.style.width, 10);
                expect(mobileRight).toBeGreaterThanOrEqual(8);
                expect(mobileRight + mobileWidth).toBeLessThanOrEqual(390 - 8);
                expect(mobileBottom).toBeLessThanOrEqual(844 - 152);
            } finally {
                dock.destroy();
                store.detach();
            }
        });

        test('clamps visible run-dock pill across 640px transition', () => {
            const { mql, matchMedia } = createControllableMatchMedia(false);
            const vv = createControllableVisualViewport(1280, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            localStorage.setItem('orchestraLens.dock.v1::alice', JSON.stringify({
                autoOpen: false,
                pillPos: { right: 980, bottom: 680 },
                mobilePillPos: { right: 340, bottom: 790 },
            }));

            const runStore = createRunStore();
            const recorder = createRecorder({ storage: createMemoryStorage() });
            recorder.attach(runStore, 'orchestrator');
            runStore.startRun({ mode: 'loop' });

            const dock = createDock({ recorder, container: document.body });
            const pillEl = document.querySelector('.rp-dock-pill');

            try {
                expect(pillEl.hidden).toBe(false);
                expect(parseInt(pillEl.style.right, 10)).toBe(980);

                setViewportSize(390, 844, vv, mql);
                expect(pillEl.classList.contains('is-compact')).toBe(true);
                expect(parseInt(pillEl.style.right, 10)).toBeLessThanOrEqual(390 - 180 - 6);
                expect(parseInt(pillEl.style.top, 10)).toBeGreaterThanOrEqual(38);
                expect(parseInt(pillEl.style.top, 10)).toBeLessThanOrEqual(844 - 6);
            } finally {
                dock.destroy();
                recorder.detach();
            }
        });

        test('onCompact skips redundant DOM re-render and placeFloat when state === closed', () => {
            const { mql, matchMedia } = createControllableMatchMedia(false);
            const vv = createControllableVisualViewport(1280, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            const recorder = createRecorder({ storage: createMemoryStorage() });
            const dock = createDock({ recorder, container: document.body });
            const dockEl = document.querySelector('.rp-dock');
            const headEl = dockEl.querySelector('.rp-dock-head');
            const bodyEl = dockEl.querySelector('.rp-dock-body');

            try {
                dock.open();
                dock.close();
                expect(dock.isOpen()).toBe(false);
                expect(dockEl.dataset.state).toBe('closed');

                const headChildBefore = headEl.firstElementChild;
                const bodyChildBefore = bodyEl.firstElementChild;
                const styleBefore = dockEl.style.cssText;

                Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
                Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
                mql.setMatches(true);

                expect(dockEl.classList.contains('is-compact')).toBe(true);
                expect(headEl.firstElementChild).toBe(headChildBefore);
                expect(bodyEl.firstElementChild).toBe(bodyChildBefore);
                expect(dockEl.style.cssText).toBe(styleBefore);
            } finally {
                dock.destroy();
                recorder.detach();
            }
        });

        test('cancelSizeDrag persists in-progress resize cleanly when aborted across 640px', () => {
            const { mql, matchMedia } = createControllableMatchMedia(false);
            const vv = createControllableVisualViewport(1280, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            localStorage.setItem('orchestraLens.dock.v1::alice', JSON.stringify({
                autoOpen: true,
                pos: { right: 120, bottom: 120 },
                size: { width: 300, height: 560 },
            }));

            const recorder = createRecorder({ storage: createMemoryStorage() });
            const dock = createDock({ recorder, container: document.body });
            const dockEl = document.querySelector('.rp-dock');
            const resizer = dockEl.querySelector('.rp-dock-resize');
            dockEl.getBoundingClientRect = () => ({ left: 860, top: 120, right: 1160, bottom: 680, width: 300, height: 560 });

            try {
                dock.open();
                firePointer(resizer, 'pointerdown', { pointerId: 7, clientX: 860, clientY: 120 });
                firePointer(resizer, 'pointermove', { pointerId: 7, clientX: 940, clientY: 160 });
                expect(dockEl.classList.contains('is-resizing')).toBe(true);

                // Crossing 640px aborts resize and persists desktop size/pos synchronously
                setViewportSize(390, 844, vv, mql);
                expect(dockEl.classList.contains('is-resizing')).toBe(false);

                const saved = JSON.parse(localStorage.getItem('orchestraLens.dock.v1::alice'));
                expect(saved.size).toEqual({ width: 380, height: 600 });
                expect(saved.pos).toEqual({ right: 40, bottom: 80 });

                // Subsequent move from aborted pointer must not mutate persisted desktop size
                firePointer(resizer, 'pointermove', { pointerId: 7, clientX: 1020, clientY: 220 });
                const savedAfter = JSON.parse(localStorage.getItem('orchestraLens.dock.v1::alice'));
                expect(savedAfter.size).toEqual({ width: 380, height: 600 });
            } finally {
                dock.destroy();
                recorder.detach();
            }
        });

        test('destroy() cleans up all listeners (including legacy matchMedia removeListener) and prevents post-destroy events from mutating DOM', () => {
            const { mql, matchMedia } = createControllableMatchMedia(false);
            // Simulate legacy WebKit MediaQueryList without addEventListener/removeEventListener
            delete mql.addEventListener;
            delete mql.removeEventListener;
            const vv = createControllableVisualViewport(1280, 800);
            globalThis.matchMedia = matchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: vv, configurable: true });
            Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

            const recorder = createRecorder({ storage: createMemoryStorage() });
            const dock = createDock({ recorder, container: document.body });
            const dockEl = document.querySelector('.rp-dock');
            const pillEl = document.querySelector('.rp-dock-pill');
            dock.open();

            const dockStyleBefore = dockEl.style.cssText;
            const dockClassBefore = dockEl.className;
            const pillClassBefore = pillEl.className;

            dock.destroy();

            expect(mql.listenerCount()).toBe(0);
            expect(vv.listenerCount('resize')).toBe(0);
            expect(vv.listenerCount('scroll')).toBe(0);
            expect(dockEl.isConnected).toBe(false);

            setViewportSize(390, 844, vv, mql);
            window.dispatchEvent(new Event('orientationchange'));
            vv.emit('scroll');

            expect(dockEl.style.cssText).toBe(dockStyleBefore);
            expect(dockEl.className).toBe(dockClassBefore);
            expect(pillEl.className).toBe(pillClassBefore);

            recorder.detach();
        });
    });
});
