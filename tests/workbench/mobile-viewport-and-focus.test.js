/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fitToViewport } from '../../public/scripts/extensions/workbench/viewport.js';
import { scrollChildIntoView, findLocalScrollContainer } from '../../public/scripts/lens-shared/util.js';
import { createWindow } from '../../public/scripts/extensions/workbench/ui/window.js';
import { createAskPage } from '../../public/scripts/extensions/workbench/pages/ask.js';
import { createHomePage } from '../../public/scripts/extensions/workbench/pages/home.js';
import { createIteratePage } from '../../public/scripts/extensions/workbench/pages/iterate.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { confirmDialog } from '../../public/scripts/lens-shared/ui.js';
import { createDock } from '../../public/scripts/run-panel/dock.js';
import { createRecorder, createMemoryStorage } from '../../public/scripts/run-panel/recorder.js';

beforeAll(() => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }
});

beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
});

describe('workbench mobile viewport & preventScroll focus', () => {
    test('fitToViewport zeroes root width and height before measuring getBoundingClientRect origin', () => {
        const root = document.createElement('div');
        document.body.appendChild(root);
        root.style.width = '400px';
        root.style.height = '900px';

        const observedDuringMeasure = [];
        const origGetBCR = root.getBoundingClientRect.bind(root);
        root.getBoundingClientRect = () => {
            observedDuringMeasure.push({
                position: root.style.position,
                width: root.style.width,
                height: root.style.height,
            });
            // Simulate a root document that stays scrolled by -30px only when root itself still overflows.
            const stillTall = parseInt(root.style.height || '0', 10) > 800;
            return {
                ...origGetBCR(),
                left: 0,
                top: stillTall ? -30 : 0,
                width: 0,
                height: 0,
            };
        };

        Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

        const handle = fitToViewport(root);
        expect(observedDuringMeasure.length).toBeGreaterThanOrEqual(1);
        expect(observedDuringMeasure[0]).toEqual({ position: 'fixed', width: '0px', height: '0px' });
        expect(root.style.top).toBe('0px');
        expect(root.style.width).toBe('400px');
        expect(root.style.height).toBe('800px');
        handle.destroy();
    });

    test('fitToViewport skips hidden roots, avoids recalibration on keyboard dismiss, and calibrates once shown', async () => {
        const origVV = globalThis.visualViewport;
        const origGetCS = window.getComputedStyle;
        const origInnerW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');

        const vvListeners = new Map();
        const mockVV = {
            width: 390,
            height: 844,
            offsetLeft: 0,
            offsetTop: 0,
            scale: 1,
            addEventListener: (ev, fn) => {
                if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
                vvListeners.get(ev).add(fn);
            },
            removeEventListener: (ev, fn) => vvListeners.get(ev)?.delete(fn),
            emit(ev) {
                for (const fn of [...(vvListeners.get(ev) || [])]) fn();
            },
        };

        const flushFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
        Object.defineProperty(globalThis, 'visualViewport', { value: mockVV, configurable: true });
        Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
        window.getComputedStyle = (el, ...rest) => {
            const cs = origGetCS.call(window, el, ...rest);
            if (el === document.documentElement) {
                return new Proxy(cs, {
                    get(target, prop) {
                        if (prop === 'transform' || prop === 'webkitTransform') return 'matrix(1, 0, 0, 1, 0, 0)';
                        const value = target[prop];
                        return typeof value === 'function' ? value.bind(target) : value;
                    },
                });
            }
            return cs;
        };

        const root = document.createElement('div');
        root.hidden = true;
        document.body.appendChild(root);

        let measureCount = 0;
        const origGetBCR = root.getBoundingClientRect.bind(root);
        root.getBoundingClientRect = () => {
            measureCount++;
            return { ...origGetBCR(), left: 0, top: 0, width: 0, height: 0 };
        };

        const handle = fitToViewport(root, { resetAnimation: false });
        try {
            // Hidden mount and viewport events must do zero calibration or inline style writes.
            expect(measureCount).toBe(0);
            expect(root.style.width).toBe('');
            expect(root.style.height).toBe('');

            Object.defineProperty(window, 'innerHeight', { value: 520, configurable: true });
            mockVV.height = 520;
            window.dispatchEvent(new Event('resize'));
            mockVV.emit('resize');
            mockVV.emit('scroll');
            window.dispatchEvent(new Event('orientationchange'));
            await flushFrame();

            expect(measureCount).toBe(0);
            expect(root.style.width).toBe('');
            expect(root.style.height).toBe('');

            // Showing the overlay refreshes immediately to the latest rotated/resized viewport.
            Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 520, configurable: true });
            mockVV.width = 390;
            mockVV.height = 520;
            root.hidden = false;
            handle.refresh({ immediate: true });

            expect(measureCount).toBe(1);
            expect(root.style.width).toBe('390px');
            expect(root.style.height).toBe('520px');

            // Android keyboard dismiss: focus has already blurred (body active) and height grows by >150px at same width.
            // Must update height smoothly without triggering a forced recalibration reflow.
            Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
            mockVV.height = 844;
            window.dispatchEvent(new Event('resize'));
            mockVV.emit('resize');
            mockVV.emit('scroll');
            await flushFrame();

            expect(root.style.height).toBe('844px');
            expect(measureCount).toBe(1);

            // Real rotation / major width change recalibrates once and updates dimensions.
            Object.defineProperty(window, 'innerWidth', { value: 844, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 390, configurable: true });
            mockVV.width = 844;
            mockVV.height = 390;
            window.dispatchEvent(new Event('resize'));
            await flushFrame();

            expect(root.style.width).toBe('844px');
            expect(root.style.height).toBe('390px');
            expect(measureCount).toBe(2);
        } finally {
            handle.destroy();
            window.getComputedStyle = origGetCS;
            Object.defineProperty(globalThis, 'visualViewport', { value: origVV, configurable: true });
            if (origInnerW) Object.defineProperty(window, 'innerWidth', origInnerW);
            if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH);
        }
    });

    test('createWindow skips hidden collapsed layout on keyboard resize and caches collapsed pill metrics', async () => {
        const origVV = globalThis.visualViewport;
        const origInnerW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');

        const vvListeners = new Map();
        const mockVV = {
            width: 390,
            height: 844,
            offsetLeft: 0,
            offsetTop: 0,
            scale: 1,
            addEventListener: (ev, fn) => {
                if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
                vvListeners.get(ev).add(fn);
            },
            removeEventListener: (ev, fn) => vvListeners.get(ev)?.delete(fn),
            emit(ev) {
                for (const fn of [...(vvListeners.get(ev) || [])]) fn();
            },
        };
        const flushViewport = () => new Promise(resolve => requestAnimationFrame(() => queueMicrotask(resolve)));

        Object.defineProperty(globalThis, 'visualViewport', { value: mockVV, configurable: true });
        Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

        try {
            // Part A: fully hidden workbench (collapsed + pillVisible=false, e.g. default topbar mode)
            const hiddenWin = createWindow({
                title: 'Workbench',
                theme: () => 'dark',
                onThemeToggle: () => {},
                startCollapsed: true,
                pillVisible: () => false,
            });
            document.body.appendChild(hiddenWin.layer);

            let layerMeasures = 0;
            const origLayerBCR = hiddenWin.layer.getBoundingClientRect.bind(hiddenWin.layer);
            hiddenWin.layer.getBoundingClientRect = () => {
                layerMeasures++;
                return { ...origLayerBCR(), left: 0, top: 0, width: 0, height: 0 };
            };

            try {
                const maxBtn = hiddenWin.win.querySelector('.wb-ctl-max');
                const initialMaxIcon = maxBtn.firstChild;
                const winStyleBefore = hiddenWin.win.style.cssText;

                Object.defineProperty(window, 'innerHeight', { value: 512, configurable: true });
                mockVV.height = 512;
                window.dispatchEvent(new Event('resize'));
                mockVV.emit('resize');
                mockVV.emit('scroll');
                await flushViewport();

                Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
                mockVV.height = 844;
                window.dispatchEvent(new Event('resize'));
                mockVV.emit('resize');
                mockVV.emit('scroll');
                await flushViewport();

                expect(layerMeasures).toBe(0);
                expect(hiddenWin.layer.style.height).toBe('');
                expect(hiddenWin.win.style.cssText).toBe(winStyleBefore);
                expect(maxBtn.firstChild).toBe(initialMaxIcon);

                // Rotating while hidden and then expanding immediately calibrates and renders with the new dimensions.
                Object.defineProperty(window, 'innerWidth', { value: 844, configurable: true });
                Object.defineProperty(window, 'innerHeight', { value: 390, configurable: true });
                mockVV.width = 844;
                mockVV.height = 390;
                window.dispatchEvent(new Event('orientationchange'));
                hiddenWin.expand();

                expect(layerMeasures).toBe(1);
                expect(hiddenWin.layer.style.width).toBe('844px');
                expect(hiddenWin.layer.style.height).toBe('390px');
                expect(hiddenWin.win.hidden).toBe(false);
                expect(parseInt(hiddenWin.win.style.height, 10)).toBeLessThanOrEqual(390);
            } finally {
                hiddenWin.destroy();
            }

            // Part B: collapsed with visible floating pill avoids rebuilding hidden window DOM and re-reading pill offsetWidth on keyboard resize
            Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
            mockVV.width = 390;
            mockVV.height = 844;

            const pillWin = createWindow({
                title: 'Workbench',
                theme: () => 'dark',
                onThemeToggle: () => {},
                startCollapsed: true,
                pillVisible: () => true,
            });
            document.body.appendChild(pillWin.layer);
            pillWin.refresh();
            await flushViewport();

            let pillWidthReads = 0;
            Object.defineProperty(pillWin.pill, 'offsetWidth', {
                configurable: true,
                get() {
                    pillWidthReads++;
                    return 124;
                },
            });
            Object.defineProperty(pillWin.pill, 'offsetHeight', {
                configurable: true,
                get() {
                    return 42;
                },
            });

            try {
                // Prime cached pill metrics once via setPill.
                pillWin.setPill('Ready');
                await flushViewport();
                expect(pillWidthReads).toBe(1);

                const maxBtn = pillWin.win.querySelector('.wb-ctl-max');
                const maxIconBefore = maxBtn.firstChild;
                const hiddenWinStyleBefore = pillWin.win.style.cssText;

                Object.defineProperty(window, 'innerHeight', { value: 512, configurable: true });
                mockVV.height = 512;
                window.dispatchEvent(new Event('resize'));
                mockVV.emit('resize');
                mockVV.emit('scroll');
                await flushViewport();

                Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
                mockVV.height = 844;
                window.dispatchEvent(new Event('resize'));
                mockVV.emit('resize');
                mockVV.emit('scroll');
                await flushViewport();

                expect(maxBtn.firstChild).toBe(maxIconBefore);
                expect(pillWin.win.style.cssText).toBe(hiddenWinStyleBefore);
                expect(pillWidthReads).toBe(1);
            } finally {
                pillWin.destroy();
            }
        } finally {
            Object.defineProperty(globalThis, 'visualViewport', { value: origVV, configurable: true });
            if (origInnerW) Object.defineProperty(window, 'innerWidth', origInnerW);
            if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH);
        }
    });

    test('createWindow.expand and focus pass preventScroll: true so sheet animation does not scroll documentElement', () => {
        Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

        const win = createWindow({
            title: 'Workbench',
            theme: () => 'light',
            onThemeToggle: () => {},
            startCollapsed: true,
        });
        document.body.appendChild(win.layer);

        const focusSpy = jest.spyOn(win.win, 'focus');
        win.expand();
        expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

        focusSpy.mockClear();
        win.focus();
        expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

        // Verify mobile bottom-edge height resize (.wb-resize-y) and touch double-tap on .wb-titlebar
        const bar = win.win.querySelector('.wb-titlebar');
        const bottomGrip = win.win.querySelector('.wb-resize-y');
        expect(bottomGrip).not.toBeNull();
        const startHeight = parseInt(win.win.style.height, 10);

        const firePtr = (el, type, props = {}) => {
            const ev = new Event(type, { bubbles: true, cancelable: true });
            Object.assign(ev, { pointerId: 1, pointerType: 'touch', button: 0, clientX: 180, clientY: 400, ...props });
            el.dispatchEvent(ev);
        };

        firePtr(bottomGrip, 'pointerdown', { clientY: 500 });
        firePtr(bottomGrip, 'pointermove', { clientY: 560 });
        firePtr(bottomGrip, 'pointerup', { clientY: 560 });
        expect(parseInt(win.win.style.height, 10)).toBe(startHeight + 60);

        // Touch double-tap on titlebar toggles maximised on mobile
        expect(win.win.classList.contains('is-max')).toBe(false);
        firePtr(bar, 'pointerdown', { clientX: 150, clientY: 160 });
        firePtr(bar, 'pointerup', { clientX: 151, clientY: 160 });
        firePtr(bar, 'pointerdown', { clientX: 151, clientY: 160 });
        firePtr(bar, 'pointerup', { clientX: 151, clientY: 160 });
        expect(win.win.classList.contains('is-max')).toBe(true);

        // Regression 1: pointerdown on maximised titlebar followed by pointerup outside titlebar
        // cleans up global drag listeners (even if a later move has buttons=1).
        firePtr(bar, 'pointerdown', { pointerType: 'mouse', pointerId: 1, buttons: 1, clientX: 150, clientY: 20 });
        firePtr(document.body, 'pointerup', { pointerType: 'mouse', pointerId: 1, buttons: 0, clientX: 150, clientY: 200 });
        win.setMaximised(false);
        const leftBeforeHover = win.win.style.left;
        const topBeforeHover = win.win.style.top;
        firePtr(bar, 'pointermove', { pointerType: 'mouse', pointerId: 1, buttons: 1, clientX: 210, clientY: 240 });
        expect(win.win.style.left).toBe(leftBeforeHover);
        expect(win.win.style.top).toBe(topBeforeHover);

        // Regression 2: if pointerup was missed completely (e.g. released outside browser), a mouse
        // pointermove with buttons=0 aborts the stale gesture without dragging.
        firePtr(bar, 'pointerdown', { pointerType: 'mouse', pointerId: 1, buttons: 1, clientX: 150, clientY: 160 });
        firePtr(bar, 'pointermove', { pointerType: 'mouse', pointerId: 1, buttons: 0, clientX: 210, clientY: 240 });
        expect(win.win.style.left).toBe(leftBeforeHover);
        expect(win.win.style.top).toBe(topBeforeHover);

        win.destroy();
    });

    test('createWindow honors persisted prefs.maximised over defaultSize and preserves manual maximise across collapse/expand', () => {
        Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

        // 1) No saved prefs.maximised -> falls back to defaultSize ('large')
        let configured = 'large';
        const winDefaultLarge = createWindow({
            title: 'Workbench',
            theme: () => 'dark',
            defaultSize: () => configured,
            onThemeToggle: () => {},
        });
        document.body.appendChild(winDefaultLarge.layer);
        expect(winDefaultLarge.win.classList.contains('is-max')).toBe(true);
        winDefaultLarge.destroy();

        // 2) Saved prefs.maximised: true MUST NOT be discarded when defaultSize returns 'small'
        localStorage.setItem('workbench.prefs.v1', JSON.stringify({ maximised: true }));
        configured = 'small';
        const winSavedMax = createWindow({
            title: 'Workbench',
            theme: () => 'dark',
            defaultSize: () => configured,
            onThemeToggle: () => {},
        });
        document.body.appendChild(winSavedMax.layer);
        expect(winSavedMax.win.classList.contains('is-max')).toBe(true);

        // 3) Folding (collapse) and reopening (expand) preserves manual maximised state
        winSavedMax.collapse();
        expect(winSavedMax.isCollapsed()).toBe(true);
        winSavedMax.expand();
        expect(winSavedMax.win.classList.contains('is-max')).toBe(true);

        // 4) Manual restore persists maximised: false; manual maximise then collapse -> expand keeps true
        winSavedMax.win.querySelector('.wb-ctl-max').click();
        expect(winSavedMax.win.classList.contains('is-max')).toBe(false);
        expect(JSON.parse(localStorage.getItem('workbench.prefs.v1')).maximised).toBe(false);

        winSavedMax.win.querySelector('.wb-ctl-max').click();
        expect(winSavedMax.win.classList.contains('is-max')).toBe(true);
        winSavedMax.collapse();
        winSavedMax.expand();
        expect(winSavedMax.win.classList.contains('is-max')).toBe(true);

        // 5) resetPosition clears persisted maximised and returns to configuredDefault ('small')
        winSavedMax.resetPosition();
        expect(winSavedMax.win.classList.contains('is-max')).toBe(false);
        expect(JSON.parse(localStorage.getItem('workbench.prefs.v1')).maximised).toBeUndefined();

        winSavedMax.destroy();
    });

    test('createWindow preserves preferred mobileBox height across transient IME shrinks and updates responsive layout classes', async () => {
        Object.defineProperty(window, 'innerWidth', { value: 412, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 915, configurable: true });
        const layoutEvents = [];
        const flushViewport = () => new Promise(resolve => requestAnimationFrame(() => queueMicrotask(resolve)));

        const win = createWindow({
            title: 'Workbench',
            theme: () => 'dark',
            onThemeToggle: () => {},
            onLayout: (info) => layoutEvents.push(info),
        });
        document.body.appendChild(win.layer);
        try {
            const normalHeight = parseInt(win.win.style.height, 10);
            expect(normalHeight).toBe(520);
            expect(win.layer.classList.contains('is-compact')).toBe(true);
            expect(win.layer.classList.contains('is-short')).toBe(false);

            // Simulate mobile IME opening: viewport shrinks to 360px tall
            Object.defineProperty(window, 'innerHeight', { value: 360, configurable: true });
            win.refresh();
            await flushViewport();
            expect(parseInt(win.win.style.height, 10)).toBe(360);
            expect(win.layer.classList.contains('is-short')).toBe(true);

            // Simulate mobile IME closing: preferred height restores to 520px instead of staying stuck at 360px
            Object.defineProperty(window, 'innerHeight', { value: 915, configurable: true });
            win.refresh();
            await flushViewport();
            expect(parseInt(win.win.style.height, 10)).toBe(normalHeight);
            expect(win.layer.classList.contains('is-short')).toBe(false);

            // Explicit user-resized mobileBox (e.g. 580px) also survives a transient IME shrink cleanly
            const bottomGrip = win.win.querySelector('.wb-resize-y');
            const firePtr = (type, clientY) => {
                const ev = new Event(type, { bubbles: true, cancelable: true });
                Object.assign(ev, { pointerId: 3, pointerType: 'touch', button: 0, clientX: 180, clientY });
                bottomGrip.dispatchEvent(ev);
            };
            firePtr('pointerdown', 500);
            firePtr('pointermove', 560);
            firePtr('pointerup', 560);
            expect(parseInt(win.win.style.height, 10)).toBe(normalHeight + 60);

            Object.defineProperty(window, 'innerHeight', { value: 360, configurable: true });
            win.refresh();
            await flushViewport();
            expect(parseInt(win.win.style.height, 10)).toBe(360);

            Object.defineProperty(window, 'innerHeight', { value: 915, configurable: true });
            win.refresh();
            await flushViewport();
            expect(parseInt(win.win.style.height, 10)).toBe(normalHeight + 60);

            // Mid-width non-compact window (680x380) sets narrow-main, drawer-side, and is-short
            Object.defineProperty(window, 'innerWidth', { value: 680, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 380, configurable: true });
            win.refresh();
            await flushViewport();
            expect(win.layer.classList.contains('is-compact')).toBe(false);
            expect(win.layer.classList.contains('is-narrow-main')).toBe(true);
            expect(win.layer.classList.contains('is-drawer-side')).toBe(true);
            expect(win.layer.classList.contains('is-short')).toBe(true);

            // Wide desktop window (1280x800) clears narrow-main, drawer-side, and is-short
            Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
            win.refresh();
            await flushViewport();
            expect(win.layer.classList.contains('is-narrow-main')).toBe(false);
            expect(win.layer.classList.contains('is-drawer-side')).toBe(false);
            expect(win.layer.classList.contains('is-short')).toBe(false);
            expect(layoutEvents.length).toBeGreaterThanOrEqual(1);
        } finally {
            win.destroy();
        }
    });

    test('Iterate page hides previewPane in compact mode and restores it on layout switch to desktop', async () => {
        let compact = true;
        const target = {
            id: 'memory',
            label: () => 'Memory graph',
            scopes: async () => ({ global: true }),
            load: async () => ({ live: { schema: [{ id: 'event', label: 'Event' }] }, target: { scope: 'global' }, title: 'Global' }),
            renderPreview: () => {
                const div = document.createElement('div');
                div.textContent = 'Schema Preview';
                return div;
            },
            units: () => new Map(),
            rebuild: (_b, a) => a,
        };
        const app = {
            sessions: { list: async () => [], get: async () => null },
            settings: () => ({}),
            saveSettings: jest.fn(),
            snapshot: () => ({}),
            isCompact: () => compact,
            iterateTargets: () => [target],
            toast: jest.fn(),
            reload: jest.fn(),
            refreshBadges: jest.fn(),
            source: {},
        };

        const page = createIteratePage(app);
        document.body.appendChild(page.el);
        await page.show({ ws: 'memory', scope: 'global' });
        await new Promise(r => setTimeout(r, 0));

        const previewPane = page.el.querySelector('.wb-iter-preview');
        expect(previewPane.hidden).toBe(true);

        compact = false;
        page.onLayout?.();
        expect(previewPane.hidden).toBe(false);
        expect(previewPane.textContent).toContain('Schema Preview');

        compact = true;
        page.onLayout?.();
        expect(previewPane.hidden).toBe(true);
    });

    test('Ask page show() focuses composer input with preventScroll: true', async () => {
        const app = {
            settings: () => ({ ask: { sources: {} } }),
            saveSettings: jest.fn(),
            snapshot: () => null,
            suggestions: () => [],
            askProviders: () => [],
            toast: jest.fn(),
            go: jest.fn(),
            source: {},
        };
        const askPage = createAskPage(app);
        document.body.appendChild(askPage.el);
        const input = askPage.el.querySelector('textarea.wb-input');
        const focusSpy = jest.spyOn(input, 'focus');

        await askPage.show();
        await new Promise((r) => requestAnimationFrame(r));

        expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    });

    test('Home page onSnapshot skips redundant DOM teardown when snapshot and suggestions are unchanged', () => {
        let currentSnap = {
            chat: { chatId: 'c1', label: 'Ash', floors: 4 },
            providers: {},
            budget: { total: 1200, max: 8000, parts: [{ key: 'preset', label: 'Preset', tokens: 1200 }] },
            preset: { name: 'p1', prompts: [{ enabled: true }] },
            card: { name: 'Ash', books: [] },
            world: { character: [], global: [] },
            at: 1000,
        };
        let currentSuggestions = [];
        const app = {
            snapshot: () => currentSnap,
            suggestions: () => currentSuggestions,
            loadError: () => '',
            workspaces: () => [],
            askProviders: () => [],
            settings: () => ({ dismissed: {} }),
            saveSettings: jest.fn(),
            reload: jest.fn(),
            go: jest.fn(),
            open: jest.fn(),
            toast: jest.fn(),
        };

        const home = createHomePage(app);
        document.body.appendChild(home.el);
        home.show();
        const firstCard = home.el.querySelector('.wb-card');
        expect(firstCard).toBeTruthy();

        // Identical snapshot + suggestions (even with a newer `at` timestamp when load() finishes after expand()) keeps live DOM intact.
        currentSnap = { ...currentSnap, at: 1500 };
        home.onSnapshot();
        expect(home.el.querySelector('.wb-card')).toBe(firstCard);

        // Changed snapshot triggers a fresh paint.
        currentSnap = { ...currentSnap, preset: { name: 'p2', prompts: [{ enabled: true }, { enabled: true }] }, at: 2000 };
        home.onSnapshot();
        expect(home.el.querySelector('.wb-card')).not.toBe(firstCard);
        expect(home.el.textContent).toContain('p2');
    });

    test('confirmDialog focuses confirm button and restores prior focus with preventScroll: true', async () => {
        const trigger = document.createElement('button');
        document.body.appendChild(trigger);
        trigger.focus();
        const returnFocusSpy = jest.spyOn(trigger, 'focus');

        const promise = confirmDialog({
            host: document.body,
            title: 'Delete',
            message: 'Confirm removal?',
        });
        const confirmBtn = document.body.querySelector('.lw-dialog-foot .lw-btn.is-primary');
        const confirmFocusSpy = jest.spyOn(confirmBtn, 'focus');
        await new Promise((r) => requestAnimationFrame(r));
        expect(confirmFocusSpy).toHaveBeenCalledWith({ preventScroll: true });

        returnFocusSpy.mockClear();
        document.body.querySelector('.lw-dialog-foot .lw-btn.is-ghost').click();
        await expect(promise).resolves.toBe(false);
        expect(returnFocusSpy).toHaveBeenCalledWith({ preventScroll: true });
    });

    test('Run Dock .rp-dock and .rp-dock-scrim are tested distinctly on narrow mobile viewports (<= 640px) with visualViewport offsets', async () => {
        const origMatchMedia = globalThis.matchMedia;
        const origVV = globalThis.visualViewport;
        globalThis.matchMedia = (q) => ({
            matches: q === '(max-width: 640px)',
            addEventListener: () => {},
            removeEventListener: () => {},
        });
        Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 812, configurable: true });

        const vvListeners = new Map();
        const mockVV = {
            width: 375,
            height: 812,
            offsetLeft: 0,
            offsetTop: 0,
            addEventListener: (ev, fn) => {
                if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
                vvListeners.get(ev).add(fn);
            },
            removeEventListener: (ev, fn) => vvListeners.get(ev)?.delete(fn),
        };
        Object.defineProperty(globalThis, 'visualViewport', { value: mockVV, configurable: true });

        const recorder = createRecorder({ storage: createMemoryStorage(), owner: () => 'u1' });
        const dock = createDock({ recorder, container: document.body });
        try {
            const dockEl = document.body.querySelector('.rp-dock');
            const scrimEl = document.body.querySelector('.rp-dock-scrim');
            expect(dockEl).not.toBeNull();
            expect(scrimEl).not.toBeNull();
            expect(dockEl).not.toBe(scrimEl);
            expect(dockEl.querySelector('.rp-dock-foot')).toBeNull();
            expect(dockEl.querySelector('.rp-dock-grip')).toBeNull();

            // 1) Test .rp-dock itself on compact mobile small mode + keyboard visualViewport shrink
            // Default mobile bottom (150px) sits cleanly above Workbench's default mobile pill (bottom: 96px, height: 42px => 138px).
            dock.open();
            expect(dockEl.classList.contains('is-compact')).toBe(true);
            expect(dockEl.dataset.size).toBe('small');
            expect(dockEl.style.bottom).toBe('150px');

            mockVV.height = 512; // 300px mobile keyboard opens
            for (const fn of vvListeners.get('resize') || []) fn();
            await new Promise(resolve => requestAnimationFrame(resolve));
            expect(dockEl.style.bottom).toBe('450px');
            expect(parseInt(dockEl.style.bottom, 10) - 300 + parseInt(dockEl.style.maxHeight, 10)).toBeLessThanOrEqual(512);

            // Dragging upward to the extreme top edge must stay within the 12px top margin (no negative top overflow)
            mockVV.height = 420;
            for (const fn of vvListeners.get('resize') || []) fn();
            await new Promise(resolve => requestAnimationFrame(resolve));
            const headEl = dockEl.querySelector('.rp-dock-head');
            const fireHead = (type, clientY) => {
                const ev = new Event(type, { bubbles: true, cancelable: true });
                Object.assign(ev, { pointerId: 2, pointerType: 'touch', button: 0, clientX: 180, clientY });
                headEl.dispatchEvent(ev);
            };
            fireHead('pointerdown', 350);
            fireHead('pointermove', -350); // +700px upward drag hits clampMobilePos ceiling
            fireHead('pointerup', -350);
            const vvBottomAfter = 812 - 420;
            const visibleBottom = parseInt(dockEl.style.bottom, 10) - vvBottomAfter;
            const maxH = parseInt(dockEl.style.maxHeight, 10);
            expect(visibleBottom).toBe(420 - 152);
            expect(visibleBottom + maxH).toBeLessThanOrEqual(420 - 12);

            // 2) Test .rp-dock-scrim fitToViewport origin measurement in large mode
            mockVV.height = 812;
            scrimEl.style.width = '375px';
            scrimEl.style.height = '900px';
            const observedScrim = [];
            const origGetBCR = scrimEl.getBoundingClientRect.bind(scrimEl);
            scrimEl.getBoundingClientRect = () => {
                observedScrim.push({ width: scrimEl.style.width, height: scrimEl.style.height });
                return { ...origGetBCR(), left: 0, top: 0, width: 0, height: 0 };
            };
            dock.setSize('large');
            await new Promise(resolve => requestAnimationFrame(resolve));
            expect(scrimEl.hidden).toBe(false);
            expect(observedScrim.length).toBeGreaterThanOrEqual(1);
            expect(observedScrim[0]).toEqual({ width: '0px', height: '0px' });
            expect(dockEl.style.left).toBe('12px');
        } finally {
            dock.destroy();
            recorder.detach();
            globalThis.matchMedia = origMatchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: origVV, configurable: true });
        }
    });

    test('scrollChildIntoView centers child strictly within target container and never scrolls documentElement or body', () => {
        const rail = document.createElement('nav');
        const tab = document.createElement('button');
        rail.appendChild(tab);
        document.body.appendChild(rail);

        Object.defineProperty(rail, 'scrollWidth', { configurable: true, value: 900 });
        Object.defineProperty(rail, 'clientWidth', { configurable: true, value: 360 });
        rail.scrollLeft = 0;
        rail.getBoundingClientRect = () => ({ left: 12, top: 60, right: 372, bottom: 100, width: 360, height: 40 });
        tab.getBoundingClientRect = () => ({ left: 820, top: 60, right: 860, bottom: 100, width: 40, height: 40 });

        const nativeSpy = jest.fn();
        tab.scrollIntoView = nativeSpy;

        scrollChildIntoView(rail, tab, { inline: 'center' });
        expect(nativeSpy).not.toHaveBeenCalled();
        expect(rail.scrollLeft).toBe(540); // clamped to scrollWidth - clientWidth (900 - 360)
        expect(document.documentElement.scrollLeft).toBe(0);

        // Refuses to scroll documentElement or body even if passed directly
        document.documentElement.scrollLeft = 0;
        scrollChildIntoView(document.documentElement, tab, { inline: 'center' });
        scrollChildIntoView(document.body, tab, { inline: 'center' });
        expect(document.documentElement.scrollLeft).toBe(0);
        expect(document.body.scrollLeft).toBe(0);

        // findLocalScrollContainer stops before body/documentElement
        expect(findLocalScrollContainer(tab, rail)).toBeNull();
    });

    test('Iterate page skips redundant snapshot teardown and preserves scrolled-up position across snapshot, option toggle, and live rounds', async () => {
        const flush = async () => {
            for (let i = 0; i < 6; i++) await Promise.resolve();
            await new Promise((r) => requestAnimationFrame(r));
        };
        let settings = { reviewChanges: true, builtinPrompt: true };
        const stored = {
            id: 'it_scroll_1',
            kind: 'iterate',
            ws: 'memory',
            scope: 'global',
            scopeName: 'Global',
            title: 'Long answer',
            targetId: JSON.stringify({ scope: 'global' }),
            messages: [
                { role: 'user', content: 'Why does scrolling snap back?' },
                { role: 'assistant', content: 'Detailed answer '.repeat(120) },
            ],
            turns: [
                { role: 'user', text: 'Why does scrolling snap back?', at: 1 },
                { role: 'ai', text: 'Detailed answer '.repeat(120), changes: [], at: 2 },
            ],
            updatedAt: 2,
        };
        const sessions = {
            list: jest.fn(async () => [{ ...stored }]),
            get: jest.fn(async () => JSON.parse(JSON.stringify(stored))),
            create: jest.fn(async (data) => ({ ...stored, ...data })),
            update: jest.fn(async (_id, patch) => {
                Object.assign(stored, patch);
                return JSON.parse(JSON.stringify(stored));
            }),
        };
        let resolveRound1;
        let resolveRound2;
        let aiCallCount = 0;
        const target = {
            id: 'memory',
            label: () => 'Memory graph config',
            tone: 'memory',
            scopes: async () => ({ global: true, character: false }),
            load: async () => ({ live: { v: 1 }, target: { scope: 'global' }, title: 'Global' }),
            units: () => [],
            rebuild: (base) => base,
            prompt: async () => 'sys',
            tools: async () => [{ type: 'function', function: { name: 'read_cfg', parameters: { type: 'object', properties: {} } } }],
            isRead: () => true,
            runRead: async () => ({ ok: true }),
            runEdit: async () => [],
        };
        const app = {
            sessions,
            history: { canUndo: () => false, record: () => 'h1' },
            snapshot: () => ({ chat: { label: 'Ash', floors: 2 }, card: { name: 'Ash', avatar: 'ash.png' } }),
            settings: () => settings,
            saveSettings: (next) => { settings = next; },
            iterateTargets: () => [target],
            isOpen: () => true,
            isCompact: () => true,
            refreshBadges: jest.fn(),
            toast: jest.fn(),
            source: {
                lastReply: async () => '',
                aiRequest: jest.fn(() => {
                    aiCallCount++;
                    if (aiCallCount === 1) return new Promise((r) => { resolveRound1 = r; });
                    return new Promise((r) => { resolveRound2 = r; });
                }),
            },
        };

        const page = createIteratePage(app);
        document.body.appendChild(page.el);
        await page.show({ ws: 'memory', scope: 'global', sessionId: stored.id });
        await flush();

        const body = page.el.querySelector('.wb-chat-body');
        const head = page.el.querySelector('.wb-chat-head');
        Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 2000 });
        Object.defineProperty(body, 'clientHeight', { configurable: true, value: 400 });

        // User scrolls up to read earlier text.
        body.scrollTop = 250;
        body.dispatchEvent(new Event('scroll'));

        const firstMsgNode = body.firstElementChild;
        const firstHeadNode = head.firstElementChild;

        // 1) Background onSnapshot with unchanged scope/state must neither tear down DOM nor snap scroll back.
        page.onSnapshot();
        await flush();
        expect(body.firstElementChild).toBe(firstMsgNode);
        expect(head.firstElementChild).toBe(firstHeadNode);
        expect(body.scrollTop).toBe(250);

        // 2) Toggling "Apply automatically" while scrolled up must preserve scrollTop.
        const autoApplyBox = page.el.querySelectorAll('.wb-composer-opts [role="checkbox"]')[1];
        autoApplyBox.click();
        await flush();
        expect(body.scrollTop).toBe(250);

        // 3) Starting a follow-up send scrolls to bottom, then scrolling up mid-flight stays pinned where user scrolled across onRound and completion.
        const input = page.el.querySelector('.wb-input');
        input.value = 'Follow-up check';
        page.el.querySelector('.wb-send').click();
        await flush();
        expect(body.scrollTop).toBe(2000);

        body.scrollTop = 310;
        body.dispatchEvent(new Event('scroll'));

        resolveRound1({ text: '', calls: [{ id: 'c1', name: 'read_cfg', args: {} }] });
        await flush();
        expect(body.scrollTop).toBe(310);

        resolveRound2({ text: 'Second detailed reply', calls: [] });
        await flush();
        expect(body.scrollTop).toBe(310);

        page.destroy();
    });

    test('Ask page preserves scrolled-up position across mid-flight tool reads and answer completion', async () => {
        const origFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            if (url === '/api/ai/vfs/bash') return { ok: true, status: 200, json: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '', totalBytes: 3, totalLines: 1 }) };
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });
        try {
        const flush = async () => {
            for (let i = 0; i < 6; i++) await Promise.resolve();
            await new Promise((r) => requestAnimationFrame(r));
        };
        const stored = {
            id: 'ask_scroll_1',
            kind: 'ask',
            title: 'Scroll check',
            turns: [
                { role: 'user', text: 'First question', at: 1 },
                { role: 'ai', answer: 'Long prior answer '.repeat(80), reads: [], at: 2 },
            ],
            updatedAt: 2,
        };
        const sessions = {
            list: jest.fn(async () => [{ ...stored }]),
            get: jest.fn(async () => JSON.parse(JSON.stringify(stored))),
            create: jest.fn(async (data) => ({ ...stored, ...data })),
            update: jest.fn(async (_id, patch) => {
                Object.assign(stored, patch);
                return JSON.parse(JSON.stringify(stored));
            }),
        };
        let resolveCall1;
        let resolveCall2;
        let calls = 0;
        const app = {
            sessions,
            snapshot: () => ({ chat: { chatId: 'c1', label: 'Ash', floors: 2 }, card: { name: 'Ash', avatar: 'ash.png', books: [] } }),
            settings: () => ({ ask: { sources: {}, redact: true } }),
            saveSettings: jest.fn(),
            suggestions: () => [],
            askProviders: () => [],
            iterateTargets: () => [],
            isOpen: () => true,
            toast: jest.fn(),
            go: jest.fn(),
            source: {
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                askOverview: async () => ({ chat: 'Ash' }),
                askReaders: () => ({
                    wb_list_requests: async () => [],
                }),
                aiRequest: jest.fn(() => {
                    calls++;
                    if (calls === 1) return new Promise((r) => { resolveCall1 = r; });
                    return new Promise((r) => { resolveCall2 = r; });
                }),
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();
        await flush();

        // Select stored session from Earlier chats
        const histSel = page.el.querySelector('select.wb-chat-hist');
        histSel.value = stored.id;
        histSel.dispatchEvent(new Event('change'));
        await flush();

        const body = page.el.querySelector('.wb-chat-body');
        Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 2000 });
        Object.defineProperty(body, 'clientHeight', { configurable: true, value: 400 });

        const input = page.el.querySelector('.wb-input');
        input.value = 'Check requests';
        page.el.querySelector('.wb-send').click();
        await flush();
        expect(body.scrollTop).toBe(2000);

        // User scrolls up while Ask is running.
        body.scrollTop = 220;
        body.dispatchEvent(new Event('scroll'));

        resolveCall1({ text: '', calls: [{ id: 'a1', name: 'wb_bash', args: { command: 'ls /runtime/requests' } }] });
        await flush();
        expect(body.scrollTop).toBe(220);

        resolveCall2({ text: 'Done reading', calls: [] });
        await flush();
        expect(body.scrollTop).toBe(220);

        page.destroy();
        } finally {
            globalThis.fetch = origFetch;
        }
    });

    test('Workbench shell keeps mobile rail DOM and scrollLeft intact on background reload when tabs are unchanged', async () => {
        const flush = async () => {
            for (let i = 0; i < 6; i++) await Promise.resolve();
            await new Promise((r) => requestAnimationFrame(r));
        };
        Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

        const registry = createWorkbenchRegistry();
        const wb = mountWorkbench({
            registry,
            source: {
                readSettings: () => ({ pill: false }),
                writeSettings: () => {},
                loadSnapshot: async () => ({ chat: { label: 'Ash', floors: 2 }, card: { name: 'Ash' }, at: Date.now() }),
                subscribe: () => () => {},
                runRules: () => [],
                createSessions: () => null,
            },
            startCollapsed: false,
        });
        try {
            await flush();
            const rail = document.querySelector('.wbench .wb-rail');
            Object.defineProperty(rail, 'scrollWidth', { configurable: true, value: 900 });
            Object.defineProperty(rail, 'clientWidth', { configurable: true, value: 360 });
            rail.scrollLeft = 240;
            const firstTab = rail.firstElementChild;

            await wb.reload();
            await flush();

            expect(rail.firstElementChild).toBe(firstTab);
            expect(rail.scrollLeft).toBe(240);
        } finally {
            wb.close();
        }
    });

    test('Ask page show() resets stale session when character or chat changed while hidden', async () => {
        const origFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });
        try {
        const flush = async () => {
            for (let i = 0; i < 6; i++) await Promise.resolve();
            await new Promise((r) => setTimeout(r, 10));
        };
        let activeAvatar = 'alice.png';
        let activeChatFile = 'alice-chat-1';
        const byScope = new Map();
        const scopeKeyOf = (opts) => JSON.stringify(opts || {});

        const page = createAskPage({
            sessions: {
                list: jest.fn(async (_kind, opts) => (byScope.get(scopeKeyOf(opts)) || []).map(s => JSON.parse(JSON.stringify(s)))),
                get: jest.fn(async (id, opts) => {
                    const found = (byScope.get(scopeKeyOf(opts)) || []).find(s => s.id === id);
                    return found ? JSON.parse(JSON.stringify(found)) : null;
                }),
                create: jest.fn(async (fields, opts) => {
                    const k = scopeKeyOf(opts);
                    const arr = byScope.get(k) || [];
                    const created = { id: `ask_${arr.length + 1}_${activeAvatar}`, turns: [], updatedAt: Date.now(), ...JSON.parse(JSON.stringify(fields)) };
                    arr.push(created);
                    byScope.set(k, arr);
                    return JSON.parse(JSON.stringify(created));
                }),
                update: jest.fn(async (id, patch, opts) => {
                    const k = scopeKeyOf(opts);
                    const arr = byScope.get(k) || [];
                    const idx = arr.findIndex(s => s.id === id);
                    if (idx < 0) return null;
                    arr[idx] = { ...arr[idx], ...JSON.parse(JSON.stringify(patch)), updatedAt: Date.now() };
                    return JSON.parse(JSON.stringify(arr[idx]));
                }),
            },
            source: {
                listRequests: async () => [],
                frontendLogCount: () => 0,
                debugLoggingOn: () => true,
                askOverview: async () => ({ text: 'overview', lines: [] }),
                chatMessages: () => [],
                askReaders: () => ({}),
                aiRequest: jest.fn(async () => ({
                    text: `Answer for ${activeAvatar}`,
                    calls: [],
                })),
            },
            snapshot: () => ({
                chat: {
                    chatId: activeChatFile,
                    label: activeAvatar,
                    floors: 2,
                    character: { avatar: activeAvatar, name: activeAvatar },
                    target: { is_group: false, avatar_url: activeAvatar, file_name: activeChatFile },
                },
                card: { avatar: activeAvatar, name: activeAvatar },
            }),
            settings: () => ({ ask: { sources: { inspector: true, frontLogs: true, serverLogs: true, content: true, plugins: true }, floors: 2, redact: true } }),
            saveSettings: () => {},
            isOpen: () => true,
            uiMode: () => 'advanced',
            askProviders: () => [],
            iterateTargets: () => [],
            suggestions: () => [],
            go: () => {},
            open: () => {},
            toast: () => {},
        });
        document.body.appendChild(page.el);

        await page.show({});
        await flush();
        page.el.querySelector('textarea.wb-input').value = 'Question on Alice';
        page.el.querySelector('button.wb-send').click();
        await flush();
        expect(page.el.textContent).toContain('Answer for alice.png');

        // Switch character/chat while Workbench is collapsed (no onSnapshot call), then call show()
        activeAvatar = 'bob.png';
        activeChatFile = 'bob-chat-1';
        await page.show({});
        await flush();

        expect(page.el.textContent).not.toContain('Answer for alice.png');
        page.destroy();
        } finally {
            globalThis.fetch = origFetch;
        }
    });

    test('mobile CSS invariants: mlens lw-seg wraps, no transparent color-mix in settings.css, chat message content-visibility, and compact chat-head wraps', () => {
        const repoRoot = path.resolve(process.cwd(), '..');
        const mgSettingsCss = fs.readFileSync(path.join(repoRoot, 'public/scripts/extensions/memory-graph/lens/css/settings.css'), 'utf8');
        const wbChatCss = fs.readFileSync(path.join(repoRoot, 'public/scripts/extensions/workbench/css/chat.css'), 'utf8');
        const wbIterateCss = fs.readFileSync(path.join(repoRoot, 'public/scripts/extensions/workbench/css/iterate.css'), 'utf8');

        expect(mgSettingsCss).toMatch(/\.mlens[\s\S]*?\.lw-seg\s*\{[^}]*flex-wrap:\s*wrap/);
        expect(mgSettingsCss).not.toMatch(/color-mix\([^)]*transparent\)/);

        expect(wbChatCss).not.toMatch(/\.wbench\.is-compact\s+\.wb-chat-head\s*\{[^}]*flex-wrap:\s*nowrap/);
        expect(wbChatCss).toMatch(/\.wbench\.is-compact\s+\.wb-chat-head\s*\{[^}]*flex-wrap:\s*wrap/);
        expect(wbChatCss).toMatch(/\.wb-chat-body\s*>\s*\.wb-msg-ai[^{]*\{[^}]*content-visibility:\s*auto/);
        expect(wbIterateCss).toMatch(/\.wbench\s+\.wb-chg\s*\{[^}]*content-visibility:\s*auto/);
    });
});
