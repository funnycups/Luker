/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';
import { createWindow } from '../../public/scripts/extensions/workbench/ui/window.js';
import { createWorkbenchRegistry, defaultRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { activate, resetWorkbenchForTest } from '../../public/scripts/extensions/workbench/index.js';
import { createSampleDef } from './_sample-def.js';

const SHELL_CSS = readFileSync(
    fileURLToPath(new URL('../../public/scripts/extensions/workbench/css/shell.css', import.meta.url)),
    'utf8',
);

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
    document.body.className = '';
    localStorage.clear();
});

afterEach(() => {
    resetWorkbenchForTest();
    delete globalThis.Luker;
});

function createMockEventBus() {
    const listeners = new Map();
    return {
        on(evt, fn) {
            if (!listeners.has(evt)) listeners.set(evt, []);
            listeners.get(evt).push(fn);
        },
        off(evt, fn) {
            const list = listeners.get(evt);
            if (!list) return;
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        removeListener(evt, fn) { this.off(evt, fn); },
        emit(evt, ...args) {
            for (const fn of [...(listeners.get(evt) || [])]) fn(...args);
        },
    };
}

function createEventDrivenDef(id, eventSource, eventName) {
    const { def } = createSampleDef({ id });
    return {
        ...def,
        store: {
            ...def.store,
            subscribe(fn) {
                const onEvent = () => fn();
                eventSource.on(eventName, onEvent);
                return () => eventSource.off(eventName, onEvent);
            },
        },
    };
}

describe('workbench window toast layering via body.wb-win-open', () => {
    test('toggles body.wb-win-open across expand, immediate collapse, animated collapse, multi-window, and destroy', async () => {
        const styleEl = document.createElement('style');
        styleEl.textContent = SHELL_CSS;
        document.head.appendChild(styleEl);

        const toast = document.createElement('div');
        toast.id = 'toast-container';
        document.body.appendChild(toast);

        const winA = createWindow({
            title: 'Workbench A',
            theme: () => 'dark',
            onThemeToggle: () => {},
            startCollapsed: true,
            pillVisible: () => false,
        });
        const winB = createWindow({
            title: 'Workbench B',
            theme: () => 'dark',
            onThemeToggle: () => {},
            startCollapsed: true,
            pillVisible: () => false,
        });
        document.body.append(winA.layer, winB.layer);

        try {
            // Collapsed windows keep body clean
            expect(document.body.classList.contains('wb-win-open')).toBe(false);
            expect(getComputedStyle(toast).zIndex).not.toBe('2147483000');

            // Expanding raises #toast-container above the workbench window
            winA.expand();
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            expect(getComputedStyle(toast).zIndex).toBe('2147483000');

            // Immediate collapse clears body.wb-win-open
            winA.collapse();
            expect(document.body.classList.contains('wb-win-open')).toBe(false);
            expect(getComputedStyle(toast).zIndex).not.toBe('2147483000');

            // Animated collapse keeps body.wb-win-open while exit transition runs and clears when hidden
            let resolveAnim;
            winA.win.animate = () => ({
                cancel: () => {},
                finished: new Promise((resolve) => { resolveAnim = resolve; }),
            });
            winA.expand();
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            winA.collapse();
            expect(winA.win.hidden).toBe(false);
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            resolveAnim();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(winA.win.hidden).toBe(true);
            expect(document.body.classList.contains('wb-win-open')).toBe(false);
            delete winA.win.animate;

            // Multiple open windows retain body.wb-win-open until the last window closes or is destroyed
            winA.expand();
            winB.expand();
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            winA.collapse();
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            winB.destroy();
            expect(document.body.classList.contains('wb-win-open')).toBe(false);
            expect(getComputedStyle(toast).zIndex).not.toBe('2147483000');
        } finally {
            winA.destroy();
            winB.destroy();
            styleEl.remove();
            document.body.classList.remove('wb-win-open');
        }
    });
});

describe('workbench refresh layout and notification coalescing', () => {
    const flushViewport = () => new Promise(resolve => requestAnimationFrame(() => queueMicrotask(resolve)));

    test('createWindow.refresh avoids synchronous viewport reads and skips unchanged DOM writes while updating via rAF', async () => {
        const origVV = globalThis.visualViewport;
        const origInnerW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');

        let curW = 1280;
        let curH = 800;
        let viewportReads = 0;

        const vvListeners = new Map();
        const mockVV = {
            get width() { viewportReads += 1; return curW; },
            get height() { viewportReads += 1; return curH; },
            offsetLeft: 0,
            offsetTop: 0,
            scale: 1,
            addEventListener: (ev, fn) => {
                if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
                vvListeners.get(ev).add(fn);
            },
            removeEventListener: (ev, fn) => vvListeners.get(ev)?.delete(fn),
        };
        Object.defineProperty(globalThis, 'visualViewport', { value: mockVV, configurable: true });
        Object.defineProperty(window, 'innerWidth', {
            configurable: true,
            get() { viewportReads += 1; return curW; },
        });
        Object.defineProperty(window, 'innerHeight', {
            configurable: true,
            get() { viewportReads += 1; return curH; },
        });

        const hiddenWin = createWindow({
            title: 'Workbench',
            theme: () => 'dark',
            onThemeToggle: () => {},
            startCollapsed: true,
            pillVisible: () => false,
        });
        const openWin = createWindow({
            title: 'Workbench',
            theme: () => 'dark',
            onThemeToggle: () => {},
            startCollapsed: false,
            pillVisible: () => false,
        });
        document.body.append(hiddenWin.layer, openWin.layer);

        try {
            // Settle initial mount state
            openWin.setTitle('Workbench');
            openWin.setContext('');
            openWin.setUiMode('simple');
            openWin.setReturnTo(null);
            openWin.setFocusedActions(null);
            await flushViewport();

            const mutations = [];
            const observer = new MutationObserver((records) => mutations.push(...records));
            observer.observe(hiddenWin.layer, { subtree: true, attributes: true, childList: true, characterData: true });
            observer.observe(openWin.layer, { subtree: true, attributes: true, childList: true, characterData: true });

            try {
                // Hidden collapsed window: refresh performs zero viewport reads (sync or async) and zero DOM mutations
                viewportReads = 0;
                hiddenWin.refresh();
                expect(viewportReads).toBe(0);
                await flushViewport();
                expect(viewportReads).toBe(0);
                expect(observer.takeRecords()).toHaveLength(0);
                expect(mutations).toHaveLength(0);

                // Open window with unchanged state: repeated setters + refresh perform zero sync viewport reads and zero DOM writes
                viewportReads = 0;
                openWin.setTitle('Workbench');
                openWin.setContext('');
                openWin.setUiMode('simple');
                openWin.setReturnTo(null);
                openWin.setFocusedActions(null);
                openWin.refresh();
                expect(viewportReads).toBe(0);
                expect(observer.takeRecords()).toHaveLength(0);
                expect(mutations).toHaveLength(0);

                // Open window after viewport height change: refresh stays async (zero sync reads) and applies on rAF
                curH = 520;
                viewportReads = 0;
                openWin.refresh();
                expect(viewportReads).toBe(0);
                await flushViewport();
                expect(openWin.layer.style.height).toBe('520px');
            } finally {
                observer.disconnect();
            }
        } finally {
            hiddenWin.destroy();
            openWin.destroy();
            Object.defineProperty(globalThis, 'visualViewport', { value: origVV, configurable: true });
            if (origInnerW) Object.defineProperty(window, 'innerWidth', origInnerW);
            if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH);
        }
    });

    test('scheduleNotify coalesces microtask bursts, cancels on sync notify or reset, while direct notify stays synchronous', async () => {
        const reg = createWorkbenchRegistry();
        let calls = 0;
        reg.subscribe(() => { calls += 1; });

        // Coalesce burst into a single microtask notification
        reg.scheduleNotify();
        reg.scheduleNotify();
        reg.scheduleNotify();
        expect(calls).toBe(0);
        await Promise.resolve();
        expect(calls).toBe(1);

        // Direct synchronous notify cancels pending scheduled notification
        reg.scheduleNotify();
        reg.notify();
        expect(calls).toBe(2);
        await Promise.resolve();
        expect(calls).toBe(2);

        // Structural registration remains synchronous
        const unreg = reg.registerWorkspace({ id: 'ws-sync', title: 'Sync', icon: 'home', mount: () => {} });
        expect(calls).toBe(3);
        unreg();
        expect(calls).toBe(4);

        // reset() cancels any pending scheduled notification
        reg.scheduleNotify();
        reg.reset();
        await Promise.resolve();
        expect(calls).toBe(4);
    });

    test('SETTINGS_UPDATED across multiple registered settings plugins coalesces into one notification per tick', async () => {
        const bus = createMockEventBus();
        const reg = createWorkbenchRegistry();
        const handles = [];
        for (let i = 0; i < 6; i++) {
            handles.push(reg.registerSettings(createEventDrivenDef(`ext_${i}`, bus, 'settings_updated')));
        }

        let notifyCount = 0;
        reg.subscribe(() => { notifyCount += 1; });

        bus.emit('settings_updated');
        expect(notifyCount).toBe(0);
        await Promise.resolve();
        expect(notifyCount).toBe(1);

        for (const h of handles) h?.unregister?.();
        reg.reset();
    });

    test('activated Workbench coalesces SETTINGS_UPDATED across plugins without duplicate window refreshes or sync viewport reads', async () => {
        const origVV = globalThis.visualViewport;
        const origInnerW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');

        let viewportReads = 0;
        const mockVV = {
            get width() { viewportReads += 1; return 1280; },
            get height() { viewportReads += 1; return 800; },
            offsetLeft: 0,
            offsetTop: 0,
            scale: 1,
            addEventListener: () => {},
            removeEventListener: () => {},
        };
        Object.defineProperty(globalThis, 'visualViewport', { value: mockVV, configurable: true });
        Object.defineProperty(window, 'innerWidth', {
            configurable: true,
            get() { viewportReads += 1; return 1280; },
        });
        Object.defineProperty(window, 'innerHeight', {
            configurable: true,
            get() { viewportReads += 1; return 800; },
        });

        const menu = document.createElement('div');
        menu.id = 'extensionsMenu';
        document.body.appendChild(menu);

        const bus = createMockEventBus();
        let registeredApi = null;
        const ctx = {
            extensionSettings: { workbench: { entryMode: 'pill', pill: true, uiMode: 'advanced' } },
            extensionNames: [],
            eventSource: bus,
            eventTypes: { APP_READY: 'app_ready', SETTINGS_UPDATED: 'settings_updated' },
            translate: (k) => String(k ?? ''),
            getCurrentLocale: () => 'en',
            addLocaleData: () => {},
            saveSettingsDebounced: () => {},
            registerExtensionApi: (_name, api) => { registeredApi = api; },
            getExtensionApi: (name) => (name === 'workbench' ? registeredApi : undefined),
        };
        globalThis.Luker = { getContext: () => ctx };

        try {
            activate();
            const regHandles = [];
            for (let i = 0; i < 4; i++) {
                regHandles.push(registeredApi.registerSettings(createEventDrivenDef(`plug_${i}`, bus, 'settings_updated')));
            }
            bus.emit('app_ready');
            await flushViewport();

            const wbLayer = document.querySelector('.wbench');
            expect(wbLayer).not.toBeNull();

            let registryNotifications = 0;
            const unsub = defaultRegistry.subscribe(() => { registryNotifications += 1; });
            const observer = new MutationObserver(() => {});
            observer.observe(wbLayer, { subtree: true, attributes: true, childList: true, characterData: true });

            try {
                viewportReads = 0;
                bus.emit('settings_updated');
                await Promise.resolve();

                // All 4 plugins + index.js coalesce into exactly 1 registry notification, with zero sync viewport reads and zero DOM mutations
                expect(registryNotifications).toBe(1);
                expect(viewportReads).toBe(0);
                expect(observer.takeRecords()).toHaveLength(0);
            } finally {
                observer.disconnect();
                unsub();
                for (const h of regHandles) h?.unregister?.();
            }
        } finally {
            Object.defineProperty(globalThis, 'visualViewport', { value: origVV, configurable: true });
            if (origInnerW) Object.defineProperty(window, 'innerWidth', origInnerW);
            if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH);
        }
    });
});
